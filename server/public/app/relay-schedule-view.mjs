// Relay schedules in the browser: the "Scheduled" line in the ⓘ menu of a
// conversation's sidebar row and the header's "N scheduled" chip with its list and Cancel
// buttons.
//
// DOM-free on purpose, like relay-event-view.mjs: the callers own the
// elements, this module owns the decisions and the markup.
//
// The interval words mirror shared/relay-schedules.mjs, which the browser
// cannot import (only server/public is served); relay-schedule-view.test.mjs
// holds the two together.

import { chatMetaLabelHtml } from './chat-header-meta.mjs';
import { fmtDate, t, tp } from './i18n-core.mjs';

export const RELAY_SCHEDULE_SOCKET_EVENT = 'relay_schedules';
export const RELAY_SCHEDULE_MESSAGE_KIND = 'relay-schedule';

function defaultEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function defaultFormatTime(iso) {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return '';
  const sameDay = new Date().toDateString() === at.toDateString();
  return fmtDate(at, sameDay
    ? { hour: '2-digit', minute: '2-digit' }
    : { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function activeList(schedules) {
  return (Array.isArray(schedules) ? schedules : []).filter((schedule) => schedule && schedule.id && !schedule.endedAt);
}

/** "every 30 min", "every 2 h", "every day", "every 7 days". */
export function describeScheduleInterval(everyMinutes) {
  const minutes = Number(everyMinutes);
  if (!(minutes > 0)) return '';
  if (minutes % 1440 === 0) {
    return minutes === 1440 ? t('relays.schedule.everyDay', 'every day')
      : tp('relays.schedule.everyDays', { other: 'every {count} days' }, { count: minutes / 1440 });
  }
  if (minutes % 60 === 0) {
    return minutes === 60 ? t('relays.schedule.everyHour', 'every hour')
      : tp('relays.schedule.everyHours', { other: 'every {count} h' }, { count: minutes / 60 });
  }
  return tp('relays.schedule.everyMinutes', { other: 'every {count} min' }, { count: minutes });
}

/** The schedules that fire into a conversation. */
export function schedulesInto(schedules, conversationId) {
  const id = String(conversationId || '').trim();
  if (!id) return [];
  return activeList(schedules).filter((schedule) => schedule.session?.id === id);
}

/** The schedules that fire into a conversation or that it set for another. */
export function schedulesOf(schedules, conversationId) {
  const id = String(conversationId || '').trim();
  if (!id) return [];
  return activeList(schedules).filter((schedule) => schedule.session?.id === id || schedule.setBy?.id === id);
}

/** "every 30 min · next 10:30", or "once · 06:30". */
export function describeScheduleWhen(schedule, { formatTime = defaultFormatTime } = {}) {
  const next = schedule?.nextFireAt ? formatTime(schedule.nextFireAt) : '';
  const every = schedule?.once ? '' : describeScheduleInterval(schedule?.everyMinutes);
  if (every) return next ? t('relays.schedule.everyNext', '{every} · next {next}', { every, next }) : every;
  return next ? t('relays.schedule.onceAt', 'once · {next}', { next }) : t('relays.schedule.once', 'once');
}

/** The earliest next time among the schedules, or null. */
export function nextScheduledAt(schedules) {
  const times = activeList(schedules).map((schedule) => Date.parse(schedule.nextFireAt || '')).filter(Number.isFinite);
  return times.length ? new Date(Math.min(...times)).toISOString() : null;
}

export function scheduleChipText(schedules) {
  const count = activeList(schedules).length;
  return count ? tp('relays.schedule.chip', { other: '{count} scheduled' }, { count }) : '';
}

/** The phone's short chip text: the next time ("04:15"), else the count; '' for no chip. */
export function scheduleChipShortText(schedules, { nextText = '' } = {}) {
  const count = activeList(schedules).length;
  if (!count) return '';
  return String(nextText || '').trim() || String(count);
}

/**
 * The header's chip: a button that opens the list, with the long label
 * ("⏰ 1 scheduled next 04:15 AM") and the phone's short one ("⏰ 04:15 AM").
 * `nextText` is the next fire time as the caller formats it. '' for none.
 */
export function renderScheduleChipHtml(schedules, { panelOpen = false, nextText = '', escHtml = defaultEscape } = {}) {
  const chipText = scheduleChipText(schedules);
  if (!chipText) return '';
  const longHtml = `⏰ ${escHtml(chipText)}${nextText ? ` <span class="relay-watch-hint">${escHtml(t('relays.schedule.chipNext', 'next {next}', { next: nextText }))}</span>` : ''}`;
  const shortHtml = `⏰ ${escHtml(scheduleChipShortText(schedules, { nextText }))}`;
  return `<button type="button" class="relay-watch-chip relay-schedule-chip" aria-expanded="${panelOpen ? 'true' : 'false'}" aria-controls="relay-schedule-panel" title="${escHtml(t('relays.schedule.chipTitle', 'Prompts the relay queues at set times (agents set them with relay_tool schedule)'))}">${chatMetaLabelHtml(longHtml, shortHtml)}</button>`;
}

function conversationTitle(conversations, id, fallback = '') {
  const title = String(conversations?.[id]?.title || fallback || '').trim();
  return title || t('relays.session.fallback', 'session {id}', { id: String(id).slice(0, 8) });
}

/**
 * The line of the sidebar row's ⓘ menu for a conversation schedules fire
 * into: "Scheduled · next 04:15", "2 schedules · next 04:15"; '' for none.
 * Plain text, for the menu to escape.
 */
export function scheduledInfoText(schedules, conversationId, { formatTime = defaultFormatTime } = {}) {
  const into = schedulesInto(schedules, conversationId);
  if (!into.length) return '';
  const next = nextScheduledAt(into);
  const what = into.length === 1 ? t('relays.schedule.scheduled', 'Scheduled')
    : tp('relays.schedule.count', { other: '{count} schedules' }, { count: into.length });
  return next ? t('relays.schedule.whatNext', '{what} · next {next}', { what, next: formatTime(next) }) : what;
}

/**
 * The chip's list for the conversation on screen: one row per schedule, what
 * it is called and sends, where it goes or who set it, when it fires next,
 * and its Cancel button.
 */
export function renderSchedulePanelHtml(schedules, conversationId, { conversations = null, escHtml = defaultEscape, formatTime = defaultFormatTime } = {}) {
  const id = String(conversationId || '').trim();
  const rows = schedulesOf(schedules, id).map((schedule) => {
    const name = String(schedule.title || '').trim() || String(schedule.text || '').trim().split(/\r?\n/)[0] || schedule.id;
    const where = schedule.session?.id !== id
      ? t('relays.schedule.for', 'for {title}', { title: conversationTitle(conversations, schedule.session?.id, schedule.session?.title) })
      : (schedule.setBy?.id ? t('relays.schedule.setBy', 'set by {title}', { title: conversationTitle(conversations, schedule.setBy.id, schedule.setBy.title) }) : '');
    // Held: its setter's agent has prompted other agents as often as it may
    // before you write in that conversation.
    const held = schedule.heldForApproval
      ? t('relays.schedule.held', 'waiting until you write in {title}', { title: conversationTitle(conversations, schedule.setBy?.id, schedule.setBy?.title) })
      : '';
    const details = [held || describeScheduleWhen(schedule, { formatTime }), where, schedule.skippedCount ? tp('relays.schedule.skipped', { other: '{count} skipped' }, { count: schedule.skippedCount }) : '']
      .filter(Boolean).join(' · ');
    return '<li class="relay-watch-item relay-schedule-item">'
      + `<span class="relay-watch-what" title="${escHtml(schedule.text || '')}">${escHtml(name)}</span>`
      + `<span class="relay-watch-events">${escHtml(details)}</span>`
      + `<button type="button" class="relay-schedule-cancel" data-schedule-id="${escHtml(schedule.id)}">${escHtml(t('common.action.cancel', 'Cancel'))}</button>`
      + '</li>';
  }).join('');
  return `<ul class="relay-watch-list">${rows}</ul>`;
}
