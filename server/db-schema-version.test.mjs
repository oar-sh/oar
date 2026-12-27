import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

import { SCHEMA_VERSION, applySchema, checkSchemaVersion, newerSchemaRefusal, readSchemaVersion } from './db-schema.mjs';
import { hasPipelineAgentAccess, revertPipelineAgentAccess } from './migrations/0073-pipeline-agent-access.mjs';
import { checkDatabaseFile, openRelayDatabase } from './services/database-file.mjs';

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

function scratchDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-schema-version-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fileState(file) {
  if (!fs.existsSync(file)) return null;
  const stat = fs.statSync(file);
  return { size: stat.size, mtimeMs: stat.mtimeMs, sha: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
}

test('SCHEMA_VERSION is the number of the newest migration file', () => {
  const numbers = fs.readdirSync(migrationsDir)
    .map((name) => /^(\d{4})-.+(?<!\.test)\.mjs$/.exec(name))
    .filter(Boolean)
    .map((match) => Number(match[1]));
  assert.ok(numbers.length > 0);
  assert.equal(SCHEMA_VERSION, Math.max(...numbers));
});

test('a fresh database is unstamped until applySchema stamps it', () => {
  const db = new Database(':memory:');
  assert.deepEqual(checkSchemaVersion(db), { ok: true, found: 0, known: SCHEMA_VERSION, refusal: null });
  applySchema(db);
  assert.equal(readSchemaVersion(db), SCHEMA_VERSION);
  db.close();
});

test('an older, unstamped database is migrated and stamped', () => {
  const db = new Database(':memory:');
  applySchema(db);
  // What a database of an OAR before the stamp looks like: a migration not
  // yet run, user_version 0.
  revertPipelineAgentAccess(db);
  db.pragma('user_version = 0');
  assert.equal(checkSchemaVersion(db).ok, true);
  applySchema(db);
  assert.equal(hasPipelineAgentAccess(db), true);
  assert.equal(readSchemaVersion(db), SCHEMA_VERSION);
  db.close();
});

test('a database stamped with this version starts and keeps its stamp', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.deepEqual(checkSchemaVersion(db), { ok: true, found: SCHEMA_VERSION, known: SCHEMA_VERSION, refusal: null });
  applySchema(db);
  assert.equal(readSchemaVersion(db), SCHEMA_VERSION);
  db.close();
});

function seedDatabase(dbPath, { journal, version }) {
  const seed = new Database(dbPath);
  seed.pragma('synchronous = OFF');
  seed.pragma(`journal_mode = ${journal}`);
  applySchema(seed);
  seed.pragma(`user_version = ${version}`);
  seed.close();
}

function databaseFiles(dbPath) {
  return { db: fileState(dbPath), wal: fileState(`${dbPath}-wal`), shm: fileState(`${dbPath}-shm`) };
}

test('a database stamped newer is refused with DB_SCHEMA_NEWER', () => {
  const db = new Database(':memory:');
  applySchema(db);
  db.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
  const check = checkSchemaVersion(db);
  db.close();
  assert.equal(check.ok, false);
  assert.equal(check.code, 'DB_SCHEMA_NEWER');
  assert.equal(check.found, SCHEMA_VERSION + 1);
  assert.equal(check.known, SCHEMA_VERSION);
  assert.match(check.refusal, /DB_SCHEMA_NEWER/);
  assert.ok(check.refusal.includes(`schema ${SCHEMA_VERSION + 1}, this OAR knows ${SCHEMA_VERSION}`), check.refusal);
});

test('newerSchemaRefusal reads a rollback-mode database read only: refused, not a byte changed, no -wal or -shm', (t) => {
  const dbPath = path.join(scratchDir(t), 'oar.db');
  seedDatabase(dbPath, { journal: 'DELETE', version: SCHEMA_VERSION + 1 });
  const before = databaseFiles(dbPath);
  assert.equal(before.wal, null);
  const refusal = newerSchemaRefusal(Database, dbPath, { logger: null });
  assert.match(refusal, /DB_SCHEMA_NEWER/);
  assert.deepEqual(databaseFiles(dbPath), before);
});

test('newerSchemaRefusal reads a WAL database read only: refused, the database file unchanged, no WAL frame written', (t) => {
  const dbPath = path.join(scratchDir(t), 'oar.db');
  seedDatabase(dbPath, { journal: 'WAL', version: SCHEMA_VERSION + 1 });
  const before = fileState(dbPath);
  assert.match(newerSchemaRefusal(Database, dbPath, { logger: null }), /DB_SCHEMA_NEWER/);
  assert.deepEqual(fileState(dbPath), before);
  // A read-only handle cannot remove the -wal and -shm it needed; the -wal stays empty.
  assert.ok([null, 0].includes(fileState(`${dbPath}-wal`)?.size ?? null));
});

test('newerSchemaRefusal lets this version and an unstamped database through, and says when it cannot read', (t) => {
  const dir = scratchDir(t);
  const current = path.join(dir, 'current.db');
  seedDatabase(current, { journal: 'WAL', version: SCHEMA_VERSION });
  assert.equal(newerSchemaRefusal(Database, current, { logger: null }), null);
  const unstamped = path.join(dir, 'unstamped.db');
  seedDatabase(unstamped, { journal: 'DELETE', version: 0 });
  assert.equal(newerSchemaRefusal(Database, unstamped, { logger: null }), null);
  const warnings = [];
  assert.equal(newerSchemaRefusal(Database, dir, { logger: { warn: (line) => warnings.push(line) } }), null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /could not be read/);
});

test('checkDatabaseFile asks schemaRefusal only for a database that is there, after its own refusals', () => {
  const asked = [];
  const schemaRefusal = (dbPath) => { asked.push(dbPath); return 'newer'; };
  const file = { path: '/state/data/oar.db', created: false, dangling: [], orphans: [] };
  assert.equal(checkDatabaseFile(file, { schemaRefusal }).refusal, 'newer');
  assert.deepEqual(asked, ['/state/data/oar.db']);
  assert.equal(checkDatabaseFile({ ...file, created: true }, { schemaRefusal }).refusal, null);
  assert.match(checkDatabaseFile({ ...file, dangling: ['/state/data/oar.db'] }, { schemaRefusal }).refusal, /link to a file that is not there/);
  assert.deepEqual(asked, ['/state/data/oar.db']);
  assert.equal(checkDatabaseFile(file).refusal, null);
});

// A read-only open that fails as one on a file Windows still holds; `heldOpens`
// read-write opens fail the same way first.
function heldDatabase({ heldOpens = 0 } = {}) {
  let opens = 0;
  return function HeldDatabase(file, options) {
    if (options?.readonly || (opens += 1) <= heldOpens) throw Object.assign(new Error('held'), { code: 'SQLITE_CANTOPEN' });
    return new Database(file, options);
  };
}

test('a newer database the read-only look cannot read is refused at its open, before the WAL switch writes', (t) => {
  const dbPath = path.join(scratchDir(t), 'oar.db');
  seedDatabase(dbPath, { journal: 'DELETE', version: SCHEMA_VERSION + 1 });
  const before = databaseFiles(dbPath);
  const warnings = [];
  for (const [platform, heldOpens] of [['linux', 0], ['win32', 2]]) {
    const HeldDatabase = heldDatabase({ heldOpens });
    assert.equal(newerSchemaRefusal(HeldDatabase, dbPath, { logger: { warn: (line) => warnings.push(line) } }), null);
    const refused = [];
    assert.throws(
      () => openRelayDatabase(HeldDatabase, dbPath, { platform, sleep: () => {}, logger: null, check: checkSchemaVersion, refuse: (line) => refused.push(line) }),
      (error) => error.code === 'START_REFUSED' && /DB_SCHEMA_NEWER/.test(error.message),
    );
    assert.equal(refused.length, 1, platform);
    assert.match(refused[0], /DB_SCHEMA_NEWER/);
    assert.deepEqual(databaseFiles(dbPath), before, platform);
  }
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /could not be read read-only \(SQLITE_CANTOPEN\)/);
});

test('openRelayDatabase opens a database its check lets through, in WAL mode', (t) => {
  const dbPath = path.join(scratchDir(t), 'oar.db');
  seedDatabase(dbPath, { journal: 'DELETE', version: SCHEMA_VERSION });
  const db = openRelayDatabase(Database, dbPath, { logger: null, check: checkSchemaVersion, refuse: () => assert.fail('refused') });
  try {
    assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
    assert.equal(readSchemaVersion(db), SCHEMA_VERSION);
  } finally {
    db.close();
  }
});
