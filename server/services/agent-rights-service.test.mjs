import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  AGENT_RIGHTS,
  AGENT_RIGHT_ANSWERS,
  AGENT_RIGHTS_IN_SETTINGS,
  REMOTE_RELAY_ERROR_CODES as CODES,
} from '../../shared/remote-relay-contract.mjs';
import { applySchema } from '../db-schema.mjs';
import { createRemoteRelayRepository } from '../repositories/remote-relay-repository.mjs';
import { ONCE_TICKET_TTL_MS, agentRightGrantKey, createAgentRightsService } from './agent-rights-service.mjs';
import { BOT_PRESS_RELAY, BOT_PRESS_T0, createBotPressHarness, pressLabel } from './telegram-bot-press-test-harness.mjs';

const T0 = '2026-11-20T10:00:00.000Z';
const RELAY = Object.freeze({ id: 'rr_a', name: 'relay A' });

/**
 * A service on a real unlocks table. `answers`: what each card resolves to,
 * in order (a function gets the request). `conversations`: id → { title,
 * archived }; an id not listed is gone.
 */
function setup({ answers = [], conversations = { 'c-1': { title: 'Lead' }, 'c-2': { title: 'Worker' } }, levels = {} } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const repository = createRemoteRelayRepository(db);
  let stored = JSON.stringify(levels);
  const asked = [];
  let changes = 0;
  const queue = [...answers];
  const service = createAgentRightsService({
    readLevels: () => JSON.parse(stored),
    writeLevels: (value) => { stored = JSON.stringify(value); },
    repository,
    describeConversation: (id) => {
      const row = conversations[id];
      return row ? { live: !row.archived, title: row.title } : null;
    },
    requestApproval: async (request) => {
      asked.push(request);
      const next = queue.shift();
      return typeof next === 'function' ? next(request) : next;
    },
    onChange: () => { changes += 1; },
    now: () => new Date(T0),
  });
  return { db, repository, service, asked, conversations, levels: () => JSON.parse(stored), changes: () => changes };
}

const CALLER = Object.freeze({ conversationId: 'c-1', processingRowId: 'q-1' });

function ensure(service, right = 'groups', conversationId = 'c-1', extra = {}) {
  return service.ensureRight({ right, conversationId, callerContext: CALLER, relay: RELAY, detail: 'group "Docs"', ...extra });
}

// ─── Each level × each answer ────────────────────────────────────────────────

for (const right of ['groups', 'milestones']) {
  test(`${right}: level "ask" asks, and each answer does what it says`, async () => {
    const once = setup({ answers: [{ approved: true, scope: 'once' }, { approved: true, scope: 'once' }] });
    assert.deepEqual(await ensure(once.service, right), { allowed: true, asked: true, scope: 'once' });
    assert.equal(once.asked.length, 1);
    assert.deepEqual(once.asked[0].agentRight, { right, detail: 'group "Docs"' });
    assert.equal(once.asked[0].relay, RELAY);
    assert.equal(once.asked[0].callerContext, CALLER);
    assert.equal(once.service.isAllowed({ right, conversationId: 'c-1' }), false, 'once grants nothing');
    await ensure(once.service, right);
    assert.equal(once.asked.length, 2, 'the next call asks again');

    const session = setup({ answers: [{ approved: true, scope: 'session' }] });
    assert.deepEqual(await ensure(session.service, right), { allowed: true, asked: true, scope: 'session' });
    assert.equal(session.repository.hasUnlock('c-1', `right:${right}`), true, 'recorded under right:<id>');
    assert.equal(session.service.isAllowed({ right, conversationId: 'c-1' }), true);
    assert.equal(session.service.isAllowed({ right, conversationId: 'c-2' }), false, 'for that session only');
    assert.equal(session.levels()[right], undefined, 'the level stays');
    assert.deepEqual(await ensure(session.service, right), { allowed: true, asked: false, scope: 'session' });
    assert.equal(session.asked.length, 1, 'honoured without a card');

    const always = setup({ answers: [{ approved: true, scope: 'always' }] });
    assert.deepEqual(await ensure(always.service, right), { allowed: true, asked: true, scope: 'always' });
    assert.equal(always.service.levelOf(right), 'always');
    assert.deepEqual(await ensure(always.service, right, 'c-2'), { allowed: true, asked: false, scope: 'always' });
    assert.equal(always.asked.length, 1, 'every session, no card');
    assert.equal(always.repository.listUnlocksByPrefix('right:').length, 0, 'no grant rows for always');

    for (const [label, decision] of [
      ['No', { approved: false }],
      ['timeout', { approved: false, error: 'The approval question timed out without an answer.' }],
      ['cancel', { approved: false, error: 'The approval question was cancelled (the turn ended).' }],
    ]) {
      const refused = setup({ answers: [decision] });
      const result = await ensure(refused.service, right);
      assert.equal(result.allowed, false, label);
      assert.equal(result.code, CODES.agentRightRequired, label);
      assert.equal(refused.service.isAllowed({ right, conversationId: 'c-1' }), false, label);
      assert.equal(refused.service.levelOf(right), 'ask', label);
      if (decision.error) assert.ok(result.error.startsWith(decision.error), label);
      else assert.match(result.error, /The owner did not allow this agent to /);
    }
  });

  test(`${right}: level "always" allows every answer-less call without a card`, async () => {
    const { service, asked } = setup({ levels: { [right]: 'always' } });
    assert.equal(service.levelOf(right), 'always');
    assert.equal(service.isAllowed({ right, conversationId: 'c-1' }), true);
    assert.deepEqual(await ensure(service, right), { allowed: true, asked: false, scope: 'always' });
    assert.equal(asked.length, 0);
    // Without a turn too: nothing needs asking.
    assert.deepEqual(await ensure(service, right, 'c-1', { callerContext: null }), { allowed: true, asked: false, scope: 'always' });
  });
}

test('levels: unknown values read as ask; setLevel takes known rights and levels only', () => {
  const { service, levels, changes } = setup({ levels: { groups: 'sometimes', nope: 'always' } });
  for (const right of AGENT_RIGHTS) assert.equal(service.levelOf(right), 'ask');
  assert.equal(service.levelOf('nope'), 'ask');
  assert.equal(service.setLevel('nope', 'always'), false);
  assert.equal(service.setLevel('groups', 'never'), false);
  assert.equal(service.setLevel('groups', 'always'), true);
  assert.deepEqual(levels(), { groups: 'always' }, 'junk is dropped on write');
  assert.equal(service.setLevel('groups', 'always'), false, 'no change, no write');
  assert.equal(service.setLevel('groups', 'ask'), true);
  assert.deepEqual(levels(), {});
  assert.equal(changes(), 2);
});

// ─── Grants ──────────────────────────────────────────────────────────────────

test('a grant is listed with its title, gone after revoke, and pruned once its session is archived or deleted', async () => {
  const h = setup({ answers: [{ approved: true, scope: 'session' }, { approved: true, scope: 'session' }, { approved: true, scope: 'session' }] });
  await ensure(h.service, 'groups', 'c-1');
  await ensure(h.service, 'groups', 'c-2');
  await ensure(h.service, 'projects', 'c-2');
  assert.deepEqual(h.service.listGrants().map(({ conversationId, title, right, since }) => [conversationId, title, right, since]).sort(), [
    ['c-1', 'Lead', 'groups', T0],
    ['c-2', 'Worker', 'groups', T0],
    ['c-2', 'Worker', 'projects', T0],
  ]);
  assert.deepEqual(h.service.listGrants({ rights: ['groups'] }).map((grant) => grant.conversationId).sort(), ['c-1', 'c-2']);

  const before = h.changes();
  assert.equal(h.service.revokeGrant('c-1', 'groups'), true);
  assert.equal(h.changes(), before + 1);
  assert.equal(h.service.revokeGrant('c-1', 'groups'), false, 'already gone');
  assert.equal(h.service.revokeGrant('c-2', 'nope'), false);
  assert.equal(h.service.isAllowed({ right: 'groups', conversationId: 'c-1' }), false);

  h.conversations['c-2'].archived = true;
  assert.equal(h.service.isAllowed({ right: 'groups', conversationId: 'c-2' }), false, 'an archived session holds no grant');
  assert.deepEqual(h.service.listGrants(), []);
  assert.deepEqual(h.repository.listUnlocksByPrefix('right:'), [], 'the rows are gone, not only hidden');

  // Deleted: the conversation is no longer there.
  const d = setup({ answers: [{ approved: true, scope: 'session' }] });
  await ensure(d.service, 'groups', 'c-1');
  delete d.conversations['c-1'];
  assert.deepEqual(d.service.listGrants(), []);
  assert.equal(d.repository.hasUnlock('c-1', agentRightGrantKey('groups')), false);
});

test('a lookup that fails keeps the grant', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const repository = createRemoteRelayRepository(db);
  repository.recordUnlock('c-1', 'right:groups', 'q-1', T0);
  const service = createAgentRightsService({ repository, describeConversation: () => { throw new Error('db busy'); } });
  assert.equal(service.listGrants().length, 1);
  assert.equal(service.isAllowed({ right: 'groups', conversationId: 'c-1' }), true);
});

test('a compaction carries the grants over with their time', async () => {
  const h = setup({ answers: [{ approved: true, scope: 'session' }], conversations: { 'c-1': { title: 'Lead' }, 'c-1b': { title: 'Lead (compacted)' } } });
  h.repository.recordUnlock('c-1', 'rr_a:watch', 'q-0', T0);
  await ensure(h.service, 'groups', 'c-1');
  assert.equal(h.service.carryGrants('c-1', 'c-1b'), 1);
  assert.equal(h.service.isAllowed({ right: 'groups', conversationId: 'c-1b' }), true);
  assert.equal(h.repository.hasUnlock('c-1', 'right:groups'), false);
  assert.equal(h.repository.hasUnlock('c-1', 'rr_a:watch'), true, 'other approvals stay where they are');
  assert.deepEqual(h.service.listGrants().map((grant) => [grant.conversationId, grant.title, grant.since]), [['c-1b', 'Lead (compacted)', T0]]);
  assert.equal(h.service.carryGrants('c-1', 'c-1b'), 0, 'nothing left to carry');
});

test('without unlock storage nothing is granted for a session, and Allow once still works', async () => {
  const service = createAgentRightsService({ repository: null, requestApproval: async () => ({ approved: true, scope: 'session' }) });
  assert.deepEqual(await ensure(service), { allowed: true, asked: true, scope: 'session' });
  assert.equal(service.isAllowed({ right: 'groups', conversationId: 'c-1' }), false);
  assert.deepEqual(service.listGrants(), []);
});

// ─── The gate ────────────────────────────────────────────────────────────────

/** A card answer that waits: `{ answer, release(decision) }`. */
function deferred() {
  let release;
  const answer = () => new Promise((resolve) => { release = resolve; });
  return { answer, release: (decision) => release(decision) };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('parallel calls: "Allow once" on the first card covers only that call; the next asks on its own card', async () => {
  const first = deferred();
  const h = setup({ answers: [first.answer, { approved: true, scope: 'once' }, { approved: true, scope: 'once' }] });
  const a = ensure(h.service, 'groups', 'c-1', { detail: 'group "A"' });
  const b = ensure(h.service, 'groups', 'c-1', { detail: 'group "B"' });
  const c = ensure(h.service, 'groups', 'c-1', { detail: 'group "C"' });
  await settle();
  assert.equal(h.asked.length, 1, 'one card while the first is open');
  first.release({ approved: true, scope: 'once' });
  assert.deepEqual(await a, { allowed: true, asked: true, scope: 'once' });
  assert.deepEqual(await b, { allowed: true, asked: true, scope: 'once' });
  assert.deepEqual(await c, { allowed: true, asked: true, scope: 'once' });
  assert.deepEqual(h.asked.map((request) => request.agentRight.detail), ['group "A"', 'group "B"', 'group "C"'], 'each group on its own card');
});

test('parallel calls: "Allow for this session" on the first card covers both, with one card', async () => {
  const first = deferred();
  const h = setup({ answers: [first.answer] });
  const a = ensure(h.service);
  const b = ensure(h.service);
  await settle();
  first.release({ approved: true, scope: 'session' });
  assert.deepEqual(await a, { allowed: true, asked: true, scope: 'session' });
  assert.deepEqual(await b, { allowed: true, asked: false, scope: 'session' });
  assert.equal(h.asked.length, 1);

  // "Always allow" likewise.
  const second = deferred();
  const always = setup({ answers: [second.answer] });
  const x = ensure(always.service);
  const y = ensure(always.service);
  await settle();
  second.release({ approved: true, scope: 'always' });
  assert.deepEqual(await x, { allowed: true, asked: true, scope: 'always' });
  assert.deepEqual(await y, { allowed: true, asked: false, scope: 'always' });
  assert.equal(always.asked.length, 1);
});

test('parallel calls: "No" on the first card refuses both, with one card; another right or conversation asks on its own', async () => {
  const first = deferred();
  const r = setup({ answers: [first.answer, { approved: true, scope: 'once' }, { approved: true, scope: 'once' }] });
  const a = ensure(r.service, 'groups', 'c-1');
  const b = ensure(r.service, 'groups', 'c-1');
  const c = ensure(r.service, 'projects', 'c-1');
  const d = ensure(r.service, 'groups', 'c-2');
  await settle();
  assert.equal(r.asked.length, 3);
  first.release({ approved: false });
  assert.equal((await a).code, CODES.agentRightRequired);
  assert.equal((await b).code, CODES.agentRightRequired);
  assert.equal((await c).allowed, true);
  assert.equal((await d).allowed, true);
  assert.equal(r.asked.length, 3, 'the refusal was shared');
  // Once settled, the next call asks anew.
  await ensure(r.service, 'groups', 'c-1');
  assert.equal(r.asked.length, 4);
});

test('a waiting call whose own call is abandoned stops waiting; the open card stays', async () => {
  const first = deferred();
  let withdrawn = false;
  const h = setup({
    answers: [(request) => {
      request.signal?.addEventListener('abort', () => { withdrawn = true; });
      return first.answer();
    }],
  });
  const owner = new AbortController();
  const waiter = new AbortController();
  const a = ensure(h.service, 'groups', 'c-1', { signal: owner.signal });
  const b = ensure(h.service, 'groups', 'c-1', { signal: waiter.signal });
  await settle();
  waiter.abort();
  const refused = await b;
  assert.equal(refused.allowed, false);
  assert.equal(refused.code, CODES.agentRightRequired);
  assert.match(refused.error, /^The tool call was abandoned before the user answered\. The agent may not create session groups/);
  assert.equal(withdrawn, false, 'the other call\'s card is not withdrawn');
  first.release({ approved: true, scope: 'once' });
  assert.deepEqual(await a, { allowed: true, asked: true, scope: 'once' });
  assert.equal(h.asked.length, 1);
});

test('"Always allow" that cannot be stored refuses the asking call and its waiter, without rejecting', async () => {
  const first = deferred();
  const asked = [];
  const service = createAgentRightsService({
    readLevels: () => ({}),
    writeLevels: () => { throw new Error('disk full'); },
    requestApproval: (request) => { asked.push(request); return first.answer(); },
  });
  const a = ensure(service);
  const b = ensure(service);
  await settle();
  first.release({ approved: true, scope: 'always' });
  for (const result of [await a, await b]) {
    assert.equal(result.allowed, false);
    assert.equal(result.code, CODES.agentRightRequired);
    assert.match(result.error, /^The answer could not be stored \(disk full\)\. The agent may not create session groups/);
  }
  assert.equal(asked.length, 1);
  assert.equal(service.levelOf('groups'), 'ask');
});

test('a call abandoned before any card is open refuses without asking', async () => {
  const h = setup({ answers: [{ approved: true, scope: 'once' }] });
  const result = await ensure(h.service, 'groups', 'c-1', { signal: AbortSignal.abort() });
  assert.equal(result.allowed, false);
  assert.equal(result.code, CODES.agentRightRequired);
  assert.match(result.error, /^The tool call was abandoned before the user answered\./);
  assert.equal(h.asked.length, 0, 'no card, so no question row');
});

test('when the asking call is abandoned, a waiting call asks on its own card', async () => {
  const h = setup({
    answers: [
      (request) => new Promise((resolve) => {
        request.signal.addEventListener('abort', () => resolve({ approved: false, error: 'The tool call was abandoned before the user answered.' }));
      }),
      { approved: true, scope: 'once' },
    ],
  });
  const owner = new AbortController();
  const a = ensure(h.service, 'groups', 'c-1', { signal: owner.signal, detail: 'group "A"' });
  const b = ensure(h.service, 'groups', 'c-1', { detail: 'group "B"' });
  await settle();
  owner.abort();
  assert.equal((await a).allowed, false);
  assert.deepEqual(await b, { allowed: true, asked: true, scope: 'once' });
  assert.deepEqual(h.asked.map((request) => request.agentRight.detail), ['group "A"', 'group "B"']);
});

test('no running turn fails closed with the no-turn code', async () => {
  const { service } = setup({ answers: [{ approved: false, code: CODES.noTurn, error: 'This needs the owner\'s approval, but the conversation has no running turn to ask on.' }] });
  const result = await ensure(service);
  assert.equal(result.allowed, false);
  assert.equal(result.code, CODES.noTurn);
  assert.match(result.error, /no running turn to ask on\. The agent may not create session groups/);
});

test('an unknown right, a missing conversation, a card that throws or no card at all refuse', async () => {
  const { service, asked } = setup({ answers: [() => { throw new Error('boom'); }] });
  assert.equal((await ensure(service, 'admin')).code, CODES.invalidInput);
  assert.equal((await ensure(service, 'groups', '')).code, CODES.invalidInput);
  assert.equal(asked.length, 0);
  const thrown = await ensure(service);
  assert.equal(thrown.code, CODES.agentRightRequired);
  assert.match(thrown.error, /could not be shown \(boom\)/);
  assert.equal(service.isAllowed({ right: 'admin', conversationId: 'c-1' }), false);
  const none = createAgentRightsService({});
  assert.equal((await ensure(none)).code, CODES.agentRightRequired);
});

// ─── The settings patch ──────────────────────────────────────────────────────

test('the settings payload lists the rights Settings shows, and the patch takes only those', async () => {
  const h = setup({ answers: [{ approved: true, scope: 'session' }, { approved: true, scope: 'session' }] });
  await ensure(h.service, 'groups', 'c-1');
  await ensure(h.service, 'projects', 'c-1');
  assert.deepEqual(AGENT_RIGHTS_IN_SETTINGS, ['groups', 'projects', 'slices', 'milestones', 'pipelines']);
  const payload = h.service.settingsPayload();
  assert.deepEqual(payload.levels, { groups: 'ask', projects: 'ask', slices: 'ask', milestones: 'ask', pipelines: 'ask' });
  assert.deepEqual(payload.grants.map((grant) => grant.right).sort(), ['groups', 'projects']);
  for (const bad of [
    null, [], 'groups', { extra: 1 }, { levels: [] }, { levels: { groups: 'never' } }, { levels: { later_right: 'always' } },
    { levels: { nope: 'ask' } }, { revoke: {} }, { revoke: [{ right: 'groups' }] }, { revoke: [{ conversationId: ' ', right: 'groups' }] },
    { revoke: [{ conversationId: 'c-1', right: 'later_right' }] }, { revoke: ['c-1'] },
  ]) {
    const checked = h.service.validateSettingsPatch(bad);
    assert.equal(checked.ok, false, JSON.stringify(bad));
    assert.equal(checked.status, 400);
  }
  const patch = { levels: { groups: 'always' }, revoke: [{ conversationId: 'c-1', right: 'groups' }] };
  assert.deepEqual(h.service.validateSettingsPatch(patch), { ok: true });
  assert.equal(h.service.applySettingsPatch(patch), true);
  assert.deepEqual(h.service.settingsPayload().levels, { groups: 'always', projects: 'ask', slices: 'ask', milestones: 'ask', pipelines: 'ask' });
  assert.deepEqual(h.service.settingsPayload().grants.map((grant) => grant.right), ['projects']);
  assert.equal(h.repository.hasUnlock('c-1', 'right:projects'), true, 'a right the patch does not name is untouched');
  const projects = { levels: { slices: 'always' }, revoke: [{ conversationId: 'c-1', right: 'projects' }] };
  assert.deepEqual(h.service.validateSettingsPatch(projects), { ok: true });
  assert.equal(h.service.applySettingsPatch(projects), true);
  assert.equal(h.repository.hasUnlock('c-1', 'right:projects'), false);
  assert.equal(h.service.settingsPayload().levels.slices, 'always');
  assert.equal(h.service.applySettingsPatch(patch), false, 'nothing left to change');
});

test('the answers on the card are the contract\'s', () => {
  assert.deepEqual(Object.values(AGENT_RIGHT_ANSWERS), ['Allow once', 'Allow for this session', 'Always allow', 'No']);
});

// ─── Once-tickets ────────────────────────────────────────────────────────────

/** A service whose clock moves, answering every card with `answer`. */
function ticketSetup(answer = { approved: true, scope: 'once' }) {
  const clock = { now: Date.parse(T0) };
  let levels = {};
  const service = createAgentRightsService({
    readLevels: () => levels,
    writeLevels: (next) => { levels = next; },
    requestApproval: async () => answer,
    now: () => new Date(clock.now),
  });
  const allowOnce = (subject, conversationId = 'c-1') => service.ensureRight({ right: 'groups', conversationId, callerContext: CALLER, relay: RELAY, detail: `the new group "${subject}"`, onceTicketFor: subject });
  return { clock, service, allowOnce };
}

test('only the owner\'s "Allow once" leaves a ticket, for the subject it names, used once', async () => {
  const { service, allowOnce } = ticketSetup();
  assert.equal(typeof service.issueOnceTicket, 'undefined', 'no way to make one but the answer');
  // Without onceTicketFor the same answer leaves none.
  await service.ensureRight({ right: 'groups', conversationId: 'c-1', callerContext: CALLER, relay: RELAY, detail: 'the new group "Docs"' });
  assert.equal(service.consumeOnceTicket({ conversationId: 'c-1', right: 'groups', subject: 'Docs' }), false);
  assert.deepEqual(await allowOnce('Release  Prep'), { allowed: true, asked: true, scope: 'once' });
  // The key is the bare name as the group lookup compares it, never the card's text.
  assert.equal(service.consumeOnceTicket({ conversationId: 'c-1', right: 'groups', subject: 'the new group "Release Prep"' }), false);
  assert.equal(service.consumeOnceTicket({ conversationId: 'c-2', right: 'groups', subject: 'release prep' }), false, 'another conversation');
  assert.equal(service.consumeOnceTicket({ conversationId: 'c-1', right: 'projects', subject: 'release prep' }), false, 'another right');
  assert.equal(service.consumeOnceTicket({ conversationId: 'c-1', right: 'groups', subject: 'Release' }), false, 'another name');
  // Looking does not use it up, and mints none.
  assert.equal(service.hasOnceTicket({ conversationId: 'c-1', right: 'groups', subject: 'release prep' }), true);
  assert.equal(service.hasOnceTicket({ conversationId: 'c-1', right: 'groups', subject: 'Release Prep' }), true);
  assert.equal(service.hasOnceTicket({ conversationId: 'c-1', right: 'groups', subject: 'Other' }), false);
  assert.equal(service.hasOnceTicket({ conversationId: 'c-1', right: 'groups', subject: 'Other' }), false);
  assert.equal(service.consumeOnceTicket({ conversationId: 'c-1', right: 'groups', subject: ' release   prep ' }), true);
  assert.equal(service.consumeOnceTicket({ conversationId: 'c-1', right: 'groups', subject: 'Release Prep' }), false, 'used up');
  assert.equal(service.hasOnceTicket({ conversationId: 'c-1', right: 'groups', subject: 'Release Prep' }), false, 'gone once used');
});

test('a ticket expires; a session or always answer, a refusal and the level leave none', async () => {
  const { clock, service, allowOnce } = ticketSetup();
  await allowOnce('Docs');
  clock.now += ONCE_TICKET_TTL_MS - 1;
  await allowOnce('Late');
  clock.now += 1;
  assert.equal(service.hasOnceTicket({ conversationId: 'c-1', right: 'groups', subject: 'Docs' }), false, 'expired, also to a look');
  assert.equal(service.consumeOnceTicket({ conversationId: 'c-1', right: 'groups', subject: 'Docs' }), false, 'expired');
  assert.equal(service.consumeOnceTicket({ conversationId: 'c-1', right: 'groups', subject: 'Late' }), true);
  assert.equal(ONCE_TICKET_TTL_MS, 120_000);

  for (const answer of [{ approved: true, scope: 'session' }, { approved: true, scope: 'always' }, { approved: false }]) {
    const other = ticketSetup(answer);
    await other.allowOnce('Docs');
    assert.equal(other.service.consumeOnceTicket({ conversationId: 'c-1', right: 'groups', subject: 'Docs' }), false, JSON.stringify(answer));
  }
  const always = ticketSetup();
  always.service.setLevel('groups', 'always');
  assert.deepEqual(await always.allowOnce('Docs'), { allowed: true, asked: false, scope: 'always' });
  assert.equal(always.service.consumeOnceTicket({ conversationId: 'c-1', right: 'groups', subject: 'Docs' }), false);
});

// ─── The card answered by a press in the bot's linked chat ───────────────────

test('a bot press on the right\'s card grants exactly what the same choice grants in the Inbox', async () => {
  const lead = 'conv-fixture-lead';
  const pressed = async (label) => {
    const harness = createBotPressHarness({ press: pressLabel(label) });
    const repository = createRemoteRelayRepository(harness.db);
    let stored = '{}';
    const service = createAgentRightsService({
      readLevels: () => JSON.parse(stored),
      writeLevels: (value) => { stored = JSON.stringify(value); },
      repository,
      describeConversation: (id) => (id === lead ? { live: true, title: 'Lead' } : null),
      requestApproval: harness.requestApproval,
      now: () => new Date(BOT_PRESS_T0),
    });
    const result = await service.ensureRight({ right: 'groups', conversationId: lead, callerContext: harness.callerContext(), relay: BOT_PRESS_RELAY, detail: 'group "Docs"' });
    assert.equal(harness.cards()[0].answer, label);
    assert.deepEqual(harness.toasts, [`Answered: ${label}`]);
    return { result, service, repository };
  };

  const once = await pressed(AGENT_RIGHT_ANSWERS.once);
  assert.deepEqual(once.result, { allowed: true, asked: true, scope: 'once' });
  assert.equal(once.service.isAllowed({ right: 'groups', conversationId: lead }), false, 'once grants nothing');
  assert.equal(once.repository.hasUnlock(lead, 'right:groups'), false);

  const session = await pressed(AGENT_RIGHT_ANSWERS.session);
  assert.deepEqual(session.result, { allowed: true, asked: true, scope: 'session' });
  assert.equal(session.repository.hasUnlock(lead, 'right:groups'), true, 'the session grant');
  assert.equal(session.service.levelOf('groups'), 'ask', 'the level stays');

  const always = await pressed(AGENT_RIGHT_ANSWERS.always);
  assert.deepEqual(always.result, { allowed: true, asked: true, scope: 'always' });
  assert.equal(always.service.levelOf('groups'), 'always');

  const no = await pressed(AGENT_RIGHT_ANSWERS.no);
  assert.equal(no.result.allowed, false);
  assert.equal(no.result.code, CODES.agentRightRequired);
  assert.equal(no.service.isAllowed({ right: 'groups', conversationId: lead }), false);
});
