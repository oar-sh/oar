import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { MCP_STDIO_RESTART_DELAYS_MS, createStderrLog, createUpstreamStdioSession, stdioChildEnv, stdioKillTree, stdioLaunchOf } from './upstream-stdio.mjs';

const FAKE = fileURLToPath(new URL('../../../tests/fake-mcp-stdio-server.mjs', import.meta.url));
const TOKEN = 'fake-stdio-token-0001';

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
// What a child gets besides the server's variables: PATH, HOME and LANG; on
// Windows also the names OAR passes there (upstream-stdio.mjs WINDOWS_BASE)
// and the ones libuv adds to every child's env on Windows by itself.
const BASE_NAME = process.platform === 'win32' // host-platform: libuv adds names to a real child's env on Windows
  ? /^(PATH|HOME|LANG|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|PROGRAMDATA|HOMEDRIVE|HOMEPATH|LOGONSERVER|SYSTEMDRIVE|USERDOMAIN|USERNAME)$/i
  : /^(PATH|HOME|LANG)$/;
const until = async (check, ms = 5_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
};

function session(t, { env = {}, values = new Map([['FAKE_TOKEN_SECRET', TOKEN]]), key = () => 'k1', timeoutMs = 10_000, readCap = 64 * 1024, ...rest } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-stdio-'));
  const log = createStderrLog({ scrub: (text) => text.split(TOKEN).join('[secret]') });
  const asked = [];
  const upstream = createUpstreamStdioSession({
    command: process.execPath,
    args: [FAKE],
    cwd,
    env: () => stdioChildEnv({ env: { FAKE_TOKEN: { secret: 'FAKE_TOKEN_SECRET' }, MODE: { value: 'test' }, ...env }, values }),
    envKey: key,
    timeoutMs,
    readCap,
    log,
    onServerRequest: (method) => asked.push(method),
    ...rest,
  });
  t.after(() => {
    upstream.close();
    // Windows removes the folder only once the child that ran in it has exited.
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const call = async (name, args = {}) => (await upstream.request('tools/call', { name, arguments: args })).result.content[0].text;
  return { upstream, cwd, log, asked, call };
}

test('the child env: PATH, HOME, LANG, then the server\'s literals and secrets; nothing else of the relay', () => {
  const base = { PATH: '/usr/bin', HOME: '/home/dev', LANG: 'C.UTF-8', OAR_AGENT_TOKEN: 'fake-agent', AWS_SECRET_ACCESS_KEY: 'fake-aws', NODE_OPTIONS: '--inspect' };
  const env = stdioChildEnv({
    env: { API_KEY: { secret: 'DOCS_TOKEN' }, MODE: { value: 'fast' }, GONE: { secret: 'NOT_READ' } },
    values: new Map([['DOCS_TOKEN', 'fake-docs']]),
    base,
    platform: 'linux',
  });
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/home/dev', LANG: 'C.UTF-8', API_KEY: 'fake-docs', MODE: 'fast' });
  // Windows: what a program needs to start there, by its own spelling.
  const win = stdioChildEnv({ base: { Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\dev', OAR_AGENT_TOKEN: 'fake' }, platform: 'win32' });
  assert.deepEqual(win, { Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\dev' });
});

test('the stderr ring keeps the last lines, each scrubbed, a long one cut', () => {
  const log = createStderrLog({ max: 3, scrub: (text) => text.replace('fake-value', '[secret]') });
  log.write('one\ntwo fake-value\nthr');
  log.write('ee\nfour\n');
  assert.deepEqual(log.lines().map((line) => line.text), ['two [secret]', 'three', 'four']);
  log.write(`${'y'.repeat(5_000)}\n`);
  assert.equal(log.lines().at(-1).text.length, 2_001);
});

test('a secret across the 2000-character cut is scrubbed whole, in a full line and in a long unfinished one', () => {
  const secret = 'fake-long-secret-value-0123456789';
  const log = createStderrLog({ scrub: (text) => text.split(secret).join('[secret]') });
  const across = `${'a'.repeat(1_990)}${secret}tail`;
  log.write(`${across}\n`);
  // Unfinished and long: held, scrubbed whole, logged once; the rest of that line is dropped.
  log.write(`${'b'.repeat(1_990)}${secret}`);
  log.write('c'.repeat(9_000));
  log.write(`${secret.slice(5)}more\nnext\n`);
  const texts = log.lines().map((line) => line.text);
  assert.equal(texts.length, 3);
  for (const text of texts) {
    for (let cut = 6; cut <= secret.length; cut += 1) assert.equal(text.includes(secret.slice(0, cut)), false, `no ${cut}-char head of the secret`);
    assert.equal(text.includes(secret.slice(5)), false, 'no tail of the secret');
  }
  assert.equal(texts[0], `${'a'.repeat(1_990)}[secret]ta…`);
  assert.equal(texts[1], `${'b'.repeat(1_990)}[secret]cc…`);
  assert.equal(texts[2], 'next');
});

test('a session starts the child at the first request, in its folder, with only its env; stderr loses the secret', async (t) => {
  const fx = session(t);
  assert.equal(fx.upstream.running(), false);
  const { result } = await fx.upstream.request('tools/list');
  assert.equal(fx.upstream.running(), true);
  assert.ok(result.tools.some((tool) => tool.name === 'echo'));
  assert.equal(fx.upstream.protocolVersion(), '2025-11-25');
  assert.equal(await fx.call('echo', { text: 'hi' }), 'hi');
  assert.equal(fs.realpathSync(await fx.call('where')), fs.realpathSync(fx.cwd));
  const names = (await fx.call('envnames')).split(',');
  assert.deepEqual(names.filter((name) => !BASE_NAME.test(name)), ['FAKE_TOKEN', 'MODE']);
  assert.equal(await fx.call('hastoken'), 'yes');
  assert.ok(await until(() => fx.log.lines().some((line) => line.text.startsWith('token is'))));
  const logged = fx.log.lines().map((line) => line.text).join('\n');
  assert.equal(logged.includes(TOKEN), false);
  assert.match(logged, /token is \[secret\]/);
});

test('a request the server sends is answered -32601 and noted', async (t) => {
  const fx = session(t);
  assert.equal(await fx.call('ask'), '-32601');
  assert.deepEqual(fx.asked, ['sampling/createMessage']);
});

test('a child that ends is started again after 1 s, 5 s, 30 s, then stays down', async (t) => {
  let clock = 1_000_000;
  const waited = [];
  // A call waits out a delay only within its own timeout, so this one is above 30 s.
  const fx = session(t, { timeoutMs: 60_000, now: () => clock, sleep: async (ms) => { waited.push(ms); clock += ms; } });
  const first = Number(await fx.call('pid'));
  // Each crash call finds a new process (after its delay) and ends it again.
  for (let crash = 1; crash <= 4; crash += 1) {
    await assert.rejects(fx.call('crash'), (error) => error.kind === 'down');
  }
  assert.deepEqual(waited, MCP_STDIO_RESTART_DELAYS_MS.slice(0, 3));
  await assert.rejects(fx.call('pid'), (error) => error.kind === 'down' && /4 times in a row/.test(error.message));
  assert.equal(alive(first), false);
});

test('one success sets the restart count back', async (t) => {
  let clock = 0;
  const waited = [];
  const fx = session(t, { now: () => clock, sleep: async (ms) => { waited.push(ms); clock += ms; } });
  await fx.call('pid');
  await assert.rejects(fx.call('crash'));
  await fx.call('pid');
  await assert.rejects(fx.call('crash'));
  await fx.call('pid');
  assert.deepEqual(waited, [1_000, 1_000]);
});

test('a line over the read cap ends the child: too_large', async (t) => {
  const fx = session(t, { readCap: 4_096 });
  const pid = Number(await fx.call('pid'));
  await assert.rejects(fx.call('big', { bytes: 10_000 }), (error) => error.kind === 'too_large');
  assert.ok(await until(() => !alive(pid)));
  assert.match(fx.log.lines().map((line) => line.text).join('\n'), /over 4096 bytes/);
  // Ended by OAR, not by itself: the next request starts it without a delay.
  assert.equal(await fx.call('echo', { text: 'again' }), 'again');
});

test('a request past its timeout is a timeout; a stopped one is aborted', async (t) => {
  const fx = session(t, { timeoutMs: 300 });
  await fx.call('pid');
  await assert.rejects(fx.call('slow', { ms: 2_000 }), (error) => error.kind === 'timeout');
  const controller = new AbortController();
  const pending = fx.upstream.request('tools/call', { name: 'slow', arguments: { ms: 2_000 } }, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, (error) => error.kind === 'aborted');
});

test('a secret set again restarts the child at its next idle request', async (t) => {
  let key = 'k1';
  const fx = session(t, { key: () => key });
  const before = Number(await fx.call('pid'));
  assert.equal(Number(await fx.call('pid')), before);
  key = 'k2';
  const after = Number(await fx.call('pid'));
  assert.notEqual(after, before);
  assert.ok(await until(() => !alive(before)));
  assert.match(fx.log.lines().map((line) => line.text).join('\n'), /set again/);
});

test('close() ends the child and what it started', { skip: process.platform === 'win32' }, async (t) => {
  const fx = session(t);
  const pid = Number(await fx.call('pid'));
  const grandchild = Number(await fx.call('child'));
  assert.ok(alive(grandchild));
  fx.upstream.close();
  assert.ok(await until(() => !alive(pid) && !alive(grandchild)), 'both ended');
  await assert.rejects(fx.call('pid'), (error) => error.kind === 'aborted');
});

test('a child that ends by itself does not leave what it started running', async (t) => {
  const fx = session(t);
  // Windows: Node ends the children in its job with it, so this one is started outside
  // that job; on POSIX it stays in the server's process group.
  const outside = process.platform === 'win32'; // host-platform: libuv's job takes a child along on Windows
  const grandchild = Number(await fx.call('child', { outside }));
  try {
    assert.ok(alive(grandchild));
    await assert.rejects(fx.call('crash'), (error) => error.kind === 'down');
    assert.ok(await until(() => !alive(grandchild), 10_000), 'the grandchild ended with its leader');
  } finally {
    // Ended here in every run, a bite run too, before session()'s t.after: that one
    // cannot remove the folder the grandchild runs in, and the hooks after it would not run.
    if (outside) spawnSync('taskkill', ['/PID', String(grandchild), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else try { process.kill(grandchild, 'SIGKILL'); } catch {}
    assert.ok(await until(() => !alive(grandchild), 10_000), 'the grandchild is gone after the test');
  }
});

test('the tree kill: the POSIX group by pid also once the leader has exited; Windows sweeps what an exited leader started', () => {
  const kills = [];
  const processKill = (pid, signal) => kills.push([pid, signal]);
  const exited = { pid: 4321, exitCode: 3, signalCode: null, kill: () => assert.fail('the leader is gone') };
  stdioKillTree(exited, { platform: 'linux', processKill });
  const running = { pid: 4322, exitCode: null, signalCode: null, kill: () => assert.fail('the group signal went') };
  stdioKillTree(running, { platform: 'darwin', processKill });
  assert.deepEqual(kills, [[-4321, 'SIGKILL'], [-4322, 'SIGKILL']]);
  // An empty group: the leader, if it still runs, is signalled itself.
  const signalled = [];
  stdioKillTree({ pid: 4323, exitCode: null, signalCode: null, kill: (signal) => signalled.push(signal) }, {
    platform: 'linux', processKill: () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); },
  });
  assert.deepEqual(signalled, ['SIGKILL']);

  const spawned = [];
  const spawnImpl = (command, args) => { spawned.push([command, args]); return { on() {} }; };
  stdioKillTree({ pid: 77, exitCode: null, signalCode: null, kill() {} }, { platform: 'win32', spawnImpl, processKill: () => assert.fail('no group on Windows') });
  stdioKillTree({ pid: 78, exitCode: 1, signalCode: null, oarStartedAt: Date.UTC(2026, 0, 2), kill: () => assert.fail('the leader is gone') }, { platform: 'win32', spawnImpl });
  assert.deepEqual(spawned[0], ['taskkill', ['/PID', '77', '/T', '/F']]);
  assert.equal(spawned[1][0], 'powershell.exe');
  const script = spawned[1][1].at(-1);
  assert.match(script, /Get-Process -Id 78 /);
  assert.match(script, /ParentProcessId=78'/);
  assert.match(script, /2026-01-02T00:00:00\.000Z/);
  assert.match(script, /taskkill\.exe \/PID \$_\.ProcessId \/T \/F/);
});

test('a command that cannot start is down, with no value in the message', async (t) => {
  const fx = session(t, { command: path.join(os.tmpdir(), 'no-such-mcp-server-binary') });
  await assert.rejects(fx.upstream.request('tools/list'), (error) => error.kind === 'down' && !error.message.includes(TOKEN));
});

test('a server that speaks another protocol version is refused', async (t) => {
  const fx = session(t, { env: { FAKE_PROTOCOL: { value: '2023-01-01' } } });
  await assert.rejects(fx.upstream.request('tools/list'), (error) => error.kind === 'protocol' && /2023-01-01/.test(error.message));
});

test('the child starts with an argv array and no shell; the env is the one given, not the relay\'s', async (t) => {
  const calls = [];
  const fx = session(t, {
    spawnImpl: (command, args, options) => { calls.push({ command, args, options }); throw Object.assign(new Error('no'), { code: 'ENOENT' }); },
  });
  await assert.rejects(fx.upstream.request('tools/list'), /could not start the server/);
  assert.equal(calls.length, 1);
  const [{ command, args, options }] = calls;
  assert.equal(command, process.execPath);
  assert.deepEqual(args, [FAKE]);
  assert.equal(options.shell, false);
  assert.notEqual(options.env, process.env);
  assert.equal('OAR_AGENT_TOKEN' in options.env, false);
  assert.deepEqual(Object.keys(options.env).filter((name) => !/^(PATH|HOME|LANG|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|PROGRAMDATA)$/i.test(name)), ['FAKE_TOKEN', 'MODE']);
});

// Windows paths as fixtures: this runs the same on every platform.
test('Windows: an .exe runs as it is, a node script and an npm shim run with this Node, any other batch file is refused', () => {
  const NODE = 'C:\\Program Files\\nodejs\\node.exe';
  const shim = [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\example-mcp\\bin\\server.js" %*',
  ].join('\r\n');
  const files = new Map([
    ['C:\\tools\\npm\\example-mcp.cmd', shim],
    ['C:\\tools\\npm\\plain.cmd', '@echo off\r\nnode "%~dp0\\server.js" %*\r\n'],
    ['C:\\tools\\npm\\gone.cmd', shim.replace('example-mcp', 'gone-mcp')],
    ['C:\\tools\\npm\\native.cmd', shim.replace('server.js', 'server.exe')],
  ]);
  const scripts = new Set(['C:\\tools\\npm\\node_modules\\example-mcp\\bin\\server.js']);
  const launch = (command, args = ['--port', 'a; b']) => stdioLaunchOf({
    command, args, platform: 'win32', execPath: NODE,
    readFile: (file) => { if (!files.has(file)) throw new Error('ENOENT'); return files.get(file); },
    isFile: (file) => scripts.has(file),
  });
  assert.deepEqual(launch('C:\\tools\\files.exe'), { command: 'C:\\tools\\files.exe', args: ['--port', 'a; b'] });
  assert.deepEqual(launch('C:\\tools\\server.mjs'), { command: NODE, args: ['C:\\tools\\server.mjs', '--port', 'a; b'] });
  assert.deepEqual(launch('C:\\tools\\npm\\example-mcp.cmd'), { command: NODE, args: ['C:\\tools\\npm\\node_modules\\example-mcp\\bin\\server.js', '--port', 'a; b'] });
  for (const command of ['C:\\tools\\npm\\plain.cmd', 'C:\\tools\\npm\\gone.cmd', 'C:\\tools\\npm\\native.cmd', 'C:\\tools\\npm\\missing.bat']) {
    assert.match(launch(command).refusal, /needs cmd\.exe to run/, command);
  }
  for (const command of ['C:\\tools\\run.ps1', 'C:\\tools\\files']) assert.match(launch(command).refusal, /not a program Windows starts without a shell/, command);
  // Elsewhere a command starts as it is given.
  assert.deepEqual(stdioLaunchOf({ command: '/usr/local/bin/files.cmd', args: ['x'], platform: 'linux' }), { command: '/usr/local/bin/files.cmd', args: ['x'] });
});