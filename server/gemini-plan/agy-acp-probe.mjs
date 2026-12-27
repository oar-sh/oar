// The sign-in status and the sign-out, both over ACP and never by reading a
// token: agy (1.5.24 and 1.6.4) has no `login --status`, so the probe starts `agy acp
// --disable-telemetry`, sends initialize and then session/new in an empty
// scratch cwd. An auth-required error (-32000) means signed out, a session id
// signed in (the session is closed at once and the process ends). Sign-out is
// ACP `logout`. Reuses Grok's hand-written AcpClient unchanged; the spawn is
// the launch's own (agyLaunchSpawn), so the client's env defaults never apply.
import { spawn } from 'node:child_process';

import { AcpClient } from '../grok-worker/acp-client.mjs';
import {
  AGY_ACP_PROTOCOL_VERSION,
  AGY_CLIENT_CAPABILITIES,
  GEMINI_PLAN_LOGIN_STATES,
  geminiPlanModelNeedsTelemetry,
} from '../../shared/gemini-plan.mjs';
import { agyLaunchSpawn } from './agy-launch.mjs';
import { checkAgentInfo, classifyAgyExit, classifySpawnError } from './agy-binary.mjs';
import { scrubAgyText } from './agy-scrub.mjs';

export const ACP_AUTH_REQUIRED_CODE = -32000;
export const AGY_PROBE_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 5_000;
const STDERR_TAIL_CHARS = 600;

export const AGY_CLIENT_INFO = Object.freeze({ name: 'oar', version: '1.0.0' });

function acpCodeOf(error) {
  const code = error?.acp?.code;
  return Number.isInteger(code) ? code : null;
}

/**
 * The base model list of a session/new answer: `{ availableModels: [{modelId, name}], currentModelId }`,
 * without the models that need telemetry.
 */
export function modelsOfSessionNew(result) {
  const list = Array.isArray(result?.models?.availableModels) ? result.models.availableModels : [];
  const availableModels = list
    .map((model) => ({ modelId: String(model?.modelId || '').trim(), name: String(model?.name || model?.modelId || '').trim() }))
    .filter((model) => model.modelId && !geminiPlanModelNeedsTelemetry(model));
  const current = String(result?.models?.currentModelId || '').trim();
  // agy's default is judged by its own list entry too (an opaque id named for such a model).
  const currentModelId = current && !geminiPlanModelNeedsTelemetry(current, list) ? current : null;
  return { availableModels, currentModelId };
}

async function withAgyClient(launch, { cwd, spawnImpl = spawn, createClient, timeoutMs = AGY_PROBE_TIMEOUT_MS }, body) {
  const client = createClient
    ? createClient({ launch, cwd })
    : new AcpClient({ command: launch.command, args: launch.args, env: launch.env, cwd, spawnImpl: agyLaunchSpawn(launch, spawnImpl) });
  let stderr = '';
  client.on?.('stderr', (text) => { stderr = `${stderr}${text}`.slice(-STDERR_TAIL_CHARS * 4); });
  let exit = null;
  client.on?.('exit', (info) => { exit = info || {}; });
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('agy did not answer in time'), { probeTimeout: true })), timeoutMs);
    timer.unref?.();
  });
  try {
    client.start();
    const initializeResult = await Promise.race([client.request('initialize', {
      protocolVersion: AGY_ACP_PROTOCOL_VERSION,
      clientCapabilities: AGY_CLIENT_CAPABILITIES,
      clientInfo: AGY_CLIENT_INFO,
    }, timeoutMs), timeout]);
    const version = checkAgentInfo(initializeResult, launch.entry);
    if (!version.ok) return { agy: version };
    return await Promise.race([body(client, initializeResult), timeout]);
  } catch (error) {
    if (error?.code && !error?.acp) return { agy: classifySpawnError(error) };
    const cpu = exit ? classifyAgyExit({ ...exit, stderr }) : null;
    if (cpu) return { agy: cpu };
    return { error, stderr: scrubAgyText(stderr, '', { links: 'remove' }).slice(-STDERR_TAIL_CHARS) };
  } finally {
    if (timer) clearTimeout(timer);
    try { await client.dispose(); } catch {}
  }
}

/**
 * @param {object} launch resolveAgyLaunch({ mode: 'acp' }) when ok
 * @param {object} opts
 * @param {string} opts.cwd the probe's empty scratch cwd
 * @returns {Promise<{ state: 'signed_in'|'signed_out'|'unknown', models?: object, agy?: object, errorCode?: number|null, message?: string }>}
 */
export async function probeAgyStatus(launch, opts) {
  const result = await withAgyClient(launch, opts, async (client) => {
    let created;
    try {
      created = await client.request('session/new', { cwd: opts.cwd, mcpServers: [] }, opts.timeoutMs || AGY_PROBE_TIMEOUT_MS);
    } catch (error) {
      if (acpCodeOf(error) === ACP_AUTH_REQUIRED_CODE) return { state: GEMINI_PLAN_LOGIN_STATES.signedOut };
      throw error;
    }
    const sessionId = String(created?.sessionId || '').trim();
    if (!sessionId) return { state: GEMINI_PLAN_LOGIN_STATES.unknown, message: 'agy answered session/new without a session id' };
    try {
      await client.request('session/close', { sessionId }, CLOSE_TIMEOUT_MS);
    } catch {
      /* best effort: the process ends right after */
    }
    return { state: GEMINI_PLAN_LOGIN_STATES.signedIn, models: modelsOfSessionNew(created) };
  });
  if (result.state) return result;
  if (result.agy) return { state: GEMINI_PLAN_LOGIN_STATES.unknown, agy: result.agy, message: result.agy.message };
  return {
    state: GEMINI_PLAN_LOGIN_STATES.unknown,
    errorCode: acpCodeOf(result.error),
    message: scrubAgyText(result.error?.message || 'the status check failed', '', { links: 'remove' }),
    ...(result.stderr ? { stderr: result.stderr } : {}),
  };
}

/** ACP `logout`. OAR never deletes anything in agy's home itself. */
export async function logoutAgy(launch, opts) {
  const result = await withAgyClient(launch, opts, async (client) => {
    await client.request('logout', {}, opts.timeoutMs || AGY_PROBE_TIMEOUT_MS);
    return { ok: true };
  });
  if (result.ok) return result;
  if (result.agy) return { ok: false, code: result.agy.code, message: result.agy.message };
  return { ok: false, errorCode: acpCodeOf(result.error), message: scrubAgyText(result.error?.message || 'sign-out failed', '', { links: 'remove' }) };
}
