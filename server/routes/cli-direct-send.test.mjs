import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

import { makeRouteDeps, captureRoutes, invokeRoute } from './messages-routes-test-harness.mjs';
import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { CLI_AGENT_PRINCIPAL, OWNER_PRINCIPAL, agentPrincipal, peerPrincipal } from '../services/relay-principal-test-harness.mjs';
import { markRemoteRelayLoopbackRequest } from '../services/remote-relay-inbound.mjs';
import { setAgentSessionRefusalLogger } from '../services/agent-session-reach.mjs';
import { writeConversationTools } from '../services/session-tools-service.mjs';
import {
  CLI_DIRECT_SEND_SETTING_KEY,
  HOST_SCRIPT_SEND_ARCHIVED_CODE,
  HOST_SCRIPT_SEND_CHANGE_CODE,
  directSendRulesNow,
  hostScriptSendChanges,
  readCliDirectSend,
} from '../services/cli-direct-send-setting.mjs';
import { AUTH_ERROR_CODES, agentDirectSendRefusal } from '../../shared/relay-route-policy.mjs';

// Settings → Security → "Direct prompts from host scripts" on POST
// /api/message, against the real routes and schema, with the setting read
// from app_settings (no rules injected). Off: the cli token is refused as
// every agent token is. On: the cli token's prompt is queued as the session
// stands; a model, effort, mode, provider, billing, context tier or image
// change and an archived target are refused before any effect. A session's
// own token stays refused either way. The person, relay_tool's loopback and a
// paired relay are not affected. Titles, ids and folders are fictional.

const MODEL = 'claude-sonnet-5-5';
const OTHER_MODEL = 'claude-opus-5-6';
const NOW = '2026-12-01T09:00:00.000Z';
const WHEEL = 'conv-wheel';
const KILN = 'conv-kiln';
const SELF_ID = 'relay-instance-self';
const PEER = { id: 'r-peer', relayId: 'relay-id-peer', name: 'peer-test', url: 'https://relay-b.example.test', epoch: 0 };
const PEER_ORIGIN = { relayId: PEER.relayId, relayName: PEER.name, relayUrl: PEER.url, conversationId: 'conv-far', provider: 'claude', model: MODEL, hops: 1 };

function boot({ setting, archived = [], relayToolOff = [], cd = false } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  for (const id of [WHEEL, KILN]) {
    db.prepare(`
      INSERT INTO conversations (id, title, sdk_session_id, status, archived, draft_text, preferred_model, preferred_relay_mode, preferred_reasoning_effort, created_at, updated_at)
      VALUES (?, ?, ?, 'active', ?, 'half a note', ?, 'agent', 'medium', ?, ?)
    `).run(id, `Chat ${id}`, id, archived.includes(id) ? 1 : 0, MODEL, NOW, NOW);
    db.prepare(`
      INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, strategy, runtime_key, model, provider_type, provider_model, status, created_at, last_used_at)
      VALUES (?, ?, ?, 'isolated', ?, ?, 'claude', ?, 'active', ?, ?)
    `).run(`rs-${id}`, id, id, `key-${id}`, MODEL, MODEL, NOW, NOW);
  }
  for (const id of relayToolOff) writeConversationTools(db, id, { relay_tool: false });
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db), ...createQuestionRepository(db) };
  const setSetting = (value) => {
    if (value === undefined) db.prepare('DELETE FROM app_settings WHERE key = ?').run(CLI_DIRECT_SEND_SETTING_KEY);
    else stmts.upsertAppSetting.run(CLI_DIRECT_SEND_SETTING_KEY, value, NOW);
  };
  setSetting(setting);
  const emitted = [];
  const emit = (event, payload) => emitted.push({ event, payload });
  const stored = [];
  const billingCalls = [];
  const rootChanges = [];
  const claudeSettings = { enabled: true, model: MODEL, models: [MODEL, OTHER_MODEL], availableModels: [MODEL, OTHER_MODEL], effortsByModel: {} };
  const deps = makeRouteDeps({
    db,
    stmts,
    io: { emit, volatile: { emit } },
    uuidv4: () => crypto.randomUUID(),
    ts: () => new Date().toISOString(),
    MAX_UPLOAD_ATTACHMENTS: 4,
    ensureSessionId: () => 'client-1',
    DEFAULT_RELAY_MODE: 'agent',
    configuredConversationSessionMode: 'isolated',
    collectReferenceAttachmentsFromText: () => ({ attachments: [], skipped: 0 }),
    attachmentSummary: () => '',
    linkUploadReferences: () => {},
    maybeApplyWorkspaceRootFromMessage: (text) => {
      if (!cd || !/^cd\s/.test(String(text || ''))) return { attempted: false, changed: false };
      rootChanges.push(text);
      return { attempted: true, changed: true, workspaceRoot: '/home/dev/elsewhere' };
    },
    createCompactedConversation: () => null,
    persistUploadBuffer: (bytes, meta) => {
      stored.push(meta);
      return { id: `upl-${stored.length}`, sha256: 'f'.repeat(64), size: bytes.length, ...meta };
    },
    ensureRuntimeSessionBinding: (conversationId) => stmts.getRuntimeSessionByConversation.get(conversationId) || null,
    getClaudeProviderSettings: () => claudeSettings,
    getClaudeApiProviderSettings: () => claudeSettings,
    resolveRequestedReasoningEffort: (_model, effort) => ({ ok: true, effort: effort || null, supported: ['none', 'medium', 'high'] }),
    workspaceRootPayload: () => ({}),
    queueCounts: () => ({ pendingCount: 0, processingCount: 0 }),
    emitToClientsExceptSessionId: emit,
    claudeCloudSessionService: { unarchiveSessionInBackground: () => false },
    claudeBillingSwitchService: {
      checkSwitch: ({ to }) => ({ ok: true, to }),
      switchBilling: (args) => {
        billingCalls.push(args);
        return { ok: true };
      },
    },
    sendWorkerControl: () => true,
    runtimeState: {},
    remoteRelayInbound: {
      listRelays: () => [{ ...PEER, lastStatus: 'online', version: '0.9.47' }],
      selfNames: () => ['studio'],
      inboundEnabled: () => true,
      recordUnlock: () => {},
      describeRelay: () => null,
    },
  });
  const routes = captureRoutes(deps);
  const asExpress = (req) => Object.assign(req, { method: 'POST', route: { path: '/api/message' } });
  const send = (conversationId, body, principal, { headers = {}, prepare = null } = {}) => invokeRoute(routes, 'POST', '/api/message', {
    principal,
    headers,
    prepare: (req) => {
      asExpress(req);
      if (prepare) prepare(req);
    },
    body: { clientId: 'client-1', conversationId, text: 'Wedge the clay', ...body },
  });
  const count = (table, id) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE conversation_id = ?`).get(id).n;
  const runtime = (id) => db.prepare('SELECT model, provider_type AS provider, provider_model AS providerModel FROM runtime_sessions WHERE conversation_id = ?').get(id);
  const conversation = (id) => db.prepare('SELECT archived, draft_text AS draft, preferred_model AS model, preferred_relay_mode AS mode, preferred_reasoning_effort AS effort FROM conversations WHERE id = ?').get(id);
  return { db, stmts, emitted, stored, billingCalls, rootChanges, send, count, runtime, conversation, setSetting };
}

const quietRefusals = () => {
  const before = setAgentSessionRefusalLogger({ warn: () => {} });
  return () => setAgentSessionRefusalLogger(before);
};

// The callers. `loopback`: relay_tool's own send for a session (its token,
// marked by the in-process loopback); `peer`: a paired relay's agent with its key.
const CALLERS = {
  person: { principal: OWNER_PRINCIPAL },
  ownToken: { principal: agentPrincipal(KILN) },
  otherToken: { principal: agentPrincipal(WHEEL) },
  cli: { principal: CLI_AGENT_PRINCIPAL },
  loopback: {
    principal: agentPrincipal(WHEEL),
    body: { origin: { relayId: SELF_ID, relayName: 'studio', conversationId: WHEEL, hops: 0, local: true } },
    headers: { 'x-oar-remote-origin': SELF_ID, 'x-oar-remote-hops': '0' },
    prepare: (req) => markRemoteRelayLoopbackRequest(req),
  },
  peer: {
    principal: peerPrincipal(PEER),
    body: { origin: PEER_ORIGIN },
    headers: { 'x-oar-remote-origin': PEER.relayId, 'x-oar-remote-hops': '1' },
  },
};

const sendAs = (fx, who, id = KILN, body = {}) => {
  const caller = CALLERS[who];
  return fx.send(id, { ...(caller.body || {}), ...body }, caller.principal, { headers: caller.headers, prepare: caller.prepare });
};

const UNCHANGED = { model: MODEL, provider: 'claude', providerModel: MODEL };

for (const [state, setting] of [['off (no row)', undefined], ['off', '0'], ['on', '1']]) {
  const on = setting === '1';
  test(`switch ${state}: each caller's plain send, with its effects in the database`, async () => {
    const restore = quietRefusals();
    try {
      const expect = { person: 200, ownToken: 403, otherToken: 403, cli: on ? 200 : 403, loopback: 200, peer: 200 };
      for (const [who, status] of Object.entries(expect)) {
        const fx = boot({ setting });
        const answer = await sendAs(fx, who);
        assert.equal(answer.status, status, `${who}: ${JSON.stringify(answer.body)}`);
        assert.equal(fx.count('queue', KILN), status === 200 ? 1 : 0, who);
        assert.equal(fx.count('messages', KILN), status === 200 ? 1 : 0, who);
        assert.deepEqual(fx.runtime(KILN), UNCHANGED, who);
        // Only the person's own send clears the composer draft.
        assert.deepEqual(fx.conversation(KILN), { archived: 0, draft: who === 'person' ? null : 'half a note', model: MODEL, mode: 'agent', effort: 'medium' }, who);
        if (status === 403) {
          assert.equal(answer.body.code, AUTH_ERROR_CODES.relayToolRequired, who);
          assert.deepEqual(answer.body, agentDirectSendRefusal(KILN, { cli: who === 'cli' }), who);
          assert.deepEqual(fx.emitted, [], who);
        }
      }
    } finally {
      restore();
    }
  });
}

test('the refusal names the setting for the cli token, next to relay_tool, and not for a session token', async () => {
  const restore = quietRefusals();
  try {
    const fx = boot();
    const cli = await sendAs(fx, 'cli');
    assert.match(cli.body.error, /relay_tool send/);
    assert.match(cli.body.error, /Settings → Security → "Direct prompts from host scripts"/);
    assert.match(cli.body.error, /Nothing was sent\.$/);
    for (const who of ['ownToken', 'otherToken']) {
      const answer = await sendAs(fx, who);
      assert.match(answer.body.error, /relay_tool send/, who);
      assert.doesNotMatch(answer.body.error, /Direct prompts|Settings/, who);
    }
  } finally {
    restore();
  }
});

test('switch on: a session token stays refused for its own session and with relay_tool off', async () => {
  const restore = quietRefusals();
  try {
    const fx = boot({ setting: '1', relayToolOff: [KILN, WHEEL] });
    for (const [principal, id] of [[agentPrincipal(KILN), KILN], [agentPrincipal(WHEEL), WHEEL], [agentPrincipal(WHEEL), KILN]]) {
      const answer = await fx.send(id, {}, principal);
      assert.equal(answer.status, 403, JSON.stringify(answer.body));
      assert.doesNotMatch(answer.body.error, /Direct prompts/);
      assert.equal(fx.count('queue', id), 0);
    }
    assert.equal((await sendAs(fx, 'cli')).status, 200);
  } finally {
    restore();
  }
});

test('the setting is read on every send: switched on and off between sends, no restart', async () => {
  const restore = quietRefusals();
  try {
    const fx = boot();
    const steps = [[undefined, 403], ['1', 200], ['0', 403], ['1', 200], [undefined, 403]];
    for (const [index, [value, status]] of steps.entries()) {
      fx.setSetting(value);
      assert.equal((await sendAs(fx, 'cli', KILN, { text: `Batch ${index}` })).status, status, `step ${index}`);
    }
    assert.equal(fx.count('messages', KILN), 2);
  } finally {
    restore();
  }
});

test('an odd stored value or an unreadable table is off', async () => {
  const restore = quietRefusals();
  try {
    for (const value of ['', 'true', 'on', 'yes', ' 1', '1 ', '2', '01']) {
      const fx = boot({ setting: value });
      assert.equal((await sendAs(fx, 'cli')).status, 403, JSON.stringify(value));
      assert.equal(fx.count('queue', KILN), 0);
    }
    const throwing = { getAppSetting: { get: () => { throw new Error('disk I/O error'); } } };
    assert.equal(readCliDirectSend(throwing), false);
    assert.equal(readCliDirectSend(null), false);
    assert.equal(readCliDirectSend({ getAppSetting: { get: () => ({ value: 1 }) } }), false);
    assert.equal(directSendRulesNow(throwing).cliToken, false);
    assert.deepEqual(directSendRulesNow({ getAppSetting: { get: () => ({ value: '1' }) } }), { whileRelayToolOff: false, cliToken: true, ownSession: false });
  } finally {
    restore();
  }
});

// What the cli token's direct send may not set, with the switch on: each is
// refused with 409 before anything is stored, switched or emitted.
const CHANGES = [
  ['another model', { model: OTHER_MODEL }, ['model']],
  ['another effort', { reasoningEffort: 'high' }, ['effort']],
  ['another mode', { relayMode: 'plan' }, ['mode']],
  ['another mode as `mode`', { mode: 'autopilot' }, ['mode']],
  ['the other billing by provider', { provider: 'claude-api' }, ['provider']],
  ['another provider', { providerType: 'cursor' }, ['provider']],
  ['a shown billing that differs', { billing: 'claude-api' }, ['billing']],
  ['the long context tier', { contextTier: 'long_context' }, ['context tier']],
  ['images by path', { imagePaths: ['/home/dev/studio/bowl.png'] }, ['image paths']],
  ['image options', { image: { size: '1024x1024' } }, ['image options']],
  ['an image edit', { imageTarget: { messageId: 'm-1', imageId: 'img-1' } }, ['image edit']],
];

for (const [what, body, changes] of CHANGES) {
  test(`switch on: the cli token's send with ${what} is refused before any effect`, async () => {
    const fx = boot({ setting: '1' });
    const answer = await sendAs(fx, 'cli', KILN, body);
    assert.equal(answer.status, 409, JSON.stringify(answer.body));
    assert.equal(answer.body.code, HOST_SCRIPT_SEND_CHANGE_CODE);
    assert.deepEqual(answer.body.changes, changes);
    assert.match(answer.body.error, /relay_tool send/);
    assert.match(answer.body.error, /Nothing was sent\.$/);
    assert.equal(fx.count('queue', KILN), 0);
    assert.equal(fx.count('messages', KILN), 0);
    assert.deepEqual(fx.runtime(KILN), UNCHANGED);
    assert.deepEqual(fx.conversation(KILN), { archived: 0, draft: 'half a note', model: MODEL, mode: 'agent', effort: 'medium' });
    assert.deepEqual(fx.billingCalls, []);
    assert.deepEqual(fx.stored, []);
    assert.deepEqual(fx.emitted, []);
    // The person's same send is not limited by it.
    assert.notEqual((await sendAs(fx, 'person', KILN, body)).body?.code, HOST_SCRIPT_SEND_CHANGE_CODE);
  });
}

test('switch on: naming the session\'s own model, effort, mode, provider and billing is no change', async () => {
  const fx = boot({ setting: '1' });
  const answer = await sendAs(fx, 'cli', KILN, { model: MODEL.toUpperCase(), reasoningEffort: 'medium', relayMode: 'agent', provider: 'claude', billing: 'claude', contextTier: 'default', attachments: [] });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(fx.count('queue', KILN), 1);
  assert.deepEqual(fx.runtime(KILN), UNCHANGED);
  assert.deepEqual(fx.conversation(KILN), { archived: 0, draft: 'half a note', model: MODEL, mode: 'agent', effort: 'medium' });
});

test('switch on: an archived session is refused and stays archived', async () => {
  const fx = boot({ setting: '1', archived: [KILN] });
  const answer = await sendAs(fx, 'cli');
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.code, HOST_SCRIPT_SEND_ARCHIVED_CODE);
  assert.match(answer.body.error, /unarchive it in the app first/);
  assert.equal(fx.conversation(KILN).archived, 1);
  assert.equal(fx.count('queue', KILN), 0);
  assert.deepEqual(fx.emitted, []);
  // The person's send unarchives it, as before.
  assert.equal((await sendAs(fx, 'person')).status, 200);
  assert.equal(fx.conversation(KILN).archived, 0);
});

test('switch on: a "cd …" from the cli token moves no folder and queues nothing', async () => {
  const restore = quietRefusals();
  try {
    const fx = boot({ setting: '1', cd: true });
    const answer = await sendAs(fx, 'cli', KILN, { text: 'cd /home/dev/elsewhere' });
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
    assert.equal(fx.count('queue', KILN), 0);
    assert.equal(fx.count('messages', KILN), 0);
  } finally {
    restore();
  }
});

test('hostScriptSendChanges: a field left out is never a change; case and spaces do not count', () => {
  assert.deepEqual(hostScriptSendChanges({}, { model: MODEL }), []);
  assert.deepEqual(hostScriptSendChanges({ model: ` ${MODEL.toUpperCase()} ` }, { model: MODEL }), []);
  assert.deepEqual(hostScriptSendChanges({ model: OTHER_MODEL, reasoningEffort: 'low', image: {} }, { model: MODEL, reasoningEffort: 'low' }), ['model']);
  assert.deepEqual(hostScriptSendChanges({ imagePaths: '/home/dev/a.png', image: 'x' }, {}), ['image paths', 'image options']);
});
