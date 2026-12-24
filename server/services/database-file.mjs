/**
 * The relay database's file name, the one place that spells it. New
 * databases are `oar.db`; installs from before 0.9.20 run on `copilot.db`
 * until their owner renames it by hand. The relay never renames a database
 * it runs on: it only sets aside a `copilot.db` that is not newer than an
 * `oar.db` beside it (settleDatabaseFile), never deleting anything.
 *
 * Also here, shared with earlier-database-service: reading a database for
 * its latest changes (readDatabase, newerOf) and the rename that waits out
 * Windows' brief file locks (renameWithRetry), and the boot's open of the
 * database, which waits out a relay just ended (openRelayDatabase).
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { guardedDb, PROBE_SETTING_KEY } from './storage-health-service.mjs';

export const DB_FILE_NAME = 'oar.db';
export const LEGACY_DB_FILE_NAME = 'copilot.db';
// In the order the resolver prefers them.
export const DB_FILE_NAMES = [DB_FILE_NAME, LEGACY_DB_FILE_NAME];
// Where settleDatabaseFile reads both databases through copies; never the
// earlier-database service's `.earlier-database-` (a leftover candidate there).
const CHECK_DIR_PREFIX = '.database-file-check-';

// "Downgrade and rollback": an earlier version started on a folder
// whose database is oar.db creates an empty copilot.db and runs on it; with
// nothing done there, the next start sets it aside. "Nothing done" is no
// one's work, not no rows: every start writes these settings (seen on a
// real start of 0.9.19 on an empty folder). A later boot-time key goes here
// deliberately; any other key makes the start refuse.
// Since 0.9.24 a start also writes each provider's model map as it finds
// it (provider-model-state.mjs) and the last model refresh. A version that
// runs on copilot.db writes none of them; a start of this one, which the
// browser test uses as its stand-in, writes several. Since agent auth a
// start also keeps a copy of the owner token's hash (owner-secret-store.mjs
// OWNER_HASH_SETTING_KEY), to notice a token changed outside OAR: no one's
// work either. And the owner token's use record (owner-token-use.mjs
// OWNER_TOKEN_LAST_USE_SETTING_KEY), which every start begins when it
// finds none, and which counts a script's use of the token, not a chat.
// And the Copilot switch (copilot-settings-service.mjs), which the first
// read on a new database writes from the CLI detection.
export const STARTUP_SETTING_KEYS = Object.freeze([
  'auth_owner_token_hash',
  'auth_owner_token_last_use',
  'push_vapid_public_key',
  'push_vapid_private_key',
  'relay_last_exit',
  'copilot_model_state',
  'openai_model_state',
  'claude_model_state',
  'cursor_model_state',
  'grok_model_state',
  'deepseek_model_state',
  'claude_api_model_state',
  'model_refresh_last',
  'copilot_enabled',
  // The storage preflight's probe write, at every start (storage-health-service.mjs).
  PROBE_SETTING_KEY,
]);
// And the tables such a start fills that hold no one's work: the model
// catalog and its refresh state, the one row an earlier version's restart
// orchestrator wrote (nothing reads or writes it now), the
// media index's extractor version (migration 0039; its items and queue
// follow messages and stay empty without them). (The shadow tables of the
// message search are left out too: they follow messages.) Any other table
// with a row makes the start refuse.
export const STARTUP_TABLES = Object.freeze(['model_variants', 'model_selector_state', 'relay_restart_orchestrator', 'media_index_meta']);

/**
 * The file SQLite opens for a database path: the one a link points to, so
 * its -wal and -shm sit beside that file on every platform (Unix SQLite
 * follows the link itself, Windows SQLite does not). The relay's open and the
 * read-only checks of the database go through here, so they read the same
 * files. The path itself when it does not resolve.
 */
export function sqliteFilePath(dbPath, { fsImpl = fs } = {}) {
  try { return fsImpl.realpathSync(dbPath); } catch { return dbPath; }
}

/**
 * The files of the database at `dbPath` that hold its rows, once each: the
 * path and its -wal, -shm and -journal, beside it and beside the file SQLite
 * opens (sqliteFilePath). The relay's protected and never-read file lists.
 */
export function databaseFiles(dbPath, { fsImpl = fs } = {}) {
  const real = sqliteFilePath(dbPath, { fsImpl });
  return [...new Set([dbPath, real].flatMap((file) => [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]))];
}

/**
 * A linked database with a non-empty -wal beside the link but none beside the
 * file it points to: changes an earlier relay (on Windows, where SQLite keeps
 * the -wal beside the path it opened) did not write into the database, and
 * that sqliteFilePath's open would not read. What to do (a sentence that
 * names both files), or null. A zero-byte -wal holds nothing, nor does a -shm;
 * an empty -wal beside the target (a read-only open leaves one) hides nothing.
 * settleDatabaseFile and checkDatabaseFile refuse the start with it, the `oar`
 * gate (start, restart, update) too, before anything opens the database.
 */
export function linkWalRefusal(dbPath, { fsImpl = fs } = {}) {
  const real = sqliteFilePath(dbPath, { fsImpl });
  const size = (file) => { try { return fsImpl.statSync(file).size; } catch { return 0; } };
  if (real === dbPath || size(`${real}-wal`) || !size(`${dbPath}-wal`)) return null;
  return `${dbPath}-wal lies beside the link ${dbPath} and holds changes not yet written into ${real}, the file it points to, which has no -wal with changes. `
    + `Start the previous version once so it writes them in, or move ${dbPath}-wal (and ${dbPath}-shm) beside ${real}, then start again.`;
}

/** A database's files: the main file, its -wal and its -shm. */
export function sideFiles(name) {
  return [name, `${name}-wal`, `${name}-shm`];
}

// The latest change a database records, per table: what tells which of two
// databases was used last.
const STAMPS = [
  ['conversations', 'updated_at'],
  ['messages', 'timestamp'],
  ['app_settings', 'updated_at'],
];
// Defender or the indexer may hold a file for a moment at boot.
const RENAME_RETRY_MS = [50, 100, 200, 400, 800];
// What Windows answers for a file another program holds for a moment.
export const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function renameWithRetry(fsImpl, from, to, sleep = sleepSync) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fsImpl.renameSync(from, to);
      return;
    } catch (error) {
      if (!RETRY_CODES.has(error?.code) || attempt >= RENAME_RETRY_MS.length) throw error;
      sleep(RENAME_RETRY_MS[attempt]);
    }
  }
}

// What SQLite answers while another process still holds the files.
const HELD_DATABASE_CODE = /^SQLITE_(?:IOERR|BUSY|LOCKED|CANTOPEN)/;
// better-sqlite3's default wait on a held database, which the open relay keeps.
const BUSY_TIMEOUT_MS = 5000;

// SQLite's temp files (sorts, statement journals, temp tables) go to the
// data folder's tmp/, on the database's own volume: a RAM disk, a full TEMP
// or a TEMP switched off no longer breaks the database (card
// ask_339dbc901357). Windows reads TMP/TEMP through GetTempPathW at each
// temp file; POSIX reads SQLITE_TMPDIR once, when SQLite starts in the
// process, so there it must be set before the process's first open.
export const SQLITE_TEMP_DIR_NAME = 'tmp';
const pointedTempEnvs = new WeakMap();
// Every pointing of this process, newest last: a copy of a pointed env is known by its values.
const tempPointings = [];

export function sqliteTempEnvKeys(platform = process.platform) {
  return platform === 'win32' ? ['TMP', 'TEMP'] : ['SQLITE_TMPDIR'];
}

// SQLite names its temp files etilqs_<random> on every platform.
const SQLITE_TEMP_FILE = /^etilqs_/;

/**
 * Removes the temp files a dead SQLite left in `dir`: regular files named
 * etilqs_* only, not recursively, and nothing when `dir` is a symlink or not
 * a directory (the data folder may be `/` or a home folder).
 */
function removeStaleSqliteTempFiles(dir, fsImpl) {
  let removed = 0;
  try {
    if (!fsImpl.lstatSync(dir).isDirectory()) return 0;
    for (const entry of fsImpl.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !SQLITE_TEMP_FILE.test(entry.name)) continue;
      // A file another live process holds open stays (Windows refuses).
      try { fsImpl.unlinkSync(path.join(dir, entry.name)); removed += 1; } catch {}
    }
  } catch {}
  return removed;
}

/**
 * Creates `<dataDir>/tmp`, removes the SQLite temp files a dead process
 * left in it, and points SQLite's temp folder there for this process
 * (`env`). The first call keeps the values it replaced
 * (restoreSqliteTempEnv gives them back to children); a later call for the
 * same folder changes nothing.
 */
export function pointSqliteTempDir(dataDir, {
  platform = process.platform,
  env = process.env,
  fsImpl = fs,
  logger = console,
} = {}) {
  const dir = path.join(String(dataDir || ''), SQLITE_TEMP_DIR_NAME);
  const pointed = pointedTempEnvs.get(env);
  if (pointed?.dir === dir) return dir;
  fsImpl.mkdirSync(dir, { recursive: true });
  const stale = removeStaleSqliteTempFiles(dir, fsImpl);
  if (stale) logger?.log?.(`[data] removed ${stale} stale temp file(s) from ${dir}.`);
  const keys = sqliteTempEnvKeys(platform);
  if (pointed) {
    pointed.dir = dir;
    pointed.dirs.push(dir);
  } else {
    const pointing = { dir, dirs: [dir], platform, originals: Object.fromEntries(keys.map((key) => [key, env[key]])) };
    pointedTempEnvs.set(env, pointing);
    tempPointings.push(pointing);
  }
  for (const key of keys) env[key] = dir;
  return dir;
}

// The names of `env` that are `key`, and whether `value` is a folder the pointing set: on Windows without regard to case.
const tempNamesOf = (env, key, pointing) => Object.keys(env).filter((name) => (pointing.platform === 'win32' ? name.toUpperCase() === key : name === key));
const pointedValue = (value, pointing) => pointing.dirs.some((dir) => (pointing.platform === 'win32' ? String(value).toLowerCase() === dir.toLowerCase() : String(value) === dir));

// The pointing `env` is a copy of: one of its temp names holds the folder that pointing set.
function pointingOfCopy(env) {
  if (!env || typeof env !== 'object') return null;
  return tempPointings.findLast((pointing) => Object.keys(pointing.originals)
    .some((key) => tempNamesOf(env, key, pointing).some((name) => pointedValue(env[name], pointing)))) || null;
}

/**
 * The values pointSqliteTempDir replaced, put back into a child's
 * `childEnv`. `env` is the pointed environment or a copy of it (spawn
 * options, npm's env), known by the folder it holds. A temp name the caller
 * set to another folder on purpose stays.
 */
export function restoreSqliteTempEnv(childEnv, { env = process.env } = {}) {
  const pointing = pointedTempEnvs.get(env) || pointingOfCopy(env) || pointingOfCopy(childEnv);
  if (!pointing) return childEnv;
  for (const [key, value] of Object.entries(pointing.originals)) {
    // A copied Windows environment can spell a name in any case.
    const names = tempNamesOf(childEnv, key, pointing);
    if (names.some((name) => !pointedValue(childEnv[name], pointing))) continue;
    for (const name of names) delete childEnv[name];
    if (value !== undefined) childEnv[key] = value;
  }
  return childEnv;
}

/**
 * The relay's database at boot: opened, in WAL mode, read once, with the
 * storage guard on (guardedDb) and SQLite's temp folder in the data folder
 * (pointSqliteTempDir; `pointTempDir: false` for a test's fake). On Windows
 * a relay just ended can hold its files (the -shm mapped) for a moment: an
 * open they refuse is tried again every 100 ms for `waitMs`, then thrown.
 * `check(db)`, before the WAL switch writes anything, may answer a
 * `refusal` (db-schema.mjs checkSchemaVersion): the database is closed and
 * `refuse(line)` stops the start; it is thrown if `refuse` returns.
 */
export function openRelayDatabase(Database, dbPath, {
  platform = process.platform,
  waitMs = platform === 'win32' ? 5000 : 0,
  clock = Date.now,
  sleep = sleepSync,
  logger = console,
  pointTempDir = true,
  env = process.env,
  onStorageError = null,
  check = null,
  refuse = null,
} = {}) {
  if (pointTempDir) pointSqliteTempDir(path.dirname(dbPath), { platform, env, logger });
  const started = clock();
  for (let tries = 1; ; tries += 1) {
    let db;
    try {
      // SQLite's own wait on a held database (better-sqlite3's timeout) ends with a given waitMs too; without one it stays 5 s.
      const timeout = waitMs > 0 ? Math.max(0, Math.min(BUSY_TIMEOUT_MS, waitMs - (clock() - started))) : BUSY_TIMEOUT_MS;
      db = new Database(sqliteFilePath(dbPath), { timeout });
      const refusal = check?.(db)?.refusal;
      if (refusal) {
        db.close();
        refuse?.(refusal);
        throw Object.assign(new Error(refusal), { code: 'START_REFUSED' });
      }
      db.pragma('journal_mode = WAL');
      db.prepare('SELECT COUNT(*) FROM sqlite_master').get();
      db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
      if (tries > 1) logger?.warn?.(`[data] ${dbPath} opened after ${clock() - started} ms (${tries} tries): another process held it.`);
      return guardedDb(db, { onStorageError });
    } catch (error) {
      try { db?.close(); } catch {}
      if (!HELD_DATABASE_CODE.test(String(error?.code || '')) || clock() - started >= waitMs) throw error;
      sleep(100);
    }
  }
}

// A quick_check report is many lines: the start and nothing more.
export function oneLine(text) {
  return String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 2).join(' ').slice(0, 200);
}

/**
 * Whether a database holds only what a start writes (STARTUP_SETTING_KEYS,
 * STARTUP_TABLES): no conversation, message or other row of anyone's work.
 * Anything it cannot read says no.
 */
export function holdsStartupOnly(Database, dbPath) {
  let db;
  try {
    db = new Database(sqliteFilePath(dbPath), { readonly: true, fileMustExist: true });
    const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all();
    const virtual = tables.filter((table) => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(table.sql || '')).map((table) => table.name);
    for (const { name } of tables) {
      if (name.startsWith('sqlite_') || STARTUP_TABLES.includes(name)) continue;
      if (virtual.some((table) => name === table || name.startsWith(`${table}_`))) continue;
      if (name === 'app_settings') {
        if (db.prepare('SELECT key FROM app_settings').all().some((row) => !STARTUP_SETTING_KEYS.includes(row.key))) return false;
        continue;
      }
      if (db.prepare(`SELECT 1 FROM "${name.replace(/"/g, '""')}" LIMIT 1`).get()) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch {}
  }
}

function parseStamp(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

export function readDatabase(Database, dbPath, { readonly = false, singleFile = false, tick = () => {} } = {}) {
  const db = new Database(sqliteFilePath(dbPath), readonly ? { readonly: true, fileMustExist: true } : { fileMustExist: true });
  try {
    const integrity = String(db.pragma('quick_check', { simple: true }) || '');
    const has = (table) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    const stamps = {};
    const latest = {};
    for (const [table, column] of STAMPS) {
      // Parsed per row, not compared as text: a value that is no time tells nothing.
      let newest = null;
      let newestText = null;
      if (has(table)) {
        let rows = 0;
        for (const row of db.prepare(`SELECT ${column} AS value FROM ${table}`).iterate()) {
          if (++rows % 10000 === 0) tick();
          const ms = parseStamp(row.value);
          if (ms !== null && (newest === null || ms > newest)) { newest = ms; newestText = String(row.value); }
        }
      }
      stamps[table] = newest;
      latest[table] = newestText;
    }
    const count = (table) => (has(table) ? Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n || 0) : 0);
    // The copy goes into place as one file: no -wal or -shm to move with it.
    if (singleFile && integrity === 'ok') db.pragma('journal_mode = DELETE');
    return { integrity, stamps, latest, conversations: count('conversations'), messages: count('messages') };
  } finally {
    db.close();
  }
}

// Which database has the later changes: 'earlier', 'pinned', 'same', or
// 'both' when each has a table the other changed less recently.
export function newerOf(earlier, pinned) {
  let earlierNewer = 0;
  let pinnedNewer = 0;
  for (const [table] of STAMPS) {
    const a = earlier[table];
    const b = pinned ? pinned[table] : null;
    if (a !== null && (b === null || a > b)) earlierNewer += 1;
    if (b !== null && (a === null || b > a)) pinnedNewer += 1;
  }
  if (earlierNewer && pinnedNewer) return 'both';
  if (earlierNewer) return 'earlier';
  return pinnedNewer ? 'pinned' : 'same';
}

// 'absent', 'present', or 'dangling' (a symlink to nothing: opening it
// would create a database where it points).
function fileState(fsImpl, file) {
  let link;
  try { link = fsImpl.lstatSync(file); } catch { return 'absent'; }
  if (!link.isSymbolicLink()) return 'present';
  try { fsImpl.statSync(file); return 'present'; } catch { return 'dangling'; }
}

/**
 * The database file of a data folder: `oar.db` if it is there, else
 * `copilot.db` if it is, else a new `oar.db` (`created`). `both` when the
 * two are there (settleDatabaseFile decides at start). Also what is odd:
 * `dangling` symlinks named like a database, and `orphans`, a -wal or -shm
 * whose database is not there (a rename by hand that missed it). Read
 * only: never creates or opens anything.
 */
export function resolveDatabaseFile(dataDir, { fsImpl = fs } = {}) {
  const dir = String(dataDir || '');
  const states = Object.fromEntries(DB_FILE_NAMES.map((name) => [name, fileState(fsImpl, path.join(dir, name))]));
  const found = DB_FILE_NAMES.filter((name) => states[name] !== 'absent');
  const name = found[0] || DB_FILE_NAME;
  const orphans = [];
  for (const each of DB_FILE_NAMES) {
    if (states[each] !== 'absent') continue;
    for (const side of sideFiles(each).slice(1)) {
      if (fileState(fsImpl, path.join(dir, side)) !== 'absent') orphans.push(path.join(dir, side));
    }
  }
  return {
    path: path.join(dir, name),
    name,
    legacy: name === LEGACY_DB_FILE_NAME,
    both: found.length === DB_FILE_NAMES.length,
    created: !found.length,
    dangling: DB_FILE_NAMES.filter((each) => states[each] === 'dangling').map((each) => path.join(dir, each)),
    orphans,
  };
}

/**
 * What a start must not go on with, from resolveDatabaseFile's answer:
 * `refusal` (a line, exit 78) for a database name that is a link to
 * nothing, or an `oar.db-wal`/`-shm` without `oar.db` (whatever name the
 * relay runs on): a database renamed to `oar.db` later, or a new one, would
 * take that -wal's pages in, and rows written since would be lost without a
 * trace, or a -wal left beside a linked database (linkWalRefusal).
 * `warnings` for the other strays (a `copilot.db-wal` without its
 * database), which nothing deletes. `schemaRefusal(path)`, for a database
 * that is there, answers a refusal of its own (db-schema.mjs
 * newerSchemaRefusal: one a newer OAR stamped) or null.
 */
export function checkDatabaseFile(file, { schemaRefusal = null } = {}) {
  const dir = path.dirname(file.path);
  if (file.dangling.length) {
    return {
      refusal: `[data] Not starting: ${file.dangling.join(', ')} is a link to a file that is not there; a new database would be created where it points. Fix or remove the link, then start again.`,
      warnings: [],
    };
  }
  const current = path.join(dir, DB_FILE_NAME);
  const strayCurrent = file.orphans.filter((orphan) => path.basename(orphan).startsWith(`${DB_FILE_NAME}-`));
  if (strayCurrent.length) {
    return {
      refusal: `[data] Not starting: ${strayCurrent.join(' and ')} ${strayCurrent.length > 1 ? 'are' : 'is'} there without ${current}. `
        + `A database renamed to ${DB_FILE_NAME} (or a new one) would take those pages in, and the rows written since would be lost. `
        + `Move ${strayCurrent.length > 1 ? 'them' : 'it'} into a folder of your own (${strayCurrent.length > 1 ? 'they are' : 'it is'} not part of ${file.created ? 'any database here' : file.path}), then start again.`,
      warnings: [],
    };
  }
  const linkWal = file.created ? null : linkWalRefusal(file.path);
  return {
    refusal: (linkWal && `[data] Not starting: ${linkWal}`) || (!file.created && schemaRefusal?.(sqliteFilePath(file.path))) || null,
    warnings: file.orphans.map((orphan) => `[data] WARNING: ${orphan} is there without its database; it is not used. `
      + `If ${path.basename(orphan).replace(/-(wal|shm)$/, '')} was renamed by hand without it, its latest changes may be in that file. `
      + 'Nothing deletes it; move it away before anything is renamed to that name.'),
  };
}

/**
 * The database a script run by hand works on when given no path: the one
 * the relay in `<serverDir>/data` runs on. Throws when there is none, so a
 * script never creates an empty database.
 */
export function defaultCliDbPath(serverDir, { fsImpl = fs } = {}) {
  const dataDir = path.join(String(serverDir || ''), 'data');
  const file = resolveDatabaseFile(dataDir, { fsImpl });
  if (file.created || file.dangling.length) {
    throw new Error(`No database in ${dataDir} (neither ${DB_FILE_NAME} nor ${LEGACY_DB_FILE_NAME}); pass the path of the database to work on.`);
  }
  return file.path;
}

/**
 * The database a script run by hand works on (the migrations, the DeepSeek
 * import): the path it was given, which must be a database file, else
 * defaultCliDbPath of the server folder (a path, or a file: URL such as
 * `new URL('..', import.meta.url)`). Throws rather than let a script
 * create an empty database.
 */
export function cliDbPath(given, serverDir, { fsImpl = fs } = {}) {
  if (!given) return defaultCliDbPath(serverDir instanceof URL ? fileURLToPath(serverDir) : serverDir, { fsImpl });
  const file = path.resolve(String(given));
  let isFile = false;
  try { isFile = fsImpl.statSync(file).isFile(); } catch {}
  if (!isFile) throw new Error(`No database at ${file}; a script never creates one.`);
  return file;
}

/**
 * Renames a database (`name` in `dir`) with its -wal and -shm to
 * `<name>.<suffix>` (`-2`, `-3` … when taken; nothing is renamed over a
 * file), never deleting anything. Everything of it goes into its main file
 * first (a checkpoint that must complete), then the side files move and the
 * main file last: a kill in between leaves no -wal without its database.
 * A failed rename puts back what moved. `{ ok, renamedTo }`, or `{ ok:
 * false, reason, stuck }` naming files that could not be put back.
 */
export function setAsideDatabase({ dir, name, suffix, Database, rename, fsImpl = fs }) {
  const exists = (target) => fileState(fsImpl, target) !== 'absent';
  try {
    const db = new Database(sqliteFilePath(path.join(dir, name), { fsImpl }), { fileMustExist: true });
    try {
      const [result] = db.pragma('wal_checkpoint(TRUNCATE)');
      // Another reader keeps frames in the -wal: they would move apart from it.
      if (result && Number(result.busy) !== 0) return { ok: false, reason: 'another program has it open, so its -wal could not be emptied', stuck: [] };
    } finally {
      db.close();
    }
  } catch (error) {
    return { ok: false, reason: error?.message || String(error), stuck: [] };
  }
  let base = `${name}.${suffix}`;
  for (let n = 2; sideFiles(base).some((each) => exists(path.join(dir, each))); n += 1) base = `${name}.${suffix}-${n}`;
  const [main, ...sides] = sideFiles(name);
  const [baseMain, ...baseSides] = sideFiles(base);
  const moves = [...sides.map((each, index) => [each, baseSides[index]]), [main, baseMain]]
    .map(([from, to]) => [path.join(dir, from), path.join(dir, to)])
    .filter(([from]) => exists(from));
  const done = [];
  try {
    for (const [from, to] of moves) {
      rename(from, to);
      done.push([from, to]);
    }
  } catch (error) {
    const stuck = [];
    for (const [from, to] of done.reverse()) {
      try { rename(to, from); } catch { stuck.push(`${from} is now ${to}`); }
    }
    return { ok: false, reason: error?.message || String(error), stuck };
  }
  return { ok: true, renamedTo: path.join(dir, baseMain) };
}

function removeCheckDirs(fsImpl, dataDir) {
  let names = [];
  try { names = fsImpl.readdirSync(dataDir); } catch {}
  for (const name of names) {
    if (name.startsWith(CHECK_DIR_PREFIX)) {
      try { fsImpl.rmSync(path.join(dataDir, name), { recursive: true, force: true }); } catch {}
    }
  }
}

/**
 * Before the database opens, under the relay's lock, when `oar.db` and
 * `copilot.db` are both in the data folder (after a downgrade that skipped
 * the rename back, or a stray file): both are read through copies (opening
 * either, even read-only, would rebuild its -shm). `copilot.db` not newer,
 * or empty: it and its -wal/-shm are renamed to `copilot.db.older-<time>`,
 * never deleted, and the relay goes on with `oar.db` (`set-aside`).
 * `copilot.db` newer, each newer somewhere, a failed copy or check:
 * nothing changes, the relay stops (`refused`, with `error`).
 */
export function settleDatabaseFile({
  dataDir,
  Database,
  now = () => new Date(),
  clock = Date.now,
  pid = process.pid,
  progressFile = null,
  fsImpl = fs,
  sleep = sleepSync,
  rename = (from, to) => renameWithRetry(fsImpl, from, to, sleep),
  logger = console,
} = {}) {
  const file = resolveDatabaseFile(dataDir, { fsImpl });
  // Before any open (the adoption's too): a read-only one would leave an empty -wal beside the target.
  const linkWal = file.created ? null : linkWalRefusal(file.path, { fsImpl });
  if (linkWal) return { status: 'refused', error: `[data] Not starting: ${linkWal}` };
  // Copies a kill left: only ever copies.
  removeCheckDirs(fsImpl, dataDir);
  if (!file.both) return { status: file.created ? 'none' : 'single', path: file.path };

  const current = path.join(dataDir, DB_FILE_NAME);
  const legacy = path.join(dataDir, LEGACY_DB_FILE_NAME);
  const filesOf = (name) => sideFiles(name).join(', ');
  const moveOne = `To go on with ${DB_FILE_NAME}, move ${filesOf(LEGACY_DB_FILE_NAME)} into a folder of your own; `
    + `to go on with ${LEGACY_DB_FILE_NAME}, move ${filesOf(DB_FILE_NAME)}. Then start again.`;
  const refused = (reason) => ({
    status: 'refused',
    error: `[data] Not starting: ${reason} Both ${legacy} and ${current} are there; nothing was changed in either.`,
  });
  const exists = (target) => fileState(fsImpl, target) !== 'absent';
  const stamp = now().toISOString().replace(/[:.]/g, '-');
  const checkDir = path.join(dataDir, `${CHECK_DIR_PREFIX}${stamp}`);
  const bytes = DB_FILE_NAMES.flatMap(sideFiles).reduce((sum, name) => {
    try { return sum + fsImpl.statSync(path.join(dataDir, name)).size; } catch { return sum; }
  }, 0);
  const started = clock();
  let saidAt = started;
  const tick = () => {
    const at = clock();
    if (at - saidAt < 60_000) return;
    saidAt = at;
    logger.log?.(`[data] Still comparing ${legacy} with ${current}: ${Math.round((at - started) / 1000)} s so far.`);
  };
  logger.log?.(`[data] ${current} and ${legacy} are both there: comparing them (${Math.max(1, Math.round(bytes / 1048576))} MB); this can take a few minutes.`);
  if (progressFile) {
    try { fsImpl.writeFileSync(progressFile, `${JSON.stringify({ pid, task: 'compare', from: legacy, bytes, at: new Date(started).toISOString() }, null, 2)}\n`); } catch {}
  }
  const read = {};
  let startupOnly = false;
  try {
    for (const name of DB_FILE_NAMES) {
      const copyDir = path.join(checkDir, name);
      fsImpl.mkdirSync(copyDir, { recursive: true });
      // A link's -wal and -shm lie beside the file it points to, where the relay keeps them.
      const from = sideFiles(sqliteFilePath(path.join(dataDir, name), { fsImpl }));
      for (const [i, side] of sideFiles(name).entries()) {
        if (exists(from[i])) fsImpl.copyFileSync(from[i], path.join(copyDir, side));
      }
      read[name] = readDatabase(Database, path.join(copyDir, name), { tick });
    }
    startupOnly = read[LEGACY_DB_FILE_NAME].integrity === 'ok'
      && holdsStartupOnly(Database, path.join(checkDir, LEGACY_DB_FILE_NAME, LEGACY_DB_FILE_NAME));
  } catch (error) {
    return refused(`the two databases could not be copied and read (${error?.message || error}).`);
  } finally {
    try { fsImpl.rmSync(checkDir, { recursive: true, force: true }); } catch {}
    if (progressFile) try { fsImpl.rmSync(progressFile, { force: true }); } catch {}
  }
  for (const name of DB_FILE_NAMES) {
    if (read[name].integrity !== 'ok') return refused(`${path.join(dataDir, name)} failed its check (${oneLine(read[name].integrity)}).`);
  }
  // What an earlier version's start alone wrote is no newer work, whatever
  // its times say.
  const newer = startupOnly ? 'pinned' : newerOf(read[LEGACY_DB_FILE_NAME].stamps, read[DB_FILE_NAME].stamps);
  if (newer === 'earlier') return refused(`${legacy} has changes newer than ${current}. ${moveOne}`);
  if (newer === 'both') return refused(`each of ${legacy} and ${current} has changes newer than the other's. ${moveOne}`);

  const aside = setAsideDatabase({ dir: dataDir, name: LEGACY_DB_FILE_NAME, suffix: `older-${stamp}`, Database, rename, fsImpl });
  if (!aside.ok) {
    return {
      status: 'refused',
      error: `[data] Not starting: ${legacy} could not be set aside (${aside.reason}); `
        + (aside.stuck.length ? `moving it back failed too: ${aside.stuck.join('; ')}. ` : 'it is back as it was. ')
        + `The relay runs on ${current} once ${legacy} is moved into a folder of your own.`,
    };
  }
  const { renamedTo } = aside;
  logger.log?.(startupOnly
    ? `[data] ${legacy} holds start-up settings only and no chats (an earlier version started on this folder): set it aside as ${renamedTo}; the relay runs on ${current}.`
    : `[data] ${legacy} is not newer than ${current}: set it aside as ${renamedTo}; the relay runs on ${current}.`);
  return { status: 'set-aside', path: current, renamedTo, startupOnly };
}
