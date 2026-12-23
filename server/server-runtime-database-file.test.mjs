'use strict';

// server-runtime.mjs boots a live server on import, so the order of the
// database-file steps is pinned by source inspection; a real start on each
// name is tests/database-file.spec.mjs, the steps themselves
// services/database-file.test.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { databaseFiles } from './services/database-file.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const runtimeSource = fs.readFileSync(path.join(__dirname, 'server-runtime.mjs'), 'utf8');

function at(needle) {
  const index = runtimeSource.indexOf(needle);
  assert.notEqual(index, -1, `missing ${needle}`);
  return index;
}

test('lock, then both names settled, then the earlier database, then the file resolved, then opened', () => {
  const order = [
    'relaySingletonGuard.acquire();',
    'settled = settleDatabaseFile({',
    'earlierDatabase = adoptEarlierDatabase({',
    'const databaseFile = resolveDatabaseFile(DATA_DIR);',
    'const db = openRelayDatabase(Database, DB_PATH, { logger: console, check: checkSchemaVersion, refuse: refuseStart });',
  ].map(at);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.match(runtimeSource, /const DB_PATH = databaseFile\.path;/);
  assert.match(runtimeSource, /const databaseCreatedAtStart = databaseFile\.created;/);
  assert.doesNotMatch(runtimeSource, /new Database\(DB_PATH\)/, 'the one open waits out a relay just ended (openRelayDatabase)');
  assert.match(runtimeSource, /createRelaySingletonGuard\(\{[^}]*holderExitWaitMs: bootHolderExitWaitMs\(\),/, 'the boot waits for a lock holder just ended (Windows)');
});

test('a refused settle stops like a refused adoption: the lock released, exit 78', () => {
  const block = runtimeSource.slice(at('settled = settleDatabaseFile({'), at('let earlierDatabase;'));
  assert.match(block, /progressFile: path\.join\(DATA_DIR, TAKEOVER_PROGRESS_FILE\)/);
  assert.match(block, /if \(settled\.status === 'refused'\) \{\s*console\.error\(settled\.error\);\s*try \{ relaySingletonGuard\.release\(\); \} catch \{\}\s*process\.exit\(RELAY_STOP_EXIT_CODE\);/);
  assert.match(block, /catch \(error\) \{\s*settled = \{ status: 'refused'/);
});

test('checkDatabaseFile decides (database-file.test.mjs): its refusal stops the start, its warnings are said', () => {
  const block = runtimeSource.slice(at('const DB_PATH = databaseFile.path;'), at('const MAX_REQUEUE_RETRIES'));
  assert.match(block, /const check = checkDatabaseFile\(databaseFile, \{ schemaRefusal: \(dbPath\) => newerSchemaRefusal\(Database, dbPath\) \}\);\s*for \(const warning of check\.warnings\) console\.warn\(warning\);/);
  assert.ok(at('const check = checkDatabaseFile(') < at('const db = openRelayDatabase('), 'the schema is read before the database is opened for writing');
  assert.match(block, /if \(check\.refusal\) refuseStart\(check\.refusal\);/);
  assert.match(runtimeSource, /function refuseStart\(line\) \{ console\.error\(line\); try \{ relaySingletonGuard\.release\(\); \} catch \{\} process\.exit\(RELAY_STOP_EXIT_CODE\); \}/);
});

test('a database the read-only look could not read is checked at its open, before anything writes (openRelayDatabase check)', () => {
  assert.match(runtimeSource, /import \{ applySchema, checkSchemaVersion, newerSchemaRefusal \} from '\.\/db-schema\.mjs';/);
  assert.ok(at('const db = openRelayDatabase(Database, DB_PATH, { logger: console, check: checkSchemaVersion, refuse: refuseStart });') < at('applySchema(db);'));
});

test('the backup step runs after the database opens, before applySchema and before reconcileUpdateAttempt reads the update record away', () => {
  const order = [
    'const db = openRelayDatabase(Database, DB_PATH, { logger: console, check: checkSchemaVersion, refuse: refuseStart });',
    'dbBackupAtStart = await maybeBackupBeforeStart({',
    'applySchema(db);',
    'if (dbBackupAtStart?.deferredLastRun) writeDbLastRun(db, dbBackupAtStart.deferredLastRun);',
    'reconcileUpdateAttempt({',
  ].map(at);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  const step = runtimeSource.slice(at('dbBackupAtStart = await maybeBackupBeforeStart({'), at('applySchema(db);'));
  for (const dep of ['databaseCreated: databaseCreatedAtStart', 'layout: STATE_LAYOUT', 'runningVersion: RUNNING_VERSION', 'runningCommit: BUILD_COMMIT', 'config,']) {
    assert.ok(step.includes(dep), dep);
  }
  // A storage error stops the start (exit 78, storage-hold.mjs); any other backup failure only warns.
  assert.match(step, /\} catch \(error\) \{\s*if \(!storageHold\.stopStartOnStorageError\(error, 'the backup before the migrations'\)\) console\.warn\(`\[backup\] failed: /, 'a storage error stops the start (exit 78); any other backup failure only warns');
  assert.match(runtimeSource, /dbBackups: \{ enabled: true, keep: 2 \}/, 'DEFAULT_CONFIG');
  assert.match(runtimeSource, /describeNextBackup: \(\) => describeNextBackup\(\{ layout: STATE_LAYOUT/);
  assert.match(runtimeSource, /describeBackups: \(\) => describeBackups\(\{ layout: STATE_LAYOUT, serverDir: __dirname, dataDir: DATA_DIR, config, sizes: false \}\)/, 'About walks no folder sizes');
});

// A linked oar.db: the relay writes at the file it points to (openRelayDatabase),
// so its -wal and -shm sit there, and every list that names them names that file.
function linkedDatabase(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-runtime-db-link-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'elsewhere.db');
  fs.writeFileSync(target, '');
  const link = path.join(dir, 'data', 'oar.db');
  fs.mkdirSync(path.dirname(link));
  try { fs.symlinkSync(target, link); } catch (error) { t.skip(`no symlinks here: ${error.code}`); return null; }
  return { link, target };
}

test('the protected relay files name the -wal and -shm beside the file a linked oar.db points to', (t) => {
  assert.match(runtimeSource, /createProtectedRelayFiles\(\{\s*dataDir: DATA_DIR,\s*configPath: CONFIG_PATH,\s*files: \(\) => databaseFiles\(DB_PATH\),/);
  const linked = linkedDatabase(t);
  if (!linked) return;
  for (const file of [linked.link, `${linked.target}-wal`, `${linked.target}-shm`, `${linked.link}-wal`]) assert.ok(databaseFiles(linked.link).includes(file), file);
});

test('the paths a send never reads as an image name the -wal and -shm beside the file a linked oar.db points to', (t) => {
  assert.match(runtimeSource, /imageInputDenyPaths: \{\s*dirs: \[DATA_DIR\],\s*files: \[\.\.\.databaseFiles\(DB_PATH\), CONFIG_PATH\],/);
  const linked = linkedDatabase(t);
  if (!linked) return;
  assert.deepEqual(databaseFiles(linked.link), [linked.link, `${linked.link}-wal`, `${linked.link}-shm`, `${linked.link}-journal`, linked.target, `${linked.target}-wal`, `${linked.target}-shm`, `${linked.target}-journal`]);
  assert.deepEqual(databaseFiles(linked.target), [linked.target, `${linked.target}-wal`, `${linked.target}-shm`, `${linked.target}-journal`], 'no link: each once');
});

test('the message search worker and the side files\' mode use the file the relay writes, not the link', () => {
  assert.match(runtimeSource, /createMessageSearchService\(\{ dbPath: sqliteFilePath\(DB_PATH\), stmts,/);
  assert.match(runtimeSource, /for \(const sqlitePath of \[`\$\{sqliteFilePath\(DB_PATH\)\}-wal`, `\$\{sqliteFilePath\(DB_PATH\)\}-shm`\]\)/);
  assert.doesNotMatch(runtimeSource, /`\$\{DB_PATH\}-(wal|shm)`/, 'no list names the side files beside the link alone');
});
