import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  REMOTE_OWNER_LEVEL_UNSET,
  REMOTE_OWNER_WRITE_OPS,
  REMOTE_RELAY_ERROR_CODES as CODES,
  REMOTE_RELAY_PROJECT_PEER_PATHS as PATHS,
  isRemoteRelayTrackerWriteAction,
} from '../../shared/remote-relay-contract.mjs';
import { applySchema } from '../db-schema.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import { PROJECTS_WITH_GROUP_LINKS } from './project-group-links.mjs';
import { PROJECTS_WITH_STEP_LINKS } from './pipeline-step-link.mjs';
import { PEER_HANDLER_PERMISSION } from './project-peer.mjs';
import { PROJECTS_WITH_EXTERNAL_EVIDENCE, PROJECTS_WITH_NOTE_REPLAY, PROJECTS_WITH_OWNER_PAGE, PROJECTS_WITH_SLICE_TARGET } from './project-remote.mjs';
import { AUTH_PERSON_REQUIRED, OWNER_PAGE_ACTION, OWNER_WRITE_ACTION, ownerOpsFor } from './project-owner-peer.mjs';
import { createProjectParts, createProjectTool } from './project-tool.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { peerPrincipal } from './relay-principal-test-harness.mjs';
import { RemoteRelayError } from './remote-relay-client.mjs';
import { createRemoteRelayRegistry } from './remote-relay-registry-service.mjs';

// The home side of the owner's page on a paired relay (project-owner-peer.mjs):
// relay A keeps "alpha"; relay B's person opens it on B's page (owner_page)
// and acts on it (owner_write); relay C is a third paired relay.

const SELF = 'relay-a-instance';
const VIEWER = 'relay-b-instance';
const THIRD = 'relay-c-instance';
const AT = '2026-12-01T08:00:00.000Z';
const quiet = { log() {}, warn() {} };
const owner = { kind: 'person' };
const agent = (conversationId) => ({
  kind: 'agent', relayId: SELF, conversationId, relayName: 'relay A', calledAs: conversationId, rights: [],
  lineage: [{ relayId: SELF, conversationId }],
});
const ENTRY_B = Object.freeze({ id: 'r-b', relayId: VIEWER, name: 'relay B', url: 'https://relay-b.example.test', permission: 'prompt', epoch: 0, lastStatus: 'online' });
const ENTRY_C = Object.freeze({ id: 'r-c', relayId: THIRD, name: 'relay C', url: 'https://relay-c.example.test', permission: 'full', epoch: 0, lastStatus: 'online' });
const OPS = Object.keys(REMOTE_OWNER_WRITE_OPS);
const tick = () => new Promise((resolve) => setImmediate(resolve));

// `activity(entry)`: a paired relay's project_activity answer (a promise
// that never settles: it hangs). `spy`: the ops are a recorder that answers 200.
function setup({ b = {}, activity = () => ({ sessions: [], cards: [] }), spy = false, newItemsAt = undefined } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const clock = { now: Date.parse(AT) };
  const events = [];
  const relayEvents = {
    recordProjectChanged: (detail) => { events.push(detail); return true; },
    recordProjectReopened: (entry) => entry.sessions.map((session) => ({ to: session.conversationId })),
    recordProjectVerification: () => 'conv-told',
  };
  const parts = createProjectParts({ db, selfRelayId: SELF, relayEvents, now: () => clock.now, logger: quiet, newItemsAt });
  const service = parts.service();
  service.createProject(owner, { key: 'alpha', name: 'Alpha', rules: 'Run the tests first.' });
  service.updateProject(owner, 'alpha', { state: 'active' });
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's1', title: 'One' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's2', title: 'Two' });

  const entries = [{ ...ENTRY_B, ...b }, { ...ENTRY_C }];
  const registry = {
    list: () => entries.filter((entry) => entry.inboundOnly !== true),
    listAll: () => entries,
    get: (id) => entries.find((entry) => entry.id === id) || null,
    resolve: () => ({ error: 'unknown', names: [] }),
    selfIdentity: () => ({ relayId: SELF, name: 'relay A', remoteRelays: { protocol: 2, inbound: true, projects: PROJECTS_WITH_OWNER_PAGE } }),
    selfName: () => 'relay A',
    instanceId: () => SELF,
  };
  const sent = [];
  const client = {
    request(entry, method, path, options = {}) {
      sent.push({ relayId: entry.relayId, method, path, body: options.body });
      if (path === PATHS.project_activity) return Promise.resolve().then(() => activity(entry));
      return Promise.reject(new RemoteRelayError(CODES.offline, 'not part of this test'));
    },
  };
  let uuid = 0;
  const tool = createProjectTool({
    parts, registry, client, logger: quiet, randomUUID: () => `id-${++uuid}`, localTarget: async () => ({ name: 'relay A' }),
  });
  parts.outbox()?.stop();

  const runs = [];
  if (spy) {
    const real = parts.ownerOps();
    parts.useOwnerOps({
      has: real.has,
      names: real.names,
      run: async (...args) => {
        runs.push(args);
        return { status: 200, body: { ok: true, relay: 'not this', projectId: 'prj_x', ran: args[0] } };
      },
    });
  }

  // One call of relay B (or `entry`) on a peer path, as createProjectPeer takes it.
  const call = (action, args, { entry = entries[0], principal, origin = null, inbound = true } = {}) => tool.peer({
    action,
    req: principal === null
      ? { headers: {}, body: { args, ...(origin ? { origin } : {}) } }
      : tagPrincipal({ headers: {}, body: { args, ...(origin ? { origin } : {}) } }, principal || peerPrincipal(entry)),
    inbound: { inboundEnabled: () => inbound },
  });
  const page = (args = {}, options) => call(OWNER_PAGE_ACTION, { projectId: 'alpha', ...args }, options);
  const write = (op, { params = {}, body = {}, writeId = `w-${op}`, projectId = 'alpha' } = {}, options) => call(OWNER_WRITE_ACTION, { op, projectId, params, body, writeId }, options);
  const read = () => service.readProject('alpha', { historyLimit: 0 });
  const slice = (key) => read().milestones.flatMap((milestone) => milestone.slices).find((row) => row.key === key);
  const stop = () => parts.stop?.();
  return { db, parts, service, tool, clock, events, sent, runs, entries, call, page, write, read, slice, stop };
}

function refused(answer, status, code) {
  assert.equal(answer.status, status, JSON.stringify(answer.body));
  assert.equal(answer.body.ok, false);
  assert.equal(answer.body.code, code);
}

test('owner_write is a tracker write; this relay announces the owner page\'s tracker level', () => {
  assert.equal(isRemoteRelayTrackerWriteAction(OWNER_WRITE_ACTION), true);
  assert.equal(isRemoteRelayTrackerWriteAction(OWNER_PAGE_ACTION), false);
  assert.equal(PROJECTS_WITH_OWNER_PAGE, 4);
  const values = new Map();
  const registry = createRemoteRelayRegistry({
    readSetting: (key) => values.get(key) ?? null,
    writeSetting: (key, value) => values.set(key, value),
    client: { tokenFor: () => 'o'.repeat(36), probe: async () => { throw new Error('no probe'); } },
    repository: null,
    getSelfName: () => 'relay A',
    hostname: 'devbox',
    platform: 'linux',
    version: '0.9.45',
    now: () => new Date(AT),
    emit: () => {},
    logger: quiet,
    randomUUID: () => SELF,
  });
  // The newest level it takes: a queued note replayed whole (9), past external evidence under its own key (8).
  assert.ok(registry.selfIdentity().remoteRelays.projects > PROJECTS_WITH_GROUP_LINKS);
  assert.ok(registry.selfIdentity().remoteRelays.projects > PROJECTS_WITH_SLICE_TARGET);
  assert.ok(registry.selfIdentity().remoteRelays.projects > PROJECTS_WITH_STEP_LINKS);
  assert.ok(registry.selfIdentity().remoteRelays.projects > PROJECTS_WITH_EXTERNAL_EVIDENCE);
  assert.equal(registry.selfIdentity().remoteRelays.projects, PROJECTS_WITH_NOTE_REPLAY);
});

test('admission: no key, a stale key and the inbound switch refuse before any handler runs', async () => {
  const fx = setup({ spy: true });
  try {
    for (const action of [OWNER_PAGE_ACTION, OWNER_WRITE_ACTION]) {
      const args = { op: 'slice.change', projectId: 'alpha', writeId: 'w-1' };
      refused(await fx.call(action, args, { principal: null }), 403, CODES.peerKeyRequired);
      refused(await fx.call(action, args, { principal: peerPrincipal({ ...ENTRY_B, epoch: 1 }) }), 403, CODES.peerKeyRequired);
      refused(await fx.call(action, args, { inbound: false }), 403, CODES.inboundDisabled);
    }
    assert.deepEqual(fx.runs, []);
  } finally {
    fx.stop();
  }
});

test('an agent\'s origin is refused with 403 AUTH_PERSON_REQUIRED on both paths', async () => {
  const fx = setup({ spy: true });
  try {
    const origin = { relayId: VIEWER, conversationId: 'conv-b', hops: 1 };
    const pageAnswer = await fx.page({}, { origin });
    refused(pageAnswer, 403, AUTH_PERSON_REQUIRED);
    assert.equal(pageAnswer.body.page, undefined);
    const writeAnswer = await fx.write('slice.change', {}, { origin });
    refused(writeAnswer, 403, AUTH_PERSON_REQUIRED);
    assert.match(writeAnswer.body.error, /Nothing was changed\.$/);
    assert.deepEqual(writeAnswer.body.details.done, []);
    assert.deepEqual(fx.runs, []);
  } finally {
    fx.stop();
  }
});

test('every op of the table reaches its op as the person via relay B, with the owner write id', async () => {
  const fx = setup({ spy: true });
  try {
    for (const op of OPS) {
      const answer = await fx.write(op, { params: { sliceId: 's1' }, body: { version: 3 } });
      assert.equal(answer.status, 200, `${op}: ${JSON.stringify(answer.body)}`);
      assert.deepEqual(answer.body, { ok: true, relay: 'relay A', op, projectId: 'prj_x', ran: op });
    }
    assert.deepEqual(fx.runs, OPS.map((op) => [
      op,
      { kind: 'person', viaRelayId: VIEWER, relayName: 'relay B' },
      'alpha',
      { sliceId: 's1' },
      { version: 3 },
      { writeId: `${VIEWER}:owner:w-${op}` },
    ]));
  } finally {
    fx.stop();
  }
});

test('read vs prompt vs full: the pairing\'s entry decides, and owner_page says which ops it allows', async () => {
  for (const [permission, allowed] of [['read', []], ['prompt', OPS], ['full', OPS]]) {
    const fx = setup({ spy: true, b: { permission } });
    try {
      assert.deepEqual(ownerOpsFor(fx.entries[0]), allowed);
      const opened = await fx.page();
      assert.equal(opened.status, 200, JSON.stringify(opened.body));
      assert.deepEqual(opened.body.page.remoteAllowed, { ops: allowed });
      // The peer list says the same, so relay B's list knows before opening.
      const listed = await fx.call('list_projects', {});
      assert.equal(listed.status, 200, JSON.stringify(listed.body));
      assert.deepEqual(listed.body.remoteAllowed, { ops: allowed });
      for (const op of OPS) {
        const answer = await fx.write(op);
        if (allowed.includes(op)) {
          assert.equal(answer.status, 200, `${permission} ${op}`);
          continue;
        }
        refused(answer, 403, CODES.permission);
        assert.deepEqual(answer.body.details, { op, permission: 'prompt', done: [] });
        assert.equal(answer.body.error, 'Relay A gives your relay "read"; this change needs "prompt". Nothing was changed.');
      }
      assert.equal(fx.runs.length, allowed.length);
    } finally {
      fx.stop();
    }
  }
});

test('an inbound-only pairing with the unset default "full": the page answers, every write is refused (owner_level_not_set)', async () => {
  const fx = setup({ spy: true, b: { inboundOnly: true, permission: undefined } });
  try {
    const opened = await fx.page();
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.deepEqual(opened.body.page.remoteAllowed, { ops: [] });
    assert.deepEqual((await fx.call('list_projects', {})).body.remoteAllowed, { ops: [] });
    for (const op of OPS) {
      const answer = await fx.write(op);
      refused(answer, 403, CODES.permission);
      assert.deepEqual(answer.body.details, { op, permission: 'prompt', reason: REMOTE_OWNER_LEVEL_UNSET, done: [] });
      assert.equal(answer.body.error, 'Relay A\'s owner has not set a level for your relay there: this change needs "prompt". Nothing was changed.');
    }
    assert.deepEqual(fx.runs, []);
  } finally {
    fx.stop();
  }
});

test('the peer gate leaves owner_page and owner_write to their handler at every level (PEER_HANDLER_PERMISSION null)', async () => {
  assert.equal(PEER_HANDLER_PERMISSION[OWNER_PAGE_ACTION], null);
  assert.equal(PEER_HANDLER_PERMISSION[OWNER_WRITE_ACTION], null);
  const cases = [
    // A read pairing reads the page; its write is the handler's "needs prompt", not the gate's.
    { b: { permission: 'read' }, write: { code: CODES.permission, details: { op: 'slice.change', permission: 'prompt', done: [] } } },
    // A prompt the home's owner set writes.
    { b: { permission: 'prompt' }, write: null },
    // An inbound-only entry the owner never set, read or the default: owner_level_not_set.
    { b: { inboundOnly: true, permission: 'read' }, write: { code: CODES.permission, details: { op: 'slice.change', permission: 'prompt', reason: REMOTE_OWNER_LEVEL_UNSET, done: [] } } },
    { b: { inboundOnly: true, permission: undefined }, write: { code: CODES.permission, details: { op: 'slice.change', permission: 'prompt', reason: REMOTE_OWNER_LEVEL_UNSET, done: [] } } },
  ];
  for (const { b, write } of cases) {
    const fx = setup({ spy: true, b });
    try {
      const label = JSON.stringify(b);
      const opened = await fx.page();
      assert.equal(opened.status, 200, `${label} page: ${JSON.stringify(opened.body)}`);
      const answer = await fx.write('slice.change');
      assert.notEqual(answer.body.code, CODES.forbidden, `${label}: the generic gate never answers`);
      if (!write) {
        assert.equal(answer.status, 200, `${label}: ${JSON.stringify(answer.body)}`);
        assert.equal(fx.runs.length, 1);
        continue;
      }
      refused(answer, 403, write.code);
      assert.deepEqual(answer.body.details, write.details, label);
      assert.deepEqual(fx.runs, [], `${label}: the op never ran`);
    } finally {
      fx.stop();
    }
  }
});

test('what is the home\'s alone is refused with 403 PROJECT_OWNER_ONLY, even at full', async () => {
  const fx = setup({ spy: true, b: { permission: 'full' } });
  try {
    for (const op of ['milestone.close', 'settings', 'move', 'move.resolve', 'repo_proposal.answer', 'import.confirm', 'import.discard', 'toString', '__proto__', '']) {
      const answer = await fx.write(op);
      refused(answer, 403, E.ownerOnly);
      assert.match(answer.body.error, /^This is done on relay A only: do this on relay A\. Nothing was changed\.$/);
      assert.deepEqual(answer.body.details, { op: op || null, home: 'relay A', done: [] });
    }
    assert.deepEqual(fx.runs, []);
  } finally {
    fx.stop();
  }
});

test('a write needs its project and a write id of its own', async () => {
  const fx = setup({ spy: true });
  try {
    refused(await fx.write('slice.change', { projectId: '' }), 400, E.invalid);
    refused(await fx.write('slice.change', { writeId: '' }), 400, E.invalid);
    refused(await fx.write('slice.change', { writeId: 'has space' }), 400, E.invalid);
    refused(await fx.write('slice.change', { writeId: 'w'.repeat(121) }), 400, E.invalid);
    assert.deepEqual(fx.runs, []);
    // 120 printable characters pass, under the viewer's id and the mark.
    assert.equal((await fx.write('slice.change', { writeId: 'w'.repeat(120) })).status, 200);
    assert.equal(fx.runs.at(-1).at(-1).writeId, `${VIEWER}:owner:${'w'.repeat(120)}`);
  } finally {
    fx.stop();
  }
});

test('a paired relay answers a rule proposal; the repository proposal stays the home\'s', async () => {
  const fx = setup();
  try {
    const { proposalId } = fx.service.proposeRule(agent('conv-docs'), 'alpha', { text: 'Write in English.' });
    const answer = await fx.write('rule_proposal.answer', { params: { proposalId }, body: { decision: 'add' } });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.op, 'rule_proposal.answer');
    assert.equal(fx.read().project.rules, 'Run the tests first.\nWrite in English.');
    const row = fx.service.readHistory('alpha', { limit: 1 }).entries.at(-1);
    assert.equal(row.action, 'rule.add');
    assert.equal(row.actor.via, VIEWER);

    const repo = await fx.write('repo_proposal.answer', { params: { proposalId: 'rep_1' }, body: { decision: 'confirm' } });
    refused(repo, 403, E.ownerOnly);
    assert.match(repo.body.error, /do this on relay A/);
  } finally {
    fx.stop();
  }
});

test('a real write: the history row and the project_changed detail carry via; a resend replays; a stale version names relay B', async () => {
  const fx = setup();
  try {
    const s1 = fx.slice('s1');
    const body = { title: 'One, sharper', state: 'ready', version: s1.version };
    const first = await fx.write('slice.change', { params: { sliceId: 's1' }, body, writeId: 'c-1' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.op, 'slice.change');
    assert.equal(first.body.state, 'ready');
    assert.deepEqual([fx.slice('s1').title, fx.slice('s1').state], ['One, sharper', 'ready']);

    const [change] = fx.events.filter((event) => event.change === 'slice_state');
    assert.deepEqual(change, {
      projectId: fx.read().project.id,
      projectKey: 'alpha',
      milestoneId: fx.read().milestones[0].id,
      milestoneKey: 'm1',
      sliceId: s1.id,
      sliceKey: 's1',
      change: 'slice_state',
      from: 'planned',
      to: 'ready',
      actor: 'owner',
      via: VIEWER,
      historySeq: change.historySeq,
    });

    const opened = await fx.page();
    const last = opened.body.page.history.entries.at(-1);
    assert.equal(last.who, 'owner');
    assert.equal(last.via, VIEWER);
    assert.equal(last.viaRelayName, 'relay B');

    const resent = await fx.write('slice.change', { params: { sliceId: 's1' }, body, writeId: 'c-1' });
    assert.equal(resent.status, 200, JSON.stringify(resent.body));
    assert.equal(resent.body.replayed, true);
    assert.equal(resent.body.state, 'ready');

    const stale = await fx.write('slice.change', { params: { sliceId: 's1' }, body: { title: 'Older', version: s1.version }, writeId: 'c-2' });
    refused(stale, 409, E.conflict);
    // The person reads plain words, not the agent's retry recipe.
    assert.match(stale.body.error, /^The slice was changed by the owner from relay "relay B" at \S+ after this page showed it, so your change was not saved: the page now shows it as it is; make your change again if it still holds\. Nothing was changed\.$/);
    assert.equal(stale.body.details.version, fx.slice('s1').version);
    assert.deepEqual(stale.body.details.done, []);
  } finally {
    fx.stop();
  }
});

test('owner_page: the home\'s page for relay B, by the home\'s clock; older history by historyBefore', async () => {
  const fx = setup();
  try {
    const opened = await fx.page();
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.equal(opened.body.relay, 'relay A');
    const { page } = opened.body;
    assert.equal(opened.body.projectId, fx.read().project.id);
    assert.deepEqual(page.relay, { id: SELF });
    assert.deepEqual(page.home, { self: false, relayId: SELF, name: 'relay A' });
    assert.equal(page.project.key, 'alpha');
    assert.equal('createdBy' in page.project, false);
    assert.equal(page.now, AT);
    assert.deepEqual(page.milestones.map((milestone) => milestone.slices.map((slice) => slice.key)), [['s1', 's2']]);
    const [self] = page.activity;
    assert.deepEqual(Object.keys(self).sort(), ['cards', 'home', 'name', 'reachable', 'relayId', 'self', 'sessions', 'usage']);
    assert.equal(self.home, true);
    assert.equal(self.self, false);
    assert.equal(page.usage, null, 'the whole usage block only when asked');
    assert.deepEqual(Object.keys(page.usageSums).sort(), ['measure', 'milestones', 'releaseGroups', 'slices']);
    const counted = (await fx.page({ usage: true })).body.page;
    assert.equal(typeof counted.usage?.totals?.turns, 'number', 'usage: true sends the block');
    assert.equal((await fx.page({ usage: 'yes' })).body.page.usage, null, 'only a true asks for it');

    const before = page.history.entries.at(-1).seq;
    const older = await fx.page({ historyBefore: before });
    assert.equal(older.status, 200, JSON.stringify(older.body));
    assert.equal(older.body.page, undefined);
    assert.ok(older.body.history.entries.every((entry) => entry.seq < before));
    refused(await fx.page({ historyBefore: 0 }), 400, E.invalid);
    refused(await fx.page({ projectId: '' }), 400, E.invalid);
    refused(await fx.page({ projectId: 'nothing' }), 404, E.notFound);
  } finally {
    fx.stop();
  }
});

test('owner_page: release groups come in the home\'s Release groups order; the stored order and Manual stay as stored', async () => {
  const setting = { value: '' };
  const fx = setup({ newItemsAt: () => setting.value });
  try {
    for (const key of ['0.9.45', '0.9.52', 'backlog', '0.9.51', '0.9.53']) fx.service.addReleaseGroup(owner, 'alpha', { key, title: `Group ${key}` });
    const keysOf = (page) => page.releaseGroups.map((group) => group.key);
    const manual = (await fx.page()).body.page;
    assert.equal(manual.releaseOrder, 'manual', 'a relay that never chose is on Manual');
    assert.deepEqual(keysOf(manual), ['0.9.45', '0.9.52', 'backlog', '0.9.51', '0.9.53']);
    setting.value = JSON.stringify({ milestones: 'bottom', slices: 'bottom', releaseOrder: 'newest' });
    const newest = (await fx.page()).body.page;
    assert.equal(newest.releaseOrder, 'newest');
    assert.deepEqual(keysOf(newest), ['0.9.53', '0.9.52', '0.9.51', '0.9.45', 'backlog']);
    setting.value = JSON.stringify({ releaseOrder: 'oldest' });
    assert.deepEqual(keysOf((await fx.page()).body.page), ['0.9.45', '0.9.51', '0.9.52', '0.9.53', 'backlog']);
    assert.deepEqual(fx.read().releaseGroups.map((group) => group.key), ['0.9.45', '0.9.52', 'backlog', '0.9.51', '0.9.53'], 'the stored order stays');
  } finally {
    fx.stop();
  }
});

test('owner_page never waits on a paired relay that hangs; the kept answer shows on the next read', async () => {
  let hang = true;
  const fx = setup({
    activity: (entry) => (hang
      ? new Promise(() => {})
      : { sessions: [{ id: `conv-${entry.name.at(-1)}`, title: 'Their session', working: true }], cards: [] }),
  });
  try {
    const timer = new Promise((resolve) => { setTimeout(() => resolve('timed out'), 1000).unref(); });
    const opened = await Promise.race([fx.page(), timer]);
    assert.notEqual(opened, 'timed out', 'the page answered without the paired relays');
    assert.equal(opened.status, 200);
    const third = opened.body.page.activity.find((entry) => entry.relayId === THIRD);
    assert.deepEqual(third, { relayId: THIRD, name: 'relay C', reachable: true, seenAt: null, counts: { sessionsRunning: 0, sessionsTotal: 0, cardsOpen: 0 } });
    assert.deepEqual(opened.body.page.activity.find((entry) => entry.relayId === VIEWER), { relayId: VIEWER, viewer: true, seenAt: null });
    await tick();
    assert.deepEqual(fx.sent.filter((row) => row.path === PATHS.project_activity).map((row) => row.relayId).sort(), [VIEWER, THIRD].sort(), 'the background ask ran');

    // A home whose peers answer: the first read starts the ask, the next shows what it kept.
    hang = false;
    const answering = setup({ activity: (entry) => ({ sessions: [{ id: `conv-${entry.name.at(-1)}`, title: 'Their session', working: true }], cards: [] }) });
    try {
      await answering.page();
      await tick();
      await tick();
      const next = await answering.page();
      const kept = next.body.page.activity.find((entry) => entry.relayId === THIRD);
      assert.deepEqual(kept.counts, { sessionsRunning: 1, sessionsTotal: 1, cardsOpen: 0 });
      assert.equal(JSON.stringify(next.body.page).includes('conv-C'), false, 'a third relay\'s session is never named');
      assert.equal(JSON.stringify(next.body.page).includes('relay-c.example.test'), false, 'nor its address');
    } finally {
      answering.stop();
    }
  } finally {
    fx.stop();
  }
});

test('owner_page with usage: a relay whose last asking failed shows as unreachable; the page without usage leaves that out', async () => {
  const fx = setup({
    activity: (entry) => (entry.relayId === THIRD
      ? Promise.reject(new RemoteRelayError(CODES.offline, 'The relay did not answer in 5 s.'))
      : { sessions: [], cards: [] }),
  });
  try {
    await fx.page();
    await tick();
    await tick();
    assert.ok(fx.sent.some((row) => row.path === PATHS.project_activity && row.relayId === THIRD), 'relay C was asked');
    const third = (page) => page.activity.find((entry) => entry.relayId === THIRD);
    const plain = (await fx.page()).body.page;
    assert.equal(third(plain).reachable, true, 'the page alone shows what is kept');
    const counted = (await fx.page({ usage: true })).body.page;
    assert.deepEqual(third(counted), { relayId: THIRD, name: 'relay C', reachable: false, seenAt: null, counts: { sessionsRunning: 0, sessionsTotal: 0, cardsOpen: 0 } }, 'the usage read says relay C is asleep, with its count line only');
  } finally {
    fx.stop();
  }
});
