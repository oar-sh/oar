import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { PIPELINE_GRANT_ANSWERS } from '../../shared/remote-relay-contract.mjs';
import { createPipelineGrants } from './pipeline-grants.mjs';
import { BOT_PRESS_RELAY, createBotPressHarness, pressLabel } from './telegram-bot-press-test-harness.mjs';

test('a session whose lookup fails holds no grant until it reads again, and keeps its grant; an archived one loses it', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const stamp = '2026-12-01T10:00:00.000Z';
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run('conv-a', 'conv-a', stamp, stamp);
  // The conversations lookup throws while `broken` is set; every other statement is the database's own.
  let broken = false;
  const wrapped = {
    prepare(source) {
      const statement = db.prepare(source);
      if (!/FROM conversations/.test(source)) return statement;
      return { get: (...args) => { if (broken) throw new Error('database is locked'); return statement.get(...args); } };
    },
  };
  const warnings = [];
  const grants = createPipelineGrants({ db: wrapped, logger: { warn: (line) => warnings.push(line) } });
  const open = () => db.prepare('SELECT COUNT(*) AS n FROM pipeline_grants WHERE revoked_at IS NULL').get().n;
  const ask = { pipelineId: 'pip-1', conversationId: 'conv-a', action: 'update_pipeline' };

  assert.equal(grants.grantCreator({ pipelineId: 'pip-1', conversationId: 'conv-a' }), true);
  assert.deepEqual(grants.levels('pip-1', 'conv-a'), ['edit']);
  assert.equal(grants.isAllowed(ask), true);
  assert.equal(grants.list('pip-1').length, 1);

  broken = true;
  assert.deepEqual(grants.levels('pip-1', 'conv-a'), []);
  assert.equal(grants.isAllowed(ask), false);
  assert.deepEqual(grants.list('pip-1'), []);
  assert.equal(open(), 1, 'a failed lookup revokes nothing');
  assert.ok(warnings.length >= 3 && warnings.every((line) => /grants are not honoured: its lookup failed: database is locked/.test(line)), JSON.stringify(warnings));

  broken = false;
  assert.deepEqual(grants.levels('pip-1', 'conv-a'), ['edit']);
  assert.equal(grants.isAllowed(ask), true);

  db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run('conv-a');
  assert.equal(grants.isAllowed(ask), false);
  assert.equal(open(), 0, 'an archived session\'s grant is revoked');
  db.prepare('UPDATE conversations SET archived = 0 WHERE id = ?').run('conv-a');
  assert.deepEqual(grants.levels('pip-1', 'conv-a'), []);
});

function grantsWithCard() {
  const db = new Database(':memory:');
  applySchema(db);
  const stamp = '2026-12-01T10:00:00.000Z';
  for (const id of ['conv-a', 'conv-b']) db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, id, stamp, stamp);
  const cards = [];
  const state = { answer: { approved: true, scope: 'session' } };
  const grants = createPipelineGrants({
    db,
    requestApproval: async (request) => { cards.push(request.pipelineGrant); return state.answer; },
  });
  return { db, grants, cards, state };
}

test('the card asks for the narrowest level: run for a run or control, edit for a change', async () => {
  const { grants, cards, state } = grantsWithCard();
  state.answer = { approved: true, scope: 'once' };
  const pipeline = { id: 'pip-1', key: 'chain', scripts: ['render'] };
  for (const action of ['run_pipeline', 'control_run', 'update_pipeline']) {
    const answer = await grants.ensure({ pipeline, action, conversationId: 'conv-a' });
    assert.equal(answer.allowed, true, action);
  }
  assert.deepEqual(cards.map((card) => card.level), ['run', 'run', 'edit']);
  assert.deepEqual(cards[0], { key: 'chain', level: 'run', scripts: ['render'] });
  assert.deepEqual(grants.levels('pip-1', 'conv-a'), [], 'once stores nothing');

  state.answer = { approved: false };
  const no = await grants.ensure({ pipeline, action: 'run_pipeline', conversationId: 'conv-a' });
  assert.equal(no.allowed, false);
  assert.equal(no.error, 'The owner did not allow this session to run and control the pipeline "chain". Go on without it, or ask the user.');
});

test('a run grant covers run_pipeline and control_run, an edit grant every write; the levels read broadest first', async () => {
  const { grants, cards } = grantsWithCard();
  const pipeline = { id: 'pip-1', key: 'chain', scripts: [] };
  const allowed = (conversationId) => ['run_pipeline', 'control_run', 'update_pipeline']
    .map((action) => grants.isAllowed({ pipelineId: 'pip-1', conversationId, action }));

  assert.equal((await grants.ensure({ pipeline, action: 'control_run', conversationId: 'conv-b' })).scope, 'session');
  assert.deepEqual(grants.levels('pip-1', 'conv-b'), ['run']);
  assert.deepEqual(allowed('conv-b'), [true, true, false]);
  assert.equal((await grants.ensure({ pipeline, action: 'run_pipeline', conversationId: 'conv-b' })).asked, false);
  assert.equal(cards.length, 1);

  assert.equal((await grants.ensure({ pipeline, action: 'update_pipeline', conversationId: 'conv-b' })).asked, true);
  assert.equal(cards.at(-1).level, 'edit');
  assert.deepEqual(grants.levels('pip-1', 'conv-b'), ['edit', 'run'], 'run was granted first');
  assert.deepEqual(allowed('conv-b'), [true, true, true]);

  // The creator's edit covers runs and controls with no card.
  grants.grantCreator({ pipelineId: 'pip-1', conversationId: 'conv-a' });
  assert.deepEqual(grants.levels('pip-1', 'conv-a'), ['edit']);
  assert.deepEqual(allowed('conv-a'), [true, true, true]);
  assert.equal(cards.length, 2);
});

test('a resolver is asked for each level that covers the action', () => {
  const { grants } = grantsWithCard();
  const asked = [];
  grants.addResolver((request) => { asked.push([request.action, request.level]); return request.level === 'edit'; });
  assert.equal(grants.isAllowed({ pipelineId: 'pip-1', conversationId: 'conv-a', action: 'run_pipeline' }), true);
  assert.equal(grants.isAllowed({ pipelineId: 'pip-1', conversationId: 'conv-a', action: 'update_pipeline' }), true);
  assert.deepEqual(asked, [['run_pipeline', 'edit'], ['update_pipeline', 'edit']]);

  asked.length = 0;
  const { grants: only } = grantsWithCard();
  only.addResolver((request) => { asked.push([request.action, request.level]); return request.level === 'run'; });
  assert.equal(only.isAllowed({ pipelineId: 'pip-1', conversationId: 'conv-a', action: 'control_run' }), true);
  assert.equal(only.isAllowed({ pipelineId: 'pip-1', conversationId: 'conv-a', action: 'update_pipeline' }), false);
  assert.deepEqual(asked, [['control_run', 'edit'], ['control_run', 'run'], ['update_pipeline', 'edit']]);
});

test('the card lists a relay_hold gate with a busy_command beside the script segments: it runs a command too', async () => {
  const { pipelineScriptSegments } = await import('./pipeline-grants.mjs');
  const segments = {
    hold: { type: 'relay_hold', busy_command: ['python3', 'busy.py'] },
    plain: { type: 'relay_hold' },
    render: { type: 'script' },
    reboot: { type: 'relay_reboot' },
    write: { type: 'agent' },
  };
  assert.deepEqual(pipelineScriptSegments({ segments }), ['hold', 'render']);
});

test('a bot press on the grant\'s card: "Allow for this session" stores the session\'s grant, "Allow once" none, "No" refuses', async () => {
  const lead = 'conv-fixture-lead';
  const pipeline = { id: 'pip-1', key: 'chain', scripts: [] };
  const pressed = async (label, action = 'run_pipeline') => {
    const harness = createBotPressHarness({ press: pressLabel(label) });
    const grants = createPipelineGrants({ db: harness.db, requestApproval: harness.requestApproval });
    const answer = await grants.ensure({ pipeline, action, conversationId: lead, callerContext: harness.callerContext(), relay: BOT_PRESS_RELAY });
    assert.equal(harness.cards()[0].answer, label);
    assert.deepEqual(harness.toasts, [`Answered: ${label}`]);
    return { answer, grants };
  };

  const once = await pressed(PIPELINE_GRANT_ANSWERS.once);
  assert.equal(once.answer.allowed, true);
  assert.deepEqual(once.grants.levels('pip-1', lead), [], 'once stores nothing');

  const session = await pressed(PIPELINE_GRANT_ANSWERS.session);
  assert.equal(session.answer.allowed, true);
  assert.equal(session.answer.scope, 'session');
  assert.deepEqual(session.grants.levels('pip-1', lead), ['run'], 'the level asked for, no wider');
  assert.equal(session.grants.isAllowed({ pipelineId: 'pip-1', conversationId: lead, action: 'update_pipeline' }), false);

  const no = await pressed(PIPELINE_GRANT_ANSWERS.no, 'update_pipeline');
  assert.equal(no.answer.allowed, false);
  assert.deepEqual(no.grants.levels('pip-1', lead), []);
});
