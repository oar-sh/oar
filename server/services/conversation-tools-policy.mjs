'use strict';

/**
 * A conversation's tools policy (plan S3.7, migration 0070): '' for the
 * relay's tools, 'decision' or 'none' for a session whose only tool is
 * step_result. The relay's own pipelines set it once, at the bootstrap of
 * the executor's create; no route widens it. The worker reads it on every
 * launch, a compaction's successor takes it along, and a launch of such a
 * session under a provider that cannot enforce it is refused.
 */

import { TOOLS_POLICY_PROVIDERS } from '../../shared/pipeline-properties.mjs';
import { principalOf } from './relay-principal.mjs';

export const CONVERSATION_TOOLS_POLICIES = Object.freeze(['decision', 'none']);

const policyOf = (value) => (CONVERSATION_TOOLS_POLICIES.includes(value) ? value : '');

/** The stored policy ('' for none, also for a conversation that is not there). */
export function readToolsPolicy(db, conversationId) {
  const row = db.prepare('SELECT tools_policy FROM conversations WHERE id = ?').get(String(conversationId || ''));
  return policyOf(row?.tools_policy);
}

/** Whether a provider's sessions can be held to step_result alone. */
export function enforcesToolsPolicy(providerType) {
  return TOOLS_POLICY_PROVIDERS.includes(String(providerType || '').trim().toLowerCase());
}

/**
 * The policy a bootstrap stores: { policy } or { refusal: { status, body } }.
 * Only a call the relay makes to itself (its pipelines) sets one; from anyone
 * else the field is ignored. An unknown policy or a provider that cannot
 * enforce it is refused, so no such session is made.
 */
export function bootstrapToolsPolicy(req, body, providerType) {
  const asked = body?.toolsPolicy;
  if (asked === undefined || asked === null || asked === '' || principalOf(req)?.kind !== 'internal') return { policy: '' };
  if (!CONVERSATION_TOOLS_POLICIES.includes(asked)) {
    return { refusal: { status: 400, body: { error: `toolsPolicy must be one of ${CONVERSATION_TOOLS_POLICIES.join(', ')}`, code: 'tools_policy_invalid' } } };
  }
  if (!enforcesToolsPolicy(providerType)) {
    return { refusal: { status: 400, body: { error: `tools: ${asked === 'none' ? 'false' : asked} is not enforced by ${providerType || 'the default provider'}`, code: 'tools_policy_not_enforced' } } };
  }
  return { policy: asked };
}

export function writeToolsPolicy(db, conversationId, policy) {
  if (!policyOf(policy)) return;
  db.prepare('UPDATE conversations SET tools_policy = ? WHERE id = ?').run(policy, conversationId);
}

/** A compaction's successor keeps its source's policy (inside the compaction's transaction). */
export function carryToolsPolicyToCompacted(db, sourceConversationId, targetConversationId) {
  writeToolsPolicy(db, targetConversationId, readToolsPolicy(db, sourceConversationId));
}

/**
 * A verified step token's principal, or null: it counts only while its
 * conversation is there, not archived, and still has a tools policy.
 */
export function stepTokenConversation(db, verified) {
  const id = String(verified?.conversationId || '');
  if (!id) return null;
  const row = db.prepare('SELECT archived, tools_policy FROM conversations WHERE id = ?').get(id);
  return row && !row.archived && policyOf(row.tools_policy) ? { conversationId: id } : null;
}

/** Why a launch of this conversation is refused, or '': a policy under a provider that cannot enforce it. */
export function toolsPolicyLaunchRefusal(policy, providerType) {
  if (!policyOf(policy) || enforcesToolsPolicy(providerType)) return '';
  return `this session may use step_result alone (tools policy ${policy}), which ${providerType || 'its provider'} cannot enforce; it is not started`;
}
