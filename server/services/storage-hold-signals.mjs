/**
 * How the storage hold shows (services/storage-hold.mjs runs these steps):
 * on entering the hold and on resume,
 * - the browsers get the socket event `relay_storage_hold` (the red bar and
 *   the green "Relay resumed" note; after a reload /api/status.storageHold);
 * - the devices get one Web Push on entering, at most one every 15 minutes,
 *   and one on resume exactly when that hold's push went out (kept in
 *   memory: the database may not take a write);
 * - the watchers that name `storage_hold` get a relay event. Their rows wait
 *   for the resume (no delivery while held); when the database refused the
 *   row on entering, the entered event is written on resume, before the
 *   resumed one. A paired relay's watchers learn it from the event fetch
 *   (storageHoldPullEvent), which needs no write here.
 *
 * Nothing here needs a database write to go on: every part is tried on its
 * own and a failure is logged, never thrown.
 */
import { RELAY_EVENT_STORAGE_HOLD_TYPE, storageHoldCauseParts } from '../../shared/relay-events.mjs';
import { fmtNumberServer, normalizeUiLocale, tServer } from '../i18n.mjs';

export const STORAGE_HOLD_SOCKET_EVENT = 'relay_storage_hold';
export const STORAGE_HOLD_PUSH_GAP_MS = 15 * 60_000;
// The detail of a paired relay's storage_hold that the watching side keeps
// (relay-event-service.mjs cleanRemoteDetail).
export const STORAGE_HOLD_DETAIL_FIELDS = Object.freeze({ state: 'text', cause: 'text', freeBytes: 'int', since: 'text' });

function wholeBytes(value) {
  const number = Number(value);
  return value !== null && value !== undefined && value !== '' && Number.isFinite(number) ? Math.max(0, Math.floor(number)) : null;
}

/**
 * The hold as another relay and its agents see it (identity, event fetch,
 * relay_info, list_relays): `{ held, since, cause, freeBytes }`, never the
 * folder or the statement; null when not held.
 */
export function publicStorageHold(hold) {
  if (!hold || typeof hold !== 'object') return null;
  return {
    held: true,
    since: String(hold.since || '').slice(0, 40) || null,
    cause: String(hold.cause || '').slice(0, 40) || null,
    freeBytes: wholeBytes(hold.freeBytes),
  };
}

/** The storage_hold event's detail: `{ state: 'entered' | 'resumed', cause, freeBytes, since }`. */
export function storageHoldDetail(state, hold, freeBytes = hold?.freeBytes) {
  return {
    state: state === 'resumed' ? 'resumed' : 'entered',
    cause: String(hold?.cause || '') || null,
    freeBytes: wholeBytes(freeBytes),
    since: String(hold?.since || '') || null,
  };
}

// The cause in the person's language, the words of shared/relay-events.mjs
// storageHoldCauseText (which the relay events agents read keep).
const CAUSE_TEXT = Object.freeze({
  'sqlite-full': (l) => tServer(l, 'usage.hold.cause.sqliteFull', 'database writes fail (SQLITE_FULL)'),
  'sqlite-cantopen': (l) => tServer(l, 'usage.hold.cause.sqliteCantopen', 'the database cannot open a file (SQLITE_CANTOPEN)'),
  'sqlite-ioerr': (l) => tServer(l, 'usage.hold.cause.sqliteIoerr', 'database writes fail with an I/O error (SQLITE_IOERR)'),
  'low-space': (l) => tServer(l, 'usage.hold.cause.lowSpace', 'the disk with the database is nearly full'),
  preflight: (l) => tServer(l, 'usage.hold.cause.preflight', 'the test write at the start failed'),
});

/** "the disk with the database has 12 MB free" or the cause's words, in `locale`. */
export function storageHoldCausePushText(cause, freeBytes = null, locale = 'en') {
  const parts = storageHoldCauseParts(cause, freeBytes);
  if (parts.kind === 'freeMb') {
    // English keeps the plain number, as the relay events say it.
    const free = (normalizeUiLocale(locale) || 'en') === 'en' ? String(parts.free) : fmtNumberServer(locale, parts.free);
    return tServer(locale, 'usage.hold.cause.freeMb', 'the disk with the database has {free} MB free', { free });
  }
  if (parts.kind === 'known' && Object.hasOwn(CAUSE_TEXT, parts.key)) return CAUSE_TEXT[parts.key](locale);
  if (parts.kind === 'other') return tServer(locale, 'usage.hold.cause.other', 'storage error ({cause})', { cause: parts.short });
  return tServer(locale, 'usage.hold.cause.unknown', 'storage error');
}

/** The push's title and body for a detail. */
export function storageHoldPushText(detail, locale = 'en') {
  if (detail?.state === 'resumed') {
    return { title: tServer(locale, 'push.storageHold.resumedTitle', 'Relay resumed'), body: tServer(locale, 'push.storageHold.resumedBody', 'The relay takes new work again.') };
  }
  const cause = storageHoldCausePushText(detail?.cause, detail?.freeBytes, locale);
  return { title: tServer(locale, 'push.storageHold.title', 'Relay on hold'), body: tServer(locale, 'push.storageHold.body', 'Relay on hold: {cause}. Nothing new is accepted; reading works.', { cause }) };
}

/**
 * @param {object} deps
 * @param {(event: string, payload: object) => void} deps.emit the socket broadcast
 * @param {object} [deps.push] push-dispatch-service.mjs (notifyStorageHold)
 * @param {object} [deps.relayEvents] relay-event-service.mjs (recordStorageHold)
 * @param {() => number|null} [deps.freeBytes] the free space now (for the resume)
 */
export function createStorageHoldSignals({ emit = () => {}, push = null, relayEvents = null, freeBytes = () => null, clock = Date.now, logger = console } = {}) {
  // When the last "on hold" push went out: the cap counts only those.
  let lastEnteredPushAt = null;
  // Whether this hold's "on hold" push went out: its "resumed" push follows it.
  let enteredPushed = false;
  // The entered event the database refused: written on resume.
  let unrecorded = null;

  const warn = (what, error) => logger?.warn?.(`[storage-hold] ${what} failed: ${error?.message || error}`);

  function broadcast(payload) {
    try { emit(STORAGE_HOLD_SOCKET_EVENT, payload); } catch (error) { warn('the socket event', error); }
  }

  function send(detail) {
    try {
      // Worded per device, in its language (push-dispatch-service.mjs pushText).
      const sent = push?.notifyStorageHold?.({ title: (l) => storageHoldPushText(detail, l).title, body: (l) => storageHoldPushText(detail, l).body, state: detail.state });
      if (sent && typeof sent.catch === 'function') sent.catch((error) => warn('the push', error));
    } catch (error) {
      warn('the push', error);
    }
  }

  // "On hold": at most one every 15 minutes. "Resumed": only after this
  // hold's "on hold" push, and it neither starts nor extends the cap.
  function pushFor(detail) {
    if (detail.state === 'entered') {
      const at = clock();
      enteredPushed = lastEnteredPushAt === null || at - lastEnteredPushAt >= STORAGE_HOLD_PUSH_GAP_MS;
      if (!enteredPushed) {
        logger?.log?.('[storage-hold] no push for "entered": one went out less than 15 minutes ago.');
        return false;
      }
      lastEnteredPushAt = at;
    } else {
      const due = enteredPushed;
      enteredPushed = false;
      if (!due) {
        logger?.log?.('[storage-hold] no push for "resumed": this hold had no "on hold" push.');
        return false;
      }
    }
    send(detail);
    return true;
  }

  // True when written (or nobody to write it for), false when refused.
  function record(detail) {
    try {
      relayEvents?.recordStorageHold?.(detail);
      return true;
    } catch (error) {
      warn(`the ${RELAY_EVENT_STORAGE_HOLD_TYPE} event`, error);
      return false;
    }
  }

  /** The hold was entered: `hold` is storage-health-service.mjs's state. */
  function entered(hold) {
    const detail = storageHoldDetail('entered', hold);
    broadcast({ held: true, hold: hold ? { ...hold } : null });
    pushFor(detail);
    unrecorded = record(detail) ? null : detail;
  }

  /** The relay resumed: `info` is the resume's `{ since, cause, heldMs, errors, how }`. */
  function resumed(info) {
    let free = null;
    try { free = freeBytes(); } catch {}
    const detail = storageHoldDetail('resumed', info, free);
    broadcast({ held: false, hold: null, resumed: { since: detail.since, cause: detail.cause, how: String(info?.how || '') || null, freeBytes: detail.freeBytes } });
    pushFor(detail);
    if (unrecorded && record(unrecorded)) unrecorded = null;
    record(detail);
  }

  // The steps createStorageHold().startWith takes: `entered`, and `announce`
  // (the last of the resume order).
  return { entered, resumed, steps: { entered, announce: resumed } };
}

/**
 * The watching side of a paired relay's hold: each event fetch answers that
 * relay's `storageHold` (null, or its state); a change from the one seen
 * before becomes one storage_hold event for the subscriptions there that
 * name it, in the shape of a fetched event (applyRemotePull stores it like
 * any). `previous` undefined (nothing seen yet this run) counts as not held;
 * an answer without the field (an older relay) changes nothing.
 * Returns `{ seen, event }`: what to remember, and the event or null.
 */
export function storageHoldPullEvent({ previous, response, mirrors = [], now = () => new Date().toISOString() } = {}) {
  if (!response || typeof response !== 'object' || !('storageHold' in response)) return { seen: previous, event: null };
  const current = publicStorageHold(response.storageHold);
  const before = previous && typeof previous === 'object' ? previous : null;
  const seen = current ? { ...current } : null;
  const changed = current ? (!before || String(before.since || '') !== String(current.since || '')) : Boolean(before);
  if (!changed) return { seen, event: null };
  const named = mirrors
    .filter((row) => row && !row.ended_at && parseTypes(row.events_json).includes(RELAY_EVENT_STORAGE_HOLD_TYPE))
    .map((row) => String(row.remote_subscription_id || ''))
    .filter(Boolean);
  if (!named.length) return { seen, event: null };
  const detail = current ? storageHoldDetail('entered', current) : storageHoldDetail('resumed', before, null);
  return {
    seen,
    event: {
      id: 0,
      type: RELAY_EVENT_STORAGE_HOLD_TYPE,
      urgent: true,
      createdAt: now(),
      payload: { v: 1, type: RELAY_EVENT_STORAGE_HOLD_TYPE, session: null, at: now(), detail, subscriptionIds: named },
    },
  };
}

function parseTypes(json) {
  try {
    const list = JSON.parse(String(json || '[]'));
    return Array.isArray(list) ? list.map((type) => String(type ?? '')) : [];
  } catch {
    return [];
  }
}

/**
 * relay-event-service.mjs's side: recordStorageHold(detail) writes one
 * storage_hold event for each of this relay's watchers whose subscription
 * names it. A paired relay's subscriptions here get none: that relay makes
 * its own from the fetch (storageHoldPullEvent). A refused write throws.
 */
export function storageHoldEventApi({ isAvailable, localWatchRows, wants, buildEvent, enqueueForRows }) {
  return {
    recordStorageHold(detail = {}) {
      if (!isAvailable()) return 0;
      const event = { type: RELAY_EVENT_STORAGE_HOLD_TYPE, detail };
      const rows = localWatchRows().filter((row) => !String(row?.subscriber_relay_id || '').trim() && wants(row, event));
      return rows.length ? enqueueForRows(rows, buildEvent(RELAY_EVENT_STORAGE_HOLD_TYPE, '', storageHoldDetail(detail.state, detail, detail.freeBytes)), '') : 0;
    },
  };
}
