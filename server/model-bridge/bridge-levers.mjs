// The cost levers of a bridge provider: settings of each backend (stored as
// JSON under the provider's `levers` key, shared/model-bridge-providers.mjs)
// that make Claude Code cheaper to run on a vendor's model.
//
// - subagentModel: 'helper' runs sub-agents on the provider's cheapest model
//   (CLAUDE_CODE_SUBAGENT_MODEL), 'session' on the session's own.
// - explorePlanAgents: false keeps Claude Code's built-in Explore and Plan
//   agents out (CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS), the automatic
//   fan-out that costs most.
// - simpleSystemPrompt: true sends Claude Code's short system prompt
//   (CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT).
// - autoCompactWindow: the most context a session gathers before it
//   compacts; a session's own window above it is lowered to it. Under 272K
//   for OpenAI, where a call above that input costs twice as much.
// - relayTool, preview: whether OAR's relay_tool and preview MCP tools are
//   offered to the model (a session's own tools selection can still turn
//   them off, never on).
//
// The two named variants are what the same-model test compares: "switches"
// (only the bridge's switches, Claude Code's own defaults otherwise) and
// "levers" (the defaults below).

export const BRIDGE_LEVER_KEYS = Object.freeze(['subagentModel', 'explorePlanAgents', 'simpleSystemPrompt', 'autoCompactWindow', 'relayTool', 'preview']);

export const DEFAULT_BRIDGE_LEVERS = Object.freeze({
  subagentModel: 'helper',
  explorePlanAgents: false,
  simpleSystemPrompt: false,
  autoCompactWindow: 250_000,
  relayTool: true,
  preview: true,
});

export const BRIDGE_LEVER_VARIANTS = Object.freeze({
  switches: Object.freeze({ subagentModel: 'session', explorePlanAgents: true, simpleSystemPrompt: false, autoCompactWindow: null, relayTool: true, preview: true }),
  levers: DEFAULT_BRIDGE_LEVERS,
});

const MIN_WINDOW = 50_000;
const MAX_WINDOW = 1_000_000;

function windowValue(value) {
  if (value === null) return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < MIN_WINDOW || number > MAX_WINDOW) return undefined;
  return number;
}

/**
 * The levers with `overrides` (an object, or its JSON) over the defaults.
 * Unknown keys and wrong types are left out; `errors` names them.
 */
export function resolveBridgeLevers(overrides = {}, { defaults = DEFAULT_BRIDGE_LEVERS } = {}) {
  let input = overrides;
  if (typeof input === 'string') {
    try { input = input.trim() ? JSON.parse(input) : {}; } catch { input = {}; }
  }
  const next = { ...defaults };
  const errors = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { levers: Object.freeze(next), errors };
  for (const [key, value] of Object.entries(input)) {
    if (key === 'subagentModel') {
      if (value === 'helper' || value === 'session') next.subagentModel = value;
      else errors.push(key);
    } else if (['explorePlanAgents', 'simpleSystemPrompt', 'relayTool', 'preview'].includes(key)) {
      if (typeof value === 'boolean') next[key] = value;
      else errors.push(key);
    } else if (key === 'autoCompactWindow') {
      const window = windowValue(value);
      if (window === undefined) errors.push(key);
      else next.autoCompactWindow = window;
    } else {
      errors.push(key);
    }
  }
  return { levers: Object.freeze(next), errors };
}

/** The CLI variables the levers set (the sub-agent model as the CLI names it). */
export function bridgeLeverEnv(levers, { sessionCliModel, helperCliModel }) {
  const env = {
    CLAUDE_CODE_SUBAGENT_MODEL: levers.subagentModel === 'helper' && helperCliModel ? helperCliModel : sessionCliModel,
  };
  if (!levers.explorePlanAgents) env.CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS = '1';
  if (levers.simpleSystemPrompt) env.CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT = '1';
  return env;
}

/** The names bridgeLeverEnv may set, for the backends' foreign-variable lists. */
export const BRIDGE_LEVER_ENV_NAMES = Object.freeze([
  'CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS',
  'CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT',
]);

/** A session's auto-compact window under the levers' cap (null: Auto → the cap). */
export function cappedAutoCompactWindow(requested, levers) {
  const cap = levers?.autoCompactWindow ?? null;
  if (cap === null) return requested ?? null;
  const value = Number(requested);
  return Number.isFinite(value) && value > 0 && value < cap ? Math.round(value) : cap;
}
