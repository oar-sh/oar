// The Claude session runner's backend for a bridge kind ('openai-api',
// 'gemini'): Claude Code drives the session, its requests go to the worker's
// own model bridge (bridge-server.mjs) on 127.0.0.1, and the bridge's adapter
// talks to the vendor.
//
// - The CLI's environment: the bridge's address and its per-worker token as
//   ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN, a Claude Code state folder of
//   the kind's own, no nonessential traffic, the bridge switches
//   (bridge-cli-env.mjs), and nothing of the host's Claude login, another
//   Anthropic configuration or the vendor's: no OPENAI_*, GEMINI_*, GOOGLE_*
//   or MODEL_BRIDGE_* variable reaches it. The vendor key stays in the worker
//   (bridge-session-worker.mjs), so the CLI and the agent's shell never hold
//   it. The endpoint and the token are pinned again in the flag settings
//   (liveFlagSettings), over the chat folder's.
// - The model: the vendor's ids, with `[1m]` for a model with a window of 1M
//   or more (bridge-models.mjs). Claude Code's aliases are pinned to the
//   session's model, the helper aliases to the provider's helper model.
// - The effort: Claude Code's levels within those the provider offers, at
//   spawn (CLAUDE_CODE_EFFORT_LEVEL); the CLI sends it as output_config.effort
//   and the adapter maps it to its vendor's.
// - What it reports: no Claude plan usage and no Claude usage limit; the
//   turn's tokens at the provider's prices (shared/model-bridge-pricing.mjs),
//   each model call priced on its own where the worker's ledger has it
//   (usage-ledger.mjs); the vendor's errors with its own advice.
// - The cost levers (bridge-levers.mjs): the sub-agent model, Explore and
//   Plan agents, the short system prompt, a cap on the auto-compact window
//   and whether relay_tool and preview are offered.

import { estimateModelBridgeCost, modelBridgeCostSource } from '../../shared/model-bridge-pricing.mjs';
import { modelBridgeProvider } from '../../shared/model-bridge-providers.mjs';
import { CLAUDE_CLI_KEY_CHAT_SETTINGS, claudeCliPinnedEnv } from '../claude-worker/claude-cli-pinned-env.mjs';
import { isForeignCliVariable } from '../deepseek-worker/deepseek-claude-backend.mjs';
import { createBridgeFailureDescriber } from './anthropic-errors.mjs';
import { bridgeCliEnv, bridgeCliFlagSettings, resolveBridgeCliSwitches } from './bridge-cli-env.mjs';
import { BRIDGE_LEVER_ENV_NAMES, bridgeLeverEnv, cappedAutoCompactWindow, resolveBridgeLevers } from './bridge-levers.mjs';
import { CLI_EFFORT_LEVELS, cliEffortFor, cliModelId, relayModelId } from './bridge-models.mjs';

// Variables of the vendors' and the bridge's that never reach the CLI: a
// GOOGLE_* one could point a Google client at other credentials (ADC), an
// OPENAI_* or GEMINI_* one is a key or an endpoint.
const BRIDGE_FOREIGN_PREFIXES = Object.freeze(['MODEL_BRIDGE_', 'OPENAI_', 'GEMINI_', 'GOOGLE_']);

const SESSION_MODEL_VARIABLES = Object.freeze([
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL',
]);
const HELPER_MODEL_VARIABLES = Object.freeze(['ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL']);
const HELPER_ALIAS = 'haiku';

/** Whether a variable of the worker's stays out of a bridge kind's CLI. */
export function isBridgeForeignCliVariable(key) {
  return isForeignCliVariable(key) || BRIDGE_FOREIGN_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function text(value) {
  return String(value ?? '').trim();
}

/**
 * What a provider knows of its models; each provider gives its own, the
 * defaults take any id and no window of 1M.
 * @typedef {object} BridgeModelCatalog
 * @property {string} defaultModel
 * @property {string} [helperModel] for titles and summaries (default: the session's)
 * @property {(id: string) => boolean} [isModel]
 * @property {(id: string) => number|null} [contextWindow]
 * @property {(id: string) => boolean} [acceptsImages]
 * @property {string[]} [efforts] Claude Code levels offered
 * @property {import('./bridge-cli-env.mjs').BridgeCliSwitches} [cliSwitches]
 *   overrides of the CLI switches (tool search, betas, tool set)
 */

/**
 * @param {object} options
 * @param {string} options.kind 'openai-api' | 'gemini'
 * @param {{baseUrl: string, token: string}} options.bridge the worker's running bridge
 * @param {string} options.configDir the kind's Claude Code state folder
 * @param {BridgeModelCatalog} [options.catalog]
 * @param {number|null} [options.maxContextTokens] the CLI's window cap (CLAUDE_CODE_MAX_CONTEXT_TOKENS)
 * @param {import('./bridge-cli-env.mjs').BridgeCliSwitches} [options.cliSwitches] wins over catalog.cliSwitches
 * @param {object|string} [options.levers] the provider's cost levers (bridge-levers.mjs), over the defaults
 * @param {{take(model: string): object|null}|null} [options.ledger] the worker's per-call ledger (usage-ledger.mjs)
 */
export function createBridgeClaudeBackend({ kind, bridge, configDir, catalog = {}, maxContextTokens = null, cliSwitches = undefined, levers = undefined, ledger = null }) {
  const provider = modelBridgeProvider(kind);
  if (!provider) throw new Error(`model-bridge: not a bridge kind: ${kind}`);
  const baseUrl = text(bridge?.baseUrl);
  const token = text(bridge?.token);
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl)) throw new Error('model-bridge: the bridge must listen on 127.0.0.1');
  if (!token) throw new Error('model-bridge: no bridge token');
  const defaultModel = text(catalog.defaultModel);
  const isModel = typeof catalog.isModel === 'function' ? catalog.isModel : (id) => Boolean(text(id));
  const contextWindow = typeof catalog.contextWindow === 'function' ? catalog.contextWindow : () => null;
  const acceptsImages = typeof catalog.acceptsImages === 'function' ? catalog.acceptsImages : () => false;
  const efforts = Array.isArray(catalog.efforts) && catalog.efforts.length ? catalog.efforts : CLI_EFFORT_LEVELS;

  const cliModel = (value) => cliModelId(value, { contextWindow: contextWindow(relayModelId(value)) });
  function pinnedCliModel(model) {
    const relay = relayModelId(model);
    return cliModel(relay && isModel(relay) ? relay : defaultModel);
  }
  const helperCliModel = (model) => (text(catalog.helperModel) ? cliModel(catalog.helperModel) : pinnedCliModel(model));
  const effortFor = (value) => cliEffortFor(value, { offered: efforts });
  const switches = resolveBridgeCliSwitches({ ...(catalog.cliSwitches || {}), ...(cliSwitches || {}) });
  const leverSettings = resolveBridgeLevers(levers).levers;

  function spawnEnv(baseEnv = process.env, { effort = '', model = '' } = {}) {
    if (!configDir) throw new Error(`${kind}-config-dir-not-configured`);
    const next = {};
    for (const [key, value] of Object.entries(baseEnv || {})) {
      if (isBridgeForeignCliVariable(key) || BRIDGE_LEVER_ENV_NAMES.includes(key)) continue;
      next[key] = value;
    }
    next.ANTHROPIC_BASE_URL = baseUrl;
    next.ANTHROPIC_AUTH_TOKEN = token;
    const sessionModel = pinnedCliModel(model);
    for (const key of SESSION_MODEL_VARIABLES) next[key] = sessionModel;
    const helper = helperCliModel(model);
    for (const key of HELPER_MODEL_VARIABLES) next[key] = helper;
    next.CLAUDE_CONFIG_DIR = configDir;
    next.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
    next.CLAUDE_CODE_EFFORT_LEVEL = effortFor(effort);
    Object.assign(next, bridgeCliEnv({ maxContextTokens, switches }));
    Object.assign(next, bridgeLeverEnv(leverSettings, { sessionCliModel: sessionModel, helperCliModel: text(catalog.helperModel) ? cliModel(catalog.helperModel) : '' }));
    return next;
  }

  return {
    id: kind,
    providerType: kind,
    label: provider.label,
    configDir,
    defaultModel,
    reportsPlanUsage: false,
    reportsUsageLimit: false,
    // The turn's tokens go to POST /api/turn-token-usage like every worker's,
    // priced here; there is no plan card route of its own.
    usageRoute: null,
    turnTokenCost: (entry, at) => {
      const calls = ledger?.take?.(entry.model) || null;
      if (calls) {
        return { costUsd: calls.costUsd, costSource: calls.costUsd === null ? null : modelBridgeCostSource(kind), reasoningTokens: calls.reasoningTokens, heldUsd: calls.heldUsd };
      }
      const costUsd = estimateModelBridgeCost({
        provider: kind,
        model: relayModelId(entry.model),
        at,
        inputTokens: entry.inputTokens,
        cacheReadTokens: entry.cacheReadTokens,
        cacheWriteTokens: entry.cacheWriteTokens,
        outputTokens: entry.outputTokens,
      });
      return { costUsd, costSource: costUsd === null ? null : modelBridgeCostSource(kind) };
    },
    // The publisher hands back what `turnTokenCost` priced once the booking
    // went through: the ledger stops holding those takes for the spend cap.
    turnTokensBooked: (priced) => ledger?.booked?.(priced),

    isModel: (value) => isModel(relayModelId(value)),
    cliModel,
    relayModel: relayModelId,
    subagentModel: (value, sessionModel = '') => {
      const relay = relayModelId(value);
      if (relay && isModel(relay)) return relay;
      if (relay.toLowerCase() === HELPER_ALIAS) return relayModelId(helperCliModel(sessionModel));
      return relayModelId(sessionModel) || defaultModel;
    },
    acceptsImages: (model) => acceptsImages(relayModelId(model)),
    describeFailure: createBridgeFailureDescriber(provider),

    effortFor,
    effortOption: effortFor,
    thinkingEnabled: () => true,
    spawnKey: (message = {}, { model = '' } = {}) => `${effortFor(message.reasoningEffort)} ${pinnedCliModel(model)}`,

    spawnEnv,
    flagSettings: () => ({ ...CLAUDE_CLI_KEY_CHAT_SETTINGS, ...bridgeCliFlagSettings(switches) }),
    cliSwitches: switches,
    levers: leverSettings,
    autoCompactWindow: (requested) => cappedAutoCompactWindow(requested, leverSettings),
    // relay_tool and preview as the levers allow; the session's own
    // selection may still turn either off.
    sessionTools: (selection) => {
      if (leverSettings.relayTool && leverSettings.preview) return selection;
      return { ...(selection || {}), ...(leverSettings.relayTool ? {} : { relay_tool: false }), ...(leverSettings.preview ? {} : { preview: false }) };
    },
    liveFlagSettings(cliEnv = spawnEnv(process.env)) {
      // The levers' variables ride along: a chat folder's settings cannot
      // turn the Explore agents or the long prompt back on.
      const levered = {};
      for (const key of ['CLAUDE_CODE_SUBAGENT_MODEL', ...BRIDGE_LEVER_ENV_NAMES]) levered[key] = cliEnv?.[key] ?? '';
      return {
        env: { ...claudeCliPinnedEnv(cliEnv), ...levered, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: token },
        apiKeyHelper: '',
      };
    },
  };
}
