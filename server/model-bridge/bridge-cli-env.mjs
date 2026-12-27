// The Claude Code switches every CLI of a bridge kind is spawned with
// (openai-api, gemini): the CLI talks to the model bridge on loopback
// (bridge-server.mjs), which serves a model that is not Claude's, so the
// features that only Anthropic's API has stay off. Names from the bundled
// CLI; re-run scripts/model-bridge-cli-proof.mjs --mode=capture on every SDK
// bump and compare the routes and beta flags it prints.
//
// - CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: no experimental anthropic-beta
//   flags and the request fields that come with them.
// - ENABLE_TOOL_SEARCH=false: every tool is sent in full; tool search is a
//   server feature of Anthropic's.
// - CLAUDE_CODE_DISABLE_ADVISOR_TOOL, CLAUDE_CODE_DISABLE_FAST_MODE: two
//   more Anthropic-side features.
// - CLAUDE_CODE_MAX_CONTEXT_TOKENS: the vendor model's real window, so
//   compaction plans with it.
// - CLAUDE_CODE_ENABLE_TODO_TOOLS: the todo tools Claude sessions show.

// Each switch is a backend option (BridgeCliSwitches, from the adapter's
// catalog.cliSwitches); the defaults below are the values the capture proof
// was run with. A backend may turn tool search on only once its adapter maps
// the deferred-tool shapes (tool_reference blocks, defer_loading) to plain
// function tools.

/**
 * @typedef {object} BridgeCliSwitches
 * @property {boolean} [toolSearch] ENABLE_TOOL_SEARCH (default false)
 * @property {boolean} [experimentalBetas] leave CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS unset (default false)
 * @property {boolean} [advisorTool] (default false)
 * @property {boolean} [fastMode] (default false)
 * @property {boolean} [todoTools] CLAUDE_CODE_ENABLE_TODO_TOOLS (default true)
 * @property {string[]} [deniedTools] built-in tools kept out of the tool block, never
 *   an mcp__ one
 *   (the CLI's flag settings permissions.deny; default none)
 */

/** Today's values; a backend overrides any of them. */
export const DEFAULT_BRIDGE_CLI_SWITCHES = Object.freeze({
  toolSearch: false,
  experimentalBetas: false,
  advisorTool: false,
  fastMode: false,
  todoTools: true,
  deniedTools: Object.freeze([]),
});

/** The defaults with a backend's overrides; unknown or mistyped keys are ignored. */
export function resolveBridgeCliSwitches(overrides = {}) {
  const next = { ...DEFAULT_BRIDGE_CLI_SWITCHES };
  for (const key of ['toolSearch', 'experimentalBetas', 'advisorTool', 'fastMode', 'todoTools']) {
    if (typeof overrides?.[key] === 'boolean') next[key] = overrides[key];
  }
  if (Array.isArray(overrides?.deniedTools)) {
    next.deniedTools = Object.freeze([...new Set(overrides.deniedTools
      .map((name) => String(name || '').trim())
      // Built-in tools only: OAR's own (mcp__relay__*: relay_tool, preview,
      // …) always reach the model, whatever a backend trims.
      .filter((name) => /^[A-Za-z][A-Za-z0-9_]*$/.test(name) && !name.startsWith('mcp__')))]);
  }
  return Object.freeze(next);
}

/** The switches, with the model's context window when it is known. */
export function bridgeCliEnv({ maxContextTokens = null, switches = undefined } = {}) {
  const resolved = resolveBridgeCliSwitches(switches);
  const env = {
    ENABLE_TOOL_SEARCH: resolved.toolSearch ? 'true' : 'false',
  };
  if (!resolved.experimentalBetas) env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '1';
  if (!resolved.advisorTool) env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = '1';
  if (!resolved.fastMode) env.CLAUDE_CODE_DISABLE_FAST_MODE = '1';
  if (resolved.todoTools) env.CLAUDE_CODE_ENABLE_TODO_TOOLS = '1';
  const window = Number(maxContextTokens);
  if (Number.isInteger(window) && window > 0) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(window);
  return env;
}

/** The flag-settings part of the switches (the tool set). */
export function bridgeCliFlagSettings(switches = undefined) {
  const { deniedTools } = resolveBridgeCliSwitches(switches);
  return deniedTools.length ? { permissions: { deny: [...deniedTools] } } : {};
}

/** The names bridgeCliEnv may set, for the backends' foreign-variable lists. */
export const BRIDGE_CLI_ENV_NAMES = Object.freeze([
  'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
  'ENABLE_TOOL_SEARCH',
  'CLAUDE_CODE_DISABLE_ADVISOR_TOOL',
  'CLAUDE_CODE_DISABLE_FAST_MODE',
  'CLAUDE_CODE_ENABLE_TODO_TOOLS',
  'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
]);
