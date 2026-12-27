// The launch of the bridge kinds ('openai-api', 'gemini'): the Claude worker's
// runner with its CLI pointed at a model bridge the worker runs itself
// (server/model-bridge/). The vendor key travels as MODEL_BRIDGE_API_KEY,
// through the secret file under tmux, and stays in the worker: the CLI gets
// the bridge's address and a token of the worker's instead
// (bridge-claude-backend.mjs). The worker keeps its Claude Code state in a
// folder of the kind's own, which holds no Claude login.
import path from 'path';

import { MODEL_BRIDGE_PROVIDER_TYPES, isModelBridgeProviderType, modelBridgeProvider } from '../../shared/model-bridge-providers.mjs';

export const MODEL_BRIDGE_API_KEY_ENV = 'MODEL_BRIDGE_API_KEY';

// What a bridge worker's launch carries besides its key (not secrets, so
// exported under tmux).
export const MODEL_BRIDGE_WORKER_ENV_VARS = Object.freeze([
  'MODEL_BRIDGE_RELAY_MODEL',
  'MODEL_BRIDGE_BASE_URL',
  'MODEL_BRIDGE_CLAUDE_CONFIG_DIR',
  // The provider's cost levers, JSON (server/model-bridge/bridge-levers.mjs).
  'MODEL_BRIDGE_LEVERS',
]);

function normalizeText(value) {
  return String(value ?? '').trim();
}

/**
 * Sets the launch environment for one bridge kind, or (enabled false) clears
 * every bridge kind's variables from it.
 */
export function applyModelBridgeProviderEnvironment(env = {}, {
  kind = '',
  enabled = false,
  model = '',
  apiKey = '',
  baseUrl = '',
  configDir = '',
  levers = '',
} = {}) {
  const next = { ...env };
  if (isModelBridgeProviderType(normalizeText(next.COPILOT_WEB_RELAY_WORKER_KIND).toLowerCase())) {
    delete next.COPILOT_WEB_RELAY_WORKER_KIND;
  }
  delete next[MODEL_BRIDGE_API_KEY_ENV];
  for (const key of MODEL_BRIDGE_WORKER_ENV_VARS) delete next[key];
  if (!enabled) return next;
  if (!isModelBridgeProviderType(kind)) throw new Error(`model-bridge-kind-unknown: ${kind || 'none named'}`);
  const normalizedApiKey = normalizeText(apiKey);
  if (!normalizedApiKey) throw new Error(`${kind}-api-key-not-configured`);
  const normalizedConfigDir = normalizeText(configDir);
  if (!normalizedConfigDir) throw new Error(`${kind}-config-dir-not-configured`);
  // No Google or OpenAI client below the worker picks up the host's
  // credentials or settings (application default credentials, a project,
  // OPENAI_API_KEY, OPENAI_BASE_URL, OPENAI_LOG); the worker drops them again
  // from what a tmux shell adds (bridge-session-worker.mjs).
  for (const key of Object.keys(next)) if (key.startsWith('GOOGLE_') || key.startsWith('OPENAI_')) delete next[key];
  next.COPILOT_WEB_RELAY_WORKER_KIND = kind;
  next[MODEL_BRIDGE_API_KEY_ENV] = normalizedApiKey;
  next.MODEL_BRIDGE_CLAUDE_CONFIG_DIR = path.resolve(normalizedConfigDir);
  const normalizedModel = normalizeText(model);
  if (normalizedModel) next.MODEL_BRIDGE_RELAY_MODEL = normalizedModel;
  const normalizedBaseUrl = normalizeText(baseUrl);
  if (normalizedBaseUrl) next.MODEL_BRIDGE_BASE_URL = normalizedBaseUrl;
  const normalizedLevers = normalizeText(typeof levers === 'string' ? levers : JSON.stringify(levers || {}));
  if (normalizedLevers && normalizedLevers !== '{}') next.MODEL_BRIDGE_LEVERS = normalizedLevers;
  return next;
}

/** The launch's refusal for a bridge provider switched off in Settings. */
export function modelBridgeDisabledMessage(kind) {
  const provider = modelBridgeProvider(kind);
  return `${kind}-disabled: ${provider?.label || kind} is switched off in ${provider?.settingsPath || 'Settings'}`;
}

/** The bridge worker's script (one for both kinds). */
export function resolveModelBridgeWorkerScriptPath(env = {}) {
  const explicit = normalizeText(env?.COPILOT_WEB_RELAY_MODEL_BRIDGE_WORKER_PATH);
  if (explicit) return explicit;
  const repoRoot = normalizeText(env?.COPILOT_WEB_RELAY_ROOT);
  if (repoRoot) return path.join(repoRoot, 'server', 'model-bridge', 'bridge-session-worker.mjs');
  const serverDir = normalizeText(env?.COPILOT_WEB_RELAY_SERVER_DIR);
  if (serverDir) return path.join(serverDir, 'model-bridge', 'bridge-session-worker.mjs');
  return path.join(process.cwd(), 'server', 'model-bridge', 'bridge-session-worker.mjs');
}

const WINDOWS_TITLES = Object.freeze({ 'openai-api': 'OpenAI API Worker', gemini: 'Gemini Worker' });

// The launch service's node worker descriptors of the bridge kinds.
export const MODEL_BRIDGE_WORKER_DESCRIPTORS = Object.freeze(Object.fromEntries(
  MODEL_BRIDGE_PROVIDER_TYPES.map((kind) => [kind, Object.freeze({
    resolveScriptPath: resolveModelBridgeWorkerScriptPath,
    windowsTitle: WINDOWS_TITLES[kind] || `${kind} Worker`,
  })]),
));
