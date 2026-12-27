// A scripted stand-in for OpenAI's Responses API on 127.0.0.1, for the Codex
// tap's tests and the real-binary proof (scripts/codex-fake-upstream-proof.mjs).
// No key, no network: it records every request (method, path, headers, body)
// and answers from a script.
//
//   const upstream = await startFakeResponsesUpstream({ script: [reply, ...] | (request) => reply });
//   upstream.baseUrl   -> http://127.0.0.1:<port>/v1
//   upstream.requests  -> [{ method, path, query, headers, body, json }]
//
// A reply: { sse: [event, ...] } streams those events (each `data: <json>`),
// { json, status } answers JSON, { status, text } a plain body. Default: a
// short text reply. Helpers build the events of a text answer and of a
// function call, each ending with response.completed and a usage.
import http from 'node:http';

let sequence = 0;

export function fakeUsage({ input = 120, cached = 0, output = 12, reasoning = 0 } = {}) {
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: input + output,
  };
}

function responseShell(model, extra = {}) {
  sequence += 1;
  return { id: `resp_fake_${sequence}`, object: 'response', created_at: 1767000000, model, status: 'in_progress', output: [], ...extra };
}

/** The events of a text answer. */
export function textReply(text, { model = 'gpt-fake', usage = fakeUsage() } = {}) {
  const response = responseShell(model);
  const item = { id: `msg_fake_${sequence}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  return {
    sse: [
      { type: 'response.created', response },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: item.id, delta: text },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { ...response, status: 'completed', output: [item], usage } },
    ],
  };
}

/** The events of one function call (Codex runs the tool, then calls again). */
export function functionCallReply(name, args, { model = 'gpt-fake', usage = fakeUsage(), callId } = {}) {
  const response = responseShell(model);
  const item = {
    id: `fc_fake_${sequence}`, type: 'function_call', status: 'completed', name,
    arguments: typeof args === 'string' ? args : JSON.stringify(args), call_id: callId || `call_fake_${sequence}`,
  };
  return {
    sse: [
      { type: 'response.created', response },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', arguments: '' } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { ...response, status: 'completed', output: [item], usage } },
    ],
  };
}

/** An OpenAI error answer. */
export function errorReply(status, { message = 'error', type = 'invalid_request_error', code = null } = {}) {
  return { status, json: { error: { message, type, param: null, code } } };
}

export async function startFakeResponsesUpstream({ script = [], host = '127.0.0.1', models = null } = {}) {
  const requests = [];
  const queue = Array.isArray(script) ? [...script] : null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://fake');
      let json = null;
      try { json = raw.length ? JSON.parse(raw.toString('utf8')) : null; } catch {}
      const request = { method: req.method, path: url.pathname, query: url.search, headers: { ...req.headers }, body: raw, json };
      requests.push(request);
      let reply;
      if (req.method === 'GET' && url.pathname.endsWith('/models')) {
        reply = { json: models || { object: 'list', data: [{ id: 'gpt-fake', object: 'model' }] } };
      } else if (queue) {
        reply = queue.length ? queue.shift() : textReply('done');
      } else {
        reply = await script(request);
      }
      reply ||= textReply('done');
      if (reply.hang) return; // never answers (interrupt tests)
      if (reply.sse) {
        res.writeHead(reply.status || 200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-request-id': `req_fake_${requests.length}` });
        for (const event of reply.sse) {
          res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          if (reply.delayMs) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
        }
        // holdOpen: the body has not ended when a client that stops at the
        // terminal event (Codex) hangs up.
        if (!reply.holdOpen) res.end();
        return;
      }
      if (reply.json !== undefined) {
        const text = JSON.stringify(reply.json);
        res.writeHead(reply.status || 200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...(reply.headers || {}) });
        res.end(text);
        return;
      }
      res.writeHead(reply.status || 200, { 'content-type': 'text/plain', ...(reply.headers || {}) });
      res.end(String(reply.text ?? ''));
    });
  });
  await new Promise((resolve) => server.listen(0, host, resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://${host}:${port}/v1`,
    port,
    requests,
    push(reply) { if (queue) queue.push(reply); },
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}
