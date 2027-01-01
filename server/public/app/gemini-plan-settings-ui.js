// Settings → Providers → Gemini → "Google AI plan (agy)": Gemini chats on the
// user's own Google AI plan, through Google's `agy` CLI on the relay host.
// The section shows whether agy is found and verified (version and checksum
// on the relay's allow-list), links Google's own install page, and runs the
// sign-in from any device: the relay starts `agy acp --login`, this page shows
// Google's link, the user signs in on that device and pastes the code (or the
// address the browser landed on) back here. The code goes to the relay once;
// the page keeps no copy, and the relay never sends it back.
//
// The tab's other section, the Gemini API key, is a separate provider with
// its own module (gemini-api-settings-ui.js, `#gemini-api-section`).

import {
  checkGeminiPlanSignIn,
  geminiPlanLoginStep,
  loadGeminiPlanLoginState,
  loadGeminiPlanSettings,
  updateGeminiPlanSettings,
} from './api-client.js';
import { SETTINGS_TAB_SHOWN_EVENT } from './settings-tabs.js';
import { updateProviderReadinessInputs } from './provider-readiness.mjs';
import { showTransientRelayNotice } from './store.js';
import { t } from './i18n-core.mjs';

// common.sep.*: a language sets its own list, clause and label punctuation
// ('{a}、{b}'); the English stays RC3's ', ', '; ' and ': '.
const sepList = (items) => (items.length ? items.map((item) => String(item ?? '')).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })) : '');

// The only hosts this section links for installing agy: Google's install page
// and the official release page (fake installers have carried malware).
export const GEMINI_PLAN_INSTALL_HOSTS = Object.freeze(['antigravity.google', 'github.com']);
const RELEASES_PATH = '/google-antigravity/';
// The only sign-in link the section opens.
const GOOGLE_SIGN_IN_HOST = 'accounts.google.com';
export const GEMINI_PLAN_LOGIN_POLL_MS = 2_000;

const ACTIVE_FLOW_STATES = new Set(['starting', 'awaiting_code', 'exchanging']);

let state = null;
let busy = false;
let pollTimer = null;
let controlsBound = false;
const listeners = new Set();

function element(id) {
  return typeof document === 'undefined' ? null : document.getElementById(id);
}

/** An https link on one of `hosts`, else ''. */
export function safeLink(url, hosts, pathPrefix = '') {
  try {
    const parsed = new URL(String(url || ''));
    if (parsed.protocol !== 'https:' || !hosts.includes(parsed.hostname)) return '';
    if (parsed.hostname === 'github.com' && !parsed.pathname.startsWith(pathPrefix || RELEASES_PATH)) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

/** The Google sign-in link the relay passed on, or '' for anything else. */
export function safeGoogleSignInLink(url) {
  return safeLink(url, [GOOGLE_SIGN_IN_HOST]);
}

/** The binary line: `{ text, state }`. */
export function geminiPlanAgyStatus(agy = {}) {
  const supported = Array.isArray(agy?.supported) && agy.supported.length ? sepList(agy.supported) : '';
  const withSupported = (text) => (supported ? t('providers.geminiPlan.withSupported', '{text} Supported: {versions}.', { text, versions: supported }) : text);
  switch (agy?.state) {
    case 'ok': {
      const found = agy.path
        ? t('providers.geminiPlan.agyFoundAt', 'agy {version} found at {path} and verified.', { version: agy.version || '', path: agy.path })
        : t('providers.geminiPlan.agyFound', 'agy {version} found and verified.', { version: agy.version || '' });
      const text = agy.pinned ? t('providers.geminiPlan.foundPinned', '{found} Runs from the read-only pinned copy.', { found }) : found;
      return { text: text.replace(/\s+/g, ' ').trim(), state: 'active' };
    }
    case 'unsupported':
      return { text: withSupported(agy.message || t('providers.geminiPlan.agyUnsupported', 'This agy version is not supported.')), state: 'error' };
    case 'hash':
    case 'writable':
    case 'not_executable':
      return { text: agy.message || t('providers.geminiPlan.agyRefused', 'agy was found but refused.'), state: 'error' };
    case 'cpu_unsupported':
      return { text: agy.message || t('providers.geminiPlan.agyCpuUnsupported', 'agy was found, but it does not run on this processor (it needs CPU instructions this host lacks).'), state: 'error' };
    default:
      return { text: withSupported(t('providers.geminiPlan.agyMissing', 'agy is not installed on the relay host. Install it with Google\'s installer, then check again.')), state: 'unconfigured' };
  }
}

/** The sign-in line: `{ text, state }`. */
export function geminiPlanLoginStatus(settings = {}) {
  if (settings?.agy?.state !== 'ok') return { text: t('providers.geminiPlan.loginNeedsAgy', 'Sign-in needs a verified agy.'), state: 'unconfigured' };
  switch (settings?.login?.state) {
    case 'signed_in':
      return { text: t('providers.geminiPlan.loginSignedIn', 'Signed in to Google. agy keeps the login in its own store on the relay host; OAR never reads it.'), state: 'active' };
    case 'signed_out':
      return { text: t('providers.geminiPlan.loginSignedOut', 'Not signed in. Sign in to use Gemini on your Google AI plan.'), state: 'saved' };
    default:
      return { text: t('providers.geminiPlan.loginUnchecked', 'Sign-in not checked yet.'), state: 'unconfigured' };
  }
}

/**
 * What the sign-in box shows for the flow's state: `{ open, link, canSend,
 * canRetry, poll, text }`.
 */
export function geminiPlanLoginView(flow = {}) {
  const current = String(flow?.state || 'idle');
  const link = current === 'awaiting_code' ? safeGoogleSignInLink(flow?.url) : '';
  const view = { open: ACTIVE_FLOW_STATES.has(current) || current === 'error', link, canSend: Boolean(link), canRetry: false, poll: ACTIVE_FLOW_STATES.has(current), text: '' };
  switch (current) {
    case 'starting':
      view.text = t('providers.geminiPlan.flowStarting', 'Starting the sign-in…');
      break;
    case 'awaiting_code':
      view.text = link
        ? t('providers.geminiPlan.flowAwaitingCode', 'Open the link, sign in with Google, then paste the code it shows, or the whole address your browser landed on.')
        : t('providers.geminiPlan.flowForeignLink', 'agy offered a sign-in link that is not Google\'s; it is not shown. Get a new link.');
      view.canRetry = true;
      break;
    case 'exchanging':
      view.text = t('providers.geminiPlan.flowExchanging', 'Code sent. Waiting for agy to finish the sign-in…');
      break;
    case 'error':
      view.text = t('providers.geminiPlan.flowError', 'The sign-in did not finish: {error}', { error: flow?.error || t('common.error.unknown', 'unknown error') });
      view.canRetry = true;
      break;
    default:
  }
  return view;
}

/** The New Chat entry and the picker go by this: on, and agy verified. */
export function geminiPlanPickable(settings) {
  return settings?.enabled === true && settings?.agy?.state === 'ok';
}

export function geminiPlanSettingsState() {
  return state;
}

/** Called with the section's state whenever it changes (New Chat listens). */
export function onGeminiPlanSettingsChange(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setText(id, value, dataState = null) {
  const node = element(id);
  if (!node) return;
  node.textContent = value;
  if (dataState) node.dataset.state = dataState;
}

function renderInstall(settings) {
  const box = element('gemini-plan-install');
  if (!box) return;
  const install = settings?.install || {};
  const docs = safeLink(install.docsUrl, GEMINI_PLAN_INSTALL_HOSTS);
  const releases = safeLink(install.releasesUrl, GEMINI_PLAN_INSTALL_HOSTS);
  box.hidden = settings?.agy?.state === 'ok' || (!docs && !releases);
  const docsLink = element('gemini-plan-install-docs');
  if (docsLink) { docsLink.href = docs || '#'; docsLink.hidden = !docs; }
  const releasesLink = element('gemini-plan-install-releases');
  if (releasesLink) { releasesLink.href = releases || '#'; releasesLink.hidden = !releases; }
  const windows = /win/i.test(String(globalThis.navigator?.platform || ''));
  setText('gemini-plan-install-command', String((windows ? install.commands?.windows : install.commands?.posix) || ''));
}

function renderFlow(flow) {
  const view = geminiPlanLoginView(flow);
  const box = element('gemini-plan-login-flow');
  if (box) box.hidden = !view.open;
  const link = element('gemini-plan-login-link');
  if (link) {
    link.href = view.link || '#';
    link.hidden = !view.link;
  }
  setText('gemini-plan-login-flow-status', view.text);
  const send = element('gemini-plan-login-send-btn');
  if (send) send.disabled = busy || !view.canSend;
  const code = element('gemini-plan-login-code');
  if (code) code.disabled = busy || !view.canSend;
  const retry = element('gemini-plan-login-new-link-btn');
  if (retry) retry.hidden = !view.canRetry;
  if (view.poll) startPolling();
  else stopPolling();
  return view;
}

/** Draws the section from the relay's payload; returns the kept state. */
export function applyGeminiPlanSettingsState(settings) {
  if (!settings || typeof settings !== 'object') return state;
  state = settings;
  updateProviderReadinessInputs({ geminiPlan: settings });
  for (const listener of listeners) {
    try { listener(state); } catch {}
  }
  if (typeof document === 'undefined') return state;
  bindControls();
  const toggle = element('gemini-plan-enabled-toggle');
  if (toggle) { toggle.checked = settings.enabled === true; toggle.disabled = busy; }
  const pin = element('gemini-plan-pin-copy-toggle');
  if (pin) { pin.checked = settings.pinCopy === true; pin.disabled = busy; }
  const pathInput = element('gemini-plan-agy-path-input');
  if (pathInput && document.activeElement !== pathInput) pathInput.value = String(settings.agyPath || '');
  const agy = geminiPlanAgyStatus(settings.agy);
  setText('gemini-plan-agy-status', agy.text, agy.state);
  renderInstall(settings);
  const login = geminiPlanLoginStatus(settings);
  setText('gemini-plan-login-status', login.text, login.state);
  const agyOk = settings?.agy?.state === 'ok';
  const signedIn = settings?.login?.state === 'signed_in';
  const flowOpen = geminiPlanLoginView(settings?.login?.flow).open;
  const signIn = element('gemini-plan-signin-btn');
  if (signIn) { signIn.hidden = signedIn || flowOpen; signIn.disabled = busy || !agyOk; }
  const signOut = element('gemini-plan-signout-btn');
  if (signOut) { signOut.hidden = !signedIn; signOut.disabled = busy; }
  const check = element('gemini-plan-check-btn');
  if (check) check.disabled = busy || !agyOk;
  renderFlow(settings?.login?.flow);
  window.syncAutoModelAvailability?.();
  return state;
}

export async function refreshGeminiPlanSettingsState({ probe = false } = {}) {
  const settings = await loadGeminiPlanSettings({ probe });
  if (!settings) return null;
  return applyGeminiPlanSettingsState(settings);
}

/** Settings opened: the payload with the (cached) sign-in check. */
export async function refreshGeminiPlanSection() {
  const settings = await refreshGeminiPlanSettingsState({ probe: true });
  if (!settings) setText('gemini-plan-agy-status', t('providers.geminiPlan.loadFailed', 'Unable to load the Google AI plan settings.'), 'error');
}

async function run(action, { failure, success = '' } = {}) {
  if (busy) return null;
  busy = true;
  if (state) applyGeminiPlanSettingsState(state);
  try {
    const result = await action();
    if (success) showTransientRelayNotice(success, 4000);
    return result;
  } catch (error) {
    // The relay's message names no code and no token.
    showTransientRelayNotice(error?.message || failure, 8000);
    return null;
  } finally {
    busy = false;
    await refreshGeminiPlanSettingsState().catch(() => null);
  }
}

export async function toggleGeminiPlanProvider(enabled) {
  await run(() => updateGeminiPlanSettings({ enabled: enabled === true }), {
    failure: t('providers.geminiPlan.toggleFailed', 'Failed to switch the Google AI plan.'),
    success: enabled ? t('providers.geminiPlan.switchedOn', 'Gemini on the Google AI plan switched on.') : t('providers.geminiPlan.switchedOff', 'Gemini on the Google AI plan switched off.'),
  });
}

export async function saveGeminiPlanSettings() {
  const agyPath = String(element('gemini-plan-agy-path-input')?.value || '').trim();
  const pinCopy = element('gemini-plan-pin-copy-toggle')?.checked === true;
  await run(() => updateGeminiPlanSettings({ agyPath, pinCopy }), {
    failure: t('providers.geminiPlan.saveFailed', 'Failed to save the Google AI plan settings.'),
    success: t('providers.geminiPlan.saved', 'Google AI plan settings saved.'),
  });
}

export async function checkGeminiPlanSignInNow() {
  await run(() => checkGeminiPlanSignIn(), { failure: t('providers.geminiPlan.checkFailed', 'Failed to check the Google sign-in.') });
}

export async function startGeminiPlanSignIn() {
  const code = element('gemini-plan-login-code');
  if (code) code.value = '';
  await run(() => geminiPlanLoginStep('start'), { failure: t('providers.geminiPlan.startFailed', 'The sign-in could not be started.') });
}

export async function sendGeminiPlanSignInCode() {
  const field = element('gemini-plan-login-code');
  const code = String(field?.value || '').trim();
  if (!code) {
    field?.focus?.();
    return;
  }
  // The field is cleared at once: the page keeps no copy of the code.
  if (field) field.value = '';
  await run(() => geminiPlanLoginStep('code', code), { failure: t('providers.geminiPlan.codeRejected', 'The code was not accepted.') });
}

export async function cancelGeminiPlanSignIn() {
  const field = element('gemini-plan-login-code');
  if (field) field.value = '';
  await run(() => geminiPlanLoginStep('cancel'), { failure: t('providers.geminiPlan.cancelFailed', 'The sign-in could not be cancelled.') });
}

export async function signOutGeminiPlan() {
  if (!confirm(t('providers.geminiPlan.signOutConfirm', 'Sign agy out of Google on the relay host?'))) return;
  await run(() => geminiPlanLoginStep('logout'), { failure: t('providers.geminiPlan.signOutFailed', 'Sign-out failed.'), success: t('providers.geminiPlan.signedOut', 'Signed out of Google.') });
}

async function pollLogin() {
  pollTimer = null;
  const answer = await loadGeminiPlanLoginState().catch(() => null);
  const flow = answer?.login || null;
  if (!flow || !state) return;
  const wasActive = ACTIVE_FLOW_STATES.has(String(state?.login?.flow?.state || ''));
  state = { ...state, login: { ...(state.login || {}), flow } };
  // The flow ended: the whole payload again (signed in, or why not).
  if (wasActive && !ACTIVE_FLOW_STATES.has(String(flow.state || ''))) {
    await refreshGeminiPlanSettingsState().catch(() => null);
    return;
  }
  renderFlow(flow);
}

function startPolling() {
  if (pollTimer || typeof setTimeout !== 'function') return;
  pollTimer = setTimeout(() => { void pollLogin(); }, GEMINI_PLAN_LOGIN_POLL_MS);
}

function stopPolling() {
  if (!pollTimer) return;
  clearTimeout(pollTimer);
  pollTimer = null;
}

/** Settings closed: no more polling, and no code left in the field. */
export function closeGeminiPlanSection() {
  stopPolling();
  const field = element('gemini-plan-login-code');
  if (field) field.value = '';
}

function bindControls() {
  if (controlsBound || typeof document === 'undefined') return;
  const on = (id, event, handler) => element(id)?.addEventListener(event, handler);
  if (!element('gemini-plan-enabled-toggle')) return;
  controlsBound = true;
  on('gemini-plan-enabled-toggle', 'change', (event) => { void toggleGeminiPlanProvider(event.target.checked); });
  on('gemini-plan-save-btn', 'click', () => { void saveGeminiPlanSettings(); });
  on('gemini-plan-check-btn', 'click', () => { void checkGeminiPlanSignInNow(); });
  on('gemini-plan-signin-btn', 'click', () => { void startGeminiPlanSignIn(); });
  on('gemini-plan-login-new-link-btn', 'click', () => { void startGeminiPlanSignIn(); });
  on('gemini-plan-login-send-btn', 'click', () => { void sendGeminiPlanSignInCode(); });
  on('gemini-plan-login-cancel-btn', 'click', () => { void cancelGeminiPlanSignIn(); });
  on('gemini-plan-signout-btn', 'click', () => { void signOutGeminiPlan(); });
}

export function __resetGeminiPlanSettingsUiForTests() {
  stopPolling();
  state = null;
  busy = false;
  controlsBound = false;
  listeners.clear();
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(SETTINGS_TAB_SHOWN_EVENT, (event) => {
    if (event?.detail?.tab === 'providers') void refreshGeminiPlanSection();
  });
}
