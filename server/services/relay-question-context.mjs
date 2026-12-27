// The `context` block a relay question card carries: who asked, why, for which
// queue row, and the few presentation hints the card renders from. Workers
// send it on POST /api/relay-question; it is stored inside the question's
// request envelope and served back to the client. Anything not listed here is
// dropped, so a new hint the client reads must be added here too (the
// multi-select flag was once silently stripped this way).

import {
  REMOTE_RELAY_APPROVAL_SUMMARY_MAX,
  REMOTE_RELAY_APPROVAL_VARIANTS,
} from '../../shared/remote-relay-contract.mjs';
import { RELAY_QUESTION_CONTEXT_KINDS } from '../../shared/relay-asks.mjs';

/**
 * @param {unknown} rawContext
 * @param {{ normalizeRelayMode?: (mode: string) => string | null, defaultRelayMode?: string }} [options]
 */
export function sanitizeRelayQuestionContext(rawContext, {
  normalizeRelayMode = (mode) => String(mode || '').trim().toLowerCase() || null,
  defaultRelayMode = 'agent',
} = {}) {
  if (!rawContext || typeof rawContext !== 'object' || Array.isArray(rawContext)) return null;
  const context = {};
  if (typeof rawContext.source === 'string' && rawContext.source.trim()) {
    context.source = rawContext.source.trim().slice(0, 64);
  }
  if (typeof rawContext.rationale === 'string' && rawContext.rationale.trim()) {
    context.rationale = rawContext.rationale.trim().slice(0, 240);
  }
  if (typeof rawContext.queueMessageId === 'string' && rawContext.queueMessageId.trim()) {
    context.queueMessageId = rawContext.queueMessageId.trim();
  }
  if (typeof rawContext.conversationId === 'string' && rawContext.conversationId.trim()) {
    context.conversationId = rawContext.conversationId.trim();
  }
  if (typeof rawContext.relayMode === 'string' && rawContext.relayMode.trim()) {
    context.relayMode = normalizeRelayMode(rawContext.relayMode) || defaultRelayMode;
  }
  // The card renders checkmarks instead of one-shot buttons when several
  // answers are allowed (Claude's AskUserQuestion `multiSelect`, or the
  // Copilot worker's wording heuristic). Only an explicit `true` is kept.
  if (rawContext.multiSelect === true) context.multiSelect = true;
  // Providers whose ask tool cannot always say so (Copilot) mark their choice
  // cards with this: the card then offers a "Select several" switch, so the
  // user can pick several answers even when the model did not flag it.
  if (rawContext.allowMultiSelect === true) context.allowMultiSelect = true;
  // Claude's short question label ("Workers", "Visibility").
  if (typeof rawContext.header === 'string' && rawContext.header.trim()) {
    context.header = rawContext.header.trim().slice(0, 120);
  }
  // An approval card's kind and one-line summary, what a paired
  // relay's Inbox shows of it: a listed variant only, the summary bounded.
  if (REMOTE_RELAY_APPROVAL_VARIANTS.includes(rawContext.variant)) context.variant = rawContext.variant;
  if (typeof rawContext.summary === 'string' && rawContext.summary.trim()) {
    context.summary = rawContext.summary.trim().replace(/\s+/g, ' ').slice(0, REMOTE_RELAY_APPROVAL_SUMMARY_MAX);
  }
  // A card's variant within its source (a Safety check's `sensitive-file`):
  // a listed kind only.
  if (RELAY_QUESTION_CONTEXT_KINDS.includes(rawContext.kind)) context.kind = rawContext.kind;
  // A card no agent may answer (the Safety check cards). Only an explicit
  // `true` is kept; it can only make a card stricter.
  if (rawContext.personOnly === true) context.personOnly = true;
  return Object.keys(context).length ? context : null;
}

// The question text and the stored request envelope of a POST
// /api/relay-question body (moved here from server-runtime.mjs).
export function sanitizeRelayQuestionPrompt(requestBody) {
  const prompt = String(
    requestBody?.prompt ||
    requestBody?.text ||
    requestBody?.message ||
    requestBody?.question ||
    requestBody?.content ||
    ''
  ).trim();
  if (prompt) return prompt;
  const keys = requestBody && typeof requestBody === 'object' ? Object.keys(requestBody).slice(0, 8) : [];
  return keys.length ? `Clarification needed (${keys.join(', ')})` : 'Clarification needed';
}

export function sanitizeRelayQuestionRequest(requestBody) {
  if (!requestBody) return null;
  if (typeof requestBody === 'string') return requestBody;
  if (typeof requestBody !== 'object') return null;
  try {
    return JSON.stringify(requestBody);
  } catch {
    return null;
  }
}
