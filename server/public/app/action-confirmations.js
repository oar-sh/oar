import {
  currentConvId,
  conversations,
  escHtml,
  openSummaryModal,
  closeSummaryModal,
  setSummaryModalLoading,
  renderSummaryModalContent,
  summaryModalState,
  showTransientRelayNotice,
} from './store.js';
import {
  killSessionWorker,
  requestRelayRestart,
  requestHostSuspend,
  getHostSuspendState,
  cancelHostSuspend,
  requestQueueEmpty,
  refreshWorkspaceRootHints,
} from './api-client.js';
import { isSuspendHostActionVisible } from './settings-modal.js';
import { describeRelayRestartError } from './relay-restart-error.mjs';
import { initRelayRestartUi, openRestartRelayConfirmation } from './relay-restart-ui.js';
import {
  applyHostSuspendState,
  describeHostSuspendBlocker,
  formatCountdown,
  isHostSuspendPending,
} from './host-suspend-ui.js';
import { t, tp } from './i18n-core.mjs';

// A translated sentence as HTML with its one {name} in <strong>: the text and
// the value are both escaped. t() without params keeps the {name} in place.
// A function replacer, so `$` patterns in the value ("$&", "$$") stay as typed.
export function withStrong(template, name, value) {
  return escHtml(template).replace(`{${name}}`, () => `<strong>${escHtml(value)}</strong>`);
}

const cancelText = () => escHtml(t('common.action.cancel', 'Cancel'));
const closeText = () => escHtml(t('common.action.close', 'Close'));
const noSessionText = () => t('bots.kill.noSession', 'No active session is bound to this conversation.');
const suspendSubtitle = () => t('bots.suspend.subtitle', 'Suspend-to-RAM once agents are done');

let killSessionInFlight = false;
let restartRelayInFlight = false;
let suspendHostInFlight = false;
let emptyQueueInFlight = false;

let menuDeps = {
  lockChatActionsMenuShield: () => {},
  closeChatActionsMenu: () => {},
  syncQueueStatusMenuEntry: () => {},
  refreshSessionWorkerStatus: () => Promise.resolve(),
};

function getCurrentConversationSessionInfo() {
  const convId = String(currentConvId || '').trim();
  if (!convId) return null;
  const conversation = conversations[convId] || {};
  const sdkSessionId = String(conversation.sdkSessionId || '').trim();
  if (!sdkSessionId) return null;
  const title = String(conversation.title || document.getElementById('chat-title')?.textContent || convId).trim() || convId;
  return {
    conversationId: convId,
    sdkSessionId,
    title,
  };
}

export function openKillSessionConfirmation() {
  const info = getCurrentConversationSessionInfo();
  if (!info) {
    showTransientRelayNotice(noSessionText());
    return;
  }
  const killText = t('bots.kill.title', 'Kill session');
  openSummaryModal({
    title: killText,
    subtitle: info.sdkSessionId,
    kind: 'kill-session',
    bodyHtml: `
      <p>${withStrong(t('bots.kill.question', 'Kill the session for {title}?'), 'title', info.title)}</p>
      <p>${escHtml(t('bots.kill.help', 'This stops the current worker and any active turn will need a manual retry or a new message.'))}</p>
      <div class="summary-modal-actions">
        <button class="chat-title-action-btn danger-btn" type="button" onclick="confirmKillCurrentSession()">☠️ ${escHtml(killText)}</button>
        <button class="chat-title-action-btn" type="button" onclick="closeSummaryModal()">${cancelText()}</button>
      </div>
    `,
  });
}

export async function confirmKillCurrentSession() {
  if (killSessionInFlight) return;
  const info = getCurrentConversationSessionInfo();
  if (!info) {
    closeSummaryModal();
    showTransientRelayNotice(noSessionText());
    return;
  }
  killSessionInFlight = true;
  setSummaryModalLoading(true);
  try {
    const result = await killSessionWorker(info.sdkSessionId, {
      conversationId: info.conversationId,
      title: info.title,
    });
    closeSummaryModal();
    if (!result?.ok) {
      alert(t('bots.kill.failed', 'Failed to kill session'));
      return;
    }
    const statusText = result.processStatus === 'killed'
      ? t('bots.kill.killed', 'Session killed.')
      : t('bots.kill.cleared', 'Session state cleared; no live worker process was found.');
    showTransientRelayNotice(statusText);
    await menuDeps.refreshSessionWorkerStatus().catch(() => {});
  } finally {
    killSessionInFlight = false;
    setSummaryModalLoading(false);
  }
}

// ︙ → Restart web relay first shows what the restart would wait for and
// leave running (relay-restart-ui.js); its buttons land in
// confirmRestartWebRelay below or in confirmRestartRelayNow.
export { openRestartRelayConfirmation };

export function openEmptyQueueConfirmation() {
  menuDeps.lockChatActionsMenuShield(350);
  menuDeps.closeChatActionsMenu();
  openSummaryModal({
    title: t('bots.queue.title', 'Empty queue'),
    subtitle: t('bots.queue.subtitle', 'Calls localhost {route}', { route: '/api/queue/empty' }),
    kind: 'empty-queue',
    bodyHtml: `
      <p>${escHtml(t('bots.queue.question', 'Drop all queue rows in pending, processing, and parked states?'))}</p>
      <p>${escHtml(t('bots.queue.help', 'This is a local maintenance action and cannot be undone.'))}</p>
      <div class="summary-modal-actions">
        <button class="chat-title-action-btn danger-btn" type="button" onclick="confirmEmptyQueue()">🚮 ${escHtml(t('bots.queue.title', 'Empty queue'))}</button>
        <button class="chat-title-action-btn" type="button" onclick="closeSummaryModal()">${cancelText()}</button>
      </div>
    `,
  });
}

const SUSPEND_MODAL_KIND = 'suspend-host';

/**
 * Body of the Suspend host modal for one activity snapshot. Pure so the three
 * shapes (idle, busy, already pending) are unit-testable without a DOM.
 */
export function renderSuspendHostModalBody({ state = null, blockers = [], supported = true } = {}) {
  const list = Array.isArray(blockers) ? blockers : [];
  const items = list.map((b) => `<li>${escHtml(describeHostSuspendBlocker(b))}</li>`).join('');
  if (!supported) {
    return `
      <p>${escHtml(t('bots.suspend.unsupported', 'Host suspend is only available when the relay runs on Windows.'))}</p>
      <div class="summary-modal-actions">
        <button class="chat-title-action-btn" type="button" onclick="closeSummaryModal()">${closeText()}</button>
      </div>`;
  }
  if (isHostSuspendPending(state)) {
    const status = String(state?.status || '');
    const countdown = status === 'countdown' ? formatCountdown(state.fireAt) : null;
    const headline = status === 'suspending'
      ? `<p>${escHtml(t('bots.suspend.suspendingNow', 'The host is suspending now.'))}</p>`
      : status === 'countdown'
        ? `<p>${withStrong(t('bots.suspend.countdownModal', 'Everything is idle. The host suspends in {countdown} unless you cancel.'), 'countdown', countdown || t('bots.suspend.aMoment', 'a moment'))}</p>`
        : `<p>${escHtml(t('bots.suspend.alreadyQueued', 'A suspend is already queued. The PC will not go to sleep until these finish, then after 2 minutes of quiet:'))}</p>`;
    return `
      ${headline}
      ${items ? `<ul class="suspend-host-blockers">${items}</ul>` : ''}
      <div class="summary-modal-actions">
        <button class="chat-title-action-btn danger-btn" type="button" onclick="cancelQueuedHostSuspend()"${status === 'suspending' ? ' disabled data-keep-disabled="1"' : ''}>${escHtml(t('bots.suspend.cancelQueued', 'Cancel queued suspend'))}</button>
        <button class="chat-title-action-btn" type="button" onclick="closeSummaryModal()">${closeText()}</button>
      </div>`;
  }
  if (!list.length) {
    return `
      <p>${escHtml(t('bots.suspend.question', 'Put this PC to sleep?'))}</p>
      <p>${withStrong(t('bots.suspend.idleHelp', 'Nothing is running. The host suspends {delay} after you confirm; a banner with a countdown lets you cancel until then.'), 'delay', t('bots.suspend.delay', '30 seconds'))}</p>
      <div class="summary-modal-actions">
        <button class="chat-title-action-btn" type="button" onclick="confirmSuspendHost()">💤 ${escHtml(t('bots.suspend.menu', 'Suspend host'))}</button>
        <button class="chat-title-action-btn" type="button" onclick="closeSummaryModal()">${cancelText()}</button>
      </div>`;
  }
  return `
    <p><strong>${escHtml(t('bots.suspend.busyLead', 'Agents are still active.'))}</strong> ${escHtml(t('bots.suspend.busyHelp', 'The PC will not suspend until these finish, then after 2 minutes of quiet:'))}</p>
    <ul class="suspend-host-blockers">${items}</ul>
    <p>${escHtml(t('bots.suspend.busyCancel', 'You can cancel the queued suspend from the banner or this menu at any time.'))}</p>
    <div class="summary-modal-actions">
      <button class="chat-title-action-btn" type="button" onclick="confirmSuspendHost()">💤 ${escHtml(t('bots.suspend.whenIdle', 'Suspend when idle'))}</button>
      <button class="chat-title-action-btn" type="button" onclick="closeSummaryModal()">${cancelText()}</button>
    </div>`;
}

async function loadSuspendHostModal() {
  const result = await getHostSuspendState();
  if (summaryModalState.kind !== SUSPEND_MODAL_KIND) return;
  if (!result?.ok) {
    renderSummaryModalContent({
      title: t('bots.suspend.menu', 'Suspend host'),
      subtitle: suspendSubtitle(),
      kind: SUSPEND_MODAL_KIND,
      refresh: loadSuspendHostModal,
      bodyHtml: `
        <div class="summary-error">${escHtml(t('bots.suspend.readFailed', 'Could not read what is running right now.'))}</div>
        <div class="summary-modal-actions">
          <button class="chat-title-action-btn" type="button" onclick="closeSummaryModal()">${closeText()}</button>
        </div>`,
    });
    return;
  }
  if (result.state) applyHostSuspendState(result.state);
  renderSummaryModalContent({
    title: t('bots.suspend.menu', 'Suspend host'),
    subtitle: isHostSuspendPending(result.state) ? t('bots.suspend.subtitleQueued', 'Suspend queued') : suspendSubtitle(),
    kind: SUSPEND_MODAL_KIND,
    refresh: loadSuspendHostModal,
    bodyHtml: renderSuspendHostModalBody({
      state: result.state,
      blockers: result.blockers,
      supported: result.supported !== false,
    }),
  });
}

export function openSuspendHostConfirmation() {
  if (!isSuspendHostActionVisible() && !isHostSuspendPending()) return;
  menuDeps.lockChatActionsMenuShield(350);
  menuDeps.closeChatActionsMenu();
  openSummaryModal({
    title: t('bots.suspend.menu', 'Suspend host'),
    subtitle: suspendSubtitle(),
    kind: SUSPEND_MODAL_KIND,
    refresh: loadSuspendHostModal,
    bodyHtml: `<div class="summary-loading">${escHtml(t('bots.suspend.checking', 'Checking what is still running…'))}</div>`,
  });
  setSummaryModalLoading(true);
  loadSuspendHostModal().catch(() => {
    if (summaryModalState.kind !== SUSPEND_MODAL_KIND) return;
    renderSummaryModalContent({
      title: t('bots.suspend.menu', 'Suspend host'),
      kind: SUSPEND_MODAL_KIND,
      bodyHtml: `
        <div class="summary-error">${escHtml(t('bots.suspend.readFailed', 'Could not read what is running right now.'))}</div>
        <div class="summary-modal-actions">
          <button class="chat-title-action-btn" type="button" onclick="closeSummaryModal()">${closeText()}</button>
        </div>`,
    });
  });
  window.setTimeout(() => {
    const modal = document.getElementById('summary-modal');
    const classVisible = !!modal?.classList?.contains('visible');
    const ariaVisible = String(modal?.getAttribute('aria-hidden') || 'true') === 'false';
    const displayVisible = modal ? window.getComputedStyle(modal).display !== 'none' : false;
    if (classVisible && ariaVisible && displayVisible) return;
    const confirmed = window.confirm(t('bots.suspend.confirmFallback', 'Put this PC to sleep once all agents are done?\n\nThe suspend is queued and fires after everything has been idle.'));
    if (!confirmed) return;
    confirmSuspendHost().catch(() => {});
  }, 90);
}

export async function confirmSuspendHost() {
  if (!isSuspendHostActionVisible()) return;
  if (suspendHostInFlight) return;
  suspendHostInFlight = true;
  setSummaryModalLoading(true);
  try {
    const result = await requestHostSuspend({
      reason: 'manual-suspend',
      requestedBy: 'localhost-api',
    });
    closeSummaryModal();
    if (!result?.ok) {
      alert(t('bots.suspend.queueFailed', 'Failed to queue host suspend'));
      return;
    }
    if (result.state) applyHostSuspendState(result.state);
    const status = String(result.state?.status || '');
    if (result.alreadyPending) {
      showTransientRelayNotice(t('bots.suspend.alreadyQueuedNotice', 'A host suspend is already queued.'), 5000);
    } else if (status === 'countdown') {
      showTransientRelayNotice(t('bots.suspend.queuedIdle', 'Host suspend queued: everything is idle, sleeping in 30 seconds. Cancel from the banner.'), 7000);
    } else {
      showTransientRelayNotice(t('bots.suspend.queuedBusy', 'Host suspend queued: the PC sleeps once all agents are done.'), 7000);
    }
  } finally {
    suspendHostInFlight = false;
    setSummaryModalLoading(false);
  }
}

export async function cancelQueuedHostSuspend() {
  if (suspendHostInFlight) return;
  suspendHostInFlight = true;
  setSummaryModalLoading(true);
  try {
    const result = await cancelHostSuspend();
    closeSummaryModal();
    if (!result?.ok) {
      alert(t('bots.suspend.cancelQueuedFailed', 'Failed to cancel the queued host suspend'));
      return;
    }
    if (result.state) applyHostSuspendState(result.state);
    showTransientRelayNotice(result.cancelled ? t('bots.suspend.cancelled', 'Queued host suspend cancelled.') : t('bots.suspend.nonePending', 'No host suspend was pending.'), 4000);
  } finally {
    suspendHostInFlight = false;
    setSummaryModalLoading(false);
  }
}

export async function confirmEmptyQueue() {
  if (emptyQueueInFlight) return;
  emptyQueueInFlight = true;
  setSummaryModalLoading(true);
  try {
    let result = null;
    try {
      result = await requestQueueEmpty({
        reason: 'manual-empty-queue',
        requestedBy: 'localhost-api',
      });
    } catch (error) {
      closeSummaryModal();
      alert(t('bots.queue.failedWith', 'Failed to empty queue: {error}', { error: error?.message || t('common.error.unknown', 'unknown error') }));
      return;
    }
    closeSummaryModal();
    if (!result?.ok) {
      alert(t('bots.queue.failed', 'Failed to empty queue'));
      return;
    }
    const droppedCount = Number(result.droppedCount || 0);
    if (droppedCount <= 0) {
      showTransientRelayNotice(t('bots.queue.alreadyEmpty', 'Queue is already empty.'));
    } else {
      showTransientRelayNotice(tp('bots.queue.emptied', { one: 'Queue emptied: dropped {count} row.', other: 'Queue emptied: dropped {count} rows.' }, { count: droppedCount }), 6000);
    }
    const status = await refreshWorkspaceRootHints();
    menuDeps.syncQueueStatusMenuEntry(status);
  } finally {
    emptyQueueInFlight = false;
    setSummaryModalLoading(false);
  }
}

/** A failed restart request: a refusal as an alert, no answer as a notice. */
export function showRelayRestartRequestError(error) {
  const { kind, text } = describeRelayRestartError(error);
  if (kind === 'refused') alert(text);
  else showTransientRelayNotice(text, 9000);
}

export async function confirmRestartWebRelay() {
  if (restartRelayInFlight) return;
  restartRelayInFlight = true;
  setSummaryModalLoading(true);
  try {
    let result = null;
    try {
      result = await requestRelayRestart({
        reason: 'manual-restart',
        requestedBy: 'localhost-api',
        restart: true,
      });
    } catch (error) {
      closeSummaryModal();
      showRelayRestartRequestError(error);
      return;
    }
    closeSummaryModal();
    if (!result?.ok) {
      alert(t('bots.restart.queueFailed', 'Failed to queue relay restart'));
      return;
    }
    if (result.accepted === false) {
      showTransientRelayNotice(t('bots.restart.already', 'Relay is already shutting down/restarting.'), 7000);
      return;
    }
    if (result.status === 'shutting_down') {
      showTransientRelayNotice(t('bots.restart.now', 'Nothing was running: the relay is restarting now.'), 7000);
      return;
    }
    const queue = result.queue || {};
    showTransientRelayNotice(
      t('bots.restart.queued', 'Relay restart queued (pending={pending}, processing={processing}).', { pending: Number(queue.pendingCount || 0), processing: Number(queue.processingCount || 0) }),
      7000,
    );
  } finally {
    restartRelayInFlight = false;
    setSummaryModalLoading(false);
  }
}

export function initActionConfirmations({
  lockChatActionsMenuShield,
  closeChatActionsMenu,
  syncQueueStatusMenuEntry,
  refreshSessionWorkerStatus,
  exposeOnWindow = true,
} = {}) {
  menuDeps = {
    lockChatActionsMenuShield: typeof lockChatActionsMenuShield === 'function' ? lockChatActionsMenuShield : menuDeps.lockChatActionsMenuShield,
    closeChatActionsMenu: typeof closeChatActionsMenu === 'function' ? closeChatActionsMenu : menuDeps.closeChatActionsMenu,
    syncQueueStatusMenuEntry: typeof syncQueueStatusMenuEntry === 'function' ? syncQueueStatusMenuEntry : menuDeps.syncQueueStatusMenuEntry,
    refreshSessionWorkerStatus: typeof refreshSessionWorkerStatus === 'function' ? refreshSessionWorkerStatus : menuDeps.refreshSessionWorkerStatus,
  };
  // The restart confirmations' and banner's inline handlers live on window
  // either way (bootstrap exposes this module's own).
  initRelayRestartUi();
  if (!exposeOnWindow) return;
  window.openKillSessionConfirmation = openKillSessionConfirmation;
  window.openRestartRelayConfirmation = openRestartRelayConfirmation;
  window.openEmptyQueueConfirmation = openEmptyQueueConfirmation;
  window.openSuspendHostConfirmation = openSuspendHostConfirmation;
  window.confirmKillCurrentSession = confirmKillCurrentSession;
  window.confirmRestartWebRelay = confirmRestartWebRelay;
  window.confirmSuspendHost = confirmSuspendHost;
  window.cancelQueuedHostSuspend = cancelQueuedHostSuspend;
  window.confirmEmptyQueue = confirmEmptyQueue;
}
