'use strict';

// One MCP session with a legacy SSE server (MCP 2024-11-05, plan §7.3).
//
// - The stream opens lazily, on the first request: GET <url> for
//   text/event-stream. Its first `endpoint` event names where to POST; that
//   URL must be on the server's own origin, so the headers (the credential)
//   never go to another host. No redirect is followed, on the GET or a POST.
// - Each request is POSTed there; its answer comes as a `message` event on
//   the stream and is matched by id. Notifications and progress are
//   dropped, and a request from the server is answered -32601: OAR offers
//   the server nothing. As over HTTP, at most MCP_REFUSALS_PER_ANSWER of
//   them between two answers, and no more than that many refusals POSTed
//   at once; the rest go unanswered.
// - An event over `readCap` bytes ends the stream (`too_large`); a stream
//   that ends or breaks fails what waits on it (`down`), and the next
//   request opens a new stream and initialises again.
// - The headers are asked for at every GET and POST, so a rotated secret
//   applies at the next one.
// - The gateway closes an idle session after 10 minutes (downstream sweep);
//   close() ends the stream.
// - Every failure is an McpUpstreamError like the HTTP session's; its
//   message never holds a header value.

import { MCP_CLIENT_INFO, MCP_PROTOCOL_VERSIONS, MCP_REFUSALS_PER_ANSWER, McpUpstreamError, createRefusalBudget, quoteServerText } from './upstream-http.mjs';

/** The versions a legacy SSE server may answer: the one it was made for, or a newer one OAR speaks. */
export const MCP_SSE_PROTOCOL_VERSIONS = Object.freeze(['2024-11-05', ...MCP_PROTOCOL_VERSIONS]);

/** The POST endpoint an `endpoint` event names, resolved against `url`; null unless on the same origin. */
export function sseEndpoint(url, data) {
  let base;
  let target;
  try {
    base = new URL(url);
    target = new URL(String(data ?? '').trim(), base);
  } catch {
    return null;
  }
  if (target.origin !== base.origin) return null;
  if (target.username || target.password) return null;
  return target.href;
}

/**
 * An incremental SSE parser: write(text) → the complete events so far,
 * each { event, data, bytes }. An event past `cap` bytes throws too_large,
 * a line not ended yet counted with it.
 *
 * Linear in what it is fed: each chunk is scanned once, from where the last
 * one ended (a \r at the end of a chunk takes a \n first in the next), and
 * the bytes of a line not ended yet are kept as a running count. `stats`
 * ({ scanned, measured }, code units) counts that work, for the tests.
 */
export function createSseParser(cap, stats = null) {
  let parts = []; // the line not ended yet, as it came
  let partBytes = 0;
  let afterCr = false;
  let event = '';
  let data = [];
  let bytes = 0;
  const reset = () => { event = ''; data = []; bytes = 0; };
  const tooLarge = (count) => new McpUpstreamError('too_large', `an event was over ${cap} bytes`, { bytes: count });
  const byteLength = (text) => {
    if (stats) stats.measured += text.length;
    return Buffer.byteLength(text, 'utf8');
  };
  // The index of the next \r or \n in text from `from`, or -1.
  const lineEnd = (text, from) => {
    for (let at = from; at < text.length; at += 1) {
      const code = text.charCodeAt(at);
      if (code === 10 || code === 13) {
        if (stats) stats.scanned += at + 1 - from;
        return at;
      }
    }
    if (stats) stats.scanned += text.length - from;
    return -1;
  };
  return {
    write(text) {
      const out = [];
      let start = 0;
      if (afterCr && text.length) {
        afterCr = false;
        if (text.charCodeAt(0) === 10) start = 1;
      }
      for (;;) {
        const at = lineEnd(text, start);
        if (at < 0) break;
        const piece = text.slice(start, at);
        const line = parts.length ? parts.join('') + piece : piece;
        const lineBytes = partBytes + byteLength(piece);
        parts = [];
        partBytes = 0;
        if (text.charCodeAt(at) === 13 && at + 1 === text.length) afterCr = true;
        start = at + (text.charCodeAt(at) === 13 && text.charCodeAt(at + 1) === 10 ? 2 : 1);
        if (line === '') {
          if (data.length) out.push({ event: event || 'message', data: data.join('\n'), bytes });
          reset();
          continue;
        }
        bytes += lineBytes + 1;
        if (bytes > cap) throw tooLarge(bytes);
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
      }
      if (start < text.length) {
        const rest = text.slice(start);
        parts.push(rest);
        partBytes += byteLength(rest);
      }
      if (partBytes + bytes > cap) throw tooLarge(partBytes + bytes);
      return out;
    },
  };
}

/** The owner's headers with `name` set to the stream's own value, whatever case the owner wrote it in. */
export function withHeader(base, name, value) {
  const out = {};
  for (const [key, entry] of Object.entries(base || {})) if (key.toLowerCase() !== name) out[key] = entry;
  out[name] = value;
  return out;
}

function statusError(status) {
  if (status === 401) return new McpUpstreamError('auth', 'the server refused the credential');
  if (status === 403) return new McpUpstreamError('refused', 'the server refused the call');
  if (status === 429) return new McpUpstreamError('rate_limited', 'the server asks to slow down');
  if (status >= 500) return new McpUpstreamError('down', `the server answered HTTP ${status}`);
  return new McpUpstreamError('protocol', `the server answered HTTP ${status}`);
}

/**
 * @param {object} options
 * @param {string} options.url        the SSE stream's URL
 * @param {Function} options.headers  () => { name: value } (filled at request time)
 * @param {number} options.timeoutMs  per request (and for the stream to name its endpoint)
 * @param {number} options.readCap    bytes of one event at most
 * @param {Function} [options.fetchImpl]
 * @param {Function} [options.onServerRequest]  method => void
 */
export function createUpstreamSseSession({ url, headers = () => ({}), timeoutMs, readCap, fetchImpl = globalThis.fetch, onServerRequest = () => {} }) {
  let stream = null; // { controller, endpoint: Promise<string>, ended }
  let protocolVersion = null;
  let initializing = null;
  let nextId = 1;
  let closed = false;
  const pending = new Map(); // id → { resolve, reject }

  function failPending(error) {
    for (const [id, waiter] of pending) {
      pending.delete(id);
      waiter.reject(error);
    }
  }

  function endStream(current, error) {
    if (!current || current.ended) return;
    current.ended = true;
    try { current.controller.abort(); } catch {}
    if (stream === current) {
      stream = null;
      protocolVersion = null;
    }
    current.failEndpoint(error);
    failPending(error);
  }

  // A request the server sent: refused within the stream's budget, else dropped unanswered.
  function refuseServerRequest(current, message) {
    if (current.refusing >= MCP_REFUSALS_PER_ANSWER) return;
    if (!current.refusals.take()) return;
    onServerRequest(String(message.method || ''));
    current.refusing += 1;
    current.endpoint
      .then((endpoint) => send(endpoint, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'OAR does not offer this to MCP servers.' } }, AbortSignal.timeout(10_000)))
      .catch(() => {})
      .finally(() => { current.refusing -= 1; });
  }

  function onMessage(current, data, bytes) {
    let item;
    try { item = JSON.parse(data); } catch { return; }
    for (const message of Array.isArray(item) ? item : [item]) {
      if (!message || typeof message !== 'object') continue;
      if (message.method && message.id !== undefined && message.id !== null) {
        refuseServerRequest(current, message);
        continue;
      }
      if (message.result === undefined && message.error === undefined) continue;
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      // An answer to one of OAR's requests: the server may ask a few things again.
      current.refusals.reset();
      waiter.resolve({ message, bytes });
    }
  }

  async function pump(current, response) {
    const parser = createSseParser(readCap);
    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const event of parser.write(decoder.decode(value, { stream: true }))) {
          if (event.event === 'endpoint') {
            const endpoint = sseEndpoint(url, event.data);
            if (!endpoint) throw new McpUpstreamError('protocol', 'the server named an endpoint on another host or an invalid one');
            current.setEndpoint(endpoint);
          } else if (event.event === 'message') {
            onMessage(current, event.data, event.bytes);
          }
        }
      }
      endStream(current, new McpUpstreamError('down', 'the server ended the stream'));
    } catch (error) {
      try { await reader.cancel(); } catch {}
      endStream(current, error instanceof McpUpstreamError ? error : new McpUpstreamError('down', 'the stream to the server broke'));
    }
  }

  function open() {
    if (stream) return stream;
    const controller = new AbortController();
    const current = { controller, ended: false, refusals: createRefusalBudget(), refusing: 0 };
    current.endpoint = new Promise((resolve, reject) => {
      current.setEndpoint = (endpoint) => { current.setEndpoint = () => {}; resolve(endpoint); };
      current.failEndpoint = reject;
    });
    current.endpoint.catch(() => {});
    stream = current;
    const timer = setTimeout(() => endStream(current, new McpUpstreamError('timeout', `the server named no endpoint within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    timer.unref?.();
    current.endpoint.finally(() => clearTimeout(timer)).catch(() => {});
    Promise.resolve()
      .then(() => fetchImpl(url, { method: 'GET', headers: withHeader(headers(), 'accept', 'text/event-stream'), signal: controller.signal, redirect: 'error' }))
      .then((response) => {
        if (current.ended) { response.body?.cancel?.().catch?.(() => {}); return; }
        if (response.status !== 200) {
          response.body?.cancel?.().catch?.(() => {});
          endStream(current, statusError(response.status));
          return;
        }
        const type = String(response.headers.get('content-type') || '').toLowerCase();
        if (!type.includes('text/event-stream') || !response.body) {
          response.body?.cancel?.().catch?.(() => {});
          endStream(current, new McpUpstreamError('protocol', 'the server did not answer with an event stream'));
          return;
        }
        pump(current, response);
      }, (error) => {
        endStream(current, new McpUpstreamError('down', `could not reach the server (${quoteServerText(error?.cause?.code || error?.code || error?.name || 'network error', 60)})`));
      });
    return current;
  }

  /** POST one message to the endpoint; the answer, if any, comes on the stream. */
  async function send(endpoint, message, signal) {
    let response;
    try {
      response = await fetchImpl(endpoint, { method: 'POST', headers: withHeader(headers(), 'content-type', 'application/json'), body: JSON.stringify(message), signal, redirect: 'error' });
    } catch (error) {
      if (signal?.aborted && signal.reason instanceof McpUpstreamError) throw signal.reason;
      throw new McpUpstreamError('down', `could not reach the server (${quoteServerText(error?.cause?.code || error?.code || error?.name || 'network error', 60)})`);
    }
    try { await response.body?.cancel?.(); } catch {}
    if (response.status < 200 || response.status >= 300) throw statusError(response.status);
  }

  /** One request: POSTed, its answer awaited on the stream. */
  async function exchange(method, params, signal) {
    if (closed) throw new McpUpstreamError('aborted', 'the session was closed');
    const current = open();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new McpUpstreamError('timeout', `timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    timer.unref?.();
    const stop = () => controller.abort(new McpUpstreamError('aborted', 'the call was stopped'));
    if (signal?.aborted) stop();
    signal?.addEventListener?.('abort', stop, { once: true });
    const id = nextId++;
    try {
      const aborted = new Promise((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
      });
      aborted.catch(() => {});
      const endpoint = await Promise.race([current.endpoint, aborted]);
      const answer = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      answer.catch(() => {});
      await Promise.race([send(endpoint, { jsonrpc: '2.0', id, method, params }, controller.signal), aborted]);
      return await Promise.race([answer, aborted]);
    } catch (error) {
      if (pending.delete(id) && controller.signal.aborted && stream === current) {
        current.endpoint.then((endpoint) => send(endpoint, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: String(controller.signal.reason?.kind || 'stopped') } }, AbortSignal.timeout(5_000))).catch(() => {});
      }
      throw error;
    } finally {
      pending.delete(id);
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', stop);
    }
  }

  async function initialize(signal) {
    protocolVersion = null;
    const current = open();
    const { message } = await exchange('initialize', { protocolVersion: MCP_SSE_PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo: MCP_CLIENT_INFO }, signal);
    if (message.error) throw new McpUpstreamError('protocol', `initialize failed: ${quoteServerText(message.error.message || 'error')}`);
    const chosen = message.result?.protocolVersion;
    if (!MCP_SSE_PROTOCOL_VERSIONS.includes(chosen)) {
      endStream(current, new McpUpstreamError('protocol', 'initialize was refused'));
      throw new McpUpstreamError('protocol', `the server speaks MCP ${quoteServerText(chosen || 'unknown', 40)}, which OAR does not`);
    }
    const endpoint = await current.endpoint;
    await send(endpoint, { jsonrpc: '2.0', method: 'notifications/initialized' }, AbortSignal.timeout(timeoutMs));
    if (stream === current) protocolVersion = chosen;
    return message.result;
  }

  function ready(signal) {
    if (protocolVersion && stream) return Promise.resolve();
    initializing ??= initialize(signal).finally(() => { initializing = null; });
    return initializing;
  }

  return {
    /** The result of `method`, or an McpUpstreamError (a JSON-RPC error comes back as kind `rpc`). */
    async request(method, params = {}, { signal = null } = {}) {
      await ready(signal);
      // The stream broke after initialize: a new one would be uninitialised.
      if (!protocolVersion || !stream) throw new McpUpstreamError('down', 'the stream to the server ended');
      const { message, bytes } = await exchange(method, params, signal);
      if (message.error) {
        throw new McpUpstreamError('rpc', quoteServerText(message.error.message || 'the server answered an error'), { code: message.error.code });
      }
      return { result: message.result, bytes };
    },

    /** The protocol version agreed, or null before initialize. */
    protocolVersion: () => protocolVersion,
    sessionId: () => null,
    /** Whether a stream is open now. */
    running: () => !!stream && !stream.ended,

    /** Ends the stream; what waits on it fails. */
    close() {
      if (closed) return;
      closed = true;
      endStream(stream, new McpUpstreamError('aborted', 'the session was closed'));
    },
  };
}
