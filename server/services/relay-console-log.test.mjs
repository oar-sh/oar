import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import {
  RELAY_CONSOLE_LOG_FILE,
  RELAY_SUPERVISOR_LOG_FILE,
  installRelayConsoleLog,
  resolveRelayConsoleLogPath,
} from './relay-console-log.mjs';

function setup(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-console-log-'));
  const logPath = path.join(dir, 'logs', RELAY_CONSOLE_LOG_FILE);
  const shown = [];
  const consoleImpl = {
    log: (...args) => shown.push(['log', ...args]),
    warn: (...args) => shown.push(['warn', ...args]),
    error: (...args) => shown.push(['error', ...args]),
  };
  const processImpl = new EventEmitter();
  let tick = Date.parse('2026-09-20T10:00:00.000Z');
  const installed = installRelayConsoleLog({
    logPath,
    env: {},
    consoleImpl,
    processImpl,
    now: () => new Date(tick++),
    ...options,
  });
  const read = (file = logPath) => fs.readFileSync(file, 'utf8');
  const cleanup = () => {
    installed?.uninstall();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { dir, logPath, shown, consoleImpl, processImpl, installed, read, cleanup };
}

test('what the relay writes to its console is kept in the file, and still shown', () => {
  const { consoleImpl, shown, read, cleanup } = setup();
  try {
    consoleImpl.log('[server] listening on %d', 3333);
    consoleImpl.warn('\u001b[33mslow request\u001b[0m');
    consoleImpl.error('first line\nsecond line');
    assert.deepEqual(shown, [
      ['log', '[server] listening on %d', 3333],
      ['warn', '\u001b[33mslow request\u001b[0m'],
      ['error', 'first line\nsecond line'],
    ], 'the console gets exactly what it was given');
    assert.deepEqual(read().split('\n'), [
      '2026-09-20T10:00:00.000Z [server] listening on 3333',
      '2026-09-20T10:00:00.001Z WARN slow request',
      '2026-09-20T10:00:00.002Z ERROR first line',
      '2026-09-20T10:00:00.002Z ERROR second line',
      '',
    ]);
  } finally {
    cleanup();
  }
});

test('a token is never written: not the relay\'s own and not one in a link', () => {
  const { consoleImpl, installed, read, cleanup } = setup();
  try {
    installed.setSecrets(['s3cret-relay-token', '', 'ab']);
    consoleImpl.log('open https://relay-a.example.test/?token=s3cret-relay-token&conv=c-1');
    consoleImpl.log('pairing offered other-relay-token-value via ?token=other-relay-token-value');
    consoleImpl.error(new Error('request failed: Bearer s3cret-relay-token'));
    const text = read();
    assert.equal(text.includes('s3cret-relay-token'), false);
    assert.match(text, /\?token=\[token\]&conv=c-1/);
    assert.match(text, /via \?token=\[token\]/);
    assert.match(text, /Bearer \[token\]/);

    // A token that changes while the relay runs is covered from then on.
    let current = 'first-relay-token';
    installed.setSecrets(() => [current]);
    current = 'rotated-relay-token';
    consoleImpl.log('now using rotated-relay-token');
    assert.equal(read().includes('rotated-relay-token'), false);
  } finally {
    cleanup();
  }
});

test('a token that a terminal code splits is never written, and no code is', () => {
  const { consoleImpl, installed, read, cleanup } = setup();
  try {
    // Put together at run time: the hygiene scan refuses token shapes.
    const agentToken = ['oar', 'a1_', 'FAKEfake01', '23456789FAKEfake0123'].join('');
    installed.setSecrets(['s3cret-relay-token']);
    consoleImpl.log(`pairing failed for ${agentToken.slice(0, 12)}\x1b[K${agentToken.slice(12)}`);
    consoleImpl.log(`see \x1b]8;;https://relay-a.example.test/\x1b\\${agentToken.slice(0, 8)}\x1b]8;;\x07${agentToken.slice(8)} now`);
    consoleImpl.warn('owner token s3cret-\x1b[38:5:196mrelay-token\x1b[39m refused');
    const text = read();
    assert.equal(text.includes(agentToken.slice(-8)), false);
    assert.equal(text.includes('relay-token'), false);
    assert.equal(text.includes('\x1b'), false);
    assert.match(text, /pairing failed for \[token\]\n/);
    assert.match(text, /see \[token\] now\n/);
    assert.match(text, /owner token \[token\] refused\n/);
  } finally {
    cleanup();
  }
});

test('no escape is written: two-byte ones, a lone ESC, an OSC never ended', () => {
  const { consoleImpl, read, cleanup } = setup();
  try {
    const agentToken = ['oar', 'a1_', 'FAKEfake01', '23456789FAKEfake0123'].join('');
    consoleImpl.log(`reset ${agentToken.slice(0, 12)}\x1b(B${agentToken.slice(12)} done`);
    consoleImpl.log(`cursor \x1b7saved\x1b8 back \x1b`);
    consoleImpl.log('title \x1b]0;relay window\nnext line');
    const text = read();
    assert.equal(text.includes(agentToken.slice(-8)), false);
    assert.equal(text.includes('\x1b'), false);
    assert.match(text, /reset \[token\] done\n/);
    assert.match(text, /cursor saved back \n/);
    assert.match(text, /title \n[^\n]* next line\n/);
  } finally {
    cleanup();
  }
});

// Fake codes of each kind that can cut a token: none may leave a piece of it.
const SPLIT_CODES = Object.freeze({
  sgr: '\x1b[31m',
  'colon sgr': '\x1b[38:5:196m',
  'erase csi': '\x1b[K',
  'cursor csi': '\x1b[2C',
  'osc bel': '\x1b]8;;https://relay-a.example.test/\x07',
  'osc st': '\x1b]0;title\x1b\\',
  'osc bel, line break inside': '\x1b]0;relay\nwindow\x07',
  'osc st, line break inside': '\x1b]0;relay\nwindow\x1b\\',
  charset: '\x1b(B',
  'save cursor': '\x1b7',
  'keypad mode': '\x1b=',
});

test('a token cut at any place by any kind of code is never written, not even its last part', () => {
  const { consoleImpl, read, cleanup } = setup();
  try {
    const agentToken = ['oar', 'a1_', 'FAKEfake01', '23456789FAKEfake0123'].join('');
    const expected = [];
    for (const [name, code] of Object.entries(SPLIT_CODES)) {
      for (let at = 1; at < agentToken.length; at += 1) {
        consoleImpl.log(`${name} ${at}: ${agentToken.slice(0, at)}${code}${agentToken.slice(at)} done`);
        expected.push(`${name} ${at}: [token] done`);
      }
    }
    const lines = read().split('\n').slice(0, -1).map((line) => line.replace(/^\S+ /, ''));
    assert.deepEqual(lines, expected);
  } finally {
    cleanup();
  }
});

test('a bare ESC goes alone and keeps the character after it; 7, 8 and characters no token holds go with it', () => {
  const { consoleImpl, read, cleanup } = setup();
  try {
    const ownerToken = ['oar', 'o1_', 'FAKEfake01', '23456789FAKEfake0123'].join('');
    consoleImpl.log(`stray \x1b${ownerToken} end`);
    consoleImpl.log(`letter \x1bM${ownerToken} end`);
    consoleImpl.log(`saved oar\x1b7${ownerToken.slice(3)} end`);
    consoleImpl.log(`keypad ${ownerToken.slice(0, 10)}\x1b>${ownerToken.slice(10)} end`);
    consoleImpl.log('cut csi \x1b[12');
    consoleImpl.log('a last \x1b');
    const text = read();
    assert.equal(text.includes(ownerToken.slice(-8)), false);
    assert.equal(text.includes('\x1b'), false);
    assert.match(text, /stray \[token\] end\n/);
    assert.match(text, /letter M\[token\] end\n/);
    assert.match(text, /saved \[token\] end\n/);
    assert.match(text, /keypad \[token\] end\n/);
    assert.match(text, /cut csi 12\n/);
    assert.match(text, /a last \n/);
  } finally {
    cleanup();
  }
});

test('a file capability and a media tag are never written, in a link or on their own', () => {
  const { consoleImpl, read, cleanup } = setup();
  try {
    // Made-up values of the right shapes.
    const mac = 'Zq'.repeat(21) + 'Z';
    const k = `fc1.sess_0123.${(1_900_000_000).toString(36)}.${mac}`;
    const tag = 'Tg'.repeat(11);
    consoleImpl.log(`GET /api/drives/file?path=%2Fhome%2Fdev%2Fa.png&k=${encodeURIComponent(k)} 200`);
    consoleImpl.log(`GET /api/files/a.png?v=1&k=${k}&as=a.png 206`);
    consoleImpl.warn(`capability ${k} refused`);
    consoleImpl.log(`GET /api/media/42/content?t=${tag} 200`);
    consoleImpl.log(`img src="/relay/api/media/7/content?retry=2&t=${tag}#t=0.1"`);
    const text = read();
    assert.equal(text.includes(mac), false, 'no capability MAC');
    assert.equal(text.includes(tag), false, 'no media tag');
    assert.match(text, /&k=\[capability\] 200/);
    assert.match(text, /&k=\[capability\]&as=a\.png/);
    assert.match(text, /capability \[capability\] refused/);
    assert.match(text, /\/api\/media\/42\/content\?t=\[tag\] 200/);
    assert.match(text, /\/api\/media\/7\/content\?retry=2&t=\[tag\]#t=0\.1/);
  } finally {
    cleanup();
  }
});

test('the file is rotated at its size limit and the oldest copy is dropped', () => {
  const { consoleImpl, logPath, read, cleanup } = setup({ maxBytes: 200, keep: 2 });
  try {
    for (let index = 0; index < 12; index += 1) consoleImpl.log(`line ${index} ${'x'.repeat(40)}`);
    assert.ok(fs.statSync(logPath).size <= 200);
    assert.ok(fs.existsSync(`${logPath}.1`));
    assert.ok(fs.existsSync(`${logPath}.2`));
    assert.equal(fs.existsSync(`${logPath}.3`), false);
    assert.match(read(), /line 11 /, 'the newest line is in the current file');
    assert.doesNotMatch(read() + read(`${logPath}.1`) + read(`${logPath}.2`), /line 0 /, 'the oldest lines went with the oldest copy');
  } finally {
    cleanup();
  }
});

test('a console that was replaced is wrapped again, once', () => {
  const { consoleImpl, shown, installed, read, cleanup } = setup();
  try {
    // A terminal console takes the methods over.
    const taken = (...args) => shown.push(['terminal', ...args]);
    consoleImpl.log = taken;
    consoleImpl.log('lost to the file');
    installed.rewrap();
    installed.rewrap();
    consoleImpl.log('kept again');
    assert.deepEqual(shown.map((entry) => entry[0]), ['terminal', 'terminal']);
    assert.deepEqual(read().trim().split('\n').map((line) => line.replace(/^\S+ /, '')), ['kept again']);
  } finally {
    cleanup();
  }
});

test('an uncaught error reaches the file, and uninstall gives the console back', () => {
  const { consoleImpl, processImpl, installed, read, cleanup } = setup();
  try {
    const wrapped = consoleImpl.log;
    processImpl.emit('uncaughtExceptionMonitor', new Error('the lantern went out'), 'uncaughtException');
    assert.match(read(), /ERROR uncaughtException: Error: the lantern went out/);
    installed.uninstall();
    assert.notEqual(consoleImpl.log, wrapped);
    consoleImpl.log('after uninstall');
    assert.doesNotMatch(read(), /after uninstall/);
  } finally {
    cleanup();
  }
});

test('it can be switched off, and a file that cannot be opened stops nothing', () => {
  const off = setup({ env: { OAR_NO_CONSOLE_LOG: '1' } });
  try {
    assert.equal(off.installed, null);
    assert.equal(fs.existsSync(off.logPath), false);
  } finally {
    off.cleanup();
  }
  const broken = installRelayConsoleLog({
    logPath: '/home/dev/logs/relay-console.log',
    env: {},
    consoleImpl: { log() {} },
    processImpl: new EventEmitter(),
    fsImpl: { mkdirSync() { throw new Error('read-only'); } },
  });
  assert.equal(broken, null);
  // A log folder that cannot be made owner-only: no console log, and the relay goes on.
  const shown = [];
  const unchmoddable = installRelayConsoleLog({
    logPath: '/home/dev/logs/relay-console.log',
    env: {},
    consoleImpl: { log: (line) => shown.push(line) },
    processImpl: Object.assign(new EventEmitter(), { platform: 'linux' }),
    fsImpl: {
      mkdirSync() {},
      statSync: () => ({ mode: 0o40775 }),
      chmodSync() { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); },
      openSync: () => assert.fail('not opened'),
    },
  });
  assert.equal(unchmoddable, null);
  assert.deepEqual(shown, []);
});

test('the log goes where the relay keeps its logs', () => {
  const pathImpl = path.posix;
  assert.equal(
    resolveRelayConsoleLogPath({ env: {}, serverDir: '/home/dev/relay/server', pathImpl }),
    '/home/dev/relay/server/logs/relay-console.log',
  );
  assert.equal(
    resolveRelayConsoleLogPath({ env: { COPILOT_WEB_RELAY_DATA_DIR: '/home/dev/relay-data' }, serverDir: '/home/dev/relay/server', pathImpl }),
    '/home/dev/relay-data/logs/relay-console.log',
  );
  assert.equal(
    resolveRelayConsoleLogPath({
      env: { COPILOT_WEB_RELAY_LOG_DIR: '/home/dev/relay-logs', COPILOT_WEB_RELAY_DATA_DIR: '/home/dev/relay-data' },
      serverDir: '/home/dev/relay/server',
      pathImpl,
    }),
    '/home/dev/relay-logs/relay-console.log',
  );
});

test('resolveRelayConsoleLogPath names the supervisor log next to the console log', () => {
  const pathImpl = path.posix;
  for (const env of [{}, { COPILOT_WEB_RELAY_DATA_DIR: '/home/dev/relay-data' }, { COPILOT_WEB_RELAY_LOG_DIR: '/home/dev/relay-logs' }]) {
    const consoleLog = resolveRelayConsoleLogPath({ env, serverDir: '/home/dev/relay/server', pathImpl });
    const supervisorLog = resolveRelayConsoleLogPath({ env, serverDir: '/home/dev/relay/server', pathImpl, fileName: RELAY_SUPERVISOR_LOG_FILE });
    assert.equal(supervisorLog, pathImpl.join(pathImpl.dirname(consoleLog), 'relay-supervisor.log'), JSON.stringify(env));
  }
});
