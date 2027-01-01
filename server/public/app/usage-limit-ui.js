// The Claude subscription's usage limit, as the open conversation sees it: a
// banner above the composer. Before the limit it warns ("usage at 96 %"); at
// the limit it says when the window resets; and when a turn of this
// conversation was paused there, it says when the turn carries on, with
// Resume now and Cancel, and Switch this chat to API key when the chat may
// move to the Claude API key (its `billing` says so).
//
// State arrives over the socket (`usage_limit_pause` per conversation,
// `claude_usage_limit` for the account), with the conversation payload, and
// with GET /api/status polls, so a client that missed an event catches up.

import { showTransientRelayNotice } from './store.js';
import { fmtDate, t } from './i18n-core.mjs';
import { cancelUsageLimitPause, errorText, resumeUsageLimitPause, switchConversationBilling } from './api-client.js';

const BANNER_ID = 'usage-limit-banner';
const DISMISSED_KEY = 'oar.usageLimitWarningDismissed';
// The CLI warns from 90 % on; a report below that is not worth a banner.
const WARNING_FROM = 0.9;

let account = null;
const pauses = new Map();
// Each conversation's billing as the relay last said it (payload `billing`,
// socket `conversation_billing`): the subscription or the API key, and
// whether it may switch now.
const billings = new Map();
// Told of every change to a chat's billing (the composer's billing toggle).
const billingListeners = new Set();
let currentConversationId = '';
let currentProviderType = '';
let actionInFlight = false;
let wakeTimer = null;
// The report whose one-line warning was tapped open (its dismissedKey).
let expandedKey = '';

function notifyBilling(conversationId) {
  const id = String(conversationId || '').trim();
  if (!id) return;
  for (const listener of billingListeners) {
    try { listener(id, billings.get(id) || null); } catch {}
  }
}

function isFuture(iso, nowMs) {
  const at = Date.parse(String(iso || ''));
  return Number.isFinite(at) && at > nowMs;
}

/** "22:01" today, "Thu 2 Oct, 09:00" on another day. */
export function formatUsageLimitTime(iso, nowMs = Date.now()) {
  const at = new Date(String(iso || ''));
  if (Number.isNaN(at.getTime())) return '';
  const clock = fmtDate(at, { hour: '2-digit', minute: '2-digit' });
  if (new Date(nowMs).toDateString() === at.toDateString()) return clock;
  const day = fmtDate(at, { weekday: 'short', day: 'numeric', month: 'short' });
  return t('usage.limit.dayClock', '{day}, {clock}', { day, clock });
}

/** The pause of a conversation while it still holds the turn back. */
export function activeUsageLimitPause(conversationId, nowMs = Date.now()) {
  const pause = pauses.get(String(conversationId || '')) || null;
  if (!pause) return null;
  // One that resumes by itself is over once its time has come.
  if (pause.auto && !isFuture(pause.resumeAt, nowMs)) return null;
  return pause;
}

export function usageLimitPauseText(pause, nowMs = Date.now()) {
  if (!pause) return '';
  // Gemini on the Google AI plan: agy reports no quota, so the limit is a
  // guess from the error, and the turn waits for Resume.
  if (pause.provider === 'gemini-plan') {
    return isFuture(pause.resetsAt, nowMs)
      ? `⏸ ${t('usage.limit.geminiResetNamed', 'Gemini plan limit reached? — the last quota check named the reset: {time}', { time: formatUsageLimitTime(pause.resetsAt, nowMs) })}`
      : `⏸ ${t('usage.limit.geminiResume', 'Gemini plan limit reached? — resume once it has reset')}`;
  }
  // The relay's label of the limit ("weekly limit"), as it sent it.
  const label = String(pause.label || t('usage.limit.fallbackLabel', 'usage limit'));
  // Codex on the ChatGPT plan pauses like Claude, under its own name.
  const who = pause.provider === 'codex-plan' ? 'Codex' : 'Claude';
  if (pause.auto) {
    return `⏸ ${t('usage.limit.pausedCarriesOn', 'Paused at the {who} {label} — carries on at {time}', { who, label, time: formatUsageLimitTime(pause.resumeAt, nowMs) })}`;
  }
  if (isFuture(pause.resetsAt, nowMs)) {
    return `⏸ ${t('usage.limit.pausedResets', 'Paused at the {who} {label} — resets {time}', { who, label, time: formatUsageLimitTime(pause.resetsAt, nowMs) })}`;
  }
  if (!pause.resetsAt) return `⏸ ${t('usage.limit.paused', 'Paused at the {who} {label}', { who, label })}`;
  return `⏸ ${t('usage.limit.pausedReset', 'Paused at the {who} {label} — the limit has reset', { who, label })}`;
}

/** The account's line: a warning before the limit, the reset at the limit. */
export function usageLimitAccountText(state, nowMs = Date.now()) {
  if (!state || !isFuture(state.resetsAt, nowMs) || state.isUsingOverage) return '';
  const label = String(state.label || t('usage.limit.fallbackLabel', 'usage limit'));
  const resets = formatUsageLimitTime(state.resetsAt, nowMs);
  if (state.status === 'rejected') {
    return t('usage.limit.reached', 'Claude {label} reached — resets {time}. A turn sent before that is paused until then.', { label, time: resets });
  }
  const utilization = Number(state.utilization);
  if (state.status !== 'allowed_warning' || !Number.isFinite(utilization) || utilization < WARNING_FROM) return '';
  return t('usage.limit.warning', 'Claude usage at {percent} % of the {label} — resets {time}', { percent: Math.round(utilization * 100), label, time: resets });
}

/** "04:00" today, "Tue 04:00" on another day: the one-line banner's time. */
export function formatUsageLimitShortTime(iso, nowMs = Date.now()) {
  const at = new Date(String(iso || ''));
  if (Number.isNaN(at.getTime())) return '';
  const clock = fmtDate(at, { hour: '2-digit', minute: '2-digit' });
  if (new Date(nowMs).toDateString() === at.toDateString()) return clock;
  return t('usage.limit.weekdayClock', '{day} {clock}', { day: fmtDate(at, { weekday: 'short' }), clock });
}

/**
 * The account's line in one short line, for the compact banner:
 * "⚠ Claude 94 % weekly · resets Tue 04:00", or at the limit
 * "⚠ Claude weekly limit reached · resets Tue 04:00". '' when
 * usageLimitAccountText says nothing.
 */
export function usageLimitAccountShortText(state, nowMs = Date.now()) {
  if (!usageLimitAccountText(state, nowMs)) return '';
  const label = String(state.label || t('usage.limit.fallbackLabel', 'usage limit'));
  const resets = formatUsageLimitShortTime(state.resetsAt, nowMs);
  if (state.status === 'rejected') return `⚠ ${t('usage.limit.reachedShort', 'Claude {label} reached · resets {time}', { label, time: resets })}`;
  // The relay's label is English ("weekly limit"); its window word is what is left.
  const limitWindow = label.replace(/\s*limit$/i, '').trim() || label;
  return `⚠ ${t('usage.limit.warningShort', 'Claude {percent} % {window} · resets {time}', { percent: Math.round(Number(state.utilization) * 100), window: limitWindow, time: resets })}`;
}

/**
 * Whether the usage-limit note offers to move the chat to the API key: a
 * subscription chat (never a cloud one) whose relay says the switch is
 * allowed now (a key saved, Claude API on, the cap not reached, the model on
 * the key's list).
 */
export function usageLimitSwitchOffered(conversationId, providerType = currentProviderType) {
  if (String(providerType || '').trim().toLowerCase() !== 'claude') return false;
  const billing = billings.get(String(conversationId || '')) || null;
  return billing?.provider === 'claude'
    && billing?.switchable?.to === 'claude-api'
    && billing.switchable.allowed === true;
}

/**
 * Why the usage-limit note does not offer the API key, when the reason is
 * worth a line: this month's Claude API cap. '' otherwise (Claude API off or
 * without a key is no news at the limit).
 */
export function usageLimitSwitchBlockedText(conversationId, providerType = currentProviderType) {
  if (String(providerType || '').trim().toLowerCase() !== 'claude') return '';
  const billing = billings.get(String(conversationId || '')) || null;
  if (billing?.provider !== 'claude' || billing?.switchable?.to !== 'claude-api') return '';
  if (billing.switchable.allowed === true || billing.switchable.code !== 'CLAUDE_API_CAP_REACHED') return '';
  return t('usage.limit.switchBlocked', 'No switch to the API key: this month\'s Claude API cap is reached.');
}

function dismissedKey(state) {
  return state ? `${state.rateLimitType || ''}|${state.resetsAt || ''}|${state.status || ''}` : '';
}

function isDismissed(state) {
  try { return localStorage.getItem(DISMISSED_KEY) === dismissedKey(state); } catch { return false; }
}

function button(label, className, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `relay-toast-action ${className}`;
  btn.textContent = label;
  btn.disabled = actionInFlight;
  btn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    void onClick();
  });
  return btn;
}

async function runPauseAction(action) {
  const conversationId = currentConversationId;
  if (actionInFlight || !conversationId) return;
  actionInFlight = true;
  renderUsageLimitBanner();
  try {
    if (action === 'switch') {
      const switched = await switchConversationBilling(conversationId, { to: 'claude-api', by: 'usage-limit' });
      if (!switched?.ok) {
        // Refused (the cap, the model, the key): the pause stays, and says why.
        showTransientRelayNotice(t('usage.limit.notSwitched', 'Not switched: {reason}', { reason: errorText(switched) || t('usage.limit.refused', 'the relay refused it.') }), 7000);
        return;
      }
      pauses.delete(conversationId);
      if (switched.billing) {
        billings.set(conversationId, switched.billing);
        notifyBilling(conversationId);
      }
      showTransientRelayNotice(t('usage.limit.switched', 'This chat now runs on the Claude API key; the paused turn carries on there.'), 5000);
      return;
    }
    const result = action === 'resume'
      ? await resumeUsageLimitPause(conversationId)
      : await cancelUsageLimitPause(conversationId);
    if (!result?.ok) {
      showTransientRelayNotice(action === 'resume' ? t('usage.limit.resumeFailed', 'Failed to resume the paused turn.') : t('usage.limit.cancelFailed', 'Failed to cancel the paused turn.'), 5000);
      return;
    }
    pauses.delete(conversationId);
    if (action === 'resume') {
      showTransientRelayNotice(result.resumed ? t('usage.limit.resumed', 'Paused turn resumed.') : t('usage.limit.nonePaused', 'No turn was paused.'), 4000);
    } else {
      showTransientRelayNotice(result.cancelled ? t('usage.limit.cancelled', 'Paused turn cancelled.') : t('usage.limit.nonePaused', 'No turn was paused.'), 4000);
    }
  } finally {
    actionInFlight = false;
    renderUsageLimitBanner();
  }
}

function dismissWarning() {
  try { localStorage.setItem(DISMISSED_KEY, dismissedKey(account)); } catch {}
  renderUsageLimitBanner();
}

// The banner says nothing about time passing, but it ends with it: wake up
// when the turn carries on or the window resets.
function syncWakeTimer(nowMs) {
  if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = null; }
  const pause = pauses.get(currentConversationId) || null;
  const times = [pause?.auto ? pause.resumeAt : pause?.resetsAt, account?.resetsAt]
    .map((iso) => Date.parse(String(iso || '')))
    .filter((at) => Number.isFinite(at) && at > nowMs);
  if (!times.length) return;
  const delay = Math.min(Math.min(...times) - nowMs + 500, 0x7fffffff);
  wakeTimer = setTimeout(() => renderUsageLimitBanner(), delay);
  wakeTimer?.unref?.();
}

export function renderUsageLimitBanner(nowMs = Date.now()) {
  if (typeof document === 'undefined') return;
  const banner = document.getElementById(BANNER_ID);
  if (!banner) return;
  const children = [];
  let compact = false;
  let expanded = false;
  const pause = activeUsageLimitPause(currentConversationId, nowMs);
  if (pause) {
    const text = document.createElement('span');
    text.className = 'usage-limit-text';
    text.textContent = usageLimitPauseText(pause, nowMs);
    children.push(text, button(t('usage.limit.resumeNow', 'Resume now'), 'usage-limit-resume', () => runPauseAction('resume')));
    if (usageLimitSwitchOffered(currentConversationId)) {
      children.push(button(t('usage.limit.switchToKey', 'Switch this chat to API key'), 'usage-limit-switch', () => runPauseAction('switch')));
    } else {
      const blocked = usageLimitSwitchBlockedText(currentConversationId);
      if (blocked) {
        const note = document.createElement('span');
        note.className = 'usage-limit-text usage-limit-switch-blocked';
        note.textContent = blocked;
        children.push(note);
      }
    }
    children.push(button(t('common.action.cancel', 'Cancel'), 'usage-limit-cancel', () => runPauseAction('cancel')));
    banner.dataset.state = 'paused';
  } else {
    const line = currentConversationId && currentProviderType === 'claude' && !isDismissed(account)
      ? usageLimitAccountText(account, nowMs)
      : '';
    if (line) {
      // One line with the full sentence in the title; a tap on it opens the
      // full sentence until the report changes.
      if (expandedKey && expandedKey !== dismissedKey(account)) expandedKey = '';
      expanded = expandedKey !== '' && expandedKey === dismissedKey(account);
      const text = document.createElement('span');
      text.className = 'usage-limit-text';
      text.textContent = expanded ? line : (usageLimitAccountShortText(account, nowMs) || line);
      text.title = line;
      text.setAttribute('role', 'button');
      text.tabIndex = 0;
      text.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      const toggle = (event) => {
        event.preventDefault();
        expandedKey = expanded ? '' : dismissedKey(account);
        renderUsageLimitBanner();
      };
      text.addEventListener('click', toggle);
      text.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') toggle(event);
      });
      const hide = button('✕', 'usage-limit-dismiss', async () => dismissWarning());
      hide.title = t('common.action.hide', 'Hide');
      hide.setAttribute('aria-label', t('common.action.hide', 'Hide'));
      children.push(text, hide);
      banner.dataset.state = account.status === 'rejected' ? 'reached' : 'warning';
      compact = true;
    }
  }
  banner.classList.toggle('usage-limit-compact', compact);
  banner.classList.toggle('usage-limit-expanded', compact && expanded);
  // The banner is drawn anew: the control that had the focus (the line's
  // toggle, a button) gets it back in its new node, found by its class.
  const focused = typeof document.activeElement?.className === 'string' && banner.contains(document.activeElement)
    ? document.activeElement.className
    : '';
  banner.replaceChildren(...children);
  if (focused) {
    const again = children.find((child) => child.className === focused);
    try { again?.focus({ preventScroll: true }); } catch {}
  }
  banner.classList.toggle('visible', children.length > 0);
  banner.hidden = children.length === 0;
  if (!children.length) delete banner.dataset.state;
  syncWakeTimer(nowMs);
}

/** `usage_limit_pause`: one conversation's pause, or its end (`pause: null`). */
export function applyUsageLimitPause(payload) {
  const conversationId = String(payload?.conversationId || '').trim();
  if (!conversationId) return;
  if (payload.pause && typeof payload.pause === 'object') pauses.set(conversationId, payload.pause);
  else pauses.delete(conversationId);
  renderUsageLimitBanner();
}

/** `claude_usage_limit`: the account's latest report, or null past its reset. */
export function applyClaudeUsageLimit(state) {
  account = state && typeof state === 'object' ? state : null;
  renderUsageLimitBanner();
}

/** GET /api/status carries the account and every pause. */
export function applyUsageLimitFromStatus(status) {
  if (!status || typeof status !== 'object' || !('usageLimit' in status)) return;
  const usageLimit = status.usageLimit || {};
  account = usageLimit.account && typeof usageLimit.account === 'object' ? usageLimit.account : null;
  pauses.clear();
  for (const pause of (Array.isArray(usageLimit.pauses) ? usageLimit.pauses : [])) {
    const conversationId = String(pause?.conversationId || '').trim();
    if (conversationId) pauses.set(conversationId, pause);
  }
  renderUsageLimitBanner();
}

/** The conversation on screen, with what its payload said about a pause and its billing. */
export function setUsageLimitConversation(conversationId, { pause = undefined, providerType = '', billing = undefined } = {}) {
  currentConversationId = String(conversationId || '').trim();
  currentProviderType = String(providerType || '').trim().toLowerCase();
  if (currentConversationId && pause !== undefined) {
    if (pause && typeof pause === 'object') pauses.set(currentConversationId, pause);
    else pauses.delete(currentConversationId);
  }
  if (currentConversationId && billing !== undefined) {
    if (billing && typeof billing === 'object') billings.set(currentConversationId, billing);
    else billings.delete(currentConversationId);
  }
  renderUsageLimitBanner();
  notifyBilling(currentConversationId);
}

/** `conversation_billing`: a chat's billing changed, or what it may switch to. */
export function applyConversationBilling(payload) {
  const conversationId = String(payload?.conversationId || '').trim();
  if (!conversationId) return;
  if (payload.billing && typeof payload.billing === 'object') {
    billings.set(conversationId, payload.billing);
    if (conversationId === currentConversationId && payload.billing.provider) currentProviderType = payload.billing.provider;
  } else {
    billings.delete(conversationId);
  }
  renderUsageLimitBanner();
  notifyBilling(conversationId);
}

/** A switch answered with the chat's billing (the composer's toggle). */
export function setConversationBilling(conversationId, billing) {
  const id = String(conversationId || '').trim();
  if (!id || !billing || typeof billing !== 'object') return;
  billings.set(id, billing);
  if (id === currentConversationId && billing.provider) currentProviderType = billing.provider;
  renderUsageLimitBanner();
  notifyBilling(id);
}

/** What the relay last said of a chat's billing, or null. */
export function conversationBillingState(conversationId) {
  return billings.get(String(conversationId || '').trim()) || null;
}

/** `listener(conversationId, billing)` on every change; returns the unsubscribe. */
export function onConversationBillingChange(listener) {
  if (typeof listener !== 'function') return () => {};
  billingListeners.add(listener);
  return () => billingListeners.delete(listener);
}

/** A send was refused because the chat's billing is now `provider`: remember it. */
export function noteConversationBilling(conversationId, provider) {
  const id = String(conversationId || '').trim();
  const billing = String(provider || '').trim().toLowerCase();
  if (!id || (billing !== 'claude' && billing !== 'claude-api')) return;
  const known = billings.get(id) || {};
  // What it may switch to is the relay's to say again; until then, nothing.
  billings.set(id, { ...known, provider: billing, switchable: { to: billing === 'claude' ? 'claude-api' : 'claude', allowed: false, code: null, reason: null } });
  if (id === currentConversationId) currentProviderType = billing;
  renderUsageLimitBanner();
  notifyBilling(id);
}

/** The billing the page last heard for a chat: 'claude', 'claude-api', or ''. */
export function knownConversationBilling(conversationId) {
  const billing = billings.get(String(conversationId || '').trim()) || null;
  return billing?.provider === 'claude' || billing?.provider === 'claude-api' ? billing.provider : '';
}

export function initUsageLimitUi() {
  renderUsageLimitBanner();
}

export function __resetUsageLimitUiForTests() {
  account = null;
  pauses.clear();
  billings.clear();
  billingListeners.clear();
  currentConversationId = '';
  currentProviderType = '';
  actionInFlight = false;
  expandedKey = '';
  if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = null; }
  try { localStorage.removeItem(DISMISSED_KEY); } catch {}
  renderUsageLimitBanner();
}
