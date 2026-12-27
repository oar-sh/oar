// Everything needed to start one agy process, in one call: the verified
// binary (agy-binary.mjs), the private home (agy-paths.mjs), the arguments
// (agy-args.mjs) and the environment (agy-env.mjs). Every agy spawn of the
// relay and of the gemini-plan worker goes through resolveAgyLaunch and
// spawns exactly what it answers.
import { ensureAgyPrivateHome, ensureAgyUsageHome } from './agy-paths.mjs';
import { AGY_USAGE_DISABLED_CODE, assertAgyArgs, buildAgyArgs } from './agy-args.mjs';
import { windowsSystemToolPath } from '../../shared/windows-system-tools.mjs';
import { AGY_HOME_MODE, AGY_HOME_MODES, buildAgyEnv } from './agy-env.mjs';
import { resolveAgyBinary } from './agy-binary.mjs';

/**
 * @param {object} opts
 * @param {'acp'|'login'|'usage'} [opts.mode]
 * @param {{ agyPath?: string, pinCopy?: boolean }} [opts.settings] the Settings values
 * @param {string} opts.dataDir the relay's data dir (absolute)
 * @param {NodeJS.ProcessEnv} [opts.env] the relay's environment
 * @param {'home'|'gemini-dir'} [opts.homeMode]
 * @returns {{ ok: true, command: string, args: string[], env: Record<string,string>, entry: object,
 *   platformKey: string, privateHome: string, homeMode: string, pinned: boolean, installPath: string }
 *   | { ok: false, code: string, message: string, path?: string }}
 */
export function resolveAgyLaunch({
  mode = 'acp',
  settings = {},
  dataDir,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  homeMode = AGY_HOME_MODE,
  resolveBinary = resolveAgyBinary,
  ensureHome = ensureAgyPrivateHome,
  ensureUsageHome = ensureAgyUsageHome,
  binaryOptions = {},
  // The owner's click on "Check quota now": the one way a usage launch is built.
  quotaCheck = false,
} = {}) {
  if (mode === 'usage' && quotaCheck !== true) {
    return { ok: false, code: AGY_USAGE_DISABLED_CODE, message: 'agy usage is off: it cannot run with telemetry off' };
  }
  const binary = resolveBinary({
    settingPath: settings?.agyPath || '',
    pinCopy: settings?.pinCopy === true,
    dataDir,
    env,
    platform,
    arch,
    ...binaryOptions,
  });
  if (!binary.ok) return binary;
  const privateHome = ensureHome(dataDir, { platform, env });
  const geminiDir = homeMode === AGY_HOME_MODES.geminiDir && mode !== 'usage' ? privateHome : '';
  // agy usage has no --gemini-dir: in gemini-dir mode its HOME is the usage
  // home, whose .gemini leads to the private home (else it finds no sign-in).
  const envHome = homeMode === AGY_HOME_MODES.geminiDir && mode === 'usage'
    ? ensureUsageHome(dataDir, privateHome, { platform, env })
    : privateHome;
  return {
    ok: true,
    command: binary.command,
    args: buildAgyArgs({ mode, geminiDir, quotaCheck: mode === 'usage' }),
    env: buildAgyEnv(env, { privateHome: envHome, platform, homeMode, mode }),
    entry: binary.entry,
    platformKey: binary.platformKey,
    privateHome,
    homeMode,
    pinned: binary.pinned,
    installPath: binary.installPath,
    ...(mode === 'usage' ? { quotaCheck: true } : {}),
  };
}

/**
 * A spawn function for Grok's AcpClient that starts exactly this launch: the
 * client's own environment defaults are replaced by the launch's env, and the
 * arguments are checked against the hard limits once more. The one other
 * command it runs is the client's own Windows tree kill on dispose: the
 * System32 taskkill, exactly `/pid <pid> /t /f`, for a process this wrapper
 * started, without a shell and in the launch's scrubbed env (never the
 * relay's). Anything else is refused.
 */
export function agyLaunchSpawn(launch, spawnImpl, {
  taskkillPath = () => windowsSystemToolPath('taskkill'),
} = {}) {
  const spawnedPids = new Set();
  const isTreeKill = (command, args) => {
    const killer = String(taskkillPath() || '');
    if (!/^[A-Za-z]:\\/.test(killer) || !/\\system32\\taskkill\.exe$/i.test(killer) || command !== killer) return false;
    if (!Array.isArray(args) || args.length !== 4 || args[0] !== '/pid' || args[2] !== '/t' || args[3] !== '/f') return false;
    return /^[1-9][0-9]*$/.test(String(args[1])) && spawnedPids.has(Number(args[1]));
  };
  return (command, args, options = {}) => {
    if (command !== launch.command) {
      if (!isTreeKill(command, args)) throw new Error('gemini-plan: spawn of another command');
      return spawnImpl(command, [...args], { ...options, env: launch.env, shell: false, windowsHide: true });
    }
    if (JSON.stringify(args) !== JSON.stringify(launch.args)) throw new Error('gemini-plan: spawn with other arguments');
    assertAgyArgs(args, { quotaCheck: launch.quotaCheck === true });
    const child = spawnImpl(command, args, {
      ...options,
      env: launch.env,
      shell: false,
      windowsHide: true,
    });
    if (Number.isInteger(child?.pid) && child.pid > 0) spawnedPids.add(child.pid);
    return child;
  };
}
