import test from 'node:test';
import assert from 'node:assert/strict';

import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { schemaDatabase } from './schema-template-test-harness.mjs';

// Everything a test can see of a database: its schema objects, its version,
// the settings a test could depend on, and every row of every table.
function contents(db) {
  const objects = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
  const rows = {};
  for (const { name } of objects.filter((object) => object.type === 'table')) {
    // Some tables have no rowid (WITHOUT ROWID, virtual): the rows in a fixed order of their own.
    rows[name] = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()
      .map((row) => JSON.stringify(row))
      .sort();
  }
  const pragmas = Object.fromEntries(['user_version', 'foreign_keys', 'journal_mode', 'recursive_triggers']
    .map((name) => [name, db.pragma(name, { simple: true })]));
  return { objects, pragmas, rows };
}

test('a copy of the template is the same database as a fresh applySchema', () => {
  const fresh = new Database(':memory:');
  applySchema(fresh);
  const copy = schemaDatabase();
  try {
    const expected = contents(fresh);
    assert.ok(expected.objects.length > 50, 'the schema is in it');
    assert.deepEqual(contents(copy), expected);
  } finally {
    fresh.close();
    copy.close();
  }
});

test('each copy is a database of its own and takes writes', () => {
  const one = schemaDatabase();
  const two = schemaDatabase();
  let three = null;
  try {
    one.exec('CREATE TABLE only_in_one (id INTEGER)');
    one.prepare('INSERT INTO only_in_one (id) VALUES (1)').run();
    assert.equal(one.prepare('SELECT COUNT(*) AS n FROM only_in_one').get().n, 1);
    assert.equal(two.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'only_in_one'").get().n, 0);
    // A copy made after the write does not have it either.
    three = schemaDatabase();
    assert.equal(three.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'only_in_one'").get().n, 0);
  } finally {
    one.close();
    two.close();
    three?.close();
  }
});
