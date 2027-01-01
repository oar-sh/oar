// A queued relay restart, as every device sees it, and the confirmations
// before one: which sessions it waits for (links), how long it has waited,
// that new messages are held, which background tasks survive, and — once the
// maximum wait ran out — the question: restart now, keep waiting, or cancel.
// The relay never restarts by itself past the wait
// (server/services/relay-restart-queue.mjs). The banner row lives in
// host-suspend-ui.js's #pending-action-banner; this module renders it.

import {
  escHtml,
  openSummaryModal,
  closeSummaryModal,
  renderSummaryModalContent,
  setSummaryModalLoading,
  summaryModalState,
  showTransientRelayNotice,
} from './store.js';
import {
  cancelRelayRestart,
  keepWaitingForRelayRestart,
  loadRelayRestartMaxWaitSetting,
  loadRelayRestartPreview,
  requestRelayRestart,
  updateRelayRestartMaxWaitSetting as requestRelayRestartMaxWaitSetting,
} from './api-client.js';
import { describeRelayRestartError } from './relay-restart-error.mjs';
import { t, tp } from './i18n-core.mjs';

const CONFIRM_KIND = 'restart-relay';
const NOW_KIND = 'restart-relay-now';
const LIST_LIMIT = 6;

const sessionCount = (count) => tp('relays.restart.sessions', { one: '{count} session', other: '{count} sessions' }, { count });
const turnCount = (count) => tp('relays.restart.runningTurns', { one: '{count} running turn', other: '{count} running turns' }, { count });
const messageCount = (count) => tp('relays.restart.messages', { one: '{count} message', other: '{count} messages' }, { count });
const taskCount = (count) => tp('relays.restart.backgroundTasks', { one: '{count} background task', other: '{count} background tasks' }, { count });
const turnsSuffix = (count) => tp('relays.restart.turnsSuffix', { other: '({count} turns)' }, { count });
const aSession = () => t('relays.restart.aSession', 'a session');

/** "less than a minute", "12 min", "1 h 5 min". */
export function formatWaited(ms) {
  const minutes = Math.floor(Math.max(0, Number(ms) || 0) / 60_000);
  if (minutes < 1) return t('relays.restart.lessThanMinute', 'less than a minute');
  if (minutes < 60) return t('relays.restart.minutes', '{minutes} min', { minutes });
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? t('relays.restart.hoursMinutes', '{hours} h {minutes} min', { hours, minutes: rest }) : t('relays.restart.hours', '{hours} h', { hours });
}

export function formatMaxWait(ms) {
  const value = Number(ms) || 0;
  return value > 0 ? formatWaited(value) : t('relays.restart.noLimit', 'no limit');
}

function isQueued(state) {
  return String(state?.status || '') === 'queued';
}

function actionOf(state) {
  return state?.action === 'restart' || state?.restart ? 'restart' : 'shutdown';
}

function waitingSessions(state) {
  return Array.isArray(state?.waitingFor) ? state.waitingFor : [];
}

function runningTurns(state) {
  const fromList = waitingSessions(state).reduce((sum, entry) => sum + (Number(entry?.turns) || 0), 0);
  return fromList || Number(state?.queue?.processingCount || 0);
}

/** The question is up: the maximum wait ran out and the relay asks. */
export function isRelayRestartAsking(state) {
  return isQueued(state) && !!state?.question;
}

/** The banner's first line, e.g. "🌄 Relay restart queued — waiting for 2 sessions". */
export function relayRestartHeadline(state) {
  const action = actionOf(state);
  const icon = action === 'restart' ? '🌄' : '⏻';
  const restart = action === 'restart';
  if (String(state?.status || '') === 'shutting_down') {
    return `${icon} ${restart ? t('relays.restart.restartingNow', 'Relay restarting now…') : t('relays.restart.shuttingDownNow', 'Relay shutting down now…')}`;
  }
  if (!isQueued(state)) return '';
  const sessions = waitingSessions(state).length;
  const turns = runningTurns(state);
  const what = sessions > 0 ? sessionCount(sessions) : turns > 0 ? turnCount(turns) : '';
  if (isRelayRestartAsking(state)) {
    const waited = formatMaxWait(state.maxWaitMs);
    if (restart) {
      return `${icon} ${what ? t('relays.restart.askRestartFor', 'The relay restart has waited {waited} for {what} — restart now, keep waiting or cancel?', { waited, what })
        : t('relays.restart.askRestart', 'The relay restart has waited {waited} — restart now, keep waiting or cancel?', { waited })}`;
    }
    return `${icon} ${what ? t('relays.restart.askShutdownFor', 'The relay shutdown has waited {waited} for {what} — shut down now, keep waiting or cancel?', { waited, what })
      : t('relays.restart.askShutdown', 'The relay shutdown has waited {waited} — shut down now, keep waiting or cancel?', { waited })}`;
  }
  if (!what) {
    return `${icon} ${restart ? t('relays.restart.queuedIdle', 'Relay restart queued — nothing is running, going ahead now')
      : t('relays.restart.shutdownQueuedIdle', 'Relay shutdown queued — nothing is running, going ahead now')}`;
  }
  return `${icon} ${restart ? t('relays.restart.queuedWaiting', 'Relay restart queued — waiting for {what}', { what })
    : t('relays.restart.shutdownQueuedWaiting', 'Relay shutdown queued — waiting for {what}', { what })}`;
}

/** "waited 12 min of 30 min", from the start of the current waiting period. */
export function relayRestartWaitedText(state, nowMs = Date.now()) {
  if (!isQueued(state)) return '';
  const since = Date.parse(String(state.waitingSince || state.requestedAt || ''));
  if (!Number.isFinite(since)) return '';
  const waited = formatWaited(nowMs - since);
  const limit = Number(state.maxWaitMs) || 0;
  if (isRelayRestartAsking(state)) return t('relays.restart.waited', 'waited {waited}', { waited });
  return limit > 0 ? t('relays.restart.waitedOf', 'waited {waited} of {limit}', { waited, limit: formatMaxWait(limit) })
    : t('relays.restart.waitedNoLimit', 'waited {waited}, no time limit', { waited });
}

// survives: true, false, or null for a task held since the last restart
// that its worker has not confirmed yet (nobody knows whether it runs).
function taskFate(task) {
  if (task?.survives === false) return t('relays.restart.taskMayStop', 'may stop');
  if (task?.survives == null) return t('relays.restart.taskUnconfirmed', 'not yet confirmed');
  return t('relays.restart.taskKeepsRunning', 'keeps running');
}

/** "2 background agents: export (keeps running)". */
export function describeRestartBackgroundTask(task) {
  const title = String(task?.title || '').trim() || aSession();
  const detail = String(task?.detail || '').trim() || taskCount(Number(task?.count) || 1);
  return t('relays.restart.taskLine', '{title} — {detail} ({fate})', { title, detail, fate: taskFate(task) });
}

function heldText(state) {
  const count = Number(state?.held?.count ?? (Number(state?.queue?.pendingCount || 0) + Number(state?.queue?.parkedCount || 0))) || 0;
  const restart = actionOf(state) === 'restart';
  if (count > 0) {
    return restart ? t('relays.restart.heldWaiting', 'New messages are held until the restart: {messages} waiting.', { messages: messageCount(count) })
      : t('relays.restart.heldWaitingShutdown', 'New messages are held until the shutdown: {messages} waiting.', { messages: messageCount(count) });
  }
  return restart ? t('relays.restart.held', 'New messages are held until the restart.') : t('relays.restart.heldShutdown', 'New messages are held until the shutdown.');
}

function sessionLink(entry, onOpen) {
  const link = document.createElement('a');
  link.href = '#';
  link.className = 'relay-restart-session-link';
  link.dataset.conversationId = String(entry?.conversationId || '');
  link.textContent = String(entry?.title || entry?.conversationId || aSession());
  link.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    onOpen?.(String(entry?.conversationId || ''));
  });
  return link;
}

function detailLine(className, label) {
  const line = document.createElement('div');
  line.className = `relay-restart-detail ${className}`;
  if (label) line.appendChild(document.createTextNode(label));
  return line;
}

function actionButton(label, className, onClick, disabled) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `relay-toast-action ${className}`;
  btn.textContent = label;
  btn.disabled = !!disabled;
  btn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    void onClick?.();
  });
  return btn;
}

/**
 * The banner row for a queued or starting restart. `handlers`: onOpen
 * (conversationId), onRestartNow, onKeepWaiting, onCancel; `busy` disables
 * the buttons while a request is in flight.
 */
export function renderRelayRestartRow(state, { nowMs = Date.now(), handlers = {}, busy = false } = {}) {
  const row = document.createElement('div');
  row.className = 'pending-action-row relay-restart-row';
  row.dataset.pending = 'relay-shutdown';
  if (isRelayRestartAsking(state)) row.dataset.asking = '1';
  const head = document.createElement('div');
  head.className = 'relay-restart-head';
  const text = document.createElement('span');
  text.className = 'pending-action-text';
  text.textContent = relayRestartHeadline(state);
  head.appendChild(text);
  const waited = relayRestartWaitedText(state, nowMs);
  if (waited) {
    const span = document.createElement('span');
    span.className = 'relay-restart-waited';
    span.textContent = `· ${waited}`;
    head.appendChild(span);
  }
  row.appendChild(head);
  if (!isQueued(state)) return row;

  const sessions = waitingSessions(state);
  if (sessions.length) {
    const line = detailLine('relay-restart-waiting-for', `${t('relays.restart.waitingFor', 'Waiting for:')} `);
    sessions.slice(0, LIST_LIMIT).forEach((entry, index) => {
      if (index) line.appendChild(document.createTextNode(', '));
      line.appendChild(sessionLink(entry, handlers.onOpen));
      const turns = Number(entry?.turns) || 0;
      if (turns > 1) line.appendChild(document.createTextNode(` ${turnsSuffix(turns)}`));
    });
    if (sessions.length > LIST_LIMIT) line.appendChild(document.createTextNode(`, ${t('relays.restart.more', '+{count} more', { count: sessions.length - LIST_LIMIT })}`));
    row.appendChild(line);
  }
  if (state.holdsNewTurns !== false) row.appendChild(detailLine('relay-restart-held', heldText(state)));
  const tasks = Array.isArray(state.backgroundTasks) ? state.backgroundTasks : [];
  if (tasks.length) {
    const line = detailLine('relay-restart-background', `${t('relays.restart.backgroundTasksLabel', 'Background tasks:')} `);
    tasks.slice(0, LIST_LIMIT).forEach((task, index) => {
      if (index) line.appendChild(document.createTextNode('; '));
      line.appendChild(sessionLink(task, handlers.onOpen));
      const detail = String(task?.detail || '').trim();
      line.appendChild(document.createTextNode(`${detail ? ` — ${detail}` : ''} (${taskFate(task)})`));
    });
    if (tasks.length > LIST_LIMIT) line.appendChild(document.createTextNode(`; ${t('relays.restart.more', '+{count} more', { count: tasks.length - LIST_LIMIT })}`));
    if (state.survival?.summary) line.title = String(state.survival.summary);
    row.appendChild(line);
  }

  const actions = document.createElement('div');
  actions.className = 'relay-restart-actions';
  const restart = actionOf(state) === 'restart';
  const nowLabel = restart ? t('relays.restart.restartNow', 'Restart now') : t('relays.restart.shutDownNow', 'Shut down now');
  actions.appendChild(actionButton(nowLabel, 'relay-restart-now', handlers.onRestartNow, busy));
  if (isRelayRestartAsking(state)) {
    actions.appendChild(actionButton(t('relays.restart.keepWaiting', 'Keep waiting ({wait})', { wait: formatMaxWait(state.maxWaitMs) }), 'relay-restart-keep-waiting', handlers.onKeepWaiting, busy));
  }
  actions.appendChild(actionButton(restart ? t('relays.restart.cancelRestart', 'Cancel restart') : t('relays.restart.cancelShutdown', 'Cancel shutdown'), 'pending-action-cancel', handlers.onCancel, busy));
  row.appendChild(actions);
  return row;
}

/** Updates the "waited …" labels in place, so the buttons are not rebuilt every second. */
export function refreshRelayRestartWaitedLabels(state, nowMs = Date.now(), root = document) {
  const text = relayRestartWaitedText(state, nowMs);
  for (const span of root?.querySelectorAll?.('.relay-restart-waited') || []) {
    span.textContent = text ? `· ${text}` : '';
  }
}

function listHtml(items) {
  return items.length ? `<ul class="suspend-host-blockers">${items.map((item) => `<li>${item}</li>`).join('')}</ul>` : '';
}

function sessionItemHtml(entry, suffix = '') {
  const title = escHtml(String(entry?.title || entry?.conversationId || aSession()));
  return `<strong>${title}</strong>${suffix ? ` ${escHtml(suffix)}` : ''}`;
}

function backgroundSectionHtml(picture) {
  const tasks = Array.isArray(picture?.backgroundTasks) ? picture.backgroundTasks : [];
  if (!tasks.length) return '';
  const survive = tasks.filter((task) => task?.survives === true);
  const stop = tasks.filter((task) => task?.survives === false);
  const unknown = tasks.filter((task) => task?.survives == null);
  const item = (task) => `<strong>${escHtml(String(task?.title || aSession()))}</strong> — ${escHtml(String(task?.detail || taskCount(Number(task?.count) || 1)))}`;
  let html = '';
  if (stop.length) html += `<p><strong>${escHtml(t('relays.restart.tasksMayStop', 'These background tasks may stop:'))}</strong></p>${listHtml(stop.map(item))}`;
  if (survive.length) html += `<p>${escHtml(t('relays.restart.tasksKeepRunning', 'These background tasks keep running:'))}</p>${listHtml(survive.map(item))}`;
  if (unknown.length) html += `<p>${escHtml(t('relays.restart.tasksUnconfirmed', 'Not yet confirmed by their worker since the last relay restart, so whether they still run is not known:'))}</p>${listHtml(unknown.map(item))}`;
  if (picture?.survival?.summary) html += `<p class="settings-help">${escHtml(picture.survival.summary)}</p>`;
  return `<div class="relay-restart-background-list">${html}</div>`;
}

/**
 * The body of the Restart web relay confirmation for one picture (from
 * GET /api/relay/shutdown). Pure so its shapes are unit-testable.
 */
export function renderRestartConfirmBody(picture = {}, { maxWaitMs = 0 } = {}) {
  const sessions = Array.isArray(picture?.waitingFor) ? picture.waitingFor : [];
  const heldCount = Number(picture?.held?.count || 0);
  const parts = [];
  if (sessions.length) {
    parts.push(`<p>${escHtml(t('relays.restart.confirmWaits', 'The restart waits until these running turns end:'))}</p>`);
    parts.push(listHtml(sessions.map((entry) => sessionItemHtml(entry, Number(entry?.turns) > 1 ? turnsSuffix(Number(entry.turns)) : ''))));
    const held = heldCount
      ? t('relays.restart.confirmHeldCount', 'Until then new messages are held ({messages} already waiting); they run after the restart.', { messages: messageCount(heldCount) })
      : t('relays.restart.confirmHeld', 'Until then new messages are held; they run after the restart.');
    const limit = Number(maxWaitMs) > 0
      ? t('relays.restart.confirmAsksAfter', 'After {wait} the banner asks whether to restart now, keep waiting or cancel.', { wait: formatMaxWait(maxWaitMs) })
      : t('relays.restart.confirmNoLimit', 'There is no time limit on the wait (Settings › Relays).');
    parts.push(`<p>${escHtml(held)} ${escHtml(limit)}</p>`);
  } else {
    parts.push(`<p>${escHtml(heldCount
      ? tp('relays.restart.confirmIdleHeld', { one: 'Nothing is running: the relay restarts at once, and the {count} waiting message run after it.', other: 'Nothing is running: the relay restarts at once, and the {count} waiting messages run after it.' }, { count: heldCount })
      : t('relays.restart.confirmIdle', 'Nothing is running: the relay restarts at once.'))}</p>`);
  }
  parts.push(backgroundSectionHtml(picture));
  const buttons = [];
  if (sessions.length) {
    buttons.push(`<button class="chat-title-action-btn" type="button" onclick="confirmRestartWebRelay()">🌄 ${escHtml(t('relays.restart.whenIdle', 'Restart when idle'))}</button>`);
    buttons.push(`<button class="chat-title-action-btn danger-btn" type="button" onclick="confirmRestartRelayNow()">${escHtml(t('relays.restart.restartNow', 'Restart now'))}</button>`);
  } else {
    buttons.push(`<button class="chat-title-action-btn" type="button" onclick="confirmRestartWebRelay()">🌄 ${escHtml(t('relays.restart.restartWebRelay', 'Restart web relay'))}</button>`);
  }
  buttons.push(`<button class="chat-title-action-btn" type="button" onclick="closeSummaryModal()">${escHtml(t('common.action.cancel', 'Cancel'))}</button>`);
  return `${parts.filter(Boolean).join('\n')}\n<div class="summary-modal-actions">${buttons.join('')}</div>`;
}

/** The body of the "Restart now" confirmation: what it does not wait for. */
export function renderRestartNowBody(picture = {}, { action = 'restart', offerCancel = false } = {}) {
  const sessions = Array.isArray(picture?.waitingFor) ? picture.waitingFor : [];
  const workersSurvive = picture?.survival?.workersSurvive !== false;
  const restart = action === 'restart';
  const parts = [];
  if (sessions.length) {
    const count = sessionCount(sessions.length);
    if (workersSurvive) {
      const lead = restart ? t('relays.restart.nowWithoutWaiting', 'Restart now without waiting for {sessions}:', { sessions: count })
        : t('relays.restart.shutdownNowWithoutWaiting', 'Shut down now without waiting for {sessions}:', { sessions: count });
      parts.push(`<p><strong>${escHtml(lead)}</strong></p>`);
      parts.push(listHtml(sessions.map((entry) => sessionItemHtml(entry, Number(entry?.turns) > 1 ? turnsSuffix(Number(entry.turns)) : ''))));
      parts.push(`<p>${escHtml(t('relays.restart.workersKeepRunning', 'Their workers keep running and report back to the restarted relay; the live output of these turns pauses while the relay is away, and a turn whose reply does not arrive has to be sent again.'))}</p>`);
    } else {
      const lead = restart ? t('relays.restart.nowMayCutOff', 'Restart now may cut off {sessions}:', { sessions: count })
        : t('relays.restart.shutdownNowMayCutOff', 'Shut down now may cut off {sessions}:', { sessions: count });
      parts.push(`<p><strong>${escHtml(lead)}</strong></p>`);
      parts.push(listHtml(sessions.map((entry) => sessionItemHtml(entry))));
      parts.push(`<p>${escHtml(t('relays.restart.workersMayStop', 'Their workers may stop with the relay; a turn whose worker stops ends without a reply.'))}</p>`);
    }
  } else {
    parts.push(`<p>${escHtml(t('relays.restart.noTurnRunning', 'No turn is running any more.'))}</p>`);
  }
  parts.push(backgroundSectionHtml(picture));
  const nowLabel = restart ? t('relays.restart.restartNow', 'Restart now') : t('relays.restart.shutDownNow', 'Shut down now');
  const cancelLabel = restart ? t('relays.restart.cancelRestart', 'Cancel restart') : t('relays.restart.cancelShutdown', 'Cancel shutdown');
  parts.push(`<div class="summary-modal-actions">
    <button class="chat-title-action-btn danger-btn" type="button" onclick="confirmRestartRelayNow()">${escHtml(nowLabel)}</button>
    ${offerCancel ? `<button class="chat-title-action-btn" type="button" onclick="cancelQueuedRelayRestart()">${escHtml(cancelLabel)}</button>` : ''}
    <button class="chat-title-action-btn" type="button" onclick="closeSummaryModal()">${escHtml(offerCancel ? t('common.action.close', 'Close') : t('common.action.cancel', 'Cancel'))}</button>
  </div>`);
  return parts.filter(Boolean).join('\n');
}

let applyState = () => {};
let inFlight = false;
// What an open "now" button acts on: the action shown (a queued shutdown
// stays a shutdown) and the queued request it was shown for, or null from
// the ︙ menu with nothing queued. The relay refuses a request that is gone.
let nowTarget = { action: 'restart', requestedAt: null };

function targetFrom(state) {
  return isQueued(state)
    ? { action: actionOf(state), requestedAt: state.requestedAt || null }
    : { action: 'restart', requestedAt: null };
}

/**
 * A new restart state: a dialog shown for a queued request that is gone (it
 * fired, was cancelled, the relay restarted) closes, so its button cannot
 * restart a relay that came back.
 */
export function noteRelayRestartStateForDialogs(state) {
  const kind = summaryModalState.kind;
  if (kind !== CONFIRM_KIND && kind !== NOW_KIND) return;
  const status = String(state?.status || '');
  const gone = status === 'shutting_down'
    || (nowTarget.requestedAt && (status !== 'queued' || String(state?.requestedAt || '') !== nowTarget.requestedAt));
  if (gone && !inFlight) closeSummaryModal();
}

/** host-suspend-ui.js hands in how a fresh state reaches the banner. */
export function setRelayRestartStateSink(fn) {
  applyState = typeof fn === 'function' ? fn : () => {};
}

export function isRelayRestartRequestInFlight() {
  return inFlight;
}

async function withInFlight(fn) {
  if (inFlight) return;
  inFlight = true;
  applyState(null, { rerenderOnly: true });
  try {
    await fn();
  } finally {
    inFlight = false;
    applyState(null, { rerenderOnly: true });
  }
}

async function loadPictureInto({ kind, title, subtitle, render }) {
  let result = null;
  try {
    result = await loadRelayRestartPreview('restart');
  } catch (error) {
    if (summaryModalState.kind !== kind) return;
    renderSummaryModalContent({
      title,
      kind,
      bodyHtml: `<div class="summary-error">${escHtml(t('relays.restart.readFailed', 'Could not read what is running: {error}', { error: error?.message || t('common.error.unknown', 'unknown error') }))}</div>
        <div class="summary-modal-actions">
          <button class="chat-title-action-btn" type="button" onclick="confirmRestartWebRelay()">🌄 ${escHtml(t('relays.restart.whenIdle', 'Restart when idle'))}</button>
          <button class="chat-title-action-btn" type="button" onclick="closeSummaryModal()">${escHtml(t('common.action.cancel', 'Cancel'))}</button>
        </div>`,
    });
    return;
  }
  if (summaryModalState.kind !== kind) return;
  if (result?.status) applyState(result);
  renderSummaryModalContent({ title, subtitle, kind, bodyHtml: render(result || {}) });
}

/** ︙ → Restart web relay: shows what the restart would wait for first. */
export function openRestartRelayConfirmation() {
  nowTarget = { action: 'restart', requestedAt: null };
  const title = t('relays.restart.restartWebRelay', 'Restart web relay');
  const subtitle = t('relays.restart.confirmSubtitle', 'Queues restart via /api/relay/shutdown');
  openSummaryModal({
    title,
    subtitle,
    kind: CONFIRM_KIND,
    bodyHtml: `<div class="summary-loading">${escHtml(t('relays.restart.checking', 'Checking what is running…'))}</div>`,
  });
  setSummaryModalLoading(true);
  void loadPictureInto({
    kind: CONFIRM_KIND,
    title,
    subtitle,
    render: (result) => {
      nowTarget = targetFrom(result);
      if (isQueued(result)) {
        // Already queued: the same choices as the banner.
        return `<p>${escHtml(relayRestartHeadline(result))}.</p>${renderRestartNowBody(result, { action: actionOf(result), offerCancel: true })}`;
      }
      return renderRestartConfirmBody(result.preview || {}, { maxWaitMs: result.maxWaitMs ?? result.preview?.maxWaitMs ?? 0 });
    },
  }).finally(() => setSummaryModalLoading(false));
}

/** The banner's "Restart now": a confirmation that names what it cuts off. */
export function openRestartNowConfirmation(state = null) {
  nowTarget = targetFrom(state);
  const action = nowTarget.action;
  const title = action === 'restart' ? t('relays.restart.nowTitle', 'Restart web relay now') : t('relays.restart.shutdownNowTitle', 'Shut down web relay now');
  const subtitle = t('relays.restart.nowSubtitle', 'Does not wait for the running turns');
  openSummaryModal({
    title,
    subtitle,
    kind: NOW_KIND,
    bodyHtml: state ? renderRestartNowBody(state, { action }) : `<div class="summary-loading">${escHtml(t('relays.restart.checking', 'Checking what is running…'))}</div>`,
  });
  // Fresh from the relay: the banner's copy can be a second old.
  void loadPictureInto({
    kind: NOW_KIND,
    title,
    subtitle,
    render: (result) => {
      // A dialog for a queued request keeps naming that request: if it is
      // gone, the relay refuses the button.
      if (isQueued(result) && !state) nowTarget = targetFrom(result);
      return renderRestartNowBody(isQueued(result) ? result : (result.preview || {}), { action });
    },
  });
}

export async function confirmRestartRelayNow() {
  await withInFlight(async () => {
    setSummaryModalLoading(true);
    let result = null;
    try {
      const { action, requestedAt } = nowTarget;
      result = await requestRelayRestart({
        reason: `manual-${action}-now`,
        restart: action === 'restart',
        immediate: true,
        ...(requestedAt ? { expectRequestedAt: requestedAt } : {}),
      });
    } catch (error) {
      closeSummaryModal();
      const { kind, text } = describeRelayRestartError(error);
      if (kind === 'refused') alert(text);
      else showTransientRelayNotice(text, 9000);
      return;
    }
    closeSummaryModal();
    if (!result?.ok) {
      alert(t('relays.restart.failed', 'Failed to restart the relay'));
      return;
    }
    if (result.stale) {
      showTransientRelayNotice(t('relays.restart.stale', 'That queued restart is no longer pending; nothing was restarted.'), 7000);
      if (result.status) applyState(result);
      return;
    }
    if (result.accepted === false) {
      showTransientRelayNotice(t('relays.restart.alreadyGoing', 'The relay is already shutting down or restarting.'), 7000);
      return;
    }
    showTransientRelayNotice(nowTarget.action === 'restart' ? t('relays.restart.restartingNotice', 'Relay restarting now.') : t('relays.restart.shuttingDownNotice', 'Relay shutting down now.'), 7000);
  });
}

export async function keepWaitingForQueuedRelayRestart() {
  await withInFlight(async () => {
    let result = null;
    try {
      result = await keepWaitingForRelayRestart();
    } catch (error) {
      showTransientRelayNotice(t('relays.restart.keepWaitingFailed', 'Failed to keep the relay restart waiting: {error}', { error: error?.message || t('common.error.unknown', 'unknown error') }), 6000);
      return;
    }
    if (!result?.ok) return;
    applyState(result);
    showTransientRelayNotice(result.extended
      ? t('relays.restart.keepsWaiting', 'The relay restart keeps waiting, for at most {wait} more.', { wait: formatMaxWait(result.maxWaitMs) })
      : t('relays.restart.nonePending', 'No relay restart was pending.'), 5000);
  });
}

export async function cancelQueuedRelayRestart() {
  await withInFlight(async () => {
    let result = null;
    try {
      result = await cancelRelayRestart();
    } catch (error) {
      showTransientRelayNotice(t('relays.restart.cancelFailedError', 'Failed to cancel the queued relay restart: {error}', { error: error?.message || t('common.error.unknown', 'unknown error') }), 6000);
      return;
    }
    if (summaryModalState.kind === CONFIRM_KIND || summaryModalState.kind === NOW_KIND) closeSummaryModal();
    if (!result?.ok) {
      showTransientRelayNotice(t('relays.restart.cancelFailed', 'Failed to cancel the queued relay restart.'), 5000);
      return;
    }
    applyState(result);
    showTransientRelayNotice(result.cancelled ? t('relays.restart.cancelled', 'Queued relay restart cancelled; held messages go out now.') : t('relays.restart.nonePending', 'No relay restart was pending.'), 4000);
  });
}

// ─── Settings › Relays: the maximum wait ─────────────────────────────────────
// Mirrors server/services/relay-restart-queue.mjs (the browser cannot import
// it); the select's options are the allowed values.
let maxWaitMinutes = 30;
let maxWaitUpdateInFlight = false;

function syncMaxWaitSelect() {
  const select = document.getElementById('relay-restart-max-wait-select');
  if (!select || select.tagName !== 'SELECT') return;
  select.value = String(maxWaitMinutes);
  select.disabled = maxWaitUpdateInFlight;
}

export async function refreshRelayRestartMaxWaitSetting() {
  syncMaxWaitSelect();
  try {
    const result = await loadRelayRestartMaxWaitSetting();
    if (result && Number.isFinite(Number(result.maxWaitMinutes))) maxWaitMinutes = Number(result.maxWaitMinutes);
  } catch {
    // Keep the last known value; the setting is not critical.
  } finally {
    syncMaxWaitSelect();
  }
}

export async function updateRelayRestartMaxWaitSetting(value) {
  if (maxWaitUpdateInFlight) {
    syncMaxWaitSelect();
    return;
  }
  maxWaitUpdateInFlight = true;
  syncMaxWaitSelect();
  try {
    const result = await requestRelayRestartMaxWaitSetting(Number(value));
    if (result && Number.isFinite(Number(result.maxWaitMinutes))) maxWaitMinutes = Number(result.maxWaitMinutes);
    showTransientRelayNotice(maxWaitMinutes === 0
      ? t('relays.restart.maxWaitNone', 'A queued relay restart now waits without a time limit.')
      : t('relays.restart.maxWaitSet', 'A queued relay restart asks after {wait}.', { wait: formatMaxWait(maxWaitMinutes * 60_000) }));
  } catch (error) {
    alert(error?.message || t('relays.restart.maxWaitFailed', 'Failed to update the maximum wait of a queued relay restart.'));
  } finally {
    maxWaitUpdateInFlight = false;
    syncMaxWaitSelect();
  }
}

export function initRelayRestartUi({ exposeOnWindow = true } = {}) {
  if (!exposeOnWindow || typeof window === 'undefined') return;
  window.openRestartRelayConfirmation = openRestartRelayConfirmation;
  window.openRestartNowConfirmation = openRestartNowConfirmation;
  window.confirmRestartRelayNow = confirmRestartRelayNow;
  window.keepWaitingForQueuedRelayRestart = keepWaitingForQueuedRelayRestart;
  window.cancelQueuedRelayRestart = cancelQueuedRelayRestart;
  window.updateRelayRestartMaxWaitSetting = updateRelayRestartMaxWaitSetting;
}

export function __resetRelayRestartUiForTests() {
  applyState = () => {};
  inFlight = false;
  nowTarget = { action: 'restart', requestedAt: null };
  maxWaitMinutes = 30;
  maxWaitUpdateInFlight = false;
}
