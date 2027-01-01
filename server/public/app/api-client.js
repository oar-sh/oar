import { BASE, TOKEN, CLIENT_ID, DEVICE_ID, IS_SHARE_PREVIEW, SHARE_PREVIEW_CONVERSATION_ID, SHARED_CONVERSATION_TOKEN, authHeaders, updateWorkspaceRootHints, applyContextUsageBar, readContextUsageRatio, currentConvId, conversations, setCliOnline, setCloudflaredTunnelState, setActiveRuntimeSessionCount, setRuntimeSessionBindingCount, setContextIndicatorMode, setServerPlatform, setUpdateState } from './store.js';
import { liveActivityCap } from './live-activity-cap.mjs';
import { activeLocale, t, tp } from './i18n-core.mjs';
import { pipelineEdges } from './pipeline-active-pill.mjs';
import { beginPreferenceAnswer, endPreferenceAnswer, withPreferencePicks } from './conversation-preferences.mjs';
import { noteOwnSend, settleOwnSend } from './own-sends-since-open.mjs';
import { clearSessionProof, getSessionProof, hasPageOrigin, isSameOriginUrl, sessionProofHeaders, storeSessionProof, syncSessionProof } from './session-proof.mjs';
import { resetFileCapabilities } from './file-capability.mjs';
import { OPENAI_IMAGE_PRESETS_PATH, OPENAI_IMAGE_SETTINGS_FIELDS, OPENAI_IMAGE_USAGE_PATH } from './openai-image-spend.mjs';

// fetch() has no default timeout. Without one, a request issued while the app is
// being backgrounded can hang indefinitely on a half-open mobile connection and
// stall every caller awaiting it, including foreground recovery.
const REQUEST_TIMEOUT_MS = 15000;
// Session bootstrap, uploads and git operations do real work server-side, so they
// get a ceiling that only catches a genuinely dead connection.
const LONG_REQUEST_TIMEOUT_MS = 120000;

let networkRequestsEnabled = true;
let fetchOutageActive = false;
let lastFetchOutageSignature = '';

function requestTimeoutSignal(timeoutMs = REQUEST_TIMEOUT_MS) {
  return AbortSignal.timeout?.(timeoutMs);
}

function toErrorMessage(error) {
  if (!error) return t('common.error.unknown', 'unknown error');
  const message = String(error?.message || error || '').trim();
  return message || t('common.error.unknown', 'unknown error');
}

function noteFetchSuccess() {
  fetchOutageActive = false;
  lastFetchOutageSignature = '';
}

function noteFetchFailure(url, error) {
  if (!networkRequestsEnabled) return;
  const signature = `${String(url || '').trim()}::${toErrorMessage(error)}`;
  if (fetchOutageActive && signature === lastFetchOutageSignature) return;
  fetchOutageActive = true;
  lastFetchOutageSignature = signature;
  console.error('Fetch error', toErrorMessage(error));
}

export function setNetworkRequestsEnabled(value) {
  networkRequestsEnabled = !!value;
  if (networkRequestsEnabled) noteFetchSuccess();
}

export function areNetworkRequestsEnabled() {
  return networkRequestsEnabled;
}

// A 401 on a regular call means this browser's session no longer counts
// (signed out from another browser, expired, or the relay token it signed
// in with was replaced): the app opens its sign-in gate instead of failing
// silently. bootstrap.js registers the handler.
let signedOutHandler = null;

export function onSignedOut(handler) {
  signedOutHandler = typeof handler === 'function' ? handler : null;
}

// Signed out, or signed in as another session: the file capabilities (`k`)
// made for the session before go (file-capability.mjs); one still on its
// way is not used.
function forgetSessionCapabilities() {
  try { resetFileCapabilities(); } catch {}
}

function noteSignedOut(url) {
  forgetSessionCapabilities();
  try { signedOutHandler?.(url); } catch {}
}

const SESSION_PROOF_CODE = 'AUTH_SESSION_PROOF';
// A browser from before sessions (the relay token in its cookie): not signed
// out; the page trades the cookie for a session and tries again.
const COOKIE_UPGRADE_CODE = 'AUTH_COOKIE_UPGRADE';
// That trade answered for another tab a moment ago: its key arrives here.
const UPGRADE_PENDING_CODE = 'AUTH_UPGRADE_PENDING';
const UPGRADE_WAIT_POLL_MS = 100;

/**
 * A refusal that means this browser is not signed in here: 401, or 403
 * AUTH_SESSION_PROOF (the cookie came without its session key, or with a
 * key that is not its own). The answer is read from a clone, so the caller
 * can still read it.
 */
async function isSignedOutResponse(response) {
  if (!response) return false;
  if (response.status === 401) return true;
  if (response.status !== 403) return false;
  try {
    const body = await (typeof response.clone === 'function' ? response.clone() : response).json();
    return body?.code === SESSION_PROOF_CODE;
  } catch {
    return false;
  }
}

async function isOldCookieResponse(response) {
  if (response?.status !== 403) return false;
  try {
    const body = await (typeof response.clone === 'function' ? response.clone() : response).json();
    return body?.code === COOKIE_UPGRADE_CODE;
  } catch {
    return false;
  }
}

function isSignedOutResult(result) {
  return result?.status === 401 || (result?.status === 403 && result?.payload?.code === SESSION_PROOF_CODE);
}

async function noteAuthRefusal(response, url, sentProof) {
  if (!(await isSignedOutResponse(response))) return;
  // The key this request carried no longer counts; one another tab has
  // stored since then stays.
  if (sentProof && getSessionProof() === sentProof) void clearSessionProof();
  noteSignedOut(url);
}

/**
 * This browser signed itself out (Settings → Security), or a refusal says
 * it is signed out: the sign-in gate opens with `message` instead of
 * waiting for the next call's 401. With `sentProof` (the key a refused
 * request carried), the stored key goes only when it is still that one: a
 * key another tab has stored since then stays.
 */
export function reportSignedOut(message = '', options = {}) {
  const refused = options && Object.prototype.hasOwnProperty.call(options, 'sentProof');
  const sentProof = refused ? String(options.sentProof || '') : '';
  // Signed out on purpose: the session's key goes with it.
  if (!refused) void clearSessionProof();
  else if (sentProof && getSessionProof() === sentProof) void clearSessionProof();
  forgetSessionCapabilities();
  try { signedOutHandler?.(null, { message: String(message || '') }); } catch {}
}

// `//host`, `/\host` (a browser reads `\` as `/`): another origin.
function leavesOrigin(path) {
  return /^[/\\]{2}/.test(path);
}

/**
 * `${BASE}${url}` for a path of this relay, or '' for anything that would
 * leave this origin: `//host/…` (protocol-relative), `/\host`, a tab or a
 * line break the URL parser drops, an absolute URL, or no path at all.
 * apiFetch and apiFetchOrThrow send nothing then. In a page the resolved
 * address must be of the page's own origin as well.
 */
export function relayRequestUrl(url) {
  const path = typeof url === 'string' ? url : '';
  if (!path.startsWith('/') || /[\t\n\r]/.test(path) || leavesOrigin(path)) return '';
  const target = `${BASE}${path}`;
  if (leavesOrigin(target)) return '';
  if (hasPageOrigin() && !isSameOriginUrl(target)) return '';
  return target;
}

function refuseForeignUrl(url) {
  console.error('API request refused: not an address of this relay', String(url ?? '').slice(0, 80));
}

export async function apiFetch(url, { onErrorResponse, ...opts } = {}) {
  // A keepalive request is a page's last word; it goes out even when the
  // page's regular network work is already suspended.
  if (!networkRequestsEnabled && !opts.keepalive) return null;
  const target = relayRequestUrl(url);
  if (!target) {
    refuseForeignUrl(url);
    return null;
  }
  try {
    const send = () => fetch(target, {
      signal: requestTimeoutSignal(),
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders(target),
        ...(opts.headers || {}),
      },
      ...opts,
    });
    let sentProof = getSessionProof();
    let response = await send();
    // A browser from before sessions: trade its cookie, then once more.
    if (await isOldCookieResponse(response) && await recoverFromOldCookie(sentProof, url)) {
      sentProof = getSessionProof();
      response = await send();
    }
    if (!response.ok) {
      console.error('API error', response.status, url);
      await noteAuthRefusal(response, url, sentProof);
      // A caller that shows why a request failed reads the answer here; the
      // result is still null.
      if (typeof onErrorResponse === 'function') await onErrorResponse(response);
      return null;
    }
    noteFetchSuccess();
    return response.json();
  } catch (error) {
    noteFetchFailure(url, error);
    return null;
  }
}

const SERVER_ERROR_MAX_CHARS = 300;

/** A server's error text made fit for an alert or a status line. */
export function readableServerError(value) {
  const text = String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > SERVER_ERROR_MAX_CHARS ? `${text.slice(0, SERVER_ERROR_MAX_CHARS - 1)}…` : text;
}

/**
 * A relay error code → the catalog key it is shown under: `errors.` and the
 * code in camelCase (SESSION_NOT_KEPT, session-not-kept → errors.sessionNotKept).
 * '' for no code or one that makes no key.
 */
export function errorCodeKey(code) {
  const words = String(code ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length || !/^[a-z]/.test(words[0])) return '';
  return `errors.${words[0]}${words.slice(1).map((word) => word[0].toUpperCase() + word.slice(1)).join('')}`;
}

/**
 * The text the UI shows for a failed request: the translation of its error
 * code when the catalog has one, else the relay's own (English) text. Only
 * for what a person reads; errors that agents read stay as the relay wrote
 * them. Takes an Error from apiFetchOrThrow or a result with code and error.
 */
export function errorText(err) {
  const message = String(err?.message || err?.error || '');
  const name = errorCodeKey(err?.code).slice('errors.'.length);
  return name ? t(`errors.${name}`, message) : message;
}

/**
 * apiFetch for the few callers that show the user why a request failed:
 * throws an Error carrying the server's `error` text (or the HTTP status, or
 * the network failure) instead of returning null. The error's `status` is the
 * HTTP status the relay answered with, or 0 when no answer arrived. Paused
 * networking still returns null, as apiFetch does.
 */
export async function apiFetchOrThrow(url, opts = {}) {
  if (!networkRequestsEnabled && !opts.keepalive) return null;
  const target = relayRequestUrl(url);
  if (!target) {
    refuseForeignUrl(url);
    throw Object.assign(new Error(t('api.notThisRelay', 'That address is not this relay\'s.')), { status: 0 });
  }
  let response;
  let sentProof = getSessionProof();
  const send = () => fetch(target, {
    signal: requestTimeoutSignal(),
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders(target),
      ...(opts.headers || {}),
    },
    ...opts,
  });
  try {
    response = await send();
    // A browser from before sessions: trade its cookie, then once more.
    if (await isOldCookieResponse(response) && await recoverFromOldCookie(sentProof, url)) {
      sentProof = getSessionProof();
      response = await send();
    }
  } catch (error) {
    noteFetchFailure(url, error);
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    throw Object.assign(
      new Error(timedOut ? t('api.timeout', 'The relay did not answer in time.') : t('api.unreachable.reason', 'The relay could not be reached ({reason}).', { reason: readableServerError(toErrorMessage(error)) })),
      { status: 0 },
    );
  }
  noteFetchSuccess();
  if (!response.ok) {
    console.error('API error', response.status, url);
    await noteAuthRefusal(response, url, sentProof);
    let serverText = '';
    let code = null;
    try {
      const body = await response.json();
      serverText = readableServerError(body?.error || body?.message || '');
      if (typeof body?.code === 'string' && body.code) code = body.code;
    } catch {}
    throw Object.assign(new Error(serverText || t('api.answeredHttp', 'The relay answered HTTP {status}.', { status: response.status })), { status: response.status, code });
  }
  return response.json();
}

function pausedResult() {
  return {
    ok: false,
    status: 0,
    payload: null,
    error: t('api.paused', 'Network requests are paused'),
  };
}

// A sign-in exchange that answered 200, followed by a status read that
// answers 401: the browser did not keep the session cookie (blocked
// cookies, or a preview or proxy link, which drops it by design). Not a
// wrong token, so it gets its own code and message.
export const SESSION_NOT_KEPT = 'SESSION_NOT_KEPT';
/** The sign-in form's text for SESSION_NOT_KEPT, in the app's language. */
export function sessionNotKeptMessage() {
  return t('api.auth.sessionNotKept', 'Signed in, but this browser did not keep the session. Cookies may be blocked, or this page was opened through a preview or proxy link: open the relay\'s own address.');
}

/** What the sign-in form shows for a failed sign-in or session check. */
export function resolveAuthErrorMessage(result = null) {
  if (result?.code === SESSION_NOT_KEPT) return sessionNotKeptMessage();
  if (result?.payload?.code === 'AUTH_PAIR_CODE') return t('api.auth.pairCode', 'This is a pairing code. Paste it into Add a relay on the other relay.');
  if (result?.status === 401) return t('api.auth.invalidToken', 'Invalid token');
  if (result?.status === 429) {
    const seconds = Number(result?.payload?.retryAfterSeconds);
    return Number.isFinite(seconds) && seconds > 0
      ? tp('api.auth.tooManySeconds', { other: 'Too many failed sign-in attempts. Try again in {count} seconds.' }, { count: Math.ceil(seconds) })
      : t('api.auth.tooManyMinute', 'Too many failed sign-in attempts. Try again in a minute.');
  }
  if (result?.status === 403) return t('api.auth.accessDenied', 'Access denied');
  if (result?.status > 0) return t('api.auth.failed', 'Authentication failed ({status})', { status: result.status });
  return String(result?.error || '').trim() || t('api.auth.unreachable', 'Could not reach the relay');
}

// The status read right after a 200 exchange: a 401 there is SESSION_NOT_KEPT.
async function requestStatusAfterSignIn() {
  const result = await requestStatus();
  if (result.status !== 401) return result;
  return { ...result, ok: false, code: SESSION_NOT_KEPT, error: sessionNotKeptMessage() };
}

function networkErrorResult(error) {
  return {
    ok: false,
    status: 0,
    payload: null,
    error: error?.message || t('api.networkError', 'Network error'),
  };
}

// GET /api/status on this browser's cookie and its session key; a good
// answer fills the status the app starts from.
async function requestStatus() {
  const target = `${BASE}/api/status`;
  const response = await fetch(target, {
    signal: requestTimeoutSignal(),
    credentials: 'same-origin',
    headers: sessionProofHeaders(target, BASE),
  });
  const payload = await response.json().catch(() => null);
  if (response.ok && payload) {
    updateWorkspaceRootHints(payload);
    setContextIndicatorMode(payload?.contextIndicatorMode);
    setCliOnline(!!payload?.cliOnline);
    setCloudflaredTunnelState(payload?.cloudflaredTunnel || null);
    setActiveRuntimeSessionCount(payload?.activeRuntimeSessionCount);
    setRuntimeSessionBindingCount(payload?.runtimeSessionBindingCount);
    if (payload?.platform) setServerPlatform(payload.platform);
    setUpdateState(payload?.update || null);
  }
  if (response.ok) noteFetchSuccess();
  return {
    ok: response.ok,
    status: response.status,
    payload,
    error: response.ok ? null : (payload?.error || 'Unauthorized'),
  };
}

/**
 * The sign-in exchange (POST /api/auth/session): the relay token, or a
 * sign-in code from a `?signin=` link, for a browser session in the HttpOnly
 * cookie. The answer carries the session's proof key once, which is kept
 * for this origin (session-proof.mjs); the token itself is kept nowhere.
 * Without a credential it renews this browser's session (with its key), or
 * turns an old browser's token cookie into a session.
 */
export async function exchangeSignIn(credential) {
  const value = String(credential || '').trim();
  const response = await fetch(`${BASE}/api/auth/session`, {
    method: 'POST',
    signal: requestTimeoutSignal(),
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...sessionProofHeaders(`${BASE}/api/auth/session`, BASE),
      ...(value ? { Authorization: `Bearer ${value}` } : {}),
    },
    body: JSON.stringify({ deviceId: DEVICE_ID }),
  });
  const payload = await response.json().catch(() => null);
  if (response.ok) {
    noteFetchSuccess();
    if (payload?.proof) {
      const before = getSessionProof();
      // Stored at once (the IndexedDB copy follows): a request from here on
      // carries the new key, so only capabilities from before it are dropped.
      const stored = storeSessionProof(payload.proof);
      if (getSessionProof() !== before) forgetSessionCapabilities();
      await stored;
    }
  }
  const { proof: _proof, ...visible } = payload && typeof payload === 'object' ? payload : {};
  return {
    ok: response.ok,
    status: response.status,
    payload: payload && typeof payload === 'object' ? visible : payload,
    error: response.ok ? null : (payload?.error || 'Unauthorized'),
  };
}

// One sign-in at a time per origin: tabs opening together after an update
// must not each trade the old cookie, or one tab's cookie could end up next
// to another tab's key. (The relay holds to one session per old cookie as
// well: a second trade within moments gets 409 AUTH_UPGRADE_PENDING.)
async function withSignInLock(work) {
  const locks = globalThis.navigator?.locks;
  if (typeof locks?.request === 'function') return locks.request('oar-sign-in', work);
  return work();
}

/** Waits up to `ms` for a key another tab stores; true when one came. */
async function waitForSessionProof(ms) {
  const until = Date.now() + Math.max(0, ms);
  while (!getSessionProof()) {
    if (Date.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, UPGRADE_WAIT_POLL_MS));
  }
  return true;
}

/**
 * A browser from before sessions trades the relay token in its cookie for a
 * session and its key, once per origin (the lock; a tab that waited finds
 * the key). A 409 AUTH_UPGRADE_PENDING: another tab's trade answered a
 * moment ago; its key arrives in this origin's storage, or, when it does
 * not (an answer that never arrived), the trade runs again.
 */
export async function tradeOldCookie() {
  return withSignInLock(async () => {
    if (getSessionProof()) return { ok: true, status: 200, payload: null, error: null };
    let traded = await exchangeSignIn('');
    if (traded.status === 409 && traded.payload?.code === UPGRADE_PENDING_CODE) {
      const waitMs = (Number(traded.payload?.retryAfterSeconds) || 10) * 1000;
      if (await waitForSessionProof(waitMs)) return { ok: true, status: 200, payload: null, error: null };
      traded = await exchangeSignIn('');
    }
    return traded;
  });
}

/**
 * An API call answered 403 AUTH_COOKIE_UPGRADE: the cookie is the old one,
 * so a key this page sent belongs to no session of this cookie. Trades the
 * cookie; true when the call can go again. A trade the relay refuses as
 * signed out opens the sign-in gate.
 */
async function recoverFromOldCookie(sentProof, url) {
  if (sentProof && getSessionProof() === sentProof) await clearSessionProof();
  let traded;
  try {
    traded = await tradeOldCookie();
  } catch {
    return false;
  }
  if (traded?.ok) return true;
  if (isSignedOutResult(traded)) noteSignedOut(url);
  return false;
}

/**
 * The browser's own session at start. With a key: the status on the cookie
 * and the key. Without one: signed out, except a browser from before
 * sessions, whose cookie the sign-in route trades once for a session and a
 * key. A link credential (`?token=`, `?signin=`) is exchanged when there is
 * no working session.
 */
export async function verifyExistingSession(tokenCandidate = '') {
  if (!networkRequestsEnabled) return pausedResult();
  try {
    await syncSessionProof();
    const normalizedToken = String(tokenCandidate || '').trim();
    if (getSessionProof()) {
      const cookieResult = await requestStatus();
      if (cookieResult.ok) return cookieResult;
      // The cookie is still the old one (a key left from elsewhere): trade it.
      if (!normalizedToken && cookieResult.status === 403 && cookieResult.payload?.code === COOKIE_UPGRADE_CODE) {
        await clearSessionProof();
        const upgrade = await tradeOldCookie();
        if (!upgrade.ok) return upgrade;
        return await requestStatus();
      }
      if (!normalizedToken || !isSignedOutResult(cookieResult)) return cookieResult;
    } else if (!normalizedToken) {
      const upgrade = await tradeOldCookie();
      if (!upgrade.ok) return upgrade;
      return await requestStatus();
    }
    const signIn = await exchangeSignIn(normalizedToken);
    if (!signIn.ok) return signIn;
    const tokenResult = await requestStatusAfterSignIn();
    if (tokenResult?.ok) {
      return {
        ...tokenResult,
        source: 'token',
      };
    }
    return tokenResult;
  } catch (error) {
    noteFetchFailure('/api/status', error);
    return networkErrorResult(error);
  }
}

/**
 * Once after start: the session learns this browser's device id when it
 * has none (an old browser's upgrade), so signing it out later also stops
 * its notifications. A renewal: no new key.
 */
export async function announceDeviceId() {
  if (!networkRequestsEnabled || !getSessionProof()) return false;
  try {
    return (await exchangeSignIn('')).ok === true;
  } catch {
    return false;
  }
}


export async function verifyToken(token) {
  if (!networkRequestsEnabled) return pausedResult();
  try {
    const signIn = await exchangeSignIn(token);
    if (!signIn.ok) return signIn;
    return await requestStatusAfterSignIn();
  } catch (error) {
    noteFetchFailure('/api/auth/session', error);
    return networkErrorResult(error);
  }
}

export async function refreshWorkspaceRootHints() {
  const status = await apiFetch('/api/status');
  if (status) {
    updateWorkspaceRootHints(status);
    setContextIndicatorMode(status?.contextIndicatorMode);
    setCliOnline(!!status?.cliOnline);
    setCloudflaredTunnelState(status?.cloudflaredTunnel || null);
    setActiveRuntimeSessionCount(status?.activeRuntimeSessionCount);
    setRuntimeSessionBindingCount(status?.runtimeSessionBindingCount);
    if (status?.platform) setServerPlatform(status.platform);
    setUpdateState(status?.update || null);
  }
  return status;
}

export async function updateWorkspaceRoot(rootPath, conversationId = null) {
  const pathValue = String(rootPath || '').trim();
  if (!pathValue) return null;
  const convId = String(conversationId || '').trim();
  const endpoint = convId
    ? `/api/conversation/${encodeURIComponent(convId)}/workspace-root`
    : '/api/workspace-root';
  const response = await apiFetchOrThrow(endpoint, {
    method: 'POST',
    body: JSON.stringify({ rootPath: pathValue }),
  });
  if (response && !convId) updateWorkspaceRootHints(response);
  return response;
}

export async function updateDefaultSessionWorkspaceRoot(rootPath, options = {}) {
  const clear = options?.clear === true;
  const pathValue = String(rootPath || '').trim();
  const response = await apiFetch('/api/settings/default-session-workspace-root', {
    method: 'POST',
    body: JSON.stringify({
      rootPath: clear ? '' : pathValue,
      clear,
    }),
  });
  if (response) updateWorkspaceRootHints(response);
  return response;
}

export async function loadOpenAISettings() {
  return apiFetch('/api/settings/openai');
}

/**
 * The Error a refused request throws: the relay's text as its message, with
 * the HTTP status and the relay's `code` and `reasonCode` (null when it sent
 * none), so errorText can show it translated.
 */
function refusalError(message, status, payload) {
  const pick = (value) => (typeof value === 'string' && value ? value : null);
  return Object.assign(new Error(message), { status, code: pick(payload?.code), reasonCode: pick(payload?.reasonCode) });
}

/**
 * A settings POST that surfaces the relay's own error string.
 *
 * `apiFetch` answers a non-2xx with null, which is the right default for reads
 * but throws away the one thing these endpoints exist to tell you: WHY the save
 * was refused ("the SDK engine requires session worker routing…", "logout
 * refused while a login is in flight"). Every settings mutation wants the same
 * explicit shape, so it lives here once instead of being re-typed per provider.
 *
 * Throws on failure — callers render `error.message` — and returns null only
 * when network requests are disabled outright.
 */
async function settingsRequest(path, body = null, fallbackError = t('api.requestFailed', 'Request failed')) {
  if (!networkRequestsEnabled) return null;
  try {
    const response = await fetch(`${BASE}${path}`, {
      signal: requestTimeoutSignal(),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders(`${BASE}${path}`),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      throw refusalError(String(result?.error || t('api.fail.withStatus', '{error} ({status})', { error: fallbackError, status: response.status })).trim(), response.status, result);
    }
    noteFetchSuccess();
    return result;
  } catch (error) {
    noteFetchFailure(path, error);
    throw error;
  }
}

export async function loadClaudeSettings() {
  return apiFetch('/api/settings/claude');
}

export async function updateClaudeSettings({
  enabled = undefined,
  enabledModels = undefined,
  shownModels = undefined,
  autoEnableNew = undefined,
  attributionMode = undefined,
  backgroundCommandLimitMinutes = undefined,
} = {}) {
  const payload = {};
  if (typeof enabled === 'boolean') payload.enabled = enabled;
  if (Array.isArray(enabledModels)) payload.enabledModels = enabledModels;
  if (Array.isArray(shownModels)) payload.shownModels = shownModels;
  if (typeof autoEnableNew === 'boolean') payload.autoEnableNew = autoEnableNew;
  if (typeof attributionMode === 'string' && attributionMode.trim()) payload.attributionMode = attributionMode.trim();
  if (Number.isFinite(backgroundCommandLimitMinutes)) payload.backgroundCommandLimitMinutes = backgroundCommandLimitMinutes;
  return settingsRequest('/api/settings/claude', payload, t('api.fail.claude', 'Failed to update Claude settings'));
}

// Claude account auth (Relogin / Logout). The relay answers failures with a
// useful `error` string (e.g. logout refused with 409 while a login is in
// flight), which is exactly what `settingsRequest` preserves.
function claudeAuthRequest(path, body = null) {
  return settingsRequest(path, body, t('api.fail.claudeAuth', 'Claude auth request failed'));
}

export async function getClaudeAuthStatus() {
  return apiFetch('/api/claude/auth/status');
}

export async function startClaudeLogin() {
  return claudeAuthRequest('/api/claude/auth/login/start');
}

// The pasted code is sent once and never stored, logged, or echoed back.
export async function submitClaudeLoginCode(code) {
  return claudeAuthRequest('/api/claude/auth/login/code', { code: String(code || '') });
}

export async function cancelClaudeLogin() {
  return claudeAuthRequest('/api/claude/auth/login/cancel');
}

export async function claudeLogout() {
  return claudeAuthRequest('/api/claude/auth/logout');
}

// Provider CLI install / update. The body only ever carries a descriptor id and
// an action name — the commands themselves are frozen literals in server code —
// so there is nothing here for a caller to interpolate into a shell.
export async function getCliStatus({ force = false } = {}) {
  // Each probe spawns short-lived CLI processes on the host, so a refresh is
  // opt-in: the settings panel asks for one when it opens, sockets do the rest.
  return apiFetch(`/api/cli/status${force ? '?force=1' : ''}`);
}

export async function startCliInstall(provider, action) {
  return settingsRequest(
    '/api/cli/install',
    { provider: String(provider || ''), action: String(action || '') },
    t('api.fail.cliInstallStart', 'Failed to start the CLI install'),
  );
}

// Kills a running install, and doubles as the dismiss path for a settled one.
export async function cancelCliInstall() {
  return settingsRequest('/api/cli/install/cancel', null, t('api.fail.cliInstallCancel', 'Failed to cancel the CLI install'));
}

// Agent SDKs the relay installs on demand. As for the CLIs, the body carries
// only an SDK id, which the relay looks up in its own table.
export async function getAgentSdkStatus() {
  return apiFetch('/api/agent-sdks/status');
}

export async function startAgentSdkInstall(sdk, { reinstall = false } = {}) {
  return settingsRequest(
    '/api/agent-sdks/install',
    { sdk: String(sdk || ''), reinstall: reinstall === true },
    t('api.fail.sdkInstallStart', 'Failed to start the SDK install'),
  );
}

// Stops a running install, and dismisses a failure otherwise.
export async function cancelAgentSdkInstall(sdk) {
  return settingsRequest('/api/agent-sdks/install/cancel', { sdk: String(sdk || '') }, t('api.fail.sdkInstallCancel', 'Failed to cancel the SDK install'));
}

// Grok account auth (Sign in / Sign out). One route shorter than Claude's: the
// device code rides in the authorize URL and the CLI polls x.ai itself, so
// nothing is ever pasted back through the relay.
function grokAuthRequest(path, body = null) {
  return settingsRequest(path, body, t('api.fail.grokAuth', 'Grok auth request failed'));
}

export async function getGrokAuthStatus() {
  return apiFetch('/api/grok/auth/status');
}

export async function startGrokLogin() {
  return grokAuthRequest('/api/grok/auth/login/start');
}

export async function cancelGrokLogin() {
  return grokAuthRequest('/api/grok/auth/login/cancel');
}

export async function grokLogout() {
  return grokAuthRequest('/api/grok/auth/logout');
}

// The Copilot switch (Settings → Providers → Copilot): `{ engine, engines,
// enabled, cliFound }`.
export async function loadCopilotSettings() {
  return apiFetch('/api/settings/copilot');
}

export async function updateCopilotSettings({ enabled } = {}) {
  return settingsRequest('/api/settings/copilot', { enabled: enabled === true }, t('api.fail.copilot', 'Failed to update Copilot settings'));
}

export async function loadGrokSettings() {
  return apiFetch('/api/settings/grok');
}

/**
 * Updates the Grok settings. `apiKey` saves an xAI API key (the relay never
 * sends it back: answers carry `apiKeyConfigured` and `credentialSource`);
 * `remove: true` removes the saved one.
 */
export async function updateGrokSettings({
  enabled = undefined,
  enabledModels = undefined,
  shownModels = undefined,
  autoEnableNew = undefined,
  apiKey = undefined,
  remove = undefined,
} = {}) {
  const payload = {};
  if (remove === true) payload.remove = true;
  else if (typeof apiKey === 'string' && apiKey.trim()) payload.apiKey = apiKey.trim();
  if (typeof enabled === 'boolean') payload.enabled = enabled;
  if (Array.isArray(enabledModels)) payload.enabledModels = enabledModels;
  if (Array.isArray(shownModels)) payload.shownModels = shownModels;
  if (typeof autoEnableNew === 'boolean') payload.autoEnableNew = autoEnableNew;
  return settingsRequest('/api/settings/grok', payload, t('api.fail.grok', 'Failed to update Grok settings'));
}

// Claude Cloud (provider `claude-cloud`). A relay without these routes answers
// 404, and a folder outside the workspace roots is refused: both must read as
// "nothing to show" (the New Chat option stays hidden, the fields stay empty),
// so these reads skip apiFetch's error logging.
async function quietGet(path) {
  if (!networkRequestsEnabled) return null;
  try {
    const response = await fetch(`${BASE}${path}`, {
      signal: requestTimeoutSignal(),
      headers: { 'Content-Type': 'application/json', ...authHeaders(`${BASE}${path}`) },
    });
    if (!response.ok) return null;
    noteFetchSuccess();
    return await response.json().catch(() => null);
  } catch (error) {
    noteFetchFailure(path, error);
    return null;
  }
}

export async function loadClaudeCloudSettings() {
  return quietGet('/api/settings/claude-cloud');
}

export async function updateClaudeCloudSettings({
  enabled = undefined,
  environmentId = undefined,
} = {}) {
  const payload = {};
  if (typeof enabled === 'boolean') payload.enabled = enabled;
  if (typeof environmentId === 'string' && environmentId.trim()) payload.environmentId = environmentId.trim();
  return settingsRequest('/api/settings/claude-cloud', payload, t('api.fail.claudeCloud', 'Failed to update Claude Cloud settings'));
}

// origin + current branch of a folder on the relay host, for the New Chat
// Repository and Branch fields. null when the relay could not say.
export async function loadGitRemote(rootPath) {
  const root = String(rootPath || '').trim();
  if (!root) return null;
  return quietGet(`/api/git/remote?root=${encodeURIComponent(root)}`);
}

// The repositories the Claude GitHub app can reach, plus the ones used in
// earlier cloud chats here, for the New Chat Repository suggestions. null
// when the relay could not say (the field is then typed, as before).
export async function loadClaudeCloudRepos({ refresh = false } = {}) {
  return quietGet(`/api/claude-cloud/repos${refresh ? '?refresh=1' : ''}`);
}

// The branches of a GitHub repository as the relay host's git sees them, for
// the New Chat Branch suggestions. null when the relay could not say.
export async function loadClaudeCloudBranches(repo) {
  const text = String(repo || '').trim();
  if (!text) return null;
  return quietGet(`/api/claude-cloud/branches?repo=${encodeURIComponent(text)}`);
}

export async function updateOpenAISettings({
  apiKey = '',
  baseUrl = undefined,
  enabled = undefined,
  enabledModels = undefined,
  shownModels = undefined,
  autoEnableNew = undefined,
  remove = false,
} = {}) {
  const payload = {
    apiKey: String(apiKey || '').trim(),
    remove: remove === true,
  };
  if (typeof baseUrl === 'string') payload.baseUrl = String(baseUrl).trim();
  if (typeof enabled === 'boolean') payload.enabled = enabled;
  if (Array.isArray(enabledModels)) payload.enabledModels = enabledModels;
  if (Array.isArray(shownModels)) payload.shownModels = shownModels;
  if (typeof autoEnableNew === 'boolean') payload.autoEnableNew = autoEnableNew;
  return settingsRequest('/api/settings/openai', payload, t('api.fail.openai', 'Failed to update OpenAI settings'));
}

/**
 * The daily image cap and today's override (POST /api/settings/openai with
 * only these fields). Throws with the relay's words: a paired relay's
 * request is refused (403).
 */
export async function updateOpenAIImageSpendSettings({ imageDailyCapUsd = undefined, allowImagesToday = undefined } = {}) {
  const payload = {};
  if (imageDailyCapUsd !== undefined) payload[OPENAI_IMAGE_SETTINGS_FIELDS.dailyCapUsd] = Number(imageDailyCapUsd);
  if (typeof allowImagesToday === 'boolean') payload[OPENAI_IMAGE_SETTINGS_FIELDS.allowToday] = allowImagesToday;
  return settingsRequest('/api/settings/openai', payload, t('api.fail.imageCap', 'Failed to update the image cap'));
}

/** The daily audio cap and today's override (POST /api/settings/openai with only these fields). */
export async function updateOpenAIAudioSpendSettings({ audioDailyCapUsd = undefined, allowAudioToday = undefined } = {}) {
  const payload = {};
  if (audioDailyCapUsd !== undefined) payload.audioDailyCapUsd = Number(audioDailyCapUsd);
  if (typeof allowAudioToday === 'boolean') payload.allowAudioToday = allowAudioToday;
  return settingsRequest('/api/settings/openai', payload, t('api.fail.audioCap', 'Failed to update the audio cap'));
}

/** Today's image spend; with a conversation, that chat's cost too. Null on any failure. */
export async function loadOpenAIImageUsage({ conversationId = '' } = {}) {
  const id = String(conversationId || '').trim();
  return quietGet(id ? `${OPENAI_IMAGE_USAGE_PATH}?conversationId=${encodeURIComponent(id)}` : OPENAI_IMAGE_USAGE_PATH);
}

// The presets routes: the relay's `error` and `code` ride on the thrown Error.
async function imagePresetsRequest(method, path, body = null) {
  if (!networkRequestsEnabled) return null;
  let response;
  try {
    response = await fetch(`${BASE}${path}`, {
      signal: requestTimeoutSignal(),
      method,
      headers: { 'Content-Type': 'application/json', ...authHeaders(`${BASE}${path}`) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (error) {
    noteFetchFailure(path, error);
    throw Object.assign(new Error(t('api.unreachable.reason', 'The relay could not be reached ({reason}).', { reason: readableServerError(toErrorMessage(error)) })), { status: 0, code: null });
  }
  noteFetchSuccess();
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    throw Object.assign(
      new Error(readableServerError(result?.error || '') || t('api.answeredHttp', 'The relay answered HTTP {status}.', { status: response.status })),
      { status: response.status, code: result?.code || null },
    );
  }
  return result;
}

/** `{ presets }` (built-ins and own), or null when the relay has none to give. */
export async function loadOpenAIImagePresets() {
  return quietGet(OPENAI_IMAGE_PRESETS_PATH);
}

export async function saveOpenAIImagePreset(preset, { replace = false } = {}) {
  return imagePresetsRequest('PUT', OPENAI_IMAGE_PRESETS_PATH, { preset, ...(replace ? { replace: true } : {}) });
}

export async function deleteOpenAIImagePreset(name) {
  return imagePresetsRequest('DELETE', `${OPENAI_IMAGE_PRESETS_PATH}/${encodeURIComponent(String(name || ''))}`);
}

export async function loadCursorSettings() {
  return apiFetch('/api/settings/cursor');
}

export async function updateCursorSettings({
  apiKey = '',
  enabled = undefined,
  enabledModels = undefined,
  shownModels = undefined,
  autoEnableNew = undefined,
  remove = false,
} = {}) {
  const payload = {
    apiKey: String(apiKey || '').trim(),
    remove: remove === true,
  };
  if (typeof enabled === 'boolean') payload.enabled = enabled;
  if (Array.isArray(enabledModels)) payload.enabledModels = enabledModels;
  if (Array.isArray(shownModels)) payload.shownModels = shownModels;
  if (typeof autoEnableNew === 'boolean') payload.autoEnableNew = autoEnableNew;
  return settingsRequest('/api/settings/cursor', payload, t('api.fail.cursor', 'Failed to update Cursor settings'));
}

export async function loadDeepSeekSettings() {
  return apiFetch('/api/settings/deepseek');
}

/**
 * Saves what the caller names: a key (written, never read back), the switch,
 * the enabled models, the base URL (null = DeepSeek's
 * own), the attribution and the monthly budget (null = none); `remove`
 * takes the key out.
 */
export async function updateDeepSeekSettings({
  apiKey = '',
  enabled = undefined,
  enabledModels = undefined,
  shownModels = undefined,
  autoEnableNew = undefined,
  baseUrl = undefined,
  attribution = undefined,
  monthlyBudget = undefined,
  monthlyBudgetCurrency = undefined,
  startingBalance = undefined,
  startingBalanceEdited = undefined,
  remove = false,
} = {}) {
  // Only the fields named here reach the relay: a field the DeepSeek tab
  // shows needs its line below (api-client.deepseek-settings.test.mjs).
  const payload = remove === true ? { remove: true } : {};
  if (!payload.remove) {
    const key = String(apiKey || '').trim();
    if (key) payload.apiKey = key;
    if (typeof enabled === 'boolean') payload.enabled = enabled;
    if (Array.isArray(enabledModels)) payload.enabledModels = enabledModels;
    if (Array.isArray(shownModels)) payload.shownModels = shownModels;
    if (typeof autoEnableNew === 'boolean') payload.autoEnableNew = autoEnableNew;
    if (baseUrl === null || typeof baseUrl === 'string') payload.baseUrl = baseUrl === null ? null : String(baseUrl).trim();
    if (typeof attribution === 'string' && attribution.trim()) payload.attribution = attribution.trim();
    if (monthlyBudget === null || (typeof monthlyBudget === 'number' && Number.isFinite(monthlyBudget))) payload.monthlyBudget = monthlyBudget;
    // 'USD' or 'CNY'; null is the balance's currency.
    if (monthlyBudgetCurrency === null || typeof monthlyBudgetCurrency === 'string') {
      payload.monthlyBudgetCurrency = String(monthlyBudgetCurrency ?? '').trim() || null;
    }
    if (startingBalance === null || (typeof startingBalance === 'number' && Number.isFinite(startingBalance))) payload.startingBalance = startingBalance;
    if (typeof startingBalanceEdited === 'boolean') payload.startingBalanceEdited = startingBalanceEdited;
  }
  return settingsRequest('/api/settings/deepseek', payload, t('api.fail.deepseek', 'Failed to update DeepSeek settings'));
}

export async function loadClaudeApiSettings() {
  return apiFetch('/api/settings/claude-api');
}

/**
 * Saves what the caller names on the Claude API tab: a key (written, never
 * read back), the switch, the enabled models and the monthly cap in US
 * dollars (null = no cap); `remove` takes the key out.
 */
export async function updateClaudeApiSettings({
  apiKey = '',
  enabled = undefined,
  enabledModels = undefined,
  shownModels = undefined,
  autoEnableNew = undefined,
  monthlyCapUsd = undefined,
  remove = false,
} = {}) {
  // Only the fields named here reach the relay: a field the Claude API tab
  // shows needs its line below (api-client.claude-api-settings.test.mjs).
  const payload = remove === true ? { remove: true } : {};
  if (!payload.remove) {
    const key = String(apiKey || '').trim();
    if (key) payload.apiKey = key;
    if (typeof enabled === 'boolean') payload.enabled = enabled;
    if (Array.isArray(enabledModels)) payload.enabledModels = enabledModels;
    if (Array.isArray(shownModels)) payload.shownModels = shownModels;
    if (typeof autoEnableNew === 'boolean') payload.autoEnableNew = autoEnableNew;
    if (monthlyCapUsd === null || (typeof monthlyCapUsd === 'number' && Number.isFinite(monthlyCapUsd))) payload.monthlyCapUsd = monthlyCapUsd;
  }
  return settingsRequest('/api/settings/claude-api', payload, t('api.fail.claudeApi', 'Failed to update Claude API settings'));
}

// Settings → Gemini → Google AI plan (agy). `probe` runs the relay's cached
// sign-in check (Settings open); without it the last known state comes back.
export async function loadGeminiPlanSettings({ probe = false } = {}) {
  return apiFetch(`/api/settings/gemini-plan${probe ? '?probe=1' : ''}`);
}

/** Saves the fields named: the switch, the agy path ('' = find it), the pinned copy, the models. */
export async function updateGeminiPlanSettings({ enabled = undefined, agyPath = undefined, pinCopy = undefined, enabledModels = undefined } = {}) {
  const payload = {};
  if (typeof enabled === 'boolean') payload.enabled = enabled;
  if (typeof agyPath === 'string') payload.agyPath = agyPath.trim();
  if (typeof pinCopy === 'boolean') payload.pinCopy = pinCopy;
  if (Array.isArray(enabledModels)) payload.enabledModels = enabledModels;
  return settingsRequest('/api/settings/gemini-plan', payload, t('api.fail.geminiPlan', 'Failed to update the Antigravity settings'));
}

/** Checks the sign-in now (the relay runs agy once). */
export async function checkGeminiPlanSignIn() {
  return settingsRequest('/api/settings/gemini-plan/status', null, t('api.fail.geminiPlanStatus', 'Failed to check the Google sign-in'));
}

/** The sign-in flow's state; no agy run. */
export async function loadGeminiPlanLoginState() {
  return apiFetch('/api/gemini-plan/auth/status');
}

/**
 * The sign-in steps: 'start' (answers the Google link), 'code' (the pasted
 * code or landing address, sent once), 'cancel'; 'logout' signs agy out.
 */
export async function geminiPlanLoginStep(step, code = '') {
  const route = step === 'logout' ? '/api/gemini-plan/auth/logout' : `/api/gemini-plan/auth/login/${step}`;
  if (!['start', 'code', 'cancel', 'logout'].includes(step)) throw new Error('Unknown sign-in step'); // i18n-ignore: programmer error, a step name the code passes
  return settingsRequest(route, step === 'code' ? { code: String(code || '') } : null, t('api.fail.googleSignIn', 'The Google sign-in step failed'));
}

export async function loadOpenAIApiSettings() {
  return apiFetch('/api/settings/openai-api');
}

/** Settings → Providers → OpenAI API: the Codex state (key configured, switch, install, ready, code, flag). */
export async function loadOpenAICodexSettings() {
  return apiFetch('/api/settings/openai-codex');
}

/** Settings → Codex: the ChatGPT plan's sign-in state (with the code and link while one waits). */
export async function loadCodexPlanAuthStatus() {
  return apiFetch('/api/codex-plan/auth/status');
}

/** The Codex sign-in steps: 'start' ({ variant }), 'cancel' ({ loginId }), 'logout'. */
export async function codexPlanAuthStep(step, body = null) {
  if (!['start', 'cancel', 'logout'].includes(step)) throw new Error('Unknown sign-in step'); // i18n-ignore: programmer error, a step name the code passes
  const route = step === 'logout' ? '/api/codex-plan/auth/logout' : `/api/codex-plan/auth/login/${step}`;
  return settingsRequest(route, body, t('api.fail.codexSignIn', 'The Codex sign-in step failed'));
}

/** Saves the models Codex's Select Models tab has on ([] = all). */
export async function updateOpenAICodexEnabledModels(enabledModels = []) {
  return settingsRequest('/api/settings/openai-codex', { enabledModels: Array.isArray(enabledModels) ? enabledModels : [] }, t('api.fail.codexModels', 'Failed to save the Codex engine model selection'));
}

/** Switches OpenAI API chats (Codex engine on the key) on or off for New Chat. */
export async function loadCodexPlanSettings() {
  return apiFetch('/api/settings/codex-plan');
}

/** Codex (the ChatGPT plan): its switch and/or Select Models list. */
export async function updateCodexPlanSettings(body = {}) {
  return settingsRequest('/api/settings/codex-plan', body, t('api.fail.codexPlan', 'Failed to save the Codex settings'));
}

/** Switches OpenAI API chats (Codex engine on the key) on or off for New Chat. */
export async function updateOpenAICodexEnabled(on) {
  return settingsRequest('/api/settings/openai-codex', { enabled: on === true }, t('api.fail.openaiApiChats', 'Failed to save the OpenAI API chats switch'));
}

/** Turns new OpenAI API (Claude Code engine, openai-api) chats on or off. */
export async function updateOpenAIBridgeChats(on) {
  return settingsRequest('/api/settings/openai-codex', { bridgeChats: on === true }, t('api.fail.bridgeChats', 'Failed to save the OpenAI API (Claude Code engine) chats setting'));
}

/**
 * Saves what the caller names in the native OpenAI section (Settings →
 * Providers → OpenAI): a key (the one the Copilot-key OpenAI provider uses
 * too; written, never read back), the switch, the base URL (null: OpenAI's),
 * the cost levers (null: their defaults) and whether to list the key's
 * models. `remove` only switches the provider off: the key stays the OpenAI
 * tab's.
 */
export async function updateOpenAIApiSettings(fields = {}) {
  return settingsRequest('/api/settings/openai-api', modelBridgeSettingsPayload(fields), t('api.fail.openaiApi', 'Failed to update OpenAI API settings'));
}

// A bridge provider's settings save: only the fields named here reach the
// relay (api-client.openai-api-settings.test.mjs).
function modelBridgeSettingsPayload({
  apiKey = '',
  enabled = undefined,
  baseUrl = undefined,
  levers = undefined,
  discover = undefined,
  enabledModels = undefined,
  monthlyCapUsd = undefined,
  remove = false,
} = {}) {
  const payload = remove === true ? { remove: true } : {};
  if (!payload.remove) {
    const key = String(apiKey || '').trim();
    if (key) payload.apiKey = key;
    if (typeof enabled === 'boolean') payload.enabled = enabled;
    if (baseUrl === null || typeof baseUrl === 'string') payload.baseUrl = baseUrl === null ? null : String(baseUrl).trim();
    if (levers === null || (levers && typeof levers === 'object' && !Array.isArray(levers))) payload.levers = levers;
    if (typeof discover === 'boolean') payload.discover = discover;
    // Select Models: the ids it has on.
    if (Array.isArray(enabledModels)) payload.enabledModels = enabledModels;
    // The monthly spend cap in USD (OpenAI); 0 or null clears it.
    if (monthlyCapUsd === null || Number.isFinite(monthlyCapUsd)) payload.monthlyCapUsd = monthlyCapUsd;
  }
  return payload;
}

/** Tries the saved OpenAI key (or `apiKey`, which is not saved) against OpenAI's model list. */
export async function testOpenAIApiKey({ apiKey = '' } = {}) {
  const key = String(apiKey || '').trim();
  return settingsRequest('/api/settings/openai-api/test', key ? { apiKey: key } : {}, t('api.fail.openaiKeyTest', 'Failed to test the OpenAI key'));
}

export async function loadGeminiApiSettings() {
  return apiFetch('/api/settings/gemini');
}

/**
 * Saves what the caller names in Settings → Gemini → API key: the Gemini API
 * key (its own; written, never read back), the switch, the base URL (null:
 * Google's), the cost levers (null: their defaults) and whether to list the
 * key's models. `remove` deletes the key and switches the provider off.
 */
export async function updateGeminiApiSettings(fields = {}) {
  return settingsRequest('/api/settings/gemini', modelBridgeSettingsPayload(fields), t('api.fail.gemini', 'Failed to update the Gemini API settings'));
}

/** Tries the saved Gemini API key (or `apiKey`, which is not saved) against Google's model list. */
export async function testGeminiApiKey({ apiKey = '' } = {}) {
  const key = String(apiKey || '').trim();
  return settingsRequest('/api/settings/gemini/test', key ? { apiKey: key } : {}, t('api.fail.geminiKeyTest', 'Failed to test the Gemini API key'));
}

/** Settings → Providers → Qwen Image: `configured` / `keyStatus`, never the key. */
export async function loadQwenImageSettings() {
  return apiFetch('/api/settings/qwen');
}

/**
 * Saves what the caller names: the Model Studio API key (written, never read
 * back), the workspace id, the region, the scope and the switch. `remove`
 * deletes the key and switches Qwen Image off.
 */
export async function updateQwenImageSettings(fields = {}) {
  return settingsRequest('/api/settings/qwen', fields, t('api.fail.qwen', 'Failed to update the Qwen Image settings'));
}

/** "Test key": the saved key against a task id that cannot exist (costs nothing). */
export async function testQwenImageKey() {
  return settingsRequest('/api/settings/qwen/test', {}, t('api.fail.qwenKeyTest', 'Failed to test the Qwen API key'));
}

/**
 * Imports DeepSeek's usage export: the texts of its amount and cost files.
 * Answers `{ ok, summary }`; a refused export throws with the relay's reason.
 */
export async function importDeepSeekUsageExport({ amount, cost }) {
  return settingsRequest('/api/deepseek-usage-import', { amount, cost }, t('api.fail.deepseekImport', 'Failed to import the DeepSeek usage export'));
}

export async function loadWindowsAutostartSetting() {
  return apiFetchOrThrow('/api/settings/windows-autostart');
}

export async function updateWindowsAutostartSetting(mode) {
  // Mode string ('off' | 'signin' | 'boot'); a boolean still works for the
  // pre-mode call sites and maps onto signin/off server-side.
  const body = typeof mode === 'boolean' ? { enabled: mode } : { mode: String(mode) };
  return apiFetchOrThrow('/api/settings/windows-autostart', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function loadTurnCeilingSetting() {
  return apiFetch('/api/settings/turn-ceiling');
}

export async function updateTurnCeilingSetting(ceilingMinutes) {
  return apiFetch('/api/settings/turn-ceiling', {
    method: 'POST',
    body: JSON.stringify({ ceilingMinutes: Number(ceilingMinutes) }),
  });
}

export async function loadSubagentRecordRetentionSetting() {
  return apiFetch('/api/settings/subagent-record-retention');
}

export async function updateSubagentRecordRetentionSetting(retentionDays) {
  return apiFetch('/api/settings/subagent-record-retention', {
    method: 'POST',
    body: JSON.stringify({ retentionDays: Number(retentionDays) }),
  });
}

export async function loadBackgroundTaskTimeoutSetting() {
  return apiFetch('/api/settings/background-task-timeout');
}

export async function updateBackgroundTaskTimeoutSetting(timeoutMinutes) {
  return apiFetch('/api/settings/background-task-timeout', {
    method: 'POST',
    body: JSON.stringify({ timeoutMinutes: Number(timeoutMinutes) }),
  });
}

export async function loadTaskStallMinutesSetting() {
  return apiFetch('/api/settings/task-stall-minutes');
}

export async function updateTaskStallMinutesSetting(minutes) {
  return apiFetch('/api/settings/task-stall-minutes', {
    method: 'POST',
    body: JSON.stringify({ minutes: Number(minutes) }),
  });
}

// "Maximum live previews" in Settings › Previews (0: no new previews).
export async function loadPreviewMaxLiveSetting() {
  return apiFetch('/api/settings/preview-max-live');
}

export async function updatePreviewMaxLiveSetting(maxLive) {
  return apiFetch('/api/settings/preview-max-live', {
    method: 'POST',
    body: JSON.stringify({ maxLive: Number(maxLive) }),
  });
}

// "After a relay restart, tell interrupted sessions to carry on" (off by default).
export async function loadRestartResumeSetting() {
  return apiFetch('/api/settings/restart-resume');
}

export async function updateRestartResumeSetting(enabled) {
  return apiFetch('/api/settings/restart-resume', {
    method: 'POST',
    body: JSON.stringify({ enabled: enabled === true }),
  });
}

export async function loadPwaAppNameSetting() {
  return apiFetch('/api/settings/pwa-app-name');
}

export async function updatePwaAppNameSetting(appName) {
  return apiFetch('/api/settings/pwa-app-name', {
    method: 'POST',
    body: JSON.stringify({ appName: String(appName ?? '') }),
  });
}

// ─── Remote relays (Settings → Relays) ───────────────────────────────────────
// Adding a relay has several distinct refusals the form has to tell apart
// (needs a token, this is this relay, bad address), so these calls hand back
// the relay's JSON body on failure too — `{ ok:false, status, code, error }` —
// instead of apiFetch's bare null. They never throw; null only when network
// requests are paused.

async function remoteRelayRequest(path, { method = 'GET', body = undefined, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  if (!networkRequestsEnabled) return null;
  try {
    const response = await fetch(`${BASE}${path}`, {
      signal: requestTimeoutSignal(timeoutMs),
      method,
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders(`${BASE}${path}`),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = await response.json().catch(() => null);
    noteFetchSuccess();
    const result = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    if (!response.ok) {
      return {
        ...result,
        ok: false,
        status: response.status,
        error: String(result.error || t('api.requestFailedStatus', 'Request failed ({status})', { status: response.status })),
      };
    }
    return { ok: true, ...result, status: response.status };
  } catch (error) {
    noteFetchFailure(path, error);
    return { ok: false, status: 0, code: 'NETWORK', error: toErrorMessage(error) };
  }
}

function remoteRelayPath(id, suffix = '') {
  return `/api/remote-relays/${encodeURIComponent(String(id || '').trim())}${suffix}`;
}

/** `{ relays, self }`; never carries tokens. Null on any failure. */
export async function loadRemoteRelays() {
  return apiFetch('/api/remote-relays');
}

/**
 * Probes and saves a remote relay, and (pairBack) asks it to add this relay.
 * The probe and the pair-back are two remote round trips of up to 15 s each,
 * hence the long timeout.
 */
export async function addRemoteRelay({ url, token = '', pairBack = true, selfUrl = '' } = {}) {
  const body = { url: String(url || '').trim(), pairBack: pairBack !== false };
  const trimmedToken = String(token || '').trim();
  if (trimmedToken) body.token = trimmedToken;
  const trimmedSelfUrl = String(selfUrl || '').trim();
  if (trimmedSelfUrl) body.selfUrl = trimmedSelfUrl;
  return remoteRelayRequest('/api/remote-relays', { method: 'POST', body, timeoutMs: LONG_REQUEST_TIMEOUT_MS });
}

/** `patch`: any of `{ permission, url, token, tokenMode }`. */
export async function updateRemoteRelay(id, patch = {}) {
  return remoteRelayRequest(remoteRelayPath(id), { method: 'PATCH', body: patch || {} });
}

export async function removeRemoteRelay(id) {
  return remoteRelayRequest(remoteRelayPath(id), { method: 'DELETE' });
}

export async function checkRemoteRelay(id) {
  return remoteRelayRequest(remoteRelayPath(id, '/check'), { method: 'POST', body: {}, timeoutMs: LONG_REQUEST_TIMEOUT_MS });
}

/** One-click Re-pair: keys both ways, or `needsLink` / `needsConfirm`. */
export async function repairRemoteRelay(id, { confirmIdentity = false } = {}) {
  return remoteRelayRequest(remoteRelayPath(id, '/repair'), { method: 'POST', body: confirmIdentity ? { confirmIdentity: true } : {}, timeoutMs: LONG_REQUEST_TIMEOUT_MS });
}

export async function renewRemoteRelayKey(id) {
  return remoteRelayRequest(remoteRelayPath(id, '/renew-key'), { method: 'POST', body: {}, timeoutMs: LONG_REQUEST_TIMEOUT_MS });
}

export async function revokeRemoteRelayKey(id) {
  return remoteRelayRequest(remoteRelayPath(id, '/revoke-key'), { method: 'POST', body: {} });
}

export async function confirmRemoteRelayIdentity(id) {
  return remoteRelayRequest(remoteRelayPath(id, '/confirm-identity'), { method: 'POST', body: {} });
}

export async function dismissRemoteRelayRefusalNotice(id) {
  return remoteRelayRequest(remoteRelayPath(id, '/refusal-notice/dismiss'), { method: 'POST', body: {} });
}

/** `{ publicUrl, inboundEnabled }` for this relay. */
export async function loadRemoteRelaySettings() {
  return apiFetch('/api/settings/remote-relays');
}

export async function updateRemoteRelaySettings(patch = {}) {
  const body = {};
  if (typeof patch.publicUrl === 'string') body.publicUrl = patch.publicUrl.trim();
  if (typeof patch.inboundEnabled === 'boolean') body.inboundEnabled = patch.inboundEnabled;
  return remoteRelayRequest('/api/settings/remote-relays', { method: 'POST', body });
}

// ─── Agent sessions (Settings → Relays) ──────────────────────────────────────
// `{ enabled, maxWaitSeconds, limits, maxActiveSessions }`, with `ok` and
// `status` as above. A relay without the feature answers 404, which the
// section reads as "do not show me", so the status has to travel with the
// answer instead of apiFetch's bare null.

export async function loadAgentSessionsSettings() {
  return remoteRelayRequest('/api/settings/agent-sessions');
}

export async function updateAgentSessionsSettings(patch = {}) {
  const body = {};
  if (typeof patch.enabled === 'boolean') body.enabled = patch.enabled;
  if (Number.isFinite(patch.maxWaitSeconds)) body.maxWaitSeconds = patch.maxWaitSeconds;
  if (Number.isInteger(patch.agentPromptsBeforeAsking)) body.agentPromptsBeforeAsking = patch.agentPromptsBeforeAsking;
  if (Array.isArray(patch.loopGuardOff?.revoke)) {
    const revoke = patch.loopGuardOff.revoke.filter((id) => typeof id === 'string' && id.trim());
    if (revoke.length) body.loopGuardOff = { revoke };
  }
  // Agent rights: levels 'ask' / 'always', revokes of a session's grant.
  const rights = patch.rights && typeof patch.rights === 'object' && !Array.isArray(patch.rights) ? patch.rights : null;
  if (rights) {
    const sent = {};
    const levels = rights.levels && typeof rights.levels === 'object' && !Array.isArray(rights.levels)
      ? Object.entries(rights.levels).filter(([, level]) => level === 'ask' || level === 'always')
      : [];
    if (levels.length) sent.levels = Object.fromEntries(levels);
    const revoke = Array.isArray(rights.revoke)
      ? rights.revoke
        .filter((entry) => typeof entry?.conversationId === 'string' && entry.conversationId.trim() && typeof entry.right === 'string' && entry.right.trim())
        .map((entry) => ({ conversationId: entry.conversationId, right: entry.right }))
      : [];
    if (revoke.length) sent.revoke = revoke;
    if (sent.levels || sent.revoke) body.rights = sent;
  }
  return remoteRelayRequest('/api/settings/agent-sessions', { method: 'POST', body });
}

export async function loadUpdateState() {
  return apiFetch('/api/update/state');
}

export async function setUpdateAutoCheck(enabled) {
  return apiFetch('/api/update/auto-check', {
    method: 'POST',
    body: JSON.stringify({ enabled: enabled === true }),
  });
}

export async function checkForUpdateNow() {
  return apiFetch('/api/update/check', { method: 'POST' });
}

export async function dismissUpdate(body) {
  return apiFetch('/api/update/dismiss', {
    method: 'POST',
    body: JSON.stringify(body || {}),
  });
}

export async function applyUpdate(version) {
  return apiFetch('/api/update/apply', {
    method: 'POST',
    body: JSON.stringify({ version: String(version || '') }),
  });
}

export async function cancelUpdate() {
  return apiFetch('/api/update/cancel', { method: 'POST' });
}

export async function launchSessionWorker(sdkSessionId) {
  const sessionId = String(sdkSessionId || '').trim();
  if (!sessionId) return null;
  return apiFetch(`/api/session-worker/${encodeURIComponent(sessionId)}/launch`, {
    method: 'POST',
  });
}

export async function relaunchSessionWorkerWithWorkspaceRoot(conversationId, rootPath, idempotencyKey = '') {
  const convId = String(conversationId || '').trim();
  const pathValue = String(rootPath || '').trim();
  if (!convId || !pathValue) return null;
  // One key per user gesture, so a duplicate delivery (retried fetch, second tab,
  // stray touch event) is provably the same request and the relay replays it
  // instead of running a second stop/spawn cycle.
  // A relaunch stops the worker and starts a new one; on Windows that alone
  // can take longer than the default ceiling.
  return apiFetchOrThrow(`/api/conversation/${encodeURIComponent(convId)}/relaunch-with-workspace-root`, {
    method: 'POST',
    body: JSON.stringify({ rootPath: pathValue, idempotencyKey: String(idempotencyKey || '') }),
    signal: requestTimeoutSignal(LONG_REQUEST_TIMEOUT_MS),
  });
}

export async function loadUsageSummary({ providers = null, cached = false } = {}) {
  // The conversation the modal was opened from: the Claude Cloud card shows
  // that conversation's own cost next to the totals. `providers` names the
  // cards to read live (the rest come from the relay's last live answer);
  // none means everything live. `cached`: the relay reads no provider that
  // is not named, also when it holds no answer of it yet.
  const conversationId = String(currentConvId || '').trim();
  const query = new URLSearchParams();
  if (conversationId) query.set('conversationId', conversationId);
  const ids = (Array.isArray(providers) ? providers : []).map((id) => String(id || '').trim()).filter(Boolean);
  if (ids.length) query.set('providers', ids.join(','));
  if (cached) query.set('cached', '1');
  // The cards' own text comes in the page's UI locale (the relay falls back to English).
  query.set('locale', activeLocale());
  const text = query.toString();
  return apiFetch(`/api/usage?${text}`);
}

export async function loadCursorAllowanceSettings() {
  return apiFetch('/api/settings/cursor-allowance');
}

export async function updateCursorAllowanceSettings(payload = {}) {
  return apiFetch('/api/settings/cursor-allowance', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function loadCursorDashboardTokenSettings() {
  return apiFetch('/api/settings/cursor-dashboard-token');
}

export async function updateCursorDashboardTokenSettings(payload = {}) {
  return apiFetch('/api/settings/cursor-dashboard-token', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function loadGrokAllowanceSettings() {
  return apiFetch('/api/settings/grok-allowance');
}

export async function updateGrokAllowanceSettings(payload = {}) {
  return apiFetch('/api/settings/grok-allowance', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function loadContextSummary(convId = null) {
  const trimmedConvId = String(convId || '').trim();
  const lookupId = resolveContextLookupId(trimmedConvId);
  const endpoint = lookupId ? `/api/context/${encodeURIComponent(lookupId)}` : '/api/context';
  return apiFetch(endpoint);
}

function resolveContextLookupId(conversationId) {
  const convId = String(conversationId || '').trim();
  if (!convId) return '';
  const conversation = conversations[convId];
  const sdkSessionId = String(conversation?.sdkSessionId || conversation?.sdk_session_id || '').trim();
  return sdkSessionId || convId;
}

export async function loadModelCatalog() {
  return apiFetch('/api/models');
}

export async function loadModelVariantCatalog() {
  return apiFetch('/api/model-variants');
}

export async function refreshModelVariantCatalog() {
  return apiFetch('/api/model-variants/refresh', { method: 'POST' });
}

/**
 * Copilot's selection and its "Turn new models on automatically". A null
 * list leaves the selection alone (only the switch changes): an empty one is
 * refused, at least one variant stays on. `shownVariantIds` names the rows
 * the save could see: the relay turns only those on or off.
 */
export async function saveEnabledModelVariants(enabledVariantIds = [], { autoEnableNew = undefined, shownVariantIds = undefined } = {}) {
  const payload = {};
  if (enabledVariantIds !== null) {
    payload.enabledVariantIds = Array.isArray(enabledVariantIds)
      ? enabledVariantIds.map((value) => String(value || '').trim()).filter(Boolean)
      : [];
  }
  if (Array.isArray(shownVariantIds)) {
    payload.shownVariantIds = shownVariantIds.map((value) => String(value || '').trim()).filter(Boolean);
  }
  if (typeof autoEnableNew === 'boolean') payload.autoEnableNew = autoEnableNew;
  return apiFetch('/api/model-variants', {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

// Opening Select Models clears every provider's "New" tags and the menu dot;
// answers `{ ok, unseenNewModelCount }`.
export async function markModelsSeen() {
  return apiFetch('/api/model-variants/seen', { method: 'POST' });
}

// Settings › General › Models: the background check for new models. A failed
// read throws with the relay's reason, which the section shows.
export async function loadModelRefreshSettings() {
  return apiFetchOrThrow('/api/model-refresh-settings');
}

/** Any of `{ auto, intervalHours, excluded }`; a refused value throws with the relay's reason. */
export async function updateModelRefreshSettings(patch = {}) {
  const payload = {};
  if (typeof patch.auto === 'boolean') payload.auto = patch.auto;
  if (patch.intervalHours !== undefined) payload.intervalHours = Number(patch.intervalHours);
  if (Array.isArray(patch.excluded)) payload.excluded = patch.excluded.map((value) => String(value || '').trim()).filter(Boolean);
  return apiFetchOrThrow('/api/model-refresh-settings', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function loadConversations(options = {}) {
  const params = new URLSearchParams();
  const limit = Math.max(1, Math.trunc(Number(options.limit) || 0));
  if (limit) params.set('limit', String(limit));
  const beforeConversationId = String(options.beforeConversationId || options.beforeId || '').trim();
  if (beforeConversationId) params.set('beforeConversationId', beforeConversationId);
  const beforeUpdatedAt = String(options.beforeUpdatedAt || '').trim();
  if (beforeUpdatedAt) params.set('beforeUpdatedAt', beforeUpdatedAt);
  // 'true' lists live and archived chats, 'only' the archived ones.
  const archivedMode = String(options.archived || '').trim().toLowerCase();
  if (archivedMode === 'true' || archivedMode === 'only') params.set('archived', archivedMode);
  const query = params.toString();
  // A session's pipeline pill moved on the socket while this was asked: the store's stays (pipeline-active-pill.mjs).
  const asked = pipelineEdges.now();
  const answer = await apiFetch(`/api/conversations${query ? `?${query}` : ''}`);
  if (Array.isArray(answer?.conversations)) pipelineEdges.dropStale(answer.conversations, asked);
  return answer;
}

export async function loadConversation(id, options = {}) {
  const convId = String(id || '').trim();
  if (!convId) return null;
  const params = new URLSearchParams();
  const limit = Math.max(1, Math.trunc(Number(options.limit) || 0));
  if (limit) params.set('limit', String(limit));
  const beforeMessageId = String(options.beforeMessageId || options.before || '').trim();
  if (beforeMessageId) params.set('beforeMessageId', beforeMessageId);
  const beforeTimestamp = String(options.beforeTimestamp || '').trim();
  if (beforeTimestamp) params.set('beforeTimestamp', beforeTimestamp);
  const afterMessageId = String(options.afterMessageId || options.after || '').trim();
  if (afterMessageId) params.set('afterMessageId', afterMessageId);
  const afterTimestamp = String(options.afterTimestamp || '').trim();
  if (afterTimestamp) params.set('afterTimestamp', afterTimestamp);
  const aroundMessageId = String(options.aroundMessageId || '').trim();
  if (aroundMessageId) params.set('aroundMessageId', aroundMessageId);
  // The running turn's tool lines per agent this page shows ("Tool lines
  // shown"; 0 = no limit): the relay sends no more of them.
  params.set('activityCap', String(liveActivityCap()));
  // The live poll's finished replies it already holds (held-details.mjs).
  const heldDetails = String(options.heldDetails || '');
  if (heldDetails) params.set('heldDetails', heldDetails);
  const query = params.toString();
  // `onErrorResponse` tells a conversation the relay does not know (404) from a failed load.
  const onErrorResponse = typeof options.onErrorResponse === 'function' ? options.onErrorResponse : undefined;
  const asked = pipelineEdges.now();
  const picked = beginPreferenceAnswer();
  try {
    const answer = await apiFetch(`/api/conversation/${convId}${query ? `?${query}` : ''}`, onErrorResponse ? { onErrorResponse } : undefined);
    // A model, mode, effort or billing picked while this was asked wins over the answer.
    return answer ? withPreferencePicks(convId, pipelineEdges.dropStale(answer, asked), picked) : answer;
  } finally {
    endPreferenceAnswer(picked);
  }
}

export async function refreshConversationHistory(id, options = {}) {
  const convId = String(id || '').trim();
  if (!convId) return null;
  const params = new URLSearchParams();
  const limit = Math.max(1, Math.trunc(Number(options.limit) || 0));
  if (limit) params.set('limit', String(limit));
  const query = params.toString();
  const asked = pipelineEdges.now();
  const picked = beginPreferenceAnswer();
  try {
    const answer = await apiFetch(`/api/conversation/${convId}/refresh-history${query ? `?${query}` : ''}`, {
      method: 'POST',
      // A refusal the relay explains (refresh-in-progress): its error, status and code, for errorText.
      ...(typeof options.onRefused === 'function' ? {
        onErrorResponse: async (response) => {
          const payload = await response.json().catch(() => null);
          if (payload?.error) options.onRefused(refusalError(readableServerError(payload.error), response.status, payload));
        },
      } : {}),
    });
    return answer ? withPreferencePicks(convId, pipelineEdges.dropStale(answer, asked), picked) : answer;
  } finally {
    endPreferenceAnswer(picked);
  }
}

export async function searchMessages(options = {}) {
  const query = String(options.query || options.q || '').trim();
  if (!query) return null;
  const params = new URLSearchParams();
  params.set('q', query);
  const limit = Math.max(1, Math.trunc(Number(options.limit) || 0));
  if (limit) params.set('limit', String(limit));
  const offset = Math.max(0, Math.trunc(Number(options.offset) || 0));
  if (offset) params.set('offset', String(offset));
  // One conversation's messages only; without it the whole relay's.
  const conversationId = String(options.conversationId || '').trim();
  if (conversationId) params.set('conversationId', conversationId);
  return apiFetch(`/api/search/messages?${params.toString()}`);
}

// Raw fetch instead of apiFetch: a refused delete (the conversation is still
// working, or its session would not stop) must surface the server's reason.
// The long timeout covers stopping the session and deleting its CLI session.
// Archive and unarchive answer `{ ok }`, or `{ ok: false, message }` when the
// relay refuses (a chat still working on a reply is not archived). `body` of
// an archive: `{ asks: 'keep' | 'withdraw' }`, its unanswered cards (kept
// when not said).
export async function archiveConversation(id, body = {}) {
  const convId = String(id || '').trim();
  if (!convId) return null;
  return conversationActionRequest(`/api/conversation/${encodeURIComponent(convId)}/archive`, body);
}

export async function unarchiveConversation(id) {
  const convId = String(id || '').trim();
  if (!convId) return null;
  return conversationActionRequest(`/api/conversation/${encodeURIComponent(convId)}/unarchive`);
}

async function conversationActionRequest(url, body = {}) {
  if (!areNetworkRequestsEnabled()) return null;
  try {
    const response = await fetch(`${BASE}${url}`, {
      signal: requestTimeoutSignal(LONG_REQUEST_TIMEOUT_MS),
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(`${BASE}${url}`) },
      body: JSON.stringify(body && typeof body === 'object' ? body : {}),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) return { ...(payload || {}), ok: false, status: response.status };
    noteFetchSuccess();
    return payload || { ok: true };
  } catch (error) {
    noteFetchFailure(url, error);
    return null;
  }
}

// Session groups: every call answers the relay's `{ ok, ... }`, or
// `{ ok: false, status, error }` when it refuses, or null when offline.
async function groupRequest(url, method, body = null) {
  if (!areNetworkRequestsEnabled()) return null;
  try {
    const response = await fetch(`${BASE}${url}`, {
      signal: requestTimeoutSignal(LONG_REQUEST_TIMEOUT_MS),
      method,
      headers: { 'Content-Type': 'application/json', ...authHeaders(`${BASE}${url}`) },
      body: body === null ? undefined : JSON.stringify(body),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) return { ...(payload || {}), ok: false, status: response.status };
    noteFetchSuccess();
    return payload || { ok: true };
  } catch (error) {
    noteFetchFailure(url, error);
    return null;
  }
}

/** Every group of the relay: `{ ok, groups: [{ id, name, memberCount }] }`. */
export function listConversationGroups() {
  return groupRequest('/api/conversation-groups', 'GET');
}

export function createConversationGroup({ name = null, conversationIds = [] } = {}) {
  return groupRequest('/api/conversation-groups', 'POST', { name, conversationIds });
}

export function renameConversationGroup(groupId, name) {
  return groupRequest(`/api/conversation-groups/${encodeURIComponent(String(groupId || ''))}`, 'PATCH', { name });
}

export function moveConversationToGroup(conversationId, groupId) {
  return groupRequest(`/api/conversation/${encodeURIComponent(String(conversationId || ''))}/group`, 'PUT', { groupId });
}

/**
 * A conversation into a group at a place in its hand order: before
 * `beforeConversationId`, or at the end with null. `groupId: null` takes it
 * out of its group.
 */
export function placeConversationInGroup(conversationId, { groupId = null, beforeConversationId = null } = {}) {
  return groupRequest(`/api/conversation/${encodeURIComponent(String(conversationId || ''))}/group`, 'PUT', { groupId, beforeConversationId });
}

export function removeConversationFromGroup(conversationId) {
  return groupRequest(`/api/conversation/${encodeURIComponent(String(conversationId || ''))}/group`, 'DELETE');
}

export function dissolveConversationGroup(groupId) {
  return groupRequest(`/api/conversation-groups/${encodeURIComponent(String(groupId || ''))}`, 'DELETE');
}

export function archiveConversationGroup(groupId) {
  return groupRequest(`/api/conversation-groups/${encodeURIComponent(String(groupId || ''))}/archive`, 'POST', {});
}

export function stopConversationGroup(groupId) {
  return groupRequest(`/api/conversation-groups/${encodeURIComponent(String(groupId || ''))}/stop`, 'POST', { clientId: CLIENT_ID });
}

export async function deleteConversation(id) {
  const convId = String(id || '').trim();
  if (!convId || !areNetworkRequestsEnabled()) return null;
  const url = `/api/conversation/${encodeURIComponent(convId)}`;
  try {
    const response = await fetch(`${BASE}${url}`, {
      signal: requestTimeoutSignal(LONG_REQUEST_TIMEOUT_MS),
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders(`${BASE}${url}`),
      },
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) return { ...(payload || {}), ok: false, status: response.status };
    noteFetchSuccess();
    return payload || { ok: true };
  } catch (error) {
    noteFetchFailure(url, error);
    return null;
  }
}

// Keeps the relay's `error` text on a refusal (a turn still running), so the
// notice can say why.
async function shareVisibilityRequest(url, method, body = null) {
  if (!networkRequestsEnabled) return null;
  try {
    const response = await fetch(`${BASE}${url}`, {
      signal: requestTimeoutSignal(),
      method,
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders(`${BASE}${url}`),
      },
      body: body === null ? undefined : JSON.stringify(body),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      console.error('API error', response.status, url);
      return { ok: false, status: response.status, error: String(result?.error || '').trim() };
    }
    noteFetchSuccess();
    return result;
  } catch (error) {
    noteFetchFailure(url, error);
    return null;
  }
}

export async function updateMessageShareVisibility(conversationId, messageId, hiddenFromShares) {
  const convId = String(conversationId || '').trim();
  const msgId = String(messageId || '').trim();
  if (!convId || !msgId) return null;
  return shareVisibilityRequest(
    `/api/conversation/${encodeURIComponent(convId)}/message/${encodeURIComponent(msgId)}/share-visibility`,
    'PATCH',
    { hiddenFromShares: hiddenFromShares === true },
  );
}

// Every hidden message of the conversation visible to shared viewers again,
// except those of a turn still running (the answer's `skipped`).
export async function unhideAllMessagesFromShares(conversationId) {
  const convId = String(conversationId || '').trim();
  if (!convId) return null;
  return shareVisibilityRequest(`/api/conversation/${encodeURIComponent(convId)}/share-visibility/unhide-all`, 'POST');
}

// Pin or unpin one message. Unlike apiFetch this keeps the relay's `error`
// text on a refusal (the pin limit), so the notice can say why.
export async function updateMessagePin(conversationId, messageId, pinned) {
  const convId = String(conversationId || '').trim();
  const msgId = String(messageId || '').trim();
  if (!convId || !msgId || !networkRequestsEnabled) return null;
  const url = `/api/conversation/${encodeURIComponent(convId)}/message/${encodeURIComponent(msgId)}/pin`;
  try {
    const response = await fetch(`${BASE}${url}`, {
      signal: requestTimeoutSignal(),
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders(`${BASE}${url}`),
      },
      body: JSON.stringify({ pinned: pinned === true }),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      console.error('API error', response.status, url);
      return { ok: false, status: response.status, error: String(result?.error || '').trim() };
    }
    noteFetchSuccess();
    return result;
  } catch (error) {
    noteFetchFailure(url, error);
    return null;
  }
}

export async function updateConversationTitle(id, title) {
  const convId = String(id || '').trim();
  if (!convId) return null;
  return apiFetch(`/api/conversation/${convId}`, {
    method: 'PATCH',
    body: JSON.stringify({ title }),
  });
}

// The commit attribution a repo folder's Claude sessions use (null = the
// provider setting). Keyed by the workspace root path.
export async function loadWorkspaceRootAttribution(path) {
  const root = String(path || '').trim();
  if (!root) return null;
  return apiFetch(`/api/workspace-root/attribution?path=${encodeURIComponent(root)}`);
}

export async function updateWorkspaceRootAttribution(path, attributionMode) {
  const root = String(path || '').trim();
  if (!root) return null;
  return apiFetch('/api/workspace-root/attribution', {
    method: 'POST',
    body: JSON.stringify({ path: root, attributionMode: attributionMode || null }),
  });
}

// `keepalive` lets the request outlive the page (a save made while it closes).
export async function updateConversationPreferences(id, preferences = {}, { keepalive = false } = {}) {
  const convId = String(id || '').trim();
  if (!convId) return null;
  return apiFetch(`/api/conversation/${convId}/preferences`, {
    method: 'PATCH',
    body: JSON.stringify(preferences || {}),
    ...(keepalive ? { keepalive: true } : {}),
  });
}

export async function createConversationShareLink(id) {
  const convId = String(id || '').trim();
  if (!convId) return null;
  return apiFetch(`/api/conversation/${encodeURIComponent(convId)}/share`, {
    method: 'POST',
  });
}

// Share management (Settings → Shared conversations, the ︙ menu). These throw
// with the relay's reason, so the caller can say why an action failed.
export async function listConversationShares() {
  return apiFetchOrThrow('/api/shares');
}

export async function renewConversationShareLink(id) {
  const convId = String(id || '').trim();
  if (!convId) return null;
  return apiFetchOrThrow(`/api/conversation/${encodeURIComponent(convId)}/share/renew`, { method: 'POST' });
}

export async function stopSharingConversation(id) {
  const convId = String(id || '').trim();
  if (!convId) return null;
  return apiFetchOrThrow(`/api/conversation/${encodeURIComponent(convId)}/share`, { method: 'DELETE' });
}

export async function loadConversationShareOpens(id, { limit = 200 } = {}) {
  const convId = String(id || '').trim();
  if (!convId) return null;
  const pageSize = Math.max(1, Math.trunc(Number(limit) || 200));
  return apiFetchOrThrow(`/api/conversation/${encodeURIComponent(convId)}/share/opens?limit=${pageSize}`);
}

export async function updateShareSettings(settings = {}) {
  return apiFetchOrThrow('/api/settings/shares', {
    method: 'POST',
    body: JSON.stringify(settings || {}),
  });
}

export async function countStoredViewerIps() {
  return apiFetchOrThrow('/api/settings/shares/stored-viewer-ips');
}

export async function forgetStoredViewerIps() {
  return apiFetchOrThrow('/api/settings/shares/stored-viewer-ips', { method: 'DELETE' });
}

export async function loadSharePathPrivacySetting() {
  return apiFetchOrThrow('/api/settings/share-path-privacy');
}

export async function updateSharePathPrivacySetting(mode) {
  return apiFetchOrThrow('/api/settings/share-path-privacy', {
    method: 'POST',
    body: JSON.stringify({ mode }),
  });
}

export async function loadServerStatusEventPage({ before = null, limit = 40 } = {}) {
  const params = new URLSearchParams();
  const pageSize = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 40)));
  params.set('limit', String(pageSize));
  const beforeTimestamp = Number(before?.timestamp);
  const beforeId = String(before?.id || '').trim();
  if (Number.isFinite(beforeTimestamp) && beforeId) {
    params.set('beforeTimestamp', String(Math.trunc(beforeTimestamp)));
    params.set('beforeId', beforeId);
  }
  const payload = await apiFetch(`/api/status/events?${params.toString()}`);
  return {
    items: Array.isArray(payload?.items) ? payload.items : [],
    hasMore: payload?.hasMore === true,
    nextCursor: payload?.nextCursor || null,
  };
}

// The shared reader's source: the share link's route, or for "Preview as
// shared" the owner's preview route (cookie-authed, marked redactions).
function sharedReaderEndpoint(shareToken, suffix = '') {
  if (IS_SHARE_PREVIEW) return `${BASE}/api/conversation/${encodeURIComponent(SHARE_PREVIEW_CONVERSATION_ID)}/share-preview${suffix}`;
  const token = String(shareToken || '').trim().toLowerCase();
  return token ? `${BASE}/api/shared/${encodeURIComponent(token)}${suffix}` : '';
}

function sharedReaderHeaders(url) {
  return IS_SHARE_PREVIEW
    ? { 'Content-Type': 'application/json', ...authHeaders(url) }
    : { 'Content-Type': 'application/json' };
}

export async function loadSharedConversation(shareToken, options = {}) {
  const endpoint = sharedReaderEndpoint(shareToken);
  if (!endpoint) return { ok: false, status: 400, error: t('api.share.missingToken', 'Missing shared token') };
  const params = new URLSearchParams();
  const limit = Math.max(1, Math.trunc(Number(options.limit) || 0));
  if (limit) params.set('limit', String(limit));
  const beforeMessageId = String(options.beforeMessageId || options.before || '').trim();
  if (beforeMessageId) params.set('beforeMessageId', beforeMessageId);
  const beforeTimestamp = String(options.beforeTimestamp || '').trim();
  if (beforeTimestamp) params.set('beforeTimestamp', beforeTimestamp);
  const afterMessageId = String(options.afterMessageId || options.after || '').trim();
  if (afterMessageId) params.set('afterMessageId', afterMessageId);
  const afterTimestamp = String(options.afterTimestamp || '').trim();
  if (afterTimestamp) params.set('afterTimestamp', afterTimestamp);
  const aroundMessageId = String(options.aroundMessageId || '').trim();
  if (aroundMessageId) params.set('aroundMessageId', aroundMessageId);
  // The page's first fetch: the relay logs it as an open (polls are not).
  if (options.open === true) params.set('open', '1');
  const query = params.toString();
  try {
    const target = `${endpoint}${query ? `?${query}` : ''}`;
    const response = await fetch(target, {
      signal: requestTimeoutSignal(),
      headers: sharedReaderHeaders(target),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: payload?.error || t('api.share.failed', 'Shared conversation request failed ({status})', { status: response.status }),
      };
    }
    return {
      ok: true,
      status: response.status,
      ...(payload && typeof payload === 'object' ? payload : {}),
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      error: error?.message || t('api.networkError', 'Network error'),
    };
  }
}

/** One page of a sub-agent's record, as the shared view (or its preview) may read it. */
export async function loadSharedSubagentRecord(runId, { after = 0, limit = 500 } = {}) {
  const id = String(runId || '').trim();
  const endpoint = id ? sharedReaderEndpoint(SHARED_CONVERSATION_TOKEN, `/subagent/${encodeURIComponent(id)}`) : '';
  if (!endpoint) return null;
  try {
    const target = `${endpoint}?after=${Number(after) || 0}&limit=${Number(limit) || 500}`;
    const response = await fetch(target, {
      signal: requestTimeoutSignal(),
      headers: sharedReaderHeaders(target),
    });
    if (!response.ok) return null;
    return await response.json().catch(() => null);
  } catch {
    return null;
  }
}

export async function reportSharedViewerPresence(shareToken, viewerId) {
  const token = String(shareToken || '').trim().toLowerCase();
  const viewer = String(viewerId || '').trim();
  if (!token || !viewer) return { ok: false, status: 400, error: t('api.share.missingPresence', 'Missing shared presence payload') };
  try {
    const response = await fetch(`${BASE}/api/shared/${encodeURIComponent(token)}/presence`, {
      signal: requestTimeoutSignal(),
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ viewerId: viewer }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: payload?.error || t('api.share.presenceFailed', 'Shared presence request failed ({status})', { status: response.status }),
      };
    }
    return {
      ok: true,
      status: response.status,
      ...(payload && typeof payload === 'object' ? payload : {}),
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      error: error?.message || t('api.networkError', 'Network error'),
    };
  }
}

export async function updateConversationDraft(id, draft = {}) {
  const convId = String(id || '').trim();
  if (!convId) return null;
  try {
    const response = await fetch(`${BASE}/api/conversation/${convId}/draft`, {
      signal: requestTimeoutSignal(),
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders(`${BASE}/api/conversation/${convId}/draft`),
      },
      body: JSON.stringify(draft || {}),
    });
    const payload = await response.json().catch(() => null);
    if (response.ok) return payload;
    return {
      ok: false,
      status: response.status,
      ...(payload && typeof payload === 'object' ? payload : {}),
    };
  } catch (error) {
    console.error('Fetch error', error);
    return { ok: false, error: error?.message || t('api.networkError', 'Network error') };
  }
}

// Throws with the relay's reason, e.g. a compact refused because the chat's
// provider is switched off (apiFetchOrThrow).
export async function compactConversation(id) {
  const convId = String(id || '').trim();
  if (!convId) return null;
  return apiFetchOrThrow(`/api/conversation/${convId}/compact`, { method: 'POST' });
}

export async function killSessionWorker(sdkSessionId, body = {}) {
  const sessionId = String(sdkSessionId || '').trim();
  if (!sessionId) return null;
  return apiFetch(`/api/session-worker/${encodeURIComponent(sessionId)}/kill`, {
    method: 'POST',
    body: JSON.stringify(body || {}),
  });
}

// The three relay maintenance calls throw on failure (apiFetchOrThrow), so
// their callers can tell a refusal from a restart that cut the connection.
export async function requestRelayRestart(body = {}) {
  return apiFetchOrThrow('/api/relay/shutdown', {
    method: 'POST',
    body: JSON.stringify({
      reason: 'manual-restart',
      requestedBy: 'localhost-api',
      restart: true,
      ...(body || {}),
    }),
  });
}

export async function requestHostSuspend(body = {}) {
  return apiFetch('/api/host/suspend', {
    method: 'POST',
    body: JSON.stringify({
      reason: 'manual-suspend',
      requestedBy: 'localhost-api',
      ...(body || {}),
    }),
  });
}

export async function getHostSuspendState() {
  return apiFetch('/api/host/suspend');
}

export async function cancelHostSuspend(body = {}) {
  return apiFetch('/api/host/suspend/cancel', {
    method: 'POST',
    body: JSON.stringify({ requestedBy: 'localhost-api', ...(body || {}) }),
  });
}

export async function resumeUsageLimitPause(conversationId) {
  return apiFetch('/api/usage-limit/resume', {
    method: 'POST',
    body: JSON.stringify({ conversationId }),
  });
}

// Move a Claude chat between the subscription ("claude") and the saved API
// key ("claude-api"), from its next turn. `by: "usage-limit"` is the
// usage-limit note's button. `{ ok: true, ... }`, else `{ ok: false, error,
// code }` with the relay's reason (the key, the model, the cap).
export async function switchConversationBilling(conversationId, { to, by = 'user' } = {}) {
  let refusal = null;
  const result = await apiFetch(`/api/conversation/${encodeURIComponent(String(conversationId || ''))}/billing`, {
    method: 'POST',
    body: JSON.stringify({ to, by }),
    onErrorResponse: async (response) => {
      const payload = await response.json().catch(() => null);
      refusal = {
        ok: false,
        error: readableServerError(payload?.error) || t('api.answeredStatus', 'The relay answered {status}.', { status: response.status }),
        code: payload?.code || null,
      };
    },
  });
  return result || refusal || { ok: false, error: t('api.unreachable.dot', 'The relay could not be reached.'), code: null };
}

export async function cancelUsageLimitPause(conversationId) {
  return apiFetch('/api/usage-limit/cancel', {
    method: 'POST',
    body: JSON.stringify({ conversationId }),
  });
}

export async function cancelRelayRestart(body = {}) {
  return apiFetchOrThrow('/api/relay/shutdown/cancel', {
    method: 'POST',
    body: JSON.stringify({ requestedBy: 'localhost-api', ...(body || {}) }),
  });
}

// The queued restart's state, and the picture for a restart asked now: the
// sessions it would wait for, the messages it would hold, the background
// tasks and whether they survive (routes/relay-restart-routes.mjs).
export async function loadRelayRestartPreview(action = 'restart') {
  return apiFetchOrThrow(`/api/relay/shutdown?action=${encodeURIComponent(action)}`);
}

export async function keepWaitingForRelayRestart(body = {}) {
  return apiFetchOrThrow('/api/relay/shutdown/keep-waiting', {
    method: 'POST',
    body: JSON.stringify({ requestedBy: 'localhost-api', ...(body || {}) }),
  });
}

export async function loadRelayRestartMaxWaitSetting() {
  return apiFetch('/api/settings/relay-restart-max-wait');
}

export async function updateRelayRestartMaxWaitSetting(maxWaitMinutes) {
  return apiFetchOrThrow('/api/settings/relay-restart-max-wait', {
    method: 'POST',
    body: JSON.stringify({ maxWaitMinutes: Number(maxWaitMinutes) }),
  });
}

export async function requestQueueEmpty(body = {}) {
  return apiFetchOrThrow('/api/queue/empty', {
    method: 'POST',
    body: JSON.stringify({
      reason: 'manual-empty-queue',
      requestedBy: 'localhost-api',
      ...(body || {}),
    }),
  });
}

// Null on any failure, like apiFetch. A send the relay refused for a reason
// the user can act on (a 409 such as "this conversation's model is no longer
// available") hands that reason to onRefused first, so the composer can say
// it instead of "could not be sent". A replayed send that already landed
// (DUPLICATE_MESSAGE_ID) is not a refusal. The send is recorded, with the
// row the page draws for it, for an open of its conversation
// (own-sends-since-open.mjs); one the relay said no to leaves it.
export async function sendMessage(body, { onRefused } = {}) {
  let refused = false;
  let stored = '';
  noteOwnSend(body?.conversationId, {
    id: body?.messageId, role: 'user', text: body?.text, model: body?.model, mode: body?.relayMode, timestamp: new Date().toISOString(), attachments: body?.attachments || [],
  });
  try {
    const answer = await apiFetch('/api/message', {
      method: 'POST',
      body: JSON.stringify(body),
      onErrorResponse: async (response) => {
        const payload = response.status === 409 ? await response.json().catch(() => null) : null;
        const duplicate = payload?.code === 'DUPLICATE_MESSAGE_ID';
        // A gateway's 502 or 504, or a timeout, is no answer of the relay: the message may be stored.
        refused = response.status >= 400 && response.status < 500 && response.status !== 408 && !duplicate;
        if (response.status !== 409 || typeof onRefused !== 'function') return;
        const reason = readableServerError(payload?.error);
        if (reason && !duplicate) onRefused(errorText({ code: payload?.code, message: reason }), payload);
      },
    });
    // The same text was sent just now: this id is not stored.
    if (answer?.duplicate) refused = true;
    else stored = answer?.timestamp || '';
    return answer;
  } finally {
    settleOwnSend(body?.messageId, { refused, timestamp: stored });
  }
}

// Raw fetch instead of apiFetch: a rejected bootstrap (bad CWD, unavailable
// model) must surface the server's error message so the New Chat modal can
// show it and keep the user's selection editable.
export async function bootstrapConversationSession(body = {}) {
  if (!areNetworkRequestsEnabled()) return null;
  const response = await fetch(`${BASE}/api/conversation/bootstrap`, {
    signal: requestTimeoutSignal(LONG_REQUEST_TIMEOUT_MS),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders(`${BASE}/api/conversation/bootstrap`),
    },
    body: JSON.stringify(body || {}),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const message = String(payload?.error || '').trim();
    const error = new Error(message || t('api.newSession.failed', 'Could not start a new conversation session (HTTP {status}).', { status: response.status }));
    // The conversation may already be committed (worker prestart failed after
    // it was created); the caller needs the payload to open it instead of
    // leaving an unreachable row behind.
    error.status = response.status;
    error.payload = payload || null;
    error.code = typeof payload?.code === 'string' && payload.code ? payload.code : null;
    throw error;
  }
  return payload;
}

export async function cancelConversationTurn(conversationId, body = {}) {
  const convId = String(conversationId || '').trim();
  if (!convId) return null;
  return apiFetch(`/api/conversation/${encodeURIComponent(convId)}/cancel-turn`, {
    method: 'POST',
    body: JSON.stringify(body || {}),
  });
}

export async function cancelQueuedConversationTurn(conversationId, body = {}) {
  const convId = String(conversationId || '').trim();
  if (!convId) return null;
  return apiFetch(`/api/conversation/${encodeURIComponent(convId)}/cancel-queued-turn`, {
    method: 'POST',
    body: JSON.stringify(body || {}),
  });
}

export async function cancelSubagentRun(conversationId, subagentRunId, body = {}) {
  const convId = String(conversationId || '').trim();
  const runId = String(subagentRunId || '').trim();
  if (!convId || !runId) return null;
  return apiFetch(`/api/conversation/${encodeURIComponent(convId)}/subagent/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST',
    body: JSON.stringify(body || {}),
  });
}

export async function loadRelayQuestions(status = 'pending') {
  return apiFetch(`/api/relay-questions?status=${encodeURIComponent(status)}`);
}

export async function loadRelayQuestion(questionId) {
  const id = String(questionId || '').trim();
  if (!id) return null;
  return apiFetch(`/api/relay-question/${encodeURIComponent(id)}`);
}

// `onErrorResponse` reads the relay's refusal (why, and a card's choices).
export async function answerRelayQuestion(questionId, answer, sdkSessionId = null, { onErrorResponse } = {}) {
  const id = String(questionId || '').trim();
  if (!id) return null;
  const sessionId = String(sdkSessionId || '').trim();
  return apiFetch(`/api/relay-question/${encodeURIComponent(id)}/answer`, {
    method: 'POST',
    body: JSON.stringify({ answer, sdk_session_id: sessionId || undefined }),
    onErrorResponse,
  });
}

export async function answerRelayQuestionStructured(questionId, structuredAnswer, sdkSessionId = null) {
  const id = String(questionId || '').trim();
  if (!id) return { ok: false, error: t('api.question.missingId', 'Missing question id') };
  const sessionId = String(sdkSessionId || '').trim();
  try {
    const response = await fetch(`${BASE}/api/relay-question/${encodeURIComponent(id)}/answer`, {
      signal: requestTimeoutSignal(),
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(`${BASE}/api/relay-question/${encodeURIComponent(id)}/answer`) },
      body: JSON.stringify({ structuredAnswer, sdk_session_id: sessionId || undefined }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      return { ok: false, error: data?.error || t('api.requestFailedStatus', 'Request failed ({status})', { status: response.status }), fields: data?.fields || null };
    }
    return { ok: true, question: data?.question || null };
  } catch (error) {
    return { ok: false, error: error?.message || t('api.networkError', 'Network error') };
  }
}

export async function loadRelayBoards(status = 'pending', conversationId = '') {
  const conversation = String(conversationId || '').trim();
  return apiFetch(`/api/relay-boards?status=${encodeURIComponent(status)}${conversation ? `&conversationId=${encodeURIComponent(conversation)}` : ''}`);
}

export async function loadRelayBoard(boardId) {
  const id = String(boardId || '').trim();
  if (!id) return null;
  return apiFetch(`/api/relay-board/${encodeURIComponent(id)}`);
}

export async function submitRelayBoardAction(boardId, actionId, { onErrorResponse } = {}) {
  const id = String(boardId || '').trim();
  const action = String(actionId || '').trim();
  if (!id || !action) return null;
  return apiFetch(`/api/relay-board/${encodeURIComponent(id)}/action`, {
    method: 'POST',
    body: JSON.stringify({ actionId: action }),
    onErrorResponse,
  });
}

export async function uploadAttachment(item) {
  if (!item?.file) return null;
  const response = await fetch(`${BASE}/api/upload`, {
    signal: requestTimeoutSignal(LONG_REQUEST_TIMEOUT_MS),
    method: 'POST',
    headers: {
      ...authHeaders(`${BASE}/api/upload`),
      'X-File-Name': encodeURIComponent(String(item.name || item.file.name || 'upload')),
      'X-File-Type': String(item.type || item.file.type || 'application/octet-stream'),
    },
    body: item.file,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(text || t('api.upload.failed', 'Upload failed ({status})', { status: response.status }));
  }
  return response.json();
}

// A POST whose failure message matters: unlike apiFetch it throws with the
// relay's `error` text, so the explorer can show "That name is already taken"
// instead of a bare failure.
export async function apiMutate(url, body = {}) {
  if (!networkRequestsEnabled) throw new Error(t('api.paused', 'Network requests are paused'));
  let response;
  try {
    response = await fetch(`${BASE}${url}`, {
      signal: requestTimeoutSignal(),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders(`${BASE}${url}`),
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    noteFetchFailure(url, error);
    throw new Error(t('api.unreachable.plain', 'The relay could not be reached'));
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw refusalError(String(payload?.error || '').trim() || t('api.requestFailedStatus', 'Request failed ({status})', { status: response.status }), response.status, payload);
  noteFetchSuccess();
  return payload;
}

// The explorer's edits. `root` is the explorer root the path belongs to:
// 'workspace' paths are relative to the conversation's root, everything else
// ('drives', 'session') is an absolute path checked like a drives listing.
function explorerMutationRoute(root, operation) {
  return root === 'workspace' ? `/api/repo/${operation}` : `/api/drives/${operation}`;
}

function explorerScope(root, conversationId) {
  const convId = String(conversationId || '').trim();
  return root === 'workspace' && convId ? { conversationId: convId } : {};
}

export function createExplorerFolder({ root, path: parentPath, name, conversationId = null }) {
  return apiMutate(explorerMutationRoute(root, 'mkdir'), { path: String(parentPath || ''), name, ...explorerScope(root, conversationId) });
}

export function renameExplorerEntry({ root, path: entryPath, newName, conversationId = null }) {
  return apiMutate(explorerMutationRoute(root, 'rename'), { path: String(entryPath || ''), newName, ...explorerScope(root, conversationId) });
}

export function deleteExplorerEntry({ root, path: entryPath, conversationId = null, dryRun = false }) {
  return apiMutate(explorerMutationRoute(root, 'delete'), { path: String(entryPath || ''), dryRun: dryRun === true, ...explorerScope(root, conversationId) });
}

/**
 * Upload one file into a folder of the explorer. Answers the relay's JSON
 * with `status` added; a refusal does not throw, so the caller can tell
 * `exists` (ask to replace) from `directory` and other errors. Only a
 * relay that cannot be reached throws.
 */
export async function uploadExplorerFile({ root, path: parentPath, file, name = '', overwrite = false, conversationId = null }) {
  if (!networkRequestsEnabled) throw new Error(t('api.paused', 'Network requests are paused'));
  const params = new URLSearchParams({ path: String(parentPath || ''), name: String(name || file?.name || '') });
  if (overwrite) params.set('overwrite', '1');
  const scope = explorerScope(root, conversationId);
  if (scope.conversationId) params.set('conversationId', scope.conversationId);
  const url = `${explorerMutationRoute(root, 'upload')}?${params.toString()}`;
  let response;
  try {
    response = await fetch(`${BASE}${url}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', ...authHeaders(`${BASE}${url}`) },
      body: file,
    });
  } catch (error) {
    noteFetchFailure(url, error);
    throw new Error(t('api.unreachable.plain', 'The relay could not be reached'));
  }
  const payload = await response.json().catch(() => null);
  noteFetchSuccess();
  return { ...(payload && typeof payload === 'object' ? payload : {}), status: response.status, ok: response.ok && payload?.ok === true };
}

export async function loadRepoTree(includeHidden = false, includeHeavy = false, conversationId = null) {
  const params = new URLSearchParams({
    includeHidden: includeHidden ? '1' : '0',
    includeHeavy: includeHeavy ? '1' : '0',
  });
  const convId = String(conversationId || '').trim();
  if (convId) params.set('conversationId', convId);
  return apiFetch(`/api/repo/tree?${params.toString()}`);
}

export async function loadRepoChildren(pathValue = '', includeHidden = false, includeHeavy = false, conversationId = null) {
  const params = new URLSearchParams({
    path: String(pathValue || '').trim(),
    includeHidden: includeHidden ? '1' : '0',
    includeHeavy: includeHeavy ? '1' : '0',
  });
  const convId = String(conversationId || '').trim();
  if (convId) params.set('conversationId', convId);
  return apiFetch(`/api/repo/list?${params.toString()}`);
}

export async function loadDrivesRoots() {
  return apiFetch('/api/drives/roots');
}

export async function loadDriveChildren(pathValue, includeHidden = false) {
  const path = String(pathValue || '').trim();
  if (!path) return null;
  return apiFetch(`/api/drives/list?path=${encodeURIComponent(path)}&includeHidden=${includeHidden ? '1' : '0'}`);
}

// Distinct from loadDriveChildren: the session root may not exist on disk yet,
// and its listing is augmented with the transcript that lives one level up.
export async function loadSessionRootTree(pathValue, includeHidden = false) {
  const path = String(pathValue || '').trim();
  if (!path) return null;
  return apiFetch(`/api/session-root/list?path=${encodeURIComponent(path)}&includeHidden=${includeHidden ? '1' : '0'}`);
}

/**
 * The text a failed file preview shows: what failed, why (the relay's own
 * reason, or that it did not answer) and the HTTP status when one came.
 * `label` names what failed ("file preview", "drive file preview").
 */
export function filePreviewFailureText(label, error) {
  const cause = readableServerError(error?.message || '');
  const status = Number(error?.status) || 0;
  const shownCause = cause || t('api.preview.noReason', 'no reason given');
  if (status && !cause.includes(`HTTP ${status}`)) return t('api.preview.failedStatus', 'Failed to load {label}: {cause} (HTTP {status})', { label, cause: shownCause, status });
  return t('api.preview.failed', 'Failed to load {label}: {cause}', { label, cause: shownCause });
}

/**
 * A file preview, or `{ error, status }` when the relay refused it or could
 * not be reached (status 0): the error is filePreviewFailureText's. Null
 * while networking is paused.
 */
async function loadFilePreview(url, label) {
  try {
    return await apiFetchOrThrow(url);
  } catch (error) {
    return { error: filePreviewFailureText(label, error), status: Number(error?.status) || 0 };
  }
}

export async function loadWorkspaceFilePreview(pathValue, conversationId = null) {
  const path = String(pathValue || '').trim();
  if (!path) return null;
  const encodedPath = path.split('/').map((segment) => encodeURIComponent(segment)).join('/');
  const convId = String(conversationId || '').trim();
  const suffix = convId ? `?conversationId=${encodeURIComponent(convId)}` : '';
  return loadFilePreview(`/api/files-preview/${encodedPath}${suffix}`, t('api.preview.file', 'file preview'));
}

export async function loadGitStatus(conversationId = null) {
  const params = new URLSearchParams();
  const convId = String(conversationId || '').trim();
  if (convId) params.set('conversationId', convId);
  const suffix = params.toString();
  return apiFetch(`/api/git/status${suffix ? `?${suffix}` : ''}`);
}

export async function loadGitDiff(pathValue, { conversationId = null, untracked = false } = {}) {
  const path = String(pathValue || '').trim();
  if (!path) return null;
  const params = new URLSearchParams();
  params.set('path', path);
  if (untracked) params.set('untracked', '1');
  const convId = String(conversationId || '').trim();
  if (convId) params.set('conversationId', convId);
  return apiFetch(`/api/git/diff?${params.toString()}`);
}

export async function requestGitPull(conversationId = null) {
  const params = new URLSearchParams();
  const convId = String(conversationId || '').trim();
  if (convId) params.set('conversationId', convId);
  const suffix = params.toString();
  const target = `${BASE}/api/git/pull${suffix ? `?${suffix}` : ''}`;
  const response = await fetch(target, {
    signal: requestTimeoutSignal(LONG_REQUEST_TIMEOUT_MS),
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(target) },
  }).catch(() => null);
  if (!response) return { ok: false, error: t('api.networkError', 'Network error') };
  const payload = await response.json().catch(() => null);
  if (!response.ok) return { ok: false, error: payload?.error || t('api.pull.failed', 'Pull failed ({status})', { status: response.status }) };
  return payload || { ok: false, error: t('api.pull.empty', 'Empty response') };
}

export async function loadDriveFilePreview(pathValue) {
  const path = String(pathValue || '').trim();
  if (!path) return null;
  return loadFilePreview(`/api/drives/files-preview?path=${encodeURIComponent(path)}`, t('api.preview.driveFile', 'drive file preview'));
}

let contextUsageRefreshTimer = null;
let contextUsageRefreshSeq = 0;

export function scheduleContextUsageRefresh(conversationId, delayMs = 0) {
  if (contextUsageRefreshTimer) {
    clearTimeout(contextUsageRefreshTimer);
    contextUsageRefreshTimer = null;
  }

  const convId = String(conversationId || '').trim();
  if (!convId) {
    contextUsageRefreshSeq += 1;
    applyContextUsageBar(null);
    return;
  }

  const seq = ++contextUsageRefreshSeq;
  const waitMs = Math.max(0, Number(delayMs) || 0);
  contextUsageRefreshTimer = setTimeout(() => {
    contextUsageRefreshTimer = null;
    void refreshContextUsageBar(convId, seq);
  }, waitMs);
}

export async function refreshContextUsageBar(conversationId, requestSeq = ++contextUsageRefreshSeq) {
  const convId = String(conversationId || '').trim();
  if (!convId) {
    applyContextUsageBar(null);
    return;
  }
  const lookupId = resolveContextLookupId(convId) || convId;
  // Callers fire this without awaiting, so a rejection here would surface as an
  // unhandled rejection. A miss is routine (a conversation with no turns yet):
  // leave the bar as-is rather than blanking it.
  let payload = null;
  try {
    payload = await apiFetch(`/api/context/${encodeURIComponent(lookupId)}`);
  } catch {
    return;
  }
  if (!payload) return;
  if (requestSeq !== contextUsageRefreshSeq) return;
  if (String(currentConvId || '').trim() !== convId) return;
  applyContextUsageBar(readContextUsageRatio(payload));
}
