// The Google AI plan's limit, as far as OAR can tell it over ACP.
//
// agy reports no quota over ACP. A turn that fails with an error that looks
// like exhaustion (HTTP 429, RESOURCE_EXHAUSTED, "quota", "limit") is taken
// as the plan's limit: the relay pauses the chat with a held follow-up
// (usage-limit-pause-service) that waits for the user's Resume, since a
// weekly window never ends while anyone waits for it. The note asks rather
// than states ("limit reached?"): the text is agy's, not a quota reading.
//
// Shared by the gemini-plan worker (which classifies the failure) and the
// relay (which pauses the turn). Pure ESM, no Node imports.

import { GEMINI_PLAN_CODES } from './gemini-plan.mjs';

export const GEMINI_PLAN_LIMIT_KIND = 'gemini-plan-usage-limit';
export const GEMINI_PLAN_LIMIT_CODE = GEMINI_PLAN_CODES.quota;
export const GEMINI_PLAN_LIMIT_LABEL = 'Gemini plan';

// What reads as exhaustion. "limit" alone would also catch a prompt that is
// too long for the context window: those are not the plan's limit.
const EXHAUSTION_TEXT = /\b429\b|resource[_ ]exhausted|\bquota\b|\blimit\b/i;
const NOT_EXHAUSTION_TEXT = /\bcontext(?:[ _-]window)?\b|\btoo long\b|\bmax(?:imum)?[ _-]?(?:input[ _-]?)?tokens?\b|\btoken limit\b/i;

function textsOf(error) {
  if (error === null || error === undefined) return [];
  if (typeof error !== 'object') return [String(error)];
  const texts = [String(error.message || '')];
  const data = error.data ?? error.acp?.data;
  if (data !== undefined && data !== null) {
    try { texts.push(typeof data === 'string' ? data : JSON.stringify(data)); } catch {}
  }
  return texts.filter(Boolean);
}

function statusOf(error) {
  if (!error || typeof error !== 'object') return null;
  const data = error.data ?? error.acp?.data;
  for (const value of [error.status, error.httpStatus, data?.status, data?.httpStatus]) {
    const n = Number(value);
    if (Number.isInteger(n)) return n;
  }
  return null;
}

/**
 * Whether a failed turn's error looks like the plan's limit: a 429 status,
 * or a text that names RESOURCE_EXHAUSTED, 429, a quota or a limit (and not
 * the context window).
 */
export function looksLikeGeminiPlanExhaustion(error) {
  if (statusOf(error) === 429) return true;
  const text = textsOf(error).join('\n');
  if (!text || !EXHAUSTION_TEXT.test(text)) return false;
  if (/resource[_ ]exhausted|\b429\b|\bquota\b/i.test(text)) return true;
  return !NOT_EXHAUSTION_TEXT.test(text);
}

/** Whether a response's terminal error is a gemini-plan limit failure. */
export function isGeminiPlanLimitFailure(terminalError) {
  if (!terminalError || typeof terminalError !== 'object') return false;
  if (String(terminalError.kind || '') === GEMINI_PLAN_LIMIT_KIND) return true;
  const code = String(terminalError.stableCode || terminalError.code || '').trim().toLowerCase();
  return code === GEMINI_PLAN_LIMIT_CODE;
}
