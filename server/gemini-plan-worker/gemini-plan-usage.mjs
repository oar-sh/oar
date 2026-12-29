/**
 * Tokens and the context meter of a gemini-plan turn.
 *
 * - A prompt result's `usage` ({inputTokens, outputTokens, cachedReadTokens,
 *   cachedWriteTokens, thoughtTokens, totalTokens}) is the tokens of that
 *   prompt; an OAR turn with steers is the sum of all its prompts.
 * - `usage_update {used, size}` is the context fill, the size from the update
 *   itself (no table).
 * Tokens only: the plan has no per-token price, so the worker sends no cost;
 * the relay books OAR's estimate at Gemini API prices (gemini-plan-cost.mjs).
 */
const FIELDS = Object.freeze(['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens', 'thoughtTokens', 'totalTokens']);

function count(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

/** The usage of one prompt result, or null when it has none. */
export function promptResultUsage(result) {
  const raw = result?.usage && typeof result.usage === 'object' ? result.usage : null;
  if (!raw) return null;
  const usage = {};
  let any = false;
  for (const field of FIELDS) {
    const value = count(raw[field]);
    usage[field] = value ?? 0;
    if (value !== null) any = true;
  }
  return any ? usage : null;
}

/** The sum of several prompt usages (nulls skipped), or null for none. */
export function sumUsage(list = []) {
  const items = (Array.isArray(list) ? list : []).filter(Boolean);
  if (!items.length) return null;
  const total = {};
  for (const field of FIELDS) total[field] = items.reduce((sum, item) => sum + (Number(item[field]) || 0), 0);
  return total;
}

/** The /api/turn-token-usage models entry of a turn's summed usage. */
export function turnTokenEntry(usage, model) {
  if (!usage || !String(model || '').trim()) return null;
  return {
    model: String(model).trim(),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cachedReadTokens,
    cacheWriteTokens: usage.cachedWriteTokens,
    reasoningTokens: usage.thoughtTokens,
  };
}

/** `{ used, size }` of a usage_update, or null. */
export function contextFillOf(update) {
  const used = count(update?.used);
  const size = count(update?.size);
  if (used === null) return null;
  return { used, size: size && size > 0 ? size : null };
}

/** The context-usage payload (the shape the context view reads) of a fill. */
export function buildGeminiPlanContextUsage({ fill, model = '' } = {}) {
  if (!fill || fill.used === null || fill.used === undefined) return null;
  const maxTokens = fill.size || null;
  const contextUsage = {
    model,
    totalTokens: fill.used,
    ...(maxTokens ? { maxTokens, percentage: Math.round((fill.used / maxTokens) * 10000) / 100 } : {}),
    categories: [],
  };
  const modelUsage = { [model]: { ...(maxTokens ? { contextWindow: maxTokens } : {}) } };
  return { contextUsage, modelUsage };
}
