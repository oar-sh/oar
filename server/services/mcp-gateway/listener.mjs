'use strict';

// The OAR MCP gateway's own HTTP listener: 127.0.0.1 only, on a port kept in
// `<dataDir>/mcp-gateway.json` so it survives a relay restart (a port taken
// meanwhile gives a new one, written back). It is not the relay's app: the
// tunnel and the relay port never reach it, so it is not in the route policy.
//
// A request is answered only when
// - its Host is 127.0.0.1:<port> or localhost:<port> (DNS rebinding);
// - it carries no Origin (a browser page), no Cf-Connecting-Ip and no
//   X-Forwarded-For (something forwarded it);
// - it is POST to one of three paths (GET there is 405: no downstream
//   stream; any other path is 404):
//   - /s/<server name>: its Authorization is `Bearer oarg1_…`, a gateway
//     token `verifyToken` takes (it names the conversation), or `Bearer
//     oarg2_…`, a bridge token of that same server;
//   - /bridge/claim: the agy/Grok bridge swaps its one-time code
//     ({ code, server }) for an oarg2_ token (bridge-handoff.mjs);
//   - /bridge/renew: `Bearer oarg2_…` gets a new one for the same
//     conversation and server, unless it was revoked or the session or the
//     server no longer allows it;
// - its body is JSON, at most 1 MiB.
// The listener logs no body and no header value.
//
// Its limits (MCP_GATEWAY_LISTENER_LIMITS): at most 256 open connections (a
// further one is closed at once), the headers within 10 s and the whole
// request within 30 s of its start. Both timeouts end when the request is
// read: a tool call that runs for minutes upstream keeps its connection, its
// answer bounded by the server's own call timeout (downstream.mjs).

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { MCP_SERVER_NAME_PATTERN } from '../mcp-server-registry.mjs';
import { BRIDGE_CODE_PATTERN } from './bridge-handoff.mjs';

export const MCP_GATEWAY_FILE = 'mcp-gateway.json';
export const MCP_GATEWAY_BODY_MAX = 1024 * 1024;
export const MCP_GATEWAY_LISTENER_LIMITS = Object.freeze({
  maxConnections: 256,
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  // How often Node checks the two timeouts (its default is 30 s).
  checkIntervalMs: 5_000,
});
// The 401's words, which reach the agent: a missing, wrong or expired token.
export const MCP_GATEWAY_TOKEN_REFUSED = 'A valid gateway token is needed. If it has expired, the session\'s next turn renews it.';
const PATH_PATTERN = new RegExp(`^/s/(${MCP_SERVER_NAME_PATTERN.source.slice(1, -1)})$`);
export const MCP_BRIDGE_CLAIM_PATH = '/bridge/claim';
export const MCP_BRIDGE_RENEW_PATH = '/bridge/renew';
// The 401's words for a bridge whose code or token is not taken (a restarted relay included).
export const MCP_BRIDGE_REFUSED = 'The MCP bridge needs a new start: its one-time code or token was not taken (used, expired or revoked).';

// The ports fetch() refuses ("bad port"): a session's CLI could not call the
// gateway there, so the listener never keeps one. Source: the Fetch
// standard's list, https://fetch.spec.whatwg.org/#bad-port (as Node 22 and 24
// apply it). tests/helpers/fetchable-port.mjs holds the same list.
export const FETCH_BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);
/** Whether fetch() refuses `port` as a bad port. */
export const isFetchBlockedPort = (port) => FETCH_BAD_PORTS.has(port);
// A drawn port fetch() refuses is given back and another drawn, this many times at most.
export const MCP_GATEWAY_PORT_REDRAWS = 10;

function readPort(file, refused) {
  try {
    const port = JSON.parse(fs.readFileSync(file, 'utf8'))?.port;
    return Number.isInteger(port) && port > 1024 && port < 65536 && !refused(port) ? port : 0;
  } catch {
    return 0;
  }
}

function writePort(file, port) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ port })}\n`, { mode: 0o600 });
  } catch {}
}

function answer(res, status, body = null, extra = {}) {
  if (body === null) {
    res.writeHead(status, { 'cache-control': 'no-store', ...extra });
    res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text), ...extra });
  res.end(text);
}

const plain = (status, message) => ({ status, body: { jsonrpc: '2.0', id: null, error: { code: -32000, message } } });

/**
 * Checks of one request before its body: null when it may go on, else
 * { status, body, headers? }.
 */
export function checkGatewayRequest(req, port) {
  const host = String(req.headers.host || '').toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return plain(421, 'Wrong host.');
  if (req.headers.origin !== undefined || req.headers['cf-connecting-ip'] !== undefined || req.headers['x-forwarded-for'] !== undefined) {
    return plain(403, 'The OAR MCP gateway takes local requests only.');
  }
  const url = String(req.url || '');
  if (!PATH_PATTERN.test(url) && url !== MCP_BRIDGE_CLAIM_PATH && url !== MCP_BRIDGE_RENEW_PATH) return plain(404, 'Not found.');
  if (req.method !== 'POST') return { ...plain(405, 'POST only.'), headers: { allow: 'POST' } };
  return null;
}

/** The token of `Authorization: Bearer <token>`, or ''. */
export function bearerToken(req) {
  const match = /^Bearer ([^\s]{1,1024})$/.exec(String(req.headers.authorization || ''));
  return match ? match[1] : '';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MCP_GATEWAY_BODY_MAX) {
        reject(Object.assign(new Error('too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * @param {object} options
 * @param {string} options.dataDir
 * @param {Function} options.verifyToken   token => { conversationId } | null
 * @param {object} options.core            downstream.mjs's core (handle, bridgeRefusal)
 * @param {object} [options.bridge]        { verify, mint, handoff } for the bridge paths (null: they are 404)
 * @param {Function} [options.portRefused] port => true for a port never to keep (default: fetch()'s bad ports)
 */
export function createMcpGatewayListener({ dataDir, verifyToken, core, bridge = null, logger = console, host = '127.0.0.1', limits = {}, portRefused = isFetchBlockedPort }) {
  const { maxConnections, headersTimeoutMs, requestTimeoutMs, checkIntervalMs } = { ...MCP_GATEWAY_LISTENER_LIMITS, ...limits };
  const file = path.join(dataDir || '.', MCP_GATEWAY_FILE);
  let server = null;
  let port = 0;

  async function onRequest(req, res) {
    const refused = checkGatewayRequest(req, port);
    if (refused) {
      req.resume();
      return answer(res, refused.status, refused.body, refused.headers);
    }
    if (req.url === MCP_BRIDGE_CLAIM_PATH || req.url === MCP_BRIDGE_RENEW_PATH) return onBridge(req, res);
    const name = PATH_PATTERN.exec(req.url)[1];
    let verified = null;
    try { verified = verifyToken(bearerToken(req)); } catch {}
    // A bridge token opens its own server's path, no other.
    if (!verified && bridge) {
      try {
        const token = bridge.verify(bearerToken(req));
        if (token?.server === name) verified = token;
      } catch {}
    }
    if (!verified?.conversationId) {
      req.resume();
      // An expired token lands here too (a turn past 12 h, relay-credentials.mjs): the next turn brings a fresh one.
      return answer(res, 401, plain(401, MCP_GATEWAY_TOKEN_REFUSED).body, { 'www-authenticate': 'Bearer' });
    }
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
      req.resume();
      return answer(res, 415, plain(415, 'Send JSON.').body);
    }
    let message;
    try {
      message = JSON.parse(await readBody(req));
    } catch (error) {
      if (error?.status === 413) return answer(res, 413, plain(413, 'The request is too large.').body);
      return answer(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error.' } });
    }
    // The CLI going away (a stopped turn) stops the upstream call.
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableFinished) controller.abort(); });
    try {
      const { status, body } = await core.handle({ conversationId: verified.conversationId, serverName: name, message, signal: controller.signal });
      if (!res.writableEnded && !res.destroyed) answer(res, status, body);
    } catch (error) {
      logger.warn?.(`[mcp-gateway] a request failed: ${String(error?.code || error?.name || 'error')}`);
      if (!res.writableEnded && !res.destroyed) answer(res, 500, plain(500, 'The gateway failed; see the relay log.').body);
    }
  }

  const bridgeAnswer = (res, status, code, message) => answer(res, status, { ok: false, code, message }, status === 401 ? { 'www-authenticate': 'Bearer' } : {});

  // A new bridge token for (conversation, server): 200 { ok, token, expiresAt }, or the refusal.
  function issueBridgeToken(res, conversationId, server) {
    const refusal = core.bridgeRefusal(conversationId, server);
    if (refusal) return bridgeAnswer(res, 403, 'BRIDGE_NOT_ALLOWED', refusal);
    let token = '';
    try { token = String(bridge.mint(conversationId, server) || ''); } catch {}
    const minted = token ? bridge.verify(token) : null;
    if (!minted) return bridgeAnswer(res, 503, 'BRIDGE_UNAVAILABLE', 'The relay cannot make a bridge token now.');
    return answer(res, 200, { ok: true, token, expiresAt: minted.expiresAt });
  }

  async function onBridge(req, res) {
    if (!bridge) {
      req.resume();
      return answer(res, 404, plain(404, 'Not found.').body);
    }
    if (req.url === MCP_BRIDGE_RENEW_PATH) {
      req.resume();
      let current = null;
      try { current = bridge.verify(bearerToken(req)); } catch {}
      if (!current || bridge.handoff.revoked(current)) return bridgeAnswer(res, 401, 'BRIDGE_TOKEN_REFUSED', MCP_BRIDGE_REFUSED);
      return issueBridgeToken(res, current.conversationId, current.server);
    }
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
      req.resume();
      return bridgeAnswer(res, 415, 'BRIDGE_BAD_REQUEST', 'Send JSON.');
    }
    let body = null;
    try {
      body = JSON.parse(await readBody(req));
    } catch (error) {
      if (error?.status === 413) return bridgeAnswer(res, 413, 'BRIDGE_BAD_REQUEST', 'The request is too large.');
      return bridgeAnswer(res, 400, 'BRIDGE_BAD_REQUEST', 'Parse error.');
    }
    const code = typeof body?.code === 'string' && BRIDGE_CODE_PATTERN.test(body.code) ? body.code : '';
    const server = typeof body?.server === 'string' ? body.server : '';
    const claimed = code ? bridge.handoff.claim(code, server) : null;
    if (!claimed) return bridgeAnswer(res, 401, 'BRIDGE_CODE_REFUSED', MCP_BRIDGE_REFUSED);
    return issueBridgeToken(res, claimed.conversationId, claimed.server);
  }

  function listen(wanted) {
    return new Promise((resolve, reject) => {
      const candidate = http.createServer({
        headersTimeout: headersTimeoutMs,
        requestTimeout: requestTimeoutMs,
        connectionsCheckingInterval: checkIntervalMs,
      }, (req, res) => { onRequest(req, res).catch(() => { try { res.destroy(); } catch {} }); });
      candidate.maxConnections = maxConnections;
      candidate.once('error', reject);
      candidate.listen(wanted, host, () => {
        candidate.removeListener('error', reject);
        resolve(candidate);
      });
    });
  }

  return {
    /** Listens (the kept port, else a new one); resolves the port. */
    async start() {
      if (server) return port;
      const kept = readPort(file, portRefused);
      try {
        server = await listen(kept);
      } catch (error) {
        if (!kept) throw error;
        logger.warn?.(`[mcp-gateway] port ${kept} is taken; the gateway takes another (sessions get it at their next turn)`);
        server = await listen(0);
      }
      for (let redraws = 0; portRefused(server.address().port); redraws += 1) {
        const refused = server.address().port;
        const closing = server;
        server = null;
        await new Promise((resolve) => closing.close(() => resolve()));
        if (redraws >= MCP_GATEWAY_PORT_REDRAWS) throw new Error(`[mcp-gateway] no port fetch() calls after ${redraws + 1} draws (the last was ${refused})`);
        server = await listen(0);
      }
      server.unref();
      port = server.address().port;
      if (port !== kept) writePort(file, port);
      return port;
    },

    port: () => port,

    /** The bound address ({ address, family, port }), null before start. */
    address: () => server?.address() ?? null,

    /** The URL a session's CLI is given for server `name` (null before start). */
    url: (name) => (port ? `http://127.0.0.1:${port}/s/${name}` : null),

    async close() {
      const closing = server;
      server = null;
      port = 0;
      if (!closing) return;
      closing.closeAllConnections?.();
      await new Promise((resolve) => closing.close(() => resolve()));
    },
  };
}
