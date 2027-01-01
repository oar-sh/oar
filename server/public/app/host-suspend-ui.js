// Pending host suspend / relay restart, as every device sees it: an app-wide
// banner with a countdown and Cancel, plus the chat-actions menu labels.
// State arrives over the socket (`host_suspend_state`, `relay_shutdown_state`)
// and is also re-read from GET /api/status polls, so a client that missed an
// event still catches up. The banner ignores the per-device "Show Suspend
// host action" setting on purpose: a device with the action hidden must still
// be able to see and cancel a queued suspend.

import { showTransientRelayNotice } from './store.js';
import { applyStorageHoldFromStatus } from './storage-hold-ui.js';
import { applyMaintenanceHoldFromStatus, maintenanceHoldRow, setMaintenanceHoldRender } from './maintenance-hold-ui.js';
import { cancelHostSuspend } from './api-client.js';
import { t, tp } from './i18n-core.mjs';
import { formatUsageLimitTime } from './usage-limit-ui.js';
import {
  cancelQueuedRelayRestart,
  isRelayRestartRequestInFlight,
  keepWaitingForQueuedRelayRestart,
  noteRelayRestartStateForDialogs,
  openRestartNowConfirmation,
  refreshRelayRestartWaitedLabels,
  relayRestartHeadline,
  renderRelayRestartRow,
  setRelayRestartStateSink,
} from './relay-restart-ui.js';

const BANNER_ID = 'pending-action-banner';
const SUSPEND_MENU_ID = 'chat-menu-suspend-host';
const RESTART_MENU_ID = 'chat-menu-restart-relay';
const SUSPEND_MENU_LABEL = () => `💤 ${t('bots.suspend.menu', 'Suspend host')}`;
const SUSPEND_MENU_PENDING_LABEL = () => `💤 ${t('bots.suspend.menuPending', 'Suspend pending…')}`;
const RESTART_MENU_LABEL = () => `🌄 ${t('bots.restart.menu', 'Restart web relay')}`;
const RESTART_MENU_PENDING_LABEL = () => `🌄 ${t('bots.restart.menuPending', 'Restart pending…')}`;

let hostSuspendState = null;
let relayShutdownState = null;
let countdownTimer = null;
let waitedTimer = null;
let cancelInFlight = false;

export function getHostSuspendState() {
  return hostSuspendState;
}

export function getRelayShutdownState() {
  return relayShutdownState;
}

export function isHostSuspendPending(state = hostSuspendState) {
  const status = String(state?.status || '').trim();
  return status === 'queued' || status === 'countdown' || status === 'suspending';
}

export function isRelayShutdownPending(state = relayShutdownState) {
  const status = String(state?.status || '').trim();
  return status === 'queued' || status === 'shutting_down';
}

/** "0:27" style remaining time from a fireAt ISO string; null when not counting. */
export function formatCountdown(fireAt, nowMs = Date.now()) {
  const target = Date.parse(String(fireAt || ''));
  if (!Number.isFinite(target)) return null;
  const remaining = Math.max(0, Math.ceil((target - nowMs) / 1000));
  const minutes = Math.floor(remaining / 60);
  const seconds = remaining % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** A blocker's count, when the relay sent one (an older relay sends detail alone). */
function blockerCount(blocker) {
  const count = blocker.count;
  return Number.isInteger(count) && count >= 0 ? count : null;
}

/** A turn blocker's words: from its fields, else the relay's detail. */
function turnBlockerText(blocker, detail) {
  const count = blockerCount(blocker);
  const label = String(blocker.pauseLabel || '').trim();
  const resumeAt = formatUsageLimitTime(blocker.resumeAt);
  // The relay's label of the limit ("5-hour limit") stays as sent, as in the pause note.
  if (label && resumeAt) return t('bots.suspend.turnPaused', 'turn paused at the Claude {label} until {time}', { label, time: resumeAt });
  // Only a detail that says no more than the count is worded here; any other
  // (an older relay's paused turn, a time this page cannot read) stays as sent.
  const running = detail === 'turn running' || (count !== null && detail === `${count} turns running`); // i18n-ignore: the relay's English detail, compared
  if (detail && !running) return detail;
  if (count !== null && count > 1) return tp('bots.suspend.turnsRunning', { one: '{count} turn running', other: '{count} turns running' }, { count });
  return t('bots.suspend.turnRunning', 'turn running');
}

/**
 * One human line per blocker, e.g. "sidebar polish — 2 background agents: …",
 * worded here from the blocker's fields. The relay's detail is English for
 * agents: it is shown only for a blocker without those fields (an older
 * relay) or of a kind this page does not know.
 */
export function describeHostSuspendBlocker(blocker) {
  if (!blocker || typeof blocker !== 'object') return '';
  const title = String(blocker.title || '').trim();
  const detail = String(blocker.detail || '').trim();
  const count = blockerCount(blocker);
  // The session or repository title, task texts and errors stay as sent.
  const aSession = () => t('bots.suspend.aSession', 'a session');
  switch (String(blocker.kind || '')) {
    case 'turn':
      return `${title || aSession()} — ${turnBlockerText(blocker, detail)}`;
    case 'background': {
      const what = typeof blocker.what === 'string' ? blocker.what : null;
      const text = count !== null && what !== null
        ? tp('bots.suspend.backgroundAgents', { one: '{count} background agent: {what}', other: '{count} background agents: {what}' }, { count, what })
        : detail || t('bots.suspend.backgroundRunning', 'background agents running');
      return `${title || aSession()} — ${text}`;
    }
    case 'boot':
      return t('bots.suspend.booting', 'the relay just started, sessions are still reporting');
    case 'ci': {
      const where = title ? t('bots.suspend.ciIn', 'CI in {repo}', { repo: title }) : 'CI';
      return `${where} — ${detail || t('bots.suspend.ciRunsOpen', 'runs open')}`;
    }
    case 'ci-unknown': {
      // As sent, like the detail it stands for.
      const error = String(blocker.error || '');
      if (title && error.trim()) return t('bots.suspend.ciUnknownWhy', 'CI state of {repo} unknown ({error})', { repo: title, error });
      return detail || t('bots.suspend.ciUnknown', 'CI state of {repo} unknown', { repo: title || t('bots.suspend.aRepository', 'a repository') });
    }
    case 'ci-checking':
      if (count !== null && count > 0) return tp('bots.suspend.ciCheckingCount', { one: 'Checking CI state of {count} workspace', other: 'Checking CI state of {count} workspaces' }, { count });
      return detail || t('bots.suspend.ciChecking', 'Checking CI state');
    case 'error':
      return detail || t('bots.suspend.checkFailed', 'Activity check failed');
    default:
      return [title, detail].filter(Boolean).join(' — ');
  }
}

/** Short banner summary: first two blockers, "+N more". */
export function summarizeHostSuspendBlockers(blockers) {
  const list = (Array.isArray(blockers) ? blockers : []).map(describeHostSuspendBlocker).filter(Boolean);
  if (!list.length) return '';
  const shown = list.slice(0, 2);
  const rest = list.length - shown.length;
  return shown.join('; ') + (rest > 0 ? `; ${t('bots.suspend.more', '+{count} more', { count: rest })}` : '');
}

export function hostSuspendBannerText(state, nowMs = Date.now()) {
  if (!isHostSuspendPending(state)) return '';
  const status = String(state.status || '');
  if (status === 'suspending') return `💤 ${t('bots.suspend.now', 'Suspending host now…')}`;
  if (status === 'countdown') {
    const countdown = formatCountdown(state.fireAt, nowMs);
    return `💤 ${countdown
      ? t('bots.suspend.countdown', 'Everything is idle — suspending host in {countdown}', { countdown })
      : t('bots.suspend.shortly', 'Everything is idle — suspending host shortly')}`;
  }
  const summary = summarizeHostSuspendBlockers(state.blockers);
  return `💤 ${summary
    ? t('bots.suspend.queuedFor', 'Suspend queued — waiting for: {summary}', { summary })
    : t('bots.suspend.queued', 'Suspend queued — waiting for running agents to finish')}`;
}

/** The restart row's headline (relay-restart-ui.js renders the whole row). */
export function relayShutdownBannerText(state) {
  if (!isRelayShutdownPending(state)) return '';
  return relayRestartHeadline(state);
}

function ensureBanner() {
  let banner = document.getElementById(BANNER_ID);
  if (banner) return banner;
  banner = document.createElement('div');
  banner.id = BANNER_ID;
  banner.setAttribute('role', 'status');
  banner.setAttribute('aria-live', 'polite');
  document.body?.appendChild(banner);
  return banner;
}

function bannerRow({ text, cancelLabel, onCancel, key }) {
  const row = document.createElement('div');
  row.className = 'pending-action-row';
  row.dataset.pending = key;
  const label = document.createElement('span');
  label.className = 'pending-action-text';
  label.textContent = text;
  row.appendChild(label);
  if (cancelLabel && typeof onCancel === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'relay-toast-action pending-action-cancel';
    btn.textContent = cancelLabel;
    btn.disabled = cancelInFlight;
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void onCancel();
    });
    row.appendChild(btn);
  }
  return row;
}

async function runCancelHostSuspend() {
  if (cancelInFlight) return;
  cancelInFlight = true;
  renderPendingActionBanner();
  try {
    const result = await cancelHostSuspend();
    if (!result?.ok) {
      showTransientRelayNotice(t('bots.suspend.cancelFailed', 'Failed to cancel the queued suspend.'), 5000);
      return;
    }
    if (result.state) applyHostSuspendState(result.state);
    showTransientRelayNotice(result.cancelled ? t('bots.suspend.cancelled', 'Queued host suspend cancelled.') : t('bots.suspend.nonePending', 'No host suspend was pending.'), 4000);
  } finally {
    cancelInFlight = false;
    renderPendingActionBanner();
  }
}

function syncCountdownTimer() {
  const needsTicker = isHostSuspendPending() && String(hostSuspendState?.status || '') === 'countdown' && hostSuspendState?.fireAt;
  if (needsTicker && !countdownTimer) {
    countdownTimer = setInterval(() => renderPendingActionBanner(), 1000);
  } else if (!needsTicker && countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
  // The restart's waited time ticks in place: rebuilding the row every
  // second would swallow a click on its buttons.
  const needsWaitedTicker = String(relayShutdownState?.status || '') === 'queued';
  if (needsWaitedTicker && !waitedTimer) {
    waitedTimer = setInterval(() => refreshRelayRestartWaitedLabels(relayShutdownState), 15_000);
    waitedTimer?.unref?.();
  } else if (!needsWaitedTicker && waitedTimer) {
    clearInterval(waitedTimer);
    waitedTimer = null;
  }
}

const relayRestartHandlers = {
  onOpen: (conversationId) => {
    if (conversationId && typeof window.openConversation === 'function') void window.openConversation(conversationId);
  },
  onRestartNow: () => openRestartNowConfirmation(relayShutdownState),
  onKeepWaiting: () => keepWaitingForQueuedRelayRestart(),
  onCancel: () => cancelQueuedRelayRestart(),
};

export function renderPendingActionBanner() {
  if (typeof document === 'undefined') return;
  const rows = [];
  const heldRow = maintenanceHoldRow();
  if (heldRow) rows.push(heldRow);
  if (isHostSuspendPending()) {
    rows.push(bannerRow({
      key: 'host-suspend',
      text: hostSuspendBannerText(hostSuspendState),
      cancelLabel: String(hostSuspendState?.status || '') === 'suspending' ? '' : t('common.action.cancel', 'Cancel'),
      onCancel: runCancelHostSuspend,
    }));
  }
  if (isRelayShutdownPending()) {
    rows.push(renderRelayRestartRow(relayShutdownState, {
      handlers: relayRestartHandlers,
      busy: isRelayRestartRequestInFlight(),
    }));
  }
  const banner = document.getElementById(BANNER_ID) || (rows.length ? ensureBanner() : null);
  if (!banner) return;
  banner.replaceChildren(...rows);
  banner.classList.toggle('visible', rows.length > 0);
  banner.hidden = rows.length === 0;
  syncMenuLabels();
  syncCountdownTimer();
}

function syncMenuLabels() {
  const suspendBtn = document.getElementById(SUSPEND_MENU_ID);
  if (suspendBtn) suspendBtn.textContent = isHostSuspendPending() ? SUSPEND_MENU_PENDING_LABEL() : SUSPEND_MENU_LABEL();
  const restartBtn = document.getElementById(RESTART_MENU_ID);
  if (restartBtn) restartBtn.textContent = isRelayShutdownPending() ? RESTART_MENU_PENDING_LABEL() : RESTART_MENU_LABEL();
}

export function applyHostSuspendState(state) {
  const previous = hostSuspendState;
  hostSuspendState = state && typeof state === 'object' ? state : null;
  if (isHostSuspendPending(previous) && !isHostSuspendPending(hostSuspendState) && hostSuspendState?.lastError) {
    showTransientRelayNotice(t('bots.suspend.failed', 'Host suspend failed: {error}', { error: hostSuspendState.lastError }), 8000);
  }
  renderPendingActionBanner();
}

export function applyRelayShutdownState(state) {
  relayShutdownState = state && typeof state === 'object' ? state : null;
  noteRelayRestartStateForDialogs(relayShutdownState);
  renderPendingActionBanner();
}

/** GET /api/status carries both states (and the storage hold's); the poll keeps late clients honest. */
export function applyPendingActionsFromStatus(status) {
  if (!status || typeof status !== 'object') return;
  applyStorageHoldFromStatus(status);
  applyMaintenanceHoldFromStatus(status);
  if ('hostSuspend' in status) hostSuspendState = status.hostSuspend || null;
  if ('relayShutdown' in status) {
    const next = status.relayShutdown ? { ...status.relayShutdown } : null;
    if (next && !next.queue) {
      next.queue = {
        pendingCount: Number(status.pendingCount || 0),
        processingCount: Number(status.processingCount || 0),
        parkedCount: Number(status.parkedCount || 0),
      };
    }
    relayShutdownState = next;
  }
  renderPendingActionBanner();
}

export function initHostSuspendUi() {
  // A cancel, keep-waiting or restart-now answer carries the new state.
  setRelayRestartStateSink((state, { rerenderOnly = false } = {}) => {
    if (rerenderOnly) renderPendingActionBanner();
    else applyRelayShutdownState(state);
  });
  setMaintenanceHoldRender(renderPendingActionBanner);
  renderPendingActionBanner();
}

export function __resetHostSuspendUiForTests() {
  hostSuspendState = null;
  relayShutdownState = null;
  cancelInFlight = false;
  if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
  if (waitedTimer) { clearInterval(waitedTimer); waitedTimer = null; }
  document.getElementById(BANNER_ID)?.remove();
  syncMenuLabels();
}
