import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { mintAgentKey, mintGatewayTokenWithKey, verifyGatewayTokenWithKey } from '../../../shared/relay-credentials.mjs';
import { MCP_GATEWAY_LISTENER_LIMITS, createMcpGatewayListener } from './listener.mjs';

const KEY = mintAgentKey();
const quiet = { info() {}, warn() {}, error() {} };

// A core that answers after `delayMs` (a slow upstream call).
function slowCore(delayMs = 0) {
  return {
    calls: 0,
    async handle({ message }) {
      this.calls += 1;
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return { status: 200, body: { jsonrpc: '2.0', id: message.id, result: {} } };
    },
  };
}

async function listener(t, { limits, core = slowCore() } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gw-limits-'));
  const gw = createMcpGatewayListener({ dataDir, core, logger: quiet, verifyToken: (token) => verifyGatewayTokenWithKey(KEY, token), limits });
  const port = await gw.start();
  t.after(async () => {
    await gw.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { port, core };
}

function ping(port) {
  return fetch(`http://127.0.0.1:${port}/s/docs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${mintGatewayTokenWithKey(KEY, 'c1')}`, connection: 'close' },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  });
}

// A raw socket; `closed` resolves with what the server sent before it closed.
function rawSocket(port) {
  const socket = net.connect(port, '127.0.0.1');
  let received = '';
  socket.on('data', (chunk) => { received += chunk.toString('latin1'); });
  socket.on('error', () => {});
  const connected = new Promise((resolve) => socket.once('connect', resolve));
  const closed = new Promise((resolve) => socket.once('close', () => resolve(received)));
  return { socket, connected, closed };
}

const within = (promise, ms, label) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`${label}: not within ${ms} ms`)), ms)),
]);

test('the listener limits: 256 connections, headers in 10 s, the request in 30 s', () => {
  assert.deepEqual({ ...MCP_GATEWAY_LISTENER_LIMITS }, { maxConnections: 256, headersTimeoutMs: 10_000, requestTimeoutMs: 30_000, checkIntervalMs: 5_000 });
  assert.ok(Object.isFrozen(MCP_GATEWAY_LISTENER_LIMITS));
  assert.ok(MCP_GATEWAY_LISTENER_LIMITS.headersTimeoutMs <= MCP_GATEWAY_LISTENER_LIMITS.requestTimeoutMs);
});

test('a client that never finishes its headers is cut off after the headers timeout', async (t) => {
  const { port } = await listener(t, { limits: { headersTimeoutMs: 300, requestTimeoutMs: 600, checkIntervalMs: 100 } });
  const raw = rawSocket(port);
  await raw.connected;
  raw.socket.write(`POST /s/docs HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`);
  const sent = await within(raw.closed, 5000, 'headers timeout');
  assert.match(sent, /^HTTP\/1\.1 408 /);
});

test('a body that never ends is cut off after the request timeout', async (t) => {
  const { port, core } = await listener(t, { limits: { headersTimeoutMs: 300, requestTimeoutMs: 600, checkIntervalMs: 100 } });
  const raw = rawSocket(port);
  await raw.connected;
  const token = mintGatewayTokenWithKey(KEY, 'c1');
  raw.socket.write(`POST /s/docs HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nAuthorization: Bearer ${token}\r\nContent-Length: 100\r\n\r\n{"jsonrpc"`);
  const sent = await within(raw.closed, 5000, 'request timeout');
  assert.ok(sent === '' || /^HTTP\/1\.1 408 /.test(sent), 'nothing but a 408');
  assert.equal(core.calls, 0, 'the core never saw it');
});

test('a slow upstream call outlasts the request timeout: the timeouts end once the request is read', async (t) => {
  const { port } = await listener(t, { core: slowCore(1200), limits: { headersTimeoutMs: 200, requestTimeoutMs: 400, checkIntervalMs: 100 } });
  const response = await ping(port);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { jsonrpc: '2.0', id: 1, result: {} });
});

test('past maxConnections a new connection is closed at once; the open ones still work', async (t) => {
  const { port } = await listener(t, { limits: { maxConnections: 2 } });
  const first = rawSocket(port);
  const second = rawSocket(port);
  await Promise.all([first.connected, second.connected]);
  // Let the server count both before the third arrives.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const third = rawSocket(port);
  assert.equal(await within(third.closed, 5000, 'third connection'), '');
  const token = mintGatewayTokenWithKey(KEY, 'c1');
  const body = '{"jsonrpc":"2.0","id":1,"method":"ping"}';
  first.socket.write(`POST /s/docs HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  assert.match(await within(first.closed, 5000, 'first connection'), /^HTTP\/1\.1 200 /);
  second.socket.destroy();
  await second.closed;
  // Room again: a new request passes.
  assert.equal((await ping(port)).status, 200);
});
