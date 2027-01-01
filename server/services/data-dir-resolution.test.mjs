import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import os from 'node:os';

import {
  ensureDataDirs, ensureOwnerOnlyDir, openOwnerOnlyLog, readableByOthersWarnings, resolveDataDir, resolveUploadDir, tightenToOwnerOnly,
} from './data-dir-resolution.mjs';

// Fixed literals per the hygiene guard's placeholder-host convention; the
// platform's path semantics are injected via path.win32, never read from the
// host.
const SERVER_DIR = 'C:\\Users\\dev\\oar\\server';
const CONFIG = 'C:\\Users\\dev\\AppData\\Roaming\\oar\\config.json';

function fakeFs(files) {
  return {
    readFileSync: (p) => {
      if (Object.hasOwn(files, String(p))) return files[String(p)];
      const error = new Error('ENOENT');
      error.code = 'ENOENT';
      throw error;
    },
  };
}

test('the env var wins over everything', () => {
  const dir = resolveDataDir({
    env: { COPILOT_WEB_RELAY_DATA_DIR: 'C:\\Users\\dev\\elsewhere\\data' },
    configPath: CONFIG,
    serverDir: SERVER_DIR,
    fsImpl: fakeFs({ [CONFIG]: '{"dataDir":"C:\\\\Users\\\\dev\\\\ignored"}' }),
    pathImpl: path.win32,
  });
  assert.equal(dir, 'C:\\Users\\dev\\elsewhere\\data');
});

test('an absolute dataDir in config.json is used as-is', () => {
  const dir = resolveDataDir({
    env: {},
    configPath: CONFIG,
    serverDir: SERVER_DIR,
    fsImpl: fakeFs({ [CONFIG]: '{"dataDir":"C:\\\\Users\\\\dev\\\\AppData\\\\Roaming\\\\oar\\\\data"}' }),
    pathImpl: path.win32,
  });
  assert.equal(dir, 'C:\\Users\\dev\\AppData\\Roaming\\oar\\data');
});

test('a relative dataDir resolves against the config directory, not cwd', () => {
  const dir = resolveDataDir({
    env: {},
    configPath: CONFIG,
    serverDir: SERVER_DIR,
    fsImpl: fakeFs({ [CONFIG]: '{"dataDir":"data"}' }),
    pathImpl: path.win32,
  });
  assert.equal(dir, 'C:\\Users\\dev\\AppData\\Roaming\\oar\\data');
});

test('no env, no config key: the server directory default', () => {
  for (const contents of ['{}', '{"dataDir":""}', '{"dataDir":"   "}', 'not json']) {
    const dir = resolveDataDir({
      env: {},
      configPath: CONFIG,
      serverDir: SERVER_DIR,
      fsImpl: fakeFs({ [CONFIG]: contents }),
      pathImpl: path.win32,
    });
    assert.equal(dir, 'C:\\Users\\dev\\oar\\server\\data', `contents: ${contents}`);
  }
});

test('a missing config file falls through to the default without throwing', () => {
  const dir = resolveDataDir({
    env: {},
    configPath: CONFIG,
    serverDir: SERVER_DIR,
    fsImpl: fakeFs({}),
    pathImpl: path.win32,
  });
  assert.equal(dir, 'C:\\Users\\dev\\oar\\server\\data');
});

test('uploads follow a data dir the env var or config.json chose', () => {
  const chosen = 'C:\\Users\\dev\\AppData\\Roaming\\oar\\data';
  assert.equal(
    resolveUploadDir({ dataDir: chosen, env: { COPILOT_WEB_RELAY_DATA_DIR: chosen }, serverDir: SERVER_DIR, pathImpl: path.win32 }),
    'C:\\Users\\dev\\AppData\\Roaming\\oar\\data\\uploads',
  );
  assert.equal(
    resolveUploadDir({ dataDir: chosen, env: {}, serverDir: SERVER_DIR, pathImpl: path.win32 }),
    'C:\\Users\\dev\\AppData\\Roaming\\oar\\data\\uploads',
  );
  // Pinned to the server's own data dir by the env var: inside it, as before.
  assert.equal(
    resolveUploadDir({
      dataDir: 'C:\\Users\\dev\\oar\\server\\data',
      env: { COPILOT_WEB_RELAY_DATA_DIR: 'C:\\Users\\dev\\oar\\server\\data' },
      serverDir: SERVER_DIR,
      pathImpl: path.win32,
    }),
    'C:\\Users\\dev\\oar\\server\\data\\uploads',
  );
});

test('the server directory default keeps uploads beside data/, in <server>/uploads', () => {
  assert.equal(
    resolveUploadDir({ dataDir: 'C:\\Users\\dev\\oar\\server\\data', env: {}, serverDir: SERVER_DIR, pathImpl: path.win32 }),
    'C:\\Users\\dev\\oar\\server\\uploads',
  );
});

test('on win32 the server default is recognised whatever the case of the path', () => {
  assert.equal(
    resolveUploadDir({
      dataDir: 'c:\\users\\DEV\\oar\\SERVER\\data',
      env: {},
      serverDir: SERVER_DIR,
      pathImpl: path.win32,
      platform: 'win32',
    }),
    'C:\\Users\\dev\\oar\\server\\uploads',
  );
});

// ─── Creating the folders at startup ─────────────────────────────────────────

// `files`: paths that are files; `mkdirErrors`: path → the code mkdir fails with.
function startupFs({ missingDrive = null, files = [], mkdirErrors = {} } = {}) {
  const made = [];
  const fail = (code, call, dir) => Object.assign(new Error(`${code}: failed, ${call} '${dir}'`), { code });
  return {
    made,
    statSync: (dir) => {
      if (files.includes(String(dir))) return { isDirectory: () => false };
      if (made.some(([known]) => known === String(dir))) return { isDirectory: () => true };
      throw fail('ENOENT', 'stat', dir);
    },
    mkdirSync: (dir, options) => {
      if (missingDrive && String(dir).toUpperCase().startsWith(missingDrive)) throw fail('ENOENT', 'mkdir', dir);
      if (mkdirErrors[String(dir)]) throw fail(mkdirErrors[String(dir)], 'mkdir', dir);
      made.push([String(dir), options]);
    },
  };
}

function startupRun(fsImpl, { dataDir = 'R:\\oar\\data', uploadDir = 'R:\\oar\\data\\uploads' } = {}) {
  const errors = [];
  const exits = [];
  const ok = ensureDataDirs({
    dataDir,
    uploadDir,
    fsImpl,
    logger: { error: (line) => errors.push(line) },
    exit: (code) => exits.push(code),
  });
  return { ok, errors, exits };
}

// One line, exit code 1, and nothing created after the failure.
function assertStopped({ ok, errors, exits }, pattern) {
  assert.equal(ok, false);
  assert.deepEqual(exits, [78]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], pattern);
  assert.ok(!errors[0].includes('\n'), 'one line, no stack');
}

test('the data and upload folders are created, the data folder private', () => {
  const fsImpl = startupFs();
  const { ok, errors, exits } = startupRun(fsImpl);
  assert.equal(ok, true);
  assert.deepEqual(fsImpl.made, [
    ['R:\\oar\\data', { recursive: true, mode: 0o700 }],
    ['R:\\oar\\data\\uploads', { recursive: true }],
  ]);
  assert.deepEqual(errors, []);
  assert.deepEqual(exits, []);
});

test('a missing data drive ends the start with one line naming the folder and a non-zero exit', () => {
  const fsImpl = startupFs({ missingDrive: 'R:\\' });
  const { ok, errors, exits } = startupRun(fsImpl);
  assert.equal(ok, false);
  assert.deepEqual(exits, [78]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /R:\\oar\\data/);
  assert.match(errors[0], /drive/);
  assert.ok(!errors[0].includes('\n'), 'one line, no stack');
  // Nothing anywhere else: the data must not go to another folder.
  assert.deepEqual(fsImpl.made, []);
});

test('folders that are there already are left as they are', () => {
  const fsImpl = startupFs();
  assert.equal(startupRun(fsImpl).ok, true);
  const before = [...fsImpl.made];
  assert.equal(startupRun(fsImpl).ok, true);
  assert.deepEqual(fsImpl.made, before, 'no second mkdir');
});

test('a file where a folder belongs is named, not passed over', () => {
  for (const file of ['R:\\oar\\data', 'R:\\oar\\data\\uploads']) {
    const fsImpl = startupFs({ files: [file] });
    const run = startupRun(fsImpl);
    assertStopped(run, new RegExp(`^\\[startup\\] ${file.replaceAll('\\', '\\\\')} is a file, not a folder\\. Exiting with code 78\\.$`));
    assert.ok(!fsImpl.made.some(([dir]) => dir === file));
  }
  // A file above the folder: mkdir fails with ENOTDIR, same reason.
  const run = startupRun(startupFs({ mkdirErrors: { 'R:\\oar\\data\\uploads': 'ENOTDIR' } }));
  assertStopped(run, /^\[startup\] Cannot create R:\\oar\\data\\uploads: it or a folder above it is a file, not a folder\. Exiting with code 78\.$/);
});

test('a folder it may not create is named with the error', () => {
  const fsImpl = startupFs({ mkdirErrors: { 'R:\\oar\\data\\uploads': 'EACCES' } });
  const run = startupRun(fsImpl);
  assertStopped(run, /^\[startup\] Cannot create R:\\oar\\data\\uploads: EACCES: .*\. Exiting with code 78\.$/);
  assert.deepEqual(fsImpl.made.map(([dir]) => dir), ['R:\\oar\\data']);
});

test('on Windows, a drive letter that does not exist reads as a missing drive', { skip: process.platform !== 'win32' }, () => {
  const letter = 'QPONMLKJ'.split('').find((candidate) => !fs.existsSync(`${candidate}:\\`));
  assert.ok(letter, 'a free drive letter');
  const dataDir = `${letter}:\\oar\\data`;
  const run = startupRun(fs, { dataDir, uploadDir: `${dataDir}\\uploads` });
  assertStopped(run, new RegExp(`^\\[startup\\] Cannot create ${letter}:\\\\oar\\\\data: its drive or a folder above it is missing\\.`));
});

// ─── Owner-only folders and log files (Linux and macOS) ─────────────────────

// Folders and files by path with their mode; records mkdir, chmod, open and
// fchmod. `owners`: the uid of a path (none: the stat has no uid).
// `chmodError`: the code every chmod fails with.
function modeFs(modes = {}, { owners = {}, chmodError = null } = {}) {
  const calls = [];
  const entries = { ...modes };
  return {
    calls,
    entries,
    statSync: (p) => {
      if (!Object.hasOwn(entries, String(p))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      const uid = Object.hasOwn(owners, String(p)) ? { uid: owners[String(p)] } : {};
      return { mode: 0o40000 | entries[String(p)], isDirectory: () => true, ...uid };
    },
    mkdirSync: (dir, options) => {
      calls.push(['mkdir', String(dir), options]);
      if (!Object.hasOwn(entries, String(dir))) entries[String(dir)] = options?.mode ?? 0o755;
    },
    chmodSync: (p, mode) => {
      calls.push(['chmod', String(p), mode]);
      if (chmodError) throw Object.assign(new Error(`${chmodError}: chmod '${p}'`), { code: chmodError });
      entries[String(p)] = mode;
    },
    openSync: (p, flags, mode) => { calls.push(['open', String(p), flags, mode]); return 7; },
    fchmodSync: (fd, mode) => { calls.push(['fchmod', fd, mode]); },
  };
}

function lines() {
  const logged = [];
  return { logged, logger: { log: (line) => logged.push(line) } };
}

test('a fresh folder is made 0700 and nothing is said', () => {
  const fsImpl = modeFs();
  const { logged, logger } = lines();
  assert.equal(ensureOwnerOnlyDir('/home/dev/.oar/logs', { fsImpl, platform: 'linux', logger }), false);
  assert.deepEqual(fsImpl.calls, [['mkdir', '/home/dev/.oar/logs', { recursive: true, mode: 0o700 }]]);
  assert.deepEqual(logged, []);
});

test('a 0775 folder becomes 0700, said once; the next call finds it tight', () => {
  const fsImpl = modeFs({ '/home/dev/.oar/data': 0o775 });
  const { logged, logger } = lines();
  assert.equal(tightenToOwnerOnly('/home/dev/.oar/data', { fsImpl, platform: 'linux', logger }), true);
  assert.equal(tightenToOwnerOnly('/home/dev/.oar/data', { fsImpl, platform: 'linux', logger }), false);
  assert.deepEqual(fsImpl.calls, [['chmod', '/home/dev/.oar/data', 0o700]]);
  assert.deepEqual(logged, ['[oar] /home/dev/.oar/data was 0775, now 0700 (owner only)']);
});

test('on macOS too; a 0700 folder is left as it is', () => {
  const fsImpl = modeFs({ '/Users/dev/.oar/data': 0o750, '/Users/dev/.oar/logs': 0o700 });
  assert.equal(tightenToOwnerOnly('/Users/dev/.oar/data', { fsImpl, platform: 'darwin', logger: null }), true);
  assert.equal(tightenToOwnerOnly('/Users/dev/.oar/logs', { fsImpl, platform: 'darwin', logger: null }), false);
  assert.deepEqual(fsImpl.calls, [['chmod', '/Users/dev/.oar/data', 0o700]]);
});

test('win32 is skipped: no stat, no chmod, no fchmod', () => {
  const fsImpl = modeFs({ 'C:\\Users\\dev\\oar\\data': 0o777 });
  assert.equal(tightenToOwnerOnly('C:\\Users\\dev\\oar\\data', { fsImpl, platform: 'win32' }), false);
  openOwnerOnlyLog(path.win32.join('C:\\Users\\dev\\oar\\logs', 'server.log'), { fsImpl, platform: 'win32' });
  assert.deepEqual(fsImpl.calls.map(([call]) => call), ['mkdir', 'open']);
});

test('a log file is opened 0600 in a 0700 folder, and one that was there is chmodded', () => {
  const fsImpl = modeFs({ '/home/dev/.oar/logs': 0o775 });
  const { logged, logger } = lines();
  assert.equal(openOwnerOnlyLog('/home/dev/.oar/logs/server.log', { fsImpl, platform: 'linux', logger }), 7);
  assert.deepEqual(fsImpl.calls, [
    ['mkdir', '/home/dev/.oar/logs', { recursive: true, mode: 0o700 }],
    ['chmod', '/home/dev/.oar/logs', 0o700],
    ['open', '/home/dev/.oar/logs/server.log', 'a', 0o600],
    ['fchmod', 7, 0o600],
  ]);
  assert.equal(logged.length, 1);
});

test('on a real folder: 0775 becomes 0700, an old 0644 log 0600', { skip: process.platform === 'win32' }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logs = path.join(root, 'logs');
  fs.mkdirSync(logs);
  fs.chmodSync(logs, 0o775);
  const file = path.join(logs, 'server.log');
  fs.writeFileSync(file, 'earlier\n');
  fs.chmodSync(file, 0o644);
  const fd = openOwnerOnlyLog(file, { logger: null });
  fs.closeSync(fd);
  assert.equal(fs.statSync(logs).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const fresh = path.join(root, 'new', 'relay-console.log');
  fs.closeSync(openOwnerOnlyLog(fresh, { logger: null }));
  assert.equal(fs.statSync(path.dirname(fresh)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(fresh).mode & 0o777, 0o600);
});

test('the relay start tightens a data folder that was there 0775, with one [startup] line', () => {
  const fsImpl = modeFs({ '/home/dev/.oar/data': 0o775, '/home/dev/.oar/data/uploads': 0o775 });
  const logged = [];
  const ok = ensureDataDirs({
    dataDir: '/home/dev/.oar/data',
    uploadDir: '/home/dev/.oar/data/uploads',
    fsImpl,
    platform: 'linux',
    logger: { log: (line) => logged.push(line), error: (line) => logged.push(line) },
    exit: () => assert.fail('no exit'),
  });
  assert.equal(ok, true);
  assert.deepEqual(fsImpl.calls, [['chmod', '/home/dev/.oar/data', 0o700]]);
  assert.deepEqual(logged, ['[startup] /home/dev/.oar/data was 0775, now 0700 (owner only)']);
});

test('a folder of another user is not chmodded: one line says so, and a log in it still opens', () => {
  const fsImpl = modeFs({ '/var/log': 0o775, '/home/dev/.oar/logs': 0o775 }, { owners: { '/var/log': 0, '/home/dev/.oar/logs': 1000 } });
  const { logged, logger } = lines();
  assert.equal(tightenToOwnerOnly('/var/log', { fsImpl, platform: 'linux', logger, uid: 1000 }), false);
  assert.deepEqual(logged, ['[oar] /var/log belongs to another user (uid 0): left at 0775, not made owner-only']);
  assert.equal(openOwnerOnlyLog('/var/log/server.log', { fsImpl, platform: 'linux', logger, uid: 1000 }), 7);
  // Run as root, a folder of the user is not root's either.
  assert.equal(tightenToOwnerOnly('/home/dev/.oar/logs', { fsImpl, platform: 'linux', logger, uid: 0 }), false);
  assert.equal(fsImpl.calls.some(([call]) => call === 'chmod'), false);
  // The user's own folder is tightened.
  assert.equal(tightenToOwnerOnly('/home/dev/.oar/logs', { fsImpl, platform: 'linux', logger, uid: 1000 }), true);
});

test('the relay start ends with one line when its data folder cannot be made owner-only', () => {
  const fsImpl = modeFs({ '/home/dev/.oar/data': 0o775, '/home/dev/.oar/data/uploads': 0o775 }, { chmodError: 'EPERM' });
  const errors = [];
  const exits = [];
  const ok = ensureDataDirs({
    dataDir: '/home/dev/.oar/data',
    uploadDir: '/home/dev/.oar/data/uploads',
    fsImpl,
    platform: 'linux',
    logger: { log() {}, error: (line) => errors.push(line) },
    exit: (code) => exits.push(code),
  });
  assert.equal(ok, false);
  assert.equal(exits.length, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^\[startup\] Cannot make \/home\/dev\/\.oar\/data owner-only: EPERM/);
});

test('oar status advice: a data or home folder others can read is named, nothing else', () => {
  const fsImpl = modeFs({ '/home/dev': 0o755, '/home/dev/.oar/data': 0o700 });
  assert.deepEqual(readableByOthersWarnings({ dataDir: '/home/dev/.oar/data', homeDir: '/home/dev', fsImpl, platform: 'linux' }), [
    'Your home folder /home/dev is readable by others (0755): chmod 700 /home/dev (see the host checklist in docs/security.md)',
  ]);
  const loose = modeFs({ '/home/dev': 0o750, '/home/dev/.oar/data': 0o775 });
  assert.deepEqual(readableByOthersWarnings({ dataDir: '/home/dev/.oar/data', homeDir: '/home/dev', fsImpl: loose, platform: 'linux' }).length, 1);
  assert.deepEqual(readableByOthersWarnings({ dataDir: '/home/dev/none', homeDir: '', fsImpl, platform: 'linux' }), []);
  assert.deepEqual(readableByOthersWarnings({ dataDir: '/home/dev/.oar/data', homeDir: '/home/dev', fsImpl, platform: 'win32' }), []);
  assert.deepEqual(loose.calls, [], 'advice only: nothing changed');
});
