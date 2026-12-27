// The only place agy's command line is built. Every agy process OAR starts
// gets its arguments from buildAgyArgs, and assertAgyArgs re-checks the result:
// `acp` always carries `--disable-telemetry`, and none of the flags that would
// redirect agy, hand its loop to another endpoint, open a remote session or
// switch off its permission prompts can ever be emitted. There is no
// passthrough of caller-supplied arguments.

export const AGY_DISABLE_TELEMETRY_FLAG = '--disable-telemetry';
export const AGY_LOGIN_FLAG = '--login';
export const AGY_GEMINI_DIR_FLAG = '--gemini-dir';

export const AGY_FORBIDDEN_FLAGS = Object.freeze([
  '--remote-control',
  '--remote-agent',
  '--cloud_code_endpoint',
  '--use_stubby_auth',
  '--ide-mcp-port',
  '--dangerously-skip-permissions',
  '--sandbox',
]);

export const AGY_FORBIDDEN_SUBCOMMANDS = Object.freeze(['remote-control', 'update']);

// `agy usage` has no --disable-telemetry switch, and every agy process OAR
// starts runs with telemetry off: refused (fail closed), except for the one
// the owner asks for with "Check quota now" on the usage card (the owner's
// decision on the usage slice: one call per click, never automatic). That
// call is built with `quotaCheck: true` and is exactly `usage --json`.
export const AGY_USAGE_DISABLED_CODE = 'gemini-plan.usage_disabled';
export const AGY_QUOTA_CHECK_ARGS = Object.freeze(['usage', '--json']);

function usageRefused() {
  return Object.assign(new Error('agy args: agy usage is off (it cannot run with telemetry off)'), { code: AGY_USAGE_DISABLED_CODE });
}

export const AGY_ARG_MODES = Object.freeze({
  acp: 'acp',
  login: 'login',
  usage: 'usage',
});

function flagName(arg) {
  const text = String(arg);
  const eq = text.indexOf('=');
  return eq > 0 ? text.slice(0, eq) : text;
}

/**
 * Throws when an agy argument list breaks a hard limit. Called by
 * buildAgyArgs on its own result and by anything that spawns agy.
 * `quotaCheck: true` lets exactly AGY_QUOTA_CHECK_ARGS through.
 */
export function assertAgyArgs(args, { quotaCheck = false } = {}) {
  if (!Array.isArray(args) || args.length === 0) throw new Error('agy args: empty');
  for (const arg of args) {
    if (typeof arg !== 'string') throw new Error('agy args: not a string');
    const name = flagName(arg).toLowerCase();
    // `--remote_control` and `--remote-control` alike.
    const normalized = name.replace(/_/g, '-');
    if (AGY_FORBIDDEN_FLAGS.some((flag) => flag.replace(/_/g, '-') === normalized)) {
      throw new Error(`agy args: forbidden flag ${name}`);
    }
  }
  const subcommand = String(args[0]).toLowerCase();
  if (subcommand === 'usage') {
    if (quotaCheck === true && JSON.stringify(args) === JSON.stringify(AGY_QUOTA_CHECK_ARGS)) return args;
    throw usageRefused();
  }
  if (AGY_FORBIDDEN_SUBCOMMANDS.includes(subcommand)) throw new Error(`agy args: forbidden subcommand ${subcommand}`);
  if (subcommand === 'acp' && !args.includes(AGY_DISABLE_TELEMETRY_FLAG)) {
    throw new Error('agy args: acp without --disable-telemetry');
  }
  return args;
}

/**
 * @param {object} opts
 * @param {'acp'|'login'|'usage'} opts.mode
 *   acp: the agent over ACP (`agy acp --disable-telemetry`);
 *   login: the sign-in process (`agy acp --login --disable-telemetry`);
 *   usage: the quota read (`agy usage --json`); it has no telemetry switch,
 *   so it is refused (gemini-plan.usage_disabled) unless `quotaCheck` is set.
 * @param {string} [opts.geminiDir] absolute path of the private agy state dir,
 *   added as `--gemini-dir` to acp and login (homeMode 'gemini-dir' only)
 * @param {boolean} [opts.quotaCheck] the owner's click on "Check quota now"
 * @returns {string[]}
 */
export function buildAgyArgs({ mode, geminiDir = '', quotaCheck = false } = {}) {
  const dir = String(geminiDir || '');
  if (dir && !/^(?:\/|[A-Za-z]:[\\/])/.test(dir)) throw new Error('agy args: --gemini-dir must be absolute');
  const dirArgs = dir ? [AGY_GEMINI_DIR_FLAG, dir] : [];
  let args;
  if (mode === AGY_ARG_MODES.acp) args = ['acp', AGY_DISABLE_TELEMETRY_FLAG, ...dirArgs];
  else if (mode === AGY_ARG_MODES.login) args = ['acp', AGY_LOGIN_FLAG, AGY_DISABLE_TELEMETRY_FLAG, ...dirArgs];
  else if (mode === AGY_ARG_MODES.usage && quotaCheck === true) args = [...AGY_QUOTA_CHECK_ARGS];
  else if (mode === AGY_ARG_MODES.usage) throw usageRefused();
  else throw new Error(`agy args: unknown mode ${String(mode)}`);
  return assertAgyArgs(args, { quotaCheck });
}
