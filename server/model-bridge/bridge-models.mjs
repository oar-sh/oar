// The model and effort hooks of the bridge kinds.
//
// - Context suffix: Claude Code plans its context (compaction, the auto-
//   compact window) with 200K unless the model id ends in `[1m]`. A vendor
//   model with a window of 1M or more gets the suffix on the CLI side
//   (cliModelId) and loses it again on the relay and vendor side
//   (relayModelId), as DeepSeek's ids do.
// - Effort: the CLI sends the session's effort as `output_config.effort`
//   (captured 2026-12-25: adaptive thinking plus effort). requestEffort reads
//   it from a request; an adapter maps it to its vendor's knob
//   (reasoning.effort, thinkingLevel) with its own vendorEffort.

export const LONG_CONTEXT_SUFFIX = '[1m]';
const LONG_CONTEXT_SUFFIX_PATTERN = /\[1m\]$/i;
export const LONG_CONTEXT_MIN_TOKENS = 1_000_000;

// Claude Code's effort levels, low to high, as the CLI takes them in
// CLAUDE_CODE_EFFORT_LEVEL and sends them in output_config.effort.
export const CLI_EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

function text(value) {
  return String(value ?? '').trim();
}

/** The relay's (and the vendor's) id of a model the CLI names. */
export function relayModelId(value) {
  return text(value).replace(LONG_CONTEXT_SUFFIX_PATTERN, '');
}

/** The id the CLI gets: with `[1m]` when the model's window is 1M or more. */
export function cliModelId(value, { contextWindow = null } = {}) {
  const model = relayModelId(value);
  if (!model) return '';
  return Number(contextWindow) >= LONG_CONTEXT_MIN_TOKENS ? `${model}${LONG_CONTEXT_SUFFIX}` : model;
}

/**
 * The CLI level for a requested effort, within the levels a provider
 * offers: as asked when offered, else the nearest offered one below it,
 * else the lowest offered; unset or unknown is `fallback`.
 */
export function cliEffortFor(value, { offered = CLI_EFFORT_LEVELS, fallback = 'high' } = {}) {
  const levels = CLI_EFFORT_LEVELS.filter((level) => offered.includes(level));
  const asked = text(value).toLowerCase();
  if (levels.includes(asked)) return asked;
  const rank = CLI_EFFORT_LEVELS.indexOf(asked);
  if (rank < 0) return levels.includes(fallback) ? fallback : (levels.at(-1) || fallback);
  const below = levels.filter((level) => CLI_EFFORT_LEVELS.indexOf(level) <= rank);
  return below.at(-1) || levels[0] || fallback;
}

/** The effort a Messages request asks for ('' for none). */
export function requestEffort(body) {
  const effort = text(body?.output_config?.effort).toLowerCase();
  return CLI_EFFORT_LEVELS.includes(effort) ? effort : '';
}

/** Whether a Messages request asks for thinking (adaptive or with a budget). */
export function requestThinks(body) {
  const type = text(body?.thinking?.type).toLowerCase();
  return type === 'adaptive' || type === 'enabled';
}
