// The model bridge: a local Anthropic Messages API for one worker's Claude
// Code CLI, served by a vendor adapter (bridge-adapter.mjs).
//
// - Binds 127.0.0.1 on a free port; only the worker's CLI gets its address.
// - Every request must carry the worker's random token (Bearer or x-api-key,
//   compared in constant time), a Host of the bridge's own loopback address
//   (no DNS rebinding from a browser), and, on the message routes, the CLI's
//   x-claude-code-session-id (acceptSession may narrow it further).
// - Routes the CLI calls (scripts/model-bridge-cli-proof.mjs records them):
//   POST /v1/messages (streamed or not; the query, ?beta=true, is ignored);
//   POST /v1/messages/count_tokens when the adapter counts, else a 404;
//   GET /v1/models and /v1/models/:id. Anything else is a 404, all in
//   Anthropic's error shape.
// - Nothing of the CLI's headers reaches the adapter.

import crypto from 'node:crypto';
import http from 'node:http';

import { BRIDGE_REFUSAL_PREFIX, BRIDGE_SPEND_CAP_MARK, BridgeUpstreamError, anthropicErrorBody, upstreamErrorFrom } from './anthropic-errors.mjs';
import { validateBridgeAdapter } from './bridge-adapter.mjs';
import { relayModelId, requestEffort, requestThinks } from './bridge-models.mjs';
import { restoreSignatures, unwrapSignature } from './signature-carriage.mjs';
import { createStreamAssembler, sseFrame } from './stream-assembler.mjs';

export const BRIDGE_BODY_LIMIT_BYTES = 64 * 1024 * 1024;
const PING_INTERVAL_MS = 10_000;

/** A fresh bridge token: 32 random bytes, base64url. */
export function createBridgeToken() {
  return crypto.randomBytes(32).toString('base64url');
}

/** Whether `given` is the bridge token `expected`, compared in constant time (also the Codex tap's check). */
export function bridgeTokenMatches(expected, given) {
  const a = Buffer.from(String(expected));
  const b = Buffer.from(String(given || ''));
  if (a.length !== b.length) {
    crypto.timingSafeEqual(a, a);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function presentedToken(req) {
  const auth = String(req.headers.authorization || '');
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  if (bearer) return bearer[1].trim();
  return String(req.headers['x-api-key'] || '').trim();
}

function sendJson(res, status, body) {
  if (res.headersSent) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
  res.end(text);
}

function sendError(res, error, extraHeaders = {}) {
  if (res.headersSent) return;
  const text = JSON.stringify(anthropicErrorBody(error));
  const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store', ...extraHeaders };
  if (error.retryAfter != null) headers['retry-after'] = String(Math.max(0, Math.ceil(error.retryAfter)));
  res.writeHead(error.status >= 400 && error.status < 600 ? error.status : 500, headers);
  res.end(text);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new BridgeUpstreamError({ status: 413, message: 'Request body too large for the model bridge.' }));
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
 * @param {object} options.adapter see bridge-adapter.mjs
 * @param {string} [options.token] default: a fresh one
 * @param {{get, put}|null} [options.sidecar] signature-carriage.mjs
 * @param {(sessionId: string) => boolean} [options.acceptSession] default: any non-empty id
 * @param {string[]} [options.models] ids /v1/models lists
 * @param {string[]} [options.secrets] cut from error messages (the vendor key)
 * @param {(info: {method, path, status, sessionId}) => void} [options.onRequest]
 * @param {(info: {sessionId, model, usage, vendorUsage}) => void} [options.onUsage]
 *   after each answered message request: its usage, and the vendor's own
 *   counts beside it (reasoning tokens)
 * @param {() => (null|{allowed: boolean, message?: string}|Promise<null|{allowed: boolean, message?: string}>)} [options.beforeMessage]
 *   the spend cap check before each message request (count_tokens costs nothing and is not checked)
 * @returns {Promise<{baseUrl: string, token: string, port: number, close(): Promise<void>}>}
 */
export async function startModelBridge({
  adapter,
  token = createBridgeToken(),
  sidecar = null,
  acceptSession = null,
  models = [],
  secrets = [],
  onRequest = null,
  onUsage = null,
  beforeMessage = null,
  host = '127.0.0.1',
  bodyLimit = BRIDGE_BODY_LIMIT_BYTES,
  pingIntervalMs = PING_INTERVAL_MS,
} = {}) {
  validateBridgeAdapter(adapter);
  if (!token || String(token).length < 16) throw new Error('model-bridge: token too short');
  let port = 0;
  const sockets = new Set();

  function note(req, status, sessionId = '') {
    if (typeof onRequest !== 'function') return;
    try { onRequest({ method: req.method, path: String(req.url || '').split('?')[0], status, sessionId }); } catch {}
  }

  function hostAllowed(req) {
    const value = String(req.headers.host || '').toLowerCase();
    return value === `127.0.0.1:${port}` || value === `localhost:${port}`;
  }

  async function parseMessageRequest(req) {
    const raw = await readBody(req, bodyLimit);
    let body;
    try { body = JSON.parse(raw); } catch {
      throw new BridgeUpstreamError({ status: 400, message: 'The request body is not JSON.' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BridgeUpstreamError({ status: 400, message: 'The request body must be an object.' });
    if (!Array.isArray(body.messages)) throw new BridgeUpstreamError({ status: 400, message: 'messages: Field required' });
    if (typeof body.model !== 'string' || !body.model.trim()) throw new BridgeUpstreamError({ status: 400, message: 'model: Field required' });
    return body;
  }

  function adapterInput(body, sessionId, signal) {
    const { messages } = restoreSignatures(body.messages, sidecar);
    const model = relayModelId(body.model);
    const request = { ...body, model, messages };
    const ctx = Object.freeze({
      signal,
      sessionId,
      model,
      effort: requestEffort(body),
      thinks: requestThinks(body),
      maxTokens: Number(body.max_tokens) || null,
      unwrapSignature: (signature) => unwrapSignature(adapter.id, signature),
    });
    return { request, ctx };
  }

  // The spend cap before a message goes to the vendor: a refusal is a 402
  // (billing_error; the CLI does not retry it), a check that throws a 503
  // (fails closed; the CLI retries it, and each retry checks again).
  async function capRefusal() {
    if (typeof beforeMessage !== 'function') return null;
    let verdict;
    try {
      verdict = await beforeMessage();
    } catch {
      return new BridgeUpstreamError({ status: 503, message: `${BRIDGE_SPEND_CAP_MARK} OAR could not check the monthly spend cap, so it refused the call.` });
    }
    if (!verdict || verdict.allowed !== false) return null;
    return new BridgeUpstreamError({ status: 402, message: `${BRIDGE_SPEND_CAP_MARK} ${String(verdict.message || '').trim() || 'The relay\'s monthly spend cap is reached.'}` });
  }

  async function handleMessages(req, res, sessionId) {
    const body = await parseMessageRequest(req);
    const refused = await capRefusal();
    if (refused) {
      sendError(res, refused);
      return refused.status;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    res.on('close', () => { if (!res.writableFinished) abort(); });
    const { request, ctx } = adapterInput(body, sessionId, controller.signal);
    const stream = body.stream === true;
    let ping = null;
    const assembler = createStreamAssembler({
      adapterId: adapter.id,
      model: body.model,
      sidecar,
      emit: stream ? (event, data) => {
        if (!res.headersSent) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
          ping = setInterval(() => res.write(sseFrame('ping', { type: 'ping' })), pingIntervalMs);
          ping.unref?.();
        }
        res.write(sseFrame(event, data));
      } : null,
    });
    try {
      for await (const event of adapter.streamMessage(request, ctx)) {
        if (controller.signal.aborted) break;
        assembler.push(event);
      }
      if (controller.signal.aborted) return 499;
      const message = assembler.finish();
      if (typeof onUsage === 'function') {
        try { onUsage({ sessionId, model: request.model, usage: message.usage, vendorUsage: assembler.vendorUsage() }); } catch {}
      }
      if (stream) res.end();
      else sendJson(res, 200, message);
      return 200;
    } catch (error) {
      const mapped = upstreamErrorFrom(error, { mapError: adapter.mapError?.bind(adapter), secrets });
      if (controller.signal.aborted) return 499;
      if (res.headersSent) {
        res.write(sseFrame('error', anthropicErrorBody(mapped)));
        res.end();
      } else {
        sendError(res, mapped);
      }
      return mapped.status;
    } finally {
      if (ping) clearInterval(ping);
    }
  }

  async function handleCountTokens(req, res, sessionId) {
    if (typeof adapter.countTokens !== 'function') {
      await readBody(req, bodyLimit).catch(() => '');
      sendError(res, new BridgeUpstreamError({ status: 404, message: 'count_tokens is not offered by this provider.' }));
      return 404;
    }
    const body = await parseMessageRequest(req);
    const { request, ctx } = adapterInput(body, sessionId, undefined);
    try {
      const result = await adapter.countTokens(request, ctx);
      sendJson(res, 200, { input_tokens: Math.max(0, Math.round(Number(result?.input_tokens) || 0)) });
      return 200;
    } catch (error) {
      const mapped = upstreamErrorFrom(error, { mapError: adapter.mapError?.bind(adapter), secrets });
      sendError(res, mapped);
      return mapped.status;
    }
  }

  function modelEntry(id) {
    return { type: 'model', id, display_name: id, created_at: '1970-01-01T00:00:00Z' };
  }

  async function handle(req, res) {
    const path = String(req.url || '').split('?')[0];
    if (!hostAllowed(req)) {
      sendError(res, new BridgeUpstreamError({ status: 403, type: 'permission_error', message: `${BRIDGE_REFUSAL_PREFIX} Host not allowed.` }));
      return note(req, 403);
    }
    if (!bridgeTokenMatches(token, presentedToken(req))) {
      sendError(res, new BridgeUpstreamError({ status: 401, message: `${BRIDGE_REFUSAL_PREFIX} wrong bridge token.` }));
      return note(req, 401);
    }
    if (req.method === 'GET' && path === '/v1/models') {
      sendJson(res, 200, { data: models.map(modelEntry), has_more: false, first_id: models[0] ?? null, last_id: models.at(-1) ?? null });
      return note(req, 200);
    }
    if (req.method === 'GET' && path.startsWith('/v1/models/')) {
      const id = decodeURIComponent(path.slice('/v1/models/'.length));
      if (models.includes(id) || models.includes(relayModelId(id))) {
        sendJson(res, 200, modelEntry(id));
        return note(req, 200);
      }
      sendError(res, new BridgeUpstreamError({ status: 404, message: `model: ${id}` }));
      return note(req, 404);
    }
    const route = req.method === 'POST' && path === '/v1/messages' ? 'messages'
      : req.method === 'POST' && path === '/v1/messages/count_tokens' ? 'count' : '';
    if (!route) {
      sendError(res, new BridgeUpstreamError({ status: 404, message: `Not found: ${req.method} ${path}` }));
      return note(req, 404);
    }
    const sessionId = String(req.headers['x-claude-code-session-id'] || '').trim();
    const sessionOk = Boolean(sessionId) && (typeof acceptSession !== 'function' || acceptSession(sessionId));
    if (!sessionOk) {
      sendError(res, new BridgeUpstreamError({ status: 403, type: 'permission_error', message: `${BRIDGE_REFUSAL_PREFIX} it serves its worker's Claude Code session only.` }));
      return note(req, 403, sessionId);
    }
    try {
      const status = route === 'messages' ? await handleMessages(req, res, sessionId) : await handleCountTokens(req, res, sessionId);
      note(req, status, sessionId);
    } catch (error) {
      const mapped = upstreamErrorFrom(error, { secrets });
      sendError(res, mapped);
      note(req, mapped.status, sessionId);
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) sendError(res, new BridgeUpstreamError({ status: 500, message: 'Model bridge failure.' }));
      else res.end();
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => { server.off('error', reject); resolve(); });
  });
  port = server.address().port;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    port,
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
        try { adapter.close?.(); } catch {}
      });
    },
  };
}
