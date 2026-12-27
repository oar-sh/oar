// The schema version at a real start (tests/helpers/runtime-boot.mjs): a new
// database is stamped and /api/status names the schema; a database a newer
// OAR stamped stops the start with exit 78 before anything writes to it, in
// rollback mode and in WAL mode, and when its read-only look fails.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import Database from 'better-sqlite3';

import { bootRuntime } from '../tests/helpers/runtime-boot.mjs';
import { SCHEMA_VERSION, applySchema } from './db-schema.mjs';
import { RELAY_STOP_EXIT_CODE } from './relay-exit-codes.mjs';

function fileState(file) {
  if (!fs.existsSync(file)) return null;
  const stat = fs.statSync(file);
  return { size: stat.size, mtimeMs: stat.mtimeMs, sha: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
}

function databaseFiles(databasePath) {
  return { db: fileState(databasePath), wal: fileState(`${databasePath}-wal`), shm: fileState(`${databasePath}-shm`) };
}

describe('server-runtime boot: the schema version', () => {
  it('stamps a new database and names the schema in /api/status', async () => {
    const handle = await bootRuntime();
    try {
      const response = await fetch(`${handle.baseUrl}/api/status`, { headers: { Authorization: `Bearer ${handle.token}` } });
      assert.equal(response.status, 200, handle.output());
      assert.equal((await response.json()).schemaVersion, SCHEMA_VERSION);
      const stop = await handle.shutdown();
      assert.equal(stop.code, 0, handle.output());
      const db = new Database(handle.databasePath, { readonly: true, fileMustExist: true });
      try {
        assert.equal(db.pragma('user_version', { simple: true }), SCHEMA_VERSION);
      } finally {
        db.close();
      }
    } finally {
      await handle.kill();
      handle.cleanup();
    }
  });

  // Rollback mode: not a byte of the database changes and no -wal or -shm
  // appears. WAL: the database file is unchanged; the read-only handle may
  // leave an empty -wal and its -shm.
  for (const journal of ['DELETE', 'WAL']) {
    it(`refuses a ${journal}-mode database stamped newer with exit 78 and DB_SCHEMA_NEWER, writing nothing to it`, async () => {
      const newer = SCHEMA_VERSION + 1;
      let seeded = null;
      const prepare = ({ databasePath }) => {
        fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
        const db = new Database(databasePath);
        db.pragma('synchronous = OFF');
        db.pragma(`journal_mode = ${journal}`);
        applySchema(db);
        db.pragma(`user_version = ${newer}`);
        db.close();
        seeded = databaseFiles(databasePath);
      };
      const onFailedStart = ({ databasePath, exit }) => ({ exit, files: databaseFiles(databasePath) });
      let started;
      try {
        started = await bootRuntime({ prepare, onFailedStart });
      } catch (error) {
        assert.match(error.message, /exited before readiness/, error.message);
        assert.deepEqual(error.inspected?.exit, { code: RELAY_STOP_EXIT_CODE, signal: null }, error.message);
        assert.match(error.message, /DB_SCHEMA_NEWER/);
        assert.ok(error.message.includes(`schema ${newer}, this OAR knows ${SCHEMA_VERSION}`), error.message);
        assert.ok(seeded?.db, 'the database was seeded');
        const { files } = error.inspected;
        if (journal === 'DELETE') {
          assert.deepEqual(files, seeded);
        } else {
          assert.deepEqual(files.db, seeded.db);
          assert.ok([null, 0].includes(files.wal?.size ?? null), JSON.stringify(files.wal));
        }
        return;
      }
      // A start that went on is stopped here, so the run does not hang on it.
      const output = started.output();
      await started.kill();
      started.cleanup();
      assert.fail(`the runtime started on a database stamped ${newer}\n${output}`);
    });
  }

  // Every read-only open fails (a file held on Windows): the look before the
  // open cannot read the stamp, the open checks it before the WAL switch.
  it('refuses a newer database its read-only look could not read, at the open, before anything writes to it', async () => {
    const newer = SCHEMA_VERSION + 1;
    let seeded = null;
    const prepare = ({ databasePath }) => {
      fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
      const db = new Database(databasePath);
      db.pragma('synchronous = OFF');
      db.pragma('journal_mode = DELETE');
      applySchema(db);
      db.pragma(`user_version = ${newer}`);
      db.close();
      seeded = databaseFiles(databasePath);
    };
    const held = pathToFileURL(path.join(import.meta.dirname, '..', 'tests', 'helpers', 'held-readonly-sqlite.mjs')).href;
    const envChange = (env) => ({ ...env, NODE_OPTIONS: `${env.NODE_OPTIONS || ''} --import ${held}`.trim() });
    const onFailedStart = ({ databasePath, exit }) => ({ exit, files: databaseFiles(databasePath) });
    let started;
    try {
      started = await bootRuntime({ prepare, envChange, onFailedStart });
    } catch (error) {
      assert.match(error.message, /exited before readiness/, error.message);
      assert.deepEqual(error.inspected?.exit, { code: RELAY_STOP_EXIT_CODE, signal: null }, error.message);
      assert.match(error.message, /could not be read read-only \(SQLITE_CANTOPEN\)/, 'the look before the open failed');
      assert.match(error.message, /DB_SCHEMA_NEWER/);
      assert.ok(seeded?.db, 'the database was seeded');
      assert.deepEqual(error.inspected.files, seeded);
      return;
    }
    const output = started.output();
    await started.kill();
    started.cleanup();
    assert.fail(`the runtime started on a database stamped ${newer}\n${output}`);
  });
});
