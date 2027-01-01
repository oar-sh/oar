// Settings → Providers → OpenAI API, the Codex engine section: OpenAI over Codex
// (`openai-codex`, "OpenAI API" in New Chat). It runs on the tab's key and base
// URL; the section shows its state (key, switch, the Codex install), its own
// switch and the Features flag for new bridge (openai-api) chats. Never shows
// the key.

import { codexPlanAuthStep, errorText, loadCodexPlanAuthStatus, loadCodexPlanSettings, loadOpenAICodexSettings, updateCodexPlanSettings, updateOpenAIBridgeChats, updateOpenAICodexEnabled } from './api-client.js';
import { SETTINGS_TAB_SHOWN_EVENT } from './settings-tabs.js';
import { codexPlanLabel, codexPlanNotReadyText, openAICodexStatusText } from './openai-codex-picker.mjs';
import { updateProviderReadinessInputs } from './provider-readiness.mjs';
import { t } from './i18n-core.mjs';

let state = null;
let updateInFlight = false;

function element(id) {
  return typeof document === 'undefined' ? null : document.getElementById(id);
}

export function openAICodexSettingsState() {
  return state;
}

function bindToggle(toggle, save) {
  if (!toggle || toggle.dataset.bound === '1') return;
  toggle.dataset.bound = '1';
  toggle.addEventListener('change', () => { void save(toggle.checked); });
}

export function applyOpenAICodexSettingsState(settings) {
  state = settings && typeof settings === 'object' ? settings : null;
  updateProviderReadinessInputs({ openaiCodex: state });
  const status = element('openai-codex-settings-status');
  if (status) {
    const { text, state: statusState } = openAICodexStatusText(state, (install) => errorText({ code: install?.reasonCode, message: install?.message }));
    status.textContent = text;
    status.dataset.state = statusState;
  }
  const enabledToggle = element('openai-codex-enabled-toggle');
  if (enabledToggle) {
    bindToggle(enabledToggle, toggleOpenAICodexEnabled);
    enabledToggle.checked = state?.enabled === true;
    // On needs the key; off is always allowed.
    enabledToggle.disabled = updateInFlight || !state || (state.keyConfigured !== true && state.enabled !== true);
  }
  const toggle = element('openai-bridge-chats-toggle');
  if (toggle) {
    bindToggle(toggle, toggleOpenAIBridgeChats);
    toggle.checked = state?.bridgeChats === true;
    toggle.disabled = updateInFlight || !state;
  }
  return state;
}

/** Reads the state; a relay without Codex answers null (not offered). codex-plan's is read with it. */
export async function refreshOpenAICodexSettingsState() {
  void refreshCodexPlanSettingsState();
  let settings = null;
  try { settings = await loadOpenAICodexSettings(); } catch { settings = null; }
  return applyOpenAICodexSettingsState(settings);
}

async function saveSwitch(request, failureText) {
  if (updateInFlight) return null;
  updateInFlight = true;
  try {
    const result = await request();
    if (!result) throw new Error(failureText);
    return result;
  } catch (error) {
    alert(errorText(error) || failureText);
    return null;
  } finally {
    updateInFlight = false;
    await refreshOpenAICodexSettingsState();
  }
}

/** Switches OpenAI API chats (openai_codex_enabled) on or off for New Chat. */
export async function toggleOpenAICodexEnabled(on) {
  return saveSwitch(() => updateOpenAICodexEnabled(on === true), t('images.codex.fail.chatsSwitch', 'Failed to save the OpenAI API chats switch.'));
}

/** Turns new Claude Code engine chats on or off (the Features flag openai_bridge_chats). */
export async function toggleOpenAIBridgeChats(on) {
  return saveSwitch(() => updateOpenAIBridgeChats(on === true), t('images.codex.fail.bridgeChats', 'Failed to save the OpenAI API (Claude Code engine) chats setting.'));
}

export function __resetOpenAICodexSettingsUiForTests() {
  state = null;
  updateInFlight = false;
}

// ------------------------------------------------- Settings → Codex: sign-in --
//
// The Codex tab's sign-in part (Codex on the ChatGPT plan, codex-account.mjs on
// the relay): the status line, Sign in with ChatGPT (a code and a link to open
// on any device), Sign in on this machine (only in a browser on the relay
// host), Cancel and Sign out. It builds its own controls into
// `#codex-plan-signin` when the page has that element (the Codex tab's
// panel); a page without it shows nothing. The code and the link live in the
// page only while the sign-in waits.

export const CODEX_PLAN_SIGNIN_ROOT_ID = 'codex-plan-signin';
export const CODEX_PLAN_LOGIN_POLL_MS = 2_000;
export const CODEX_PLAN_NOT_SIGNED_IN_TEXT = t('images.codex.notSignedIn', 'Not signed in. Sign in with your ChatGPT account to use Codex on your plan.');
// ChatGPT refuses a sign-in with a code until "Device code sign-in" is on in
// its Settings → Security: the part says so before the sign-in, links there,
// and names it again when the relay reports the refusal (codex-account.mjs).
export const CODEX_DEVICE_AUTH_SETTINGS_URL = 'https://chatgpt.com/#settings/Security';
export const CODEX_DEVICE_AUTH_OFF_CODE = 'codex-plan.device_auth_off';
export const CODEX_PLAN_DEVICE_AUTH_HINT_TEXT = t('images.codex.deviceAuthHint', 'Sign-in with a code needs device code sign-in switched on in ChatGPT first:');
export const CODEX_DEVICE_AUTH_SETTINGS_LABEL = 'ChatGPT → Settings → Security';
// The only hosts a sign-in link may point at.
const CODEX_SIGN_IN_HOSTS = Object.freeze(['openai.com', 'chatgpt.com']);

let planAccount = null;
let planBrowserSignIn = false;
let planBusy = false;
let planPollTimer = null;
let planMounted = null;
let planSettings = null;

/** An https link on openai.com or chatgpt.com (or a subdomain), else ''. */
export function safeCodexSignInLink(url) {
  try {
    const parsed = new URL(String(url || ''));
    if (parsed.protocol !== 'https:') return '';
    const host = parsed.hostname.toLowerCase();
    return CODEX_SIGN_IN_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`)) ? parsed.href : '';
  } catch {
    return '';
  }
}

// The plan id first, then the relay's name, both through the one formatter.
function planName(account) {
  return codexPlanLabel(account?.planType) || codexPlanLabel(account?.plan);
}

/** The status line: `{ text, state }`. */
export function codexPlanStatusText(account) {
  const unavailable = () => t('images.codex.loadFailed', 'Unable to load the Codex state.');
  if (!account || typeof account !== 'object') return { text: unavailable(), state: 'error' };
  switch (account.state) {
    case 'signed_in': {
      const plan = planName(account);
      const email = account.email;
      let text;
      if (email && plan) text = t('images.codex.signedInAsPlan', 'Signed in as {email} (ChatGPT {plan}).', { email, plan });
      else if (email) text = t('images.codex.signedInAs', 'Signed in as {email}.', { email });
      else if (plan) text = t('images.codex.signedInPlan', 'Signed in (ChatGPT {plan}).', { plan });
      else text = t('images.codex.signedIn', 'Signed in.');
      return { text, state: 'configured' };
    }
    case 'login_pending':
      return account.variant === 'browser'
        ? { text: t('images.codex.pendingBrowser', 'Finish the sign-in in the ChatGPT page that opened on this machine.'), state: 'pending' }
        : { text: t('images.codex.pendingDevice', 'Open the link on any device, sign in to ChatGPT and enter the code.'), state: 'pending' };
    case 'signed_out':
      if (account.code === 'codex-plan.refresh_failed') return { text: t('images.codex.refreshFailed', 'Signed out: the sign-in could not be renewed. Sign in to Codex again.'), state: 'unconfigured' };
      if (account.code === CODEX_DEVICE_AUTH_OFF_CODE) {
        const reason = account.message || t('images.codex.deviceAuthOff', 'ChatGPT refused the sign-in with a code. Switch on device code sign-in in ChatGPT → Settings → Security, then sign in again.');
        return { text: t('images.codex.notSignedInReason', 'Not signed in: {reason}', { reason }), state: 'error' };
      }
      if (account.message && account.code) return { text: t('images.codex.notSignedInWith', '{text} ({message})', { text: CODEX_PLAN_NOT_SIGNED_IN_TEXT, message: account.message }), state: 'unconfigured' };
      return { text: CODEX_PLAN_NOT_SIGNED_IN_TEXT, state: 'unconfigured' };
    default:
      return { text: account.message ? t('images.codex.unavailable', 'Codex sign-in unavailable: {message}', { message: account.message }) : unavailable(), state: 'error' };
  }
}

/** What the part shows for a state: the line, which buttons, the code and the link. */
export function codexPlanSignInView(account, { browserSignIn = false, busy = false } = {}) {
  const status = codexPlanStatusText(account);
  const pending = account?.state === 'login_pending';
  const signedIn = account?.state === 'signed_in';
  const link = pending ? safeCodexSignInLink(account.variant === 'browser' ? account.authUrl : account.verificationUrl) : '';
  return {
    status,
    signIn: !pending && !signedIn,
    // The device-code hint and its link, beside Sign in with ChatGPT.
    hint: !pending && !signedIn,
    deviceAuthOff: account?.state === 'signed_out' && account.code === CODEX_DEVICE_AUTH_OFF_CODE,
    signInHere: !pending && !signedIn && browserSignIn === true,
    cancel: pending,
    signOut: signedIn,
    code: pending && account.variant !== 'browser' ? String(account.userCode || '') : '',
    link,
    disabled: busy === true,
  };
}

function makeButton(doc, id, label) {
  const button = doc.createElement('button');
  button.type = 'button';
  button.id = id;
  button.className = 'settings-btn';
  button.textContent = label;
  return button;
}

function buildPlanSignIn(root) {
  const doc = root.ownerDocument;
  root.replaceChildren();
  const status = doc.createElement('p');
  status.id = 'codex-plan-signin-status';
  status.className = 'settings-help';
  status.setAttribute('role', 'status');
  const hint = doc.createElement('p');
  hint.id = 'codex-plan-signin-hint';
  hint.className = 'settings-help';
  const hintLink = doc.createElement('a');
  hintLink.id = 'codex-plan-signin-hint-link';
  hintLink.href = CODEX_DEVICE_AUTH_SETTINGS_URL;
  hintLink.target = '_blank';
  hintLink.rel = 'noopener noreferrer';
  hintLink.textContent = t('images.codex.deviceAuthSettings', 'ChatGPT → Settings → Security');
  hint.append(`${CODEX_PLAN_DEVICE_AUTH_HINT_TEXT} `, hintLink, '.');
  const pending = doc.createElement('div');
  pending.id = 'codex-plan-signin-pending';
  pending.hidden = true;
  const code = doc.createElement('code');
  code.id = 'codex-plan-signin-code';
  const link = doc.createElement('a');
  link.id = 'codex-plan-signin-link';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = t('images.codex.openSignIn', 'Open the ChatGPT sign-in page');
  pending.append(code, doc.createElement('br'), link);
  const row = doc.createElement('div');
  row.className = 'settings-actions';
  const buttons = {
    signIn: makeButton(doc, 'codex-plan-signin-btn', t('images.codex.signInChatGPT', 'Sign in with ChatGPT')),
    signInHere: makeButton(doc, 'codex-plan-signin-here-btn', t('images.codex.signInHere', 'Sign in on this machine')),
    cancel: makeButton(doc, 'codex-plan-signin-cancel-btn', t('common.action.cancel', 'Cancel')),
    signOut: makeButton(doc, 'codex-plan-signout-btn', t('images.codex.signOut', 'Sign out')),
  };
  buttons.signIn.addEventListener('click', () => { void startCodexPlanSignIn('device'); });
  buttons.signInHere.addEventListener('click', () => { void startCodexPlanSignIn('browser'); });
  buttons.cancel.addEventListener('click', () => { void cancelCodexPlanSignIn(); });
  buttons.signOut.addEventListener('click', () => { void signOutCodexPlan(); });
  row.append(...Object.values(buttons));
  root.append(status, hint, pending, row);
  return { root, status, hint, pending, code, link, buttons };
}

// Settings → Providers → Codex (index.html): the tab, its readiness line and
// its switch, codex_plan_enabled. The tab shows once the relay has codex-plan.
const CODEX_PLAN_TAB_ID = 'settings-provider-tab-codex';
const CODEX_PLAN_STATUS_ID = 'codex-plan-status';
const CODEX_PLAN_TOGGLE_ID = 'codex-plan-enabled-toggle';

/** The panel's readiness line for GET /api/settings/codex-plan, or null while unknown. */
export function codexPlanSettingsStatusText(settings) {
  if (!settings || typeof settings !== 'object') return null;
  if (settings.ready === true) return { text: t('images.codex.ready', 'Ready: signed in, and Codex is installed and verified.'), state: 'configured' };
  return { text: t('images.codex.notReady', 'Not ready: {reason}.', { reason: codexPlanNotReadyText(settings) }), state: 'unconfigured' };
}

function renderPlanSettings() {
  const tab = element(CODEX_PLAN_TAB_ID);
  if (tab && planSettings) tab.hidden = false;
  const status = element(CODEX_PLAN_STATUS_ID);
  const line = codexPlanSettingsStatusText(planSettings);
  if (status && line) {
    status.textContent = line.text;
    status.dataset.state = line.state;
  }
  const toggle = element(CODEX_PLAN_TOGGLE_ID);
  if (!toggle) return;
  if (toggle.dataset.bound !== '1') {
    toggle.dataset.bound = '1';
    toggle.addEventListener('change', () => { void toggleCodexPlanEnabled(toggle.checked); });
  }
  toggle.checked = planSettings?.enabled === true;
  // The switch is the signed-in account's: off limits while signed out or busy.
  toggle.disabled = planBusy || planSettings?.signedIn !== true;
}

function renderPlanSignIn() {
  if (!planMounted) return;
  const view = codexPlanSignInView(planAccount, { browserSignIn: planBrowserSignIn, busy: planBusy });
  planMounted.status.textContent = view.status.text;
  planMounted.status.dataset.state = view.status.state;
  planMounted.hint.hidden = !view.hint;
  planMounted.hint.dataset.state = view.deviceAuthOff ? 'error' : '';
  planMounted.pending.hidden = !(view.code || view.link);
  planMounted.code.textContent = view.code;
  planMounted.code.hidden = !view.code;
  if (view.link) planMounted.link.href = view.link;
  else planMounted.link.removeAttribute('href');
  planMounted.link.hidden = !view.link;
  for (const [name, button] of Object.entries(planMounted.buttons)) {
    button.hidden = !view[name];
    button.disabled = view.disabled;
  }
}

/** Applies GET /api/settings/codex-plan: the tab, the switch, the line and New Chat's readiness. */
export function applyCodexPlanSettingsState(settings) {
  planSettings = settings && typeof settings === 'object' ? settings : null;
  updateProviderReadinessInputs({ codexPlan: planSettings });
  renderPlanSettings();
  return planSettings;
}

export async function refreshCodexPlanSettingsState() {
  let settings = null;
  try { settings = await loadCodexPlanSettings(); } catch { settings = null; }
  return applyCodexPlanSettingsState(settings);
}

export async function toggleCodexPlanEnabled(on) {
  if (planBusy) return null;
  planBusy = true;
  renderPlanSettings();
  try {
    return applyCodexPlanSettingsState(await updateCodexPlanSettings({ enabled: on === true }));
  } catch (error) {
    alert(errorText(error) || t('images.codex.switchFailed', 'The Codex switch could not be saved.'));
    return null;
  } finally {
    planBusy = false;
    renderPlanSettings();
  }
}

function stopPlanPolling() {
  if (planPollTimer) clearTimeout(planPollTimer);
  planPollTimer = null;
}

function schedulePlanPoll() {
  stopPlanPolling();
  if (planAccount?.state !== 'login_pending' || !planMounted) return;
  planPollTimer = setTimeout(() => { planPollTimer = null; void refreshCodexPlanSignIn(); }, CODEX_PLAN_LOGIN_POLL_MS);
}

/** Applies a status answer (`{ account, browserSignIn }`) and keeps polling while a sign-in waits. */
export function applyCodexPlanSignInState(payload) {
  planAccount = payload?.account && typeof payload.account === 'object' ? payload.account : null;
  if (typeof payload?.browserSignIn === 'boolean') planBrowserSignIn = payload.browserSignIn;
  renderPlanSignIn();
  schedulePlanPoll();
  return planAccount;
}

export function codexPlanSignInState() {
  return planAccount;
}

/** Builds the part into `#codex-plan-signin` once (a page without it: nothing). True when mounted. */
export function mountCodexPlanSignIn(root = element(CODEX_PLAN_SIGNIN_ROOT_ID)) {
  if (!root) return false;
  if (planMounted?.root !== root) planMounted = buildPlanSignIn(root);
  renderPlanSignIn();
  return true;
}

export async function refreshCodexPlanSignIn() {
  if (!planMounted && !mountCodexPlanSignIn()) return null;
  let payload = null;
  try { payload = await loadCodexPlanAuthStatus(); } catch { payload = null; }
  // A sign-in or sign-out changes whether Codex chats can start.
  void refreshCodexPlanSettingsState();
  return applyCodexPlanSignInState(payload);
}

async function planStep(step, body, fallback) {
  if (planBusy) return null;
  planBusy = true;
  renderPlanSignIn();
  try {
    return await codexPlanAuthStep(step, body);
  } catch (error) {
    alert(errorText(error) || fallback);
    return null;
  } finally {
    planBusy = false;
    await refreshCodexPlanSignIn();
  }
}

export function startCodexPlanSignIn(variant = 'device') {
  return planStep('start', { variant: variant === 'browser' ? 'browser' : 'device' }, t('images.codex.fail.signInStart', 'The Codex sign-in could not be started.'));
}

export function cancelCodexPlanSignIn() {
  return planStep('cancel', { loginId: String(planAccount?.loginId || '') }, t('images.codex.fail.signInCancel', 'The Codex sign-in could not be cancelled.'));
}

export function signOutCodexPlan() {
  return planStep('logout', null, t('images.codex.fail.signOut', 'Sign-out from Codex failed.'));
}

/** Settings closed: no polling, and no code or link left in the page. */
export function closeCodexPlanSignIn() {
  stopPlanPolling();
  if (planAccount?.state === 'login_pending') planAccount = { state: 'login_pending', variant: planAccount.variant, loginId: planAccount.loginId };
  renderPlanSignIn();
}

export function __resetCodexPlanSignInForTests() {
  stopPlanPolling();
  planAccount = null;
  planBrowserSignIn = false;
  planBusy = false;
  planMounted = null;
  planSettings = null;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(SETTINGS_TAB_SHOWN_EVENT, (event) => {
    if (event?.detail?.tab !== 'providers') closeCodexPlanSignIn();
    else if (mountCodexPlanSignIn()) void refreshCodexPlanSignIn();
  });
}
