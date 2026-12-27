/**
 * The `openai-api` backend in one place, for callers outside the session
 * worker (the same-model cost test, scripts):
 *
 *   startOpenAIApiBackend({ apiKey, baseUrl, model, configDir, sessionId, variant | levers })
 *     → { backend, bridge, ledger, spawnEnv, liveFlagSettings, levers, close }
 *
 * - `backend` is createBridgeClaudeBackend's: what claude-sdk-adapter's
 *   startClaudeSession takes as `backend`. It points the Claude Code CLI at
 *   the bridge on 127.0.0.1 with the bridge's own token; the vendor key stays
 *   in this process (the bridge's OpenAI Responses adapter, the openai SDK
 *   from loadAgentSdk('openai')) and is in no CLI env or command line.
 * - `spawnEnv(baseEnv, { effort, model })` is the CLI's environment: the
 *   bridge endpoint and token, the model pinned to every alias, the bridge's
 *   switches (bridgeCliEnv) and the levers' variables (bridgeLeverEnv).
 *   `liveFlagSettings(cliEnv)` is the flag-settings object that pins the same
 *   variables for a running CLI (a settings change never moves it off the
 *   bridge).
 * - The levers (bridge-levers.mjs): subagentModel 'helper' | 'session',
 *   explorePlanAgents, simpleSystemPrompt, autoCompactWindow (50K..1M or
 *   null; `backend.autoCompactWindow(requested)` caps a session's window),
 *   relayTool and preview (`backend.sessionTools(selection)` turns them off).
 *   `variant` names one of BRIDGE_LEVER_VARIANTS: "switches" (the bridge's
 *   switches only, Claude Code's own defaults otherwise) or "levers" (the
 *   defaults, DEFAULT_BRIDGE_LEVERS); `levers` gives them one by one over
 *   the defaults and wins over `variant`.
 * - `ledger` books every model call (createBridgeUsageLedger): `peek(model)`
 *   and `take(model)` give calls, tokens (cached input apart), reasoning
 *   tokens and the cost at the dated prices (shared/model-bridge-pricing.mjs,
 *   the long-context step per call). `backend.turnTokenCost` takes from it.
 * - `close()` stops the bridge.
 * - No relay spend cap: there is no relay to ask (the session worker checks one).
 *
 * Measured with scripts/model-bridge-cli-proof.mjs --mode=openai (bundled
 * CLI, both variants): the first main-loop call carries 30 tools, ~128.7 KB
 * of request (~118.8 KB the tools), ~32K input tokens uncached; the two
 * variants differ by a few bytes, so ToolSearch, left off here, is the lever
 * that would shrink it.
 */

import { startModelBridgeWorker } from './bridge-session-worker.mjs';
import { BRIDGE_LEVER_VARIANTS, DEFAULT_BRIDGE_LEVERS, resolveBridgeLevers } from './bridge-levers.mjs';
import { OPENAI_API_PROVIDER_TYPE, MODEL_BRIDGE_PROVIDERS } from '../../shared/model-bridge-providers.mjs';

export { startModelBridge } from './bridge-server.mjs';
export { createBridgeClaudeBackend } from './bridge-claude-backend.mjs';
export { createBridgeUsageLedger } from './usage-ledger.mjs';
export { createOpenAIResponsesAdapter, OPENAI_API_CATALOG } from './openai/openai-adapter.mjs';
export { BRIDGE_LEVER_VARIANTS, DEFAULT_BRIDGE_LEVERS, resolveBridgeLevers };

export async function startOpenAIApiBackend({
  apiKey,
  baseUrl = MODEL_BRIDGE_PROVIDERS[OPENAI_API_PROVIDER_TYPE].defaultBaseUrl,
  model = '',
  configDir,
  sessionId = '',
  variant = 'levers',
  levers = null,
  adapter = null,
  log = () => {},
} = {}) {
  const base = BRIDGE_LEVER_VARIANTS[variant];
  if (!base) throw new Error(`openai-api: no lever variant "${variant}" (${Object.keys(BRIDGE_LEVER_VARIANTS).join(', ')})`);
  const resolved = resolveBridgeLevers(levers || {}, { defaults: base });
  if (resolved.errors.length) throw new Error(`openai-api: unknown or invalid levers: ${resolved.errors.join(', ')}`);
  const { backend, bridge, ledger } = await startModelBridgeWorker({
    settings: { kind: OPENAI_API_PROVIDER_TYPE, apiKey, baseUrl, model, configDir, levers: { ...resolved.levers } },
    sessionId,
    adapter,
    log,
    // No relay here to keep a monthly cap: the caller spends its own key.
    spendCap: false,
  });
  return {
    backend,
    bridge,
    ledger,
    levers: resolved.levers,
    spawnEnv: (...args) => backend.spawnEnv(...args),
    liveFlagSettings: (...args) => backend.liveFlagSettings(...args),
    close: () => bridge.close(),
  };
}
