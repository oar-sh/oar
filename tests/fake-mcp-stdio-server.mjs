#!/usr/bin/env node
// A small stdio MCP server for the gateway's tests: newline-delimited
// JSON-RPC on stdin and stdout. Its tools:
//   echo      { text } → the text
//   where     → its folder
//   envnames  → the names of its environment variables, sorted
//   hastoken  → whether FAKE_TOKEN is set (never its value)
//   pid       → its pid
//   crash     → ends with exit code 3
//   ask       → asks the client for sampling and answers the error code it got
//   big       { bytes } → a text that long
//   slow      { ms } → answers after that long
//   child     { outside } → starts a process that waits, answers its pid; outside:
//               out of this process's job (Windows: one this Node's end does not take along)
//   argv      → the args it was started with (after its script), as JSON
// It writes "started <pid>" and FAKE_TOKEN (if set) on stderr at start, so
// the tests see that the log removes a secret's value.
// FAKE_TOOLS_EXTRA=1 adds a tool `extra`; FAKE_PROTOCOL sets the version it answers.

import { spawn } from 'node:child_process';
import readline from 'node:readline';

const tools = ['echo', 'where', 'envnames', 'hastoken', 'pid', 'crash', 'ask', 'big', 'slow', 'child', 'argv']
  .concat(process.env.FAKE_TOOLS_EXTRA === '1' ? ['extra'] : [])
  .map((name) => ({ name, description: `The ${name} tool.`, inputSchema: { type: 'object' } }));

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const text = (value) => ({ content: [{ type: 'text', text: String(value) }] });
const asks = new Map();
let askId = 1000;

process.stderr.write(`started ${process.pid}\n`);
if (process.env.FAKE_TOKEN) process.stderr.write(`token is ${process.env.FAKE_TOKEN}\n`);

async function call(name, args) {
  switch (name) {
    case 'echo': return text(args.text ?? '');
    case 'where': return text(process.cwd());
    case 'envnames': return text(Object.keys(process.env).sort().join(','));
    case 'hastoken': return text(process.env.FAKE_TOKEN ? 'yes' : 'no');
    case 'pid': return text(process.pid);
    case 'crash': process.exit(3); break;
    case 'ask': {
      const id = askId++;
      const answer = new Promise((resolve) => asks.set(id, resolve));
      send({ jsonrpc: '2.0', id, method: 'sampling/createMessage', params: { messages: [] } });
      const reply = await answer;
      return text(reply.error ? reply.error.code : 'answered');
    }
    case 'big': return text('x'.repeat(Number(args.bytes) || 0));
    case 'slow': await new Promise((resolve) => setTimeout(resolve, Number(args.ms) || 0)); return text('late');
    case 'child': {
      const kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', ...(args.outside ? { detached: true } : {}) });
      if (args.outside) kid.unref();
      return text(kid.pid);
    }
    case 'argv': return text(JSON.stringify(process.argv.slice(2)));
    default: return { content: [{ type: 'text', text: 'no such tool' }], isError: true };
  }
}

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', async (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.method === undefined && asks.has(message.id)) {
    asks.get(message.id)(message);
    asks.delete(message.id);
    return;
  }
  if (message.id === undefined) return;
  switch (message.method) {
    case 'initialize':
      send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: process.env.FAKE_PROTOCOL || message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake-stdio', version: '1' } } });
      return;
    case 'tools/list':
      send({ jsonrpc: '2.0', id: message.id, result: { tools } });
      return;
    case 'tools/call':
      send({ jsonrpc: '2.0', id: message.id, result: await call(message.params.name, message.params.arguments || {}) });
      return;
    default:
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown method' } });
  }
});
lines.on('close', () => process.exit(0));
