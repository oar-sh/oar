import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {
  PROJECT_FILINGS_TABLE,
  PROJECT_FILING_TRIGGERS,
  SUBSCRIPTION_PROJECT_COLUMN,
  hasProjectFilings,
  hasSubscriptionProjectColumn,
  migrate,
  migrateProjectFilings,
} from './0047-project-filings.mjs';
import { PROJECT_REF_COLUMN, migrateSessionProjectRef } from './0045-session-project-ref.mjs';
import { applySchema } from '../db-schema.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { createRelayAskService } from '../services/relay-ask-service.mjs';

const AT = '2026-12-01T08:00:00.000Z';
const quiet = { log() {}, warn() {} };
const triggers = (db) => db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'project_filings_%'`).all().map((row) => row.name).sort();

function strip0047(db) {
  for (const name of PROJECT_FILING_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  db.exec(`DROP TABLE IF EXISTS ${PROJECT_FILINGS_TABLE}`);
  db.exec(`ALTER TABLE relay_event_subscriptions DROP COLUMN ${SUBSCRIPTION_PROJECT_COLUMN}`);
  return db;
}

/** A database as 0046 left it. */
function before0047() {
  const db = new Database(':memory:');
  applySchema(db);
  return strip0047(db);
}

function booted() {
  const db = new Database(':memory:');
  applySchema(db);
  return db;
}

function session(db, id, ref) {
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)`).run(id, id, AT, AT);
  if (ref !== undefined) setRef(db, id, ref);
}

function setRef(db, id, ref) {
  db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = ?`).run(typeof ref === 'string' || ref === null ? ref : JSON.stringify(ref), id);
}

const ref = (extra = {}) => ({ homeRelayId: 'relay-home', projectId: 'prj_walnut', sliceId: 'slc_parser', setAt: AT, ...extra });

// The writers of the three cards, as 0.9.34 has them (the ask service's
// insert and the question repository's statements are unchanged since).
function writers(db) {
  const stmts = createQuestionRepository(db);
  const asks = createRelayAskService({ db, logger: quiet });
  let n = 0;
  // The turn a question or a plan card belongs to.
  const turn = (conv) => {
    const id = `queue-${n += 1}`;
    db.prepare(`INSERT INTO queue (id, conversation_id, text, timestamp) VALUES (?, ?, 'go on', ?)`).run(id, conv, AT);
    return id;
  };
  return {
    ask: (conv) => asks.create({ conversationId: conv, createdBy: conv, question: 'Which colour?' }).id,
    question: (conv) => {
      const id = `question-${n += 1}`;
      const queueId = turn(conv);
      stmts.insertQuestion.run(id, queueId, conv, queueId, 'agent', 'Which theme?', null, null, null, null, null, null, null, AT, AT, null);
      return id;
    },
    board: (conv) => {
      const id = `board-${n += 1}`;
      const queueId = turn(conv);
      stmts.insertBoard.run(id, queueId, conv, queueId, 'plan_ready', 'plan', 'Plan ready', '1. Rename', '[]', null, null, AT, AT);
      return id;
    },
    asks,
  };
}

const filings = (db) => db.prepare(`SELECT * FROM ${PROJECT_FILINGS_TABLE} ORDER BY filed_at, card_id`).all();
const filingOf = (db, kind, id) => db.prepare(`SELECT * FROM ${PROJECT_FILINGS_TABLE} WHERE card_kind = ? AND card_id = ?`).get(kind, id);

test('0047 makes the table, the column and six triggers once; a second run changes nothing', () => {
  const db = before0047();
  assert.equal(hasProjectFilings(db), false);
  assert.equal(hasSubscriptionProjectColumn(db), false);
  assert.deepEqual(migrateProjectFilings(db), { applied: true, tablesCreated: 1, columnsAdded: 1, triggersCreated: 6 });
  assert.deepEqual(triggers(db), [...PROJECT_FILING_TRIGGERS].sort());
  assert.deepEqual(migrateProjectFilings(db), { applied: false, tablesCreated: 0, columnsAdded: 0, triggersCreated: 0 });
  assert.equal(hasSubscriptionProjectColumn(db), true);
});

test('a trigger whose text differs is made again', () => {
  const db = booted();
  db.exec('DROP TRIGGER project_filings_board_insert');
  db.exec(`CREATE TRIGGER project_filings_board_insert AFTER INSERT ON relay_boards BEGIN SELECT 1; END`);
  assert.deepEqual(migrateProjectFilings(db), { applied: true, tablesCreated: 0, columnsAdded: 0, triggersCreated: 1 });
  session(db, 'conv-a', ref());
  assert.ok(filingOf(db, 'board', writers(db).board('conv-a')));
});

// The insert triggers as the first 0047 made them (fields read with
// json_extract alone), on a database that ran it.
function firstInsertTrigger(kind) {
  const table = { ask: 'relay_asks', question: 'relay_questions', board: 'relay_boards' }[kind];
  const when = kind === 'ask' ? `WHEN NEW.relay_id = 'self'` : '';
  const field = (name) => `CASE WHEN json_valid(c.project_ref_json) THEN json_extract(c.project_ref_json, '$.${name}') END`;
  return `CREATE TRIGGER project_filings_${kind}_insert AFTER INSERT ON ${table} ${when}
  BEGIN
    INSERT OR IGNORE INTO ${PROJECT_FILINGS_TABLE}
      (card_kind, card_id, conversation_id, home_relay_id, project_id, slice_id, unverified, filed_at)
    SELECT '${kind}', NEW.id, NEW.conversation_id, ref.home, ref.project,
      CASE WHEN typeof(ref.slice) = 'text' AND ref.slice <> '' THEN ref.slice END,
      CASE WHEN ref.unverified = 1 THEN 1 ELSE 0 END,
      NEW.created_at
    FROM (SELECT ${field('homeRelayId')} AS home, ${field('projectId')} AS project,
            ${field('sliceId')} AS slice, ${field('unverified')} AS unverified
          FROM conversations c WHERE c.id = NEW.conversation_id) AS ref
    WHERE typeof(ref.home) = 'text' AND ref.home <> '' AND typeof(ref.project) = 'text' AND ref.project <> '';
  END`;
}

test('a database the first 0047 migrated gets the guarded insert triggers; its filings stay', () => {
  const db = booted();
  for (const kind of ['ask', 'question', 'board']) {
    db.exec(`DROP TRIGGER project_filings_${kind}_insert`);
    db.exec(firstInsertTrigger(kind));
  }
  const write = writers(db);
  session(db, 'conv-a', ref());
  session(db, 'conv-objects', { homeRelayId: { x: 1 }, projectId: { y: 2 } });
  const kept = write.board('conv-a');
  // What the first triggers did with an object: filed under its JSON text.
  assert.equal(filingOf(db, 'board', write.board('conv-objects')).home_relay_id, '{"x":1}');
  assert.deepEqual(migrateProjectFilings(db), { applied: true, tablesCreated: 0, columnsAdded: 0, triggersCreated: 3 });
  assert.deepEqual(triggers(db), [...PROJECT_FILING_TRIGGERS].sort());
  assert.ok(filingOf(db, 'board', kept), 'the filings made before stay');
  for (const kind of ['ask', 'question', 'board']) {
    assert.equal(filingOf(db, kind, write[kind]('conv-objects')), undefined, kind);
    assert.equal(filingOf(db, kind, write[kind]('conv-a')).home_relay_id, 'relay-home', kind);
  }
  assert.equal(migrateProjectFilings(db).applied, false);
});

test('0045 and 0047 boot in either order: the triggers wait for the ref column', () => {
  const db = before0047();
  db.exec(`ALTER TABLE conversations DROP COLUMN ${PROJECT_REF_COLUMN}`);
  assert.deepEqual(migrateProjectFilings(db), { applied: true, tablesCreated: 1, columnsAdded: 1, triggersCreated: 0 });
  session(db, 'conv-a');
  // Cards still work without them.
  writers(db).board('conv-a');
  assert.equal(migrateSessionProjectRef(db).applied, true);
  assert.deepEqual(migrateProjectFilings(db), { applied: true, tablesCreated: 0, columnsAdded: 0, triggersCreated: 6 });

  const other = before0047();
  other.exec(`ALTER TABLE conversations DROP COLUMN ${PROJECT_REF_COLUMN}`);
  assert.equal(migrateSessionProjectRef(other).applied, true);
  assert.deepEqual(migrateProjectFilings(other), { applied: true, tablesCreated: 1, columnsAdded: 1, triggersCreated: 6 });
  applySchema(other);
  assert.equal(migrateProjectFilings(other).applied, false);
});

for (const kind of ['ask', 'question', 'board']) {
  test(`a ${kind} is filed under its session's slice when made, with and without a valid ref`, () => {
    const db = booted();
    const write = writers(db)[kind];
    session(db, 'conv-ref', ref());
    session(db, 'conv-unverified', ref({ sliceId: null, unverified: true }));
    session(db, 'conv-none');
    const filed = write('conv-ref');
    const row = filingOf(db, kind, filed);
    assert.deepEqual(
      { conversation: row.conversation_id, home: row.home_relay_id, project: row.project_id, slice: row.slice_id, unverified: row.unverified },
      { conversation: 'conv-ref', home: 'relay-home', project: 'prj_walnut', slice: 'slc_parser', unverified: 0 },
    );
    assert.ok(row.filed_at);
    const loose = filingOf(db, kind, write('conv-unverified'));
    assert.equal(loose.slice_id, null);
    assert.equal(loose.unverified, 1);
    const plain = write('conv-none');
    assert.equal(filingOf(db, kind, plain), undefined, 'no ref, no filing');
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${kind === 'ask' ? 'relay_asks' : kind === 'question' ? 'relay_questions' : 'relay_boards'} WHERE id = ?`).get(plain).n, 1);
  });

  test(`a ${kind} whose session's ref is missing, empty, not JSON or incomplete is made and not filed`, () => {
    const db = booted();
    const write = writers(db)[kind];
    const refs = {
      'conv-null': null,
      'conv-empty': '',
      'conv-text': 'not json {',
      'conv-array': '[1,2]',
      'conv-number': '7',
      'conv-no-project': JSON.stringify({ homeRelayId: 'relay-home' }),
      'conv-no-home': JSON.stringify({ projectId: 'prj_walnut' }),
      'conv-blank': JSON.stringify({ homeRelayId: '', projectId: '' }),
      'conv-numbers': JSON.stringify({ homeRelayId: 4, projectId: 5 }),
      'conv-objects': JSON.stringify({ homeRelayId: { x: 1 }, projectId: { y: 2 } }),
      'conv-arrays': JSON.stringify({ homeRelayId: ['relay-home'], projectId: ['prj_walnut'] }),
      'conv-object-home': JSON.stringify({ homeRelayId: { x: 1 }, projectId: 'prj_walnut' }),
      'conv-array-project': JSON.stringify({ homeRelayId: 'relay-home', projectId: [] }),
      'conv-booleans': JSON.stringify({ homeRelayId: true, projectId: true }),
    };
    for (const [id, value] of Object.entries(refs)) {
      session(db, id, value);
      assert.doesNotThrow(() => write(id), id);
    }
    assert.deepEqual(filings(db), []);
  });

  test(`a ${kind} whose ref has a slice that is not a string is filed without one; unverified is JSON true only`, () => {
    const db = booted();
    const write = writers(db)[kind];
    session(db, 'conv-slice-object', ref({ sliceId: { z: 3 } }));
    session(db, 'conv-slice-array', ref({ sliceId: ['slc_parser'] }));
    session(db, 'conv-flag-number', ref({ unverified: 1 }));
    session(db, 'conv-flag-text', ref({ unverified: 'true' }));
    assert.equal(filingOf(db, kind, write('conv-slice-object')).slice_id, null);
    assert.equal(filingOf(db, kind, write('conv-slice-array')).slice_id, null);
    assert.equal(filingOf(db, kind, write('conv-flag-number')).unverified, 0);
    assert.equal(filingOf(db, kind, write('conv-flag-text')).unverified, 0);
  });

  test(`deleting a ${kind} drops its filing; a session moved later leaves the earlier filing where it was`, () => {
    const db = booted();
    const write = writers(db)[kind];
    session(db, 'conv-a', ref());
    const first = write('conv-a');
    setRef(db, 'conv-a', ref({ sliceId: 'slc_lexer' }));
    const second = write('conv-a');
    assert.equal(filingOf(db, kind, first).slice_id, 'slc_parser');
    assert.equal(filingOf(db, kind, second).slice_id, 'slc_lexer');
    setRef(db, 'conv-a', null);
    assert.equal(filingOf(db, kind, first).slice_id, 'slc_parser', 'clearing the ref keeps the filing');
    const table = kind === 'ask' ? 'relay_asks' : kind === 'question' ? 'relay_questions' : 'relay_boards';
    db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(first);
    assert.equal(filingOf(db, kind, first), undefined);
    assert.ok(filingOf(db, kind, second));
  });
}

test('a paired relay\'s copy of an ask is not filed here', () => {
  const db = booted();
  const { asks } = writers(db);
  session(db, 'conv-a', ref());
  const mirror = asks.addMirror({ relayId: 'relay-peer', createdBy: 'conv-a', remote: { id: 'ask-there', question: 'Which colour?', conversationId: 'conv-a' } });
  assert.ok(mirror.id);
  assert.deepEqual(filings(db), []);
});

test('the 0.9.34 writers keep working on a 0047 database, ref or not', () => {
  const db = booted();
  const write = writers(db);
  session(db, 'conv-ref', ref());
  session(db, 'conv-bad', 'not json {');
  for (const conv of ['conv-ref', 'conv-bad']) {
    for (const kind of ['ask', 'question', 'board']) assert.doesNotThrow(() => write[kind](conv), `${kind} in ${conv}`);
  }
  assert.deepEqual(filings(db).map((row) => [row.card_kind, row.conversation_id]).sort(), [['ask', 'conv-ref'], ['board', 'conv-ref'], ['question', 'conv-ref']]);
});

test('a database file from before upgrades in place and keeps its rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0047-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0047();
    session(db, 'conv-a', ref());
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    db.close();
    assert.equal(migrate(file).applied, true);
    assert.equal(migrate(file).applied, false);
    const after = new Database(file, { readonly: true });
    assert.equal(after.prepare(`SELECT title FROM conversations WHERE id = 'conv-a'`).get().title, 'conv-a');
    assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM ${PROJECT_FILINGS_TABLE}`).get().n, 0);
    after.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
