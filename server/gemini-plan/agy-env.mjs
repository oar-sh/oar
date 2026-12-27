// The environment every agy process OAR starts runs in. Built from an
// allow-list, never from a copy of the relay's environment: no API-key mode,
// application default credentials, gateway or base-URL override can reach
// agy, and none of OAR's own credentials either. The user's proxy and CA
// settings pass through unchanged (their network, not a redirect).
//
// Two ways to keep agy's state (its sign-in, config and conversations) in the
// relay's private agy home (agy-paths.mjs):
//   'gemini-dir' (default) acp and login get `--gemini-dir <private home>` and
//                keep the user's HOME, so the agent's own shell commands and
//                tools never get a HOME (`~/...`) inside the private home with
//                agy's sign-in. `agy usage` has no such flag and would run with
//                HOME set to the private home; it runs no agent tool calls (and
//                is refused today, agy-launch.mjs).
//   'home'       every agy process runs with HOME (and on Windows the profile
//                folders) set to the private home. The agent's shell commands
//                see that HOME too, so `~/` reaches the sign-in: not the default.

export const AGY_HOME_MODES = Object.freeze({ home: 'home', geminiDir: 'gemini-dir' });
export const AGY_HOME_MODE = AGY_HOME_MODES.geminiDir;

export const AGY_AUTO_UPDATE_ENV = 'AGY_CLI_DISABLE_AUTO_UPDATE';
// The exact string: every listed agy version takes `true`, `1`/`on` only later ones.
export const AGY_AUTO_UPDATE_VALUE = 'true';

const POSIX_PASS = [
  'PATH', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'COLORTERM', 'TZ', 'TMPDIR',
  // The locale, each by name (no LC_* wildcard).
  'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'LC_COLLATE', 'LC_NUMERIC', 'LC_TIME',
  'LC_MONETARY', 'LC_PAPER', 'LC_NAME', 'LC_ADDRESS', 'LC_TELEPHONE', 'LC_MEASUREMENT', 'LC_IDENTIFICATION',
  // The desktop keyring (Secret Service) is reached over the session bus.
  'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
];
const WINDOWS_PASS = [
  'PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'TEMP', 'TMP', 'TZ',
  'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
  'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
  'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432',
];
// The user's own home folders: passed through when agy keeps the real HOME.
const POSIX_HOME_VARS = ['HOME'];
const WINDOWS_HOME_VARS = ['USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'APPDATA', 'LOCALAPPDATA'];
const NETWORK_PASS = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR',
];

// Dropped even if a pass list above ever named them.
const DROPPED_PREFIXES = ['GEMINI_', 'GOOGLE_', 'AGY_', 'CLOUDSDK_', 'OAR_'];
const DROPPED_NAMES = ['OAR_AGENT_TOKEN'];

function isDropped(name) {
  const upper = name.toUpperCase();
  return DROPPED_NAMES.includes(upper) || DROPPED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

function joinWin(base, ...parts) {
  return [String(base).replace(/[\\/]+$/, ''), ...parts].join('\\');
}

/** Whether the private home replaces HOME for this kind of agy process. */
export function agyOverridesHome({ homeMode = AGY_HOME_MODE, mode = 'acp' } = {}) {
  return homeMode !== AGY_HOME_MODES.geminiDir || mode === 'usage';
}

/**
 * @param {NodeJS.ProcessEnv} env the relay's environment
 * @param {object} opts
 * @param {string} opts.privateHome absolute path of the relay's private agy home
 * @param {string} [opts.platform] process.platform
 * @param {'home'|'gemini-dir'} [opts.homeMode]
 * @param {'acp'|'login'|'usage'} [opts.mode]
 * @returns {Record<string, string>}
 */
export function buildAgyEnv(env = process.env, {
  privateHome,
  platform = process.platform,
  homeMode = AGY_HOME_MODE,
  mode = 'acp',
} = {}) {
  const home = String(privateHome || '');
  if (!home) throw new Error('agy env: no private home');
  const windows = platform === 'win32';
  const overrideHome = agyOverridesHome({ homeMode, mode });
  const pass = [
    ...(windows ? WINDOWS_PASS : POSIX_PASS),
    ...NETWORK_PASS,
    ...(overrideHome ? [] : (windows ? WINDOWS_HOME_VARS : POSIX_HOME_VARS)),
  ];
  // Windows names are case-insensitive; POSIX ones are not.
  const key = (name) => (windows ? name.toUpperCase() : name);
  const allowed = new Set(pass.map(key));
  const out = {};
  for (const [name, value] of Object.entries(env && typeof env === 'object' ? env : {})) {
    if (value == null || isDropped(name)) continue;
    if (allowed.has(key(name))) out[name] = String(value);
  }
  if (overrideHome) {
    if (windows) {
      out.USERPROFILE = home;
      out.HOME = home;
      out.APPDATA = joinWin(home, 'AppData', 'Roaming');
      out.LOCALAPPDATA = joinWin(home, 'AppData', 'Local');
    } else {
      out.HOME = home;
    }
  }
  out[AGY_AUTO_UPDATE_ENV] = AGY_AUTO_UPDATE_VALUE;
  return out;
}
