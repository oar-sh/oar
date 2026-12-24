import test from 'node:test';
import assert from 'node:assert/strict';

import { admitSessionWrite, agentSessionReach, findConversation } from './agent-session-reach.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { markRemoteRelayLoopbackRequest } from './remote-relay-inbound.mjs';
import { CLI_AGENT_PRINCIPAL, OWNER_PRINCIPAL, agentPrincipal, peerPrincipal } from './relay-principal-test-harness.mjs';
import { AGENT_SESSION_WRITE_KINDS, AUTH_ERROR_CODES, agentSessionRefusal } from '../../shared/relay-route-policy.mjs';

const LOCAL_ORIGIN = (conversationId) => JSON.stringify({ relayId: 'relay-kiln', relayName: 'kiln', conversationId, hops: 0, local: true });
const PAIRED_ORIGIN = (conversationId) => JSON.stringify({ relayId: 'relay-glaze', relayName: 'glaze', conversationId, hops: 1 });

const ROWS = [
  { id: 'conv-wheel', sdk_session_id: 'sdk-wheel', status: 'active' },
  { id: 'conv-slip', status: 'active', origin_json: LOCAL_ORIGIN('conv-wheel') },
  { id: 'conv-bisque', status: 'active', archived: 1, origin_json: LOCAL_ORIGIN('conv-wheel') },
  { id: 'conv-raku', status: 'active', origin_json: PAIRED_ORIGIN('conv-wheel') },
  { id: 'conv-glaze', status: 'active', origin_json: LOCAL_ORIGIN('conv-other') },
  { id: 'conv-plain', status: 'active' },
  { id: 'conv-broken', status: 'active', origin_json: '{not json' },
  // Started here by an agent whose conversation the origin does not name.
  { id: 'conv-loose', status: 'active', origin_json: JSON.stringify({ relayId: 'relay-kiln', relayName: 'kiln', hops: 0, local: true }) },
];

function fakeStmts(rows = ROWS) {
  const live = rows.filter((row) => row.status !== 'deleted');
  return {
    getConv: { get: (id) => live.find((row) => row.id === id) || null },
    getConvBySdkSessionId: { get: (id) => live.find((row) => row.sdk_session_id === id) || null },
  };
}

function request(principal, { loopback = false } = {}) {
  const req = { headers: {}, body: {} };
  if (principal) tagPrincipal(req, principal);
  if (loopback) markRemoteRelayLoopbackRequest(req);
  return req;
}

function recorder() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}

function admit(principal, requestedId, { kind = 'settings', loopback = false, stmts = fakeStmts() } = {}) {
  const res = recorder();
  const admitted = admitSessionWrite(request(principal, { loopback }), res, { stmts, requestedId, kind });
  return { admitted, res };
}

test('the person, the loopback, internal calls and paired relays pass unchanged, without a lookup', () => {
  const lookups = [];
  const stmts = { getConv: { get: (id) => { lookups.push(id); return null; } }, getConvBySdkSessionId: { get: () => null } };
  const callers = [
    [OWNER_PRINCIPAL, false],
    [{ kind: 'browser', sessionId: 'b-1' }, false],
    [{ kind: 'internal' }, false],
    [{ kind: 'internal', origin: 'pipelines', conversationId: 'conv-wheel' }, false],
    [peerPrincipal({ id: 'e-1', relayId: 'relay-glaze', name: 'glaze' }), false],
    [agentPrincipal('conv-wheel'), true],
    [CLI_AGENT_PRINCIPAL, true],
  ];
  for (const [principal, loopback] of callers) {
    const { admitted, res } = admit(principal, ' conv-plain ', { loopback, stmts });
    assert.deepEqual(admitted, { id: 'conv-plain' }, JSON.stringify(principal));
    assert.equal(res.body, null);
  }
  assert.deepEqual(lookups, [], 'nobody but an agent token\'s own request is looked up');
});

test('an agent token: its own session, by id or by sdk session id, and the one it started, archived too', () => {
  const agent = agentPrincipal('conv-wheel');
  assert.deepEqual(admit(agent, 'conv-wheel').admitted, { id: 'conv-wheel' });
  assert.deepEqual(admit(agent, 'sdk-wheel').admitted, { id: 'conv-wheel' }, 'acts on the resolved row');
  assert.deepEqual(admit(agent, 'conv-slip').admitted, { id: 'conv-slip' });
  assert.deepEqual(admit(agent, 'conv-bisque').admitted, { id: 'conv-bisque' });
});

test('an agent token: any other session is refused before anything, the cli token for every session', () => {
  const agent = agentPrincipal('conv-wheel');
  for (const id of ['conv-raku', 'conv-glaze', 'conv-plain', 'conv-broken', 'conv-loose']) {
    const { admitted, res } = admit(agent, id);
    assert.equal(admitted, null, id);
    assert.equal(res.statusCode, 403, id);
    assert.equal(res.body.code, AUTH_ERROR_CODES.relayToolRequired, id);
  }
  for (const id of ['conv-wheel', 'conv-slip', 'conv-loose']) {
    const { admitted, res } = admit(CLI_AGENT_PRINCIPAL, id);
    assert.equal(admitted, null, id);
    assert.equal(res.statusCode, 403, id);
  }
  // The child's agent does not reach its parent.
  assert.equal(admit(agentPrincipal('conv-slip'), 'conv-wheel').res.statusCode, 403);
});

test('an agent token: an unknown, empty or deleted id is 404', () => {
  const stmts = fakeStmts([...ROWS, { id: 'conv-gone', status: 'deleted', origin_json: LOCAL_ORIGIN('conv-wheel') }]);
  for (const id of ['conv-none', '', '   ', null, undefined, 'conv-gone']) {
    const { admitted, res } = admit(agentPrincipal('conv-wheel'), id, { stmts });
    assert.equal(admitted, null, String(id));
    assert.equal(res.statusCode, 404, String(id));
  }
  const throwing = { getConv: { get: () => { throw new Error('locked'); } } };
  assert.equal(admit(agentPrincipal('conv-wheel'), 'conv-wheel', { stmts: throwing }).res.statusCode, 404);
  assert.equal(findConversation(null, 'conv-wheel'), null);
});

test('agentSessionReach names the reach; a claimed local origin of another caller or none counts as other', () => {
  const direct = request(agentPrincipal('conv-wheel'));
  assert.equal(agentSessionReach(direct, ROWS[0]), 'own');
  assert.equal(agentSessionReach(direct, ROWS[1]), 'started');
  assert.equal(agentSessionReach(direct, ROWS[3]), 'other');
  assert.equal(agentSessionReach(direct, { id: 'conv-x', origin_json: JSON.stringify({ local: 'true', conversationId: 'conv-wheel' }) }), 'other');
  assert.equal(agentSessionReach(direct, { id: 'conv-x', origin_json: JSON.stringify({ local: true, conversationId: 'conv-wheel-2' }) }), 'other');
  assert.equal(agentSessionReach(direct, null), 'other');
  assert.equal(agentSessionReach(request(OWNER_PRINCIPAL), ROWS[5]), 'free');
  assert.equal(agentSessionReach(request(agentPrincipal('conv-wheel'), { loopback: true }), ROWS[5]), 'free');
});

test('the refusal: a code and a way out per kind, the requested id only, nothing of the target', () => {
  assert.deepEqual([...AGENT_SESSION_WRITE_KINDS].sort(), ['archive', 'billing', 'person', 'settings', 'stop']);
  const expected = {
    settings: [AUTH_ERROR_CODES.relayToolRequired, /relay_tool update_session/],
    archive: [AUTH_ERROR_CODES.relayToolRequired, /relay_tool archive/],
    stop: [AUTH_ERROR_CODES.relayToolRequired, /relay_tool stop/],
    billing: [AUTH_ERROR_CODES.relayToolRequired, /relay_tool send and its provider argument/],
    person: [AUTH_ERROR_CODES.personRequired, /owner's/],
  };
  const stmts = fakeStmts([{ id: 'conv-secret', status: 'active', title: 'Glaze recipes', cwd: '/home/dev/kiln' }]);
  for (const [kind, [code, way]] of Object.entries(expected)) {
    const { res } = admit(agentPrincipal('conv-wheel'), 'conv-secret', { kind, stmts });
    assert.equal(res.body.code, code, kind);
    assert.equal(res.body.session, 'conv-secret', kind);
    assert.equal(res.body.ok, false);
    assert.match(res.body.error, way, kind);
    assert.match(res.body.error, /^Session conv-secret is neither this agent's own session nor one it started: .* Nothing was changed\.$/);
    assert.doesNotMatch(JSON.stringify(res.body), /Glaze recipes|\/home\/dev\/kiln/, kind);
  }
  // An unknown kind falls back to the owner's; the id is cut to a safe shape.
  assert.equal(agentSessionRefusal('nope', 'x').code, AUTH_ERROR_CODES.personRequired);
  assert.equal(agentSessionRefusal('stop', 'a<b>"c\n').session, 'abc');
  assert.equal(agentSessionRefusal('stop', 'x'.repeat(200)).session.length, 80);
  assert.equal(agentSessionRefusal('stop', '').session, 'unknown');
});
