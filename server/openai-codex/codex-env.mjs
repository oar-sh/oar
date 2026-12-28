// The environment of every Codex app-server OAR starts. Built from an
// allow-list, never from a copy of the worker's environment: no OpenAI key,
// no Codex access token, no base-URL override and none of OAR's own
// credentials can reach Codex. Codex gets exactly two values of OAR's own:
// CODEX_HOME (the chat's home) and the tap token its `oar` provider sends to
// the worker's loopback tap. The agent's own shell commands see even less
// (shell_environment_policy in codex-config.mjs drops OAR_*, OPENAI_*,
// CODEX_*, GIT_CONFIG_*, GIT_EXTERNAL_DIFF and everything named like a key,
// token or secret, then sets git's fsmonitor, diff.external, pager and
// log.showSignature off). No
// GIT_* variable is on the pass lists below, so none of the relay's reaches
// Codex.
//
// HOME stays the relay user's own, so the agent's commands see git config and
// ssh as in a Claude session; Codex reads its own state only from CODEX_HOME.
import { CODEX_TAP_TOKEN_ENV } from './codex-config.mjs';

const POSIX_PASS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'COLORTERM', 'TZ', 'TMPDIR',
  'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'LC_COLLATE', 'LC_NUMERIC', 'LC_TIME',
  'LC_MONETARY', 'LC_PAPER', 'LC_NAME', 'LC_ADDRESS', 'LC_TELEPHONE', 'LC_MEASUREMENT', 'LC_IDENTIFICATION',
  'XDG_RUNTIME_DIR', 'SSH_AUTH_SOCK',
];
const WINDOWS_PASS = [
  'PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'TEMP', 'TMP', 'TZ',
  'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
  'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
  'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'PSModulePath',
];
const NETWORK_PASS = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR',
];

// Dropped even if a pass list above ever named them.
const DROPPED_PREFIXES = ['OPENAI_', 'CODEX_', 'OAR_', 'AZURE_OPENAI', 'ANTHROPIC_'];
const DROPPED_NAMES = ['OAR_AGENT_TOKEN'];

const PROXY_NAMES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'];
// The tap is on loopback: Codex must never reach it through a proxy (the
// call carries the tap token, and a remote proxy cannot reach it at all).
export const CODEX_LOOPBACK_NO_PROXY = Object.freeze(['127.0.0.1', 'localhost']);

/**
 * When any proxy variable is passed: NO_PROXY and no_proxy (one name on
 * Windows, where names are case-blind) set to what was there plus loopback.
 */
function withLoopbackNoProxy(out, windows) {
  const names = Object.keys(out);
  const proxied = names.some((name) => PROXY_NAMES.includes(name.toUpperCase()) && String(out[name]).trim());
  if (!proxied) return out;
  const noProxyNames = names.filter((name) => name.toUpperCase() === 'NO_PROXY');
  const entries = [];
  for (const name of noProxyNames) {
    for (const part of String(out[name]).split(',')) {
      const value = part.trim();
      if (value && !entries.includes(value)) entries.push(value);
    }
  }
  for (const host of CODEX_LOOPBACK_NO_PROXY) if (!entries.includes(host)) entries.push(host);
  const value = entries.join(',');
  if (windows) {
    for (const name of noProxyNames) delete out[name];
    out[noProxyNames[0] || 'NO_PROXY'] = value;
  } else {
    out.NO_PROXY = value;
    out.no_proxy = value;
  }
  return out;
}

/** Whether a name never reaches Codex, whatever the pass lists say (OPENAI_*, CODEX_*, OAR_*, keys). */
export function isDroppedCodexEnvName(name) {
  const upper = String(name || '').toUpperCase();
  return DROPPED_NAMES.includes(upper) || DROPPED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * @param {NodeJS.ProcessEnv} env the worker's environment
 * @param {object} opts
 * @param {string} opts.codexHome the chat's CODEX_HOME (absolute)
 * @param {string} [opts.tapToken] the tap token; omitted when it travels in thread/start's config instead
 * @param {string} [opts.platform]
 * @returns {Record<string, string>}
 */
export function buildCodexEnv(env = process.env, { codexHome, tapToken = '', platform = process.platform } = {}) {
  const home = String(codexHome || '');
  if (!home) throw new Error('codex env: no CODEX_HOME');
  const windows = platform === 'win32';
  const key = (name) => (windows ? name.toUpperCase() : name);
  const allowed = new Set([...(windows ? WINDOWS_PASS : POSIX_PASS), ...NETWORK_PASS].map(key));
  const out = {};
  for (const [name, value] of Object.entries(env && typeof env === 'object' ? env : {})) {
    if (value == null || isDroppedCodexEnvName(name)) continue;
    if (allowed.has(key(name))) out[name] = String(value);
  }
  withLoopbackNoProxy(out, windows);
  out.CODEX_HOME = home;
  if (tapToken) out[CODEX_TAP_TOKEN_ENV] = String(tapToken);
  return out;
}
