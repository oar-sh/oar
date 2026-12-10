import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { PROJECT_SQL, UPDATABLE_COLUMNS, WRITE_RESULT_KEEP_MS, createProjectRepository } from './project-repository.mjs';

const DAY = 24 * 60 * 60_000;

// The whole schema: the statements use columns and tables of the later
// project migrations (0052 merged_json, 0053 plan stubs) as well as 0044's.
function scratch() {
  const db = new Database(':memory:');
  applySchema(db);
  return { db, repo: createProjectRepository(db) };
}

test('history is append-only: no UPDATE on it, and its only DELETE removes a whole project', () => {
  const touching = Object.entries(PROJECT_SQL).filter(([, sql]) => /project_history/.test(sql));
  const writes = touching.filter(([, sql]) => /^\s*(UPDATE|DELETE|INSERT OR REPLACE|REPLACE)\b/i.test(sql));
  assert.deepEqual(writes.map(([name]) => name), ['deleteProjectHistory']);
  assert.match(PROJECT_SQL.deleteProjectHistory, /^DELETE FROM project_history WHERE project_id = \?$/);
  for (const sql of Object.values(PROJECT_SQL)) assert.doesNotMatch(sql, /UPDATE\s+project_history/i);
  assert.ok(!('project_history' in UPDATABLE_COLUMNS));
  const { repo } = scratch();
  assert.throws(() => repo.updateProject('prj_x', { seq: 1 }), /not updatable/);
});

test('every statement prepares against the migrated schema', () => {
  const { db } = scratch();
  for (const [name, sql] of Object.entries(PROJECT_SQL)) assert.doesNotThrow(() => db.prepare(sql), name);
});

test('pruneWriteResults drops outcomes past the age, 30 days by default', () => {
  const { repo } = scratch();
  const now = Date.parse('2026-12-01T12:00:00.000Z');
  const at = (ms) => new Date(ms).toISOString();
  repo.insertWriteResult('prj_a', 'w-old', '{}', at(now - 31 * DAY));
  repo.insertWriteResult('prj_a', 'w-edge', '{}', at(now - 29 * DAY));
  repo.insertWriteResult('prj_b', 'w-new', '{}', at(now - DAY));
  assert.equal(WRITE_RESULT_KEEP_MS, 30 * DAY);
  assert.equal(repo.pruneWriteResults(undefined, now), 1);
  assert.equal(repo.writeResult('prj_a', 'w-old'), null);
  assert.ok(repo.writeResult('prj_a', 'w-edge'));
  assert.equal(repo.pruneWriteResults(2 * DAY, now), 1);
  assert.equal(repo.writeResult('prj_a', 'w-edge'), null);
  assert.ok(repo.writeResult('prj_b', 'w-new'));
});

test('a write id outcome is stored once (the first stays)', () => {
  const { repo } = scratch();
  assert.equal(repo.insertWriteResult('prj_a', 'w1', '{"first":true}', 'now'), 1);
  assert.equal(repo.insertWriteResult('prj_a', 'w1', '{"second":true}', 'now'), 0);
  assert.equal(repo.writeResult('prj_a', 'w1').outcome_json, '{"first":true}');
});
