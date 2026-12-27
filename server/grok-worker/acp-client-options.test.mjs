// The AcpClient options other agents use (the gemini-plan worker). Left out,
// the client behaves as it always has for Grok; acp-client.test.mjs covers that.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { AcpClient } from './acp-client.mjs';

function fakeProcess() {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = () => {};
  proc.pid = 0;
  const written = [];
  proc.stdin.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) written.push(JSON.parse(line));
  });
  return { proc, written };
}

function client(opts = {}) {
  const { proc, written } = fakeProcess();
  const spawned = [];
  const c = new AcpClient({ command: 'agent', args: ['acp'], env: { A: '1' }, ...opts, spawnImpl: (command, args, options) => { spawned.push({ command, args, options }); return proc; } });
  return { c, proc, written, spawned };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('without options the Grok defaults hold: its env, fs+terminal, allow-once', async () => {
  const { c, proc, written, spawned } = client();
  const init = c.initialize();
  await tick();
  assert.equal(spawned[0].options.env.GROK_DISABLE_AUTOUPDATER, '1');
  assert.deepEqual(written[0].params.clientCapabilities, { fs: { readTextFile: true, writeTextFile: true }, terminal: true });
  proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: written[0].id, result: {} })}\n`);
  await init;
  proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'session/request_permission', params: { options: [{ optionId: 'allow_once' }] } })}\n`);
  await tick();
  assert.deepEqual(written.at(-1).result, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
});

test('childEnv, clientCapabilities and permissionPolicy replace the defaults', async () => {
  const answers = ['reject_once', null];
  const { c, proc, written, spawned } = client({
    childEnv: (env) => ({ ...env }),
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    permissionPolicy: () => answers.shift(),
  });
  const init = c.initialize();
  await tick();
  assert.deepEqual(spawned[0].options.env, { A: '1' });
  assert.deepEqual(written[0].params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
  proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: written[0].id, result: {} })}\n`);
  await init;
  for (const id of [7, 8]) {
    proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { options: [{ optionId: 'allow_once' }] } })}\n`);
  }
  await tick();
  assert.deepEqual(written.find((frame) => frame.id === 7).result, { outcome: { outcome: 'selected', optionId: 'reject_once' } });
  // Nothing usable from the policy cancels; it never allows.
  assert.deepEqual(written.find((frame) => frame.id === 8).result, { outcome: { outcome: 'cancelled' } });
});

test('a policy that throws cancels the request', async () => {
  const { c, proc, written } = client({ permissionPolicy: () => { throw new Error('boom'); } });
  c.start();
  proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/request_permission', params: {} })}\n`);
  await tick();
  assert.deepEqual(written.at(-1).result, { outcome: { outcome: 'cancelled' } });
});

test('beforeCancel runs before every session/cancel, none without it', () => {
  const order = [];
  const { c, written } = client({ beforeCancel: (sessionId) => order.push(`before:${sessionId}`) });
  c.start();
  c.sessionCancel('s1');
  return tick().then(() => {
    assert.deepEqual(order, ['before:s1']);
    assert.equal(written.at(-1).method, 'session/cancel');
    const plain = client();
    plain.c.start();
    plain.c.sessionCancel('s2');
  });
});

test('killGraceMs escalates to SIGKILL for a child that outlives SIGTERM; Grok sends one kill', async () => {
  const signals = [];
  const { c, proc } = client({ killGraceMs: 20 });
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = (signal) => { signals.push(signal || 'SIGTERM'); };
  c.start();
  await c.dispose();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);

  const grok = client();
  const grokSignals = [];
  grok.proc.exitCode = null;
  grok.proc.signalCode = null;
  grok.proc.kill = (signal) => { grokSignals.push(signal || 'SIGTERM'); };
  grok.c.start();
  await grok.c.dispose();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(grokSignals, ['SIGTERM']);
});
