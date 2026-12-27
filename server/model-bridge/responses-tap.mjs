// The Codex worker's loopback Responses tap: the only way from a Codex
// app-server to OpenAI. Codex holds no key; its one model provider (`oar`,
// codex-config.mjs) points here, and the tap forwards to OpenAI with the key
// only the worker holds.
//
// - Binds 127.0.0.1 on a free port. Every request must carry a Host of that
//   address (no DNS rebinding from a browser) and `Authorization: Bearer
//   <tap token>` (32 random bytes per worker start, compared in constant time).
// - Routes (TAP_ROUTES): POST /v1/responses and /v1/responses/compact, GET
//   /v1/models. Anything else is a 404 and never leaves the machine.
// - Forwarding: the request body byte for byte and the request's own headers
//   except hop-by-hop ones, Host, cookies and any credential header, which
//   the tap replaces with the key. The answer comes back unchanged (status,
//   the upstream's content headers, the body as it streams); `accept-encoding:
//   identity` keeps it plain so the tap can read the usage on the way.
// - Metering: each answered call's `usage` (from `response.completed`,
//   `.failed` or `.incomplete` in a stream, read as the event passes, or the
//   JSON body) goes to onUsage,
//   sub-agent threads included: one point for every call Codex makes.
// - beforeCall may refuse a call (the monthly spend cap): the tap answers it
//   itself, in OpenAI's error shape, and nothing goes upstream.
// - rewriteBody may hand back another body for a call; retryOnce, given a
//   4xx answer, another body to send once in its place, before Codex sees
//   the error (the reasoning summary an unverified organization is refused).
// - The key and the token are cut from every error text the tap writes or
//   reports (scrubOpenAIKey); no body is ever logged.
import http from 'node:http';
import https from 'node:https';
import { StringDecoder } from 'node:string_decoder';

import { bridgeTokenMatches, createBridgeToken } from './bridge-server.mjs';
import { OPENAI_KEY_SCRUBBED, scrubOpenAIKey } from '../../shared/openai-key-scrub.mjs';

export const TAP_DEFAULT_BASE_URL = 'https://api.openai.com/v1';
export const TAP_BODY_LIMIT_BYTES = 64 * 1024 * 1024;
const ERROR_BODY_LIMIT = 256 * 1024;

/** `METHOD /path` (below /v1) -> the upstream path below the base URL. */
export const TAP_ROUTES = Object.freeze({
  'POST /v1/responses': '/responses',
  'POST /v1/responses/compact': '/responses/compact',
  'GET /v1/models': '/models',
});

// Request headers that never go upstream: hop-by-hop, the tap's own address,
// cookies, and every credential (the tap sets the one it means).
const DROPPED_REQUEST_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade',
  'content-length', 'accept-encoding', 'expect',
  'authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'cookie',
  'openai-organization', 'openai-project',
]);
const DROPPED_RESPONSE_HEADERS = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'set-cookie', 'alt-svc', 'strict-transport-security',
]);

function scrubber(secrets) {
  const list = secrets.filter((secret) => String(secret || '').length >= 6);
  return (text) => {
    let out = String(text ?? '');
    for (const secret of list) out = scrubOpenAIKey(out, secret);
    return out;
  };
}

function sendOpenAIError(res, status, { message, type = 'invalid_request_error', code = null }, extraHeaders = {}) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const text = JSON.stringify({ error: { message, type, param: null, code } });
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store', ...extraHeaders });
  res.end(text);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('Request body too large for the OAR tap.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** The fields of a Responses `usage` OAR books, or null. */
export function tapUsageFrom(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const n = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.floor(Number(value)) : 0);
  return {
    inputTokens: n(usage.input_tokens),
    cachedInputTokens: n(usage.input_tokens_details?.cached_tokens),
    outputTokens: n(usage.output_tokens),
    reasoningTokens: n(usage.output_tokens_details?.reasoning_tokens),
    totalTokens: n(usage.total_tokens),
  };
}

/** Reads SSE frames as they pass and hands each JSON data payload to `onEvent`. */
export function createSseReader(onEvent) {
  // A UTF-8 character split across two chunks is joined, not mangled.
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const flushFrame = (frame) => {
    const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
    if (!data || data === '[DONE]') return;
    try { onEvent(JSON.parse(data)); } catch {}
  };
  return {
    push(chunk) {
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      let at;
      while ((at = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const frame = buffer.slice(0, at);
        buffer = buffer.slice(at).replace(/^\r?\n\r?\n/, '');
        flushFrame(frame);
      }
      // A frame never grows without bound: one over 16 MiB is dropped.
      if (buffer.length > 16 * 1024 * 1024) buffer = '';
    },
    end() {
      buffer += decoder.end();
      if (buffer.trim()) flushFrame(buffer);
      buffer = '';
    },
  };
}

const TERMINAL_EVENTS = new Set(['response.completed', 'response.failed', 'response.incomplete']);

/**
 * @param {object} options
 * @param {string} options.apiKey the OpenAI key (held by the worker only)
 * @param {string} [options.baseUrl] OpenAI's base URL, the openai_base_url setting
 * @param {string} [options.token] default: a fresh one
 * @param {(call: {method, path}) => (null|{status?: number, message: string, code?: string, type?: string})} [options.beforeCall]
 * @param {(info: {path, model, responseId, status, usage}) => void} [options.onUsage]
 * @param {(info: {method, path, status}) => void} [options.onRequest]
 * @param {(info: {path, status, type, code, message}) => void} [options.onUpstreamError] the message scrubbed
 * @param {(route: string, body: Buffer) => (Buffer|null)} [options.rewriteBody]
 * @param {(info: {path, status, type, code, message}, body: Buffer) => (Buffer|null)} [options.retryOnce]
 * @returns {Promise<{baseUrl: string, token: string, port: number, close(): Promise<void>}>}
 */
export async function startResponsesTap({
  apiKey,
  baseUrl = TAP_DEFAULT_BASE_URL,
  token = createBridgeToken(),
  beforeCall = null,
  onUsage = null,
  onRequest = null,
  onUpstreamError = null,
  rewriteBody = null,
  retryOnce = null,
  host = '127.0.0.1',
  bodyLimit = TAP_BODY_LIMIT_BYTES,
  agents = null,
} = {}) {
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('codex tap: no OpenAI key');
  if (!token || String(token).length < 16) throw new Error('codex tap: token too short');
  if (host !== '127.0.0.1') throw new Error('codex tap: binds 127.0.0.1 only');
  let upstream;
  try {
    upstream = new URL(String(baseUrl || TAP_DEFAULT_BASE_URL).replace(/\/+$/, ''));
  } catch {
    throw new Error('codex tap: the OpenAI base URL is not a URL');
  }
  if (upstream.protocol !== 'https:' && upstream.protocol !== 'http:') throw new Error('codex tap: the OpenAI base URL must be http(s)');
  const scrub = scrubber([key, token]);
  const transport = upstream.protocol === 'https:' ? https : http;
  let port = 0;
  const sockets = new Set();
  const inflight = new Set();

  const call = (fn, info) => {
    if (typeof fn !== 'function') return;
    try { fn(info); } catch {}
  };
  // A body hook's answer: a non-empty Buffer, else null.
  const hook = (fn, ...args) => {
    if (typeof fn !== 'function') return null;
    try {
      const next = fn(...args);
      return Buffer.isBuffer(next) && next.length ? next : null;
    } catch {
      return null;
    }
  };

  function hostAllowed(req) {
    const value = String(req.headers.host || '').toLowerCase();
    return value === `127.0.0.1:${port}` || value === `localhost:${port}`;
  }

  function presented(req) {
    const match = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
    return match ? match[1].trim() : '';
  }

  function upstreamHeaders(req, length) {
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase();
      if (DROPPED_REQUEST_HEADERS.has(lower) || lower.startsWith('x-oar-')) continue;
      headers[lower] = value;
    }
    headers.authorization = `Bearer ${key}`;
    headers['accept-encoding'] = 'identity';
    if (length != null) headers['content-length'] = String(length);
    return headers;
  }

  function finishUsage(path, status, terminal) {
    const response = terminal?.response && typeof terminal.response === 'object' ? terminal.response : terminal;
    const usage = tapUsageFrom(response?.usage);
    if (!usage) return;
    call(onUsage, {
      path,
      status,
      model: typeof response?.model === 'string' ? response.model : '',
      responseId: typeof response?.id === 'string' ? response.id : '',
      responseStatus: typeof response?.status === 'string' ? response.status : '',
      usage,
    });
  }

  function forward(req, res, route, upstreamPath, body, attempt = 0) {
    const query = String(req.url || '').includes('?') ? String(req.url).slice(String(req.url).indexOf('?')) : '';
    const target = new URL(`${upstream.pathname.replace(/\/+$/, '')}${upstreamPath}${query}`, upstream.origin);
    const options = {
      method: req.method,
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      path: `${target.pathname}${target.search}`,
      headers: upstreamHeaders(req, body ? body.length : (req.method === 'GET' ? null : 0)),
      ...(agents ? { agent: agents[target.protocol] } : {}),
    };
    const outgoing = transport.request(options);
    inflight.add(outgoing);
    const done = () => inflight.delete(outgoing);
    // Codex hung up (interrupt, crash): the upstream call ends with it.
    res.on('close', () => {
      if (!res.writableFinished) outgoing.destroy();
      done();
    });
    outgoing.on('error', (error) => {
      done();
      const message = `the OAR tap could not reach OpenAI: ${scrub(error?.code || error?.message || error)}`;
      call(onUpstreamError, { path: route, status: 502, type: 'network', code: String(error?.code || ''), message });
      call(onRequest, { method: req.method, path: route, status: 502 });
      sendOpenAIError(res, 502, { message, type: 'server_error', code: 'oar_tap_network' });
    });
    outgoing.on('response', (incoming) => {
      const status = incoming.statusCode || 502;
      const headers = {};
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (!DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) headers[name] = value;
      }
      const isStream = /text\/event-stream/i.test(String(incoming.headers['content-type'] || ''));
      if (status >= 400) {
        // An error body is read whole, so the key can be cut from it.
        const chunks = [];
        let size = 0;
        incoming.on('data', (chunk) => {
          size += chunk.length;
          if (size <= ERROR_BODY_LIMIT) chunks.push(chunk);
        });
        incoming.on('end', () => {
          done();
          const raw = Buffer.concat(chunks).toString('utf8');
          const text = scrub(raw);
          let parsed = null;
          try { parsed = JSON.parse(text); } catch {}
          const error = parsed?.error && typeof parsed.error === 'object' ? parsed.error : null;
          const info = {
            path: route,
            status,
            type: typeof error?.type === 'string' ? error.type : '',
            code: typeof error?.code === 'string' ? error.code : '',
            message: typeof error?.message === 'string' ? error.message : text.slice(0, 500),
          };
          call(onRequest, { method: req.method, path: route, status });
          // Codex may have hung up while the body was read: no resend for it.
          const again = attempt === 0 && status < 500 && body && !res.headersSent && !res.destroyed ? hook(retryOnce, info, body) : null;
          if (again) {
            forward(req, res, route, upstreamPath, again, 1);
            return;
          }
          call(onUpstreamError, info);
          if (res.headersSent || res.destroyed) return;
          delete headers['content-encoding'];
          res.writeHead(status, { ...headers, 'content-length': Buffer.byteLength(text) });
          res.end(text);
        });
        incoming.on('error', () => { done(); res.destroy(); });
        return;
      }
      res.writeHead(status, headers);
      // A stream is metered at its terminal event, not at the end of the
      // body: Codex hangs up as soon as it has read `response.completed`,
      // which destroys this request before 'end' fires on most calls.
      let metered = false;
      const reader = isStream ? createSseReader((event) => {
        if (metered || !TERMINAL_EVENTS.has(event?.type)) return;
        metered = true;
        finishUsage(route, status, event);
      }) : null;
      const chunks = [];
      let size = 0;
      incoming.on('data', (chunk) => {
        res.write(chunk);
        if (reader) reader.push(chunk);
        else if (route !== 'GET /v1/models') {
          size += chunk.length;
          if (size <= bodyLimit) chunks.push(chunk);
        }
      });
      incoming.on('end', () => {
        done();
        res.end();
        if (reader) reader.end();
        else if (chunks.length) {
          try { finishUsage(route, status, JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch {}
        }
        call(onRequest, { method: req.method, path: route, status });
      });
      incoming.on('error', () => { done(); res.destroy(); });
    });
    outgoing.end(body || undefined);
  }

  async function handle(req, res) {
    const pathname = String(req.url || '').split('?')[0].replace(/\/+$/, '');
    const route = `${String(req.method || '').toUpperCase()} ${pathname}`;
    if (!hostAllowed(req)) {
      sendOpenAIError(res, 403, { message: 'The OAR tap refused the request: Host not allowed.', type: 'permission_error', code: 'oar_tap_host' });
      return call(onRequest, { method: req.method, path: pathname, status: 403 });
    }
    if (!bridgeTokenMatches(token, presented(req))) {
      sendOpenAIError(res, 401, { message: 'The OAR tap refused the request: wrong tap token.', type: 'authentication_error', code: 'oar_tap_token' });
      return call(onRequest, { method: req.method, path: pathname, status: 401 });
    }
    const upstreamPath = Object.prototype.hasOwnProperty.call(TAP_ROUTES, route) ? TAP_ROUTES[route] : null;
    if (!upstreamPath) {
      req.resume();
      sendOpenAIError(res, 404, { message: `The OAR tap does not forward ${route}.`, code: 'oar_tap_route' });
      return call(onRequest, { method: req.method, path: pathname, status: 404 });
    }
    let body = null;
    if (req.method === 'POST') {
      try {
        body = await readBody(req, bodyLimit);
      } catch (error) {
        sendOpenAIError(res, error?.status || 400, { message: scrub(error?.message || 'The request could not be read.') });
        return call(onRequest, { method: req.method, path: route, status: error?.status || 400 });
      }
    } else {
      req.resume();
    }
    let refused = null;
    if (typeof beforeCall === 'function') {
      try {
        refused = await beforeCall({ method: req.method, path: route });
      } catch {
        refused = { status: 503, message: 'The OAR tap could not check the spend cap.', code: 'oar_tap_cap_check' };
      }
    }
    if (refused) {
      const status = Number.isInteger(refused.status) ? refused.status : 429;
      const error = {
        message: scrub(refused.message || 'OAR refused the call.'),
        type: refused.type || 'insufficient_quota',
        code: refused.code || 'oar_spend_cap',
      };
      sendOpenAIError(res, status, error);
      // Reported like an upstream error, so the turn's failure names the cap.
      call(onUpstreamError, { path: route, status, ...error });
      return call(onRequest, { method: req.method, path: route, status });
    }
    forward(req, res, route, upstreamPath, (body && hook(rewriteBody, route, body)) || body);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      sendOpenAIError(res, 500, { message: `The OAR tap failed: ${scrub(error?.message || error)}`, type: 'server_error', code: 'oar_tap_error' });
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const bound = server.address();
  port = bound.port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    port,
    // The address the listener is bound to (always 127.0.0.1).
    address: bound.address,
    token,
    scrub,
    close() {
      for (const outgoing of inflight) outgoing.destroy();
      return new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      });
    },
  };
}

export { OPENAI_KEY_SCRUBBED };
