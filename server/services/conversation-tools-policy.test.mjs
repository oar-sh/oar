import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import {
  CONVERSATION_TOOLS_POLICIES,
  bootstrapToolsPolicy,
  carryToolsPolicyToCompacted,
  enforcesToolsPolicy,
  readToolsPolicy,
  stepTokenConversation,
  toolsPolicyLaunchRefusal,
  writeToolsPolicy,
} from './conversation-tools-policy.mjs';

// A conversation's tools policy (S3.7): what the bootstrap stores, what a
// compaction carries, when a step token counts, and which launches are refused.

const STAMP = '2026-12-01T10:00:00.000Z';

function makeDb(conversations = []) {
  const db = new Database(':memory:');
  applySchema(db);
  for (const { id, policy = '', archived = 0 } of conversations) {
    db.prepare('INSERT INTO conversations (id, title, created_at, updated_at, archived, tools_policy) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, id, STAMP, STAMP, archived, policy);
  }
  return db;
}

const asInternal = () => tagPrincipal({ body: {}, headers: {} }, { kind: 'internal' });
const asKind = (principal) => tagPrincipal({ body: {}, headers: {} }, principal);

test('readToolsPolicy and writeToolsPolicy: the two policies, nothing else, and \'\' for a missing conversation (S3.7)', () => {
  const db = makeDb([{ id: 'c-plain' }, { id: 'c-decision', policy: 'decision' }, { id: 'c-none', policy: 'none' }, { id: 'c-odd', policy: 'everything' }]);
  try {
    assert.deepEqual(CONVERSATION_TOOLS_POLICIES, ['decision', 'none']);
    assert.equal(readToolsPolicy(db, 'c-plain'), '');
    assert.equal(readToolsPolicy(db, 'c-decision'), 'decision');
    assert.equal(readToolsPolicy(db, 'c-none'), 'none');
    assert.equal(readToolsPolicy(db, 'c-odd'), '', 'an unknown stored value is no policy');
    assert.equal(readToolsPolicy(db, 'c-missing'), '');
    assert.equal(readToolsPolicy(db, ''), '');
    assert.equal(readToolsPolicy(db, null), '');
    writeToolsPolicy(db, 'c-plain', 'decision');
    assert.equal(readToolsPolicy(db, 'c-plain'), 'decision');
    // No policy, or an unknown one, writes nothing: a policy is never cleared or widened this way.
    for (const value of ['', 'all', null, undefined]) writeToolsPolicy(db, 'c-plain', value);
    assert.equal(readToolsPolicy(db, 'c-plain'), 'decision');
  } finally {
    db.close();
  }
});

test('stepTokenConversation: only while the conversation is there, not archived, with a policy (S3.7)', () => {
  const db = makeDb([
    { id: 'c-decision', policy: 'decision' },
    { id: 'c-none', policy: 'none' },
    { id: 'c-plain' },
    { id: 'c-archived', policy: 'decision', archived: 1 },
    { id: 'c-odd', policy: 'all' },
  ]);
  try {
    assert.deepEqual(stepTokenConversation(db, { conversationId: 'c-decision' }), { conversationId: 'c-decision' });
    assert.deepEqual(stepTokenConversation(db, { conversationId: 'c-none' }), { conversationId: 'c-none' });
    assert.equal(stepTokenConversation(db, { conversationId: 'c-plain' }), null, 'a \'\' policy');
    assert.equal(stepTokenConversation(db, { conversationId: 'c-archived' }), null, 'archived');
    assert.equal(stepTokenConversation(db, { conversationId: 'c-odd' }), null, 'an unknown policy');
    assert.equal(stepTokenConversation(db, { conversationId: 'c-missing' }), null, 'not there');
    // Nothing verified: nothing to look up.
    assert.equal(stepTokenConversation(db, null), null);
    assert.equal(stepTokenConversation(db, {}), null);
    assert.equal(stepTokenConversation(db, { conversationId: '' }), null);
    // Archived later, or deleted: the same token stops counting.
    db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run('c-decision');
    assert.equal(stepTokenConversation(db, { conversationId: 'c-decision' }), null);
    db.prepare('DELETE FROM conversations WHERE id = ?').run('c-none');
    assert.equal(stepTokenConversation(db, { conversationId: 'c-none' }), null);
  } finally {
    db.close();
  }
});

test('enforcesToolsPolicy: the Claude-based providers only (S3.7)', () => {
  for (const provider of ['claude', 'claude-api', 'deepseek', ' Claude ', 'DEEPSEEK']) assert.equal(enforcesToolsPolicy(provider), true, provider);
  for (const provider of ['github', 'openai', 'cursor', 'grok', 'claude-cloud', '', null, undefined]) assert.equal(enforcesToolsPolicy(provider), false, String(provider));
});

test('bootstrapToolsPolicy: only the relay\'s own call sets a policy; an unknown one or a provider that cannot enforce it is refused (S3.7)', () => {
  // The internal caller with an enforcing provider: stored as asked.
  assert.deepEqual(bootstrapToolsPolicy(asInternal(), { toolsPolicy: 'decision' }, 'claude'), { policy: 'decision' });
  assert.deepEqual(bootstrapToolsPolicy(asInternal(), { toolsPolicy: 'none' }, 'deepseek'), { policy: 'none' });
  assert.deepEqual(bootstrapToolsPolicy(asInternal(), { toolsPolicy: 'decision' }, 'claude-api'), { policy: 'decision' });
  // None asked: none, for every caller.
  for (const value of [undefined, null, '']) {
    assert.deepEqual(bootstrapToolsPolicy(asInternal(), { toolsPolicy: value }, 'github'), { policy: '' });
  }
  assert.deepEqual(bootstrapToolsPolicy(asInternal(), {}, 'github'), { policy: '' });
  assert.deepEqual(bootstrapToolsPolicy(asInternal(), null, 'github'), { policy: '' });

  // Anyone else: the field is ignored, even an invalid value or a non-enforcing provider.
  const others = [
    { kind: 'agent', agentKind: 's', conversationId: 'c-1' },
    { kind: 'agent', agentKind: 'c' },
    { kind: 'owner' },
    { kind: 'step', conversationId: 'c-1' },
    { kind: 'peer', entryId: 'e-1', relayId: 'relay-b' },
  ];
  for (const principal of others) {
    for (const [asked, provider] of [['decision', 'claude'], ['none', 'github'], ['everything', 'claude']]) {
      assert.deepEqual(bootstrapToolsPolicy(asKind(principal), { toolsPolicy: asked }, provider), { policy: '' }, `${principal.kind} ${asked}`);
    }
  }
  assert.deepEqual(bootstrapToolsPolicy({ body: {}, headers: {} }, { toolsPolicy: 'decision' }, 'claude'), { policy: '' }, 'an untagged request');
  // An `internal: true` in the body is no internal caller.
  assert.deepEqual(bootstrapToolsPolicy({ body: { internal: true }, headers: {} }, { toolsPolicy: 'decision', internal: true }, 'claude'), { policy: '' });

  // The internal caller with a value that is no policy: 400 tools_policy_invalid.
  for (const asked of ['all', 'Decision', 'false', false, true, 0, ['decision'], { policy: 'decision' }]) {
    const answer = bootstrapToolsPolicy(asInternal(), { toolsPolicy: asked }, 'claude');
    assert.equal(answer.policy, undefined, JSON.stringify(asked));
    assert.equal(answer.refusal.status, 400);
    assert.equal(answer.refusal.body.code, 'tools_policy_invalid');
    assert.match(answer.refusal.body.error, /decision, none/);
  }
  // The internal caller under a provider that cannot enforce it: 400 tools_policy_not_enforced.
  for (const provider of ['github', 'openai', 'cursor', 'grok', 'claude-cloud']) {
    const answer = bootstrapToolsPolicy(asInternal(), { toolsPolicy: 'decision' }, provider);
    assert.equal(answer.refusal.status, 400, provider);
    assert.equal(answer.refusal.body.code, 'tools_policy_not_enforced');
    assert.match(answer.refusal.body.error, new RegExp(`tools: decision is not enforced by ${provider}`));
  }
  const none = bootstrapToolsPolicy(asInternal(), { toolsPolicy: 'none' }, '');
  assert.equal(none.refusal.body.code, 'tools_policy_not_enforced');
  assert.equal(none.refusal.body.error, 'tools: false is not enforced by the default provider', '\'none\' is `tools: false` in the pipeline');
});

test('carryToolsPolicyToCompacted: the successor keeps its source\'s policy; none is none (S3.7)', () => {
  const db = makeDb([
    { id: 'c-source', policy: 'decision' },
    { id: 'c-target' },
    { id: 'c-none', policy: 'none' },
    { id: 'c-target-2' },
    { id: 'c-plain' },
    { id: 'c-target-3' },
  ]);
  try {
    carryToolsPolicyToCompacted(db, 'c-source', 'c-target');
    assert.equal(readToolsPolicy(db, 'c-target'), 'decision');
    carryToolsPolicyToCompacted(db, 'c-none', 'c-target-2');
    assert.equal(readToolsPolicy(db, 'c-target-2'), 'none');
    carryToolsPolicyToCompacted(db, 'c-plain', 'c-target-3');
    assert.equal(readToolsPolicy(db, 'c-target-3'), '');
    // A missing source carries nothing; a missing target is left alone.
    carryToolsPolicyToCompacted(db, 'c-missing', 'c-target-3');
    assert.equal(readToolsPolicy(db, 'c-target-3'), '');
    assert.doesNotThrow(() => carryToolsPolicyToCompacted(db, 'c-source', 'c-missing'));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversations WHERE id = ?').get('c-missing').n, 0);
    // The source keeps its own.
    assert.equal(readToolsPolicy(db, 'c-source'), 'decision');
    // The successor's step token counts as the source's did.
    assert.deepEqual(stepTokenConversation(db, { conversationId: 'c-target' }), { conversationId: 'c-target' });
  } finally {
    db.close();
  }
});

test('toolsPolicyLaunchRefusal: a policy under a provider that cannot enforce it, and nothing else (S3.7)', () => {
  for (const policy of ['decision', 'none']) {
    for (const provider of ['claude', 'claude-api', 'deepseek']) assert.equal(toolsPolicyLaunchRefusal(policy, provider), '', `${policy} ${provider}`);
    for (const provider of ['github', 'openai', 'cursor', 'grok', 'claude-cloud']) {
      const refusal = toolsPolicyLaunchRefusal(policy, provider);
      assert.match(refusal, new RegExp(`tools policy ${policy}\\), which ${provider} cannot enforce; it is not started`));
      assert.doesNotMatch(refusal, /oar[a-z]{1,2}1_/, 'no credential in the note');
    }
  }
  assert.match(toolsPolicyLaunchRefusal('decision', ''), /which its provider cannot enforce/);
  // No policy (or an unknown one): never refused.
  for (const policy of ['', null, undefined, 'all']) {
    assert.equal(toolsPolicyLaunchRefusal(policy, 'github'), '', String(policy));
  }
});
