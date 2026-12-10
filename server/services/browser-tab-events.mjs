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
 *   - the served subscribe check: a paired relay names them only while its
 *     registry entry here has `browserAccess` (`mayWatch(relayId)`); the
 *     same check runs again at each event, so access taken back stops them
 *     at once (the subscription stays, like project_changed with its switch);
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

/** relay-event-service's side. `error(code, message)` makes its error. */
export function createBrowserTabEventHooks({ error }) {
  let mayWatch = null;

  function allowed(relayId) {
    try {
      return typeof mayWatch === 'function' && mayWatch(String(relayId || '')) === true;
    } catch {
      return false;
    }
  }

  /**
   * A paired relay's subscribe: refused (`forbidden`) when it names a tab
   * event and that relay has no browser access here.
   */
  function checkServed({ types = [], subscriberRelayId = '' } = {}) {
    if (!types.some((type) => RELAY_EVENT_BROWSER_LEVEL_TYPES.includes(type))) return;
    if (allowed(subscriberRelayId)) return;
    throw error('forbidden', `${RELAY_EVENT_BROWSER_LEVEL_TYPES.join(' and ')} are for relays this relay's owner gave browser access; yours has none here.`);
  }

  function api({ isAvailable, localWatchRows, wants, buildEvent, enqueueForRows }) {
    const served = (row) => !!String(row?.subscriber_relay_id || '').trim();
    return {
      /** `mayWatch(relayId)`: whether a paired relay may watch the linked browsers' tabs. */
      useBrowserTabs(options = {}) {
        mayWatch = typeof options.mayWatch === 'function' ? options.mayWatch : null;
      },
      recordBrowserTab(event = {}) {
        const type = String(event?.type || '');
        if (!RELAY_EVENT_BROWSER_LEVEL_TYPES.includes(type) || !isAvailable()) return 0;
        const detail = event.detail && typeof event.detail === 'object' ? event.detail : {};
        const rows = localWatchRows().filter((row) => wants(row, { type, detail })
          && (!served(row) || allowed(row.subscriber_relay_id)));
        return rows.length ? enqueueForRows(rows, buildEvent(type, '', detail), '') : 0;
      },
    };
  }

  return { checkServed, api };
}
