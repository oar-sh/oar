import test from 'node:test';
import assert from 'node:assert/strict';

import { createProviderRebind } from './provider-rebind.mjs';

// The rebind over fakes: the statements, registry, supervisor and process
// inspector the runtime hands it. Only paths that stop no process run here
// (no worker is alive), so nothing is signalled.
function harness({ providerType = 'openai', model = 'gpt-old', messages = 0, active = 0 } = {}) {
  const calls = [];
  const session = { id: 'rs-1', conversation_id: 'conv-1', sdk_session_id: 'sid-1', provider_type: providerType, provider_model: model, model };
  const stmts = {
    getRuntimeSessionByConversation: { get: (id) => (id === 'conv-1' ? { ...session } : undefined) },
    getConversationMessageCount: { get: () => ({ count: messages }) },
    getConversationActiveQueueCount: { get: () => ({ count: active }) },
    getConv: { get: () => ({ sdk_session_id: 'sid-1' }) },
    updateRuntimeSessionProvider: {
      run: (provider, providerModel, sessionModel, _at, id) => {
        calls.push(['updateRuntimeSessionProvider', provider, providerModel, sessionModel, id]);
        session.provider_model = providerModel;
        session.model = sessionModel;
      },
    },
  };
  const sessionWorkerRegistry = {
    getWorker: () => null,
    removeWorker: (sid) => calls.push(['removeWorker', sid]),
  };
  const sessionWorkerSupervisor = {
    markKilled: (sid) => calls.push(['markKilled', sid]),
    cancelPendingStart: async (sid, options) => { calls.push(['cancelPendingStart', sid, options]); return { hadPending: false }; },
    clearRestartSchedule: (sid, options) => calls.push(['clearRestartSchedule', sid, options]),
    resetHealth: (sid, options) => calls.push(['resetHealth', sid, options]),
    ensureWorker: async (sid, options) => { calls.push(['ensureWorker', sid, options]); return { ok: true }; },
  };
  const sessionWorkerProcessInspector = {
    findProcessesForSessionAsync: async () => [],
    findWindowsProcessTreeForSessionAsync: async () => [],
  };
  const deps = { stmts, sessionWorkerRegistry, sessionWorkerSupervisor, sessionWorkerProcessInspector, isProcessAlive: () => false };
  return { calls, session, deps };
}

test('only an OpenAI chat is rebound', async () => {
  const { deps, calls } = harness({ providerType: 'claude' });
  const { rebindUnstartedOpenAIConversationModel } = createProviderRebind(deps);
  await assert.rejects(rebindUnstartedOpenAIConversationModel({ conversationId: 'conv-1', model: 'gpt-new' }), /openai-runtime-session-not-found/);
  await assert.rejects(rebindUnstartedOpenAIConversationModel({ conversationId: 'conv-gone', model: 'gpt-new' }), /openai-runtime-session-not-found/);
  assert.deepEqual(calls, []);
});

test('the same model, or none, changes nothing', async () => {
  const { deps, calls } = harness();
  const { rebindUnstartedOpenAIConversationModel } = createProviderRebind(deps);
  assert.equal((await rebindUnstartedOpenAIConversationModel({ conversationId: 'conv-1', model: 'gpt-old' })).provider_model, 'gpt-old');
  assert.equal((await rebindUnstartedOpenAIConversationModel({ conversationId: 'conv-1', model: '' })).provider_model, 'gpt-old');
  assert.deepEqual(calls, []);
});

test('a chat with a message or a queued turn keeps its model', async () => {
  for (const counts of [{ messages: 1 }, { active: 1 }]) {
    const { deps, calls } = harness(counts);
    const { rebindUnstartedOpenAIConversationModel } = createProviderRebind(deps);
    await assert.rejects(rebindUnstartedOpenAIConversationModel({ conversationId: 'conv-1', model: 'gpt-new' }), /openai-session-model-locked/);
    assert.deepEqual(calls, []);
  }
});

test('an empty chat with no live worker takes the model; its kill marker is cleared and no worker is launched', async () => {
  const { deps, calls, session } = harness();
  const { rebindUnstartedOpenAIConversationModel } = createProviderRebind(deps);
  const result = await rebindUnstartedOpenAIConversationModel({ conversationId: 'conv-1', model: 'gpt-new' });
  assert.equal(result.provider_model, 'gpt-new');
  assert.equal(session.model, 'gpt-new');
  assert.deepEqual(calls, [
    ['markKilled', 'sid-1'],
    ['cancelPendingStart', 'sid-1', { wait: true }],
    ['removeWorker', 'sid-1'],
    ['clearRestartSchedule', 'sid-1', { resetKilledMarker: true }],
    ['resetHealth', 'sid-1', { clearFailureCount: false }],
    ['updateRuntimeSessionProvider', 'openai', 'gpt-new', 'gpt-new', 'rs-1'],
  ]);
});

test('deps are read at each call, not when the factory is made', async () => {
  const { deps } = harness({ providerType: 'claude' });
  const rebind = createProviderRebind(deps);
  const later = harness();
  Object.assign(deps, later.deps);
  const result = await rebind.rebindUnstartedOpenAIConversationModel({ conversationId: 'conv-1', model: 'gpt-new' });
  assert.equal(result.provider_model, 'gpt-new');
  assert.ok(later.calls.some(([name]) => name === 'updateRuntimeSessionProvider'));
});
