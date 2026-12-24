/**
 * Storage health: whether the relay's disk takes writes, and the hold the
 * relay enters when it does not.
 *
 * isStorageError(error) tells an error of the disk (full, a temp file it
 * cannot open, an I/O error) from any other. guardedDb(db) puts a guard
 * around a better-sqlite3 handle: every statement, exec and transaction
 * that throws a storage error has it noted and rethrown unchanged, so call
 * sites see the throw as before and no write path needs a change to be
 * detected. createStorageHealthService keeps the hold, in memory only (the
 * database may not take a write): entered on the first storage error, on
 * low free space or by a failed preflight, left after good probe writes.
 */
import fs from 'node:fs';
import path from 'node:path';

// Card ask_8e4aa41674f1 (Simon): hold below 512 MiB free, resume at 1 GiB or more.
export const HOLD_BELOW_BYTES = 512 * 1024 * 1024;
export const RESUME_AT_BYTES = 1024 * 1024 * 1024;
export const SPACE_CHECK_MS = 60_000;
export const PROBE_MS = 30_000;
export const SUMMARY_MS = 60_000;
export const GOOD_PROBES_TO_RESUME = 2;
export const PROBE_SETTING_KEY = 'storage.probe.at';
const PROBE_BLOB_BYTES = 64 * 1024;

const STORAGE_SQLITE_CODE = /^SQLITE_(?:FULL|CANTOPEN|IOERR)(?:_|$)/;
const STORAGE_NODE_CODES = new Set(['ENOSPC', 'EDQUOT']);

export function isStorageError(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  return STORAGE_SQLITE_CODE.test(code) || STORAGE_NODE_CODES.has(code);
}

export function storageCause(error) {
  const code = String(error?.code || '');
  if (code === 'SQLITE_FULL') return 'sqlite-full';
  if (code.startsWith('SQLITE_CANTOPEN')) return 'sqlite-cantopen';
  if (code.startsWith('SQLITE_IOERR')) return 'sqlite-ioerr';
  // ENOSPC / EDQUOT from a file write: the volume has no room.
  return 'low-space';
}

// ─── guardedDb ───────────────────────────────────────────────────────────────

const GUARD = Symbol('oar.storageGuard');
const STATEMENT_METHODS = ['run', 'get', 'all'];
const TRANSACTION_VARIANTS = ['deferred', 'immediate', 'exclusive'];
// An error passes through nested guards (a statement inside a transaction):
// noted once.
const noted = new WeakSet();

/**
 * Puts the guard on `db` itself (the same object comes back, so
 * `instanceof Database`, `pragma`, `close` and everything else stay as
 * they are) and on every statement it prepares. A second call changes
 * nothing. `onStorageError(error, where)` may also be set later
 * (setStorageErrorHandler); until then storage errors are rethrown unnoted.
 */
export function guardedDb(db, { onStorageError = null } = {}) {
  if (!db || db[GUARD]) {
    if (db?.[GUARD] && onStorageError) db[GUARD].onStorageError = onStorageError;
    return db;
  }
  const guard = { onStorageError, statements: 0 };
  const note = (error, method, sql) => {
    if (!isStorageError(error) || noted.has(error)) return;
    noted.add(error);
    const handler = guard.onStorageError;
    if (typeof handler !== 'function') return;
    try { handler(error, sql ? `${method} ${oneLineSql(sql)}` : method); } catch {}
  };
  Object.defineProperty(db, GUARD, { value: guard });

  const prepare = db.prepare;
  if (typeof prepare === 'function') {
    db.prepare = function guardedPrepare(sql) {
      let statement;
      try {
        statement = prepare.apply(this, arguments);
      } catch (error) {
        note(error, 'prepare', sql);
        throw error;
      }
      guardStatement(statement, note, guard);
      return statement;
    };
  }
  for (const method of ['exec', 'pragma']) {
    const original = db[method];
    if (typeof original !== 'function') continue;
    db[method] = function guardedDbMethod(source) {
      try {
        return original.apply(this, arguments);
      } catch (error) {
        note(error, method, source);
        throw error;
      }
    };
  }
  const transaction = db.transaction;
  if (typeof transaction === 'function') {
    db.transaction = function guardedTransaction() {
      return guardTransaction(transaction.apply(this, arguments), note);
    };
  }
  return db;
}

export function setStorageErrorHandler(db, onStorageError) {
  if (!db?.[GUARD]) throw new Error('setStorageErrorHandler: the handle has no storage guard (guardedDb)');
  db[GUARD].onStorageError = onStorageError;
}

export function isGuardedDb(db) {
  return Boolean(db?.[GUARD]);
}

export function isGuardedStatement(statement) {
  return Boolean(statement?.[GUARD]);
}

function guardStatement(statement, note, guard) {
  if (!statement || typeof statement !== 'object' || statement[GUARD]) return;
  const sql = statement.source;
  for (const method of STATEMENT_METHODS) {
    const original = statement[method];
    if (typeof original !== 'function') continue;
    // The hot path: a try/catch around the native call, nothing allocated.
    statement[method] = function guardedStatementMethod() {
      try {
        return original.apply(this, arguments);
      } catch (error) {
        note(error, method, sql);
        throw error;
      }
    };
  }
  const iterate = statement.iterate;
  if (typeof iterate === 'function') {
    statement.iterate = function guardedIterate() {
      let iterator;
      try {
        iterator = iterate.apply(this, arguments);
      } catch (error) {
        note(error, 'iterate', sql);
        throw error;
      }
      return guardIterator(iterator, note, sql);
    };
  }
  Object.defineProperty(statement, GUARD, { value: true });
  guard.statements += 1;
}

// Rows come one by one, so a storage error can come at any step. A plain
// object, not a generator: return() before the first next() must reach the
// native iterator, or the connection stays busy.
function guardIterator(iterator, note, sql) {
  return {
    next() {
      try {
        return iterator.next();
      } catch (error) {
        note(error, 'iterate', sql);
        throw error;
      }
    },
    return(value) {
      return typeof iterator.return === 'function' ? iterator.return(value) : { done: true, value };
    },
    throw(error) {
      if (typeof iterator.throw === 'function') return iterator.throw(error);
      throw error;
    },
    [Symbol.iterator]() { return this; },
  };
}

// better-sqlite3 gives the transaction function its variants (each also
// carrying all of them) and `database`; the guarded one does the same.
// COMMIT and ROLLBACK are prepared inside better-sqlite3, past db.prepare:
// a full disk at COMMIT is only seen here.
function guardTransaction(transaction, note) {
  if (typeof transaction !== 'function') return transaction;
  const wrap = (fn) => function guardedTransactionCall() {
    try {
      return fn.apply(this, arguments);
    } catch (error) {
      note(error, 'transaction');
      throw error;
    }
  };
  const guarded = wrap(transaction);
  const properties = { default: { value: guarded } };
  for (const variant of TRANSACTION_VARIANTS) {
    if (typeof transaction[variant] === 'function') properties[variant] = { value: wrap(transaction[variant]) };
  }
  if ('database' in transaction) properties.database = { value: transaction.database, enumerable: true };
  for (const { value } of Object.values(properties)) {
    if (typeof value === 'function') Object.defineProperties(value, properties);
  }
  return guarded;
}

function oneLineSql(sql) {
  return String(sql || '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

// ─── The service ─────────────────────────────────────────────────────────────

export function freeBytesOf(dir, fsImpl = fs) {
  try {
    if (typeof fsImpl?.statfsSync !== 'function') return null;
    const stats = fsImpl.statfsSync(dir);
    const bytes = Number(stats.bavail) * Number(stats.bsize);
    return Number.isFinite(bytes) ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * The free space the hold watches: the lower of the data folder's and that
 * of the folder its tmp/ (SQLite's temp files) really is, as a junction or
 * link there may lead to another volume. tmp/ unreadable or not there: the
 * data folder's alone. `{ freeBytes, dir }`: `dir` the folder of the lower
 * one, the data folder on a tie or when neither is known.
 */
export function watchedSpace(dataDir, fsImpl = fs) {
  const dirs = [dataDir];
  try { dirs.push(fsImpl.realpathSync(path.join(String(dataDir || ''), 'tmp'))); } catch {}
  let low = { freeBytes: null, dir: dataDir };
  for (const dir of new Set(dirs)) {
    const freeBytes = freeBytesOf(dir, fsImpl);
    if (freeBytes != null && (low.freeBytes == null || freeBytes < low.freeBytes)) low = { freeBytes, dir };
  }
  return low;
}

/** watchedSpace's free bytes alone. */
export function watchedFreeBytes(dataDir, fsImpl = fs) {
  return watchedSpace(dataDir, fsImpl).freeBytes;
}

function formatBytes(bytes) {
  if (bytes == null) return 'unknown';
  return `${Math.floor(bytes / (1024 * 1024))} MB`;
}

const realTimers = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle),
};

/**
 * @param {object} options
 * @param {string} options.dataDir the folder of the database (and of its tmp/)
 * @param {() => object} [options.getDb] the guarded handle the probe writes through
 * @param {object} [options.fsImpl] statfsSync comes from here
 * @param {() => number} [options.clock]
 * @param {{ setInterval: Function, clearInterval: Function }} [options.timers]
 * @param {(state: object) => void} [options.onEnter] called once on entering the hold
 * @param {(info: object) => void} [options.onResume] called once on leaving it
 */
export function createStorageHealthService({
  dataDir,
  getDb = () => null,
  fsImpl = fs,
  clock = Date.now,
  timers = realTimers,
  logger = console,
  holdBelowBytes = HOLD_BELOW_BYTES,
  resumeAtBytes = RESUME_AT_BYTES,
  spaceCheckMs = SPACE_CHECK_MS,
  probeMs = PROBE_MS,
  summaryMs = SUMMARY_MS,
  goodProbesToResume = GOOD_PROBES_TO_RESUME,
  onEnter = null,
  onResume = null,
} = {}) {
  let hold = null;
  let errorsWhileHeld = 0;
  let errorsSinceSummary = 0;
  let goodProbes = 0;
  let probing = false;
  let spaceTimer = null;
  let probeTimer = null;
  let summaryTimer = null;

  const iso = (ms) => new Date(ms).toISOString();
  const startTimer = (fn, ms) => {
    const handle = timers.setInterval(fn, ms);
    handle?.unref?.();
    return handle;
  };
  const stopTimer = (handle) => { if (handle) timers.clearInterval(handle); };

  // The volume the hold names, whatever its cause: the one with the least room (watchedSpace, tmp/'s
  // when that is lower) while it is below the resume threshold, as that keeps the hold; otherwise the
  // data folder's, where the database is.
  function heldSpace(low = watchedSpace(dataDir, fsImpl)) {
    if ((low.freeBytes != null && low.freeBytes < resumeAtBytes) || low.dir === dataDir) return low;
    return { freeBytes: freeBytesOf(dataDir, fsImpl), dir: dataDir };
  }
  function enter(cause, where, space = heldSpace()) {
    if (hold) return false;
    const { freeBytes, dir: volume } = space;
    hold = { held: true, since: iso(clock()), cause, where: where || null, freeBytes, volume };
    errorsWhileHeld = 0;
    errorsSinceSummary = 0;
    goodProbes = 0;
    logger?.warn?.(`[storage-hold] entered: ${cause}${where ? ` at ${where}` : ''}; ${formatBytes(freeBytes)} free on the volume of ${volume}. Nothing new is accepted until a probe write passes.`);
    probeTimer = startTimer(() => { probe(); }, probeMs);
    summaryTimer = startTimer(summarize, summaryMs);
    try { onEnter?.(state()); } catch (error) { logger?.warn?.(`[storage-hold] onEnter failed: ${error?.message || error}`); }
    return true;
  }

  function resume(how) {
    if (!hold) return false;
    const since = Date.parse(hold.since);
    const info = { since: hold.since, cause: hold.cause, heldMs: clock() - since, errors: errorsWhileHeld, how };
    stopTimer(probeTimer);
    stopTimer(summaryTimer);
    probeTimer = null;
    summaryTimer = null;
    hold = null;
    goodProbes = 0;
    logger?.log?.(`[storage-hold] resumed (${how}) after ${Math.round(info.heldMs / 1000)} s on hold (${info.cause}, ${info.errors} storage error(s) while held).`);
    try { onResume?.(info); } catch (error) { logger?.warn?.(`[storage-hold] onResume failed: ${error?.message || error}`); }
    return true;
  }

  function summarize() {
    if (!hold || errorsSinceSummary === 0) return;
    logger?.warn?.(`[storage-hold] still on hold (${hold.cause} since ${hold.since}): ${errorsSinceSummary} more storage error(s) in the last minute.`);
    errorsSinceSummary = 0;
  }

  /** A storage error from anywhere: enters the hold, or counts while held. */
  function noteError(error, where) {
    if (!isStorageError(error) || probing) return false;
    if (hold) {
      errorsWhileHeld += 1;
      errorsSinceSummary += 1;
      return false;
    }
    return enter(storageCause(error), where || null);
  }

  // While held, free bytes and volume change together (heldSpace): tmp/ freed past the resume
  // threshold gives the data folder back.
  function updateHeldSpace(space) {
    if (!hold) return;
    const { freeBytes, dir: volume } = heldSpace(space);
    Object.assign(hold, { freeBytes, volume });
  }

  /** The free-space check the timer runs; enters the hold below the threshold. */
  function checkFreeSpace() {
    const space = watchedSpace(dataDir, fsImpl);
    const { freeBytes } = space;
    if (!hold && freeBytes != null && freeBytes < holdBelowBytes) enter('low-space', null, heldSpace(space));
    else updateHeldSpace(space);
    return freeBytes;
  }

  /**
   * One probe: free space at the resume threshold or more, then a write
   * that needs a temp file. The temp cache is set small for the probe so
   * the 64 KiB blob spills into a real temp file, as the 17.12 writes did.
   */
  function probeWrite(minFreeBytes = resumeAtBytes) {
    const space = watchedSpace(dataDir, fsImpl);
    const { freeBytes } = space;
    updateHeldSpace(space);
    if (freeBytes != null && freeBytes < minFreeBytes) return { ok: false, reason: 'low-space', freeBytes };
    const db = getDb();
    if (!db) return { ok: false, reason: 'no-database', freeBytes };
    probing = true;
    let tempCache = null;
    let began = false;
    try {
      tempCache = db.pragma('temp.cache_size', { simple: true });
      db.pragma('temp.cache_size = 2');
      db.exec('BEGIN IMMEDIATE');
      began = true;
      db.exec('CREATE TEMP TABLE IF NOT EXISTS _storage_probe(x)');
      db.prepare('INSERT INTO temp._storage_probe(x) VALUES (zeroblob(?))').run(PROBE_BLOB_BYTES);
      const at = iso(clock());
      db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)').run(PROBE_SETTING_KEY, at, at);
      db.exec('COMMIT');
      began = false;
      db.exec('DROP TABLE temp._storage_probe');
      return { ok: true, freeBytes };
    } catch (error) {
      if (began) { try { db.exec('ROLLBACK'); } catch {} }
      try { db.exec('DROP TABLE IF EXISTS temp._storage_probe'); } catch {}
      return { ok: false, reason: isStorageError(error) ? storageCause(error) : 'error', code: error?.code || null, message: error?.message || String(error), freeBytes };
    } finally {
      if (tempCache != null) { try { db.pragma(`temp.cache_size = ${Number(tempCache)}`); } catch {} }
      probing = false;
    }
  }

  /** The automatic probe: resumes after `goodProbesToResume` good ones in a row. */
  function probe() {
    const result = probeWrite();
    goodProbes = result.ok ? goodProbes + 1 : 0;
    const resumed = Boolean(hold) && goodProbes >= goodProbesToResume && resume('probe');
    return { ...result, goodProbes: resumed ? goodProbesToResume : goodProbes, resumed, held: Boolean(hold) };
  }

  /** "Check now and resume": one probe, resumes when it passes. */
  function checkNow() {
    const result = probeWrite();
    goodProbes = result.ok ? goodProbes + 1 : 0;
    const resumed = result.ok && resume('check');
    return { ...result, resumed, held: Boolean(hold) };
  }

  /** Before the queue starts: a failed probe starts the relay in the hold. */
  function preflight() {
    const space = watchedSpace(dataDir, fsImpl);
    const { freeBytes } = space;
    if (freeBytes != null && freeBytes < holdBelowBytes) {
      enter('low-space', 'preflight', heldSpace(space));
      return { ok: false, reason: 'low-space', freeBytes, held: true };
    }
    // The start needs the hold threshold only, not the resume one.
    const result = probeWrite(0);
    if (!result.ok) enter('preflight', result.code || result.reason);
    return { ...result, held: Boolean(hold) };
  }

  function state() {
    return hold ? { ...hold } : null;
  }

  function start() {
    if (!spaceTimer) spaceTimer = startTimer(checkFreeSpace, spaceCheckMs);
    // A stop() while held took the probe and summary timers too.
    if (hold && !probeTimer) probeTimer = startTimer(() => { probe(); }, probeMs);
    if (hold && !summaryTimer) summaryTimer = startTimer(summarize, summaryMs);
  }

  function stop() {
    stopTimer(spaceTimer);
    stopTimer(probeTimer);
    stopTimer(summaryTimer);
    spaceTimer = probeTimer = summaryTimer = null;
  }

  return {
    get held() { return Boolean(hold); },
    state,
    noteError,
    checkFreeSpace,
    probe,
    checkNow,
    preflight,
    start,
    stop,
  };
}
