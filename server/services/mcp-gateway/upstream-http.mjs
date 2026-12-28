'use strict';

// One MCP session with a Streamable HTTP server (MCP 2025-03-26 and later).
//
// - initialize is lazy, on the first request, offering the newest protocol
//   version the gateway speaks; the server's choice must be one of them.
// - Mcp-Session-Id is kept when the server issues one and sent on every
//   later request. A 404 on a request that carried it means the session
//   expired: the gateway initialises again, once, and repeats the request.
// - An answer is application/json or text/event-stream. A stream is read
//   until the response with the request's id; notifications and progress are
//   dropped, and a request from the server (sampling, elicitation, roots or
//   any other) is answered -32601: OAR offers the server nothing. At most
//   MCP_REFUSALS_PER_ANSWER of them per answer; the rest go unanswered.
// - The headers (the auth header and the server's extra headers, secrets
//   filled in) are asked for on every request, so a rotated secret applies
//   at the next one.
// - A body is read to `readCap` bytes at most; past it the request is
//   aborted and fails (`too_large`).
// - Every failure is an McpUpstreamError with a kind the gateway turns into
//   a tool error and a health state. Its message never holds a header value.

import { stripUnsafeCharacters } from './fence.mjs';

export const MCP_PROTOCOL_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26']);
export const MCP_CLIENT_INFO = Object.freeze({ name: 'oar-mcp-gateway', version: '1' });
// The server's own requests one answer may make the gateway refuse; the rest are dropped unanswered.
export const MCP_REFUSALS_PER_ANSWER = 8;
const QUOTE_MAX = 300;

/** The refusals one answer allows: take() is true MCP_REFUSALS_PER_ANSWER times until reset(). The HTTP and the SSE session share it. */
export function createRefusalBudget() {
  let used = 0;
  return {
    take() {
      if (used >= MCP_REFUSALS_PER_ANSWER) return false;
      used += 1;
      return true;
    },
    reset() { used = 0; },
  };
}

export class McpUpstreamError extends Error {
  /**
   * kind: down | auth | refused | rate_limited | timeout | too_large | protocol | aborted.
   * The message is OAR's sentence; a server's own words, where a kind has
   * none of its own (protocol), are in `serverText`, for the gateway to fence.
   */
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'McpUpstreamError';
    this.kind = kind;
    Object.assign(this, extra);
  }
}

/** The first `max` characters of a server's text, on one line, without control, zero-width or bidi characters. */
export function quoteServerText(text, max = QUOTE_MAX) {
  const line = stripUnsafeCharacters(String(text ?? '').replace(/\s+/g, ' ')).trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** Reads `response`'s body to at most `cap` bytes; past it, aborts via `abort` and throws too_large. */
async function readCapped(response, cap, abort) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      try { await reader.cancel(); } catch {}
      abort();
      throw new McpUpstreamError('too_large', `the answer was over ${cap} bytes`, { bytes: size });
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The JSON-RPC messages of an SSE text (`data:` lines of each event, joined). */
export function sseMessages(text) {
  const messages = [];
  for (const event of String(text).split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
    if (!data) continue;
    try { messages.push(JSON.parse(data)); } catch {}
  }
  return messages;
}

function serverMessage(body) {
  try {
    const parsed = JSON.parse(body);
    const text = parsed?.error?.message ?? parsed?.message ?? parsed?.error;
    if (typeof text === 'string') return quoteServerText(text);
  } catch {}
  return quoteServerText(body);
}

function retryAfterSeconds(value) {
  const text = String(value ?? '').trim();
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : null;
}

/**
 * @param {object} options
 * @param {string} options.url
 * @param {Function} options.headers   () => { name: value } (auth and extra headers, filled at request time)
 * @param {number} options.timeoutMs   per request
 * @param {number} options.readCap     bytes of a body read at most
 * @param {Function} [options.fetchImpl]
 * @param {Function} [options.onServerRequest]  method => void (a request the gateway refused)
 */
export function createUpstreamHttpSession({ url, headers = () => ({}), timeoutMs, readCap, fetchImpl = globalThis.fetch, onServerRequest = () => {} }) {
  let sessionId = null;
  let protocolVersion = null;
  let initializing = null;
  let nextId = 1;
  let closed = false;

  function baseHeaders() {
    const out = { ...headers(), 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (protocolVersion) out['mcp-protocol-version'] = protocolVersion;
    if (sessionId) out['mcp-session-id'] = sessionId;
    return out;
  }

  // A request the server sent us: refused, best effort.
  function refuseServerRequest(message) {
    onServerRequest(String(message.method || ''));
    const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'OAR does not offer this to MCP servers.' } });
    Promise.resolve()
      .then(() => fetchImpl(url, { method: 'POST', headers: baseHeaders(), body, signal: AbortSignal.timeout(10_000), redirect: 'error' }))
      .then((response) => response.body?.cancel?.())
      .catch(() => {});
  }

  /** POST one JSON-RPC message; for a request, its response message. */
  async function post(message, { signal = null, expectResponse = true } = {}) {
    if (closed) throw new McpUpstreamError('aborted', 'the session was closed');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new McpUpstreamError('timeout', `timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    timer.unref?.();
    const stop = () => controller.abort(new McpUpstreamError('aborted', 'the call was stopped'));
    if (signal?.aborted) stop();
    signal?.addEventListener?.('abort', stop, { once: true });
    const sentSession = sessionId;
    try {
      let response;
      try {
        response = await fetchImpl(url, { method: 'POST', headers: baseHeaders(), body: JSON.stringify(message), signal: controller.signal, redirect: 'error' });
      } catch (error) {
        if (controller.signal.aborted && controller.signal.reason instanceof McpUpstreamError) throw controller.signal.reason;
        throw new McpUpstreamError('down', `could not reach the server (${quoteServerText(error?.cause?.code || error?.code || error?.name || 'network error', 60)})`);
      }
      const issued = response.headers.get('mcp-session-id');
      if (issued && /^[\x21-\x7e]{1,256}$/.test(issued)) sessionId = issued;
      const status = response.status;
      if (status === 404 && sentSession) {
        await response.body?.cancel?.();
        throw new McpUpstreamError('expired', 'the server ended the session');
      }
      if (status === 401) {
        await response.body?.cancel?.();
        throw new McpUpstreamError('auth', 'the server refused the credential');
      }
      if (status === 429) {
        await response.body?.cancel?.();
        throw new McpUpstreamError('rate_limited', 'the server asks to slow down', { retryAfter: retryAfterSeconds(response.headers.get('retry-after')) });
      }
      if (status === 403) {
        const body = await readCapped(response, 16 * 1024, () => controller.abort()).catch(() => '');
        throw new McpUpstreamError('refused', serverMessage(body) || 'the server refused the call');
      }
      if (status >= 500) {
        await response.body?.cancel?.();
        throw new McpUpstreamError('down', `the server answered HTTP ${status}`);
      }
      if (!expectResponse) {
        await response.body?.cancel?.();
        if (status >= 400) throw new McpUpstreamError('protocol', `the server answered HTTP ${status}`);
        return null;
      }
      if (status < 200 || status >= 300) {
        await response.body?.cancel?.();
        throw new McpUpstreamError('protocol', `the server answered HTTP ${status}`);
      }
      const type = String(response.headers.get('content-type') || '').toLowerCase();
      const text = await readCapped(response, readCap, () => controller.abort());
      const messages = type.includes('text/event-stream') ? sseMessages(text) : (() => {
        try { const parsed = JSON.parse(text); return Array.isArray(parsed) ? parsed : [parsed]; } catch { return []; }
      })();
      let answer = null;
      const refusals = createRefusalBudget();
      for (const item of messages) {
        if (!item || typeof item !== 'object') continue;
        if (item.method && item.id !== undefined && item.id !== null) {
          // A few are refused; past the cap they are dropped, so one answer cannot make the gateway POST without end.
          if (refusals.take()) refuseServerRequest(item);
          continue;
        }
        if (item.id === message.id && (item.result !== undefined || item.error !== undefined)) answer = item;
      }
      if (!answer) throw new McpUpstreamError('protocol', 'the server sent no answer to the request');
      return { message: answer, bytes: Buffer.byteLength(text, 'utf8') };
    } catch (error) {
      if (error instanceof McpUpstreamError) throw error;
      if (controller.signal.aborted && controller.signal.reason instanceof McpUpstreamError) throw controller.signal.reason;
      throw new McpUpstreamError('down', 'the connection to the server failed');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', stop);
    }
  }

  async function initialize(signal) {
    sessionId = null;
    protocolVersion = null;
    const id = nextId++;
    const { message } = await post({
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: { protocolVersion: MCP_PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo: MCP_CLIENT_INFO },
    }, { signal });
    // The server's words go in serverText, never in the message: the gateway fences them for the agent.
    if (message.error) throw new McpUpstreamError('protocol', 'initialize failed', { serverText: quoteServerText(message.error.message || 'error') });
    const chosen = message.result?.protocolVersion;
    if (!MCP_PROTOCOL_VERSIONS.includes(chosen)) {
      throw new McpUpstreamError('protocol', 'the server speaks an MCP version OAR does not', { serverText: quoteServerText(typeof chosen === 'string' ? chosen : 'unknown', 40) });
    }
    protocolVersion = chosen;
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { signal, expectResponse: false });
    return message.result;
  }

  function ready(signal) {
    if (protocolVersion) return Promise.resolve();
    initializing ??= initialize(signal).finally(() => { initializing = null; });
    return initializing;
  }

  return {
    /** The result of `method`, or an McpUpstreamError (a JSON-RPC error comes back as kind `rpc`). */
    async request(method, params = {}, { signal = null } = {}) {
      await ready(signal);
      const send = () => post({ jsonrpc: '2.0', id: nextId++, method, params }, { signal });
      let answer;
      try {
        answer = await send();
      } catch (error) {
        if (error?.kind !== 'expired') throw error;
        protocolVersion = null;
        await ready(signal);
        try {
          answer = await send();
        } catch (again) {
          if (again?.kind === 'expired') throw new McpUpstreamError('down', 'the server ended the session again');
          throw again;
        }
      }
      if (answer.message.error) {
        throw new McpUpstreamError('rpc', quoteServerText(answer.message.error.message || 'the server answered an error'), { code: answer.message.error.code });
      }
      return { result: answer.message.result, bytes: answer.bytes };
    },

    /** The protocol version agreed, or null before initialize. */
    protocolVersion: () => protocolVersion,
    sessionId: () => sessionId,

    /** Ends the session (DELETE with its id, best effort). */
    close() {
      if (closed) return;
      closed = true;
      if (!sessionId) return;
      const ending = { ...headers(), 'mcp-session-id': sessionId };
      if (protocolVersion) ending['mcp-protocol-version'] = protocolVersion;
      Promise.resolve()
        .then(() => fetchImpl(url, { method: 'DELETE', headers: ending, signal: AbortSignal.timeout(5_000), redirect: 'error' }))
        .then((response) => response.body?.cancel?.())
        .catch(() => {});
    },
  };
}
