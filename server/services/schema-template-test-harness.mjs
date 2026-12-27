// A relay database for a test, with the schema in it, without running
// applySchema for each one (about 0.2 s each, and the project tests make three
// per test). applySchema runs once per test process on an in-memory
// database; each call opens a copy of it, a new in-memory database of its
// own. applySchema keeps nothing on the connection (the schema version is
// in the file), so a copy is the same database as a fresh applySchema:
// schema-template-test-harness.test.mjs checks that.

import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';

let template = null;

export function schemaDatabase() {
  if (!template) {
    const db = new Database(':memory:');
    applySchema(db);
    template = db.serialize();
    db.close();
  }
  return new Database(template);
}
