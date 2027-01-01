import test from 'node:test';
import assert from 'node:assert/strict';

import { bootstrapExecutorFields, bootstrapOnlyAnswer, nestedCreateRefusal, peerPipelineRef } from './remote-relay-session-create.mjs';

// The pipeline executors' part of create_session (EXE-PAIRED): what the
// bootstrap is asked for, what a paired relay's bootstrap keeps, and the
// window read back from its answer.

const REF = { pipelineId: 'pl-1', pipelineKey: 'chain', runId: 'run-1', seq: 3, stepId: 'st-1', segment: 'a' };

test('bootstrapExecutorFields: the window when asked; the pipeline_ref only for a paired relay; nothing for any other create_session', () => {
  assert.deepEqual(bootstrapExecutorFields({}), {});
  assert.deepEqual(bootstrapExecutorFields(null), {});
  assert.deepEqual(bootstrapExecutorFields({ autoCompactWindow: 200000 }), { autoCompactWindow: 200000 });
  assert.deepEqual(bootstrapExecutorFields({ pipelineRef: REF, relay: { local: true } }), {}, 'this relay sets its own ref after the create');
  assert.deepEqual(bootstrapExecutorFields({ pipelineRef: REF, relay: { name: 'peer-b' }, autoCompactWindow: 0 }), { pipeline_ref: REF });
});

test('bootstrapExecutorFields: the tools policy only for this relay', () => {
  assert.deepEqual(bootstrapExecutorFields({ toolsPolicy: 'decision', relay: { local: true } }), { toolsPolicy: 'decision' });
  assert.deepEqual(bootstrapExecutorFields({ toolsPolicy: 'none', relay: { local: true }, autoCompactWindow: 300000 }), { autoCompactWindow: 300000, toolsPolicy: 'none' });
  assert.deepEqual(bootstrapExecutorFields({ toolsPolicy: 'decision', relay: { name: 'peer-b' }, pipelineRef: REF }), { pipeline_ref: REF }, 'never asked of a paired relay');
  assert.deepEqual(bootstrapExecutorFields({ toolsPolicy: '', relay: { local: true } }), {});
});

test('bootstrapExecutorFields: a step\'s MCP servers only for this relay, an empty list too', () => {
  assert.deepEqual(bootstrapExecutorFields({ stepMcp: ['docs', { server: 'wiki', tools: ['search'] }], relay: { local: true } }), { stepMcp: ['docs', { server: 'wiki', tools: ['search'] }] });
  assert.deepEqual(bootstrapExecutorFields({ stepMcp: [], relay: { local: true } }), { stepMcp: [] }, 'none turns the default-on servers off');
  assert.deepEqual(bootstrapExecutorFields({ stepMcp: ['docs'], relay: { name: 'peer-b' } }), {}, 'never asked of a paired relay');
  assert.deepEqual(bootstrapExecutorFields({ stepMcp: 'docs', relay: { local: true } }), {});
});

test('peerPipelineRef: kept for a request with a pairing\'s key whose pairing here is "full"; null otherwise', () => {
  const entries = { 'entry-full': { permission: 'full' }, 'entry-prompt': { permission: 'prompt' }, 'entry-read': { permission: 'read' } };
  const inbound = { getRelay: (id) => entries[id] || null };
  const peer = (entryId) => ({ peer: true, origin: { entryId } });
  assert.deepEqual(peerPipelineRef(peer('entry-full'), { pipeline_ref: REF }, inbound), REF);
  assert.equal(peerPipelineRef(peer('entry-prompt'), { pipeline_ref: REF }, inbound), null);
  assert.equal(peerPipelineRef(peer('entry-read'), { pipeline_ref: REF }, inbound), null);
  assert.equal(peerPipelineRef(peer('entry-gone'), { pipeline_ref: REF }, inbound), null);
  assert.equal(peerPipelineRef({ remote: true, origin: { entryId: 'entry-full' } }, { pipeline_ref: REF }, inbound), null, 'not signed with a pairing\'s key');
  assert.equal(peerPipelineRef(peer('entry-full'), { pipeline_ref: { runId: 'run-1' } }, inbound), null);
  assert.equal(peerPipelineRef(peer('entry-full'), {}, inbound), null);
  assert.equal(peerPipelineRef(peer('entry-full'), { pipeline_ref: REF }, { getRelay() { throw new Error('gone'); } }), null);
});

test('bootstrapOnlyAnswer: the window the target stored rides back; an answer without the conversation row says nothing of it', () => {
  const base = { session: 'conv-1', provider: 'claude', model: 'claude-opus-5-5', mode: 'agent' };
  assert.equal(bootstrapOnlyAnswer({ conversation: { auto_compact_window: 200000 } }, base).autoCompactWindow, 200000);
  assert.equal(bootstrapOnlyAnswer({ conversation: { auto_compact_window: null } }, base).autoCompactWindow, null);
  assert.equal('autoCompactWindow' in bootstrapOnlyAnswer({ conversation: { id: 'conv-1' } }, base), false);
  assert.equal('autoCompactWindow' in bootstrapOnlyAnswer({}, base), false);
});

test('nestedCreateRefusal: a session with an origin is refused unless the owner allowed it; storage it cannot read is left to the caller', () => {
  const relay = { name: 'this' };
  const repo = (origin, allowed) => ({ getConversationOrigin: () => origin, mayCreateSessions: () => allowed });
  const refused = nestedCreateRefusal(repo({ local: true, conversationId: 'c-0' }, false), 'c-1', relay);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, 'REMOTE_RELAY_NESTED_SESSION');
  assert.equal(refused.body.relay, 'this');
  assert.equal(nestedCreateRefusal(repo({ local: true, conversationId: 'c-0' }, true), 'c-1', relay), null);
  assert.equal(nestedCreateRefusal(repo(null, false), 'c-1', relay), null);
  assert.equal(nestedCreateRefusal({ getConversationOrigin: () => { throw new Error('locked'); } }, 'c-1', relay), null);
  // A mayCreateSessions that cannot be read allows nothing.
  assert.equal(nestedCreateRefusal({ getConversationOrigin: () => ({ local: true }), mayCreateSessions: () => { throw new Error('locked'); } }, 'c-1', relay).body.code, 'REMOTE_RELAY_NESTED_SESSION');
});
