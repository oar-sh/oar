import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CLI_AGENT_PRINCIPAL, agentPrincipal, peerPrincipal } from '../services/relay-principal-test-harness.mjs';
import { AUTH_ERROR_CODES } from '../../shared/relay-route-policy.mjs';
import { WIN, setup } from './sessions-routes-session-settings-test-harness.mjs';

// The session routes an agent token may call directly for its own session
// and the sessions it started, and no other (agent-session-reach.mjs): the
// settings, lifecycle, read and group routes, against the REAL schema. The
// person, the relay_tool loopback, internal calls and paired relays are
// unchanged. Titles, folders and groups are fictional.

const RELAY_TOOL = AUTH_ERROR_CODES.relayToolRequired;
const PERSON = AUTH_ERROR_CODES.personRequired;

let tempRoot = '';
let SHELF = '';

test.before(() => {
  tempRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-session-routes-')));
  SHELF = path.join(tempRoot, 'shelf');
  fs.mkdirSync(SHELF);
});

test.after(() => {
  if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
});

function compactSpy() {
  const calls = [];
  const fn = (id) => {
    calls.push(id);
    return { sourceConversationId: id, targetConversationId: `${id}-next`, runtimeSessionId: 'rs-next', summarySeed: 'The kiln log so far.' };
  };
  return { calls, fn };
}

// Every table's rows: a refusal writes nothing anywhere.
function snapshot(db) {
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all();
  return JSON.stringify(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
}

async function boot() {
  const compact = compactSpy();
  const fx = setup({ sdkSessionId: 'sdk-kiln', deps: { createCompactedConversation: compact.fn } });
  const { lead, child } = await fx.agentMade();
  const stranger = await fx.bootstrap({ title: 'Stranger chat' });
  fx.compact = compact;
  fx.lead = lead;
  fx.child = child;
  fx.stranger = stranger;
  fx.state = () => [snapshot(fx.db), fx.emitted.length, fx.calls.length, compact.calls.length];
  return fx;
}

// One gated route each: its key, the refusal's code, a body that succeeds,
// what to set up first and how to see that it did its work.
const ROUTES = [
  {
    name: 'rename',
    group: 'title/folder/group',
    key: 'PATCH /api/conversation/:id',
    code: RELAY_TOOL,
    body: () => ({ title: 'Bowl notes' }),
    did: (fx, id) => fx.row(id).title === 'Bowl notes',
  },
  {
    name: 'workspace root',
    group: 'title/folder/group',
    key: 'POST /api/conversation/:id/workspace-root',
    code: RELAY_TOOL,
    body: () => ({ rootPath: SHELF }),
    did: (fx, id) => fx.calls.some(([what, conv, root]) => what === 'persist' && conv === id && root === SHELF),
  },
  {
    name: 'relaunch in a workspace root',
    group: 'title/folder/group',
    key: 'POST /api/conversation/:id/relaunch-with-workspace-root',
    code: RELAY_TOOL,
    body: () => ({ rootPath: SHELF }),
    did: (fx, id) => fx.calls.some(([what, conv, root]) => what === 'persist' && conv === id && root === SHELF),
  },
  {
    name: 'into a group',
    group: 'title/folder/group',
    key: 'PUT /api/conversation/:id/group',
    code: RELAY_TOOL,
    prepare: (fx) => { fx.shelfGroup = fx.conversationGroups.createGroup({ name: 'Drying shelf' }).id; },
    body: (fx) => ({ groupId: fx.shelfGroup }),
    did: (fx, id) => fx.conversationGroups.membershipsOf([id])?.[id]?.groupId === fx.shelfGroup
      || JSON.stringify(fx.conversationGroups.membershipsOf([id])).includes(fx.shelfGroup),
  },
  {
    name: 'out of a group',
    group: 'title/folder/group',
    key: 'DELETE /api/conversation/:id/group',
    code: RELAY_TOOL,
    prepare: (fx, id) => { fx.shelfGroup = fx.conversationGroups.createGroup({ name: 'Glaze rack', conversationIds: [id] }).id; },
    body: () => ({}),
    did: (fx, id) => !JSON.stringify(fx.conversationGroups.membershipsOf([id]) || {}).includes(fx.shelfGroup),
  },
  {
    name: 'archive',
    group: 'archive',
    key: 'POST /api/conversation/:id/archive',
    code: RELAY_TOOL,
    body: () => ({}),
    did: (fx, id) => Number(fx.row(id).archived) === 1,
  },
  {
    name: 'unarchive',
    group: 'person-only',
    key: 'POST /api/conversation/:id/unarchive',
    code: PERSON,
    prepare: (fx, id) => { fx.db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run(id); },
    body: () => ({}),
    did: (fx, id) => Number(fx.row(id).archived) === 0,
  },
  {
    name: 'compact',
    group: 'person-only',
    key: 'POST /api/conversation/:id/compact',
    code: PERSON,
    body: () => ({}),
    did: (fx, id) => fx.compact.calls.includes(id),
  },
  {
    name: 'draft',
    group: 'person-only',
    key: 'PATCH /api/conversation/:id/draft',
    code: PERSON,
    body: () => ({ draftText: 'Trim the foot ring', clientId: 'client-potter' }),
    did: (fx, id) => JSON.stringify(fx.row(id)).includes('Trim the foot ring'),
  },
  {
    name: 'pin',
    group: 'person-only',
    key: 'PATCH /api/conversation/:id/message/:messageId/pin',
    code: PERSON,
    prepare: (fx, id) => {
      fx.db.prepare(`INSERT INTO messages (id, conversation_id, role, text, timestamp) VALUES (?, ?, 'user', 'Centre the clay', '2026-12-01T10:00:00.000Z')`).run(`msg-${id}`, id);
    },
    params: (id) => ({ messageId: `msg-${id}` }),
    body: () => ({ pinned: true }),
    did: (fx, id) => !!fx.db.prepare('SELECT pinned_at FROM messages WHERE id = ?').get(`msg-${id}`)?.pinned_at,
  },
];

async function hit(fx, route, id, options = {}) {
  await route.prepare?.(fx, id);
  return fx.call(route.key, { params: { id, ...(route.params?.(id) || {}) }, body: route.body(fx, id), ...options });
}

for (const route of ROUTES) {
  test(`${route.name}: an agent token on another session is refused before anything, with the way out`, async () => {
    const fx = await boot();
    // The child's agent on its parent, on a session of nobody's making, and the cli token on the child.
    for (const [id, principal] of [[fx.lead, agentPrincipal(fx.child)], [fx.stranger, agentPrincipal(fx.lead)], [fx.child, CLI_AGENT_PRINCIPAL]]) {
      await route.prepare?.(fx, id);
      const before = fx.state();
      const refused = await fx.call(route.key, { params: { id, ...(route.params?.(id) || {}) }, body: route.body(fx, id), principal });
      assert.equal(refused.status, 403, `${id}: ${JSON.stringify(refused.body)}`);
      assert.equal(refused.body.code, route.code);
      assert.equal(refused.body.session, id);
      assert.match(refused.body.error, /neither this agent's own session nor one it started.*Nothing was changed\.$/);
      assert.doesNotMatch(refused.body.error, /Owner chat|Agent chat|Stranger chat|shelf/i, 'names no title or folder');
      assert.deepEqual(fx.state(), before, `${id}: no write, no event, no call`);
      assert.equal(route.did(fx, id), false);
    }
  });

  test(`${route.name}: an agent token on its own session and on one it started is let through`, async () => {
    for (const [target, caller] of [['child', 'child'], ['child', 'lead']]) {
      const fx = await boot();
      const id = fx[target];
      const done = await hit(fx, route, id, { principal: agentPrincipal(fx[caller]) });
      assert.equal(done.status, 200, `${caller} on ${target}: ${JSON.stringify(done.body)}`);
      assert.equal(route.did(fx, id), true, `${caller} on ${target}`);
    }
  });
}

// The person, the loopback (relay_tool, carrying a token of another
// conversation), the relay's internal calls and a paired relay's key: each
// as before, on one route of every group.
const FREE_CALLERS = {
  person: {},
  loopback: { loopback: true },
  internal: { principal: { kind: 'internal' } },
  'a pipeline step': { principal: { kind: 'internal', origin: 'pipelines', conversationId: 'conv-elsewhere' } },
};
for (const group of ['title/folder/group', 'archive', 'person-only']) {
  const route = ROUTES.find((candidate) => candidate.group === group && candidate.name !== 'unarchive');
  for (const [who, options] of Object.entries(FREE_CALLERS)) {
    test(`${group} (${route.name}): ${who} acts on any session as before`, async () => {
      const fx = await boot();
      const done = await hit(fx, route, fx.stranger, options);
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.equal(route.did(fx, fx.stranger), true);
    });
  }
}

test('a paired relay\'s key reaches the routes as before: archive goes through, the owner\'s routes answer as they did', async () => {
  const fx = await boot();
  const peer = { principal: peerPrincipal(WIN) };
  const archive = ROUTES.find((route) => route.name === 'archive');
  const archived = await hit(fx, archive, fx.stranger, peer);
  assert.notEqual(archived.body?.code, RELAY_TOOL);
  assert.doesNotMatch(JSON.stringify(archived.body), /neither this agent's own session/);
  for (const route of ROUTES) {
    const fresh = await boot();
    const answer = await hit(fresh, route, fresh.stranger, peer);
    assert.doesNotMatch(JSON.stringify(answer.body), /neither this agent's own session/, route.name);
  }
});

test('an agent token names its own session by its sdk session id: the row it resolves is checked and changed', async () => {
  const fx = await boot();
  fx.db.prepare('UPDATE conversations SET sdk_session_id = ? WHERE id = ?').run('sdk-wheel', fx.child);
  fx.db.prepare('UPDATE conversations SET sdk_session_id = ? WHERE id = ?').run('sdk-kick', fx.lead);
  const own = await fx.call('PATCH /api/conversation/:id', { params: { id: 'sdk-wheel' }, body: { title: 'Bowl notes' }, principal: agentPrincipal(fx.child) });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(fx.row(fx.child).title, 'Bowl notes');
  const before = fx.state();
  const other = await fx.call('PATCH /api/conversation/:id', { params: { id: 'sdk-kick' }, body: { title: 'Bowl notes' }, principal: agentPrincipal(fx.child) });
  assert.equal(other.status, 403);
  assert.equal(other.body.session, 'sdk-kick');
  assert.deepEqual(fx.state(), before);
});

test('the workspace root: refused calls take nothing of the target\'s rate limit and reveal nothing of the allow-list', async () => {
  const fx = await boot();
  for (let i = 0; i < 10; i += 1) {
    const refused = await fx.call('POST /api/conversation/:id/workspace-root', { params: { id: fx.lead }, body: { rootPath: '/nowhere/kiln' }, principal: agentPrincipal(fx.child) });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, RELAY_TOOL);
  }
  const owner = await fx.call('POST /api/conversation/:id/workspace-root', { params: { id: fx.lead }, body: { rootPath: SHELF } });
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
});

test('a rename of an id nobody has is 404 for everyone, and nothing is made', async () => {
  const fx = await boot();
  const count = () => fx.db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n;
  const before = count();
  for (const options of [{}, { principal: agentPrincipal(fx.child) }, { loopback: true }, { principal: { kind: 'internal' } }]) {
    const missing = await fx.call('PATCH /api/conversation/:id', { params: { id: 'conv-never-thrown' }, body: { title: 'Ghost pot' }, ...options });
    assert.equal(missing.status, 404, JSON.stringify(options));
    assert.equal(fx.row('conv-never-thrown'), undefined);
  }
  assert.equal(count(), before);
});

test('an archived session the agent started is still its to bring back; a deleted one is 404', async () => {
  const fx = await boot();
  fx.db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run(fx.child);
  const back = await fx.call('POST /api/conversation/:id/unarchive', { params: { id: fx.child }, principal: agentPrincipal(fx.lead) });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(Number(fx.row(fx.child).archived), 0);
  fx.db.prepare(`UPDATE conversations SET status = 'deleted' WHERE id = ?`).run(fx.child);
  const before = fx.state();
  const gone = await fx.call('POST /api/conversation/:id/archive', { params: { id: fx.child }, principal: agentPrincipal(fx.lead) });
  assert.equal(gone.status, 404);
  assert.deepEqual(fx.state(), before);
});
