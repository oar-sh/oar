// Everything needed to start one Codex app-server, in one call: the verified
// binary (codex-binary.mjs), the chat's home (codex-paths.mjs), the config
// OAR writes into it (codex-config.mjs), the arguments and the environment
// (codex-env.mjs). The openai-codex worker spawns exactly what
// resolveCodexLaunch answers, and nothing else. Also Codex's sandbox
// self-test (checkCodexSandbox), which runs that same launch.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { OPENAI_CODEX_CODES } from '../../shared/openai-codex.mjs';
import { resolveCodexBinary } from './codex-binary.mjs';
import { CODEX_CONFIG_FILE, ensureCodexHome, findForeignCodexConfig } from './codex-paths.mjs';
import { codexConfigToml } from './codex-config.mjs';
import { buildCodexEnv } from './codex-env.mjs';
import { writeCodexRules } from './codex-rules.mjs';

// stdio JSON-RPC; an unknown config key stops Codex instead of being ignored.
export const CODEX_APP_SERVER_ARGS = Object.freeze(['app-server', '--strict-config', '--listen', 'stdio://']);
// The same config check without starting the server: prints the config
// requirements (managed, registry or cloud) as JSON and exits.
export const CODEX_STARTUP_PROBE_ARGS = Object.freeze(['app-server', '--strict-config', '--print-startup-config']);

function refusal(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

/** Writes the whole config file (owner-only), through a temporary file and a rename. */
export function writeCodexConfig(codexHome, text, { fsImpl = fs } = {}) {
  const target = path.join(codexHome, CODEX_CONFIG_FILE);
  const temp = path.join(codexHome, `.${CODEX_CONFIG_FILE}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fsImpl.writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
  try {
    fsImpl.renameSync(temp, target);
  } catch (error) {
    try { fsImpl.rmSync(temp, { force: true }); } catch {}
    throw error;
  }
  try { fsImpl.chmodSync(target, 0o600); } catch {}
  return target;
}

/**
 * What `app-server --print-startup-config` says about settings OAR did not
 * write: null when nothing, else a refusal. Its output is one JSON line:
 * `{"appServerVersion", "configRequirements": {"requirements": null | {...}}}`
 * or `{"error": {...}}` when the config does not load.
 */
export function startupConfigProblem(stdout) {
  const line = String(stdout || '').split(/\r?\n/).map((text) => text.trim()).find((text) => text.startsWith('{'));
  let parsed = null;
  try { parsed = JSON.parse(line || ''); } catch {}
  if (!parsed || typeof parsed !== 'object') return refusal(OPENAI_CODEX_CODES.foreignConfig, 'Codex did not report its startup config');
  if (parsed.error) {
    return refusal(OPENAI_CODEX_CODES.foreignConfig, `Codex refused its config: ${String(parsed.error?.message || 'unknown error').slice(0, 300)}`);
  }
  const requirements = parsed.configRequirements?.requirements;
  if (requirements !== null && requirements !== undefined) {
    return refusal(OPENAI_CODEX_CODES.foreignConfig, 'a managed Codex configuration (system policy or organization requirements) is in effect on this machine; OAR runs Codex only with its own config');
  }
  return null;
}

/**
 * @param {object} opts
 * @param {string} opts.dataDir the relay's data dir (absolute)
 * @param {string} opts.conversationId
 * @param {string|null} opts.storeDir the ready codex store folder
 * @param {number} opts.tapPort the worker's tap port
 * @param {string} [opts.tapToken] only for the env fallback: the tap token in Codex's env (default '': it goes in thread/start's config)
 * @param {object} [opts.config] buildCodexConfig's other options (model, webSearch, subagents, autoCompactTokens)
 * @returns {{ ok: true, command: string, args: string[], env: Record<string,string>, codexHome: string, configPath: string, entry: object, platformKey: string, binary: object }
 *   | { ok: false, code: string, message: string, path?: string }}
 */
export function resolveCodexLaunch({
  dataDir,
  conversationId,
  storeDir,
  tapPort,
  tapToken = '',
  config = {},
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  fsImpl = fs,
  resolveBinary = resolveCodexBinary,
  ensureHome = ensureCodexHome,
  writeRules = writeCodexRules,
  binaryOptions = {},
} = {}) {
  const binary = resolveBinary({ storeDir, platform, arch, fsImpl, ...binaryOptions });
  if (!binary.ok) return binary;
  const codexHome = ensureHome(dataDir, conversationId, { platform, env, fsImpl });
  const foreign = findForeignCodexConfig({ home: codexHome, platform, env, fsImpl });
  if (foreign) {
    return refusal(OPENAI_CODEX_CODES.foreignConfig,
      `a Codex configuration OAR did not write is present (${foreign}); OAR runs Codex only with its own config`, { path: foreign });
  }
  // By default the tap token travels in thread/start's config (codexThreadConfig)
  // and Codex's env holds none; `tapToken` here is the env fallback.
  const configPath = writeCodexConfig(codexHome, codexConfigToml({ ...config, tapPort, tokenVia: tapToken ? 'env' : 'config' }), { fsImpl });
  const rulesPath = writeRules(codexHome, { fsImpl });
  return {
    ok: true,
    command: binary.command,
    args: [...CODEX_APP_SERVER_ARGS],
    env: buildCodexEnv(env, { codexHome, tapToken, platform }),
    codexHome,
    configPath,
    rulesPath,
    entry: binary.entry,
    platformKey: binary.platformKey,
    binary,
  };
}

/**
 * A spawn function that starts exactly this launch (command, arguments, env),
 * without a shell; anything else is refused.
 */
export function codexLaunchSpawn(launch, spawnImpl) {
  return (command, args, options = {}) => {
    if (command !== launch.command) throw new Error('openai-codex: spawn of another command');
    const allowed = [launch.args, [...CODEX_STARTUP_PROBE_ARGS]].some((list) => JSON.stringify(list) === JSON.stringify(args));
    if (!allowed) throw new Error('openai-codex: spawn with other arguments');
    return spawnImpl(command, [...args], { ...options, env: launch.env, shell: false, windowsHide: true });
  };
}

// ---------------------------------------------------------------- sandbox --

/**
 * Codex's sandbox self-test (plan §5, as ruled for 0.9.49): whether Codex's
 * OS sandbox runs on this machine. It runs twice through `codex sandbox --`
 * with the chat's own launch (binary, env, CODEX_HOME):
 * - `sh -c 'exit 0'` must exit 0. Without that, the sandbox could not start
 *   at all (no user namespaces, bwrap failing), and the next probe's failure
 *   would prove nothing.
 * - `sh -c 'touch <probe>'` must fail, and the probe file must not exist.
 *
 * What it guards: in plan mode (`on-request`, read-only) every command runs
 * in the sandbox, the ones OAR accepts and the ones no rule names, which run
 * without asking OAR. It is the fail-closed switch: no sandbox (this test
 * failed, or win32), no command at all (codex-approvals.mjs).
 */

export const CODEX_SANDBOX_CHECK_TIMEOUT_MS = 15_000;
const PROBE_DIR = 'sandbox-check';

function runSandboxProbe(spawnImpl, command, args, { env, cwd, timeoutMs }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(command, args, { env, cwd, stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    } catch (error) {
      resolve({ code: null, error: error?.code || error?.message || 'spawn failed' });
      return;
    }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve({ code: null, error: 'timed out' }); }, timeoutMs);
    timer.unref?.();
    child.once('error', (error) => { clearTimeout(timer); resolve({ code: null, error: error?.code || error?.message || 'spawn failed' }); });
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
}

/** `{ available, reason }` of Codex's sandbox, for a launch that resolveCodexLaunch gave. */
export async function checkCodexSandbox({
  launch,
  platform = process.platform,
  spawnImpl = spawn,
  fsImpl = fs,
  timeoutMs = CODEX_SANDBOX_CHECK_TIMEOUT_MS,
  // A folder of its own per worker in the shared plan home (codex-plan), so
  // two workers' probes never meet.
  probeDir = PROBE_DIR,
} = {}) {
  if (platform === 'win32') return { available: false, reason: 'Codex has no sandbox on Windows' };
  if (!launch?.command || !launch?.codexHome) return { available: false, reason: 'no Codex launch' };
  const dir = path.join(launch.codexHome, path.basename(String(probeDir || PROBE_DIR)));
  const probe = path.join(dir, 'write-probe');
  try {
    fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fsImpl.rmSync(probe, { force: true });
  } catch (error) {
    return { available: false, reason: `the check's folder failed (${error?.code || error?.message})` };
  }
  if (dir === path.join(launch.codexHome, PROBE_DIR)) return probeSandbox({ launch, dir, probe, spawnImpl, fsImpl, timeoutMs });
  try {
    return await probeSandbox({ launch, dir, probe, spawnImpl, fsImpl, timeoutMs });
  } finally {
    try { fsImpl.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

async function probeSandbox({ launch, dir, probe, spawnImpl, fsImpl, timeoutMs }) {
  const options = { env: launch.env, cwd: dir, timeoutMs };
  const runs = await runSandboxProbe(spawnImpl, launch.command, ['sandbox', '--', '/bin/sh', '-c', 'exit 0'], options);
  if (runs.code !== 0) return { available: false, reason: `the sandbox does not start (${runs.error || `exit ${runs.code ?? runs.signal}`})` };
  const write = await runSandboxProbe(spawnImpl, launch.command, ['sandbox', '--', '/bin/sh', '-c', 'touch "$1"', 'sh', probe], options);
  let written = false;
  try { written = fsImpl.existsSync(probe); } catch {}
  try { fsImpl.rmSync(probe, { force: true }); } catch {}
  if (write.code === 0 || written) return { available: false, reason: 'the sandbox let a write through' };
  return { available: true, reason: '' };
}
