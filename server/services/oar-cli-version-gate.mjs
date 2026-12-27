// The `oar` command's version check (bin/oar.js cliVersionGate) and the
// version and hold parts of `oar status`: this `oar` against the running
// relay's /api/status, else against the database's PRAGMA user_version, read
// without writing anything.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { linkWalRefusal, resolveDatabaseFile, sqliteFilePath } from './database-file.mjs';
import { RELAY_CONSOLE_LOG_FILE } from './relay-console-log.mjs';
import { defaultIsProcessAlive, lockHolderMayRun } from './relay-singleton-guard.mjs';
import { compareSemverIsh } from '../../shared/update-semver.mjs';

// Commands that run the relay, write its database or change the install: an
// `oar` older than the relay's or the database's schema refuses them.
export const GATED_COMMANDS = new Set(['start', 'restart', 'update', 'backup', 'setup', 'service', 'autostart', 'uninstall', 'build-native', 'sdk']);

// Commands that start a relay runtime: refused beside a silent older relay
// (legacyLockHolder), --force included.
const RUNTIME_COMMANDS = new Set(['start', 'restart', 'update']);

let cliSchemaVersionLoad = null;

// The schema this `oar`'s server writes (db-schema.mjs), loaded only when a
// command is checked; null when it cannot be loaded (versionWarning says so).
function cliSchemaVersion(ctx) {
  if (ctx.cliSchemaVersion !== undefined) return Number.isInteger(ctx.cliSchemaVersion) ? ctx.cliSchemaVersion : null;
  if (ctx.importSchemaImpl) return loadSchemaVersion(ctx.importSchemaImpl);
  cliSchemaVersionLoad ||= loadSchemaVersion(() => import('../db-schema.mjs'));
  return cliSchemaVersionLoad;
}

function loadSchemaVersion(load) {
  return load().then((schema) => (Number.isInteger(schema?.SCHEMA_VERSION) ? schema.SCHEMA_VERSION : null), () => null);
}

// Where this `oar` lives, as a person finds it again: the real path of
// bin/oar.js (an npm shim or `oar.cmd` leads to it).
function oarRealPath(ctx) {
  if (ctx.oarPath) return ctx.oarPath;
  const self = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'oar.js');
  try { return fs.realpathSync(self); } catch { return self; }
}

async function openDatabaseReadOnly(file, options) {
  const Database = (await import('better-sqlite3')).default;
  return new Database(file, options);
}

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

// PRAGMA user_version from the file header (bytes 60-63, big-endian), read
// without SQLite: a read-only open of a WAL database creates its -wal and
// -shm files. Without a -wal or a -journal beside it the header holds every
// committed change.
function readHeaderSchema(file) {
  const header = Buffer.alloc(100);
  const fd = fs.openSync(file, 'r');
  try {
    const read = fs.readSync(fd, header, 0, header.length, 0);
    if (read < header.length || !header.subarray(0, 16).equals(SQLITE_MAGIC)) return { error: 'not an SQLite database' };
    return { schema: header.readUInt32BE(60) };
  } finally {
    fs.closeSync(fd);
  }
}

const hasSideFile = (file) => fs.existsSync(`${file}-wal`) || fs.existsSync(`${file}-journal`);

/**
 * The database's PRAGMA user_version, read without writing: `{ path, schema }`,
 * `{ path, absent: true }` when there is none yet (nothing is created), or
 * `{ path, error }` when it cannot be read. SQLite (read-only) opens it only
 * when a -wal or -journal holds changes the header may not have yet. Through
 * a link SQLite keeps those beside the file it points to (Linux) or beside the
 * link itself (an earlier relay on Windows), so both places count. SQLite
 * opens the file the link points to, as the relay does (sqliteFilePath).
 * A -wal with changes left beside a link (`linkWal`, linkWalRefusal) is never
 * opened: the header is read, as a read-only open would leave an empty -wal
 * beside the target and hide it from the relay's start.
 */
async function readDatabaseSchema(ctx, dataDir) {
  const file = resolveDatabaseFile(dataDir);
  if (file.created) return { path: file.path, schema: null, absent: true };
  const real = sqliteFilePath(file.path);
  const linkWal = linkWalRefusal(file.path);
  if (linkWal || (!hasSideFile(file.path) && !hasSideFile(real))) {
    try {
      return { path: file.path, schema: null, linkWal, ...readHeaderSchema(real) };
    } catch (error) {
      return { path: file.path, schema: null, linkWal, error: error?.code || error?.message || String(error) };
    }
  }
  let db = null;
  try {
    db = await (ctx.openDatabaseImpl || openDatabaseReadOnly)(real, { readonly: true, fileMustExist: true, timeout: 2000 });
    return { path: file.path, schema: Number(db.pragma('user_version', { simple: true })) || 0 };
  } catch (error) {
    return { path: file.path, schema: null, error: error?.code || error?.message || String(error) };
  } finally {
    try { db?.close(); } catch {}
  }
}

/**
 * The live process that holds the lock in the format of an OAR from before
 * the lock format (no `format`) while no relay answers, as `{ pid, path }`, or
 * null: an older relay that is starting, stuck or crash-looping, whose lock
 * `oar start` would remove before starting a second runtime beside it.
 */
function legacyLockHolder(ctx, lockPath) {
  let lock = null;
  try { lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { return null; }
  if (!lock || typeof lock !== 'object' || lock.format) return null;
  const pid = Number.parseInt(String(lock.pid ?? ''), 10);
  if (!Number.isInteger(pid) || pid <= 0 || !(ctx.isProcessAliveImpl || defaultIsProcessAlive)(pid)) return null;
  return { pid, path: lockPath };
}

/**
 * Where this `oar` stands against the relay that answers (`relay`, a
 * findRelay answer of bin/oar.js), else against the database: `stance` is 'older' (the
 * relay's or the database's schema is newer than this `oar` knows), 'newer'
 * (this `oar` is newer than the running relay, or than the database),
 * 'older-package' (an older release with the same schema), 'match' or
 * 'unknown'. A checkout compares schemas only: its package version lags its
 * commits. A relay that reports no schema predates the schema version, and
 * so does a silent one behind a lock without a format (`other.lock`), which
 * is still compared with the database for an `oar` older than its schema.
 */
export async function compareVersions(ctx, { packageVersion, checkout, dataDir, relay, lockPath }) {
  const cli = { version: packageVersion, schema: await cliSchemaVersion(ctx), path: oarRealPath(ctx), checkout: !!checkout };
  const lock = relay?.answer !== 'oar' && lockPath ? legacyLockHolder(ctx, lockPath) : null;
  if (lock) {
    // The database still refuses an oar older than its schema (GATED_COMMANDS); its linkWal is told beside the lock.
    const db = await readDatabaseSchema(ctx, dataDir);
    if (cli.schema !== null && db.schema != null && db.schema > cli.schema) return { cli, other: { what: 'database', version: null, linkWal: null, ...db, lock }, stance: 'older' };
    return { cli, other: { what: 'relay', version: null, schema: null, linkWal: db.linkWal || null, lock }, stance: 'newer' };
  }
  if (relay?.answer === 'oar') {
    const schema = Number(relay.status?.schemaVersion);
    const other = { what: 'relay', version: relay.status?.version || null, schema: Number.isInteger(schema) ? schema : null };
    return { cli, other, stance: relayStance(cli, other) };
  }
  // With `linkWal`, a -wal left beside a linked database: the relay's start refuses it (checkDatabaseFile).
  const other = { what: 'database', version: null, linkWal: null, ...(await readDatabaseSchema(ctx, dataDir)) };
  let stance = 'unknown';
  if (cli.schema !== null && other.schema !== null) stance = other.schema > cli.schema ? 'older' : other.schema < cli.schema ? 'newer' : 'match';
  return { cli, other, stance };
}

function relayStance(cli, other) {
  if (cli.schema === null) return 'unknown';
  if (other.schema !== null && other.schema > cli.schema) return 'older';
  if (other.schema === null || other.schema < cli.schema) return 'newer';
  if (cli.checkout || !other.version) return 'match';
  const order = compareSemverIsh(cli.version, other.version);
  return order > 0 ? 'newer' : order < 0 ? 'older-package' : 'match';
}

export function describeSide({ version, schema, checkout = false }) {
  const release = version ? `${version}${checkout ? ' checkout' : ''}, ` : '';
  return `${release}schema ${schema ?? 'unknown'}`;
}

// "the relay (0.9.46, schema 73)" or "the database <path> (schema 73)".
function describeOther(other) {
  return other.what === 'relay' ? `the running relay (${describeSide(other)})` : `the database ${other.path} (schema ${other.schema})`;
}

// What an older `oar` does instead (it refuses `oar update` itself).
function olderHint(cli) {
  const renew = cli.checkout ? 'update this checkout (git pull, then pnpm install)' : 'install this one again with the npm of its own Node.js (npm install -g @oar-sh/oar)';
  return `This oar: ${cli.path}. Use the oar that came with the relay (which -a oar; on Windows: where oar), or ${renew}.`;
}

// A silent older relay holds the lock: what to do (legacyLockHolder).
function lockHolderText({ pid, path: lockPath }, command = null) {
  const what = command ? `, so \`oar ${command}\` does not run beside it (--force neither)` : ': it may be starting, stuck or failing to start';
  return `A relay of an older OAR (process ${pid}) holds the lock ${lockPath} and does not answer${what}.`
    + ` Stop it first, with the oar that started it; if process ${pid} is no relay, remove that lock file.`;
}

/** The warning `oar status`, the menu and the warned commands show, or null. */
export function versionWarning(check) {
  const { cli, other, stance } = check;
  const older = stance === 'older' || stance === 'older-package' ? `This oar (${describeSide(cli)}) is older than ${describeOther(other)}. ${olderHint(cli)}` : null;
  const own = cli.schema === null ? 'This oar could not read its own schema version; not compared.' : null;
  if (other.lock) return [lockHolderText(other.lock), older || own, other.linkWal && `The relay does not start: ${other.linkWal}`].filter(Boolean).join(' ');
  if (own) return own;
  if (older) return older;
  if (other.linkWal) return `The relay does not start: ${other.linkWal}`;
  if (stance === 'newer' && other.what === 'relay') {
    return `This oar (${describeSide(cli)}) is newer than ${describeOther(other)}. This oar: ${cli.path}. Restart the relay with it (oar restart) to run the new version.`;
  }
  if (other.error) return `The database's schema version could not be read (${other.path}: ${other.error}); this oar did not compare it.`;
  return null;
}

/**
 * Why `command` must not run with this `oar` (a line), or null. An `oar`
 * older than the relay's or the database's schema refuses GATED_COMMANDS
 * (there is no force for that); a newer one refuses `start` beside a running
 * older relay (a second runtime) unless `--force`, and may restart and update
 * it, the upgrade path. Beside a silent older relay (`other.lock`) start,
 * restart and update do not run at all, nor beside a -wal left by a linked
 * database (`other.linkWal`), with the relay's own refusal.
 */
export function versionRefusal({ cli, other, stance }, command, args = []) {
  if (other.lock && RUNTIME_COMMANDS.has(command)) return lockHolderText(other.lock, command);
  if (stance === 'older' && GATED_COMMANDS.has(command)) {
    return `this oar (${describeSide(cli)}) is older than ${describeOther(other)}, so \`oar ${command}\` does not run. ${olderHint(cli)}`;
  }
  if (other.linkWal && RUNTIME_COMMANDS.has(command)) return `[data] Not starting: ${other.linkWal}`;
  if (stance === 'newer' && other.what === 'relay' && command === 'start' && !args.includes('--force')) {
    return `this oar (${describeSide(cli)}) is newer than ${describeOther(other)}; \`oar start\` would start a second relay beside it.`
      + ` This oar: ${cli.path}. Restart the relay with this oar (oar restart) or update it (oar update); --force starts anyway.`;
  }
  return null;
}

const HOLD_CAUSE_TEXT = {
  'sqlite-full': 'database writes fail (SQLITE_FULL)',
  'sqlite-cantopen': 'SQLite cannot open its files (SQLITE_CANTOPEN)',
  'sqlite-ioerr': 'database writes fail (SQLITE_IOERR)',
  'low-space': 'the disk with the database is low on space',
  preflight: 'the storage check at start failed',
};

// The relay's storage hold from /api/status (`storageHold`: null, or the
// state), as `{ cause, since, freeBytes }`; null when it is not on hold.
export function readStorageHold(status) {
  const hold = status?.storageHold;
  if (!hold || typeof hold !== 'object' || hold.held === false) return null;
  return {
    cause: String(hold.cause || 'unknown'),
    since: typeof hold.since === 'string' ? hold.since : null,
    freeBytes: Number.isFinite(Number(hold.freeBytes)) && hold.freeBytes !== null ? Number(hold.freeBytes) : null,
  };
}

export function holdLine(hold) {
  const free = hold.freeBytes !== null ? `, ${Math.floor(hold.freeBytes / 1048576)} MB free` : '';
  const since = hold.since ? ` since ${hold.since}` : '';
  return `The relay is on hold${since}: ${HOLD_CAUSE_TEXT[hold.cause] || hold.cause}${free}. Nothing new is accepted; reading works.`;
}

// "3 min", "2 h 5 min", "4 d": how long ago `iso` was.
function agoText(iso, now = Date.now()) {
  const ms = now - Date.parse(String(iso || ''));
  if (!Number.isFinite(ms)) return null;
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return `${Math.floor(minutes / 1440)} d`;
}

// The relay's (or, while none answers, the database's) version line.
export function versionsLine({ other }) {
  if (other.lock) return `Relay: an older OAR, version unknown (process ${other.lock.pid} holds its lock)`;
  if (other.what === 'relay') return `Relay: ${describeSide(other)}`;
  if (other.absent) return `Database: none yet (${other.path})`;
  if (other.error) return `Database: could not be read (${other.path}: ${other.error})`;
  return `Database: schema ${other.schema}${other.schema === 0 ? ' (not stamped yet: written by an OAR before 0.9.46, or never started)' : ''} (${other.path})`;
}

// The exit code of `oar status` per state: 3 for the others.
export const STATUS_EXIT_CODES = { running: 0, 'not answering': 4 };

// The line that says the relay's state in `oar status`.
export function relayStateLine(status) {
  const access = status.access === 'lan' ? 'LAN access' : 'this machine only';
  if (status.relay === 'running') return `The relay is running on port ${status.port} (${access}): ${status.url}`;
  if (status.relay === 'not answering') {
    const { pid, startedAt, consoleLog } = status.holder;
    const ago = agoText(startedAt);
    return `The relay is not answering (port ${status.port}, ${access}): process ${pid} holds its lock${ago ? `, started ${ago} ago` : ''}. It may be starting, recovering, or failing to start; its console log: ${consoleLog}`;
  }
  if (status.relay === 'stopped') return `The relay is stopped (port ${status.port}, ${access}). Start it with: oar start`;
  return `Port ${status.port} is in use by another program, or by a relay with another token.`;
}

/**
 * The live process that holds the relay's lock while its port does not
 * answer (lockHolderMayRun, read only: a pid reused after a crash is not
 * one), as `{ pid, startedAt, consoleLog }`, or null.
 */
export function silentLockHolder({ lock, isProcessAlive, logDir }) {
  if (!lockHolderMayRun({ lock, isProcessAlive })) return null;
  return {
    pid: Number.parseInt(String(lock.pid), 10),
    startedAt: typeof lock.startedAt === 'string' ? lock.startedAt : null,
    consoleLog: path.join(String(logDir || ''), RELAY_CONSOLE_LOG_FILE),
  };
}
