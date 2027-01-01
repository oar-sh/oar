// The `oar` version gate (a CLI older than the relay's or the database's
// schema refuses the commands that run the relay or write its data; a newer
// one refuses only a second `start`) and `oar status` as a read-only report
// (no spawn, no service start, no lock write or removal, the database opened
// read-only at most). The relay, systemd and the terminal are fakes; every
// path is in a temp dir.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import Database from 'better-sqlite3';

import { cliVersionGate, main, runStatus } from '../bin/oar.js';
import { SCHEMA_VERSION } from './db-schema.mjs';
import { checkDatabaseFile, linkWalRefusal, resolveDatabaseFile } from './services/database-file.mjs';
import { processIdentity } from './services/relay-singleton-guard.mjs';
import { hashOwnerToken } from '../shared/relay-credentials.mjs';

const OAR_PATH = '/opt/oar-test/lib/node_modules/@oar-sh/oar/bin/oar.js';
const S = SCHEMA_VERSION;

// A throwaway install: a global one (no .git), or a checkout. The relay ran
// once (its secrets are there); `db` writes an oar.db stamped with that
// user_version: a rollback-journal one, a WAL one closed cleanly (`wal: true`:
// no -wal or -shm left), or a WAL one still open with the stamp only in its
// -wal (`wal: 'live'`, as while a relay runs). `link`: oar.db is a symlink to
// the database elsewhere (`noLink` says why it could not be made).
function makeInstall(t, { version = '9.9.9', checkout = false, db = null, wal = false, link = false } = {}) {
  // Resolved: the gate opens resolved paths, and the pins below compare them with root.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-cli-version-gate-')));
  // A live WAL handle closes before the rm: Windows does not remove an open file.
  let live = null;
  t.after(() => {
    live?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const packageRoot = path.join(root, 'pkg');
  fs.mkdirSync(path.join(packageRoot, 'server'), { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ version }));
  if (checkout) fs.mkdirSync(path.join(packageRoot, '.git'));
  const stateRoot = path.join(root, 'state');
  const dataDir = checkout ? path.join(packageRoot, 'server', 'data') : path.join(stateRoot, 'data');
  const configPath = checkout ? path.join(packageRoot, 'server', 'config.json') : path.join(stateRoot, 'config.json');
  // Owner-only, as the relay keeps it.
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(configPath, JSON.stringify({ port: 4100, localhostOnly: true }));
  fs.writeFileSync(path.join(dataDir, 'relay-secrets.json'), JSON.stringify({
    version: 1,
    owner: { hash: hashOwnerToken('old-token'), createdAt: '2026-01-01T00:00:00.000Z', rotatedAt: null, legacyPlaintext: false },
    agentKey: crypto.randomBytes(32).toString('base64url'),
  }));
  const dbPath = path.join(dataDir, 'oar.db');
  const dbFile = link ? path.join(root, 'elsewhere', 'real.db') : dbPath;
  if (link) fs.mkdirSync(path.dirname(dbFile));
  let noLink = null;
  if (db !== null) {
    const handle = new Database(dbFile);
    if (wal) handle.pragma('journal_mode = WAL');
    if (wal === 'live') handle.pragma('wal_autocheckpoint = 0');
    handle.exec('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT)');
    handle.pragma(`user_version = ${db}`);
    if (wal === 'live') live = handle;
    else handle.close();
  }
  if (link) try { fs.symlinkSync(dbFile, dbPath); } catch (error) { noLink = error.code || error.message; }
  const install = { root, packageRoot, dataDir, dbPath, dbFile, noLink, lines: [], errors: [], spawned: [], spawnedSync: [], opened: [] };
  install.lockPath = path.join(dataDir, 'relay-server.lock');
  install.output = () => [...install.lines, ...install.errors].join('\n');
  install.options = (overrides = {}) => ({
    packageRoot,
    homeDir: path.join(root, 'home'),
    cwd: path.join(root, 'home'),
    platform: 'linux',
    env: { OAR_STATE_ROOT: stateRoot, XDG_CONFIG_HOME: path.join(root, 'xdg'), PATH: '/usr/bin' },
    logger: { log: (line) => install.lines.push(String(line)), error: (line) => install.errors.push(String(line)) },
    stdin: { isTTY: false },
    stdout: { isTTY: false },
    interfaces: {},
    readFileImpl: () => { throw new Error('ENOENT'); },
    isPortFreeImpl: async () => true,
    isProcessAliveImpl: () => false,
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
    // systemctl answers as a host without a systemd user session.
    spawnSyncImpl: (command, args = []) => { install.spawnedSync.push([command, ...args].join(' ')); return { status: 1 }; },
    spawnImpl: (command, args) => { install.spawned.push([command, ...args].join(' ')); return { exitCode: null, unref() {} }; },
    openDatabaseImpl: (file, options) => {
      install.opened.push({ file, options });
      return new Database(file, options);
    },
    cliSchemaVersion: S,
    oarPath: OAR_PATH,
    lockGraceMs: 10,
    pollMs: 2,
    ...overrides,
  });
  return install;
}

// A relay answering its status call (any token: the gate reads, it does not authenticate).
function relayAt(fields) {
  return async (url) => {
    if (new URL(String(url)).pathname !== '/api/status') return { ok: false, status: 404 };
    return { ok: true, json: async () => ({ cliOnline: false, ...fields }) };
  };
}

// A port that accepts the connection and then stays silent.
const silentPort = async () => {
  const error = new Error('The operation was aborted due to timeout');
  error.name = 'TimeoutError';
  throw error;
};

// Commands that record their call instead of running.
function recording() {
  const calls = [];
  const commands = {};
  for (const name of ['start', 'stop', 'restart', 'url', 'agent-token', 'setup', 'service', 'autostart', 'uninstall', 'doctor', 'backup', 'update', 'build-native', 'sdk', 'help', 'version']) {
    commands[name] = async ({ argv }) => { calls.push([name, argv]); return { code: 0, reason: name }; };
  }
  return { calls, commands };
}

const GATED = [['start'], ['restart'], ['update'], ['backup'], ['setup'], ['service', 'status'], ['autostart', 'status'], ['uninstall'], ['build-native'], ['sdk']];
const WARNED = [['stop'], ['url'], ['agent-token'], ['doctor'], ['help'], ['version']];

// ─── the gate ────────────────────────────────────────────────────────────────

test('an oar older than the running relay\'s schema refuses the relay and database commands with 78, warns on the rest', async (t) => {
  const install = makeInstall(t);
  const fetchImpl = relayAt({ version: '9.9.10', schemaVersion: S + 1 });
  for (const argv of [...GATED, ['start', '--force']]) {
    const { calls, commands } = recording();
    install.errors.length = 0;
    const result = await main(install.options({ argv, commands, fetchImpl }));
    assert.deepEqual(result, { code: 78, reason: 'CLI_VERSION_MISMATCH' }, argv.join(' '));
    assert.deepEqual(calls, [], `${argv.join(' ')} did not run`);
    assert.equal(install.errors.length, 1);
    assert.equal(install.errors[0], `[oar] CLI_VERSION_MISMATCH: this oar (9.9.9, schema ${S}) is older than the running relay (9.9.10, schema ${S + 1}), so \`oar ${argv[0]}\` does not run. This oar: ${OAR_PATH}. Use the oar that came with the relay (which -a oar; on Windows: where oar), or install this one again with the npm of its own Node.js (npm install -g @oar-sh/oar).`);
  }
  for (const argv of WARNED) {
    const { calls, commands } = recording();
    install.errors.length = 0;
    const result = await main(install.options({ argv, commands, fetchImpl }));
    assert.equal(result.code, 0, argv.join(' '));
    assert.deepEqual(calls, [[argv[0], []]]);
    assert.equal(install.errors.length, 1, 'one warning line, on stderr');
    assert.match(install.errors[0], new RegExp(`^\\[oar\\] This oar \\(9\\.9\\.9, schema ${S}\\) is older than the running relay \\(9\\.9\\.10, schema ${S + 1}\\)\\. This oar: ${OAR_PATH.replace(/[./@]/g, '\\$&')}\\.`));
  }
});

test('without a running relay an older oar reads the database read-only, refuses on a newer schema and changes no file', async (t) => {
  const install = makeInstall(t, { db: S + 1 });
  const before = fs.statSync(install.dbPath);
  const filesBefore = fs.readdirSync(install.dataDir).sort();
  for (const argv of GATED) {
    const { calls, commands } = recording();
    install.errors.length = 0;
    assert.deepEqual(await main(install.options({ argv, commands })), { code: 78, reason: 'CLI_VERSION_MISMATCH' }, argv.join(' '));
    assert.deepEqual(calls, []);
    assert.match(install.errors[0], new RegExp(`is older than the database ${install.dbPath.replace(/[./\\]/g, '\\$&')} \\(schema ${S + 1}\\)`));
  }
  assert.deepEqual(install.opened, [], 'without a -wal or -journal the header is read, SQLite is not opened');
  assert.equal(fs.statSync(install.dbPath).mtimeMs, before.mtimeMs, 'the database was not written');
  assert.deepEqual(fs.readdirSync(install.dataDir).sort(), filesBefore, 'no -wal, -shm or new file');
});

test('a WAL database closed cleanly is read from its header and gets no -wal or -shm; a live -wal is read through SQLite', async (t) => {
  const closed = makeInstall(t, { db: S + 1, wal: true });
  const filesBefore = fs.readdirSync(closed.dataDir).sort();
  assert.deepEqual(filesBefore.filter((name) => name.startsWith('oar.db')), ['oar.db'], 'the fixture left no -wal or -shm');
  for (const argv of [['start'], ['backup'], ['url']]) {
    const { commands } = recording();
    await main(closed.options({ argv, commands }));
    await runStatus(closed.options());
  }
  assert.match(closed.errors[0], /CLI_VERSION_MISMATCH: .*is older than the database .*\(schema \d+\)/);
  assert.ok(closed.lines.includes(`[oar] Database: schema ${S + 1} (${closed.dbPath})`), closed.lines.join('\n'));
  assert.deepEqual(closed.opened, []);
  assert.deepEqual(fs.readdirSync(closed.dataDir).sort(), filesBefore, 'no -wal, -shm or new file beside the database');

  // The stamp is only in the -wal (the header still says 0): SQLite reads it, read-only.
  const live = makeInstall(t, { db: S + 1, wal: 'live' });
  assert.ok(fs.existsSync(`${live.dbPath}-wal`));
  const { calls, commands } = recording();
  assert.deepEqual(await main(live.options({ argv: ['start'], commands })), { code: 78, reason: 'CLI_VERSION_MISMATCH' });
  assert.deepEqual(calls, []);
  await runStatus(live.options());
  assert.ok(live.lines.includes(`[oar] Database: schema ${S + 1} (${live.dbPath})`), live.lines.join('\n'));
  assert.equal(live.opened.length, 2);
  assert.deepEqual(live.opened.map(({ file }) => file), [live.dbPath, live.dbPath], 'no link: the path itself');
  for (const { options } of live.opened) assert.deepEqual(options, { readonly: true, fileMustExist: true, timeout: 2000 });
});

test('a symlinked database with a live WAL is read where SQLite keeps the -wal: beside the file the link points to', async (t) => {
  const install = makeInstall(t, { db: S + 1, wal: 'live', link: true });
  if (install.noLink) return t.skip(`symlinks cannot be made here (${install.noLink})`);
  assert.ok(fs.existsSync(`${install.dbFile}-wal`) && !fs.existsSync(`${install.dbPath}-wal`), 'the -wal is beside the target only');
  const { calls, commands } = recording();
  assert.deepEqual(await main(install.options({ argv: ['start'], commands })), { code: 78, reason: 'CLI_VERSION_MISMATCH' });
  assert.deepEqual(calls, []);
  assert.match(install.errors[0], new RegExp(`is older than the database .*\\(schema ${S + 1}\\)`));
  assert.equal(install.opened[0].file, fs.realpathSync(install.dbFile), 'SQLite opens the file the -wal sits beside (Windows does not follow the link to it)');

  // A -wal beside the link (an earlier relay on Windows) sends the read through SQLite too.
  const beside = makeInstall(t, { db: S + 1, link: true });
  fs.writeFileSync(`${beside.dbPath}-wal`, '');
  const run = recording();
  assert.deepEqual(await main(beside.options({ argv: ['start'], commands: run.commands })), { code: 78, reason: 'CLI_VERSION_MISMATCH' });
  assert.equal(beside.opened.length, 1, 'read by SQLite, not from the header');

  // Stale side files beside the link, live ones beside the target: the live ones are read.
  const both = makeInstall(t, { db: S + 1, wal: 'live', link: true });
  fs.writeFileSync(`${both.dbPath}-wal`, 'x'.repeat(4096));
  fs.writeFileSync(`${both.dbPath}-shm`, '');
  const third = recording();
  assert.deepEqual(await main(both.options({ argv: ['start'], commands: third.commands })), { code: 78, reason: 'CLI_VERSION_MISMATCH' });
  assert.deepEqual(both.opened.map(({ file }) => file), [fs.realpathSync(both.dbFile)]);
});

test('a -wal with changes beside a linked oar.db and none beside its target refuses start, restart and update with the relay\'s own line; an empty one does not', async (t) => {
  const install = makeInstall(t, { db: S, link: true });
  if (install.noLink) return t.skip(`symlinks cannot be made here (${install.noLink})`);
  const wal = `${install.dbPath}-wal`;
  fs.writeFileSync(wal, 'x'.repeat(4096));
  const real = fs.realpathSync(install.dbFile);
  const why = `${wal} lies beside the link ${install.dbPath} and holds changes not yet written into ${real}, the file it points to, which has no -wal with changes. `
    + `Start the previous version once so it writes them in, or move ${wal} (and ${install.dbPath}-shm) beside ${real}, then start again.`;
  const line = `[data] Not starting: ${why}`;
  assert.equal(checkDatabaseFile(resolveDatabaseFile(install.dataDir)).refusal, line, 'the relay\'s start refuses with this line');
  for (const argv of [['start'], ['start', '--force'], ['restart'], ['update']]) {
    const { calls, commands } = recording();
    install.errors.length = 0;
    assert.deepEqual(await main(install.options({ argv, commands })), { code: 78, reason: 'DATABASE_FILE' }, argv.join(' '));
    assert.deepEqual(calls, []);
    assert.deepEqual(install.errors, [line]);
  }
  const { calls, commands } = recording();
  install.errors.length = 0;
  assert.equal((await main(install.options({ argv: ['backup'], commands }))).code, 0);
  assert.deepEqual(calls, [['backup', []]]);
  assert.deepEqual(install.errors, [`[oar] The relay does not start: ${why}`]);

  // An empty -wal holds nothing: start goes on, without a word.
  fs.writeFileSync(wal, '');
  const empty = recording();
  install.errors.length = 0;
  assert.equal((await main(install.options({ argv: ['start'], commands: empty.commands }))).code, 0);
  assert.deepEqual([empty.calls, install.errors], [[['start', []]], []]);

  // An unlinked database's -wal is its own.
  const plain = makeInstall(t, { db: S, wal: 'live' });
  const run = recording();
  assert.equal((await main(plain.options({ argv: ['start'], commands: run.commands }))).code, 0);
  assert.deepEqual([run.calls, plain.errors], [[['start', []]], []]);
});

test('oar never opens a database whose -wal lies beside its link: a clean WAL target gets no -wal or -shm, so the relay\'s start still refuses', async (t) => {
  // The real driver, no recording fake: a read-only open of a WAL database makes its -wal and -shm.
  const install = makeInstall(t, { db: S, wal: true, link: true });
  if (install.noLink) return t.skip(`symlinks cannot be made here (${install.noLink})`);
  const real = fs.realpathSync(install.dbFile);
  fs.writeFileSync(`${install.dbPath}-wal`, 'x'.repeat(4096));
  const refusal = () => checkDatabaseFile(resolveDatabaseFile(install.dataDir)).refusal;
  const line = refusal();
  assert.match(line, /^\[data\] Not starting: /);
  const options = (argv, commands) => install.options({ argv, commands, openDatabaseImpl: undefined });
  for (const argv of [['start'], ['restart'], ['update']]) {
    const { calls, commands } = recording();
    assert.deepEqual(await main(options(argv, commands)), { code: 78, reason: 'DATABASE_FILE' }, argv.join(' '));
    assert.deepEqual(calls, []);
  }
  for (const argv of [['backup'], ['url']]) assert.equal((await main(options(argv, recording().commands))).code, 0);
  await runStatus(install.options({ openDatabaseImpl: undefined }));
  assert.deepEqual(fs.readdirSync(path.dirname(real)), ['real.db'], 'nothing beside the target');
  assert.equal(refusal(), line, 'the relay\'s start still refuses');

  // An empty -wal and a -shm beside the target, as a read-only open leaves them (Windows: 32 KB), hide nothing.
  fs.writeFileSync(`${real}-wal`, '');
  fs.writeFileSync(`${real}-shm`, Buffer.alloc(32768));
  assert.equal(refusal(), line);
  assert.deepEqual(await main(options(['start'], recording().commands)), { code: 78, reason: 'DATABASE_FILE' });
});

test('a hot journal beside the database is not read past: SQLite cannot roll it back read-only, so nothing is compared or changed', async (t) => {
  const install = makeInstall(t);
  // A transaction that spilled into the file and its journal, caught mid-way (the copies).
  const source = path.join(install.root, 'source.db');
  const writer = new Database(source);
  writer.exec('CREATE TABLE filler (data BLOB)');
  writer.pragma('cache_size = 1');
  writer.exec('BEGIN');
  writer.pragma(`user_version = ${S + 1}`);
  const insert = writer.prepare('INSERT INTO filler VALUES (randomblob(200))');
  for (let i = 0; i < 4000; i += 1) insert.run();
  assert.ok(fs.existsSync(`${source}-journal`));
  fs.copyFileSync(source, install.dbPath);
  fs.copyFileSync(`${source}-journal`, `${install.dbPath}-journal`);
  writer.exec('ROLLBACK');
  writer.close();
  const before = [fs.readFileSync(install.dbPath), fs.readFileSync(`${install.dbPath}-journal`)];
  const { calls, commands } = recording();
  assert.equal((await main(install.options({ argv: ['backup'], commands }))).code, 0);
  assert.deepEqual(calls, [['backup', []]]);
  assert.deepEqual(install.errors, [`[oar] The database's schema version could not be read (${install.dbPath}: SQLITE_READONLY_ROLLBACK); this oar did not compare it.`]);
  assert.ok(fs.readFileSync(install.dbPath).equals(before[0]) && fs.readFileSync(`${install.dbPath}-journal`).equals(before[1]), 'both files as they were');
});

test('beside a silent relay whose lock has no format, start, restart and update refuse, --force too; the lock stays', async (t) => {
  const install = makeInstall(t, { db: 0 });
  fs.writeFileSync(install.lockPath, JSON.stringify({ pid: 4242 }));
  const lockBefore = fs.readFileSync(install.lockPath, 'utf8');
  const alive = (pid) => pid === 4242;
  const holder = `A relay of an older OAR (process 4242) holds the lock ${install.lockPath}`;
  const advice = 'Stop it first, with the oar that started it; if process 4242 is no relay, remove that lock file.';
  for (const argv of [['start'], ['start', '--force'], ['restart'], ['update']]) {
    const { calls, commands } = recording();
    install.errors.length = 0;
    assert.deepEqual(await main(install.options({ argv, commands, isProcessAliveImpl: alive })), { code: 78, reason: 'CLI_VERSION_MISMATCH' }, argv.join(' '));
    assert.deepEqual(calls, [], `${argv.join(' ')} did not run`);
    assert.deepEqual(install.errors, [`[oar] CLI_VERSION_MISMATCH: ${holder} and does not answer, so \`oar ${argv[0]}\` does not run beside it (--force neither). ${advice}`]);
  }
  for (const argv of [['url'], ['backup'], ['stop']]) {
    const { calls, commands } = recording();
    install.errors.length = 0;
    assert.equal((await main(install.options({ argv, commands, isProcessAliveImpl: alive }))).code, 0, argv.join(' '));
    assert.deepEqual(calls, [[argv[0], []]]);
    assert.deepEqual(install.errors, [`[oar] ${holder} and does not answer: it may be starting, stuck or failing to start. ${advice}`]);
  }
  await runStatus(install.options({ isProcessAliveImpl: alive }));
  assert.equal(install.lines[1], '[oar] Relay: an older OAR, version unknown (process 4242 holds its lock)');
  assert.equal(fs.readFileSync(install.lockPath, 'utf8'), lockBefore, 'the lock was not removed');
  assert.deepEqual(install.spawned, []);

  // Its process gone, the lock is a leftover: start goes on (runStart removes it, as before).
  const { calls, commands } = recording();
  assert.equal((await main(install.options({ argv: ['start'], commands, isProcessAliveImpl: () => false }))).code, 0);
  assert.deepEqual(calls, [['start', []]]);
});

test('beside a silent relay whose lock has no format, oar status tells a -wal left beside a linked oar.db too', async (t) => {
  const install = makeInstall(t, { db: S, link: true });
  if (install.noLink) return t.skip(`symlinks cannot be made here (${install.noLink})`);
  fs.writeFileSync(install.lockPath, JSON.stringify({ pid: 4242 }));
  fs.writeFileSync(`${install.dbPath}-wal`, 'x'.repeat(4096));
  const why = linkWalRefusal(install.dbPath);
  assert.ok(why);
  await runStatus(install.options({ isProcessAliveImpl: (pid) => pid === 4242 }));
  const warning = install.lines.find((line) => line.includes('holds the lock'));
  assert.ok(warning, install.lines.join('\n'));
  assert.ok(warning.endsWith(` The relay does not start: ${why}`), warning);
});

test('beside a silent relay whose lock has no format, the database still refuses an oar older than its schema', async (t) => {
  const alive = (pid) => pid === 4242;
  const newer = makeInstall(t, { db: S + 1 });
  fs.writeFileSync(newer.lockPath, JSON.stringify({ pid: 4242 }));
  const holder = `A relay of an older OAR (process 4242) holds the lock ${newer.lockPath} and does not answer`;
  const older = `this oar (9.9.9, schema ${S}) is older than the database ${newer.dbPath} (schema ${S + 1})`;
  for (const argv of [['backup'], ['setup'], ['service', 'status'], ['sdk']]) {
    const { calls, commands } = recording();
    newer.errors.length = 0;
    assert.deepEqual(await main(newer.options({ argv, commands, isProcessAliveImpl: alive })), { code: 78, reason: 'CLI_VERSION_MISMATCH' }, argv.join(' '));
    assert.deepEqual(calls, [], `${argv.join(' ')} did not run`);
    assert.ok(newer.errors[0].startsWith(`[oar] CLI_VERSION_MISMATCH: ${older}, so \`oar ${argv[0]}\` does not run.`), newer.errors[0]);
  }
  // The runtime commands keep the lock's reason; a warned command names both.
  const run = recording();
  newer.errors.length = 0;
  assert.equal((await main(newer.options({ argv: ['start'], commands: run.commands, isProcessAliveImpl: alive }))).code, 78);
  assert.ok(newer.errors[0].startsWith(`[oar] CLI_VERSION_MISMATCH: ${holder}, so \`oar start\``), newer.errors[0]);
  newer.errors.length = 0;
  assert.equal((await main(newer.options({ argv: ['url'], commands: recording().commands, isProcessAliveImpl: alive }))).code, 0);
  assert.match(newer.errors[0], new RegExp(`^\\[oar\\] ${holder.replace(/[./\\()]/g, '\\$&')}.* This oar \\(9\\.9\\.9, schema ${S}\\) is older than the database`));

  // A database at this oar's schema: the lock alone, backup goes on.
  const same = makeInstall(t, { db: S });
  fs.writeFileSync(same.lockPath, JSON.stringify({ pid: 4242 }));
  const { calls, commands } = recording();
  assert.equal((await main(same.options({ argv: ['backup'], commands, isProcessAliveImpl: alive }))).code, 0);
  assert.deepEqual(calls, [['backup', []]]);
  assert.equal(same.errors.length, 1);
  assert.doesNotMatch(same.errors[0], /older than the database/);
});

test('the gate leaves relay-previous.json in place while nothing answers', async (t) => {
  const install = makeInstall(t, { db: S });
  const previousPath = path.join(install.dataDir, 'relay-previous.json');
  fs.writeFileSync(previousPath, JSON.stringify({ port: 4101, localhostOnly: true }));
  const gate = await cliVersionGate(install.options(), 'backup');
  assert.equal(gate.ok, true);
  assert.equal(gate.check.other.what, 'database');
  assert.ok(fs.existsSync(previousPath), 'the settings the relay was started with are kept until it restarts');
});

test('an oar that cannot load its own schema version says so once and compares nothing', async (t) => {
  const install = makeInstall(t);
  const options = (more) => install.options({ cliSchemaVersion: undefined, importSchemaImpl: async () => { throw new SyntaxError('Unexpected token'); }, fetchImpl: relayAt({ version: '9.9.10', schemaVersion: S + 1 }), ...more });
  const { calls, commands } = recording();
  assert.equal((await main(options({ argv: ['start'], commands }))).code, 0);
  assert.deepEqual(calls, [['start', []]]);
  assert.deepEqual(install.errors, ['[oar] This oar could not read its own schema version; not compared.']);
  await runStatus(options());
  assert.equal(install.lines[0], '[oar] OAR 9.9.9, schema unknown');
  assert.equal(install.lines.at(-1), '[oar] This oar could not read its own schema version; not compared.');

  // Beside a silent relay whose lock has no format, the line follows the lock's.
  fs.writeFileSync(install.lockPath, JSON.stringify({ pid: 4242 }));
  install.errors.length = 0;
  const run = recording();
  assert.equal((await main(options({ argv: ['url'], commands: run.commands, fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); }, isProcessAliveImpl: (pid) => pid === 4242 }))).code, 0);
  assert.equal(install.errors.length, 1);
  assert.match(install.errors[0], /^\[oar\] A relay of an older OAR \(process 4242\) holds the lock .* This oar could not read its own schema version; not compared\.$/);
});

test('a newer oar refuses only a second start beside an older running relay; --force, restart and update go on', async (t) => {
  const install = makeInstall(t);
  for (const relay of [
    { version: '9.9.8', schemaVersion: S - 1 },
    { version: '9.9.8', schemaVersion: S }, // a newer release, same schema
    { version: '9.9.8' }, // a relay from before the schema version
  ]) {
    const fetchImpl = relayAt(relay);
    const { calls, commands } = recording();
    install.errors.length = 0;
    assert.deepEqual(await main(install.options({ argv: ['start'], commands, fetchImpl })), { code: 78, reason: 'CLI_VERSION_MISMATCH' }, JSON.stringify(relay));
    assert.match(install.errors[0], /is newer than the running relay \(9\.9\.8, schema .*\); `oar start` would start a second relay beside it\..*--force starts anyway\.$/);
    for (const argv of [['start', '--force'], ['restart'], ['update'], ['backup'], ['setup'], ['url']]) {
      install.errors.length = 0;
      assert.equal((await main(install.options({ argv, commands, fetchImpl }))).code, 0, argv.join(' '));
      assert.match(install.errors.join('\n'), /is newer than the running relay/, 'a warning, not a refusal');
    }
    assert.deepEqual(calls.map(([name]) => name), ['start', 'restart', 'update', 'backup', 'setup', 'url']);
  }
});

test('there is no --force for an older oar, and a newer oar on an older stopped database starts without a word', async (t) => {
  const older = makeInstall(t);
  const { calls, commands } = recording();
  assert.deepEqual(await main(older.options({ argv: ['start', '--force'], commands, fetchImpl: relayAt({ version: '9.9.9', schemaVersion: S + 1 }) })), { code: 78, reason: 'CLI_VERSION_MISMATCH' });
  assert.deepEqual(calls, []);

  for (const stamp of [0, S - 1]) {
    const upgrade = makeInstall(t, { db: stamp });
    const run = recording();
    assert.equal((await main(upgrade.options({ argv: ['start'], commands: run.commands }))).code, 0);
    assert.deepEqual(run.calls, [['start', []]], 'the normal upgrade: start migrates the older database');
    assert.deepEqual(upgrade.errors, []);
  }
});

test('a checkout compares schemas, not package versions', async (t) => {
  const install = makeInstall(t, { checkout: true, version: '0.9.1' });
  const { calls, commands } = recording();
  assert.equal((await main(install.options({ argv: ['start'], commands, fetchImpl: relayAt({ version: '0.9.46', schemaVersion: S }) }))).code, 0);
  assert.deepEqual(install.errors, [], 'an older package version with the same schema is no mismatch in a checkout');
  assert.equal((await main(install.options({ argv: ['start'], commands, fetchImpl: relayAt({ version: '0.9.0', schemaVersion: S }) }))).code, 0);
  assert.deepEqual(calls.length, 2);
  assert.deepEqual(await main(install.options({ argv: ['start'], commands, fetchImpl: relayAt({ version: '0.9.0', schemaVersion: S - 1 }) })), { code: 78, reason: 'CLI_VERSION_MISMATCH' });
  assert.match(install.errors.at(-1), /this oar \(0\.9\.1 checkout, schema \d+\) is newer than the running relay/);

  // An installed oar with the same schema tells the releases apart.
  const installed = makeInstall(t, { version: '9.9.9' });
  assert.equal((await main(installed.options({ argv: ['backup'], commands, fetchImpl: relayAt({ version: '9.9.10', schemaVersion: S }) }))).code, 0);
  assert.match(installed.errors.join('\n'), /This oar \(9\.9\.9, schema \d+\) is older than the running relay \(9\.9\.10/);
});

test('a database that cannot be read is reported and not compared; a missing one is not created', async (t) => {
  const install = makeInstall(t, { db: S, wal: 'live' });
  const { calls, commands } = recording();
  const broken = install.options({ argv: ['backup'], commands, openDatabaseImpl: () => { const error = new Error('unable to open database file'); error.code = 'SQLITE_CANTOPEN'; throw error; } });
  assert.equal((await main(broken)).code, 0);
  assert.deepEqual(calls, [['backup', []]]);
  assert.equal(install.errors.length, 1);
  assert.match(install.errors[0], /The database's schema version could not be read \(.*oar\.db: SQLITE_CANTOPEN\); this oar did not compare it\./);

  // A foreign or cut-off file in its place, without a -wal.
  for (const content of ['not a database at all, but long enough to fill a header. '.repeat(3), 'SQLite format 3\0short']) {
    const foreign = makeInstall(t);
    fs.writeFileSync(foreign.dbPath, content);
    const run = recording();
    assert.equal((await main(foreign.options({ argv: ['start'], commands: run.commands }))).code, 0);
    assert.deepEqual(run.calls, [['start', []]]);
    assert.deepEqual(foreign.errors, [`[oar] The database's schema version could not be read (${foreign.dbPath}: not an SQLite database); this oar did not compare it.`]);
    assert.equal(fs.readFileSync(foreign.dbPath, 'utf8'), content);
  }

  const fresh = makeInstall(t);
  assert.equal((await main(fresh.options({ argv: ['backup'], commands }))).code, 0);
  assert.deepEqual(fresh.opened, [], 'no database: nothing is opened');
  assert.ok(!fs.existsSync(fresh.dbPath), 'nor created');
});

test('the gate names the real path of the oar that ran', async (t) => {
  const install = makeInstall(t);
  const options = install.options({ oarPath: undefined, fetchImpl: relayAt({ version: '9.9.10', schemaVersion: S + 1 }) });
  const gate = await cliVersionGate({ ...options, logger: options.logger }, 'start');
  assert.equal(gate.ok, false);
  assert.equal(gate.check.cli.path, fs.realpathSync(path.resolve(import.meta.dirname, '..', 'bin', 'oar.js')));
  assert.ok(install.errors[0].includes(`This oar: ${gate.check.cli.path}.`));
});

// ─── the menu ────────────────────────────────────────────────────────────────

function fakeTerminal() {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  const output = new PassThrough();
  output.isTTY = true;
  let text = '';
  output.on('data', (chunk) => { text += chunk; });
  return { input, output, text: () => text };
}

async function until(check, what) {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

test('opening the menu starts nothing; its Start entry passes the version gate', async (t) => {
  const install = makeInstall(t, { db: S + 1 });
  const terminal = fakeTerminal();
  const unlinked = [];
  t.mock.method(fs, 'unlinkSync', (target) => { unlinked.push(String(target)); });
  const done = main(install.options({ argv: [], stdin: terminal.input, stdout: terminal.output, env: { ...install.options().env, NO_COLOR: '1' } }));
  await until(() => terminal.text().includes('> 1  Start'), 'the menu');
  assert.match(terminal.text(), /relay stopped/);
  assert.match(terminal.text(), /! This oar \(9\.9\.9, schema \d+\) is older than the database/);
  assert.deepEqual(install.spawned, [], 'opening the menu spawned nothing');
  terminal.input.write('1');
  await until(() => terminal.text().includes('Press a key'), 'the pause after Start');
  assert.match(install.errors.join('\n'), /CLI_VERSION_MISMATCH: .*`oar start` does not run/);
  assert.deepEqual(install.spawned, [], 'Start was refused');
  terminal.input.write(' ');
  await until(() => terminal.text().split('> 1  Start').length > 2, 'the redraw');
  terminal.input.write('q');
  assert.deepEqual(await done, { code: 0, reason: 'menu-quit' });
  assert.ok(install.spawnedSync.every((line) => /^systemctl --user show-environment$/.test(line)), install.spawnedSync.join('; '));
  assert.deepEqual(unlinked, []);
});

// ─── oar status ──────────────────────────────────────────────────────────────

// Every file under the install with its size and mtime.
function snapshot(dir) {
  const files = {};
  const walk = (at) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else { const stat = fs.statSync(full); files[full] = `${stat.size}:${stat.mtimeMs}`; }
    }
  };
  walk(dir);
  return files;
}

const WRITERS = ['writeFileSync', 'appendFileSync', 'renameSync', 'unlinkSync', 'rmSync', 'mkdirSync', 'copyFileSync', 'openSync'];

test('oar status only reads: a stopped relay, a stale lock, a live lock on a silent port and a relay on hold', async (t) => {
  const threeMinutesAgo = new Date(Date.now() - 3 * 60_000 - 5000).toISOString();
  const scenarios = [
    { name: 'stopped', code: 3, reason: 'relay-stopped' },
    { name: 'stopped, WAL database', code: 3, reason: 'relay-stopped', wal: true },
    { name: 'stale lock', code: 3, reason: 'relay-stopped', lock: { pid: 999_999_999, startedAt: threeMinutesAgo, token: 'x' }, previous: true },
    { name: 'live lock, silent port', code: 4, reason: 'relay-not-answering', alive: true, fetchImpl: silentPort,
      lock: { format: 2, pid: process.pid, startedAt: threeMinutesAgo, token: 'x', holder: processIdentity(process.pid) } },
    { name: 'live lock, refused port', code: 4, reason: 'relay-not-answering', alive: true,
      lock: { format: 2, pid: process.pid, startedAt: threeMinutesAgo, token: 'x', holder: processIdentity(process.pid) } },
    { name: 'on hold', code: 0, reason: 'relay-running',
      fetchImpl: relayAt({ version: '9.9.9', schemaVersion: S, storageHold: { held: true, since: '2026-12-17T21:04:00.000Z', cause: 'sqlite-full', where: 'insertMsg', freeBytes: null, volume: 'C:' } }) },
  ];
  for (const scenario of scenarios) {
    const install = makeInstall(t, { db: S, wal: !!scenario.wal });
    if (scenario.lock) fs.writeFileSync(install.lockPath, JSON.stringify(scenario.lock));
    // The settings a running relay was started with before `oar setup` changed them: kept too.
    if (scenario.previous) fs.writeFileSync(path.join(install.dataDir, 'relay-previous.json'), JSON.stringify({ port: 4101, localhostOnly: true }));
    const before = snapshot(install.root);
    const writes = [];
    const unclosed = new Map();
    const closeSync = fs.closeSync;
    const mocks = [t.mock.method(fs, 'closeSync', function (fd) { unclosed.delete(fd); return closeSync.call(this, fd); })];
    mocks.push(...WRITERS.map((name) => {
      const original = fs[name];
      return t.mock.method(fs, name, function (...args) {
        // Reading opens are fine, closed again; anything else that touches the install is not.
        if (name === 'openSync' && (args[1] === undefined || args[1] === 'r')) {
          const fd = original.apply(this, args);
          if (String(args[0]).startsWith(install.root)) unclosed.set(fd, String(args[0]));
          return fd;
        }
        if (String(args[0]).startsWith(install.root)) writes.push(`${name} ${args[0]}`);
        return original.apply(this, args);
      });
    }));
    try {
      const result = await runStatus(install.options({
        fetchImpl: scenario.fetchImpl,
        isProcessAliveImpl: () => !!scenario.alive,
      }));
      assert.deepEqual(result, { code: scenario.code, reason: scenario.reason }, scenario.name);
    } finally {
      for (const mock of mocks) mock.mock.restore();
    }
    assert.deepEqual(writes, [], `${scenario.name}: no file written, renamed or removed`);
    assert.deepEqual([...unclosed.values()], [], `${scenario.name}: every file opened is closed`);
    assert.deepEqual(install.spawned, [], `${scenario.name}: nothing spawned`);
    assert.ok(install.spawnedSync.every((line) => line === 'systemctl --user show-environment'), `${scenario.name}: only a read-only systemd probe (${install.spawnedSync.join('; ')})`);
    assert.deepEqual(snapshot(install.root), before, `${scenario.name}: every file as it was, the lock included`);
    for (const { options } of install.opened) assert.deepEqual(options, { readonly: true, fileMustExist: true, timeout: 2000 }, scenario.name);
    if (scenario.name === 'on hold') {
      assert.deepEqual(install.opened, [], 'a running relay tells its own schema');
      assert.ok(install.lines.includes('[oar] The relay is on hold since 2026-12-17T21:04:00.000Z: database writes fail (SQLITE_FULL). Nothing new is accepted; reading works.'), install.lines.join('\n'));
    } else {
      assert.deepEqual(install.opened, [], `${scenario.name}: the database's user_version, from its header`);
      assert.ok(install.lines.includes(`[oar] Database: schema ${S} (${install.dbPath})`), install.lines.join('\n'));
    }
    if (scenario.code === 4) {
      assert.ok(install.lines.includes(`[oar] The relay is not answering (port 4100, this machine only): process ${process.pid} holds its lock, started 3 min ago. It may be starting, recovering, or failing to start; its console log: ${path.join(install.root, 'state', 'logs', 'relay-console.log')}`), install.lines.join('\n'));
    }
  }
});

test('oar status prints both versions and the mismatch, and tells a foreign port holder from a silent relay', async (t) => {
  const install = makeInstall(t);
  assert.deepEqual(await runStatus(install.options({ fetchImpl: relayAt({ version: '9.9.9', schemaVersion: S }) })), { code: 0, reason: 'relay-running' });
  assert.deepEqual(install.lines, [
    `[oar] OAR 9.9.9, schema ${S}`,
    `[oar] Relay: 9.9.9, schema ${S}`,
    '[oar] The relay is running on port 4100 (this machine only): http://localhost:4100/',
    '[oar] Owner token: set (hashed)',
  ]);

  install.lines.length = 0;
  assert.equal((await runStatus(install.options({ fetchImpl: relayAt({ version: '9.9.10', schemaVersion: S + 1 }) }))).code, 0);
  assert.equal(install.lines[1], `[oar] Relay: 9.9.10, schema ${S + 1}`);
  assert.equal(install.lines.at(-1), `[oar] This oar (9.9.9, schema ${S}) is older than the running relay (9.9.10, schema ${S + 1}). This oar: ${OAR_PATH}. Use the oar that came with the relay (which -a oar; on Windows: where oar), or install this one again with the npm of its own Node.js (npm install -g @oar-sh/oar).`);
  assert.deepEqual(install.errors, [], 'status prints the warning once, as its own line');

  // No database yet, nothing answers.
  install.lines.length = 0;
  assert.deepEqual(await runStatus(install.options()), { code: 3, reason: 'relay-stopped' });
  assert.equal(install.lines[1], `[oar] Database: none yet (${install.dbPath})`);
  assert.ok(!fs.existsSync(install.dbPath));

  // A silent port without a live lock holder is another program's.
  install.lines.length = 0;
  assert.deepEqual(await runStatus(install.options({ fetchImpl: silentPort })), { code: 3, reason: 'relay-taken' });
  // A live lock holder whose port answers with another token is "taken" as before.
  fs.writeFileSync(install.lockPath, JSON.stringify({ format: 2, pid: process.pid, startedAt: new Date().toISOString(), holder: processIdentity(process.pid) }));
  assert.deepEqual(await runStatus(install.options({ isProcessAliveImpl: () => true, fetchImpl: async () => ({ ok: false, status: 401 }) })), { code: 3, reason: 'relay-taken' });
});

test('oar status reads an older database\'s stamp and an unstamped one', async (t) => {
  for (const [stamp, line] of [[S - 1, `schema ${S - 1}`], [0, 'schema 0 (not stamped yet: written by an OAR before 0.9.46, or never started)']]) {
    const install = makeInstall(t, { db: stamp });
    assert.equal((await runStatus(install.options())).code, 3);
    assert.equal(install.lines[1], `[oar] Database: ${line} (${install.dbPath})`);
    assert.equal(install.lines.some((each) => /older|newer/.test(each)), false, 'a newer oar on an older database is the normal upgrade, no warning');
  }
});
