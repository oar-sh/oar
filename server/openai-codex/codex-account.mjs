// Codex on the ChatGPT plan: the relay's credential store and account host.
//
// The store is the plan home, <dataDir>/openai-codex/plan/ (codex-paths.mjs):
// 0700 (Windows: an owner-only ACL), with Codex's own file store auth.json in
// it, 0600. It is CODEX_HOME of the account host here and of every Codex chat
// on the plan (one auth.json and one refresh token per relay, never copies, so
// no two holders rotate one refresh token). OAR never reads auth.json: it
// checks its owner, type and mode, and deletes it when the sign-in is over.
// ~/.codex is never read, written or copied: Codex always runs with CODEX_HOME.
//
// The account host is one `codex app-server` (the verified binary, the
// allow-listed env, the plan config with --strict-config) that the relay
// starts on demand, one at a time (every call runs under one mutex), and
// stops 2 min after its last call unless a sign-in waits. Its calls:
//   status()          account/read                   → signed_out | signed_in | login_pending | error
//   startLogin()      account/login/start            device code (any device), or the browser
//                                                    variant (a browser on the relay host only)
//   cancelLogin()     account/login/cancel
//   signOut()         account/logout                 Codex revokes and deletes auth.json; OAR checks
//   refreshIfDue()    account/read {refreshToken}    when auth.json is older than 5 days
//   readRateLimits()  account/rateLimits/read        the plan's limits (the usage card)
// A refresh that fails for good (revoked, reused, 401) or an account that is
// gone ends in a clean signed-out state: auth.json deleted, the host stopped,
// `codex-plan.refresh_failed` shown until the next sign-in. No retry loop,
// and never a fallback to the API key: this module has no key and never logs
// in with one.
//
// Nothing secret reaches a log: Codex's stderr and every line this module logs
// pass through scrubCodexAccountText (OAR's credential scrub, the OAuth token
// fields, ChatGPT refresh tokens, the pending user code, every link). A sign-in
// is logged as "login started", never with its code or link: those go to the
// owner's browser only.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { OPENAI_CODEX_SDK_ID } from '../../shared/openai-codex.mjs';
import { scrubTaskOutput } from '../../shared/task-output-text.mjs';
import { requireWindowsSystemTool } from '../gemini-plan/agy-paths.mjs';
import { scrubTokenFields } from '../gemini-plan/agy-scrub.mjs';
import { startCodexAppServer } from '../openai-codex-worker/app-server-client.mjs';
import { codexPlanLabel } from '../public/app/openai-codex-picker.mjs';
import { findReadyAgentSdkDir } from '../services/agent-sdk-paths.mjs';
import { resolveCodexBinary } from './codex-binary.mjs';
import { codexConfigToml } from './codex-config.mjs';
import { writeCodexRules } from './codex-rules.mjs';
import { buildCodexEnv } from './codex-env.mjs';
import { CODEX_APP_SERVER_ARGS, writeCodexConfig } from './codex-launch.mjs';
import { codexPlanHome, ensureCodexPlanHome, findForeignCodexConfig } from './codex-paths.mjs';

export const CODEX_AUTH_FILE = 'auth.json';
export const CODEX_ACCOUNT_IDLE_MS = 2 * 60_000;
// A device code is good for 15 minutes.
export const CODEX_LOGIN_TTL_MS = 15 * 60_000;
// Codex refreshes by itself at about 8 days; the relay does it first, so no
// two chat processes reach their own refresh at the same moment.
export const CODEX_REFRESH_AFTER_MS = 5 * 24 * 60 * 60_000;
// A refresh waits for a running plan turn at most until auth.json is this old:
// just under the 8 days after which Codex refreshes on its own.
export const CODEX_REFRESH_DEFER_MAX_MS = 7 * 24 * 60 * 60_000;
export const CODEX_REFRESH_INTERVAL_MS = 24 * 60 * 60_000;
export const CODEX_REFRESH_FIRST_DELAY_MS = 10 * 60_000;

export const CODEX_PLAN_CODES = Object.freeze({
  signedOut: 'codex-plan.signed_out',
  refreshFailed: 'codex-plan.refresh_failed',
  refreshUnreachable: 'codex-plan.refresh_unreachable',
  loginFailed: 'codex-plan.login_failed',
  loginExpired: 'codex-plan.login_expired',
  deviceAuthOff: 'codex-plan.device_auth_off',
  noLogin: 'codex-plan.no_login',
  insecureStore: 'codex-plan.insecure_store',
  wrongAccount: 'codex-plan.wrong_account',
  hostFailed: 'codex-plan.host_failed',
  badAnswer: 'codex-plan.bad_answer',
});

export const CODEX_PLAN_SIGN_IN_AGAIN = 'Sign in to Codex again.';

// ChatGPT refuses a device-code sign-in until "Device code sign-in" is on in
// its Settings → Security. The Codex tab links there (the link is the UI's:
// the scrub takes every link out of a message).
export const CODEX_PLAN_DEVICE_AUTH_OFF_TEXT = 'ChatGPT refused the sign-in with a code. Switch on device code sign-in in ChatGPT → Settings → Security, then sign in again.';
// Codex's words when ChatGPT refuses the device code: a JSON-RPC error on
// account/login/start (CodexRpcError's message), or the error of a failed
// account/login/completed. Only an explicit refusal of the device code counts:
// "not enabled" / "disabled", or a 403 on the device-code request. A 429, a
// plain 400 or 401, any 5xx, "not available" and an expired code are other
// failures (login_failed).
const DEVICE_AUTH_WORDS = /device[ _-]?(?:code|auth)/i;
const DEVICE_AUTH_OFF = /\bnot enabled\b|\bdisabled\b/i;
const DEVICE_AUTH_FORBIDDEN = /\b403\b/;
const NOT_A_REFUSAL = /\bexpired?\b|\b5\d\d\b/i;

/** Whether a sign-in error is ChatGPT refusing the device code (the setting is off). */
export function isDeviceAuthRefusal(text) {
  const value = String(text ?? '');
  if (!DEVICE_AUTH_WORDS.test(value) || NOT_A_REFUSAL.test(value)) return false;
  return DEVICE_AUTH_OFF.test(value) || DEVICE_AUTH_FORBIDDEN.test(value);
}

const REDACTED = '[redacted]';
const LINK_REMOVED = '[link removed]';
// A ChatGPT refresh token (rt_…), also with dots.
const REFRESH_TOKEN_PATTERN = /\b(rt_)[A-Za-z0-9_.-]{16,}/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g;
const URL_PATTERN = /\bhttps?:\/\/[^\s"'<>]+/gi;
// A device code's shape (XXXX-XXXXX), also before the pending code is known.
const DEVICE_CODE_PATTERN = /\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/g;
// What a refresh error says when the sign-in is over for good, and the words
// of a transport or TLS failure, which never end it ("certificate has expired").
const PERMANENT_REFRESH_FAILURE = /revoked|invalid_grant|reused|refresh[_ ]token[_ ](?:expired|invalid|was)|unauthori[sz]ed|\b401\b|sign in again|log ?in again|not signed in/i;
const TRANSPORT_FAILURE = /certificate|\btls\b|\bssl\b|handshake|peer|error sending request|connection (?:refused|reset|closed)|timed? ?out|\bdns\b|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/i;

/** Whether a refresh error ends the sign-in (else ChatGPT was not reached). */
export function isPermanentRefreshFailure(text) {
  const value = String(text ?? '');
  if (TRANSPORT_FAILURE.test(value)) return false;
  return PERMANENT_REFRESH_FAILURE.test(value);
}

/**
 * A line of the account host's (stderr, an error, a log line) without
 * credentials: OAR's scrub (JWTs, token fields, Bearer values, long random
 * tokens), the OAuth token fields once more by name, ChatGPT refresh tokens,
 * the pending user code (and anything shaped like one) and every link.
 */
export function scrubCodexAccountText(text, { userCode = '' } = {}) {
  let out = scrubTaskOutput(String(text ?? ''));
  out = scrubTokenFields(out);
  out = out.replace(JWT_PATTERN, `eyJ${REDACTED}`).replace(REFRESH_TOKEN_PATTERN, `$1${REDACTED}`);
  const code = String(userCode || '').trim();
  if (code.length >= 4) out = out.split(code).join(REDACTED);
  return out.replace(DEVICE_CODE_PATTERN, REDACTED).replace(URL_PATTERN, LINK_REMOVED);
}

function refusal(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

/**
 * A Codex install refusal (codex-binary.mjs, in OpenAI API's words: "the
 * Codex engine", "Settings → Providers → OpenAI API") in the Codex tab's: the
 * sign-in and Codex chats name Codex, and its tab installs the same engine.
 */
export function inCodexPlanWords(text) {
  return String(text ?? '')
    .replace(/\bThe Codex engine\b/g, 'Codex')
    .replace(/\bthe Codex engine\b/g, 'Codex')
    .replace(/Settings → Providers → OpenAI API\b/g, 'Settings → Providers → Codex');
}

function defaultRunAcl(args) {
  const result = spawnSync(requireWindowsSystemTool('icacls'), args, { windowsHide: true, encoding: 'utf8', shell: false });
  if (result.status !== 0) throw new Error(`icacls failed (${result.status})`);
}

/**
 * Checks the plan home and auth.json (POSIX): a real folder and a regular file
 * (no links), owned by the relay user, not writable by group or other (a
 * refusal: someone else could have put the file there). With `fix`, modes that
 * are only too open for reading are set to 0700 and 0600. Windows: with `fix`,
 * auth.json gets the owner-only ACL (the home's is set at every launch).
 * @returns {{ ok: true } | { ok: false, code: string, message: string, path: string }}
 */
export function checkCodexPlanStore(home, {
  fix = false,
  fsImpl = fs,
  platform = process.platform,
  env = process.env,
  getuid = () => process.getuid?.(),
  runAcl = defaultRunAcl,
} = {}) {
  const file = path.join(home, CODEX_AUTH_FILE);
  if (platform === 'win32') {
    if (fix && fsImpl.existsSync(file)) {
      const user = String(env?.USERNAME || '').trim();
      if (!user) return refusal(CODEX_PLAN_CODES.insecureStore, 'No USERNAME for the sign-in file\'s ACL', { path: file });
      runAcl([file, '/inheritance:r', '/grant:r', `${user}:F`]);
    }
    return { ok: true };
  }
  const uid = getuid();
  for (const [target, kind, wanted] of [[home, 'dir', 0o700], [file, 'file', 0o600]]) {
    let stat;
    try { stat = fsImpl.lstatSync(target); } catch (error) {
      // No home yet (nothing to check), or no sign-in file.
      if (error?.code === 'ENOENT') return { ok: true };
      return refusal(CODEX_PLAN_CODES.insecureStore, `The Codex sign-in store could not be checked (${error?.code || 'error'})`, { path: target });
    }
    const right = kind === 'dir' ? stat.isDirectory() : stat.isFile();
    if (stat.isSymbolicLink() || !right) {
      return refusal(CODEX_PLAN_CODES.insecureStore, `The Codex sign-in store holds a link or another kind of file where its ${kind === 'dir' ? 'folder' : 'file'} belongs`, { path: target });
    }
    if (Number.isInteger(uid) && stat.uid !== uid) {
      return refusal(CODEX_PLAN_CODES.insecureStore, 'The Codex sign-in store belongs to another user', { path: target });
    }
    if (stat.mode & 0o022) {
      return refusal(CODEX_PLAN_CODES.insecureStore, 'The Codex sign-in store is writable by other users', { path: target });
    }
    if ((stat.mode & 0o777) !== wanted && fix) fsImpl.chmodSync(target, wanted);
  }
  return { ok: true };
}

/**
 * The launch of a Codex app-server in the plan home: the verified binary, the
 * plan config (written whole, owner-only), the allow-listed env with
 * CODEX_HOME = the plan home and no key or tap token. The same shape as
 * resolveCodexLaunch's answer, so codexLaunchSpawn and startCodexAppServer
 * take it as it is.
 */
export function resolveCodexPlanLaunch({
  dataDir,
  storeDir,
  config = {},
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  fsImpl = fs,
  resolveBinary = resolveCodexBinary,
  ensureHome = ensureCodexPlanHome,
  checkStore = checkCodexPlanStore,
  writeRules = writeCodexRules,
  binaryOptions = {},
} = {}) {
  const binary = resolveBinary({ storeDir, platform, arch, fsImpl, ...binaryOptions });
  if (!binary.ok) return { ...binary, message: inCodexPlanWords(binary.message) };
  // A home someone else opened up is refused before it is tightened again.
  const home = codexPlanHome(dataDir);
  const before = checkStore(home, { platform, env, fsImpl });
  if (!before.ok) return before;
  const codexHome = ensureHome(dataDir, { platform, env, fsImpl });
  const foreign = findForeignCodexConfig({ home: codexHome, platform, env, fsImpl });
  if (foreign) {
    return refusal('openai-codex.foreign_config',
      `a Codex configuration OAR did not write is present (${foreign}); OAR runs Codex only with its own config`, { path: foreign });
  }
  const configPath = writeCodexConfig(codexHome, codexConfigToml({ ...config, mode: 'plan' }), { fsImpl });
  const rulesPath = writeRules(codexHome, { fsImpl });
  return {
    ok: true,
    command: binary.command,
    args: [...CODEX_APP_SERVER_ARGS],
    env: buildCodexEnv(env, { codexHome, platform }),
    codexHome,
    configPath,
    rulesPath,
    entry: binary.entry,
    platformKey: binary.platformKey,
    binary,
  };
}

/**
 * Which auth.json this is (inode, size, mtime), or null without one. A
 * worker's Codex that rotated the refresh token wrote a new file; the stamp
 * tells it from the one the account host read.
 */
export function codexAuthStamp(file, fsImpl = fs) {
  try {
    const stat = fsImpl.lstatSync(file);
    return stat.isFile() ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : null;
  } catch {
    return null;
  }
}

/** The plan's name, by the one formatter the UI and the usage card use; '' for none. */
export const codexPlanName = codexPlanLabel;

function isHttpsUrl(value) {
  try { return new URL(String(value)).protocol === 'https:'; } catch { return false; }
}

/**
 * The relay's one account host.
 *
 * @param {object} deps
 * @param {string} deps.dataDir the relay's data dir (absolute)
 * @param {() => string|null} [deps.findStoreDir] the ready Codex install
 * @param {(line: string) => void} [deps.log] a relay log line (already scrubbed)
 * @param {(info: { reason: string }) => void|Promise<void>} [deps.onSignedOut] the sign-in ended
 *   (sign-out, a failed refresh): running plan chats stop and refuse the next send
 * @param {() => void} [deps.onChange] the state changed (a sign-in completed, failed or expired)
 * @param {() => boolean} [deps.workersRunning] whether a codex-plan turn runs now
 *   (its Codex refreshes the same sign-in): the proactive refresh waits, until
 *   auth.json is CODEX_REFRESH_DEFER_MAX_MS old
 * @param {(file: string, fsImpl: object) => string|null} [deps.stampAuth] codexAuthStamp (tests)
 */
export function createCodexAccount({
  dataDir,
  findStoreDir = () => findReadyAgentSdkDir(OPENAI_CODEX_SDK_ID),
  resolveLaunch = resolveCodexPlanLaunch,
  startAppServer = startCodexAppServer,
  checkStore = checkCodexPlanStore,
  env = process.env,
  platform = process.platform,
  fsImpl = fs,
  log = (line) => console.log(line),
  onSignedOut = () => {},
  onChange = () => {},
  workersRunning = () => false,
  stampAuth = codexAuthStamp,
  idleMs = CODEX_ACCOUNT_IDLE_MS,
  loginTtlMs = CODEX_LOGIN_TTL_MS,
  refreshAfterMs = CODEX_REFRESH_AFTER_MS,
  deferMaxMs = CODEX_REFRESH_DEFER_MAX_MS,
  now = () => Date.now(),
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
} = {}) {
  const home = codexPlanHome(dataDir);
  const authFile = path.join(home, CODEX_AUTH_FILE);
  let host = null;
  let starting = null;
  let pending = null;
  let pendingTimer = null;
  let idleTimer = null;
  let refreshTimers = [];
  // Why the last sign-in ended or failed, until the next one starts.
  let problem = null;
  let chain = Promise.resolve();
  // The auth.json the running host started on (codexAuthStamp).
  let hostStamp = null;
  let lastRefreshOkAt = 0;
  let removals = 0;

  const scrub = (text) => scrubCodexAccountText(text, { userCode: pending?.userCode || '' });
  const note = (text) => { try { log(`[codex-plan] ${scrub(text)}`); } catch {} };

  /** One call at a time: the host's start, its requests and its stop. */
  function exclusive(work) {
    const run = chain.then(work, work);
    chain = run.catch(() => {});
    return run;
  }

  function authPresent() {
    try { return fsImpl.lstatSync(authFile).isFile(); } catch { return false; }
  }

  function authAgeMs() {
    try { return now() - fsImpl.statSync(authFile).mtimeMs; } catch { return null; }
  }

  /**
   * Deletes auth.json by moving it aside first (one rename), so only the file
   * that was looked at goes. With `expected` (a stamp), a file that is not
   * that one (a worker's Codex wrote a new sign-in) is put back, never over a
   * newer one, and kept: 'changed'. Else true once it is gone.
   */
  function removeAuth({ expected = null } = {}) {
    const aside = `${authFile}.removing-${process.pid}-${(removals += 1)}`;
    try {
      fsImpl.renameSync(authFile, aside);
    } catch (error) {
      if (error?.code === 'ENOENT') return true;
      note(`auth.json could not be deleted (${error?.code || 'error'})`);
      return !authPresent();
    }
    if (expected && stampAuth(aside, fsImpl) !== expected) {
      try {
        fsImpl.linkSync(aside, authFile);
        fsImpl.rmSync(aside, { force: true });
      } catch (error) {
        // EEXIST: a newer file is there already. A folder without links: moved back.
        if (error?.code === 'EEXIST') { try { fsImpl.rmSync(aside, { force: true }); } catch {} }
        else if (!authPresent()) { try { fsImpl.renameSync(aside, authFile); } catch {} }
      }
      note('auth.json changed since Codex read it: kept');
      return 'changed';
    }
    try { fsImpl.rmSync(aside, { force: true }); } catch (error) { note(`auth.json could not be deleted (${error?.code || 'error'})`); }
    return !authPresent();
  }

  function clearPending() {
    pending = null;
    if (pendingTimer) clearTimeoutImpl(pendingTimer);
    pendingTimer = null;
  }

  function changed() {
    try { onChange(); } catch {}
  }

  async function stopHost() {
    if (idleTimer) clearTimeoutImpl(idleTimer);
    idleTimer = null;
    const current = host;
    host = null;
    if (current && !current.exited) {
      try { await current.close(); } catch {}
    }
  }

  function scheduleIdle() {
    if (idleTimer) clearTimeoutImpl(idleTimer);
    idleTimer = null;
    if (!host || pending) return;
    idleTimer = setTimeoutImpl(() => {
      idleTimer = null;
      void exclusive(async () => { if (!pending) await stopHost(); });
    }, idleMs);
    idleTimer?.unref?.();
  }

  function onLoginCompleted(params) {
    if (!pending) return;
    if (params?.loginId && params.loginId !== pending.loginId) return;
    const device = pending.variant === 'device';
    clearPending();
    if (params?.success === true) {
      const check = checkStore(home, { fix: true, platform, env, fsImpl });
      if (!check.ok) {
        problem = { code: check.code, message: check.message };
        note(`signed in, but the store was refused (${check.code})`);
      } else if (!authPresent()) {
        problem = { code: CODEX_PLAN_CODES.loginFailed, message: 'Codex reported a sign-in but wrote no sign-in file' };
        note('sign-in reported, no sign-in file');
      } else {
        problem = null;
        hostStamp = stampAuth(authFile, fsImpl);
        note('signed in');
      }
    } else if (device && isDeviceAuthRefusal(params?.error)) {
      problem = { code: CODEX_PLAN_CODES.deviceAuthOff, message: CODEX_PLAN_DEVICE_AUTH_OFF_TEXT };
      note('sign-in failed (device code sign-in is off in ChatGPT)');
    } else {
      problem = { code: CODEX_PLAN_CODES.loginFailed, message: scrub(params?.error || 'The sign-in did not complete').slice(0, 300) };
      note('sign-in failed');
    }
    changed();
    scheduleIdle();
  }

  function onNotification(method, params) {
    if (method === 'account/login/completed') onLoginCompleted(params);
    else if (method === 'account/updated') changed();
  }

  async function ensureHost() {
    if (host && !host.exited) return host;
    if (starting) return starting;
    starting = (async () => {
      const launch = resolveLaunch({ dataDir, storeDir: findStoreDir(), env, platform, fsImpl });
      if (!launch?.ok) {
        throw Object.assign(new Error(launch?.message || 'Codex is not ready'), { code: launch?.code || CODEX_PLAN_CODES.hostFailed, host: true });
      }
      let handle;
      try {
        handle = await startAppServer({
          launch,
          cwd: launch.codexHome,
          scrub,
          dbg: (...parts) => note(parts.map((part) => String(part)).join(' ')),
          onNotification,
          onExit: (info) => {
            if (host === handle) host = null;
            if (pending) {
              clearPending();
              problem = { code: CODEX_PLAN_CODES.loginFailed, message: 'The sign-in ended: Codex stopped' };
              changed();
            }
            note(`account host stopped (${info?.signal ? `signal ${info.signal}` : `exit ${info?.code}`})`);
          },
        });
      } catch (error) {
        throw Object.assign(new Error(scrub(error?.message || 'Codex did not start')), { code: error?.code || CODEX_PLAN_CODES.hostFailed, host: true });
      }
      host = handle;
      hostStamp = stampAuth(authFile, fsImpl);
      note('account host started');
      return handle;
    })();
    try {
      return await starting;
    } finally {
      starting = null;
    }
  }

  async function request(method, params) {
    const handle = await ensureHost();
    try {
      return await handle.request(method, params);
    } finally {
      scheduleIdle();
    }
  }

  function hostRefusal(error) {
    return { state: 'error', code: error?.code && String(error.code).includes('.') ? error.code : CODEX_PLAN_CODES.hostFailed, message: scrub(error?.message || 'Codex failed').slice(0, 300) };
  }

  function signedOutView() {
    return { state: 'signed_out', ...(problem ? { code: problem.code, message: problem.message } : {}) };
  }

  function pendingView() {
    return {
      state: 'login_pending',
      loginId: pending.loginId,
      variant: pending.variant,
      ...(pending.userCode ? { userCode: pending.userCode, verificationUrl: pending.verificationUrl } : {}),
      ...(pending.authUrl ? { authUrl: pending.authUrl } : {}),
      expiresAt: pending.expiresAt,
    };
  }

  function accountView(result) {
    const account = result?.account;
    if (account?.type === 'chatgpt') {
      return { state: 'signed_in', email: typeof account.email === 'string' ? account.email : null, planType: account.planType ?? null, plan: codexPlanName(account.planType) };
    }
    if (account == null) return signedOutView();
    return { state: 'error', code: CODEX_PLAN_CODES.wrongAccount, message: 'Codex is signed in with something other than a ChatGPT account' };
  }

  /**
   * Signed out for good: the file goes, the host stops, plan chats are told.
   * With `expected`, a file that changed since is kept and nothing ends: false.
   */
  async function endSignIn(reason, code, message, { expected = null } = {}) {
    clearPending();
    await stopHost();
    if (removeAuth({ expected }) === 'changed') return false;
    problem = code ? { code, message } : null;
    note(reason === 'sign_out' ? 'signed out' : `signed out (${reason})`);
    try { await onSignedOut({ reason, code: code || CODEX_PLAN_CODES.signedOut }); } catch (error) { note(`sign-out hook failed: ${error?.message || error}`); }
    changed();
    return true;
  }

  /**
   * The sign-in state. Without auth.json (and no sign-in waiting) it answers
   * signed out without starting Codex; `ask: true` asks Codex anyway.
   */
  function status({ ask = false } = {}) {
    return exclusive(async () => {
      if (pending) {
        if (now() >= pending.expiresAt) await expirePending();
        else return pendingView();
      }
      if (!ask && !authPresent()) return signedOutView();
      const check = checkStore(home, { platform, env, fsImpl });
      if (!check.ok) return { state: 'error', code: check.code, message: check.message };
      try {
        const result = await request('account/read', { refreshToken: false });
        return { ...accountView(result), requiresOpenaiAuth: result?.requiresOpenaiAuth === true };
      } catch (error) {
        return error?.host ? hostRefusal(error) : { state: 'error', code: CODEX_PLAN_CODES.hostFailed, message: scrub(error?.message || 'account/read failed').slice(0, 300) };
      }
    });
  }

  async function cancelInHost(loginId) {
    if (!host || host.exited) return 'notFound';
    try {
      const result = await host.request('account/login/cancel', { loginId });
      return result?.status === 'canceled' ? 'canceled' : 'notFound';
    } catch {
      return 'notFound';
    }
  }

  async function expirePending() {
    if (!pending) return;
    const { loginId } = pending;
    clearPending();
    await cancelInHost(loginId);
    problem = { code: CODEX_PLAN_CODES.loginExpired, message: 'The sign-in code expired. Start the sign-in again.' };
    note('sign-in expired');
    changed();
    scheduleIdle();
  }

  /**
   * Starts a ChatGPT sign-in. `variant` 'device' (default): a code and a link
   * to open on any device. 'browser': ChatGPT's sign-in page with a loopback
   * redirect, for a browser on the relay host only (the route checks that).
   * A sign-in that waits already is cancelled first.
   */
  function startLogin({ variant = 'device' } = {}) {
    return exclusive(async () => {
      if (variant !== 'device' && variant !== 'browser') return refusal(CODEX_PLAN_CODES.badAnswer, 'variant must be device or browser');
      if (pending) {
        const { loginId } = pending;
        clearPending();
        await cancelInHost(loginId);
      }
      let result;
      try {
        result = await request('account/login/start', variant === 'browser' ? { type: 'chatgpt' } : { type: 'chatgptDeviceCode' });
      } catch (error) {
        if (variant === 'device' && !error?.host && isDeviceAuthRefusal(error?.message)) {
          // Kept as the sign-in's problem too: the status line says it until the next sign-in.
          problem = { code: CODEX_PLAN_CODES.deviceAuthOff, message: CODEX_PLAN_DEVICE_AUTH_OFF_TEXT };
          note(`sign-in not started (${CODEX_PLAN_CODES.deviceAuthOff})`);
          changed();
          return refusal(problem.code, problem.message);
        }
        const view = error?.host ? hostRefusal(error) : { code: CODEX_PLAN_CODES.loginFailed, message: scrub(error?.message || 'The sign-in could not be started').slice(0, 300) };
        note(`sign-in not started (${view.code})`);
        return refusal(view.code, view.message);
      }
      const loginId = typeof result?.loginId === 'string' ? result.loginId : '';
      const device = variant === 'device';
      const valid = loginId && (device
        ? typeof result?.userCode === 'string' && result.userCode.trim() && isHttpsUrl(result?.verificationUrl)
        : isHttpsUrl(result?.authUrl));
      if (!valid) {
        if (loginId) await cancelInHost(loginId);
        note('sign-in answer not understood');
        return refusal(CODEX_PLAN_CODES.badAnswer, 'Codex answered the sign-in in a form OAR does not know');
      }
      pending = {
        loginId,
        variant,
        userCode: device ? result.userCode.trim() : '',
        verificationUrl: device ? String(result.verificationUrl) : '',
        authUrl: device ? '' : String(result.authUrl),
        expiresAt: now() + loginTtlMs,
      };
      problem = null;
      pendingTimer = setTimeoutImpl(() => { pendingTimer = null; void exclusive(expirePending); }, loginTtlMs);
      pendingTimer?.unref?.();
      if (idleTimer) clearTimeoutImpl(idleTimer);
      idleTimer = null;
      note('login started');
      return { ok: true, ...pendingView() };
    });
  }

  /** Cancels the waiting sign-in (`loginId`, when given, must be it). */
  function cancelLogin(loginId = '') {
    return exclusive(async () => {
      if (!pending) return { ok: true, status: 'notFound' };
      if (loginId && loginId !== pending.loginId) return refusal(CODEX_PLAN_CODES.noLogin, 'That sign-in is not the one waiting');
      const id = pending.loginId;
      clearPending();
      const cancelStatus = await cancelInHost(id);
      note('sign-in cancelled');
      changed();
      scheduleIdle();
      return { ok: true, status: cancelStatus };
    });
  }

  /**
   * Signs out: account/logout (Codex revokes the token and deletes auth.json),
   * then OAR checks the file is gone and deletes it if not. Without a working
   * Codex the file is deleted all the same (`revoked: false`).
   */
  function signOut() {
    return exclusive(async () => {
      if (pending) {
        const { loginId } = pending;
        clearPending();
        await cancelInHost(loginId);
      }
      let revoked = false;
      if (authPresent()) {
        try {
          await request('account/logout', {});
          revoked = true;
        } catch (error) {
          note(`account/logout failed (${error?.code || 'error'}): ${error?.message || ''}`);
        }
      }
      await endSignIn('sign_out', null, null);
      const gone = !authPresent();
      return gone ? { ok: true, revoked, state: 'signed_out' } : refusal(CODEX_PLAN_CODES.insecureStore, 'The sign-in file could not be deleted', { revoked, state: 'signed_out' });
    });
  }

  /**
   * The proactive refresh: account/read {refreshToken: true} when auth.json is
   * older than 5 days (or `force`). A refusal for good → signed out with
   * `codex-plan.refresh_failed`; Codex not reachable → tried again at the next
   * run, the sign-in kept.
   */
  function refreshIfDue({ force = false } = {}) {
    return exclusive(async () => {
      const age = authAgeMs();
      if (age === null) return { ok: true, refreshed: false, state: 'signed_out' };
      if (!force && age < refreshAfterMs) return { ok: true, refreshed: false, due: false, state: 'signed_in' };
      // A plan turn's Codex refreshes the same sign-in: the next check does it,
      // unless the file is so old that waiting longer would let it lapse.
      if (!force && age < deferMaxMs && workersRunning()) {
        note('refresh deferred: a Codex chat runs');
        return { ok: true, refreshed: false, deferred: true, state: 'signed_in' };
      }
      const check = checkStore(home, { platform, env, fsImpl });
      if (!check.ok) return { ...check, refreshed: false };
      const attempt = async () => {
        try {
          const result = await request('account/read', { refreshToken: true });
          return result?.account?.type === 'chatgpt' ? { ok: true } : { permanent: true };
        } catch (error) {
          if (error?.host) return { host: error };
          const text = `${error?.message || ''} ${JSON.stringify(error?.data ?? '')}`;
          return isPermanentRefreshFailure(text) ? { permanent: true } : { unreachable: error };
        }
      };
      let outcome = await attempt();
      // Refused, but auth.json is not the file this Codex read (a worker's
      // Codex rotated the token): Codex starts on the new file, once more.
      if (outcome.permanent && authPresent() && stampAuth(authFile, fsImpl) !== hostStamp) {
        note('refresh refused, but auth.json changed since Codex read it: tried again on the new file');
        await stopHost();
        outcome = await attempt();
      }
      if (outcome.host) return { ok: false, refreshed: false, ...hostRefusal(outcome.host), state: 'error' };
      const unreachable = { ok: false, refreshed: false, code: CODEX_PLAN_CODES.refreshUnreachable, message: 'Codex could not reach ChatGPT to refresh the sign-in; it is tried again tomorrow.', state: 'signed_in' };
      if (outcome.unreachable) {
        note(`refresh not reached: ${outcome.unreachable?.message || 'error'}`);
        return unreachable;
      }
      if (outcome.permanent) {
        // Only the file this Codex read goes; a newer one stays signed in.
        const ended = await endSignIn('refresh_failed', CODEX_PLAN_CODES.refreshFailed, CODEX_PLAN_SIGN_IN_AGAIN, { expected: hostStamp });
        if (!ended) return { ...unreachable, changed: true };
        return { ok: false, refreshed: false, code: CODEX_PLAN_CODES.refreshFailed, message: CODEX_PLAN_SIGN_IN_AGAIN, state: 'signed_out' };
      }
      checkStore(home, { fix: true, platform, env, fsImpl });
      hostStamp = stampAuth(authFile, fsImpl);
      lastRefreshOkAt = now();
      note('sign-in refreshed');
      return { ok: true, refreshed: true, state: 'signed_in' };
    });
  }

  /** The plan's limits (account/rateLimits/read), for the usage card. */
  function readRateLimits() {
    return exclusive(async () => {
      if (!authPresent()) return refusal(CODEX_PLAN_CODES.signedOut, 'Not signed in to Codex');
      try {
        const result = await request('account/rateLimits/read', { excludeResetCreditDetails: true });
        return { ok: true, rateLimits: result?.rateLimits ?? null, rateLimitsByLimitId: result?.rateLimitsByLimitId ?? null };
      } catch (error) {
        const view = error?.host ? hostRefusal(error) : { code: CODEX_PLAN_CODES.hostFailed, message: scrub(error?.message || 'account/rateLimits/read failed').slice(0, 300) };
        return refusal(view.code, view.message);
      }
    });
  }

  /**
   * The models the plan offers (model/list, the picker's: hidden ones left
   * out), for New Chat and Select Models → Codex: `{ ok, models: [{ id,
   * label, efforts, defaultEffort, isDefault }] }`.
   */
  function listModels() {
    return exclusive(async () => {
      if (!authPresent()) return refusal(CODEX_PLAN_CODES.signedOut, 'Not signed in to Codex');
      try {
        const models = [];
        let cursor = null;
        for (let page = 0; page < 10; page += 1) {
          const result = await request('model/list', { includeHidden: false, ...(cursor ? { cursor } : {}) });
          for (const entry of Array.isArray(result?.data) ? result.data : []) {
            const id = String(entry?.model || entry?.id || '').trim();
            if (!id || entry?.hidden === true || models.some((model) => model.id === id)) continue;
            const efforts = (Array.isArray(entry?.supportedReasoningEfforts) ? entry.supportedReasoningEfforts : [])
              .map((option) => String(option?.reasoningEffort || '').trim()).filter(Boolean);
            models.push({
              id,
              label: String(entry?.displayName || '').trim() || id,
              efforts,
              defaultEffort: String(entry?.defaultReasoningEffort || '').trim() || null,
              isDefault: entry?.isDefault === true,
            });
          }
          cursor = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null;
          if (!cursor) break;
        }
        return { ok: true, models };
      } catch (error) {
        const view = error?.host ? hostRefusal(error) : { code: CODEX_PLAN_CODES.hostFailed, message: scrub(error?.message || 'model/list failed').slice(0, 300) };
        return refusal(view.code, view.message);
      }
    });
  }

  /** The daily refresh: first after a few minutes, then once a day. Timers never hold the relay open. */
  function startDailyRefresh({ firstDelayMs = CODEX_REFRESH_FIRST_DELAY_MS, intervalMs = CODEX_REFRESH_INTERVAL_MS } = {}) {
    if (refreshTimers.length) return;
    const run = () => { refreshIfDue().catch((error) => note(`refresh failed: ${error?.message || error}`)); };
    const first = setTimeoutImpl(run, firstDelayMs);
    first?.unref?.();
    const daily = setIntervalImpl(run, intervalMs);
    daily?.unref?.();
    refreshTimers = [first, daily];
  }

  /** Stops the timers, a waiting sign-in and the host (relay shutdown, tests). */
  function stop() {
    if (refreshTimers.length) {
      clearTimeoutImpl(refreshTimers[0]);
      clearIntervalImpl(refreshTimers[1]);
      refreshTimers = [];
    }
    return exclusive(async () => {
      if (pending) {
        const { loginId } = pending;
        clearPending();
        await cancelInHost(loginId);
      }
      await stopHost();
    });
  }

  return {
    home,
    authFile,
    status,
    startLogin,
    cancelLogin,
    signOut,
    refreshIfDue,
    readRateLimits,
    listModels,
    startDailyRefresh,
    stop,
    /** Whether auth.json is there (no Codex start): the cheap check S3's readiness uses. */
    signedInOnDisk: authPresent,
    get hostRunning() { return Boolean(host && !host.exited); },
    /** When a refresh last worked (ms, 0 for never): the sign-out check skips a fresh one. */
    get lastRefreshOkAt() { return lastRefreshOkAt; },
  };
}
