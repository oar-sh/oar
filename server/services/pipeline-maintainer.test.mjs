import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { migratePipelineMaintainer } from '../migrations/0081-pipeline-maintainer.mjs';
import { createPipelineGrants } from './pipeline-grants.mjs';
import {
  MAINTAINER_TEXT_MAX,
  MAINTAINER_WAITING_TEXT,
  PIPELINE_MAINTAINER_SYSTEM,
  createPipelineMaintainer,
  maintainerIdentity,
  maintainerIdentityHash,
} from './pipeline-maintainer.mjs';
import { PIPELINE_ERRORS, createPipelineService } from './pipeline-service.mjs';

const SELF = 'relay-a';
const OWNER = { kind: 'person' };
const agent = (conversationId = 'conv-saver', relayId = SELF) => ({ kind: 'agent', relayId, conversationId });
const STAMP = '2026-12-20T08:00:00.000Z';

function pipelineText({ maintainer = null, title = 'Demo', executor = null } = {}) {
  const out = ['---', 'pipeline: demo', `title: ${title}`, 'version: 1'];
  if (executor) out.push('executor:', ...executor.map((line) => `  ${line}`));
  if (maintainer) out.push('maintainer:', ...maintainer.map((line) => `  ${line}`));
  out.push('segments:', '  design:', '    type: agent', '---', '', '## design', '', 'Draw it.', '');
  return out.join('\n');
}

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  migratePipelineMaintainer(db);
  for (const id of ['conv-saver', 'conv-maint', 'conv-maint-2', 'conv-other']) {
    db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, id, STAMP, STAMP);
  }
  let clock = Date.parse(STAMP);
  const now = () => (clock += 1000);
  const raised = [];
  const withdrawn = [];
  let serial = 0;
  const cards = {
    raise: (card) => {
      const id = `ask_${String(serial += 1).padStart(3, '0')}`;
      raised.push({ id, ...card });
      return id;
    },
    withdraw: (id) => withdrawn.push(id),
  };
  const liveConversationId = (id) => {
    let current = id;
    for (let hop = 0; hop < 20; hop += 1) {
      const next = db.prepare('SELECT compacted_into FROM conversations WHERE id = ?').get(current)?.compacted_into;
      if (!next) break;
      current = next;
    }
    return current;
  };
  const maintainer = createPipelineMaintainer({ db, selfRelayId: () => SELF, cards, liveConversationId, now, logger: { warn() {} } });
  const service = createPipelineService({ db, selfRelayId: SELF, now, maintainer, logger: { warn() {} } });
  const grants = createPipelineGrants({ db, logger: { warn() {} } });
  grants.addResolver(maintainer.resolver);
  const allow = (id) => {
    const raw = db.prepare('SELECT maintainer_allow_json AS a FROM pipelines WHERE id = ?').get(id)?.a;
    return raw ? JSON.parse(raw) : null;
  };
  const rows = (id) => db.prepare(`SELECT conversation_id, settings_hash, retired_at FROM pipeline_sessions WHERE pipeline_id = ? AND role = 'maintainer' ORDER BY rowid`).all(id);
  const may = (pipelineId, conversationId, action = 'update_pipeline') => grants.isAllowed({ pipelineId, conversationId, action });
  const answer = (card, choice) => maintainer.answerCard({ id: card.id, system: PIPELINE_MAINTAINER_SYSTEM, status: 'answered', choice });
  return { db, service, maintainer, grants, raised, withdrawn, allow, rows, may, answer };
}

const PERMANENT = ['kind: permanent', 'session: conv-maint'];

test('the identity hash covers kind, relay, provider, model, mode, tools, cwd and a permanent session id; effort and the thresholds do not', () => {
  const base = { maintainer: { kind: 'permanent', session: 'conv-maint', provider: 'claude', model: 'opus', cwd: 'work', tools: true } };
  const hash = maintainerIdentityHash(base);
  assert.match(hash, /^[0-9a-f]{64}$/);
  const changed = (edit) => {
    const model = structuredClone(base);
    edit(model.maintainer);
    return maintainerIdentityHash(model);
  };
  for (const [name, edit] of [
    ['kind', (m) => { m.kind = 'spawned'; }],
    ['relay', (m) => { m.relay = 'peer-a'; }],
    ['provider', (m) => { m.provider = 'github'; }],
    ['model', (m) => { m.model = 'sonnet'; }],
    ['mode', (m) => { m.mode = 'plan'; }],
    ['tools', (m) => { m.tools = false; }],
    ['cwd', (m) => { m.cwd = 'elsewhere'; }],
    ['session', (m) => { m.session = 'conv-maint-2'; }],
  ]) assert.notEqual(changed(edit), hash, name);
  for (const [name, edit] of [
    ['on', (m) => { m.on = ['held']; }],
    ['stalled_minutes', (m) => { m.stalled_minutes = 90; }],
    ['give_up_minutes', (m) => { m.give_up_minutes = 120; }],
    ['max_cases_per_run', (m) => { m.max_cases_per_run = 1; }],
    ['effort', (m) => { m.effort = 'high'; }],
    ['title', (m) => { m.title = 'Fixer'; }],
    ['this relay by another name', (m) => { m.relay = '@self'; }],
  ]) assert.equal(changed(edit), hash, name);
  // A spawned maintainer's session key is no identity; the pipeline's executor never is.
  assert.equal(maintainerIdentityHash({ maintainer: { session: 'a' } }), maintainerIdentityHash({ maintainer: { session: 'b' } }));
  assert.equal(maintainerIdentityHash({ executor: { model: 'x' }, maintainer: {} }), maintainerIdentityHash({ maintainer: {} }));
  assert.equal(maintainerIdentityHash({ pipeline: 'demo' }), null);
  assert.deepEqual(maintainerIdentity({ maintainer: {} }), { kind: 'spawned', relay: 'this', provider: null, model: null, mode: null, tools: true, cwd: null, session: null });
});

test('the owner\'s own save allows the maintainer at once: no card, a permanent maintainer\'s row written, edit and run on that pipeline only', () => {
  const t = setup();
  const made = t.service.create(OWNER, { maintainerAllow: true, text: pipelineText({ maintainer: PERMANENT }) });
  assert.equal(t.raised.length, 0);
  const model = t.service.read('demo').model;
  assert.equal(t.allow(made.pipelineId).hash, maintainerIdentityHash(model));
  assert.deepEqual(t.allow(made.pipelineId).by, { kind: 'person' });
  assert.deepEqual(t.service.read('demo').maintainer, { kind: 'permanent', session: 'conv-maint', state: 'allowed' });
  assert.deepEqual(t.rows(made.pipelineId).map((row) => [row.conversation_id, row.retired_at]), [['conv-maint', null]]);
  assert.equal(t.may(made.pipelineId, 'conv-maint', 'update_pipeline'), true);
  assert.equal(t.may(made.pipelineId, 'conv-maint', 'run_pipeline'), true);
  assert.equal(t.may(made.pipelineId, 'conv-other'), false);
  // Another pipeline: none.
  const other = t.service.create(OWNER, { maintainerAllow: true, text: pipelineText().replace('pipeline: demo', 'pipeline: other') });
  assert.equal(t.may(other.pipelineId, 'conv-maint'), false);
});

test('an agent\'s save that names a maintainer is kept and waits for the owner\'s Allow on a card in the saving session', () => {
  const t = setup();
  const made = t.service.create(OWNER, { maintainerAllow: true, text: pipelineText() });
  const saved = t.service.update(agent(), 'demo', { text: pipelineText({ maintainer: PERMANENT }), version: made.version });
  // The revision stays.
  assert.equal(saved.version, 2);
  assert.equal(t.service.read('demo').model.maintainer.session, 'conv-maint');
  assert.equal(t.raised.length, 1);
  assert.equal(t.raised[0].system, PIPELINE_MAINTAINER_SYSTEM);
  assert.equal(t.raised[0].conversationId, 'conv-saver');
  assert.equal(t.raised[0].pipelineId, made.pipelineId);
  assert.deepEqual(t.raised[0].options, ['Allow', 'Deny']);
  assert.match(t.raised[0].detail, /kind permanent, session conv-maint/);
  assert.deepEqual(t.service.read('demo').maintainer, { kind: 'permanent', session: 'conv-maint', state: 'waiting', message: MAINTAINER_WAITING_TEXT });
  assert.equal(t.allow(made.pipelineId).hash, undefined);
  assert.equal(t.allow(made.pipelineId).pending.cardId, t.raised[0].id);
  // No rights and no row until the owner allows.
  assert.equal(t.may(made.pipelineId, 'conv-maint'), false);
  assert.deepEqual(t.rows(made.pipelineId), []);

  assert.equal(t.answer(t.raised[0], 'Allow'), true);
  assert.equal(t.service.read('demo').maintainer.state, 'allowed');
  assert.equal(t.allow(made.pipelineId).pending, undefined);
  assert.equal(t.allow(made.pipelineId).by.kind, 'person');
  assert.equal(t.may(made.pipelineId, 'conv-maint'), true);
  assert.equal(t.may(made.pipelineId, 'conv-saver'), false);
});

test('a threshold change keeps the Allow; an identity change by an agent needs a new one and ends the old rights', () => {
  const t = setup();
  const made = t.service.create(OWNER, { maintainerAllow: true, text: pipelineText({ maintainer: PERMANENT }) });
  let version = made.version;
  const save = (who, maintainer) => { version = t.service.update(who, 'demo', { text: pipelineText({ maintainer }), version }).version; };
  save(agent(), [...PERMANENT, 'stalled_minutes: 90', 'give_up_minutes: 120', 'max_cases_per_run: 1', 'on: [held]']);
  assert.equal(t.raised.length, 0);
  assert.equal(t.service.read('demo').maintainer.state, 'allowed');
  assert.equal(t.may(made.pipelineId, 'conv-maint'), true);

  save(agent(), ['kind: permanent', 'session: conv-maint-2']);
  assert.equal(t.raised.length, 1);
  assert.equal(t.service.read('demo').maintainer.state, 'waiting');
  assert.equal(t.may(made.pipelineId, 'conv-maint'), false, 'the old maintainer lost its rights');
  assert.equal(t.may(made.pipelineId, 'conv-maint-2'), false, 'the new one has none yet');
  assert.ok(t.rows(made.pipelineId).every((row) => row.retired_at), 'the old row is retired');

  // Changed again before the owner answered: the first card is withdrawn and a new one asks.
  save(agent(), ['kind: permanent', 'session: conv-other']);
  assert.deepEqual(t.withdrawn, [t.raised[0].id]);
  assert.equal(t.raised.length, 2);
  // The stale card's Allow does nothing.
  assert.equal(t.answer(t.raised[0], 'Allow'), true);
  assert.equal(t.may(made.pipelineId, 'conv-maint-2'), false);
  assert.equal(t.service.read('demo').maintainer.state, 'waiting');

  // Back to the allowed identity: nothing to ask, the open card withdrawn, the rights back.
  save(agent(), PERMANENT);
  assert.deepEqual(t.withdrawn, [t.raised[0].id, t.raised[1].id]);
  assert.equal(t.raised.length, 2);
  assert.equal(t.service.read('demo').maintainer.state, 'allowed');
  assert.equal(t.may(made.pipelineId, 'conv-maint'), true);
});

test('Deny keeps the maintainer without rights; the owner\'s own save of it allows it and drops the card', () => {
  const t = setup();
  const made = t.service.create(agent(), { text: pipelineText({ maintainer: PERMANENT }) });
  assert.equal(t.raised.length, 1, 'an agent\'s new pipeline with a maintainer asks too');
  t.answer(t.raised[0], 'Deny');
  assert.equal(t.service.read('demo').maintainer.state, 'denied');
  assert.equal(t.may(made.pipelineId, 'conv-maint'), false);
  t.service.update(OWNER, 'demo', { maintainerAllow: true, text: pipelineText({ maintainer: PERMANENT, title: 'Demo 2' }) });
  assert.equal(t.service.read('demo').maintainer.state, 'allowed');
  assert.equal(t.may(made.pipelineId, 'conv-maint'), true);

  // While a card is open, the owner's save withdraws it.
  t.service.update(agent(), 'demo', { text: pipelineText({ maintainer: ['kind: permanent', 'session: conv-other'] }) });
  const open = t.raised.at(-1);
  t.service.update(OWNER, 'demo', { maintainerAllow: true, text: pipelineText({ maintainer: ['kind: permanent', 'session: conv-other'], title: 'Demo 3' }) });
  assert.equal(t.withdrawn.at(-1), open.id);
  assert.equal(t.may(made.pipelineId, 'conv-other'), true);
  assert.equal(t.may(made.pipelineId, 'conv-maint'), false);
});

test('a save from a paired relay\'s agent puts the card in the Inbox; a maintainer with problems asks nothing', () => {
  const t = setup();
  t.service.create(OWNER, { maintainerAllow: true, text: pipelineText() });
  // The paired relay's conversation id is one this relay has too: still the Inbox, never that session.
  t.service.update(agent('conv-saver', 'relay-b'), 'demo', { text: pipelineText({ maintainer: PERMANENT }) });
  assert.equal(t.raised.length, 1);
  assert.equal(t.raised[0].conversationId, '');
  // The maintainer runs a segment: a problem (a draft keeps it), no card.
  t.service.update(agent(), 'demo', {
    text: pipelineText({ maintainer: ['kind: permanent', 'session: conv-x'], executor: ['kind: permanent', 'session: conv-x'] }),
  });
  assert.equal(t.raised.length, 1);
  assert.deepEqual(t.withdrawn, [t.raised[0].id]);
  assert.equal(t.service.read('demo').maintainer.state, 'invalid');
});

test('a maintainer the file no longer names drops the Allow and its row; naming it again asks again', () => {
  const t = setup();
  const made = t.service.create(OWNER, { maintainerAllow: true, text: pipelineText({ maintainer: PERMANENT }) });
  t.service.update(agent(), 'demo', { text: pipelineText() });
  assert.equal(t.allow(made.pipelineId), null);
  assert.equal(t.service.read('demo').maintainer, undefined);
  assert.equal(t.may(made.pipelineId, 'conv-maint'), false);
  assert.ok(t.rows(made.pipelineId).every((row) => row.retired_at));
  t.service.update(agent(), 'demo', { text: pipelineText({ maintainer: PERMANENT }) });
  assert.equal(t.raised.length, 1);
  assert.equal(t.may(made.pipelineId, 'conv-maint'), false);
});

test('rights: a retired row has none, the row that replaces it has them at once, compaction is followed, an archived session has none', () => {
  const t = setup();
  const made = t.service.create(OWNER, { maintainerAllow: true, text: pipelineText({ maintainer: ['kind: spawned'] }) });
  const hash = t.allow(made.pipelineId).hash;
  // A spawned maintainer gets its row with its first case; none yet, so no rights.
  assert.deepEqual(t.rows(made.pipelineId), []);
  assert.equal(t.may(made.pipelineId, 'conv-maint'), false);
  const insert = (id, conversationId, settingsHash = hash) => t.db.prepare(`INSERT INTO pipeline_sessions (id, pipeline_id, role, run_id, item_key, relay, conversation_id, settings_hash, decision_only, created_at)
    VALUES (?, ?, 'maintainer', '', '', ?, ?, ?, 0, ?)`).run(id, made.pipelineId, SELF, conversationId, settingsHash, STAMP);
  insert('pses_1', 'conv-maint');
  assert.equal(t.may(made.pipelineId, 'conv-maint'), true);
  // Rotation: the old row retired, the new one has the rights at once.
  t.db.prepare('UPDATE pipeline_sessions SET retired_at = ? WHERE id = ?').run(STAMP, 'pses_1');
  assert.equal(t.may(made.pipelineId, 'conv-maint'), false);
  insert('pses_2', 'conv-maint-2');
  assert.equal(t.may(made.pipelineId, 'conv-maint-2'), true);
  // Compacted: the new conversation holds them, the old one not.
  t.db.prepare('UPDATE conversations SET compacted_into = ? WHERE id = ?').run('conv-other', 'conv-maint-2');
  assert.equal(t.may(made.pipelineId, 'conv-other'), true);
  assert.equal(t.may(made.pipelineId, 'conv-maint-2'), false);
  t.db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run('conv-other');
  assert.equal(t.may(made.pipelineId, 'conv-other'), false);
  t.db.prepare('UPDATE conversations SET archived = 0 WHERE id = ?').run('conv-other');
  // A row of another identity than the allowed one has none.
  t.db.prepare('UPDATE pipeline_sessions SET retired_at = ? WHERE id = ?').run(STAMP, 'pses_2');
  insert('pses_3', 'conv-other', 'f'.repeat(64));
  assert.equal(t.may(made.pipelineId, 'conv-other'), false);
  // A deleted pipeline: none.
  t.db.prepare('UPDATE pipeline_sessions SET retired_at = ? WHERE id = ?').run(STAMP, 'pses_3');
  insert('pses_4', 'conv-other');
  assert.equal(t.may(made.pipelineId, 'conv-other'), true);
  t.service.remove(OWNER, 'demo');
  assert.equal(t.may(made.pipelineId, 'conv-other'), false);
  // Levels other than edit and run are never the resolver's.
  assert.equal(t.maintainer.resolver({ pipelineId: made.pipelineId, conversationId: 'conv-other', level: 'admin' }), false);
});

test('a closed card (its session archived) leaves the Allow pending without a card; the next agent save asks again', () => {
  const t = setup();
  t.service.create(OWNER, { maintainerAllow: true, text: pipelineText() });
  t.service.update(agent(), 'demo', { text: pipelineText({ maintainer: PERMANENT }) });
  assert.equal(t.maintainer.cardClosed({ id: t.raised[0].id, system: PIPELINE_MAINTAINER_SYSTEM }), true);
  assert.equal(t.service.read('demo').maintainer.state, 'waiting');
  t.service.update(agent(), 'demo', { text: pipelineText({ maintainer: [...PERMANENT, 'model: opus'] }) });
  assert.equal(t.raised.length, 2);
  // Cards of other systems are not the maintainer's.
  assert.equal(t.maintainer.answerCard({ id: 'ask_x', system: 'pipeline_hold', status: 'answered', choice: 'Allow' }), false);
  assert.equal(t.maintainer.cardClosed({ id: 'ask_x', system: 'pipeline_gate' }), false);
});

test('a save the relay makes for the owner allows nothing: a raised limit keeps a Deny, a waiting card and an Allow as they are', () => {
  const t = setup();
  const made = t.service.create(agent(), { text: pipelineText({ maintainer: PERMANENT }) });
  t.answer(t.raised[0], 'Deny');
  const denied = t.allow(made.pipelineId);
  // As pipeline-image-hold.mjs raiseLimit writes: a person's save of the whole model, without the owner's flag.
  const raise = () => {
    const head = t.service.read('demo');
    t.service.update(OWNER, 'demo', { model: { ...head.model, title: `${head.model.title}+` }, version: head.version });
  };
  raise();
  assert.equal(t.service.read('demo').maintainer.state, 'denied');
  assert.deepEqual(t.allow(made.pipelineId), denied);
  assert.equal(t.may(made.pipelineId, 'conv-maint'), false);
  assert.equal(t.raised.length, 1, 'no new card');
  assert.deepEqual(t.rows(made.pipelineId), []);

  // A waiting card stays open and pending.
  t.service.update(agent(), 'demo', { text: pipelineText({ maintainer: ['kind: permanent', 'session: conv-other'] }) });
  const waiting = t.allow(made.pipelineId);
  assert.ok(waiting.pending.cardId);
  raise();
  assert.deepEqual(t.allow(made.pipelineId), waiting);
  assert.equal(t.service.read('demo').maintainer.state, 'waiting');
  assert.deepEqual(t.withdrawn, []);
  assert.equal(t.may(made.pipelineId, 'conv-other'), false);

  // An allowed one stays allowed.
  t.answer(t.raised.at(-1), 'Allow');
  const allowed = t.allow(made.pipelineId);
  raise();
  assert.deepEqual(t.allow(made.pipelineId), allowed);
  assert.equal(t.may(made.pipelineId, 'conv-other'), true);
});

test('the owner\'s revert to a revision with another maintainer asks on a card in the Inbox and allows nothing; the owner\'s direct save allows', () => {
  const t = setup();
  const made = t.service.create(OWNER, { maintainerAllow: true, text: pipelineText({ maintainer: PERMANENT }) });
  t.service.update(OWNER, 'demo', { maintainerAllow: true, text: pipelineText({ maintainer: ['kind: permanent', 'session: conv-other'] }) });
  assert.equal(t.may(made.pipelineId, 'conv-other'), true);
  t.service.revert(OWNER, 'demo', { rev: 1 });
  assert.equal(t.service.read('demo').model.maintainer.session, 'conv-maint');
  assert.equal(t.raised.length, 1);
  assert.equal(t.raised[0].conversationId, '', 'a person\'s save has no session: the Inbox');
  assert.equal(t.service.read('demo').maintainer.state, 'waiting');
  assert.equal(t.may(made.pipelineId, 'conv-maint'), false);
  assert.equal(t.may(made.pipelineId, 'conv-other'), false, 'the old identity\'s rights end');
  assert.equal(t.allow(made.pipelineId).by.kind, 'person');
  assert.equal(t.allow(made.pipelineId).pending.by.kind, 'person');
  // The owner's direct save of that text allows it and withdraws the card.
  t.service.update(OWNER, 'demo', { maintainerAllow: true, text: pipelineText({ maintainer: PERMANENT, title: 'Demo 2' }) });
  assert.equal(t.service.read('demo').maintainer.state, 'allowed');
  assert.deepEqual(t.withdrawn, [t.raised[0].id]);
  assert.equal(t.may(made.pipelineId, 'conv-maint'), true);
  // A revert to a revision with the allowed maintainer keeps the Allow.
  t.service.revert(OWNER, 'demo', { rev: 1 });
  assert.equal(t.raised.length, 1);
  assert.equal(t.may(made.pipelineId, 'conv-maint'), true);
});

test('a Deny sticks: an agent\'s save that keeps the identity asks nothing; a new identity asks again', () => {
  const t = setup();
  const made = t.service.create(agent(), { text: pipelineText({ maintainer: PERMANENT }) });
  t.answer(t.raised[0], 'Deny');
  t.service.update(agent(), 'demo', { text: pipelineText({ maintainer: [...PERMANENT, 'stalled_minutes: 90', 'effort: high'], title: 'Demo 2' }) });
  assert.equal(t.raised.length, 1, 'no new card for the same identity');
  assert.equal(t.service.read('demo').maintainer.state, 'denied');
  assert.equal(t.may(made.pipelineId, 'conv-maint'), false);
  t.service.update(agent(), 'demo', { text: pipelineText({ maintainer: ['kind: permanent', 'session: conv-maint-2'] }) });
  assert.equal(t.raised.length, 2);
  assert.equal(t.service.read('demo').maintainer.state, 'waiting');
});

test('a Deny outlives a save with problems: the same identity saved clean again asks nothing and stays denied', () => {
  const t = setup();
  const made = t.service.create(agent(), { text: pipelineText({ maintainer: PERMANENT }) });
  t.answer(t.raised[0], 'Deny');
  t.service.update(agent(), 'demo', { text: pipelineText({ maintainer: PERMANENT, executor: PERMANENT }) });
  assert.equal(t.service.read('demo').maintainer.state, 'invalid');
  t.service.update(agent(), 'demo', { text: pipelineText({ maintainer: PERMANENT, title: 'Demo 3' }) });
  assert.equal(t.raised.length, 1, 'no new card for the denied identity');
  assert.equal(t.service.read('demo').maintainer.state, 'denied');
  assert.equal(t.may(made.pipelineId, 'conv-maint'), false);
});

test('a dismissed card counts as no: the maintainer stays without rights until the identity changes or the owner saves it', () => {
  const t = setup();
  const made = t.service.create(agent(), { text: pipelineText({ maintainer: PERMANENT }) });
  assert.equal(t.maintainer.answerCard({ id: t.raised[0].id, system: PIPELINE_MAINTAINER_SYSTEM, status: 'dismissed', choice: 'Allow' }), true);
  assert.equal(t.service.read('demo').maintainer.state, 'denied');
  assert.equal(t.allow(made.pipelineId).hash, undefined);
  assert.equal(t.may(made.pipelineId, 'conv-maint'), false);
  assert.deepEqual(t.rows(made.pipelineId), []);
  // The dismissed card answers nothing a second time.
  assert.equal(t.answer(t.raised[0], 'Allow'), true);
  assert.equal(t.may(made.pipelineId, 'conv-maint'), false);
});

test('a mode change is a new identity and asks again; an effort-only change keeps the Allow', () => {
  const t = setup();
  const made = t.service.create(OWNER, { maintainerAllow: true, text: pipelineText({ maintainer: [...PERMANENT, 'mode: agent'] }) });
  t.service.update(agent(), 'demo', { text: pipelineText({ maintainer: [...PERMANENT, 'mode: agent', 'effort: high'] }) });
  assert.equal(t.raised.length, 0);
  assert.equal(t.may(made.pipelineId, 'conv-maint'), true);
  t.service.update(agent(), 'demo', { text: pipelineText({ maintainer: [...PERMANENT, 'mode: autopilot', 'effort: high'] }) });
  assert.equal(t.raised.length, 1);
  assert.match(t.raised[0].detail, /mode autopilot/);
  assert.equal(t.service.read('demo').maintainer.state, 'waiting');
  assert.equal(t.may(made.pipelineId, 'conv-maint'), false);
});

test('cases: one open per step, give_up_at fixed at open, closed with a clipped note and recommendation, listed by run', () => {
  const t = setup();
  const one = t.maintainer.openCase({ pipelineId: 'ppl_1', runId: 'run_1', stepId: 'stp_1', reason: 'held', conversationId: 'conv-maint', giveUpMinutes: 60 });
  assert.equal(one.state, 'open');
  assert.equal(Date.parse(one.giveUpAt) - Date.parse(one.openedAt), 60 * 60_000);
  assert.equal(t.maintainer.openCase({ pipelineId: 'ppl_1', runId: 'run_1', stepId: 'stp_1', reason: 'stalled' }), null, 'one open case per step');
  assert.equal(t.maintainer.openCaseOfStep('stp_1').id, one.id);
  const two = t.maintainer.openCase({ pipelineId: 'ppl_1', runId: 'run_1', stepId: 'stp_2', reason: 'stalled', giveUpMinutes: 10 });
  assert.equal(Date.parse(two.giveUpAt) - Date.parse(two.openedAt), 10 * 60_000);
  assert.equal(t.maintainer.closeCase(one.id, { state: 'gave_up', note: 'x'.repeat(MAINTAINER_TEXT_MAX + 50), recommendation: 'Stop run' }), true);
  assert.equal(t.maintainer.closeCase(one.id, { state: 'fixed' }), false, 'a closed case stays closed');
  const closed = t.maintainer.caseById(one.id);
  assert.equal(closed.state, 'gave_up');
  assert.equal(closed.note.length, MAINTAINER_TEXT_MAX);
  assert.equal(closed.recommendation, 'Stop run');
  assert.ok(closed.closedAt);
  // The step is free for a new case; the run lists all of them in order.
  const three = t.maintainer.openCase({ pipelineId: 'ppl_1', runId: 'run_1', stepId: 'stp_1', reason: 'held' });
  assert.deepEqual(t.maintainer.casesOfRun('run_1').map((row) => [row.id, row.state]), [[one.id, 'gave_up'], [two.id, 'open'], [three.id, 'open']]);
  assert.throws(() => t.maintainer.openCase({ pipelineId: 'ppl_1', runId: 'run_1', stepId: 'stp_9', reason: 'paused' }), /one of held, stalled, gate, not paused/);
  assert.throws(() => t.maintainer.closeCase(two.id, { state: 'closed' }), /fixed, gave_up, timed_out or owner/);
});

test('maintainer_gate: an active pipeline with one needs its maintainer named and allowed; a draft may wait; the owner\'s save allows in the same save', () => {
  const t = setup();
  const gated = ({ key = 'demo', maintainer = null } = {}) => ['---', `pipeline: ${key}`, 'version: 1',
    ...(maintainer ? ['maintainer:', ...maintainer.map((line) => `  ${line}`)] : []),
    'segments:', '  design:', '    type: agent', '    outputs: [{ name: board, type: text }]',
    '  gate:', '    type: maintainer_gate', '    inputs: { board: design.board }', '    options: [approve, redo]', '---', ''].join('\n');
  // No maintainer named: a draft keeps the problem, active is refused.
  const made = t.service.create(OWNER, { text: gated() });
  assert.ok(t.service.read('demo').problems.some((problem) => problem.code === 'maintainer_gate_unnamed'));
  assert.throws(() => t.service.update(OWNER, 'demo', { text: gated(), state: 'active', version: made.version }), (error) => error.code === PIPELINE_ERRORS.unusable && /maintainer_gate/.test(error.message));
  // An agent names one: kept as a draft, waiting; active is refused until the owner allows, and nothing is saved.
  const named = t.service.update(agent(), 'demo', { text: gated({ maintainer: PERMANENT }), version: made.version });
  assert.equal(t.service.read('demo').maintainer.state, 'waiting');
  assert.throws(() => t.service.update(agent(), 'demo', { text: gated({ maintainer: PERMANENT }), state: 'active', version: named.version }),
    (error) => error.code === PIPELINE_ERRORS.unusable && /maintainer_gate gate needs its maintainer allowed \(maintainer waiting/.test(error.message));
  assert.equal(t.service.read('demo').version, named.version);
  assert.equal(t.service.read('demo').state, 'draft');
  assert.equal(t.answer(t.raised[0], 'Allow'), true);
  assert.equal(t.service.update(agent(), 'demo', { text: gated({ maintainer: PERMANENT }), state: 'active', version: named.version }).version, named.version + 1);
  assert.equal(t.service.read('demo').state, 'active');
  // The owner's own save allows and makes it active at once.
  t.service.create(OWNER, { maintainerAllow: true, state: 'active', text: gated({ key: 'other', maintainer: PERMANENT }) });
  assert.equal(t.service.read('other').state, 'active');
  assert.equal(t.service.read('other').maintainer.state, 'allowed');
  // The relay's save for the owner (no Allow) of a new pipeline is refused active.
  assert.throws(() => t.service.create(OWNER, { state: 'active', text: gated({ key: 'third', maintainer: PERMANENT }) }), (error) => error.code === PIPELINE_ERRORS.unusable);
  assert.equal(t.service.list().some((row) => row.key === 'third'), false);
});
