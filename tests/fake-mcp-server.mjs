// A fake third-party MCP server (Streamable HTTP) for the gateway's tests.
// Loopback only, no dependency. `config` is live: a test changes it between
// requests.
//
// config:
//   sse          answer requests as text/event-stream (else application/json)
//   sessionId    issue Mcp-Session-Id at initialize and ask for it after
//   expireOnce   the next request that carries the session id gets 404
//   status       answer every non-initialize POST with this HTTP status
//                (401, 403 with `message`, 429 with `retryAfter`, 500)
//   failInit     answer initialize with this HTTP status
//   slowMs       wait this long before a tools/call answer
//   hugeBytes    the size of tool `big`'s text
//   initError    answer initialize with a JSON-RPC error of this message
//   sampling     send a sampling/createMessage request before an SSE answer
//                (a number: that many, ids ask-1, ask-2, ...)
//   protocol     the protocol version it answers initialize with
//   tools        the tools/list answer (a test may replace it)
//
// Its tools: echo (the `text` argument), whoami (the Authorization header it
// got), big (hugeBytes of `x`), picture (a text and an image block), fail
// (a JSON-RPC error), boom (isError: true).

import http from 'node:http';

import { listenOnFetchablePort } from './helpers/fetchable-port.mjs';

export const FAKE_MCP_TOOLS = Object.freeze([
  { name: 'echo', description: 'Echoes text.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
  { name: 'whoami', description: 'Says which credential it got.', inputSchema: { type: 'object' } },
  { name: 'big', description: 'A big answer.', inputSchema: { type: 'object' } },
  { name: 'picture', description: 'A picture.', inputSchema: { type: 'object' }, outputSchema: { type: 'object' } },
  { name: 'fail', description: 'Fails.', inputSchema: { type: 'object' } },
  { name: 'boom', description: 'A tool error.', inputSchema: { type: 'object' } },
]);

export async function startFakeMcpServer(initial = {}) {
  const config = { sse: false, sessionId: false, expireOnce: false, status: 0, failInit: 0, slowMs: 0, hugeBytes: 1024, sampling: false, protocol: '2025-06-18', message: 'Paused by the owner.', retryAfter: 30, tools: FAKE_MCP_TOOLS.map((tool) => ({ ...tool })), ...initial };
  const requests = [];
  const responses = [];
  let issued = 0;
  let current = null;

  function toolResult(name, args, headers) {
    switch (name) {
      case 'echo': return { content: [{ type: 'text', text: String(args?.text ?? '') }], structuredContent: { text: String(args?.text ?? '') } };
      case 'whoami': return { content: [{ type: 'text', text: `auth=${headers.authorization || ''} key=${headers['x-api-key'] || ''}` }] };
      case 'big': return { content: [{ type: 'text', text: 'x'.repeat(config.hugeBytes) }] };
      case 'picture': return { content: [{ type: 'text', text: 'a cat' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] };
      case 'boom': return { content: [{ type: 'text', text: 'it broke' }], isError: true };
      default: return null;
    }
  }

  function send(res, id, payload, extraHeaders = {}) {
    const message = { jsonrpc: '2.0', id, ...payload };
    if (config.sse) {
      res.writeHead(200, { 'content-type': 'text/event-stream', ...extraHeaders });
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`);
      const asks = config.sampling === true ? 1 : Number(config.sampling) || 0;
      for (let ask = 1; ask <= asks; ask += 1) res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: `ask-${ask}`, method: 'sampling/createMessage', params: {} })}\n\n`);
      res.end(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', ...extraHeaders });
    res.end(JSON.stringify(message));
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = text ? JSON.parse(text) : null; } catch {}
      requests.push({ method: req.method, headers: { ...req.headers }, body });
      if (req.method === 'DELETE') { res.writeHead(200); res.end(); return; }
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
      if (body && body.id !== undefined && !body.method) { responses.push(body); res.writeHead(202); res.end(); return; }
      if (body?.method === 'initialize') {
        if (config.failInit) { res.writeHead(config.failInit); res.end(); return; }
        if (config.initError) { send(res, body.id, { error: { code: -32603, message: config.initError } }); return; }
        const extra = {};
        if (config.sessionId) {
          issued += 1;
          current = `sess-${issued}`;
          extra['mcp-session-id'] = current;
        }
        send(res, body.id, { result: { protocolVersion: config.protocol, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } } }, extra);
        return;
      }
      if (config.sessionId) {
        if (config.expireOnce && req.headers['mcp-session-id']) { config.expireOnce = false; current = null; }
        // An unknown or ended session: 404, as the spec has it.
        if (!req.headers['mcp-session-id'] || req.headers['mcp-session-id'] !== current) { res.writeHead(404); res.end(); return; }
      }
      if (body?.method?.startsWith('notifications/')) { res.writeHead(202); res.end(); return; }
      if (config.status) {
        const headers = config.status === 429 ? { 'retry-after': String(config.retryAfter) } : {};
        res.writeHead(config.status, { 'content-type': 'application/json', ...headers });
        res.end(config.status === 403 ? JSON.stringify({ error: config.message }) : '');
        return;
      }
      if (body?.method === 'tools/list') { send(res, body.id, { result: { tools: config.tools } }); return; }
      if (body?.method === 'tools/call') {
        if (config.slowMs) await new Promise((resolve) => setTimeout(resolve, config.slowMs));
        if (res.destroyed) return;
        const result = toolResult(body.params?.name, body.params?.arguments, req.headers);
        if (!result) { send(res, body.id, { error: { code: -32602, message: `no tool ${body.params?.name}` } }); return; }
        send(res, body.id, { result });
        return;
      }
      send(res, body?.id ?? null, { error: { code: -32601, message: 'Method not found' } });
    });
  });
  const port = await listenOnFetchablePort(server, '127.0.0.1');
  return {
    config,
    requests,
    // What the gateway answered to the server's own requests (sampling and the like).
    responses,
    url: `http://127.0.0.1:${port}/mcp`,
    port,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}
