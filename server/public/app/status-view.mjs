import {
  activeRuntimeSessionCount,
  runtimeSessionBindingCount,
  cliOnline,
  currentConvId,
  escHtml,
  relayOnline,
  sessionWorkerStates,
  setCurrentConv,
} from './store.js';
import { createInfiniteLoader } from './infinite-loader.js';
import { fmtDate, t, tp } from './i18n-core.mjs';
import { loadServerStatusEventPage } from './api-client.js';
import {
  clearStatusEvents,
  loadStatusEventPage,
  mergeStatusEvents,
  STATUS_EVENT_TIME,
  subscribeStatusEvents,
} from './status-store.mjs';

// common.sep.*: a language sets its own list, clause and label punctuation
// ("a, b", "label: value"); English keeps RC3's.
const sepList = (items) => (items.length ? items.map((item) => String(item ?? '')).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })) : '');

// An event's source is a protocol id; the view shows its label (RC3 showed the id itself).
function eventSourceLabel(source) {
  const id = String(source || 'client');
  if (id === 'server') return t('usage.status.source.server', 'server');
  if (id === 'client') return t('usage.status.source.client', 'client');
  return id;
}

export const STATUS_CONVERSATION_ID = '__client_status__';
const STATUS_SCROLL_STORAGE_KEY = 'copilot_status_history_scroll';
const STATUS_BOTTOM_THRESHOLD_PX = 24;

let statusViewActive = false;
let previousConversationId = '';
let events = [];
let unsubscribe = null;
let statusViewGeneration = 0;
let statusRenderFrame = 0;
let statusScrollBound = false;
let statusLinkBound = false;

function isNearStatusBottom(host) {
  return !!host && (host.scrollHeight - host.clientHeight - host.scrollTop) <= STATUS_BOTTOM_THRESHOLD_PX;
}

function formatValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value?.message) return String(value.message);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function formatStatusEvent(event) {
  const details = event?.details || {};
  const type = String(event?.type || 'event');
  if (type.startsWith('console-')) {
    return (details.arguments || []).map(formatValue).filter(Boolean).join(' ');
  }
  const unknown = () => t('usage.status.unknown', 'unknown');
  if (type === 'relay-connected') return t('usage.status.relayConnected', 'Web relay connected');
  if (type === 'relay-unreachable') return t('usage.status.relayUnreachable', 'Web relay unreachable');
  if (type === 'cli-connected') return t('usage.status.cliConnected', 'CLI connected');
  if (type === 'cli-unreachable') return t('usage.status.cliOffline', 'CLI offline');
  if (type === 'relay-reconnect-forced') return t('usage.status.reconnectForced', 'Web relay reconnect forced by watchdog');
  if (type === 'foreground-recovery-skipped') {
    return t('usage.status.recoverySkipped', 'Foreground recovery skipped, one already running ({reason})', { reason: details.reason || unknown() });
  }
  if (type === 'foreground-recovery-timeout') {
    return t('usage.status.recoveryTimeout', 'Foreground recovery timed out after {seconds}s ({reason})', { seconds: Math.round(Number(details.timeoutMs || 0) / 1000), reason: details.reason || unknown() });
  }
  if (type === 'push-dispatched') {
    const failures = Number(details.failed || 0);
    const sent = t('usage.status.pushSent', 'Push sent for {event} to {count} device(s)', { event: details.eventType || 'event', count: Number(details.sent || 0) });
    return failures ? t('usage.status.pushSentFailed', '{sent}, {count} failed', { sent, count: failures }) : sent;
  }
  if (type === 'push-suppressed') {
    return t('usage.status.pushSuppressed', 'Push suppressed for {event} (a device is active)', { event: details.eventType || 'event' });
  }
  if (type === 'push-subscription-pruned') {
    const parts = [details.label || details.deviceId || t('usage.status.unknownDevice', 'unknown device')];
    if (details.statusCode) parts.push(`HTTP ${details.statusCode}`);
    if (details.failureCount) parts.push(tp('usage.status.consecutiveFailures', { other: '{count} consecutive failures' }, { count: Number(details.failureCount) }));
    return t('usage.status.pushPruned', 'Push subscription removed ({details})', { details: sepList(parts) });
  }
  if (type === 'client-error') return t('usage.status.clientError', 'Error: {message}', { message: formatValue(details.message || details.error) });
  if (type === 'unhandled-rejection') return t('usage.status.unhandledRejection', 'Unhandled rejection: {reason}', { reason: formatValue(details.reason) });
  if (type === 'shared-access-opened') {
    return t('usage.status.sharedOpened', 'Shared conversation opened ({share}) from {ip}', {
      share: details.shareId || t('usage.status.unknownShare', 'unknown share'),
      ip: details.viewerIp || unknown(),
    });
  }
  return formatValue(details);
}

function formatStatusEventHtml(event) {
  const details = event?.details || {};
  const type = String(event?.type || 'event');
  if (type === 'shared-access-opened') {
    const shareId = String(details.shareId || '').trim() || t('usage.status.unknownShare', 'unknown share');
    const viewerIp = String(details.viewerIp || '').trim() || t('usage.status.unknown', 'unknown');
    const conversationId = String(details.conversationId || '').trim();
    const conversationAttr = conversationId
      ? ` data-conversation-id="${escHtml(conversationId)}"`
      : '';
    // The catalog's text with escaped values; the link is OAR's own markup.
    return escHtml(t('usage.status.sharedOpened', 'Shared conversation opened ({share}) from {ip}', { share: '\u0000', ip: viewerIp }))
      .replace('\u0000', `<a href="#" class="status-share-link"${conversationAttr}>${escHtml(shareId)}</a>`);
  }
  return escHtml(formatStatusEvent(event));
}

function renderStatusHeader() {
  if (!statusViewActive) return;
  const title = document.getElementById('chat-title');
  const metadata = document.getElementById('chat-title-cwd');
  const usage = document.getElementById('chat-title-session-usage');
  if (title) {
    const relayState = relayOnline ? t('usage.status.reachable', 'Reachable') : t('usage.status.unreachable', 'Unreachable');
    const cliState = cliOnline ? t('common.status.online', 'Online') : t('common.status.offline', 'Offline');
    title.innerHTML = `${escHtml(t('usage.status.relayTitle', 'Web Relay Status:'))} <span class="${relayOnline ? 'status-online' : 'status-offline'}">${escHtml(relayState)}</span> | CLI: <span class="${cliOnline ? 'status-online' : 'status-offline'}">${escHtml(cliState)}</span>`;
  }
  if (metadata) {
    const allWorkers = Array.from(sessionWorkerStates.values());
    const assignedOnline = Number(activeRuntimeSessionCount || 0);
    const onlineTotal = allWorkers.reduce((count, worker) => {
      const status = String(worker?.status || '').trim().toLowerCase();
      return count + ((status === 'starting' || status === 'ready' || status === 'processing') ? 1 : 0);
    }, 0);
    const unassignedOnline = Math.max(0, onlineTotal - assignedOnline);
    const online = unassignedOnline
      ? t('usage.status.workersOnlineUnassigned', 'Workers online: {count} (+{unassigned} unassigned) (total: {total})', { count: assignedOnline, unassigned: unassignedOnline, total: sessionWorkerStates.size })
      : t('usage.status.workersOnline', 'Workers online: {count} (total: {total})', { count: assignedOnline, total: sessionWorkerStates.size });
    metadata.textContent = [
      online,
      t('usage.status.activeRuntime', 'Active runtime sessions: {count}', { count: assignedOnline }),
      t('usage.status.bindings', 'Total session bindings: {count}', { count: Number(runtimeSessionBindingCount || 0) }),
    ].join(' | ');
    metadata.hidden = false;
  }
  if (usage) {
    usage.textContent = '';
    usage.hidden = true;
  }
  const primary = document.getElementById('chat-title-primary');
  if (primary && !document.getElementById('clear-status-events')) {
    const clearButton = document.createElement('button');
    clearButton.id = 'clear-status-events';
    clearButton.type = 'button';
    clearButton.textContent = t('usage.status.clearLogs', 'Clear local client logs');
    clearButton.title = t('usage.status.clearLogsTitle', 'Server status events are retained');
    clearButton.addEventListener('click', async () => {
      await clearStatusEvents();
      events = events.filter((event) => event?.source === 'server');
      localStorage.removeItem(STATUS_SCROLL_STORAGE_KEY);
      await refreshStatusEvents(statusViewGeneration);
    });
    primary.append(clearButton);
  }
}

function renderStatusView({ prepend = false, restoreScrollTop = null } = {}) {
  if (!statusViewActive) return;
  const host = document.getElementById('messages');
  if (!host) return;
  const previousHeight = host.scrollHeight;
  const previousTop = host.scrollTop;
  const followBottom = isNearStatusBottom(host);
  renderStatusHeader();
  const rows = events.map((event) => `
    <div class="status-event">
      <time>${escHtml(fmtDate(Number(event.timestamp || 0), STATUS_EVENT_TIME))}</time>
      <span class="status-event-source">${escHtml(eventSourceLabel(event.source))}</span>
      <code>${formatStatusEventHtml(event)}</code>
    </div>
  `).join('');
  host.innerHTML = `
    <section class="status-view" aria-live="polite">
      <div class="status-events">${rows || `<p class="status-empty">${escHtml(t('usage.status.empty', 'No status events recorded.'))}</p>`}</div>
    </section>
  `;
  if (Number.isFinite(restoreScrollTop)) {
    host.scrollTop = Math.max(0, restoreScrollTop);
  } else if (prepend) {
    host.scrollTop = Math.max(0, previousTop + host.scrollHeight - previousHeight);
  } else if (followBottom) {
    host.scrollTop = host.scrollHeight;
  } else {
    host.scrollTop = previousTop;
  }
}

function scheduleStatusHistoryBoundaryCheck() {
  if (statusRenderFrame) return;
  statusRenderFrame = requestAnimationFrame(() => {
    statusRenderFrame = 0;
    if (!statusViewActive) return;
    const host = document.getElementById('messages');
    if (host) void statusHistoryLoader.handleBoundaryDistance(host.scrollTop);
  });
}

function emptyStatusEventPage() {
  return {
    items: [],
    hasMore: false,
    nextCursor: null,
  };
}

function statusTimelineCursor(clientPage, serverPage) {
  return {
    client: clientPage.nextCursor,
    clientExhausted: !clientPage.hasMore,
    server: serverPage.nextCursor,
    serverExhausted: !serverPage.hasMore,
  };
}

const statusHistoryLoader = createInfiniteLoader({
  fetchPage: async (cursor = {}) => {
    const [clientPage, serverPage] = await Promise.all([
      cursor.clientExhausted ? emptyStatusEventPage() : loadStatusEventPage({ before: cursor.client }),
      cursor.serverExhausted ? emptyStatusEventPage() : loadServerStatusEventPage({ before: cursor.server }),
    ]);
    return {
      items: mergeStatusEvents(clientPage.items, serverPage.items),
      hasMore: clientPage.hasMore || serverPage.hasMore,
      nextCursor: statusTimelineCursor(clientPage, serverPage),
    };
  },
  applyPage: async (page) => {
    events = mergeStatusEvents(events, page.items);
    renderStatusView({ prepend: true });
    scheduleStatusHistoryBoundaryCheck();
  },
});

async function refreshStatusEvents(generation) {
  const [clientPage, serverPage] = await Promise.all([
    loadStatusEventPage(),
    loadServerStatusEventPage(),
  ]);
  if (!statusViewActive || generation !== statusViewGeneration) return false;
  events = mergeStatusEvents(events, [...clientPage.items, ...serverPage.items]);
  statusHistoryLoader.reset({
    hasMore: clientPage.hasMore || serverPage.hasMore,
    nextCursor: statusTimelineCursor(clientPage, serverPage),
  });
  const savedScrollValue = localStorage.getItem(STATUS_SCROLL_STORAGE_KEY);
  const savedScrollTop = savedScrollValue === null ? null : Number(savedScrollValue);
  renderStatusView({ restoreScrollTop: Number.isFinite(savedScrollTop) ? savedScrollTop : null });
  scheduleStatusHistoryBoundaryCheck();
  return true;
}

function initStatusScrollPersistence() {
  if (statusScrollBound) return;
  statusScrollBound = true;
  document.getElementById('messages')?.addEventListener('scroll', () => {
    if (!statusViewActive) return;
    const host = document.getElementById('messages');
    if (!host) return;
    localStorage.setItem(STATUS_SCROLL_STORAGE_KEY, String(Math.max(0, host.scrollTop)));
    scheduleStatusHistoryBoundaryCheck();
  }, { passive: true });
}

function initStatusEventLinkActions() {
  if (statusLinkBound) return;
  statusLinkBound = true;
  document.getElementById('messages')?.addEventListener('click', async (event) => {
    const target = event.target instanceof Element ? event.target.closest('.status-share-link') : null;
    if (!target) return;
    event.preventDefault();
    const conversationId = String(target.getAttribute('data-conversation-id') || '').trim();
    if (!conversationId) return;
    leaveStatusView();
    await window.openConversation?.(conversationId, { restoreScroll: true });
  });
}

export function isStatusViewActive() {
  return statusViewActive;
}

export function leaveStatusView() {
  const wasActive = statusViewActive;
  statusViewGeneration += 1;
  statusViewActive = false;
  document.body.classList.remove('status-view-active');
  document.getElementById('input-area')?.removeAttribute('hidden');
  document.getElementById('pending-question-banner')?.removeAttribute('hidden');
  document.getElementById('clear-status-events')?.remove();
  const metadata = document.getElementById('chat-title-cwd');
  if (metadata) {
    metadata.textContent = '';
    metadata.hidden = true;
  }
  const usage = document.getElementById('chat-title-session-usage');
  if (usage) {
    usage.textContent = '';
    usage.hidden = true;
  }
  unsubscribe?.();
  unsubscribe = null;
  window.renderConvList?.();
  return wasActive;
}

/**
 * Nothing to go back to (opened with nothing open, as after an unknown
 * link): the header and the transcript give way to the empty screen.
 * Loaded on demand: the transcript's module is already in the page.
 */
async function showNothingOpen() {
  const { clearOpenConversation } = await import('./journal-view.js');
  clearOpenConversation({ history: false });
}

/**
 * Opens Status, or leaves it for the conversation it was opened from. Opened
 * from the Inbox there is none stored: `returnTo` (the session the history
 * stands on) is opened instead, so the transcript never keeps Status's rows.
 */
export async function toggleStatusView({ returnTo = '' } = {}) {
  if (statusViewActive) {
    leaveStatusView();
    const restoreId = previousConversationId || String(returnTo || '').trim();
    previousConversationId = '';
    if (restoreId) await window.openConversation?.(restoreId, { restoreScroll: true });
    else await showNothingOpen();
    return;
  }
  previousConversationId = String(currentConvId || '').trim();
  const generation = ++statusViewGeneration;
  statusViewActive = true;
  setCurrentConv(null);
  window.renderConvList?.();
  if (previousConversationId) localStorage.setItem('copilot_last_conv', previousConversationId);
  document.body.classList.add('status-view-active');
  renderStatusHeader();
  document.getElementById('pending-question-banner')?.setAttribute('hidden', '');
  document.getElementById('input-area')?.setAttribute('hidden', '');
  initStatusScrollPersistence();
  initStatusEventLinkActions();
  unsubscribe = subscribeStatusEvents((event) => {
    events = mergeStatusEvents(events, [event]);
    renderStatusView();
  });
  if (!await refreshStatusEvents(generation)) return;
  document.getElementById('sidebar')?.classList.remove('open');
  document.getElementById('sidebar-overlay')?.classList.remove('visible');
}
