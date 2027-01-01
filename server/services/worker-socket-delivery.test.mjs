import test from 'node:test';
import assert from 'node:assert/strict';

import { createWorkerSocketDelivery } from './worker-socket-delivery.mjs';

// The delivery over fakes. What the runtime makes after it (the runtime
// state, the fence, the swap, the project parts, the claim checks) throws if
// read while it is made; afterwards it is read at each call.
const LATE = [
  'runtimeState',
  'workerReplacementFence',
  'claudeBillingSwapService',
  'projectParts',
  'claudeApiClaimCheck',
  'handleClaudeBillingFence',
  'copilotClaimCheck',
  'handleCopilotFence',
  'failFencedRow',
];

function harness({ runtimeState = {}, fenced = false, killed = false } = {}) {
  let made = false;
  const touched = [];
  const deps = {
    db: {},
    stmts: { findQById: { get: () => null } },
    io: { emit: () => {} },
    sessionWorkerRegistry: { getWorker: () => null, upsertWorker: () => {} },
    sessionWorkerSupervisor: {
      isKillBlocked: () => killed,
      getLifecycleState: () => ({ state: 'test' }),
      noteSessionHeartbeat: () => {},
    },
    queueCounts: () => ({ pendingCount: 0, processingCount: 0 }),
    touchCli: () => touched.push('cli'),
    wakeSessionWorkerQueue: () => {},
    runtimeLogPrefix: () => '',
  };
  const late = {
    runtimeState,
    workerReplacementFence: { isHeld: () => fenced },
  };
  for (const name of LATE) {
    Object.defineProperty(deps, name, {
      get() {
        if (!made) throw new Error(`${name} read while the delivery was made`);
        return late[name];
      },
    });
  }
  const delivery = createWorkerSocketDelivery(deps);
  made = true;
  return { delivery, touched };
}

test('hands back the delivery and the requeue of an unsent delivery', () => {
  const { delivery } = harness();
  assert.deepEqual(Object.keys(delivery).sort(), ['recoverUndeliveredSessionWorkerMessage', 'requestSessionWorkerSocketDelivery']);
});

test('a request without a session is answered before anything is read', async () => {
  const { delivery, touched } = harness();
  assert.deepEqual(await delivery.requestSessionWorkerSocketDelivery({}), { message: null, reason: 'missing-session-id' });
  assert.deepEqual(touched, []);
});

test('a killed session and a process being replaced get no work', async () => {
  const killed = await harness({ killed: true }).delivery.requestSessionWorkerSocketDelivery({ sessionId: 'session-1', pid: 41 });
  assert.equal(killed.message, null);
  assert.equal(killed.routing.blockedReason, 'session-killed');
  const fenced = await harness({ fenced: true }).delivery.requestSessionWorkerSocketDelivery({ sessionId: 'session-1', pid: 41 });
  assert.equal(fenced.message, null);
  assert.equal(fenced.routing.blockedReason, 'worker-replacement');
});

test('the runtime state of the moment pauses the delivery', async () => {
  const runtimeState = { relayPaused: false };
  const { delivery } = harness({ runtimeState });
  runtimeState.relayPaused = true;
  assert.deepEqual(await delivery.requestSessionWorkerSocketDelivery({ sessionId: 'session-1', pid: 41 }), { message: null, paused: true, reason: 'relay_paused' });
});

test('an unsent delivery without a message id or a processing row is not requeued', async () => {
  const { delivery } = harness();
  assert.equal(await delivery.recoverUndeliveredSessionWorkerMessage({ pending: {} }), false);
  assert.equal(await delivery.recoverUndeliveredSessionWorkerMessage({ pending: { messageId: 'q-1' } }), false);
});

// A whole delivery against the real schema and claim: the settings that ride along.
async function deliverOnce({ toolsJson, safetyCheckTimeoutMinutes }) {
  const { default: Database } = await import('better-sqlite3');
  const { applySchema } = await import('../db-schema.mjs');
  const { createSessionRepository } = await import('../repositories/session-repository.mjs');
  const { createMessageRepository } = await import('../repositories/message-repository.mjs');
  const NOW = '2026-12-01T12:00:00.000Z';
  const db = new Database(':memory:');
  applySchema(db);
  db.prepare(`INSERT INTO conversations (id, title, sdk_session_id, created_at, updated_at, tools_json) VALUES ('conv-d', 'Delivery', 'sid-d', ?, ?, ?)`).run(NOW, NOW, toolsJson);
  db.prepare(`INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, runtime_key, model, provider_type, provider_model, created_at, last_used_at)
    VALUES ('rs-d', 'conv-d', 'sid-d', 'rs-d', 'model-x', 'github', 'model-x', ?, ?)`).run(NOW, NOW);
  db.prepare(`INSERT INTO queue (id, conversation_id, runtime_session_id, text, status, timestamp, owner_sdk_session_id, model)
    VALUES ('q-d', 'conv-d', 'rs-d', 'hello', 'pending', ?, 'sid-d', 'model-x')`).run(NOW);
  const delivery = createWorkerSocketDelivery({
    db,
    stmts: { ...createSessionRepository(db), ...createMessageRepository(db) },
    io: { emit: () => {} },
    sessionWorkerRegistry: { getWorker: () => null, upsertWorker: () => {} },
    sessionWorkerSupervisor: { isKillBlocked: () => false, getLifecycleState: () => null, noteSessionHeartbeat: () => {}, markProcessing: () => {} },
    queueCounts: () => ({ pendingCount: 0, processingCount: 1 }),
    touchCli: () => {},
    hydrateAttachment: (value) => value,
    ensureRuntimeSessionBinding: () => null,
    configuredConversationSessionMode: 'conversation-bound',
    normalizeRelayMode: (value) => value || 'agent',
    DEFAULT_RELAY_MODE: 'agent',
    getCursorProviderSettings: () => ({}),
    getClaudeCloudProviderSettings: () => ({}),
    getBackgroundTaskTimeoutMinutes: () => 0,
    getTurnCeilingMinutes: () => 0,
    getClaudeBackgroundCommandLimitMinutes: () => 0,
    ...(safetyCheckTimeoutMinutes === undefined ? {} : { getClaudeSafetyCheckTimeoutMinutes: () => safetyCheckTimeoutMinutes }),
    claudeAttributionForConversation: () => null,
    deepseekAttributionForConversation: () => null,
    wakeSessionWorkerQueue: () => {},
    runtimeLogPrefix: () => '',
    runtimeState: {},
    workerReplacementFence: { isHeld: () => false },
    claudeBillingSwapService: { takeSwapNote: () => null },
    projectParts: { sessionHint: () => null },
  });
  const result = await delivery.requestSessionWorkerSocketDelivery({ sessionId: 'sid-d', pid: 4242 });
  db.close();
  return result;
}

test('a delivery carries the session\'s tool selection next to its other settings', async () => {
  const allOn = { relay_tool: true, preview: true, 'builtin.shell': true, 'builtin.edit': true, 'builtin.read': true, 'builtin.web': true, 'builtin.subagents': true, 'builtin.skills': true };
  const off = await deliverOnce({ toolsJson: '{"relay_tool":false,"builtin.edit":false}' });
  assert.equal(off.message?.id, 'q-d', JSON.stringify(off));
  assert.deepEqual(off.settings.sessionTools, { ...allOn, relay_tool: false, 'builtin.edit': false });
  const before = await deliverOnce({ toolsJson: '' });
  assert.deepEqual(before.settings.sessionTools, allOn, 'a session from before the selection: every tool on');
});

test('a maintenance hold pauses the delivery to every session until it ends', async () => {
  let hold = { since: '2030-01-01T02:00:00.000Z', phase: 'waiting', by: { pipeline: 'night-maintenance', run: 7 } };
  const runtimeState = { relayPaused: false, relayShutdownQueued: false, maintenanceHold: () => hold };
  const { delivery } = harness({ runtimeState });
  for (const sessionId of ['session-1', 'session-2']) {
    assert.deepEqual(await delivery.requestSessionWorkerSocketDelivery({ sessionId, pid: 41 }), { message: null, paused: true, reason: 'relay_maintenance_hold' });
  }
  // The hold ended: the gate after it answers again.
  hold = null;
  runtimeState.tunnelState = { blocking: true };
  assert.equal((await delivery.requestSessionWorkerSocketDelivery({ sessionId: 'session-1', pid: 41 })).reason, 'ssh_tunnel_required');
});

test('a delivery carries the Safety check timeout in ms: the saved minutes, 10 by default, and 0 as the 8 h of any question', async () => {
  assert.equal((await deliverOnce({ toolsJson: '', safetyCheckTimeoutMinutes: 3 })).settings.claudeSafetyCheckTimeoutMs, 3 * 60_000);
  assert.equal((await deliverOnce({ toolsJson: '' })).settings.claudeSafetyCheckTimeoutMs, 10 * 60_000);
  assert.equal((await deliverOnce({ toolsJson: '', safetyCheckTimeoutMinutes: 0 })).settings.claudeSafetyCheckTimeoutMs, 8 * 60 * 60_000);
});
