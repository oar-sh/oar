// The launch of the OpenAI Codex worker (provider and worker kind
// `openai-codex`, server/openai-codex-worker/codex-session-worker.mjs): its
// node worker descriptor, the agent SDK it runs on, its secret, its other
// variables and the applier that sets or clears them.
//
// Codex chats bill the relay's one OpenAI key, the `openai-api` provider's
// (Settings → Providers → OpenAI API): the same key, base URL and on/off switch, and the
// same monthly cap. The key travels as MODEL_BRIDGE_API_KEY, through the
// owner-only secret file under tmux, and the worker hands it only to its
// loopback tap; Codex never sees it.
import path from 'node:path';

import { OPENAI_API_PROVIDER_TYPE } from '../../shared/model-bridge-providers.mjs';
import fs from 'node:fs';

import { CODEX_PLAN_MODE, CODEX_PLAN_SETTINGS, CODEX_PLAN_WORKER_KIND, OPENAI_CODEX_CODES, OPENAI_CODEX_SDK_ID, OPENAI_CODEX_WORKER_ENV as CODEX_WORKER_ENV, OPENAI_CODEX_WORKER_KIND } from '../../shared/openai-codex.mjs';
import { createModelBridgeSettingsService } from '../services/model-bridge-settings-service.mjs';
import { CODEX_AUTH_FILE, CODEX_PLAN_CODES } from './codex-account.mjs';
import { codexPlanHome } from './codex-paths.mjs';

// The secret the launch hands this kind (workerSecretEnvVarsFor).
export const OPENAI_CODEX_WORKER_SECRET_ENV_VARS = Object.freeze([CODEX_WORKER_ENV.apiKey]);

// What the launch carries besides the key (not secrets, exported under tmux).
export const OPENAI_CODEX_WORKER_ENV_VARS = Object.freeze([CODEX_WORKER_ENV.model, CODEX_WORKER_ENV.baseUrl, CODEX_WORKER_ENV.mode, CODEX_WORKER_ENV.billingResume]);

// The agent SDK each kind runs on (agent-sdk-store.mjs): the pinned Codex.
export const OPENAI_CODEX_WORKER_AGENT_SDKS = Object.freeze({
  [OPENAI_CODEX_WORKER_KIND]: OPENAI_CODEX_SDK_ID,
  [CODEX_PLAN_WORKER_KIND]: OPENAI_CODEX_SDK_ID,
});

function normalizeText(value) {
  return String(value ?? '').trim();
}

/** The worker's script: an explicit override, else under the package root or the server folder. */
export function resolveOpenAICodexWorkerScriptPath(env = {}) {
  const explicit = normalizeText(env?.COPILOT_WEB_RELAY_OPENAI_CODEX_WORKER_PATH);
  if (explicit) return explicit;
  const repoRoot = normalizeText(env?.COPILOT_WEB_RELAY_ROOT);
  if (repoRoot) return path.join(repoRoot, 'server', 'openai-codex-worker', 'codex-session-worker.mjs');
  const serverDir = normalizeText(env?.COPILOT_WEB_RELAY_SERVER_DIR);
  if (serverDir) return path.join(serverDir, 'openai-codex-worker', 'codex-session-worker.mjs');
  return path.join(process.cwd(), 'server', 'openai-codex-worker', 'codex-session-worker.mjs');
}

// The launch service's node worker descriptor of the kind.
export const OPENAI_CODEX_WORKER_DESCRIPTORS = Object.freeze({
  [OPENAI_CODEX_WORKER_KIND]: Object.freeze({
    resolveScriptPath: resolveOpenAICodexWorkerScriptPath,
    windowsTitle: 'OpenAI Codex Worker',
  }),
  // codex-plan: the same worker, in plan mode (OPENAI_CODEX_MODE).
  [CODEX_PLAN_WORKER_KIND]: Object.freeze({
    resolveScriptPath: resolveOpenAICodexWorkerScriptPath,
    windowsTitle: 'Codex Worker',
  }),
});

/** The launch's refusal while the OpenAI provider is switched off in Settings. */
export const OPENAI_CODEX_DISABLED_MESSAGE = `${OPENAI_CODEX_WORKER_KIND}-disabled: OpenAI API chats are switched off in Settings → Providers → OpenAI API`;

/**
 * The settings a Codex launch takes, read from the `openai-api` provider's
 * rows: `{ configured, enabled, apiKey, baseUrl }`, `enabled` its own switch.
 */
export function openAICodexLaunchSettings(readSetting = () => '') {
  const { configured, codexEnabled, apiKey, baseUrl } = createModelBridgeSettingsService({ readSetting }).getSettings(OPENAI_API_PROVIDER_TYPE);
  // OpenAI API chats' own switch (openai_codex_enabled; absent: the bridge's).
  return { configured, enabled: codexEnabled === true, apiKey, baseUrl };
}

/**
 * Sets the launch environment of a Codex worker, or (enabled false) clears
 * this kind's variables. The clear is kind-guarded: it takes the shared key
 * and the worker kind away only from a Codex launch, so the chained clears of
 * the launch stay order-independent. Enabled, every OPENAI_* and CODEX_*
 * variable of the relay's environment is dropped (no host key, endpoint or
 * Codex home reaches the worker), and so is a key of another kind.
 */
export function applyOpenAICodexProviderEnvironment(env = {}, {
  enabled = false,
  model = '',
  apiKey = '',
  baseUrl = '',
  dataDir = '',
  billingResume = '',
} = {}) {
  const next = { ...env };
  if (normalizeText(next.COPILOT_WEB_RELAY_WORKER_KIND).toLowerCase() === OPENAI_CODEX_WORKER_KIND) {
    delete next.COPILOT_WEB_RELAY_WORKER_KIND;
    delete next[CODEX_WORKER_ENV.apiKey];
  }
  for (const key of OPENAI_CODEX_WORKER_ENV_VARS) delete next[key];
  if (!enabled) return next;
  const normalizedApiKey = normalizeText(apiKey);
  if (!normalizedApiKey) throw new Error(`${OPENAI_CODEX_CODES.keyMissing}: set the API key in Settings → Providers → OpenAI API`);
  const normalizedDataDir = normalizeText(dataDir);
  if (!normalizedDataDir) throw new Error(`${OPENAI_CODEX_WORKER_KIND}-data-dir-not-configured`);
  for (const key of Object.keys(next)) if (key.startsWith('OPENAI_') || key.startsWith('CODEX_')) delete next[key];
  next.COPILOT_WEB_RELAY_WORKER_KIND = OPENAI_CODEX_WORKER_KIND;
  next[CODEX_WORKER_ENV.apiKey] = normalizedApiKey;
  next.COPILOT_WEB_RELAY_DATA_DIR = path.resolve(normalizedDataDir);
  const normalizedModel = normalizeText(model);
  if (normalizedModel) next[CODEX_WORKER_ENV.model] = normalizedModel;
  const normalizedBaseUrl = normalizeText(baseUrl);
  if (normalizedBaseUrl) next[CODEX_WORKER_ENV.baseUrl] = normalizedBaseUrl;
  if (normalizeText(billingResume)) next[CODEX_WORKER_ENV.billingResume] = normalizeText(billingResume);
  return next;
}

/**
 * One Codex launch from the settings: refuses while OpenAI is switched off
 * (a saved key with the switch off), else applies the key, base URL, the
 * chat's model and the data folder. Without a key the applier throws
 * `openai-codex.key_missing` and no worker starts.
 */
export function applyOpenAICodexLaunch(env, { readSetting, model = '', dataDir = '', billingResume = '' } = {}) {
  const settings = openAICodexLaunchSettings(readSetting);
  if (settings.configured && !settings.enabled) throw new Error(OPENAI_CODEX_DISABLED_MESSAGE);
  return applyOpenAICodexProviderEnvironment(env, {
    enabled: true,
    model,
    apiKey: settings.apiKey,
    baseUrl: settings.baseUrl,
    dataDir,
    billingResume,
  });
}

// ------------------------------------------------------------ codex-plan --
// Codex on the ChatGPT plan: no key, no secret, no tap. The worker runs in
// plan mode on the plan home's sign-in (codex-account.mjs), shared with the
// account host.

export const CODEX_PLAN_SETTINGS_PATH = 'Settings → Providers → Codex';

/** The launch's refusal while Codex is switched off. */
export const CODEX_PLAN_DISABLED_MESSAGE = `${CODEX_PLAN_WORKER_KIND}-disabled: Codex is switched off in ${CODEX_PLAN_SETTINGS_PATH}`;

/** The launch's refusal while nobody is signed in. */
export const CODEX_PLAN_SIGNED_OUT_MESSAGE = `${CODEX_PLAN_CODES.signedOut}: sign in to Codex in ${CODEX_PLAN_SETTINGS_PATH}`;

/** Whether the plan home holds a sign-in (its auth.json, a plain file). Never reads it. */
export function codexPlanSignedInOnDisk(dataDir, { fsImpl = fs } = {}) {
  if (!normalizeText(dataDir)) return false;
  try { return fsImpl.lstatSync(path.join(codexPlanHome(dataDir), CODEX_AUTH_FILE)).isFile(); } catch { return false; }
}

/** Codex's switch: on unless it was switched off (on by default once signed in). */
export function codexPlanSwitchOn(readSetting = () => '') {
  let value = '';
  try { value = normalizeText(readSetting(CODEX_PLAN_SETTINGS.enabled)).toLowerCase(); } catch { value = ''; }
  return value !== 'false';
}

/**
 * Sets the launch environment of a codex-plan worker, or (enabled false)
 * clears this kind's variables (kind-guarded, as for openai-codex). Enabled:
 * every OPENAI_* and CODEX_* variable of the relay's environment is dropped,
 * and so is any key; the worker gets its kind, plan mode, the data folder and
 * the chat's model, never a secret.
 */
export function applyCodexPlanProviderEnvironment(env = {}, { enabled = false, model = '', dataDir = '', billingResume = '' } = {}) {
  const next = { ...env };
  if (normalizeText(next.COPILOT_WEB_RELAY_WORKER_KIND).toLowerCase() === CODEX_PLAN_WORKER_KIND) {
    delete next.COPILOT_WEB_RELAY_WORKER_KIND;
    delete next[CODEX_WORKER_ENV.apiKey];
  }
  for (const key of OPENAI_CODEX_WORKER_ENV_VARS) delete next[key];
  if (!enabled) return next;
  const normalizedDataDir = normalizeText(dataDir);
  if (!normalizedDataDir) throw new Error(`${CODEX_PLAN_WORKER_KIND}-data-dir-not-configured`);
  for (const key of Object.keys(next)) if (key.startsWith('OPENAI_') || key.startsWith('CODEX_')) delete next[key];
  delete next[CODEX_WORKER_ENV.apiKey];
  next.COPILOT_WEB_RELAY_WORKER_KIND = CODEX_PLAN_WORKER_KIND;
  next[CODEX_WORKER_ENV.mode] = CODEX_PLAN_MODE;
  next.COPILOT_WEB_RELAY_DATA_DIR = path.resolve(normalizedDataDir);
  const normalizedModel = normalizeText(model);
  if (normalizedModel) next[CODEX_WORKER_ENV.model] = normalizedModel;
  if (normalizeText(billingResume)) next[CODEX_WORKER_ENV.billingResume] = normalizeText(billingResume);
  return next;
}

/**
 * One codex-plan launch: refuses while Codex is switched off or nobody is
 * signed in (`codex-plan.signed_out`), else applies plan mode.
 */
export function applyCodexPlanLaunch(env, { readSetting = () => '', model = '', dataDir = '', billingResume = '', signedIn = codexPlanSignedInOnDisk } = {}) {
  if (!codexPlanSwitchOn(readSetting)) throw new Error(CODEX_PLAN_DISABLED_MESSAGE);
  if (!signedIn(dataDir)) throw new Error(CODEX_PLAN_SIGNED_OUT_MESSAGE);
  return applyCodexPlanProviderEnvironment(env, { enabled: true, model, dataDir, billingResume });
}
