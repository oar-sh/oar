// A fake legacy MCP server (HTTP+SSE, protocol 2024-11-05) for the
// gateway's tests. Loopback only, no dependency. `config` is live.
//
// GET /sse opens the stream and sends `endpoint` first; POST /messages?s=N
// takes the messages and answers on stream N.
//
// config:
//   endpoint     what the endpoint event names (default: /messages?s=N)
//   noEndpoint   never send the endpoint event
//   getStatus    answer the GET with this HTTP status
//   contentType  the GET's content type (default text/event-stream)
//   postStatus   answer every POST but initialize with this HTTP status
//   protocol     the protocol version it answers initialize with
//   slowMs       wait this long before a tools/call answer
//   hugeBytes    the size of tool `big`'s text
//   sampling     send a sampling/createMessage request before each answer
//   dropAfter    end the stream after this many answers (once)
//   redirectGet  answer the GET with 307 to this URL
//   redirectPost answer every POST with 307 to this URL
//
// Its tools: echo (the `text` argument), whoami (the Authorization header
// the GET and the POST got), big, fail (a JSON-RPC error).

import http from 'node:http';

import { listenOnFetchablePort } from './helpers/fetchable-port.mjs';

export const FAKE_SSE_TOOLS = Object.freeze([
  { name: 'echo', description: 'Echoes text.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
  { name: 'whoami', description: 'Says which credential it got.', inputSchema: { type: 'object' } },
  { name: 'big', description: 'A big answer.', inputSchema: { type: 'object' } },
  { name: 'fail', description: 'Fails.', inputSchema: { type: 'object' } },
]);

export async function startFakeMcpSseServer(initial = {}) {
  const config = { endpoint: null, noEndpoint: false, getStatus: 0, contentType: 'text/event-stream', postStatus: 0, protocol: '2024-11-05', slowMs: 0, hugeBytes: 1024, sampling: false, dropAfter: 0, redirectGet: null, redirectPost: null, ...initial };
  const requests = [];
  const responses = [];
  const streams = new Map(); // N → { res, getAuth, answers }
  let opened = 0;

  function emit(stream, message) {
    if (stream.res.writableEnded) return;
    stream.res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
  }

  function answer(stream, id, payload) {
    emit(stream, { jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } });
    if (config.sampling) emit(stream, { jsonrpc: '2.0', id: `ask-${id}`, method: 'sampling/createMessage', params: {} });
    emit(stream, { jsonrpc: '2.0', id, ...payload });
    stream.answers += 1;
    if (config.dropAfter && stream.answers >= config.dropAfter) {
      config.dropAfter = 0;
      stream.res.end();
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/sse') {
      requests.push({ method: 'GET', headers: { ...req.headers }, body: null });
      if (config.redirectGet) { res.writeHead(307, { location: config.redirectGet }); res.end(); return; }
      if (config.getStatus) { res.writeHead(config.getStatus); res.end(); return; }
      opened += 1;
      const n = opened;
      const stream = { res, getAuth: req.headers.authorization || '', answers: 0 };
      streams.set(n, stream);
      res.writeHead(200, { 'content-type': config.contentType, 'cache-control': 'no-store' });
      res.write(': hello\n\n');
      if (!config.noEndpoint) res.write(`event: endpoint\ndata: ${config.endpoint ?? `/messages?s=${n}`}\n\n`);
      req.on('close', () => streams.delete(n));
      return;
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      requests.push({ method: req.method, path: url.pathname, headers: { ...req.headers }, body });
      if (req.method === 'POST' && config.redirectPost) { res.writeHead(307, { location: config.redirectPost }); res.end(); return; }
      if (req.method !== 'POST' || url.pathname !== '/messages') { res.writeHead(404); res.end(); return; }
      const stream = streams.get(Number(url.searchParams.get('s')));
      if (!stream) { res.writeHead(404); res.end(); return; }
      if (body && body.id !== undefined && !body.method) { responses.push(body); res.writeHead(202); res.end(); return; }
      if (config.postStatus && body?.method !== 'initialize') { res.writeHead(config.postStatus); res.end(); return; }
      res.writeHead(202);
      res.end('Accepted');
      if (body?.method?.startsWith('notifications/')) return;
      if (body?.method === 'initialize') {
        answer(stream, body.id, { result: { protocolVersion: config.protocol, capabilities: { tools: {} }, serverInfo: { name: 'fake-sse', version: '0' } } });
        return;
      }
      if (body?.method === 'tools/list') { answer(stream, body.id, { result: { tools: FAKE_SSE_TOOLS } }); return; }
      if (body?.method === 'tools/call') {
        if (config.slowMs) await new Promise((resolve) => setTimeout(resolve, config.slowMs));
        const name = body.params?.name;
        if (name === 'echo') answer(stream, body.id, { result: { content: [{ type: 'text', text: String(body.params?.arguments?.text ?? '') }] } });
        else if (name === 'whoami') answer(stream, body.id, { result: { content: [{ type: 'text', text: `get=${stream.getAuth} post=${req.headers.authorization || ''}` }] } });
        else if (name === 'big') answer(stream, body.id, { result: { content: [{ type: 'text', text: 'x'.repeat(config.hugeBytes) }] } });
        else answer(stream, body.id, { error: { code: -32602, message: `no tool ${name}` } });
        return;
      }
      answer(stream, body?.id ?? null, { error: { code: -32601, message: 'Method not found' } });
    });
  });
  const port = await listenOnFetchablePort(server, '127.0.0.1');
  return {
    config,
    requests,
    responses,
    /** How many streams it opened, and how many are open now. */
    opened: () => opened,
    open: () => streams.size,
    url: `http://127.0.0.1:${port}/sse`,
    port,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}
