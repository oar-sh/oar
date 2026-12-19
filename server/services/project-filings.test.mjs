import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { PROJECT_REF_COLUMN } from '../migrations/0045-session-project-ref.mjs';
import { PROJECT_FILINGS_TABLE, PROJECT_FILING_TRIGGERS } from '../migrations/0047-project-filings.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { createRelayAskService } from './relay-ask-service.mjs';
import { createProjectFilings } from './project-filings.mjs';

// The read of a project's or a slice's sessions and cards on this relay.

const AT = '2026-12-01T08:00:00.000Z';
const SELF = 'relay-fixture-home';
const PEER = 'relay-fixture-peer';
const quiet = { log() {}, warn() {} };

const ref = (extra = {}) => ({ homeRelayId: SELF, projectId: 'prj_walnut', sliceId: 'slc_parser', setAt: AT, ...extra });

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  const stmts = createQuestionRepository(db);
  const asks = createRelayAskService({ db, logger: quiet });
  let n = 0;
  const turn = (conv) => {
    const id = `queue-${n += 1}`;
    db.prepare(`INSERT INTO queue (id, conversation_id, text, timestamp) VALUES (?, ?, 'go on', ?)`).run(id, conv, AT);
    return id;
  };
  return {
    db,
    filings: createProjectFilings({ db, selfRelayId: () => SELF }),
    session(id, value, { title = id, status = 'active' } = {}) {
      db.prepare(`INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run(id, title, status, AT, AT);
      this.move(id, value);
    },
    move(id, value) {
      db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = ?`).run(value === null || value === undefined ? null : JSON.stringify(value), id);
    },
    ask: (conv, question = 'Which colour?') => asks.create({ conversationId: conv, createdBy: conv, question }).id,
    question(conv) {
      const id = `question-${n += 1}`;
      const queueId = turn(conv);
      stmts.insertQuestion.run(id, queueId, conv, queueId, 'agent', 'Which theme?', null, null, null, null, null, null, null, AT, AT, null);
      return id;
    },
    board(conv) {
      const id = `board-${n += 1}`;
      const queueId = turn(conv);
      stmts.insertBoard.run(id, queueId, conv, queueId, 'plan_ready', 'plan', 'Plan ready', '1. Rename', '[]', null, null, AT, AT);
      return id;
    },
    verification(id, sliceId) {
      db.prepare(`INSERT INTO project_verifications (id, project_id, slice_id, slice_version, evidence_json, requested_by_json, created_at) VALUES (?, 'prj_walnut', ?, 1, '{}', '{}', ?)`).run(id, sliceId, AT);
    },
  };
}

test('a project\'s sessions, cards and the owner\'s verify cards; a slice narrows them', () => {
  const s = setup();
  s.session('conv-parser', ref(), { title: '  Parser\n work  ' });
  s.session('conv-lexer', ref({ sliceId: 'slc_lexer' }));
  s.session('conv-loose', ref({ sliceId: null, unverified: true }));
  s.session('conv-other', ref({ projectId: 'prj_hazel' }));
  s.session('conv-gone', ref(), { status: 'deleted' });
  s.session('conv-plain');
  const ask = s.ask('conv-parser');
  const question = s.question('conv-lexer');
  const board = s.board('conv-loose');
  s.ask('conv-other');
  s.ask('conv-plain');
  s.verification('ver-1', 'slc_parser');
  s.verification('ver-2', 'slc_lexer');

  const all = s.filings.ofProject({ homeRelayId: SELF, projectId: 'prj_walnut' });
  assert.deepEqual(all.sessions.map((row) => row.id).sort(), ['conv-lexer', 'conv-loose', 'conv-parser']);
  assert.deepEqual(all.sessions.find((row) => row.id === 'conv-parser'), { id: 'conv-parser', title: 'Parser work', status: 'active', archived: false, sliceId: 'slc_parser', unverified: false });
  assert.deepEqual(all.sessions.find((row) => row.id === 'conv-loose'), { id: 'conv-loose', title: 'conv-loose', status: 'active', archived: false, sliceId: null, unverified: true });
  assert.deepEqual(all.cards.map((card) => [card.kind, card.id]).sort(), [['ask', ask], ['board', board], ['question', question]].sort());
  const askCard = all.cards.find((card) => card.id === ask);
  assert.deepEqual({ ...askCard, filedAt: undefined }, { kind: 'ask', id: ask, conversationId: 'conv-parser', sliceId: 'slc_parser', unverified: false, filedAt: undefined, status: askCard.status, title: 'Which colour?' });
  assert.ok(askCard.status);
  assert.ok(askCard.filedAt);
  assert.equal(all.cards.find((card) => card.id === board).unverified, true);
  assert.equal(all.cards.find((card) => card.id === board).title, 'Plan ready');
  assert.equal(all.cards.find((card) => card.id === question).title, 'Which theme?');
  assert.deepEqual(all.verifications.map((row) => row.id).sort(), ['ver-1', 'ver-2']);

  const slice = s.filings.ofProject({ homeRelayId: SELF, projectId: 'prj_walnut', sliceId: 'slc_parser' });
  assert.deepEqual(slice.sessions.map((row) => row.id), ['conv-parser']);
  assert.deepEqual(slice.cards.map((card) => card.id), [ask]);
  assert.deepEqual(slice.verifications.map((row) => row.id), ['ver-1']);
});

test('a moved session: its earlier cards stay under the earlier slice, it is listed under the new one', () => {
  const s = setup();
  s.session('conv-a', ref());
  const first = s.ask('conv-a');
  s.move('conv-a', ref({ sliceId: 'slc_lexer' }));
  const second = s.board('conv-a');
  const parser = s.filings.ofProject({ homeRelayId: SELF, projectId: 'prj_walnut', sliceId: 'slc_parser' });
  const lexer = s.filings.ofProject({ homeRelayId: SELF, projectId: 'prj_walnut', sliceId: 'slc_lexer' });
  assert.deepEqual([parser.sessions.map((row) => row.id), parser.cards.map((card) => card.id)], [[], [first]]);
  assert.deepEqual([lexer.sessions.map((row) => row.id), lexer.cards.map((card) => card.id)], [['conv-a'], [second]]);
});

test('a paired relay\'s project: this relay\'s own sessions and cards under it, no verify cards', () => {
  const s = setup();
  s.session('conv-far', ref({ homeRelayId: PEER }));
  const ask = s.ask('conv-far');
  s.verification('ver-1', 'slc_parser');
  const far = s.filings.ofProject({ homeRelayId: PEER, projectId: 'prj_walnut' });
  assert.deepEqual(far.sessions.map((row) => row.id), ['conv-far']);
  assert.deepEqual(far.cards.map((card) => card.id), [ask]);
  assert.deepEqual(far.verifications, []);
  assert.deepEqual(s.filings.ofProject({ homeRelayId: SELF, projectId: 'prj_walnut' }).cards, []);
});

test('no ids, or a database without the tables: empty lists, no error', () => {
  const s = setup();
  const empty = { sessions: [], cards: [], verifications: [] };
  assert.deepEqual(s.filings.ofProject({ homeRelayId: SELF }), empty);
  assert.deepEqual(s.filings.ofProject({ projectId: 'prj_walnut' }), empty);
  assert.deepEqual(s.filings.ofProject(), empty);
  assert.deepEqual(createProjectFilings({ db: null }).ofProject({ homeRelayId: SELF, projectId: 'prj_walnut' }), empty);

  const bare = new Database(':memory:');
  applySchema(bare);
  for (const name of PROJECT_FILING_TRIGGERS) bare.exec(`DROP TRIGGER IF EXISTS ${name}`);
  bare.exec(`DROP TABLE ${PROJECT_FILINGS_TABLE}`);
  bare.exec(`ALTER TABLE conversations DROP COLUMN ${PROJECT_REF_COLUMN}`);
  bare.exec('DROP TABLE project_verifications');
  assert.deepEqual(createProjectFilings({ db: bare, selfRelayId: () => SELF }).ofProject({ homeRelayId: SELF, projectId: 'prj_walnut' }), empty);
});

test('a project that moved: its turns filed here name the new home too; another project\'s stay', () => {
  const s = setup();
  const filing = s.db.prepare(`INSERT INTO project_usage_turns (turn_id, run_id, model, home_relay_id, project_id, at, day, filed_at) VALUES (?, '', 'm', ?, ?, ?, '2026-12-01', ?)`);
  filing.run('t-walnut', SELF, 'prj_walnut', AT, AT);
  filing.run('t-hazel', SELF, 'prj_hazel', AT, AT);
  s.filings.repoint({ oldHome: SELF, projectId: 'prj_walnut', newHome: PEER });
  assert.deepEqual(s.db.prepare('SELECT turn_id, home_relay_id FROM project_usage_turns ORDER BY turn_id').all().map((row) => [row.turn_id, row.home_relay_id]), [['t-hazel', SELF], ['t-walnut', PEER]]);
});

test('the attached groups\' sessions: after the ref\'d ones, once each, none archived, ref\'d elsewhere or compacted; their names', () => {
  const s = setup();
  const group = (id, name, head = null) => s.db.prepare(`INSERT INTO conversation_groups (id, name, parent_conversation_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run(id, name, head, AT, AT);
  const join = (conv, groupId) => s.db.prepare('UPDATE conversations SET group_id = ? WHERE id = ?').run(groupId, conv);
  group('grp_beds', 'Raised beds');
  group('grp_shed', null, 'conv-head');
  s.session('conv-parser', ref());
  join('conv-parser', 'grp_beds');
  s.session('conv-bed', null, { title: '  Bed\n one ' });
  join('conv-bed', 'grp_beds');
  s.session('conv-head', null, { title: 'Shed work' });
  join('conv-head', 'grp_shed');
  s.session('conv-hazel', ref({ projectId: 'prj_hazel' }));
  join('conv-hazel', 'grp_beds');
  s.session('conv-old', null);
  join('conv-old', 'grp_beds');
  s.db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run('conv-old');
  s.session('conv-before', null);
  join('conv-before', 'grp_beds');
  s.db.prepare('UPDATE conversations SET compacted_into = ? WHERE id = ?').run('conv-bed', 'conv-before');
  s.session('conv-gone', null, { status: 'deleted' });
  join('conv-gone', 'grp_beds');
  s.session('conv-free', null);
  join('conv-free', 'grp_other');

  const read = s.filings.ofProject({ homeRelayId: SELF, projectId: 'prj_walnut', groupIds: ['grp_beds', 'grp_shed', 'grp_beds', ' ', 'grp_lost'] });
  assert.deepEqual(read.sessions.map((row) => [row.id, row.via ?? null, row.groupId ?? null]), [
    ['conv-parser', null, null],
    ['conv-bed', 'group', 'grp_beds'],
    ['conv-head', 'group', 'grp_shed'],
  ]);
  const bed = read.sessions.find((row) => row.id === 'conv-bed');
  assert.deepEqual(bed, { id: 'conv-bed', title: 'Bed one', status: 'active', archived: false, sliceId: null, unverified: false, via: 'group', groupId: 'grp_beds' });
  assert.deepEqual(read.groupNames, { grp_beds: 'Raised beds', grp_shed: 'Shed work' }, 'a group without a name: its head\'s title; one not here: none');
  // A slice read has no group sessions; without groups the answer is as before.
  const slice = s.filings.ofProject({ homeRelayId: SELF, projectId: 'prj_walnut', sliceId: 'slc_parser', groupIds: ['grp_beds'] });
  assert.deepEqual(slice.sessions.map((row) => row.id), ['conv-parser']);
  const plain = s.filings.ofProject({ homeRelayId: SELF, projectId: 'prj_walnut', withActivity: true });
  assert.deepEqual(Object.keys(plain).sort(), ['cards', 'sessions', 'verifications']);
  assert.deepEqual(plain.sessions.map((row) => row.id), ['conv-parser']);
  // With activity: group sessions say whether they work, too.
  const busy = s.filings.ofProject({ homeRelayId: SELF, projectId: 'prj_walnut', withActivity: true, groupIds: ['grp_beds'] });
  assert.deepEqual(busy.sessions.map((row) => [row.id, row.working]), [['conv-parser', false], ['conv-bed', false]]);
});
