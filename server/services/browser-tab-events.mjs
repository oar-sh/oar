'use strict';

/**
 * The browser tab events: browser_tab_shared and browser_tab_unshared, a tab
 * the user shares in a browser linked to this relay, and one no longer
 * shared (browser-link-service.mjs diffs each `state` frame of a link; a
 * link that disconnects counts its tabs unshared only after the grace).
 *
 * Like project_changed (project-changed-events.mjs) they are named-only and
 * watch no sessions; relay-event-service.mjs wires these hooks in:
 *
 *   - the subscribe check, this relay's agents and a paired relay's alike:
 *     they are named only while the owner's setting "Agents may use linked
 *     browsers" is on (`enabled()`), refused `browserDisabled` otherwise, as
 *     a browser call is; a paired relay besides only while its registry entry
 *     here has `browserAccess` (`mayWatch(relayId)`), refused `forbidden`;
 *   - the same checks run again at each event and when a held event would
 *     go out (`deliverable`), so the setting switched off or access taken
 *     back stops them at once, nothing kept for later (the subscription
 *     stays, like project_changed with its switch); the switch to off
 *     itself drops what is still held (relay-event-service.mjs
 *     dropHeldBrowserTabs, called by browser-link-service.mjs);
 *   - `recordBrowserTab({ type, detail })`: one event for every subscription
 *     that names the type, this relay's and a paired relay's;
 *   - BROWSER_TAB_DETAIL_FIELDS: what of the detail a paired relay's copy
 *     keeps (the watching side's allow-list), the address and title capped.
 *
 * The event line is shared/relay-events.mjs's (the browser formats event
 * messages too). The detail names the link, the tab and the page; never a
 * key, the extension's id or the user agent.
 */

import {
  BROWSER_TAB_UNSHARED_REASONS,
  RELAY_EVENT_BROWSER_LEVEL_TYPES,
  RELAY_EVENT_BROWSER_TAB_SHARED_TYPE,
  RELAY_EVENT_BROWSER_TAB_UNSHARED_TYPE,
} from '../../shared/relay-events.mjs';

export const BROWSER_TAB_URL_MAX = 2048;
export const BROWSER_TAB_TITLE_MAX = 300;
const BROWSER_TAB_SITE_MAX = 255;

// The detail fields a paired relay's copy keeps (relay-event-service.mjs
// cleanRemoteDetail): `url` is capped at BROWSER_TAB_URL_MAX there,
// `title` (a field other events share) at its own text cap.
export const BROWSER_TAB_DETAIL_FIELDS = Object.freeze({
  link: 'text',
  tabId: 'int',
  url: 'url',
  title: 'text',
  site: 'text',
  mode: 'text',
  reason: 'text',
});

const text = (value, max) => String(value ?? '').slice(0, max);

/**
 * A tab change of browser-link-service.mjs (`{ linkId, type: 'shared' |
 * 'unshared', tab, reason? }`) as an event: `{ type, detail }`, or null.
 */
export function browserTabEventOf(change) {
  const tab = change?.tab;
  if (!tab || !Number.isSafeInteger(tab.tabId)) return null;
  const shared = change.type === 'shared';
  if (!shared && change.type !== 'unshared') return null;
  const reason = BROWSER_TAB_UNSHARED_REASONS.includes(change.reason) ? change.reason : 'closed';
  return {
    type: shared ? RELAY_EVENT_BROWSER_TAB_SHARED_TYPE : RELAY_EVENT_BROWSER_TAB_UNSHARED_TYPE,
    detail: {
      link: text(change.linkId, 80),
      tabId: tab.tabId,
      url: text(tab.url, BROWSER_TAB_URL_MAX),
      title: text(tab.title, BROWSER_TAB_TITLE_MAX),
      site: text(tab.site, BROWSER_TAB_SITE_MAX),
      mode: tab.mode === 'debug' ? 'debug' : 'look',
      ...(shared ? {} : { reason }),
    },
  };
}

const TYPES_TEXT = RELAY_EVENT_BROWSER_LEVEL_TYPES.join(' and ');

/** Whether a type is one of the browser tab events. */
export const isBrowserTabType = (type) => RELAY_EVENT_BROWSER_LEVEL_TYPES.includes(String(type || ''));

/** relay-event-service's side. `error(code, message)` makes its error. */
export function createBrowserTabEventHooks({ error }) {
  let mayWatch = null;
  let enabled = null;

  // Both read at each use; a reader that is missing or throws counts as no.
  function agentsAllowed() {
    try {
      return typeof enabled === 'function' && enabled() === true;
    } catch {
      return false;
    }
  }

  function allowed(relayId) {
    try {
      return typeof mayWatch === 'function' && mayWatch(String(relayId || '')) === true;
    } catch {
      return false;
    }
  }

  /**
   * Whether an event of `type` may reach a subscriber now: any other type
   * always; a tab event only while the owner's setting is on and, for a
   * paired relay's subscription (`subscriberRelayId`), while that relay has
   * browser access here.
   */
  function deliverable(type, subscriberRelayId = '') {
    if (!isBrowserTabType(type)) return true;
    if (!agentsAllowed()) return false;
    return !String(subscriberRelayId || '').trim() || allowed(subscriberRelayId);
  }

  /**
   * The subscribe check, for this relay's agents (no `subscriberRelayId`)
   * and a paired relay's: a subscription that names a tab event is refused
   * `browserDisabled` while the owner's setting is off, and a paired relay's
   * `forbidden` while it has no browser access here.
   */
  function check({ types = [], subscriberRelayId = '' } = {}) {
    if (!types.some(isBrowserTabType)) return;
    if (!agentsAllowed()) {
      throw error('browserDisabled', `The owner of this relay has not allowed agents to use linked browsers (Settings → Browser link), and ${TYPES_TEXT} follow that setting. Nothing was subscribed.`);
    }
    if (!String(subscriberRelayId || '').trim() || allowed(subscriberRelayId)) return;
    throw error('forbidden', `${TYPES_TEXT} are for relays this relay's owner gave browser access; yours has none here.`);
  }

  function api({ isAvailable, localWatchRows, wants, buildEvent, enqueueForRows }) {
    return {
      /**
       * `enabled()`: the owner's setting "Agents may use linked browsers";
       * `mayWatch(relayId)`: whether a paired relay may watch the linked
       * browsers' tabs. Until set, no tab event is subscribed or recorded.
       */
      useBrowserTabs(options = {}) {
        enabled = typeof options.enabled === 'function' ? options.enabled : null;
        mayWatch = typeof options.mayWatch === 'function' ? options.mayWatch : null;
      },
      /** The subscribe check alone, for this relay's agents: the dispatcher refuses before any card. */
      checkBrowserTabs(types = []) {
        check({ types: Array.isArray(types) ? types.map((type) => String(type ?? '')) : [] });
      },
      recordBrowserTab(event = {}) {
        const type = String(event?.type || '');
        if (!isBrowserTabType(type) || !isAvailable() || !agentsAllowed()) return 0;
        const detail = event.detail && typeof event.detail === 'object' ? event.detail : {};
        const rows = localWatchRows().filter((row) => wants(row, { type, detail }) && deliverable(type, row?.subscriber_relay_id));
        return rows.length ? enqueueForRows(rows, buildEvent(type, '', detail), '') : 0;
      },
    };
  }

  return { check, deliverable, api };
}

/**
 * The drops of this relay's own browser tab events that may not go out now
 * (`deliverable` above), wired into relay-event-service.mjs with its
 * statements, hooks and log: dropWithheldTabEvents, a watcher's rows at the
 * flush; dropHeldBrowserTabs, what is still held when the owner's setting
 * switches off (browser-link-service.mjs agentsSettingChanged);
 * dropWithheldServedTabEvents, a paired relay's served rows before its fetch.
 * `sql` is relay-event-service's statements (null while its tables are missing).
 */
export function createBrowserTabEventDrops({ db, available, sql: eventSql, browserTabHooks, log, toText, shortId, RELAY_EVENT_SELF_RELAY_ID }) {
  const sql = available ? {
    deleteEvent: eventSql.deleteEvent,
    // This relay's own browser tab events not yet delivered: every watcher's
    // (the owner's setting switched off), or one watcher's (a paired relay's
    // served rows before a fetch).
    dropHeldTabEvents: db.prepare(`
      DELETE FROM relay_events WHERE relay_id = ? AND type IN (${RELAY_EVENT_BROWSER_LEVEL_TYPES.map(() => '?').join(', ')}) AND delivered_at IS NULL
    `),
    dropHeldTabEventsOf: db.prepare(`
      DELETE FROM relay_events WHERE watcher_conversation_id = ? AND relay_id = ? AND type IN (${RELAY_EVENT_BROWSER_LEVEL_TYPES.map(() => '?').join(', ')}) AND delivered_at IS NULL
    `),
  } : null;

  /**
   * A watcher's rows without the tab events of this relay's own linked
   * browsers that may not go out now (the owner's setting off since they
   * were recorded): those are deleted, never kept for later. A paired
   * relay's tab events (a mirror's rows) are that relay's to gate and pass.
   */
  function dropWithheldTabEvents(watcher, rows) {
    const withheld = rows.filter((row) => toText(row.relay_id) === RELAY_EVENT_SELF_RELAY_ID
      && !browserTabHooks.deliverable(toText(row.type)));
    if (!withheld.length) return rows;
    for (const row of withheld) sql.deleteEvent.run(row.id);
    log(`conv=${shortId(watcher)}: ${withheld.length} browser tab event${withheld.length === 1 ? '' : 's'} not delivered (linked browsers not allowed now)`);
    return rows.filter((row) => !withheld.includes(row));
  }

  /**
   * The owner's setting switched off: this relay's own tab events that are
   * still held (the 30 s batching, a digest, quiet hours, or a paired
   * relay's fetch not yet made) are deleted at once, so switching it on
   * again before they go out sends none of them. Only while the setting
   * reads off; returns how many went. The check at delivery stays.
   */
  function dropHeldBrowserTabs() {
    if (!available || browserTabHooks.deliverable(RELAY_EVENT_BROWSER_LEVEL_TYPES[0])) return 0;
    const dropped = Number(sql.dropHeldTabEvents.run(RELAY_EVENT_SELF_RELAY_ID, ...RELAY_EVENT_BROWSER_LEVEL_TYPES).changes) || 0;
    if (dropped) log(`${dropped} held browser tab event${dropped === 1 ? '' : 's'} dropped (linked browsers no longer allowed)`);
    return dropped;
  }

  /** A paired relay's served tab events that may not go out to it now, before its fetch reads them. */
  function dropWithheldServedTabEvents(key, subscriber) {
    if (browserTabHooks.deliverable(RELAY_EVENT_BROWSER_LEVEL_TYPES[0], subscriber)) return;
    const dropped = Number(sql.dropHeldTabEventsOf.run(key, RELAY_EVENT_SELF_RELAY_ID, ...RELAY_EVENT_BROWSER_LEVEL_TYPES).changes) || 0;
    if (dropped) log(`relay ${shortId(subscriber)}: ${dropped} browser tab event${dropped === 1 ? '' : 's'} not delivered (linked browsers not allowed now)`);
  }

  return { dropWithheldTabEvents, dropHeldBrowserTabs, dropWithheldServedTabEvents };
}
