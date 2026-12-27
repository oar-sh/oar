// The launch of a gemini-plan session worker (server/gemini-plan-worker/):
// a Node process that runs the user's own, unmodified `agy acp` for one
// conversation. The worker reads its kind, its model, the Settings' agy path
// and copy switch, and the relay's data dir (agy's private home lives there)
// from this environment. No credential: agy signs in on its own, in that
// private home; agy's own environment is built from an allow-list in the
// worker (server/gemini-plan/agy-env.mjs), so nothing of this one but what
// that list names reaches agy.
import path from 'path';

import { GEMINI_PLAN_LABEL, GEMINI_PLAN_WORKER_KIND } from '../../shared/gemini-plan.mjs';

// What the launch carries besides the worker kind and the data dir (not
// secrets, so exported under tmux).
export const GEMINI_PLAN_WORKER_ENV_VARS = Object.freeze([
  'GEMINI_PLAN_RELAY_MODEL',
  'GEMINI_PLAN_AGY_PATH',
  'GEMINI_PLAN_PIN_COPY',
]);

function normalizeText(value) {
  return String(value ?? '').trim();
}

/** The launch's refusal for the provider switched off in Settings. */
export function geminiPlanDisabledMessage() {
  return `gemini-plan-disabled: ${GEMINI_PLAN_LABEL} is switched off in Settings → Gemini → Google AI plan`;
}

/**
 * Sets the launch environment of a gemini-plan worker, or (enabled false)
 * clears its variables from it.
 *
 * @param {object} env
 * @param {object} opts
 * @param {boolean} [opts.enabled]
 * @param {string} [opts.model] the conversation's model id
 * @param {string} [opts.agyPath] Settings' agy path override ('' = find it)
 * @param {boolean} [opts.pinCopy] run the read-only pinned copy
 * @param {string} opts.dataDir the relay's resolved data dir: required, the
 *   worker refuses to start agy without an absolute one
 */
export function applyGeminiPlanProviderEnvironment(env = {}, {
  enabled = false,
  model = '',
  agyPath = '',
  pinCopy = false,
  dataDir = '',
} = {}) {
  const next = { ...env };
  if (normalizeText(next.COPILOT_WEB_RELAY_WORKER_KIND).toLowerCase() === GEMINI_PLAN_WORKER_KIND) delete next.COPILOT_WEB_RELAY_WORKER_KIND;
  for (const key of GEMINI_PLAN_WORKER_ENV_VARS) delete next[key];
  if (!enabled) return next;
  const normalizedDataDir = normalizeText(dataDir);
  if (!normalizedDataDir) throw new Error('gemini-plan-data-dir-not-configured');
  // The worker and agy use no API key (agy signs in on its own): none from
  // the relay's environment rides along, not even to the worker.
  for (const key of Object.keys(next)) {
    if (/_API_KEY$/i.test(key) || key === 'GOOGLE_APPLICATION_CREDENTIALS') delete next[key];
  }
  next.COPILOT_WEB_RELAY_WORKER_KIND = GEMINI_PLAN_WORKER_KIND;
  // As the Cursor launch does: the relay's own resolved, absolute data dir,
  // so the worker never resolves a relative one or the config's again.
  next.COPILOT_WEB_RELAY_DATA_DIR = path.resolve(normalizedDataDir);
  const normalizedModel = normalizeText(model);
  if (normalizedModel) next.GEMINI_PLAN_RELAY_MODEL = normalizedModel;
  const normalizedAgyPath = normalizeText(agyPath);
  if (normalizedAgyPath) next.GEMINI_PLAN_AGY_PATH = normalizedAgyPath;
  if (pinCopy === true) next.GEMINI_PLAN_PIN_COPY = '1';
  return next;
}

/** The gemini-plan worker's script. */
export function resolveGeminiPlanWorkerScriptPath(env = {}) {
  const explicit = normalizeText(env?.COPILOT_WEB_RELAY_GEMINI_PLAN_WORKER_PATH);
  if (explicit) return explicit;
  const repoRoot = normalizeText(env?.COPILOT_WEB_RELAY_ROOT);
  if (repoRoot) return path.join(repoRoot, 'server', 'gemini-plan-worker', 'gemini-plan-session-worker.mjs');
  const serverDir = normalizeText(env?.COPILOT_WEB_RELAY_SERVER_DIR);
  if (serverDir) return path.join(serverDir, 'gemini-plan-worker', 'gemini-plan-session-worker.mjs');
  return path.join(process.cwd(), 'server', 'gemini-plan-worker', 'gemini-plan-session-worker.mjs');
}

// The launch service's node worker descriptor of the kind.
export const GEMINI_PLAN_WORKER_DESCRIPTORS = Object.freeze({
  [GEMINI_PLAN_WORKER_KIND]: Object.freeze({
    resolveScriptPath: resolveGeminiPlanWorkerScriptPath,
    windowsTitle: 'Gemini Plan Worker',
  }),
});
