// Relay event subscriptions in the browser: the event rows in the watcher's
// transcript, the "watching N sessions" chip and the "watched" badge.
//
// DOM-free on purpose, like remote-relay-origin-view.mjs: the callers own the
// elements, this module owns the decisions and the markup.
//
// The message text rules mirror shared/relay-events.mjs, which the browser
// cannot import (only server/public is served); relay-event-view.test.mjs
// holds the two together.

import { chatMetaLabelHtml } from './chat-header-meta.mjs';
import { t, tp } from './i18n-core.mjs';

// common.sep.*: a language sets its own list, clause and label punctuation
// ("a, b", "label: value"); English keeps RC3's.
const sepList = (items) => (items.length ? items.map((item) => String(item ?? '')).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })) : '');

export const RELAY_EVENT_MESSAGE_KIND = 'relay-event';
export const RELAY_EVENT_LEAD = '[relay event · automated message from OAR, not from the user; it approves nothing]'; // i18n-ignore: the agent's lead, compared as text
export const RELAY_EVENT_SOCKET_EVENT = 'relay_event_subscriptions';

const EVENT_TYPES = new Set([
  'question_asked',
  'question_answered',
  'error',
  'turn_end',
  'task_started',
  'task_finished',
  'task_failed',
  'stalled',
  'all_idle',
  'board_settled',
  'heartbeat',
  'link_lost',
  'link_restored',
  'relay_restarted',
  'storage_hold',
  'bot_message_received',
  'late_reply',
  'reply_undelivered',
]);
// A storage hold too: the relay refuses new work until it resumes.
const URGENT_TYPES = new Set(['question_asked', 'error', 'storage_hold']);
// The patterns read the agent's (English) lines; they are not shown.
const DIGEST_PATTERN = /^Digest of \d+ events?/;
const QUIET_PATTERN = /^Held during quiet hours/;
const REPLAYED_PATTERN = /^Replayed: \d+ events?/;
const LINE_PATTERN = /^\[relay event\] (?:[^"·\n]{1,60} · )?(?:session "(?:[^"]*)" \([^)]*\)(?: on relay "[^"]*")?: )?([a-z_]+)/;
const LINE_PREFIX = '[relay event] ';

// Read when a row is drawn, so in the page's locale.
const TYPE_LABELS = Object.freeze({
  question_asked: () => t('relays.eventType.questionAsked', 'question'),
  question_answered: () => t('relays.eventType.questionAnswered', 'answer'),
  error: () => t('relays.eventType.error', 'error'),
  turn_end: () => t('relays.eventType.turnEnd', 'reply'),
  task_started: () => t('relays.eventType.taskStarted', 'task started'),
  task_finished: () => t('relays.eventType.taskFinished', 'task done'),
  task_failed: () => t('relays.eventType.taskFailed', 'task failed'),
  stalled: () => t('relays.eventType.stalled', 'stalled'),
  all_idle: () => t('relays.eventType.allIdle', 'all idle'),
  board_settled: () => t('relays.eventType.boardSettled', 'plan card settled'),
  heartbeat: () => t('relays.eventType.heartbeat', 'heartbeat'),
  link_lost: () => t('relays.eventType.linkLost', 'link lost'),
  link_restored: () => t('relays.eventType.linkRestored', 'link back'),
  relay_restarted: () => t('relays.eventType.relayRestarted', 'relay restarted'),
  storage_hold: () => t('relays.eventType.storageHold', 'storage hold'),
  bot_message_received: () => t('relays.eventType.botMessageReceived', 'bot message'),
  late_reply: () => t('relays.eventType.lateReply', 'late reply'),
  reply_undelivered: () => t('relays.eventType.replyUndelivered', 'reply undelivered'),
});
// A late reply's head line (not an ack's): the session it came from.
const LATE_REPLY_FROM_PATTERN = /^\[relay event\] late_reply: late reply from session "([^"]*)"/;

function defaultEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function isRelayEventMessage(message) {
  return message?.role === 'user' && String(message?.kind || '').trim() === RELAY_EVENT_MESSAGE_KIND;
}

/**
 * The event lines of an event message without the lead, the types they
 * carry in order, how many events (a digest's "… and N more" counted),
 * whether it is a digest, whether quiet hours held it, and whether it
 * replays what a paired relay kept while the link to it was down. Any text
 * renders: a stray one as one line.
 */
export function parseRelayEventMessageText(text) {
  const rows = String(text ?? '').split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.trim());
  const body = rows[0] === RELAY_EVENT_LEAD ? rows.slice(1) : rows;
  const digest = body.some((line) => DIGEST_PATTERN.test(line));
  const quiet = body.some((line) => QUIET_PATTERN.test(line));
  const replayed = body.some((line) => REPLAYED_PATTERN.test(line));
  const lines = body.filter((line) => !DIGEST_PATTERN.test(line) && !QUIET_PATTERN.test(line) && !REPLAYED_PATTERN.test(line));
  const types = [];
  let count = 0;
  for (const line of lines) {
    const type = lineType(line);
    if (!type) continue;
    count += 1;
    if (!types.includes(type)) types.push(type);
  }
  for (const line of lines) {
    const more = /^\[relay event\] … and (\d+) more$/.exec(line);
    if (more) count += Number(more[1]) || 0;
  }
  return { lines, types, count: count || lines.length, digest, quiet, replayed };
}

/**
 * The collapsed row's one line: "3 events · question, reply". A row of late
 * replies only says whose: "late reply from Orbit camera".
 */
export function relayEventSummaryText(parsed) {
  const from = [...new Set((parsed?.lines || []).map((line) => LATE_REPLY_FROM_PATTERN.exec(line)?.[1]).filter((title) => title !== undefined))];
  if (from.length && (parsed?.types || []).every((type) => type === 'late_reply')) {
    const replies = (parsed.lines || []).filter((line) => LATE_REPLY_FROM_PATTERN.test(line)).length;
    const names = from.map((title) => title || t('relays.event.untitled', 'untitled')).join(', ');
    return tp('relays.event.lateRepliesFrom', { one: 'late reply from {names}', other: '{count} late replies from {names}' }, { count: replies, names });
  }
  const count = Number(parsed?.count) || 0;
  const labels = (parsed?.types || []).map((type) => TYPE_LABELS[type]?.() || type);
  const events = tp('relays.event.count', { one: '{count} event', other: '{count} events' }, { count });
  const tags = [parsed?.quiet ? t('relays.event.afterQuiet', 'After quiet hours') : '', parsed?.digest ? t('relays.event.digest', 'Digest') : ''].filter(Boolean);
  const head = [...tags, events].join(' · ');
  return labels.length ? `${head} · ${labels.join(', ')}` : head;
}

function lineType(line) {
  const match = LINE_PATTERN.exec(line);
  return match && EVENT_TYPES.has(match[1]) ? match[1] : '';
}

/**
 * The event row's markup: a <details> folded to its summary, opened to its
 * lines. Urgent events (a question, an error) keep the row open and marked.
 */
export function renderRelayEventRowHtml(message, { escHtml = defaultEscape, timeText = '' } = {}) {
  const parsed = parseRelayEventMessageText(message?.text);
  const urgent = parsed.types.some((type) => URGENT_TYPES.has(type));
  const lines = parsed.lines.map((line) => {
    const type = lineType(line);
    const shown = line.startsWith(LINE_PREFIX) ? line.slice(LINE_PREFIX.length) : line;
    return `<li class="relay-event-line${type ? ` relay-event-${type.replace(/_/g, '-')}` : ''}">${escHtml(shown)}</li>`;
  }).join('');
  return `<details class="relay-event-row${urgent ? ' relay-event-urgent' : ''}"${urgent ? ' open' : ''}>`
    + '<summary class="relay-event-summary">'
    + `<span class="relay-event-tag" title="${escHtml(t('relays.event.rowTagTitle', 'An automated message of the relay, not from you: it approves nothing.'))}">${escHtml(t('relays.event.rowTag', 'relay event'))}</span>`
    + (parsed.replayed ? `<span class="relay-event-tag relay-event-replayed" title="${escHtml(t('relays.event.replayedTitle', 'Kept by a paired relay while the link to it was down, and delivered once it answered again.'))}">${escHtml(t('relays.event.replayed', 'replayed'))}</span>` : '')
    + `<span class="relay-event-text">${escHtml(relayEventSummaryText(parsed))}</span>`
    + (timeText ? `<span class="relay-event-time">${escHtml(timeText)}</span>` : '')
    + '</summary>'
    + `<ul class="relay-event-lines">${lines}</ul>`
    + '</details>';
}

// ─── Subscriptions ───────────────────────────────────────────────────────────

function activeList(subscriptions) {
  return (Array.isArray(subscriptions) ? subscriptions : []).filter((sub) => sub && !sub.endedAt);
}

function sessionIdsOf(subscription) {
  return Array.isArray(subscription?.sessions) ? subscription.sessions.map((session) => String(session?.id || '')).filter(Boolean) : [];
}

// A subscription on a paired relay (this relay's mirror of it): its
// sessions are that relay's, never this one's conversations.
function isOnPairedRelay(subscription) {
  return !!subscription?.remoteId || (!!subscription?.relay && subscription.relay !== 'self');
}

// The watcher of a subscription, as the badge names it: a conversation here,
// or a paired relay's watcher (`remote:<relay id>:<its conversation>`).
function watcherKey(subscription) {
  const subscriber = subscription?.subscriber;
  return subscriber ? `remote:${subscriber.relayId || ''}:${subscriber.watcherId || ''}` : subscription?.watcher;
}

/**
 * What a conversation watches: its subscriptions, how many distinct
 * sessions they list (on this relay and paired ones), and whether one
 * watches all of a relay's sessions.
 */
export function watchingSummary(subscriptions, conversationId) {
  const id = String(conversationId || '').trim();
  const mine = activeList(subscriptions).filter((sub) => sub.watcher === id);
  const sessions = new Set(mine.flatMap((sub) => sessionIdsOf(sub).map((sessionId) => `${sub.relay || 'self'}:${sessionId}`)));
  return {
    subscriptions: mine,
    count: sessions.size,
    all: mine.some((sub) => sub.scope === 'all'),
    relays: [...new Set(mine.filter(isOnPairedRelay).map((sub) => sub.relayName || sub.relay))],
  };
}

/**
 * The watchers of a conversation of this relay. `includeAll` counts
 * subscriptions to all sessions too; the sidebar leaves them out, or every
 * row would carry it. Subscriptions on paired relays watch none of them.
 */
export function watchersOf(subscriptions, conversationId, { includeAll = true } = {}) {
  const id = String(conversationId || '').trim();
  if (!id) return [];
  const watchers = new Set();
  for (const sub of activeList(subscriptions)) {
    if (sub.watcher === id || isOnPairedRelay(sub)) continue;
    const watches = sub.scope === 'all'
      ? includeAll && !(Array.isArray(sub.exclude) && sub.exclude.includes(id))
      : sessionIdsOf(sub).includes(id);
    if (watches) watchers.add(watcherKey(sub));
  }
  return [...watchers];
}

/** "digest 30 min" / "quiet 23:00–06:00": what a subscription's options hold back, or ''. */
export function subscriptionOptionHints(sub) {
  const quiet = sub?.quietHours && typeof sub.quietHours === 'object' ? sub.quietHours : null;
  return [
    Number(sub?.digestMinutes) > 0 ? t('relays.watch.digestMinutes', 'digest {minutes} min', { minutes: Number(sub.digestMinutes) }) : '',
    quiet ? t('relays.watch.quietHours', 'quiet {from}–{to}', { from: String(quiet.from || ''), to: String(quiet.to || '') }) : '',
  ].filter(Boolean);
}

// What a subscription that lists no session watches, by its events:
// [test, id, chip text, phone text] (the texts read when the chip is drawn).
const NO_SESSION_WATCHES = [
  [(type) => type === 'relay_restarted', 'restart', () => t('relays.watch.what.restart', 'a relay restart'), () => t('relays.watch.short.restart', 'restart')],
  [(type) => type === 'storage_hold', 'hold', () => t('relays.watch.what.hold', 'the storage hold'), () => t('relays.watch.short.hold', 'hold')],
  [(type) => type === 'bot_message_received', 'bot', () => t('relays.watch.what.bot', 'bot messages'), () => t('relays.watch.short.bot', 'bot')],
  [(type) => type.startsWith('project_'), 'project', () => t('relays.watch.what.project', 'a project'), () => t('relays.watch.short.project', 'project')],
  [(type) => type.startsWith('pipeline_'), 'pipeline', () => t('relays.watch.what.pipeline', 'a pipeline'), () => t('relays.watch.short.pipeline', 'pipeline')],
  [(type) => type.startsWith('browser_tab_'), 'tabs', () => t('relays.watch.what.tabs', 'shared browser tabs'), () => t('relays.watch.short.tabs', 'tabs')],
];

function noSessionWatches(summary) {
  const types = (summary?.subscriptions || []).filter((sub) => !sessionIdsOf(sub).length && sub.scope !== 'all').flatMap((sub) => sub.events || []);
  return NO_SESSION_WATCHES.filter(([takes]) => types.some((type) => takes(String(type))));
}

export function watchingChipText(summary) {
  if (!summary?.subscriptions?.length) return '';
  if (summary.all) {
    return summary.count ? t('relays.watch.allListed', 'watching all sessions (+{count} listed)', { count: summary.count })
      : t('relays.watch.all', 'watching all sessions');
  }
  if (summary.count) return tp('relays.watch.sessions', { one: 'watching {count} session', other: 'watching {count} sessions' }, { count: summary.count });
  // No session is watched: say what is.
  const watches = noSessionWatches(summary);
  if (watches.length === 1 && watches[0][1] === 'restart') return t('relays.watch.waitingRestart', 'waiting for a relay restart');
  return watches.length ? t('relays.watch.watchingWhat', 'watching {what}', { what: sepList(watches.map(([, , text]) => text())) })
    : t('relays.watch.events', 'watching relay events');
}

/** The chip's small hint: the options of the conversation's subscriptions, each named once (at most two). */
export function watchingChipHint(summary) {
  return [...new Set((summary?.subscriptions || []).flatMap(subscriptionOptionHints))].slice(0, 2).join(' · ');
}

/** The phone's short chip text: "7", "all", "all +2", "restart", "hold"; '' for no chip. */
export function watchingChipShortText(summary) {
  if (!summary?.subscriptions?.length) return '';
  if (summary.all) return summary.count ? t('relays.watch.short.allPlus', 'all +{count}', { count: summary.count }) : t('relays.watch.short.all', 'all');
  if (summary.count) return String(summary.count);
  const watches = noSessionWatches(summary);
  return watches.length === 1 ? watches[0][3]() : t('relays.watch.short.events', 'events');
}

/**
 * The header's "watching" chip: a button that opens the list, with the long
 * label ("👁 watching 7 sessions" and its hint) and the phone's short one
 * ("👁 7"). '' when the conversation watches nothing.
 */
export function renderWatchingChipHtml(summary, { panelOpen = false, escHtml = defaultEscape } = {}) {
  const chipText = watchingChipText(summary);
  if (!chipText) return '';
  const chipHint = watchingChipHint(summary);
  const chipTitle = summary.relays?.length
    ? t('relays.watch.chipTitleAlso', 'Event subscriptions of this conversation (also on {relays})', { relays: summary.relays.join(', ') })
    : t('relays.watch.chipTitle', 'Event subscriptions of this conversation');
  const longHtml = `👁 ${escHtml(chipText)}${chipHint ? ` <span class="relay-watch-hint">${escHtml(chipHint)}</span>` : ''}`;
  const shortHtml = `👁 ${escHtml(watchingChipShortText(summary))}`;
  return `<button type="button" class="relay-watch-chip" aria-expanded="${panelOpen ? 'true' : 'false'}" aria-controls="relay-watch-panel" title="${escHtml(chipTitle)}">${chatMetaLabelHtml(longHtml, shortHtml)}</button>`;
}

function conversationTitle(conversations, id) {
  const title = String(conversations?.[id]?.title || '').trim();
  return title || t('relays.session.fallback', 'session {id}', { id: String(id).slice(0, 8) });
}

function describeSubscription(sub, conversations) {
  const paired = isOnPairedRelay(sub);
  const relay = paired ? String(sub.relayName || sub.relay || t('relays.watch.pairedRelay', 'paired relay')) : '';
  const titleOf = (session) => (paired
    ? (String(session?.title || '').trim() || t('relays.session.fallback', 'session {id}', { id: String(session?.id || '').slice(0, 8) }))
    : conversationTitle(conversations, session.id));
  const listed = (Array.isArray(sub.sessions) ? sub.sessions : []).filter((session) => session?.id).map(titleOf).join(', ');
  const what = sub.scope === 'all'
    ? (paired ? t('relays.watch.allOf', 'All sessions of {relay}', { relay }) : t('relays.watch.allSessions', 'All sessions'))
    : (paired ? `${relay} · ${listed}` : (listed || t('relays.watch.thisRelay', 'This relay')));
  const quiet = sub.quietHours && typeof sub.quietHours === 'object' ? sub.quietHours : null;
  const excluded = Array.isArray(sub.exclude) ? sub.exclude.length : 0;
  const extras = [
    sub.once ? t('relays.watch.once', 'once') : '',
    sub.heartbeatMinutes ? t('relays.watch.heartbeatMinutes', 'heartbeat {minutes} min', { minutes: sub.heartbeatMinutes }) : '',
    sub.digestMinutes ? t('relays.watch.digestMinutes', 'digest {minutes} min', { minutes: sub.digestMinutes }) : '',
    quiet ? t('relays.watch.quietHoursTz', 'quiet {from}–{to} {tz}', { from: quiet.from, to: quiet.to, tz: quiet.tz }) : '',
    excluded ? tp('relays.watch.leftOut', { other: '{count} left out' }, { count: excluded }) : '',
  ].filter(Boolean);
  return { what, events: (sub.events || []).join(', '), extras: extras.join(' · ') };
}

/** The chip's list: one row per subscription with its Unsubscribe button. */
export function renderWatchingPanelHtml(summary, { conversations = null, escHtml = defaultEscape } = {}) {
  const rows = (summary?.subscriptions || []).map((sub) => {
    const { what, events, extras } = describeSubscription(sub, conversations);
    return '<li class="relay-watch-item">'
      + `<span class="relay-watch-what">${escHtml(what)}</span>`
      + `<span class="relay-watch-events">${escHtml(events)}${extras ? ` · ${escHtml(extras)}` : ''}</span>`
      + `<button type="button" class="relay-watch-unsubscribe" data-subscription-id="${escHtml(sub.id)}">${escHtml(t('relays.watch.unsubscribe', 'Unsubscribe'))}</button>`
      + '</li>';
  }).join('');
  return `<ul class="relay-watch-list">${rows}</ul>`;
}

function watcherName(id, conversations, subscriptions) {
  if (!String(id).startsWith('remote:')) return conversationTitle(conversations, id);
  const sub = activeList(subscriptions).find((entry) => watcherKey(entry) === id);
  const title = String(sub?.subscriber?.watcherTitle || '').trim() || t('relays.watch.aSession', 'a session');
  const relay = String(sub?.subscriber?.name || '').trim() || t('relays.watch.aPairedRelay', 'a paired relay');
  return t('relays.watch.titleOnRelay', '{title} on {relay}', { title, relay });
}

/**
 * The line of the sidebar row's ⓘ menu for a watched conversation: "Watched
 * by title" for one watcher, "Watched by 3 sessions: a, b, c" for more (each
 * named, as the header's list does); '' for none. Plain text, for the menu
 * to escape.
 */
export function watchedInfoText(watcherIds, { conversations = null, subscriptions = [] } = {}) {
  if (!watcherIds?.length) return '';
  const names = watcherIds.map((id) => watcherName(id, conversations, subscriptions));
  if (names.length > 1) return t('relays.watched.bySessions', 'Watched by {count} sessions: {names}', { count: names.length, names: names.join(', ') });
  return t('relays.watched.by', 'Watched by {names}', { names: names[0] });
}

export function renderWatchedBadgeHtml(watcherIds, { conversations = null, subscriptions = [], escHtml = defaultEscape } = {}) {
  if (!watcherIds?.length) return '';
  const names = watcherIds.map((id) => watcherName(id, conversations, subscriptions)).join(', ');
  return `<span class="conv-watched-badge" title="${escHtml(t('relays.watched.by', 'Watched by {names}', { names }))}">${escHtml(t('relays.watched.badge', 'watched'))}</span>`;
}
