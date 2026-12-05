import test from 'node:test';
import assert from 'node:assert/strict';

import { buildDequeuedRelayMessage } from './messages-worker-claim-routes.mjs';
import { permissionModeForRelayMode } from '../claude-worker/claude-sdk-adapter.mjs';

function deliver(projectRefJson, { throws = false, relayMode } = {}) {
  const stmts = {
    getRuntimeSessionById: { get: () => ({ id: 'rs-1', provider_type: 'claude' }) },
    setQueueRuntimeSession: { run: () => {} },
    getConvAnyStatus: {
      get: (id) => {
        if (throws) throw new Error('no such table');
        return id === 'conv-1' ? { id, project_ref_json: projectRefJson } : null;
      },
    },
  };
  return buildDequeuedRelayMessage({
    msg: {
      id: 'q-1', conversation_id: 'conv-1', runtime_session_id: 'rs-1', is_new_conversation: 0,
      model: 'model-a', text: 'Read the project', status: 'pending', timestamp: '2026-01-01T00:00:00.000Z',
      relay_mode: relayMode,
    },
    stmts,
    ensureRuntimeSessionBinding: () => ({ id: 'rs-1', provider_type: 'claude' }),
    normalizeRelayMode: (value) => value || 'agent',
    defaultRelayMode: 'agent',
    defaultModel: 'model-a',
  });
}

test('a delivered message says whether its conversation is a read-only import', () => {
  assert.equal(deliver('{"projectId":"proj-1","importer":true}').readOnlyImport, true);
  assert.equal(deliver('{"projectId":"proj-1"}').readOnlyImport, false);
  assert.equal(deliver('{"projectId":"proj-1","importer":"yes"}').readOnlyImport, false);
  assert.equal(deliver(null).readOnlyImport, false);
  assert.equal(deliver('{broken').readOnlyImport, false);
  assert.equal(deliver('{"importer":true}', { throws: true }).readOnlyImport, false);
});

test('an import session\'s message is delivered in agent mode, whatever mode its row was queued in', () => {
  for (const mode of ['plan', 'ask', 'autopilot', 'agent', undefined]) {
    assert.equal(deliver('{"projectId":"proj-1","importer":true}', { relayMode: mode }).relayMode, 'agent', String(mode));
  }
  // Any other session keeps its row's mode.
  assert.equal(deliver('{"projectId":"proj-1"}', { relayMode: 'plan' }).relayMode, 'plan');
  assert.equal(deliver(null, { relayMode: 'ask' }).relayMode, 'ask');
});

test('an import claim reaches the Claude CLI read-only and in its normal permission mode, never plan', () => {
  // A row queued in plan (an import started before agent mode, or a person's send naming plan).
  for (const mode of ['plan', 'ask', 'autopilot', 'agent', undefined]) {
    const delivered = deliver('{"projectId":"proj-1","importer":true}', { relayMode: mode });
    assert.equal(delivered.readOnlyImport, true, String(mode));
    assert.equal(permissionModeForRelayMode(delivered.relayMode), 'default', String(mode));
  }
  assert.equal(permissionModeForRelayMode(deliver('{"projectId":"proj-1"}', { relayMode: 'plan' }).relayMode), 'plan');
});
