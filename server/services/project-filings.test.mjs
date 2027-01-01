import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { PROJECT_REF_COLUMN } from '../migrations/0045-session-project-ref.mjs';
import { PROJECT_FILINGS_TABLE, PROJECT_FILING_TRIGGERS } from '../migrations/0047-project-filings.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { createRelayAskService } from './relay-ask-service.mjs';
import { createProjectFilings, describesCommand } from './project-filings.mjs';
import { createSessionActivityTracker } from './session-activity-tracker.mjs';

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

test('a session whose inherited link its home has not answered for is in none of the lists: not as a session, not through a group, not by its cards, not as a group\'s name; once checked it is in each', () => {
  const s = setup();
  const link = { homeRelayId: PEER, projectId: 'prj_walnut', sliceId: 'slc_parser', setAt: AT };
  const pending = { ...link, unverified: true, inherited: true };
  const read = (extra = {}) => s.filings.ofProject({ homeRelayId: PEER, projectId: 'prj_walnut', withActivity: true, groupIds: ['grp_beds'], ...extra });
  const lists = (out) => ({ sessions: out.sessions.map((row) => row.id), cards: out.cards.map((row) => row.conversationId) });
  s.db.prepare(`INSERT INTO conversation_groups (id, name, parent_conversation_id, created_at, updated_at) VALUES ('grp_beds', NULL, 'conv-helper', ?, ?)`).run(AT, AT);
  s.session('conv-plain', link, { title: 'Bench' });
  s.session('conv-helper', pending, { title: 'Helper' });
  s.db.prepare("UPDATE conversations SET group_id = 'grp_beds' WHERE id = 'conv-helper'").run();
  s.ask('conv-plain');
  s.ask('conv-helper');
  s.question('conv-helper');
  s.board('conv-helper');
  // Filed here, all four.
  assert.equal(s.db.prepare(`SELECT COUNT(*) AS n FROM ${PROJECT_FILINGS_TABLE}`).get().n, 4);

  for (const extra of [{}, { sliceId: 'slc_parser' }, { withActivity: false }]) {
    const out = read(extra);
    assert.deepEqual([lists(out).sessions, lists(out).cards], [['conv-plain'], ['conv-plain']], JSON.stringify(extra));
    assert.ok(!/conv-helper|Helper/.test(JSON.stringify(out)), JSON.stringify(extra));
  }
  assert.deepEqual(read().groupNames, { grp_beds: null });
  // A link that is only unchecked (named by the session itself) is listed as before.
  s.move('conv-helper', { ...link, unverified: true });
  assert.deepEqual([...lists(read()).sessions].sort(), ['conv-helper', 'conv-plain']);
  // Checked: the session, its three cards, and its title as the group's name.
  s.move('conv-helper', link);
  const out = read();
  assert.deepEqual([...lists(out).sessions].sort(), ['conv-helper', 'conv-plain']);
  assert.deepEqual([...lists(out).cards].sort(), ['conv-helper', 'conv-helper', 'conv-helper', 'conv-plain']);
  assert.deepEqual(out.groupNames, { grp_beds: 'Helper' });
  // With no link at all it is the group's session, as any member: the group is attached, not the session.
  s.move('conv-helper', null);
  assert.deepEqual(read().sessions.map((row) => [row.id, row.via ?? null]).sort(), [['conv-helper', 'group'], ['conv-plain', null]]);
});

test('with activity: a session with only a running background task works and names it; an ended task or none: idle', () => {
  const s = setup();
  let clock = Date.parse(AT);
  const tracker = createSessionActivityTracker({ db: s.db, now: () => clock, setTimer: () => ({}), clearTimer: () => {}, logger: quiet });
  const filings = createProjectFilings({ db: s.db, selfRelayId: () => SELF, tracker: () => tracker });
  s.session('conv-kiln', ref());
  s.session('conv-glaze', ref());
  s.session('conv-jars', ref());
  s.session('conv-wheel', ref());
  const kilnTask = `fire the kiln to cone six ${'and hold it there '.repeat(20)}`;
  tracker.noteTaskSet('conv-kiln', [{ taskId: 'task-kiln', taskType: 'local_bash', description: kilnTask, startedAt: clock }]);
  // Ended within the hour: read_session still lists it, it waits on nothing.
  tracker.noteTaskSet('conv-glaze', [{ taskId: 'task-glaze', taskType: 'local_bash', description: 'mix the glaze', startedAt: clock }]);
  tracker.noteTaskSettled('conv-glaze', { taskId: 'task-glaze', status: 'completed' });
  // A turn runs: working as before, no wait named.
  tracker.noteTaskSet('conv-jars', [{ taskId: 'task-jars', taskType: 'local_bash', description: 'count the clay jars', startedAt: clock }]);
  s.db.prepare(`INSERT INTO queue (id, conversation_id, text, timestamp, status) VALUES ('q-jars', 'conv-jars', 'go on', ?, 'processing')`).run(AT);
  clock += 10 * 60 * 1000;
  assert.deepEqual(tracker.describe('conv-glaze').tasks.map((task) => task.status), ['completed']);
  const read = filings.ofProject({ homeRelayId: SELF, projectId: 'prj_walnut', withActivity: true });
  const byId = Object.fromEntries(read.sessions.map((row) => [row.id, row]));
  assert.equal(byId['conv-kiln'].working, true);
  assert.ok(byId['conv-kiln'].waitingOn.startsWith('fire the kiln to cone six'), byId['conv-kiln'].waitingOn);
  assert.ok(byId['conv-kiln'].waitingOn.length <= 200);
  assert.deepEqual([byId['conv-glaze'].working, 'waitingOn' in byId['conv-glaze']], [false, false]);
  assert.deepEqual([byId['conv-jars'].working, 'waitingOn' in byId['conv-jars']], [true, false]);
  assert.deepEqual([byId['conv-wheel'].working, 'waitingOn' in byId['conv-wheel']], [false, false]);
  // Without a tracker (or one that throws): the turn alone, as before.
  const bare = createProjectFilings({ db: s.db, selfRelayId: () => SELF, tracker: () => ({ describe() { throw new Error('gone'); } }) })
    .ofProject({ homeRelayId: SELF, projectId: 'prj_walnut', withActivity: true });
  assert.deepEqual(bare.sessions.filter((row) => row.working).map((row) => row.id), ['conv-jars']);
});

test('with activity: a session a compacted one became names the root of its chain; a session never compacted names none', () => {
  const s = setup();
  s.session('conv-first', ref());
  s.session('conv-second', ref());
  s.session('conv-third', ref());
  s.session('conv-plain', ref());
  s.db.prepare(`UPDATE conversations SET compacted_from = 'conv-first', compacted_into = 'conv-third' WHERE id = 'conv-second'`).run();
  s.db.prepare(`UPDATE conversations SET compacted_from = 'conv-second' WHERE id = 'conv-third'`).run();
  s.db.prepare(`UPDATE conversations SET compacted_into = 'conv-second' WHERE id = 'conv-first'`).run();
  const read = s.filings.ofProject({ homeRelayId: SELF, projectId: 'prj_walnut', withActivity: true });
  const byId = Object.fromEntries(read.sessions.map((row) => [row.id, row]));
  assert.equal(byId['conv-third'].rootId, 'conv-first');
  assert.equal('rootId' in byId['conv-plain'], false);
  // Without the activity (a card list), no root is read.
  assert.equal(s.filings.ofProject({ homeRelayId: SELF, projectId: 'prj_walnut' }).sessions.some((row) => 'rootId' in row), false);
});

test('describesCommand: the same line, a cut or clipped copy of it, the same start scrubbed apart; another text is not', () => {
  const line = 'make kiln-firing CONE=6 && tail -f logs/kiln.log';
  assert.equal(describesCommand(line, line), true);
  assert.equal(describesCommand(`${line.slice(0, 20)}…`, line), true, 'clipped for a page');
  assert.equal(describesCommand(line.slice(0, 12), line), true, 'cut shorter by the worker');
  assert.equal(describesCommand(`  ${line.replace(/ /g, '   ')} `, line), true, 'spaces folded');
  assert.equal(describesCommand('make kiln-firing CONE=6 GLAZE=raw-half-secr', 'make kiln-firing CONE=6 GLAZE=[redacted] && tail'), true, 'scrubbed apart after the shared start');
  assert.equal(describesCommand('fire the kiln overnight', line), false);
  assert.equal(describesCommand('', line), false);
  assert.equal(describesCommand(line, ''), false);
});

test('with activity: a shell task whose description is its command names the kind, never the command (a Grok terminal, a Copilot shell)', () => {
  const s = setup();
  const clock = Date.parse(AT);
  const tracker = createSessionActivityTracker({ db: s.db, now: () => clock, setTimer: () => ({}), clearTimer: () => {}, logger: quiet });
  const filings = createProjectFilings({ db: s.db, selfRelayId: () => SELF, tracker: () => tracker });
  for (const id of ['conv-grok', 'conv-copilot', 'conv-claude']) s.session(id, ref());
  const MARK = 'KILN-COMMAND-MARKER-7731';
  const grokCommand = `./fire-kiln.sh --cone 6 --note ${MARK} ${'--hold '.repeat(120)}`;
  // Grok's terminal: the description is the command cut at 500 characters.
  tracker.noteTaskSet('conv-grok', [{ taskId: 'term-1', taskType: 'local_bash', description: grokCommand.slice(0, 500), command: grokCommand, startedAt: clock }]);
  // A Copilot shell without a description: the command stands in for it.
  tracker.noteTaskSet('conv-copilot', [{ taskId: 'shell-1', taskType: 'local_bash', description: `mix-glaze --batch ${MARK}`, command: `mix-glaze --batch ${MARK}`, startedAt: clock }]);
  // A description of its own is named, the command is not.
  tracker.noteTaskSet('conv-claude', [{ taskId: 'bash-1', taskType: 'local_bash', description: 'count the clay jars', command: `count-jars ${MARK}`, startedAt: clock }]);
  const read = filings.ofProject({ homeRelayId: SELF, projectId: 'prj_walnut', withActivity: true });
  const byId = Object.fromEntries(read.sessions.map((row) => [row.id, row]));
  assert.deepEqual(['conv-grok', 'conv-copilot', 'conv-claude'].map((id) => [byId[id].working, byId[id].waitingOn]),
    [[true, 'shell task'], [true, 'shell task'], [true, 'count the clay jars']]);
  assert.ok(!JSON.stringify(read).includes(MARK));
  // The other readers of the tracker never get the command.
  assert.deepEqual(['conv-grok', 'conv-copilot', 'conv-claude'].map((id) => 'command' in tracker.describe(id).tasks[0]), [false, false, false]);
  assert.equal(tracker.describe('conv-grok', { commands: true }).tasks[0].command, grokCommand.trim().slice(0, 2000));
});

test('with activity: a sub-agent of the turn names no wait, a background one does; work not reported since a restart is "background work"', () => {
  const s = setup();
  const clock = Date.parse(AT);
  const unreported = new Set(['conv-restart']);
  const tracker = createSessionActivityTracker({ db: s.db, now: () => clock, setTimer: () => ({}), clearTimer: () => {}, logger: quiet, hasUnreportedBackgroundWork: (id) => unreported.has(id) });
  const filings = createProjectFilings({ db: s.db, selfRelayId: () => SELF, tracker: () => tracker });
  for (const id of ['conv-turn-agent', 'conv-bg-agent', 'conv-restart']) s.session(id, ref());
  const run = (id, conv, background) => s.db.prepare(`
    INSERT INTO subagent_runs (id, queue_message_id, conversation_id, display_name, status, started_at, updated_at, background)
    VALUES (?, 'q-fixture', ?, 'glaze the clay jars', 'running', ?, ?, ?)`).run(id, conv, AT, AT, background);
  // Its turn's queue row is gone; the run row still says running.
  run('toolu_fixture_turn', 'conv-turn-agent', 0);
  run('toolu_fixture_bg', 'conv-bg-agent', 1);
  assert.equal(tracker.describe('conv-turn-agent').tasks[0].inTurn, true);
  const read = filings.ofProject({ homeRelayId: SELF, projectId: 'prj_walnut', withActivity: true });
  const byId = Object.fromEntries(read.sessions.map((row) => [row.id, row]));
  assert.deepEqual([byId['conv-turn-agent'].working, 'waitingOn' in byId['conv-turn-agent']], [false, false]);
  assert.deepEqual([byId['conv-bg-agent'].working, byId['conv-bg-agent'].waitingOn], [true, 'glaze the clay jars']);
  assert.deepEqual([byId['conv-restart'].working, byId['conv-restart'].waitingOn], [true, 'background work']);
});

test('claimActivity: a claimer works by its turn or a background task, linked elsewhere or not at all; an idle, deleted or unknown one does not', () => {
  const s = setup();
  const tracker = createSessionActivityTracker({ db: s.db, now: () => Date.parse(AT), setTimer: () => ({}), clearTimer: () => {}, logger: quiet });
  const filings = createProjectFilings({ db: s.db, selfRelayId: () => SELF, tracker: () => tracker });
  // Linked to no project, linked to another project, idle, deleted.
  s.session('conv-turn', null);
  s.session('conv-task', ref({ projectId: 'prj_maple', sliceId: 'slc_other' }));
  s.session('conv-idle', null);
  s.session('conv-gone', null, { status: 'deleted' });
  s.db.prepare(`INSERT INTO queue (id, conversation_id, text, timestamp, status) VALUES ('q-turn', 'conv-turn', 'go on', ?, 'processing')`).run(AT);
  s.db.prepare(`INSERT INTO queue (id, conversation_id, text, timestamp, status) VALUES ('q-gone', 'conv-gone', 'go on', ?, 'processing')`).run(AT);
  // Its turn ended; a background sub-agent still runs.
  s.db.prepare(`
    INSERT INTO subagent_runs (id, queue_message_id, conversation_id, display_name, status, started_at, updated_at, background)
    VALUES ('toolu_fixture_claim', 'q-fixture', 'conv-task', 'sand the oak boards', 'running', ?, ?, 1)`).run(AT, AT);
  const rows = filings.claimActivity(['conv-turn', 'conv-task', 'conv-idle', 'conv-gone', 'conv-none', 'conv-turn', '', 7]);
  assert.deepEqual(rows, [
    { id: 'conv-turn', working: true },
    { id: 'conv-task', working: true, waitingOn: 'sand the oak boards' },
    { id: 'conv-idle', working: false },
  ]);
  // The project read lists none of them: claimActivity does not link.
  assert.deepEqual(filings.ofProject({ homeRelayId: SELF, projectId: 'prj_walnut', withActivity: true }).sessions, []);
  assert.deepEqual(filings.claimActivity(null), []);
  assert.deepEqual(createProjectFilings({}).claimActivity(['conv-turn']), []);
});

test('claimActivity: a compacted claimer, asked by its root (the id its claim is kept under), works by a turn or a background task of a later link; its chain is named', () => {
  const s = setup();
  const tracker = createSessionActivityTracker({ db: s.db, now: () => Date.parse(AT), setTimer: () => ({}), clearTimer: () => {}, logger: quiet });
  const filings = createProjectFilings({ db: s.db, selfRelayId: () => SELF, tracker: () => tracker });
  const chain = (...ids) => {
    for (const id of ids) s.session(id, null);
    for (let n = 1; n < ids.length; n += 1) {
      s.db.prepare('UPDATE conversations SET compacted_into = ? WHERE id = ?').run(ids[n], ids[n - 1]);
      s.db.prepare('UPDATE conversations SET compacted_from = ? WHERE id = ?').run(ids[n - 1], ids[n]);
    }
  };
  // A turn on the second compaction.
  chain('conv-hinge-1', 'conv-hinge-2', 'conv-hinge-3');
  s.db.prepare(`INSERT INTO queue (id, conversation_id, text, timestamp, status) VALUES ('q-hinge', 'conv-hinge-3', 'go on', ?, 'pending')`).run(AT);
  // A background sub-agent of the successor, its turn over.
  chain('conv-latch-1', 'conv-latch-2');
  s.db.prepare(`
    INSERT INTO subagent_runs (id, queue_message_id, conversation_id, display_name, status, started_at, updated_at, background)
    VALUES ('toolu_fixture_latch', 'q-fixture', 'conv-latch-2', 'file the latch', 'running', ?, ?, 1)`).run(AT, AT);
  // Compacted, nothing runs on any link.
  chain('conv-bolt-1', 'conv-bolt-2');
  // The root's old turn is over, its successor's still waits: no wait is named.
  chain('conv-ring-1', 'conv-ring-2');
  s.db.prepare(`INSERT INTO queue (id, conversation_id, text, timestamp, status) VALUES ('q-ring', 'conv-ring-2', 'go on', ?, 'processing')`).run(AT);
  s.db.prepare(`
    INSERT INTO subagent_runs (id, queue_message_id, conversation_id, display_name, status, started_at, updated_at, background)
    VALUES ('toolu_fixture_ring', 'q-fixture', 'conv-ring-1', 'oil the ring', 'running', ?, ?, 1)`).run(AT, AT);
  // A chain that loops back ends where it repeats.
  chain('conv-loop-1', 'conv-loop-2');
  s.db.prepare('UPDATE conversations SET compacted_into = ? WHERE id = ?').run('conv-loop-1', 'conv-loop-2');
  assert.deepEqual(filings.claimActivity(['conv-hinge-1', 'conv-latch-1', 'conv-bolt-1', 'conv-ring-1', 'conv-loop-1']), [
    { id: 'conv-hinge-1', working: true, chain: ['conv-hinge-1', 'conv-hinge-2', 'conv-hinge-3'] },
    { id: 'conv-latch-1', working: true, waitingOn: 'file the latch', chain: ['conv-latch-1', 'conv-latch-2'] },
    { id: 'conv-bolt-1', working: false, chain: ['conv-bolt-1', 'conv-bolt-2'] },
    { id: 'conv-ring-1', working: true, chain: ['conv-ring-1', 'conv-ring-2'] },
    { id: 'conv-loop-1', working: false, chain: ['conv-loop-1', 'conv-loop-2'] },
  ]);
});
