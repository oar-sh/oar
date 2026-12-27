import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createImageConversationRepository } from '../repositories/image-conversation-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { openRelayDatabase, pointSqliteTempDir, SQLITE_TEMP_DIR_NAME } from './database-file.mjs';
import {
  GOOD_PROBES_TO_RESUME,
  HOLD_BELOW_BYTES,
  PROBE_MS,
  PROBE_SETTING_KEY,
  RESUME_AT_BYTES,
  SPACE_CHECK_MS,
  createStorageHealthService,
  guardedDb,
  isGuardedDb,
  isGuardedStatement,
  isStorageError,
  setStorageErrorHandler,
  watchedFreeBytes,
} from './storage-health-service.mjs';
import { fakeClock, fakeStatfs, scratchDataDir, sqliteError, withStorageFaults } from './storage-fault-test-harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

function quietLogger() {
  const lines = [];
  return { lines, log: (line) => lines.push(line), warn: (line) => lines.push(line) };
}

// A scratch relay database with the schema, faults under the guard, and the
// health service on a fake clock and fake statfs.
function setup({ free = 100 * GiB, faults = [] } = {}) {
  const scratch = scratchDataDir();
  const clock = fakeClock();
  const statfs = fakeStatfs(free);
  const logger = quietLogger();
  const raw = new Database(path.join(scratch.dir, 'oar.db'));
  // A scratch database: no fsync per migration.
  raw.pragma('synchronous = OFF');
  applySchema(raw);
  const faulted = withStorageFaults(raw, faults, { clock: clock.now });
  let service = null;
  const db = guardedDb(raw, { onStorageError: (error, where) => service.noteError(error, where) });
  const resumed = [];
  const entered = [];
  service = createStorageHealthService({
    dataDir: scratch.dir,
    getDb: () => db,
    fsImpl: statfs,
    clock: clock.now,
    timers: clock.timers,
    logger,
    onEnter: (state) => entered.push(state),
    onResume: (info) => resumed.push(info),
  });
  return {
    db, faulted, service, clock, statfs, logger, entered, resumed, dir: scratch.dir,
    cleanup: () => { service.stop(); try { db.close(); } catch {} scratch.cleanup(); },
  };
}

test('isStorageError: a full disk, a file SQLite cannot open, an I/O error, ENOSPC and EDQUOT; nothing else', () => {
  for (const code of ['SQLITE_FULL', 'SQLITE_CANTOPEN', 'SQLITE_CANTOPEN_NOTEMPDIR', 'SQLITE_IOERR', 'SQLITE_IOERR_WRITE', 'SQLITE_IOERR_FSYNC', 'ENOSPC', 'EDQUOT']) {
    assert.equal(isStorageError({ code }), true, code);
  }
  assert.equal(isStorageError(sqliteError('SQLITE_FULL')), true);
  for (const code of ['SQLITE_CORRUPT', 'SQLITE_BUSY', 'SQLITE_LOCKED', 'SQLITE_CONSTRAINT_UNIQUE', 'SQLITE_READONLY', 'SQLITE_FULLNESS', 'EACCES', 'ENOENT', '', 42]) {
    assert.equal(isStorageError({ code }), false, String(code));
  }
  for (const value of [null, undefined, 'SQLITE_FULL', new Error('database or disk is full')]) {
    assert.equal(isStorageError(value), false, String(value));
  }
});

test('guardedDb: a storage error from run, get, all, iterate, exec or a COMMIT is noted once and rethrown unchanged', () => {
  const { dir, keep, cleanup } = scratchDataDir();
  try {
    const raw = keep(new Database(path.join(dir, 'g.db')));
    raw.exec('CREATE TABLE t (x INTEGER PRIMARY KEY)');
    const faults = withStorageFaults(raw);
    const noted = [];
    const db = guardedDb(raw, { onStorageError: (error, where) => noted.push({ error, where }) });
    assert.equal(db, raw, 'the same handle, guarded in place');
    assert.ok(db instanceof Database);
    assert.equal(isGuardedDb(db), true);

    const cases = [
      ['SQLITE_FULL', { sql: 'INSERT' }, () => db.prepare('INSERT INTO t (x) VALUES (1)').run(), /^run INSERT INTO t/],
      ['SQLITE_IOERR_WRITE', { sql: 'SELECT x' }, () => db.prepare('SELECT x FROM t').get(), /^get SELECT x FROM t/],
      ['SQLITE_CANTOPEN', { sql: 'SELECT x' }, () => db.prepare('SELECT x FROM t').all(), /^all SELECT x FROM t/],
      ['SQLITE_FULL', { sql: 'SELECT x' }, () => [...db.prepare('SELECT x FROM t').iterate()], /^iterate SELECT x FROM t/],
      ['SQLITE_FULL', { sql: 'DELETE' }, () => db.exec('DELETE FROM t'), /^exec DELETE FROM t/],
      ['SQLITE_FULL', { sql: 'COMMIT' }, () => db.transaction(() => db.prepare('INSERT INTO t (x) VALUES (2)').run())(), /^transaction$/],
      ['SQLITE_FULL', { sql: 'COMMIT' }, () => db.transaction(() => {}).immediate(), /^transaction$/],
    ];
    for (const [code, rule, call, where] of cases) {
      faults.clear();
      faults.add({ code, times: 1, ...rule });
      noted.length = 0;
      let thrown = null;
      try { call(); } catch (error) { thrown = error; }
      assert.equal(thrown?.code, code, `${where} throws`);
      assert.equal(noted.length, 1, `${where} noted once`);
      assert.equal(noted[0].error, thrown, 'the very error is rethrown');
      assert.match(noted[0].where, where);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM t').get().n, 0, 'the failed commit rolled back');

    // A statement's storage error inside a transaction: noted once, not twice.
    faults.clear();
    faults.add({ sql: 'INSERT', times: 1 });
    noted.length = 0;
    assert.throws(() => db.transaction(() => db.prepare('INSERT INTO t (x) VALUES (3)').run())(), { code: 'SQLITE_FULL' });
    assert.equal(noted.length, 1);
    assert.match(noted[0].where, /^run INSERT/);

    // Any other error is rethrown and not noted.
    faults.clear();
    noted.length = 0;
    db.prepare('INSERT INTO t (x) VALUES (9)').run();
    assert.throws(() => db.prepare('INSERT INTO t (x) VALUES (9)').run(), { code: 'SQLITE_CONSTRAINT_PRIMARYKEY' });
    assert.throws(() => db.prepare('SELECT nope FROM t'), { code: 'SQLITE_ERROR' });
    assert.equal(noted.length, 0);
  } finally {
    cleanup();
  }
});

test('guardedDb iterate(): an error after the first row is noted once and rethrown; return() before next() frees the connection', () => {
  const { dir, keep, cleanup } = scratchDataDir();
  try {
    const raw = keep(new Database(path.join(dir, 'i.db')));
    raw.exec('CREATE TABLE t (x INTEGER PRIMARY KEY); INSERT INTO t (x) VALUES (1), (2)');
    // Under the guard, as the native iterator would: one row, then the disk.
    const failure = sqliteError('SQLITE_IOERR_READ');
    const prepare = raw.prepare;
    raw.prepare = function stubbedPrepare(sql) {
      const statement = prepare.apply(this, arguments);
      if (sql.includes('stub')) {
        statement.iterate = function* stubIterate() {
          yield { x: 1 };
          throw failure;
        };
      }
      return statement;
    };
    const noted = [];
    const db = guardedDb(raw, { onStorageError: (error, where) => noted.push({ error, where }) });

    const rows = [];
    let thrown = null;
    try {
      for (const row of db.prepare('SELECT x FROM t /* stub */').iterate()) rows.push(row);
    } catch (error) { thrown = error; }
    assert.deepEqual(rows, [{ x: 1 }]);
    assert.equal(thrown, failure, 'the very error is rethrown');
    assert.equal(noted.length, 1);
    assert.equal(noted[0].error, failure);
    assert.match(noted[0].where, /^iterate SELECT x FROM t/);

    // return() before the first next(): the native iterator is closed too.
    const iterator = db.prepare('SELECT x FROM t').iterate();
    assert.equal(iterator[Symbol.iterator](), iterator);
    assert.equal(iterator.return().done, true);
    db.prepare('INSERT INTO t (x) VALUES (3)').run();
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM t').get().n, 3);
    assert.equal(noted.length, 1);
  } finally {
    cleanup();
  }
});

test('guardedDb: results, chained statement modes and the transaction variants work as before; a second guard changes nothing', () => {
  const db = guardedDb(new Database(':memory:'));
  try {
    db.exec('CREATE TABLE t (x)');
    const insert = db.prepare('INSERT INTO t (x) VALUES (?)');
    assert.equal(isGuardedStatement(insert), true);
    assert.equal(insert.run(1).changes, 1);
    assert.deepEqual(db.prepare('SELECT x FROM t').pluck().all(), [1]);
    assert.equal(db.prepare('SELECT x FROM t').pluck().get(), 1);
    assert.deepEqual([...db.prepare('SELECT x FROM t').raw().iterate()], [[1]]);
    const tx = db.transaction((value) => insert.run(value).changes);
    assert.equal(tx.default, tx);
    assert.equal(tx.database, db);
    for (const variant of ['deferred', 'immediate', 'exclusive']) {
      assert.equal(typeof tx[variant], 'function');
      assert.equal(tx[variant].immediate, tx.immediate);
      assert.equal(tx[variant](2), 1);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM t').get().n, 4);

    const prepare = db.prepare;
    assert.equal(guardedDb(db), db);
    assert.equal(db.prepare, prepare, 'not wrapped twice');

    // The handler can come later: until then a storage error is only rethrown.
    const noted = [];
    setStorageErrorHandler(db, (error) => noted.push(error.code));
    const error = sqliteError('SQLITE_FULL');
    assert.throws(() => db.transaction(() => { throw error; })(), (thrown) => thrown === error);
    assert.deepEqual(noted, ['SQLITE_FULL']);
  } finally {
    db.close();
  }
});

test('every stmts.* of the runtime goes through the guard: the four repositories on the handle openRelayDatabase returns', () => {
  // server-runtime.mjs builds stmts from these four repositories on `db`,
  // and `db` is openRelayDatabase's answer.
  const runtime = fs.readFileSync(path.join(here, '..', 'server-runtime.mjs'), 'utf8');
  assert.match(runtime, /const db = openRelayDatabase\(Database, DB_PATH/);
  const literal = runtime.match(/const stmts = \{([\s\S]*?)\n\};/);
  assert.ok(literal, 'the stmts literal');
  assert.deepEqual(literal[1].trim().split(/\s*,\s*/).filter(Boolean), [
    '...createSessionRepository(db)',
    '...createMessageRepository(db)',
    '...createQuestionRepository(db)',
    '...createImageConversationRepository(db)',
  ]);

  const { dir, cleanup } = scratchDataDir();
  try {
    const db = openRelayDatabase(Database, path.join(dir, 'oar.db'), { logger: null, env: {} });
    try {
      db.pragma('synchronous = OFF');
      applySchema(db);
      const stmts = {
        ...createSessionRepository(db),
        ...createMessageRepository(db),
        ...createQuestionRepository(db),
        ...createImageConversationRepository(db),
      };
      const statements = [];
      for (const [name, value] of Object.entries(stmts)) {
        if (value?.constructor?.name === 'Statement') statements.push([name, value]);
        else if (value && typeof value === 'object') {
          for (const [inner, each] of Object.entries(value)) {
            if (each?.constructor?.name === 'Statement') statements.push([`${name}.${inner}`, each]);
          }
        }
      }
      assert.ok(statements.length > 200, `found ${statements.length} statements`);
      const unguarded = statements.filter(([, statement]) => !isGuardedStatement(statement)).map(([name]) => name);
      assert.deepEqual(unguarded, []);
    } finally {
      db.close();
    }
  } finally {
    cleanup();
  }
});

test('the first storage error enters the hold, with one line; later ones are summed up once a minute', () => {
  const t = setup({ faults: [{ table: 'app_settings', writes: true }] });
  try {
    const write = () => t.db.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES ('k', 'v', 'now')").run();
    assert.throws(write, { code: 'SQLITE_FULL' });
    assert.equal(t.service.held, true);
    assert.deepEqual(t.service.state(), {
      held: true,
      since: '2026-12-17T21:04:00.000Z',
      cause: 'sqlite-full',
      where: "run INSERT INTO app_settings (key, value, updated_at) VALUES ('k', 'v', 'now')",
      freeBytes: 100 * GiB,
      volume: t.dir,
    });
    assert.equal(t.entered.length, 1);
    assert.equal(t.logger.lines.length, 1);
    assert.match(t.logger.lines[0], /^\[storage-hold\] entered: sqlite-full at run INSERT INTO app_settings/);

    for (let i = 0; i < 5; i += 1) assert.throws(write, { code: 'SQLITE_FULL' });
    t.service.noteError(sqliteError('SQLITE_IOERR_WRITE'), 'elsewhere');
    assert.equal(t.logger.lines.length, 1, 'no line per error');
    assert.equal(t.service.state().cause, 'sqlite-full', 'the first cause stays');
    t.clock.advance(60_000);
    assert.equal(t.logger.lines.length, 2);
    assert.match(t.logger.lines[1], /^\[storage-hold\] still on hold \(sqlite-full since 2026-12-17T21:04:00.000Z\): 6 more storage error\(s\) in the last minute\.$/);
    t.clock.advance(60_000);
    assert.equal(t.logger.lines.length, 2, 'a quiet minute says nothing');

    t.service.noteError(new Error('boom'));
    t.service.noteError({ code: 'SQLITE_CORRUPT' });
    t.clock.advance(60_000);
    assert.equal(t.logger.lines.length, 2, 'other errors are not counted');
  } finally {
    t.cleanup();
  }
});

test('any other error enters no hold', () => {
  const t = setup();
  try {
    for (const error of [new Error('x'), { code: 'SQLITE_CORRUPT' }, { code: 'SQLITE_BUSY' }, null]) {
      assert.equal(t.service.noteError(error, 'w'), false);
    }
    assert.equal(t.service.held, false);
    assert.equal(t.service.state(), null);
    assert.equal(t.service.noteError({ code: 'ENOSPC' }, 'upload'), true);
    assert.equal(t.service.state().cause, 'low-space');
  } finally {
    t.cleanup();
  }
});

test('free space: the owner\'s thresholds, hold below 512 MiB and resume at 1 GiB or more', () => {
  assert.equal(HOLD_BELOW_BYTES, 512 * MiB);
  assert.equal(RESUME_AT_BYTES, 1 * GiB);
  assert.equal(SPACE_CHECK_MS, 60_000);
  assert.equal(PROBE_MS, 30_000);
  assert.equal(GOOD_PROBES_TO_RESUME, 2);
});

test('the free-space timer (60 s, unref\'d) enters the hold below 512 MiB without any error, not at 512 MiB', () => {
  const t = setup({ free: 512 * MiB });
  try {
    t.service.start();
    assert.deepEqual(t.clock.active, [{ ms: 60_000, unrefed: true }]);
    t.clock.advance(59_999);
    assert.equal(t.statfs.calls.length, 0);
    t.clock.advance(1);
    assert.deepEqual(t.statfs.calls, [t.dir], 'statfs on the data folder');
    assert.equal(t.service.held, false, 'exactly 512 MiB is enough');
    t.statfs.set(512 * MiB - 1);
    t.clock.advance(60_000);
    assert.equal(t.service.held, true);
    assert.equal(t.service.state().cause, 'low-space');
    assert.equal(t.service.state().freeBytes, 512 * MiB - 1);
    assert.match(t.logger.lines[0], /^\[storage-hold\] entered: low-space; 511 MB free on the volume of /);
    assert.ok(t.clock.active.every((timer) => timer.unrefed), 'every timer is unref\'d');
    t.service.stop();
    assert.deepEqual(t.clock.active, []);
  } finally {
    t.cleanup();
  }
});

test('a tmp/ that is a junction (a symlink off Windows) to another folder: the watch reads that folder\'s free space too, the lower counts', () => {
  const { dir, cleanup } = scratchDataDir();
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-storage-tmp-target-'));
  try {
    fs.symlinkSync(target, path.join(dir, SQLITE_TEMP_DIR_NAME), 'junction');
    const real = fs.realpathSync(target);
    const free = new Map([[dir, 100 * GiB], [real, 100 * GiB]]);
    const calls = [];
    const fsImpl = { realpathSync: fs.realpathSync, statfsSync: (at) => { calls.push(at); return { bsize: 1, bavail: free.get(at) ?? 0 }; } };
    const entered = [];
    const service = createStorageHealthService({ dataDir: dir, fsImpl, logger: null, onEnter: (state) => entered.push(state) });
    assert.equal(service.checkFreeSpace(), 100 * GiB);
    assert.deepEqual(calls, [dir, real], 'the data folder and the folder tmp/ leads to');
    free.set(real, 512 * MiB - 1);
    assert.equal(service.checkFreeSpace(), 512 * MiB - 1);
    assert.equal(service.held, true, 'low space behind the junction holds');
    assert.equal(entered[0].cause, 'low-space');
    assert.equal(entered[0].volume, real, 'the hold names the volume tmp/ leads to');
    assert.equal(watchedFreeBytes(dir, { statfsSync: fsImpl.statfsSync }), 100 * GiB, 'no realpath: the data folder alone');
  } finally {
    cleanup();
    fs.rmSync(target, { recursive: true, force: true });
  }
});

// The data folder and the folder its tmp/ leads to on two volumes, free bytes set per folder; a database whose writes fail.
function twoVolumes({ data, tmp }) {
  const dir = path.join(os.tmpdir(), 'oar-two-volumes');
  const elsewhere = path.join(os.tmpdir(), 'oar-two-volumes-tmp');
  const free = new Map([[dir, data], [elsewhere, tmp]]);
  const fsImpl = {
    realpathSync: (at) => (at === path.join(dir, SQLITE_TEMP_DIR_NAME) ? elsewhere : at),
    statfsSync: (at) => ({ bsize: 1, bavail: free.get(at) ?? 0 }),
  };
  const failing = { pragma: () => 0, exec: () => { throw sqliteError('SQLITE_FULL'); } };
  const service = createStorageHealthService({ dataDir: dir, fsImpl, getDb: () => failing, logger: null, timers: { setInterval: () => null, clearInterval: () => {} } });
  return { dir, elsewhere, free, service };
}

test('a failed preflight write or a database error with room to resume on both volumes names the data folder', () => {
  const first = twoVolumes({ data: 100 * GiB, tmp: 2 * GiB });
  const answer = first.service.preflight();
  assert.deepEqual([answer.ok, answer.held], [false, true]);
  assert.deepEqual([first.service.state().cause, first.service.state().volume, first.service.state().freeBytes], ['preflight', first.dir, 100 * GiB]);

  const second = twoVolumes({ data: 100 * GiB, tmp: 2 * GiB });
  second.service.noteError(sqliteError('SQLITE_FULL'), 'run INSERT');
  assert.deepEqual([second.service.state().volume, second.service.state().freeBytes], [second.dir, 100 * GiB]);
});

test('a hold names the volume below the resume threshold, as that keeps it: tmp/\'s or the data folder\'s', () => {
  const tmpLow = twoVolumes({ data: 100 * GiB, tmp: 700 * MiB });
  assert.equal(tmpLow.service.preflight().held, true);
  assert.deepEqual([tmpLow.service.state().cause, tmpLow.service.state().volume, tmpLow.service.state().freeBytes], ['preflight', tmpLow.elsewhere, 700 * MiB]);
  // What "Check now" answers is what the state names.
  assert.deepEqual([tmpLow.service.checkNow().reason, tmpLow.service.state().freeBytes], ['low-space', 700 * MiB]);

  const tmpLowError = twoVolumes({ data: 100 * GiB, tmp: 700 * MiB });
  tmpLowError.service.noteError(sqliteError('SQLITE_FULL'), 'run INSERT');
  assert.deepEqual([tmpLowError.service.state().volume, tmpLowError.service.state().freeBytes], [tmpLowError.elsewhere, 700 * MiB]);

  const dataLow = twoVolumes({ data: 700 * MiB, tmp: 100 * GiB });
  dataLow.service.noteError(sqliteError('SQLITE_FULL'), 'run INSERT');
  assert.deepEqual([dataLow.service.state().volume, dataLow.service.state().freeBytes], [dataLow.dir, 700 * MiB]);
});

test('while held, free bytes and volume change together: tmp/ freed past the resume threshold gives the data folder back', () => {
  const db = twoVolumes({ data: 100 * GiB, tmp: 700 * MiB });
  db.service.noteError(sqliteError('SQLITE_FULL'), 'run INSERT');
  db.free.set(db.elsewhere, 5 * GiB);
  db.free.set(db.dir, 90 * GiB);
  db.service.checkFreeSpace();
  assert.deepEqual([db.service.state().volume, db.service.state().freeBytes], [db.dir, 90 * GiB], 'the timer\'s check');
  db.free.set(db.elsewhere, 500 * MiB);
  db.service.checkNow();
  assert.deepEqual([db.service.state().volume, db.service.state().freeBytes], [db.elsewhere, 500 * MiB], 'a probe');
  db.free.set(db.elsewhere, 2 * GiB);
  db.free.set(db.dir, 80 * GiB);
  db.service.checkNow();
  assert.deepEqual([db.service.state().volume, db.service.state().freeBytes], [db.dir, 80 * GiB], 'a probe');

  const low = twoVolumes({ data: 100 * GiB, tmp: 100 * MiB });
  low.service.checkFreeSpace();
  assert.deepEqual([low.service.state().volume, low.service.state().freeBytes], [low.elsewhere, 100 * MiB]);
  low.free.set(low.dir, 50 * MiB);
  low.service.checkFreeSpace();
  assert.deepEqual([low.service.state().volume, low.service.state().freeBytes], [low.dir, 50 * MiB], 'the timer\'s check');
  low.free.set(low.elsewhere, 10 * MiB);
  low.service.checkNow();
  assert.deepEqual([low.service.state().volume, low.service.state().freeBytes], [low.elsewhere, 10 * MiB], 'a probe');
});

test('an unreadable free space enters no hold', () => {
  const t = setup({ free: new Error('ENOSYS') });
  try {
    assert.equal(t.service.checkFreeSpace(), null);
    assert.equal(t.service.held, false);
  } finally {
    t.cleanup();
  }
});

test('while held, a probe every 30 s; two good ones in a row resume, and the free space must be 1 GiB or more', () => {
  const t = setup({ free: 100 * MiB });
  try {
    t.service.start();
    t.clock.advance(60_000);
    assert.equal(t.service.held, true);
    t.statfs.set(RESUME_AT_BYTES - 1);
    t.clock.advance(5 * 30_000);
    assert.equal(t.service.held, true, 'under 1 GiB no probe passes');
    assert.equal(t.db.prepare('SELECT 1 FROM app_settings WHERE key = ?').get(PROBE_SETTING_KEY), undefined, 'and nothing was written');

    t.statfs.set(RESUME_AT_BYTES);
    const before = t.clock.now();
    t.clock.advance(30_000);
    assert.equal(t.service.held, true, 'one good probe is not enough');
    t.clock.advance(30_000);
    assert.equal(t.service.held, false);
    assert.equal(t.resumed.length, 1);
    assert.equal(t.resumed[0].how, 'probe');
    assert.equal(t.resumed[0].cause, 'low-space');
    assert.ok(t.clock.now() - before === 60_000);
    assert.match(t.logger.lines.at(-1), /^\[storage-hold\] resumed \(probe\) after \d+ s on hold \(low-space, 0 storage error\(s\) while held\)\.$/);
    assert.deepEqual(t.clock.active, [{ ms: 60_000, unrefed: true }], 'only the free-space timer is left');
  } finally {
    t.cleanup();
  }
});

test('stop() while held, then start(): the 30 s probe runs again and resumes', () => {
  const t = setup({ free: 100 * MiB });
  try {
    t.service.start();
    t.clock.advance(60_000);
    assert.equal(t.service.held, true);
    t.service.stop();
    assert.deepEqual(t.clock.active, []);
    t.service.start();
    t.service.start();
    assert.deepEqual(t.clock.active.map((timer) => timer.ms).sort((a, b) => a - b), [PROBE_MS, 60_000, SPACE_CHECK_MS].sort((a, b) => a - b));
    assert.ok(t.clock.active.every((timer) => timer.unrefed));
    t.statfs.set(RESUME_AT_BYTES);
    t.clock.advance(2 * PROBE_MS);
    assert.equal(t.service.held, false);
    assert.equal(t.resumed[0].how, 'probe');
  } finally {
    t.cleanup();
  }
});

test('a failed probe starts the count again', () => {
  const t = setup();
  try {
    t.service.noteError(sqliteError('SQLITE_FULL'), 'w');
    assert.equal(t.service.probe().ok, true);
    t.faulted.add({ table: 'app_settings', times: 1 });
    const failed = t.service.probe();
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, 'sqlite-full');
    assert.equal(failed.goodProbes, 0);
    assert.equal(t.service.probe().resumed, false);
    assert.equal(t.service.held, true);
    const second = t.service.probe();
    assert.equal(second.resumed, true);
    assert.equal(t.service.held, false);
    assert.equal(t.resumed.length, 1);
    // The probe's own storage error is not counted as a new one.
    assert.equal(t.resumed[0].errors, 0);
  } finally {
    t.cleanup();
  }
});

test('the probe write: temp table, 64 KiB, app_settings storage.probe.at, commit, temp table dropped, temp cache as before', () => {
  const t = setup();
  try {
    t.db.pragma('temp.cache_size = -1234');
    const result = t.service.probe();
    assert.equal(result.ok, true);
    const row = t.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(PROBE_SETTING_KEY);
    assert.equal(row.value, '2026-12-17T21:04:00.000Z');
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM temp.sqlite_master WHERE name = '_storage_probe'").get().n, 0);
    assert.equal(t.db.pragma('temp.cache_size', { simple: true }), -1234);
    assert.equal(t.db.inTransaction, false);
    const writes = t.faulted.thrown.length;
    assert.equal(writes, 0);
  } finally {
    t.cleanup();
  }
});

test('a probe that fails inside its transaction rolls back and leaves nothing behind', () => {
  for (const rule of [{ sql: '_storage_probe(x) VALUES', code: 'SQLITE_FULL' }, { table: 'app_settings', code: 'SQLITE_IOERR_WRITE' }, { sql: 'COMMIT', code: 'SQLITE_FULL' }]) {
    const t = setup();
    try {
      t.db.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES (?, 'before', 'x')").run(PROBE_SETTING_KEY);
      t.faulted.add({ times: 1, ...rule });
      const result = t.service.probe();
      assert.equal(result.ok, false, JSON.stringify(rule));
      assert.equal(result.code, rule.code);
      assert.equal(t.db.inTransaction, false);
      assert.equal(t.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(PROBE_SETTING_KEY).value, 'before');
      assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM temp.sqlite_master WHERE name = '_storage_probe'").get().n, 0);
    } finally {
      t.cleanup();
    }
  }
});

test('"check now": one passing probe resumes, a failing one keeps the hold', () => {
  const t = setup({ free: 100 * MiB });
  try {
    t.service.checkFreeSpace();
    assert.equal(t.service.held, true);
    const refused = t.service.checkNow();
    assert.deepEqual([refused.ok, refused.reason, refused.resumed, refused.held], [false, 'low-space', false, true]);
    t.statfs.set(2 * GiB);
    const passed = t.service.checkNow();
    assert.deepEqual([passed.ok, passed.resumed, passed.held], [true, true, false]);
    assert.equal(t.resumed[0].how, 'check');
    assert.equal(t.service.checkNow().resumed, false, 'nothing to resume');
  } finally {
    t.cleanup();
  }
});

test('preflight: low space or a failing probe write starts in the hold; a good one does not', () => {
  {
    const t = setup({ free: 100 * MiB });
    try {
      assert.equal(t.service.preflight().ok, false);
      assert.deepEqual([t.service.state().cause, t.service.state().where], ['low-space', 'preflight']);
    } finally {
      t.cleanup();
    }
  }
  {
    const t = setup({ faults: [{ table: 'app_settings', code: 'SQLITE_CANTOPEN' }] });
    try {
      const result = t.service.preflight();
      assert.equal(result.ok, false);
      assert.equal(result.held, true);
      assert.deepEqual([t.service.state().cause, t.service.state().where], ['preflight', 'SQLITE_CANTOPEN']);
      assert.equal(t.logger.lines.length, 1, 'the probe\'s own error makes no second entry');
    } finally {
      t.cleanup();
    }
  }
  {
    // Between the hold and the resume thresholds a start is fine.
    const t = setup({ free: 700 * MiB });
    try {
      assert.equal(t.service.preflight().ok, true);
      assert.equal(t.service.held, false);
      assert.equal(t.logger.lines.length, 0);
    } finally {
      t.cleanup();
    }
  }
});

// ─── Real temp files, in a fresh process (SQLite reads SQLITE_TMPDIR once) ───

const moduleUrl = (file) => pathToFileURL(path.join(here, file)).href;

function runChild(source, env = {}) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: here,
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, ...env },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
}

const spillSource = (dataDir) => `
  import fs from 'node:fs';
  import Database from 'better-sqlite3';
  import { openRelayDatabase } from ${JSON.stringify(moduleUrl('database-file.mjs'))};
  const db = openRelayDatabase(Database, ${JSON.stringify(path.join(dataDir, 'oar.db'))}, { logger: null });
  db.exec('CREATE TEMP TABLE spill (x)');
  db.pragma('temp.cache_size = 2');
  const insert = db.prepare('INSERT INTO spill (x) VALUES (zeroblob(10000))');
  for (let i = 0; i < 200; i += 1) insert.run();
  const open = fs.existsSync('/proc/self/fd')
    ? fs.readdirSync('/proc/self/fd').map((fd) => { try { return fs.readlinkSync('/proc/self/fd/' + fd); } catch { return ''; } })
    : [];
  const listed = fs.readdirSync(${JSON.stringify(path.join(dataDir, SQLITE_TEMP_DIR_NAME))});
  console.log(JSON.stringify({ open, listed }));
`;

test('Windows: a temp table that spills lands in <dataDir>/tmp', { skip: process.platform !== 'win32' && 'Windows only (TMP/TEMP through GetTempPathW)' }, () => {
  const { dir, cleanup } = scratchDataDir();
  try {
    const { listed } = runChild(spillSource(dir), { TMP: path.join(dir, 'elsewhere'), TEMP: path.join(dir, 'elsewhere') });
    assert.ok(listed.some((name) => name.startsWith('etilqs_')), `temp files in tmp/: ${listed.join(', ')}`);
  } finally {
    cleanup();
  }
});

test('Windows: with tmp/ a junction, a spilled temp table lands in the junction\'s target', { skip: process.platform !== 'win32' && 'Windows only (TMP/TEMP through GetTempPathW)' }, () => {
  const { dir, cleanup } = scratchDataDir();
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-storage-tmp-target-'));
  try {
    fs.symlinkSync(target, path.join(dir, SQLITE_TEMP_DIR_NAME), 'junction');
    const { listed } = runChild(spillSource(dir), { TMP: path.join(dir, 'elsewhere'), TEMP: path.join(dir, 'elsewhere') });
    assert.ok(listed.some((name) => name.startsWith('etilqs_')), `temp files through the junction: ${listed.join(', ')}`);
    assert.ok(fs.lstatSync(path.join(dir, SQLITE_TEMP_DIR_NAME)).isSymbolicLink(), 'the junction stays');
  } finally {
    cleanup();
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('POSIX: pointSqliteTempDir before the process\'s first SQLite open puts a spilled temp table in <dataDir>/tmp', { skip: !fs.existsSync('/proc/self/fd') && 'needs /proc/self/fd' }, () => {
  const { dir, cleanup } = scratchDataDir();
  try {
    const { open } = runChild(spillSource(dir));
    const tempDir = path.join(fs.realpathSync(dir), SQLITE_TEMP_DIR_NAME);
    const temps = open.filter((link) => link.includes('etilqs_'));
    assert.ok(temps.length > 0, `a temp file is open: ${open.join(', ')}`);
    assert.ok(temps.every((link) => link.startsWith(`${tempDir}${path.sep}`)), temps.join(', '));
  } finally {
    cleanup();
  }
});

test('POSIX: the probe write spills into a real temp file in SQLite\'s temp folder', { skip: !fs.existsSync('/proc/self/fd') && 'needs /proc/self/fd' }, () => {
  const { dir, cleanup } = scratchDataDir();
  try {
    // The temp files open while the probe writes app_settings, inside its transaction.
    const source = `
      import fs from 'node:fs';
      import Database from 'better-sqlite3';
      import { applySchema } from ${JSON.stringify(pathToFileURL(path.join(here, '..', 'db-schema.mjs')).href)};
      import { pointSqliteTempDir } from ${JSON.stringify(moduleUrl('database-file.mjs'))};
      import { createStorageHealthService, guardedDb } from ${JSON.stringify(moduleUrl('storage-health-service.mjs'))};
      pointSqliteTempDir(${JSON.stringify(dir)}, { logger: null });
      const raw = new Database(${JSON.stringify(path.join(dir, 'probe.db'))});
      raw.pragma('synchronous = OFF');
      applySchema(raw);
      const open = [];
      const prepare = raw.prepare;
      raw.prepare = function (sql) {
        const statement = prepare.apply(this, arguments);
        if (/app_settings/.test(sql)) {
          const run = statement.run;
          statement.run = function () {
            for (const fd of fs.readdirSync('/proc/self/fd')) { try { open.push(fs.readlinkSync('/proc/self/fd/' + fd)); } catch {} }
            return run.apply(this, arguments);
          };
        }
        return statement;
      };
      const db = guardedDb(raw);
      const service = createStorageHealthService({ dataDir: ${JSON.stringify(dir)}, getDb: () => db, fsImpl: {}, logger: null });
      const { ok } = service.probe();
      console.log(JSON.stringify({ ok, open }));
    `;
    const { ok, open } = runChild(source);
    assert.equal(ok, true);
    const tempDir = path.join(fs.realpathSync(dir), SQLITE_TEMP_DIR_NAME);
    const temps = open.filter((link) => link.includes('etilqs_'));
    assert.ok(temps.length > 0, `a temp file is open during the probe: ${open.join(', ')}`);
    assert.ok(temps.every((link) => link.startsWith(`${tempDir}${path.sep}`)), temps.join(', '));
  } finally {
    cleanup();
  }
});

test('pointSqliteTempDir is idempotent for the process: the first call\'s originals stay', () => {
  const { dir, cleanup } = scratchDataDir();
  try {
    const env = { SQLITE_TMPDIR: '/original' };
    const first = pointSqliteTempDir(dir, { env, platform: 'linux', logger: null });
    fs.writeFileSync(path.join(first, 'etilqs_live'), '');
    assert.equal(pointSqliteTempDir(dir, { env, platform: 'linux', logger: null }), first);
    assert.ok(fs.existsSync(path.join(first, 'etilqs_live')), 'a second call removes nothing');
    assert.equal(env.SQLITE_TMPDIR, first);
  } finally {
    cleanup();
  }
});
