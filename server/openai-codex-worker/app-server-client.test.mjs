import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { CodexHostError, createAppServerClient, createStderrLines, startCodexAppServer } from './app-server-client.mjs';
import { OPENAI_CODEX_CODES } from '../../shared/openai-codex.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.resolve(__dirname, '..', '..', 'tests', 'fixtures', 'fake-codex-app-server.mjs');

function pipes() {
  const toWorker = new PassThrough();
  const fromWorker = new PassThrough();
  const sent = [];
  let buffer = '';
  fromWorker.setEncoding('utf8');
  fromWorker.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      sent.push(JSON.parse(buffer.slice(0, index)));
      buffer = buffer.slice(index + 1);
    }
  });
  const reply = (message) => toWorker.write(`${JSON.stringify(message)}\n`);
  return { toWorker, fromWorker, sent, reply };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('requests are answered by id in any order, without a jsonrpc field; notifications reach the handler', async () => {
  const io = pipes();
  const notes = [];
  const client = createAppServerClient({ readable: io.toWorker, writable: io.fromWorker, onNotification: (method, params) => notes.push([method, params]) });
  const first = client.request('thread/start', { cwd: '/w' });
  const second = client.request('turn/start', { threadId: 't' });
  await tick();
  assert.deepEqual(io.sent, [
    { id: 1, method: 'thread/start', params: { cwd: '/w' } },
    { id: 2, method: 'turn/start', params: { threadId: 't' } },
  ]);
  io.reply({ id: 2, result: { turn: { id: 'u' } } });
  io.reply({ method: 'turn/started', params: { turn: { id: 'u' } } });
  // A line split across chunks is joined before it is read.
  const line = JSON.stringify({ id: 1, result: { thread: { id: 't' } } });
  io.toWorker.write(line.slice(0, 10));
  io.toWorker.write(`${line.slice(10)}\n`);
  assert.deepEqual(await second, { turn: { id: 'u' } });
  assert.deepEqual(await first, { thread: { id: 't' } });
  assert.deepEqual(notes, [['turn/started', { turn: { id: 'u' } }]]);
  assert.equal(client.notify('initialized'), true);
  await tick();
  assert.deepEqual(io.sent.at(-1), { method: 'initialized' });
  io.reply({ id: 3, error: { code: -32600, message: 'bad' } });
  const failing = client.request('x');
  await tick();
  io.reply({ id: 3, error: { code: -32600, message: 'bad', data: { why: 1 } } });
  await assert.rejects(failing, (error) => error.code === -32600 && error.method === 'x' && error.data.why === 1);
});

test('every server request is answered once: the handler\'s result, its error, or method-not-found without one', async () => {
  const io = pipes();
  createAppServerClient({
    readable: io.toWorker,
    writable: io.fromWorker,
    onRequest: async (method, params) => {
      if (method === 'boom') throw Object.assign(new Error('refused here'), { code: -32000 });
      if (method === 'plain-throw') throw new Error('no code');
      return { decision: params.want };
    },
  });
  io.reply({ id: 'a', method: 'item/commandExecution/requestApproval', params: { want: 'decline' } });
  io.reply({ id: 7, method: 'boom', params: {} });
  io.reply({ id: 8, method: 'plain-throw' });
  await tick(); await tick();
  assert.deepEqual(io.sent, [
    { id: 'a', result: { decision: 'decline' } },
    { id: 7, error: { code: -32000, message: 'refused here' } },
    { id: 8, error: { code: -32603, message: 'no code' } },
  ]);
  const bare = pipes();
  createAppServerClient({ readable: bare.toWorker, writable: bare.fromWorker });
  bare.reply({ id: 1, method: 'item/tool/call', params: {} });
  await tick(); await tick();
  assert.equal(bare.sent[0].error.code, -32601);
});

test('the end of Codex\'s output rejects every open request; garbage and overlong lines are dropped; timeouts reject', async () => {
  const io = pipes();
  const logs = [];
  const client = createAppServerClient({ readable: io.toWorker, writable: io.fromWorker, lineMax: 64, dbg: (...parts) => logs.push(parts.join(' ')) });
  const open = client.request('turn/start', {});
  io.toWorker.write('not json\n');
  io.toWorker.write(`${'x'.repeat(100)}`);
  io.toWorker.write(`${'y'.repeat(10)}\n`);
  io.reply({ method: 'after-long', params: {} });
  await tick();
  assert.ok(logs.some((line) => /not JSON/.test(line)));
  assert.ok(logs.some((line) => /overlong/.test(line)));
  io.toWorker.end();
  await assert.rejects(open, (error) => error.closed === true);
  await assert.rejects(client.request('later'), (error) => error.closed === true);
  assert.equal(client.closed, true);
  const slow = pipes();
  const timed = createAppServerClient({ readable: slow.toWorker, writable: slow.fromWorker });
  await assert.rejects(timed.request('slow', {}, { timeoutMs: 20 }), /timed out/);
  const controller = new AbortController();
  const aborted = timed.request('slow', {}, { timeoutMs: 0, signal: controller.signal });
  controller.abort();
  await assert.rejects(aborted, /aborted/);
  assert.equal(timed.pendingCount(), 0);
});

test('stderr is logged by whole lines, scrubbed, and an overlong line only up to its last whitespace', () => {
  const lines = [];
  const secret = 'tap-token-abcdefghijklmnop';
  const stderr = createStderrLines((line) => lines.push(line), { scrub: (text) => text.replaceAll(secret, '[x]'), max: 40 });
  stderr.push(`one tap-token-abcd`);
  stderr.push(`efghijklmnop end\ntwo\n`);
  stderr.push(`${'word '.repeat(20)}tap-token-abcdefghijklmnop`);
  stderr.push(' rest of the long line\nthree');
  stderr.flush();
  assert.equal(lines[0], 'one [x] end');
  assert.equal(lines[1], 'two');
  assert.match(lines[2], /\[cut\]$/);
  assert.ok(!lines.join('\n').includes('tap-token'));
  assert.equal(lines[3], 'three');
});

function fakeLaunch(env = {}) {
  return {
    ok: true,
    command: process.execPath,
    args: [FAKE],
    env: { PATH: process.env.PATH, ...env },
    entry: { version: '0.174.0' },
  };
}

test('startCodexAppServer: initialize with the experimental API, the version from userAgent, then initialized', async () => {
  const exits = [];
  const server = await startCodexAppServer({ launch: fakeLaunch({ FAKE_CODEX_SCENARIO: 'basic' }), onExit: (info) => exits.push(info) });
  try {
    assert.match(server.init.userAgent, /^oar\/0\.174\.0 /);
    const { env } = await server.request('fake/env');
    assert.equal(env.FAKE_CODEX_SCENARIO, 'basic');
    assert.equal(env.OPENAI_API_KEY, undefined, 'the launch env, nothing of the worker\'s');
    const thread = await server.request('thread/start', {});
    assert.equal(thread.thread.id, 'thr_stdio');
  } finally {
    await server.close();
  }
  assert.equal(server.exited, true);
  assert.deepEqual(exits, [{ code: 0, signal: null }]);
});

test('a Codex that reports another version is refused and killed; a refused launch spawns nothing', async () => {
  await assert.rejects(
    startCodexAppServer({ launch: fakeLaunch({ FAKE_CODEX_USER_AGENT: 'oar/0.175.0 (Debian 12.0.0; x86_64) unknown (oar; 1)' }) }),
    (error) => error instanceof CodexHostError && error.code === OPENAI_CODEX_CODES.version && error.found === '0.175.0',
  );
  await assert.rejects(startCodexAppServer({ launch: { ok: false, code: OPENAI_CODEX_CODES.hash, message: 'hash' } }),
    (error) => error.code === OPENAI_CODEX_CODES.hash);
  const spawned = [];
  await assert.rejects(startCodexAppServer({
    launch: { ...fakeLaunch(), args: [FAKE] },
    spawnImpl: (command, args, options) => { spawned.push({ command, args, options }); return spawn(command, args, options); },
    initTimeoutMs: 5_000,
  }).then((server) => server.close().then(() => { throw new Error('closed'); })), /closed/);
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].args, [FAKE], 'exactly the launch\'s arguments');
  assert.equal(spawned[0].options.shell, false);
  assert.equal(spawned[0].options.env.PATH, process.env.PATH);
});

test('a server request over stdio is answered by the handler; Codex exiting mid-request rejects it', async () => {
  const server = await startCodexAppServer({
    launch: fakeLaunch({ FAKE_CODEX_SCENARIO: 'ask' }),
    onRequest: (method) => (method === 'item/commandExecution/requestApproval' ? { decision: 'decline' } : null),
    onNotification: (method, params) => { if (method === 'fake/answer') server.answer = params; },
  });
  try {
    const started = Date.now();
    while (!server.answer && Date.now() - started < 5_000) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(server.answer, { id: 'srv-1', result: { decision: 'decline' }, error: null });
  } finally {
    await server.close();
  }
  const dying = await startCodexAppServer({ launch: fakeLaunch({ FAKE_CODEX_SCENARIO: 'exit-on-turn' }) });
  await assert.rejects(dying.request('turn/start', {}), (error) => error.closed === true && /exit 3/.test(error.message));
  await dying.whenExited;
  assert.deepEqual(dying.exitInfo, { code: 3, signal: null });
});
