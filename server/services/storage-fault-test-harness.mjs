// Storage faults for tests, without filling any disk: a scratch better-sqlite3
// database whose statements throw real-shaped SqliteErrors (SQLITE_FULL,
// SQLITE_CANTOPEN, SQLITE_IOERR_WRITE) where a rule says, a fake statfsSync
// that reports any free space, and a fake clock for the 30 s and 60 s timers.
// The faults sit under guardedDb, where the native calls would throw.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

export const { SqliteError } = Database;

export function sqliteError(code = 'SQLITE_FULL', message = defaultMessage(code)) {
  return new SqliteError(message, code);
}

function defaultMessage(code) {
  if (code === 'SQLITE_FULL') return 'database or disk is full';
  if (String(code).startsWith('SQLITE_CANTOPEN')) return 'unable to open database file';
  if (String(code).startsWith('SQLITE_IOERR')) return 'disk I/O error';
  return code;
}

/**
 * A scratch folder under the system temp root, removed by `cleanup()`.
 * `keep(db)` hands it a database opened there: cleanup() closes every kept
 * handle first, since Windows refuses to delete a file that is still open
 * (EPERM). The delete is tried again for a moment, for a handle the OS lets
 * go of late.
 */
export function scratchDataDir(prefix = 'oar-storage-fault-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const handles = [];
  const keep = (db) => {
    handles.push(db);
    return db;
  };
  const cleanup = () => {
    for (const db of handles.splice(0)) {
      try { if (db?.open !== false) db.close(); } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  return { dir, keep, cleanup };
}

const WRITE_SQL = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE|VACUUM|PRAGMA\s+\w+(?:\.\w+)?\s*=)/i;

function matches(rule, { sql, write, nth, inTransaction, now }) {
  if (rule.sql instanceof RegExp && !rule.sql.test(sql)) return false;
  if (typeof rule.sql === 'string' && !sql.includes(rule.sql)) return false;
  if (rule.table && !new RegExp(`\\b(?:INTO|UPDATE|FROM|TABLE)\\s+(?:\\w+\\.)?"?${rule.table}"?\\b`, 'i').test(sql)) return false;
  if ((rule.nth != null || rule.after != null || rule.writes) && !write) return false;
  if (rule.nth != null && nth !== rule.nth) return false;
  if (rule.after != null && now < rule.after) return false;
  if (rule.inTransaction && !inTransaction) return false;
  return true;
}

/**
 * Puts fault rules on `db` (before guardedDb goes on). A rule is
 * `{ code, sql (RegExp or text), table, nth (the Nth write), after (every
 * write once clock() >= after), writes (writes only), inTransaction, times }`;
 * the first rule that matches a call throws its code. Writes are run() and
 * exec() calls of writing SQL, counted from 1.
 */
export function withStorageFaults(db, plan = [], { clock = Date.now } = {}) {
  const rules = [];
  const state = { writes: 0, thrown: [] };
  const add = (rule) => { rules.push({ code: 'SQLITE_FULL', times: Infinity, ...rule }); };
  for (const rule of [].concat(plan)) add(rule);

  const check = (sql, write) => {
    const nth = write ? ++state.writes : null;
    const call = { sql: String(sql || ''), write, nth, inTransaction: db.inTransaction, now: clock() };
    const rule = rules.find((each) => each.times > 0 && matches(each, call));
    if (!rule) return;
    rule.times -= 1;
    state.thrown.push({ code: rule.code, sql: call.sql, nth });
    throw sqliteError(rule.code);
  };

  const prepare = db.prepare;
  db.prepare = function faultedPrepare(sql) {
    const statement = prepare.apply(this, arguments);
    const write = !statement.reader;
    for (const method of ['run', 'get', 'all', 'iterate']) {
      const original = statement[method];
      statement[method] = function faultedStatementMethod() {
        check(sql, method === 'run' ? write : false);
        return original.apply(this, arguments);
      };
    }
    return statement;
  };
  const exec = db.exec;
  db.exec = function faultedExec(sql) {
    check(sql, WRITE_SQL.test(String(sql)));
    return exec.apply(this, arguments);
  };
  // A rule with sql 'COMMIT' fails a db.transaction at its end: the body ran,
  // everything rolls back, as when COMMIT finds the disk full.
  const transaction = db.transaction;
  db.transaction = function faultedTransaction(fn) {
    return transaction.call(this, function faultedBody() {
      const result = fn.apply(this, arguments);
      check('COMMIT', true);
      return result;
    });
  };
  return {
    db,
    add,
    clear: () => { rules.length = 0; },
    get writes() { return state.writes; },
    thrown: state.thrown,
  };
}

/** An fs stand-in whose statfsSync reports `freeBytes` (settable). */
export function fakeStatfs(freeBytes = 100 * 1024 ** 3, { bsize = 1 } = {}) {
  const calls = [];
  let free = freeBytes;
  return {
    calls,
    set(bytes) { free = bytes; },
    statfsSync(dir) {
      calls.push(dir);
      if (free instanceof Error) throw free;
      const blocks = Math.floor(Math.max(free, 0) / bsize);
      return { type: 0, bsize, blocks: blocks * 2, bfree: blocks, bavail: blocks, files: 0, ffree: 0 };
    },
  };
}

/** A clock and interval timers that move only on `advance(ms)`. */
export function fakeClock(start = Date.parse('2026-12-17T21:04:00Z')) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  const clock = {
    now: () => now,
    timers: {
      setInterval(fn, ms) {
        const id = nextId++;
        const handle = { id, unrefed: false, unref() { this.unrefed = true; return this; } };
        timers.set(id, { fn, ms, due: now + ms, handle });
        return handle;
      },
      clearInterval(handle) { if (handle) timers.delete(handle.id); },
    },
    get active() { return [...timers.values()].map((timer) => ({ ms: timer.ms, unrefed: timer.handle.unrefed })); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
        if (!due) break;
        const [id, timer] = due;
        now = timer.due;
        timer.due += timer.ms;
        if (timers.has(id)) timer.fn();
      }
      now = end;
    },
  };
  return clock;
}
