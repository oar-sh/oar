'use strict';

/**
 * Relay event subscriptions: a session (the watcher) asks to be told what
 * happens in other sessions of this relay, and the relay tells it by writing
 * a short event message into the watcher's conversation.
 *
 * Delivery is an ordinary queued message of the relay's (`messages.kind =
 * 'relay-event'`, a pending queue row), so the worker decides what it
 * becomes: a new turn when the watcher is idle, a steer into the running turn
 * where the provider steers (Claude, Copilot SDK), the next turn where it
 * cannot (Cursor, Grok, Claude Cloud, the Copilot extension). Events that
 * arrive while the watcher's event row is still pending are written into
 * that row, so a busy watcher gets one follow-up, never one per batch.
 *
 * Cost: events within 30 s are one wake-up; past 20 wake-ups an hour (the
 * event messages of the last hour that carried more than a heartbeat) the
 * rest comes as a digest every ten minutes. question_asked and error go out
 * at once and count; a heartbeat is coalesced like any event, never held
 * for the digest and never counted.
 *
 * A subscription with `heartbeat_minutes` gets a heartbeat event at that
 * interval while its watched set has a turn or task running, none while it
 * is idle: the watcher's sign that its watching still works.
 *
 * Options of a subscription (migrations/0019-relay-event-subscription-options.mjs),
 * all applied where the watcher is (for a paired relay's sessions: on the
 * mirror here):
 *
 * - `digest_minutes`: its non-urgent events are held and go as one row, N
 *   minutes after the last such row at the earliest.
 * - `quiet_hours`: its non-urgent events that would go inside the window are
 *   held until it ends; no heartbeat is made inside it.
 * - `exclude`: sessions an "all" subscription leaves out (the watched relay
 *   is told too, for all_idle, stalled and the heartbeat's list).
 *
 * question_asked and error are never held. A one-shot subscription's event
 * keeps to its options after the subscription ended with it, and what a
 * paired relay replays after a link gap keeps to them too. An event that several of the
 * watcher's subscriptions took goes when the first of them lets it; the
 * hourly cap stays the outer limit. Held events are undelivered rows like
 * any, so they and their timers survive a restart (planDelivery).
 *
 * The watcher's own turns: a prompt it sent with send or create_session is
 * noted (noteOwnPrompt). While it waits for the reply (beginOwnWait) that
 * turn's turn_end is held; a wait that returns the finished reply
 * (endOwnWait with `received`) drops it, and a turn_end that comes later is
 * never recorded for it. Errors and questions of the turn still go.
 *
 * Late replies (migrations/0042-late-replies.mjs): a prompt no wait handed
 * a final outcome for stays open, and the sweeper
 * (relay-late-reply-service.mjs, reading through the dispatcher's
 * readOwnReplies) finds its reply. recordLateReply (built there over this
 * service's tables, createLateReplyDelivery) writes it into the
 * sender's conversation (followed along its compactions) as an urgent
 * `late_reply` event under the subscription id `reply:<message id>`: no
 * subscription stands behind it, and the turn it starts is a relay-event
 * turn like any. An ack-only reply, a cancelled turn and a gone target
 * ride along with the next event message instead of waking it (or go
 * after lateReplyRideKeepMs). An open prompt's turn_end is not recorded
 * for its sender: the late reply carries the whole reply. A sender that is
 * gone makes the reply undeliverable, and a target on this relay is told
 * (`reply_undelivered`).
 *
 * `transferSubscriptions` moves every subscription of one watcher, with its
 * undelivered events, to another: a watcher is replaced without a moment
 * where events go nowhere.
 *
 * Subscriptions and undelivered events live in the database
 * (migrations/0011-relay-event-subscriptions.mjs); timers are rebuilt at
 * boot. A subscription ends on unsubscribe, when its watcher is archived or
 * deleted, when its last listed session is, or after firing (`once`).
 *
 * relay_restarted is the relay's own event, opt-in by name: each start of
 * the runtime (noteRelayStarted) wakes the subscriptions of this relay's
 * watchers that name it, once, with how the run before ended (noteRelayExit);
 * not a conversation whose turn answered it when the restart was requested
 * (noteRestartRequested): a woken turn that restarts again ends the chain.
 * storage_hold, opt-in by name too, is storage-hold-signals.mjs's.
 *
 * Across paired relays (migrations/0012-cross-relay-event-subscriptions.mjs)
 * this service plays both sides:
 *
 * - Watched ("served"): a paired relay's agent subscribes here through
 *   subscribeServed. The row is an ordinary subscription whose watcher is
 *   the key `remote:<that relay's id>`, which names no conversation: its
 *   events are recorded like any, never written into a conversation, and
 *   wait until that relay fetches them (pullServed), at most
 *   remoteKeepEvents per subscription and remoteKeepDays old.
 * - Watching ("mirror"): a row with `relay_id` = the paired relay's registry
 *   id and `remote_subscription_id` = its id there. Mirrors record nothing
 *   and are skipped by the sweeps; applyRemotePull writes what the link
 *   service fetched into the watcher's undelivered events, from where it is
 *   delivered like the events of this relay's sessions.
 */

import { randomBytes, randomUUID } from 'node:crypto';

import {
  RELAY_EVENT_DEFAULT_TYPES,
  RELAY_EVENT_DELIVERY_TYPES,
  RELAY_EVENT_HEARTBEAT_TYPE,
  RELAY_EVENT_LATE_REPLY_TYPE,
  RELAY_EVENT_LIMITS,
  RELAY_EVENT_LINK_LOST_TYPE,
  RELAY_EVENT_LINK_RESTORED_TYPE,
  RELAY_EVENT_MESSAGE_KIND,
  RELAY_EVENT_PROJECT_OUTBOX_TYPE,
  RELAY_EVENT_PROJECT_REOPENED_TYPE,
  RELAY_EVENT_PROJECT_VERIFICATION_TYPE,
  RELAY_EVENT_QUESTION_ANSWERED_TYPE,
  RELAY_EVENT_RELAY_LEVEL_TYPES,
  RELAY_EVENT_RELAY_RESTARTED_TYPE,
  RELAY_EVENT_SUBAGENT_FINISHED_TYPE,
  RELAY_EVENT_SUBSCRIBABLE_TYPES,
  RELAY_EVENT_TYPES,
  RELAY_EVENT_VERSION,
  buildRelayEventMessageText,
  compileRelayEventMatch,
  effectiveRelayEventTypes,
  isLegacyDefaultRelayEventTypes,
  isRelayEventType,
  isUrgentRelayEventType,
  needsNoSessions,
  normalizeRelayEventQuietHours,
  relayEventMatchText,
  relayEventQuietWindowEnd,
  relayEventTypesTake,
} from '../../shared/relay-events.mjs';
import {
  REMOTE_RELAY_APPROVAL_SOURCE,
  SENSITIVE_FILE_QUESTION_KIND,
  isPersonOnlyQuestion,
} from '../../shared/relay-asks.mjs';
import { createLateReplyDelivery, createLateReplyService } from './relay-late-reply-service.mjs';
import { queueIntoConversation, unarchivedConversationEvent } from '../repositories/queue-insert.mjs';
import { PROJECT_CHANGED_DETAIL_FIELDS, createProjectEventHooks } from './project-changed-events.mjs';
import { BROWSER_TAB_DETAIL_FIELDS, BROWSER_TAB_URL_MAX, createBrowserTabEventDrops, createBrowserTabEventHooks } from './browser-tab-events.mjs';
import { STORAGE_HOLD_DETAIL_FIELDS, storageHoldEventApi } from './storage-hold-signals.mjs';
import { createPipelineBusTaps } from './pipeline-bus-taps.mjs';
import { createPipelineEventHooks } from './pipeline-changed-events.mjs';
import { RELAY_EVENT_PRUNE_SQL, RELAY_EVENT_SERVED_RETENTION_SQL } from './relay-event-prune-sql.mjs';
import { createRelayEventObservers } from './relay-event-observers.mjs';
import { RELAY_EVENT_DELIVERED_KEEP_MS, createRelayEventDelivery } from './relay-event-delivery.mjs';
import { createSubscriptionShaper } from './relay-event-subscription-shape.mjs';

export { RELAY_EVENT_PRUNE_SQL, RELAY_EVENT_SERVED_RETENTION_SQL, RELAY_EVENT_DELIVERED_KEEP_MS };

export const RELAY_EVENT_SUBSCRIPTIONS_SOCKET_EVENT = 'relay_event_subscriptions';
export const RELAY_EVENT_SELF_RELAY_ID = 'self';
// The watcher key of a paired relay's subscriptions here: never a
// conversation id, so nothing a paired relay asks for is ever written into
// one of this relay's conversations.
export const RELAY_EVENT_SERVED_WATCHER_PREFIX = 'remote:';
// app_settings: how the runtime before this one ended, written on its way
// out (noteRelayExit) and taken by the next start (noteRelayStarted).
export const RELAY_LAST_EXIT_SETTING_KEY = 'relay_last_exit';
// Older than this, a record is not of the run just before this one. Long:
// a relay stopped for a weekend still says how; the line shows the stop time.
export const RELAY_LAST_EXIT_MAX_AGE_MS = 30 * 24 * 60 * 60_000;

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const SWEEP_INTERVAL_MS = 30_000;
// An ended subscription is listed for an hour and, for a paired relay, its
// end is sent for remoteKeepDays; past that it is history nobody reads.
export const RELAY_EVENT_ENDED_SUBSCRIPTION_KEEP_MS = RELAY_EVENT_LIMITS.remoteKeepDays * DAY_MS;
const PRUNE_INTERVAL_MS = 10 * 60_000;

// A turn_end held while the watcher waits for that turn's reply goes anyway
// this long after the wait should have ended (a wait that never reported).
const OWN_WAIT_GRACE_MS = 60_000;
// The watcher's own prompts are kept a day: longer than any digest or quiet
// window holds their turn_end.
export const RELAY_EVENT_OWN_PROMPT_KEEP_MS = 25 * HOUR_MS;
// An open one (owed a late reply) as long as the sweeper looks for its reply.
export const RELAY_EVENT_OPEN_PROMPT_KEEP_MS = RELAY_EVENT_LIMITS.lateReplyKeepDays * DAY_MS + HOUR_MS;
// A watched set must look idle twice, this far apart, before all_idle fires:
// a task's end and the continuation turn it opens are seconds apart.
const ALL_IDLE_SETTLE_MS = 10_000;
const LOG_PREFIX = '[relay-events]';
// The `subscription_id` of an answer told to the conversations that asked:
// no subscription stands behind it (noteQuestionAnswered).
const ASK_DELIVERY_PREFIX = 'ask:';
// The same for a late reply (`reply:<message id>`) and for the replier's
// word that it reached nobody (`undelivered:<message id>`).
const REPLY_DELIVERY_PREFIX = 'reply:';
const UNDELIVERED_PREFIX = 'undelivered:';
// And for the told fate of queued project updates (`outbox:<queue>:<seq>`),
// and the owner's answer to a verification (`outbox:verification:<id>`).
const OUTBOX_DELIVERY_PREFIX = 'outbox:';
// What an open prompt's turn_end is not recorded for: the late reply brings it.
const OWED_LATE_STATES = new Set(['delivered', 'ack']);

function toText(value) {
  return String(value ?? '').trim();
}

function shortId(value) {
  return toText(value).slice(0, 8);
}

/** A paired relay's own id as it states it: kept to a safe, short shape. */
export function cleanSubscriberRelayId(value) {
  const text = toText(value);
  return /^[A-Za-z0-9._:-]{1,100}$/.test(text) ? text : '';
}

export function servedWatcherKey(subscriberRelayId) {
  return `${RELAY_EVENT_SERVED_WATCHER_PREFIX}${subscriberRelayId}`;
}

function isServedKey(watcher) {
  return toText(watcher).startsWith(RELAY_EVENT_SERVED_WATCHER_PREFIX);
}

/** A subscription of this relay's watcher on a paired relay's sessions. */
function isMirror(row) {
  return !!row && !!toText(row.remote_subscription_id) && toText(row.relay_id) !== RELAY_EVENT_SELF_RELAY_ID;
}

function parseJson(value, fallback) {
  try {
    const parsed = JSON.parse(String(value ?? ''));
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export class RelayEventError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

export function createRelayEventService({
  db,
  stmts,
  tracker = null,
  emit = () => {},
  wakeWatcher = () => {},
  relayName = () => '',
  now = () => Date.now(),
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer),
  logger = console,
  sweepIntervalMs = SWEEP_INTERVAL_MS,
  // A mirror changed in a way the paired relay must learn (an end, a new
  // watcher): the link service fetches from that relay now.
  onRemoteChange = () => {},
  // The storage hold: no sweep while true, and a failed flush is left for the resume (flushAllUndelivered).
  isHeld = () => false,
} = {}) {
  if (!db) throw new Error('db is required');
  if (!stmts) throw new Error('stmts is required');

  const tableExists = (name) => !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
  const available = tableExists('relay_event_subscriptions') && tableExists('relay_events');
  // Migration 0012: without it subscriptions keep to this relay's sessions.
  const crossAvailable = available && tableExists('relay_event_links') && db
    .prepare(`PRAGMA table_info(relay_event_subscriptions)`).all().some((column) => column.name === 'subscriber_relay_id');
  const projectHooks = createProjectEventHooks({ db, error: (code, message) => new RelayEventError(code, message) });
  const browserTabHooks = createBrowserTabEventHooks({ error: (code, message) => new RelayEventError(code, message) });
  // The pipeline engine's: its bus hears its steps' sessions; its edges are pipeline_changed events.
  const pipelineTaps = createPipelineBusTaps();
  const observers = createRelayEventObservers();
  const pipelineHooks = createPipelineEventHooks({ db, error: (code, message) => new RelayEventError(code, message) });

  const sql = available ? {
    insertSubscription: db.prepare(`
      INSERT INTO relay_event_subscriptions
        (id, watcher_conversation_id, relay_id, scope, session_ids_json, events_json, once, match, stalled_minutes, heartbeat_minutes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getSubscription: db.prepare(`SELECT * FROM relay_event_subscriptions WHERE id = ?`),
    listActive: db.prepare(`SELECT * FROM relay_event_subscriptions WHERE ended_at IS NULL ORDER BY created_at ASC`),
    listForWatcher: db.prepare(`
      SELECT * FROM relay_event_subscriptions
      WHERE watcher_conversation_id = ? AND (ended_at IS NULL OR ended_at >= ?)
      ORDER BY created_at ASC
    `),
    endSubscription: db.prepare(`UPDATE relay_event_subscriptions SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL`),
    setSessions: db.prepare(`UPDATE relay_event_subscriptions SET session_ids_json = ? WHERE id = ? AND ended_at IS NULL`),
    markFired: db.prepare(`UPDATE relay_event_subscriptions SET fired_count = fired_count + 1, last_event_at = ? WHERE id = ?`),
    markHeartbeat: db.prepare(`UPDATE relay_event_subscriptions SET last_heartbeat_at = ? WHERE id = ?`),
    moveSubscriptions: db.prepare(`
      UPDATE relay_event_subscriptions SET watcher_conversation_id = ? WHERE watcher_conversation_id = ? AND ended_at IS NULL
    `),
    moveUndelivered: db.prepare(`
      UPDATE relay_events SET watcher_conversation_id = ? WHERE watcher_conversation_id = ? AND delivered_at IS NULL
    `),
    dropUndeliveredAbout: db.prepare(`
      DELETE FROM relay_events WHERE watcher_conversation_id = ? AND session_id = ? AND delivered_at IS NULL
    `),
    insertEvent: db.prepare(`
      INSERT INTO relay_events (subscription_id, watcher_conversation_id, relay_id, session_id, type, urgent, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    listUndelivered: db.prepare(`
      SELECT * FROM relay_events WHERE watcher_conversation_id = ? AND delivered_at IS NULL ORDER BY id ASC
    `),
    listWatchersWithUndelivered: db.prepare(`
      SELECT DISTINCT watcher_conversation_id FROM relay_events WHERE delivered_at IS NULL
    `),
    listEventsOfMessage: db.prepare(`SELECT * FROM relay_events WHERE message_id = ? ORDER BY id ASC`),
    markDelivered: db.prepare(`UPDATE relay_events SET delivered_at = ?, message_id = ? WHERE id = ?`),
    setEventPayload: db.prepare(`UPDATE relay_events SET payload_json = ? WHERE id = ?`),
    deleteEvent: db.prepare(`DELETE FROM relay_events WHERE id = ? AND delivered_at IS NULL`),
    dropUndelivered: db.prepare(`DELETE FROM relay_events WHERE watcher_conversation_id = ? AND delivered_at IS NULL`),
    // An answer to the watcher's own ask is owed without a subscription.
    dropUndeliveredUnowed: db.prepare(`
      DELETE FROM relay_events WHERE watcher_conversation_id = ? AND delivered_at IS NULL
        AND subscription_id NOT IN (SELECT id FROM relay_event_subscriptions WHERE end_reason = 'fired')
        AND json_extract(payload_json, '$.ends') IS NULL
        AND substr(subscription_id, 1, ${ASK_DELIVERY_PREFIX.length}) <> '${ASK_DELIVERY_PREFIX}'
        AND substr(subscription_id, 1, ${REPLY_DELIVERY_PREFIX.length}) <> '${REPLY_DELIVERY_PREFIX}'
        AND substr(subscription_id, 1, ${UNDELIVERED_PREFIX.length}) <> '${UNDELIVERED_PREFIX}'
        AND substr(subscription_id, 1, ${OUTBOX_DELIVERY_PREFIX.length}) <> '${OUTBOX_DELIVERY_PREFIX}'
    `),
    // Wake-ups: the event messages that carried more than a heartbeat.
    countWakes: db.prepare(`
      SELECT COUNT(DISTINCT message_id) AS n FROM relay_events
      WHERE watcher_conversation_id = ? AND delivered_at > ? AND type <> ? AND message_id IS NOT NULL
    `),
    lastWake: db.prepare(`
      SELECT MAX(delivered_at) AS at FROM relay_events
      WHERE watcher_conversation_id = ? AND type <> ? AND delivered_at IS NOT NULL
    `),
    findPendingEventRow: db.prepare(`
      SELECT q.id, q.text FROM queue q JOIN messages m ON m.id = q.id
      WHERE q.conversation_id = ? AND q.status = 'pending' AND m.kind = ?
      ORDER BY q.timestamp DESC LIMIT 1
    `),
    updateQueueText: db.prepare(`UPDATE queue SET text = ? WHERE id = ? AND status = 'pending'`),
    updateMessageText: db.prepare(`UPDATE messages SET text = ? WHERE id = ?`),
    getMessageTimestamp: db.prepare(`SELECT timestamp FROM messages WHERE id = ?`),
    getConversation: db.prepare(`
      SELECT id, title, archived, status, preferred_relay_mode, preferred_reasoning_effort
      FROM conversations WHERE id = ?
    `),
    getQueueMessageKind: db.prepare(`SELECT kind FROM messages WHERE id = ?`),
    // A session waiting on a question is not stalled: question_asked said it.
    hasPendingQuestion: (() => {
      try {
        return db.prepare(`SELECT 1 AS found FROM relay_questions WHERE conversation_id = ? AND status = 'pending' LIMIT 1`);
      } catch {
        return null;
      }
    })(),
    // Sessions with a turn queued or running, for `all` subscriptions.
    listBusyConversations: db.prepare(`
      SELECT DISTINCT conversation_id FROM queue WHERE status IN ('pending', 'processing', 'parked')
    `),
    listRunningRunConversations: db.prepare(`
      SELECT DISTINCT conversation_id FROM subagent_runs WHERE status = 'running'
    `),
    // Turns other than ones answering relay events: a watcher woken by an
    // event is not "work" for another watcher's all_idle.
    countNonEventTurns: db.prepare(`
      SELECT COUNT(*) AS n FROM queue q LEFT JOIN messages m ON m.id = q.id
      WHERE q.conversation_id = ? AND q.status IN ('pending', 'processing', 'parked')
        AND COALESCE(m.kind, '') <> ?
    `),
    deleteDeliveredBefore: db.prepare(RELAY_EVENT_PRUNE_SQL.deleteDeliveredBefore),
    // The loop guard: conversations whose running turn answers relay_restarted.
    listRestartWokenRunning: db.prepare(`
      SELECT DISTINCT q.conversation_id FROM queue q JOIN relay_events e ON e.message_id = q.id
      WHERE q.status = 'processing' AND e.type = ?
    `),
  } : null;
  // The tab event drops (browser-tab-events.mjs).
  const { dropWithheldTabEvents, dropHeldBrowserTabs, dropWithheldServedTabEvents } = createBrowserTabEventDrops({
    db, available, sql, browserTabHooks, log, toText, shortId, RELAY_EVENT_SELF_RELAY_ID });
  const exitSql = available && tableExists('app_settings') ? {
    get: db.prepare(`SELECT value FROM app_settings WHERE key = ?`),
    put: db.prepare(`
      INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `),
    take: db.prepare(`DELETE FROM app_settings WHERE key = ?`),
  } : null;
  // Migration 0019: without it a subscription takes no options and the
  // watcher's own replies are delivered as before.
  const optionsAvailable = available && db
    .prepare(`PRAGMA table_info(relay_event_subscriptions)`).all().some((column) => column.name === 'quiet_hours_json');
  const optionSql = optionsAvailable ? {
    setOptions: db.prepare(`UPDATE relay_event_subscriptions SET digest_minutes = ?, quiet_hours_json = ?, exclude_json = ? WHERE id = ?`),
    markDigestDelivered: db.prepare(`UPDATE relay_event_subscriptions SET digest_last_at = ? WHERE id = ?`),
  } : null;
  const ownSql = optionsAvailable && tableExists('relay_event_own_prompts') ? {
    insert: db.prepare(`
      INSERT OR IGNORE INTO relay_event_own_prompts (message_id, watcher_conversation_id, relay_id, session_id, created_at)
      VALUES (?, ?, ?, ?, ?)
    `),
    get: db.prepare(`SELECT * FROM relay_event_own_prompts WHERE message_id = ?`),
    markReceived: db.prepare(`UPDATE relay_event_own_prompts SET received_at = ? WHERE message_id = ? AND watcher_conversation_id = ?`),
    pruneBefore: db.prepare(`DELETE FROM relay_event_own_prompts WHERE created_at < ?`),
  } : null;
  // Migration 0042: without it no late reply is looked for, and turn_ends go as before.
  const lateSql = ownSql && db.prepare(`PRAGMA table_info(relay_event_own_prompts)`).all().some((column) => column.name === 'late_state') ? {
    insert: db.prepare(`
      INSERT OR IGNORE INTO relay_event_own_prompts (message_id, watcher_conversation_id, relay_id, session_id, created_at, late_next_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    // A row an older version wrote (after a rollback) has no late_next_at:
    // due at once. One whose reply a wait received there is not open.
    listDue: db.prepare(`
      SELECT * FROM relay_event_own_prompts
      WHERE late_state IS NULL AND received_at IS NULL AND (late_next_at IS NULL OR late_next_at <= ?)
      ORDER BY late_next_at ASC, created_at ASC LIMIT ?
    `),
    setNextAt: db.prepare(`UPDATE relay_event_own_prompts SET late_next_at = ? WHERE message_id = ? AND late_state IS NULL`),
    nudge: db.prepare(`
      UPDATE relay_event_own_prompts SET late_next_at = ?
      WHERE late_state IS NULL AND received_at IS NULL AND relay_id = ? AND session_id = ?
    `),
    // A paired relay past its reads of a pass: each of its due rows moves on
    // by the pass from its own time (NULL counts as now), so their order
    // stays and the next pass reads the next ones.
    deferRelay: db.prepare(`
      UPDATE relay_event_own_prompts SET late_next_at = strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(late_next_at, ?), ?)
      WHERE late_state IS NULL AND relay_id = ? AND (late_next_at IS NULL OR late_next_at <= ?)
    `),
    // Only an open row closes: a second recording changes nothing.
    close: db.prepare(`UPDATE relay_event_own_prompts SET late_state = ?, late_at = ? WHERE message_id = ? AND late_state IS NULL`),
    // A wait handed the agent a final outcome: open, or recorded but not delivered yet.
    markReturned: db.prepare(`
      UPDATE relay_event_own_prompts SET late_state = 'returned', late_at = ?
      WHERE message_id = ? AND (late_state IS NULL OR late_state IN ('delivered', 'ack'))
    `),
    getCompactedInto: db.prepare(`SELECT compacted_into FROM conversations WHERE id = ?`),
    dropUndeliveredReply: db.prepare(`DELETE FROM relay_events WHERE subscription_id = ? AND delivered_at IS NULL`),
    // A riding-along row nothing took along within its keep.
    listStaleRides: db.prepare(`
      SELECT id, watcher_conversation_id, payload_json, created_at FROM relay_events
      WHERE delivered_at IS NULL AND type = '${RELAY_EVENT_LATE_REPLY_TYPE}'
        AND json_extract(payload_json, '$.detail.rides') = 1 AND created_at < ?
      ORDER BY id ASC
    `),
    pruneOpenBefore: db.prepare(`DELETE FROM relay_event_own_prompts WHERE late_state IS NULL AND created_at < ?`),
    pruneClosedBefore: db.prepare(`DELETE FROM relay_event_own_prompts WHERE late_state IS NOT NULL AND created_at < ?`),
  } : null;
  // Without migration 0012 the table has no remote_sync column.
  const deleteEndedSubscriptionsBefore = available
    ? db.prepare(crossAvailable ? RELAY_EVENT_PRUNE_SQL.deleteEndedSubscriptionsBefore : RELAY_EVENT_PRUNE_SQL.deleteEndedSubscriptionsBeforeNoSync)
    : null;

  const remoteSql = crossAvailable ? {
    insertServed: db.prepare(`
      INSERT INTO relay_event_subscriptions
        (id, watcher_conversation_id, relay_id, scope, session_ids_json, events_json, once, match, stalled_minutes, heartbeat_minutes, created_at,
         subscriber_relay_id, subscriber_relay_name, subscriber_watcher_id, subscriber_watcher_title, last_pull_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    insertMirror: db.prepare(`
      INSERT INTO relay_event_subscriptions
        (id, watcher_conversation_id, relay_id, scope, session_ids_json, events_json, once, match, stalled_minutes, heartbeat_minutes, created_at,
         remote_subscription_id, remote_meta_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    listServed: db.prepare(`SELECT * FROM relay_event_subscriptions WHERE subscriber_relay_id = ?`),
    countServedActive: db.prepare(`SELECT COUNT(*) AS n FROM relay_event_subscriptions WHERE subscriber_relay_id = ? AND ended_at IS NULL`),
    countServedOfWatcher: db.prepare(`
      SELECT COUNT(*) AS n FROM relay_event_subscriptions WHERE subscriber_relay_id = ? AND subscriber_watcher_id = ? AND ended_at IS NULL
    `),
    touchServed: db.prepare(`UPDATE relay_event_subscriptions SET last_pull_at = ? WHERE subscriber_relay_id = ? AND ended_at IS NULL`),
    setServedWatcher: db.prepare(`UPDATE relay_event_subscriptions SET subscriber_watcher_id = ?, subscriber_watcher_title = ? WHERE id = ?`),
    takeDropped: db.prepare(`UPDATE relay_event_subscriptions SET dropped_count = 0 WHERE id = ?`),
    addDropped: db.prepare(`UPDATE relay_event_subscriptions SET dropped_count = dropped_count + ? WHERE id = ?`),
    deleteServedThrough: db.prepare(`DELETE FROM relay_events WHERE watcher_conversation_id = ? AND id <= ?`),
    listServedEvents: db.prepare(`SELECT * FROM relay_events WHERE watcher_conversation_id = ? AND id > ? ORDER BY id ASC LIMIT ?`),
    // Retention: what is past the bound, per subscription (the row's first).
    listServedOverfull: db.prepare(RELAY_EVENT_SERVED_RETENTION_SQL.listServedOverfull),
    deleteServedOldest: db.prepare(RELAY_EVENT_SERVED_RETENTION_SQL.deleteServedOldest),
    countServedExpired: db.prepare(RELAY_EVENT_SERVED_RETENTION_SQL.countServedExpired),
    deleteServedExpired: db.prepare(RELAY_EVENT_SERVED_RETENTION_SQL.deleteServedExpired),
    listServedStale: db.prepare(`
      SELECT id FROM relay_event_subscriptions
      WHERE subscriber_relay_id IS NOT NULL AND ended_at IS NULL AND COALESCE(last_pull_at, created_at) < ?
    `),
    // Mirrors of one paired relay: active ones, and ended ones whose end has
    // not reached it yet.
    listMirrorsOfRelay: db.prepare(`
      SELECT * FROM relay_event_subscriptions
      WHERE relay_id = ? AND remote_subscription_id IS NOT NULL AND (ended_at IS NULL OR remote_sync IS NOT NULL)
      ORDER BY created_at ASC
    `),
    listRelaysToPoll: db.prepare(`
      SELECT DISTINCT relay_id FROM relay_event_subscriptions
      WHERE remote_subscription_id IS NOT NULL AND (ended_at IS NULL OR remote_sync IS NOT NULL)
    `),
    setRemoteSync: db.prepare(`UPDATE relay_event_subscriptions SET remote_sync = ? WHERE id = ?`),
    setMirrorSessions: db.prepare(`UPDATE relay_event_subscriptions SET session_ids_json = ?, remote_meta_json = ? WHERE id = ?`),
    clearRelaySync: db.prepare(`UPDATE relay_event_subscriptions SET remote_sync = NULL WHERE relay_id = ? AND remote_subscription_id IS NOT NULL`),
    // An end the paired relay never confirmed: past remoteKeepDays it ended
    // the subscription itself (nobody fetched).
    clearStaleSync: db.prepare(`UPDATE relay_event_subscriptions SET remote_sync = NULL WHERE remote_sync IS NOT NULL AND ended_at < ?`),
    getLink: db.prepare(`SELECT * FROM relay_event_links WHERE relay_id = ?`),
    linkOk: db.prepare(`
      INSERT INTO relay_event_links (relay_id, cursor, last_ok_at) VALUES (?, ?, ?)
      ON CONFLICT(relay_id) DO UPDATE SET cursor = MAX(cursor, excluded.cursor), last_ok_at = excluded.last_ok_at,
        first_fail_at = NULL, lost_at = NULL, last_error = NULL
    `),
    linkFailed: db.prepare(`
      INSERT INTO relay_event_links (relay_id, first_fail_at, last_error) VALUES (?, ?, ?)
      ON CONFLICT(relay_id) DO UPDATE SET first_fail_at = COALESCE(first_fail_at, excluded.first_fail_at), last_error = excluded.last_error
    `),
    linkLost: db.prepare(`UPDATE relay_event_links SET lost_at = ? WHERE relay_id = ? AND lost_at IS NULL`),
    deleteLink: db.prepare(`DELETE FROM relay_event_links WHERE relay_id = ?`),
    moveSubscriptionsOfRelay: db.prepare(`
      UPDATE relay_event_subscriptions SET watcher_conversation_id = ? WHERE watcher_conversation_id = ? AND ended_at IS NULL AND relay_id = ?
    `),
    moveUndeliveredOfRelay: db.prepare(`
      UPDATE relay_events SET watcher_conversation_id = ? WHERE watcher_conversation_id = ? AND delivered_at IS NULL AND relay_id = ?
    `),
  } : null;

  // watcher conversation id → { timer, dueAt }
  const flushTimers = new Map();
  // Flush retry, the release of a failed event row's events, retention (relay-event-delivery.mjs);
  // `deferred`, while recordInTx runs: the flushes and the broadcast its rows need after the commit.
  const delivery = available ? createRelayEventDelivery({ db, messageKind: RELAY_EVENT_MESSAGE_KIND, isHeld, log, warn }) : null;
  let deferred = null;
  // `${subscriptionId}:${sessionId}` → the activity time a stall was reported at
  const stallReported = new Map();
  // all_idle: subscription id → whether its watched set was busy at the last
  // look, and since when it has looked idle after being busy.
  const busyBySubscription = new Map();
  const idleSinceBySubscription = new Map();
  // heartbeat: subscription id → since when its watched set has been busy
  const busySinceBySubscription = new Map();
  // `${watcher}\n${messageId}` → { count, until }: the watcher waits for
  // the reply to its own prompt; that turn's turn_end is held meanwhile.
  const ownWaits = new Map();
  // quiet_hours_json → the checked window (or null)
  const quietCache = new Map();
  let allIdleTimer = null;
  let sweepTimer = null;
  let started = false;
  let lastPruneAt = 0;
  // relay_restarted: the conversations a requested restart does not wake
  // (the loop guard), whether this runtime's end is written, and whether its
  // start was noted.
  const restartNoWake = new Set();
  let exitNoted = false;
  let startNoted = false;

  function isoNow() {
    return new Date(now()).toISOString();
  }

  function log(line) {
    try { logger?.log?.(`${LOG_PREFIX} ${line}`); } catch {}
  }

  function warn(line) {
    try { logger?.warn?.(`${LOG_PREFIX} ${line}`); } catch {}
  }

  function conversation(id) {
    const key = toText(id);
    if (!key) return null;
    try {
      return sql.getConversation.get(key) || null;
    } catch {
      return null;
    }
  }

  function isLive(row) {
    return !!row && Number(row.archived || 0) !== 1 && toText(row.status) !== 'deleted';
  }

  /** A subscription's events; the old default list counts as today's default. */
  function storedTypes(row) {
    return effectiveRelayEventTypes(parseJson(row?.events_json, []));
  }

  function quietOf(row) {
    const text = toText(row?.quiet_hours_json);
    if (!text) return null;
    if (!quietCache.has(text)) quietCache.set(text, normalizeRelayEventQuietHours(parseJson(text, null)).value || null);
    return quietCache.get(text);
  }

  /** A subscription's options: `{ digest, quiet, exclude }` (0, null, [] when off). */
  function optionsOf(row) {
    const digest = Number(row?.digest_minutes) > 0 ? Math.trunc(Number(row.digest_minutes)) : 0;
    const exclude = toText(row?.scope) === 'all' ? parseJson(row?.exclude_json, []) : [];
    return {
      digest,
      quiet: quietOf(row),
      exclude: (Array.isArray(exclude) ? exclude : []).map(toText).filter(Boolean),
    };
  }

  function excludes(row, sessionId) {
    const id = toText(sessionId);
    return !!id && optionsOf(row).exclude.includes(id);
  }

  /** Whether `at` falls in the subscription's quiet window. */
  function inQuietHours(row, at = now()) {
    const quiet = quietOf(row);
    return !!quiet && relayEventQuietWindowEnd(quiet, at) !== null;
  }

  // The subscription as the tools and the browser see it (relay-event-subscription-shape.mjs).
  const shapeSubscription = createSubscriptionShaper({ optionsOf, storedTypes, conversation, projectHooks, pipelineHooks, isMirror });


  function activeRows() {
    if (!available) return [];
    try {
      return sql.listActive.all();
    } catch {
      return [];
    }
  }

  function broadcast() {
    try {
      emit(RELAY_EVENT_SUBSCRIPTIONS_SOCKET_EVENT, { subscriptions: listActive() });
    } catch {}
  }

  function listActive() { return activeRows().map(shapeSubscription); }

  /** The subscriptions whose sessions live here: this relay's watchers' and paired relays'. */
  function localWatchRows() {
    return activeRows().filter((row) => !isMirror(row));
  }

  function checkWatcherCapacity(watcherConversationId, adding = 1) {
    const watcher = toText(watcherConversationId);
    const count = activeRows().filter((row) => row.watcher_conversation_id === watcher).length;
    if (count + adding > RELAY_EVENT_LIMITS.activeSubscriptionsPerWatcher) {
      throw new RelayEventError('limit', `This conversation already has ${count} subscriptions; unsubscribe one first.`);
    }
  }

  /**
   * A watcher's subscriptions: the active ones and those that ended within
   * the hour. An active one says how many of its events its digest or quiet
   * window holds (`heldCount`) and when the first of them is due
   * (`nextDeliveryAt`, null when none is held).
   */
  function listSubscriptions({ watcherConversationId, includeEndedSinceMs = HOUR_MS } = {}) {
    if (!available) return [];
    const watcher = toText(watcherConversationId);
    const since = new Date(now() - includeEndedSinceMs).toISOString();
    const held = heldBySubscription(watcher);
    return sql.listForWatcher.all(watcher, since).map((row) => {
      const shaped = shapeSubscription(row);
      const mine = held.get(row.id);
      // An ended one says so only while its last event (a one-shot's) is held.
      if (shaped.endedAt && !mine) return shaped;
      return { ...shaped, heldCount: mine?.count || 0, nextDeliveryAt: mine ? new Date(mine.next).toISOString() : null };
    });
  }

  /** subscription id → `{ count, next }` of the watcher's events its options hold now. */
  function heldBySubscription(watcher) {
    const held = new Map();
    if (!watcher || isServedKey(watcher)) return held;
    let rows = [];
    try {
      rows = sql.listUndelivered.all(watcher);
    } catch {
      return held;
    }
    const at = now();
    for (const entry of planDelivery(watcher, rows)) {
      if (!entry.subscriptionId || entry.releaseAt <= at) continue;
      const current = held.get(entry.subscriptionId) || { count: 0, next: Infinity };
      current.count += 1;
      current.next = Math.min(current.next, entry.releaseAt);
      held.set(entry.subscriptionId, current);
    }
    return held;
  }

  // ─── Subscribe / unsubscribe ───────────────────────────────────────────────

  /**
   * A subscription's options, checked: `{ digest, quiet, exclude }` (null,
   * null, [] when not asked for). `exclude` goes with "all" only. Throws
   * RelayEventError (`invalid`, `unavailable` without migration 0019).
   */
  function prepareOptions({ all, digestMinutes = null, quietHours = null, exclude = null }) {
    let digest = null;
    if (digestMinutes !== null && digestMinutes !== undefined && digestMinutes !== '') {
      const number = Number(digestMinutes);
      if (!Number.isFinite(number)) throw new RelayEventError('invalid', 'digest_minutes must be a number of minutes');
      digest = Math.min(RELAY_EVENT_LIMITS.digestMinutesMax, Math.max(RELAY_EVENT_LIMITS.digestMinutesMin, Math.trunc(number)));
    }
    const quiet = normalizeRelayEventQuietHours(quietHours);
    if (!quiet.ok) throw new RelayEventError('invalid', quiet.error);
    const excluded = [...new Set((Array.isArray(exclude) ? exclude : []).map(toText).filter(Boolean))].map((id) => id.slice(0, 200));
    if (excluded.length && !all) {
      throw new RelayEventError('invalid', 'exclude goes with sessions ["all"] only; a list of sessions names what it watches.');
    }
    if (excluded.length > RELAY_EVENT_LIMITS.excludeMax) {
      throw new RelayEventError('invalid', `exclude takes at most ${RELAY_EVENT_LIMITS.excludeMax} sessions.`);
    }
    if ((digest !== null || quiet.value || excluded.length) && !optionsAvailable) {
      throw new RelayEventError('unavailable', 'digest_minutes, quiet_hours and exclude are not available on this relay right now (its storage is missing; see the server log).');
    }
    return { digest, quiet: quiet.value, exclude: excluded };
  }

  function optionsLogText(options) {
    const parts = [
      options?.digest ? `digest ${options.digest} min` : '',
      options?.quiet ? `quiet ${options.quiet.from}-${options.quiet.to} ${options.quiet.tz}` : '',
      options?.exclude?.length ? `${options.exclude.length} excluded` : '',
    ].filter(Boolean);
    return parts.length ? ` [${parts.join(', ')}]` : '';
  }

  function storeOptions(id, options) {
    if (!optionSql || !options) return;
    optionSql.setOptions.run(
      options.digest ?? null,
      options.quiet ? JSON.stringify(options.quiet) : null,
      options.exclude?.length ? JSON.stringify(options.exclude) : null,
      id,
    );
  }

  /**
   * What a subscribe asks for, checked: `{ all, ids, types, matchText,
   * stalled, heartbeat, options, projectId, pipelineId }`. Throws RelayEventError (`invalid`,
   * `notFound`). `ownId` is the watcher, never watched by itself.
   * `relayLevel` allows relay_restarted (this relay's own watchers only); a
   * subscription that names nothing else needs no sessions.
   */
  function prepareSubscription({
    scope,
    sessionIds,
    events,
    match,
    stalledMinutes,
    heartbeatMinutes,
    digestMinutes = null,
    quietHours = null,
    exclude = null,
    ownId = '',
    relayLevel = false,
    project = null,
    pipeline = null,
  }) {
    const all = scope === 'all';
    const ids = all ? [] : [...new Set((Array.isArray(sessionIds) ? sessionIds : []).map(toText).filter(Boolean))];
    const named = Array.isArray(events) ? events.map(toText).filter(Boolean) : [];
    const projectId = projectHooks.check({ project, named, all, ids, heartbeatMinutes });
    const pipelineId = pipelineHooks.check({ pipeline, named, all, ids, heartbeatMinutes, local: relayLevel });
    const relayLevelNamed = named.filter((type) => RELAY_EVENT_RELAY_LEVEL_TYPES.includes(type));
    if (relayLevelNamed.length && !relayLevel) {
      throw new RelayEventError('invalid', `${relayLevelNamed.join(', ')} is about the relay the watcher runs on and cannot be watched on another relay (an outage there shows as link_lost and link_restored).`);
    }
    if (!all && !ids.length && !needsNoSessions(named)) {
      throw new RelayEventError('invalid', `subscribe needs sessions (ids from list_sessions) or "all"${relayLevel ? `, unless events names only relay-level events (${RELAY_EVENT_RELAY_LEVEL_TYPES.join(', ')})` : ''}.`);
    }
    // No session, no work that could run: a heartbeat would never come.
    if (!all && !ids.length && heartbeatMinutes !== null && heartbeatMinutes !== undefined && heartbeatMinutes !== '') {
      throw new RelayEventError('invalid', `heartbeat_minutes needs sessions to watch; the relay-level events (${RELAY_EVENT_RELAY_LEVEL_TYPES.join(', ')}) have none.`);
    }
    if (ids.length > RELAY_EVENT_LIMITS.sessionsMax) {
      throw new RelayEventError('invalid', `subscribe takes at most ${RELAY_EVENT_LIMITS.sessionsMax} sessions; use "all" for more.`);
    }
    if (ownId && ids.includes(ownId)) {
      throw new RelayEventError('ownSession', `Session ${ownId} is the conversation you are running in: it is never watched, events of your own turns would wake you up.`);
    }
    const options = prepareOptions({ all, digestMinutes, quietHours, exclude });
    const missing = ids.filter((id) => !isLive(conversation(id)));
    if (missing.length) {
      throw new RelayEventError('notFound', `No live session with id ${missing.join(', ')} on this relay (archived sessions cannot be watched).`, { sessions: missing });
    }
    const types = Array.isArray(events) && events.length
      ? [...new Set(events.map(toText).filter((type) => RELAY_EVENT_SUBSCRIBABLE_TYPES.includes(type)))]
      : [...RELAY_EVENT_DEFAULT_TYPES];
    if (!types.length) throw new RelayEventError('invalid', `events must name some of: ${RELAY_EVENT_SUBSCRIBABLE_TYPES.join(', ')}`);
    // Named exactly as the old default was stored, this list would be read
    // as today's default and lose its task_finished (effectiveRelayEventTypes);
    // subagent_finished beside it changes nothing it takes and keeps it named.
    if (isLegacyDefaultRelayEventTypes(types)) types.push(RELAY_EVENT_SUBAGENT_FINISHED_TYPE);
    const compiled = compileRelayEventMatch(match);
    if (!compiled.ok) throw new RelayEventError('invalid', compiled.error);
    const stalled = Number.isFinite(Number(stalledMinutes)) && stalledMinutes !== null && stalledMinutes !== ''
      ? Math.min(RELAY_EVENT_LIMITS.stalledMinutesMax, Math.max(RELAY_EVENT_LIMITS.stalledMinutesMin, Math.trunc(Number(stalledMinutes))))
      : RELAY_EVENT_LIMITS.stalledMinutesDefault;
    const heartbeat = heartbeatMinutes === null || heartbeatMinutes === undefined || heartbeatMinutes === ''
      ? null
      : Math.min(RELAY_EVENT_LIMITS.heartbeatMinutesMax, Math.max(RELAY_EVENT_LIMITS.heartbeatMinutesMin, Math.trunc(Number(heartbeatMinutes))));
    if (heartbeat !== null && !Number.isFinite(heartbeat)) throw new RelayEventError('invalid', 'heartbeat_minutes must be a number of minutes');
    return { all, ids, types, matchText: toText(match) ? String(match) : null, stalled, heartbeat, options, projectId, pipelineId };
  }

  /**
   * A new subscription of `watcherConversationId`. `sessionIds` lists the
   * watched sessions, or `scope: 'all'` watches every session of the relay,
   * later ones included. Throws RelayEventError (code `invalid`, `notFound`,
   * `ownSession`, `limit`, `unavailable`).
   */
  function subscribe({
    watcherConversationId,
    scope = 'sessions',
    sessionIds = [],
    events = null,
    once = false,
    match = '',
    stalledMinutes = null,
    heartbeatMinutes = null,
    digestMinutes = null,
    quietHours = null,
    exclude = null,
    project = null,
    pipeline = null,
  } = {}) {
    if (!available) throw new RelayEventError('unavailable', 'Event subscriptions are not available on this relay right now (its storage is missing; see the server log).');
    const watcher = toText(watcherConversationId);
    if (!isLive(conversation(watcher))) throw new RelayEventError('notFound', 'The watching conversation was not found or is archived.');
    const prepared = prepareSubscription({
      scope, sessionIds, events, match, stalledMinutes, heartbeatMinutes, digestMinutes, quietHours, exclude, ownId: watcher, relayLevel: true, project, pipeline,
    });
    const { all, ids, types } = prepared;
    browserTabHooks.check({ types });
    checkWatcherCapacity(watcher);
    const id = `sub_${randomBytes(5).toString('hex')}`;
    const at = isoNow();
    db.transaction(() => {
      sql.insertSubscription.run(
        id,
        watcher,
        RELAY_EVENT_SELF_RELAY_ID,
        all ? 'all' : 'sessions',
        all ? null : JSON.stringify(ids),
        JSON.stringify(types),
        once ? 1 : 0,
        prepared.matchText,
        prepared.stalled,
        prepared.heartbeat,
        at,
      );
      storeOptions(id, prepared.options);
      projectHooks.store(id, prepared.projectId);
      pipelineHooks.store(id, prepared.pipelineId);
    })();
    const subscription = shapeSubscription(sql.getSubscription.get(id));
    // The watched set starts from what it is doing now: all_idle fires when
    // work that is running now (or starts later) has ended.
    noteBusy(sql.getSubscription.get(id));
    const what = all ? 'all sessions' : (ids.length ? `${ids.length} session${ids.length === 1 ? '' : 's'}` : 'this relay');
    log(`conv=${shortId(watcher)} subscribed ${id} to ${what} (${types.join(',')})${once ? ' once' : ''}${optionsLogText(prepared.options)}`);
    broadcast();
    return subscription;
  }

  function endSubscription(id, reason) {
    const changed = sql.endSubscription.run(isoNow(), reason, id).changes > 0;
    busyBySubscription.delete(id);
    idleSinceBySubscription.delete(id);
    busySinceBySubscription.delete(id);
    for (const key of [...stallReported.keys()]) {
      if (key.startsWith(`${id}:`)) stallReported.delete(key);
    }
    return changed;
  }

  /**
   * Ends one subscription of the watcher (`subscriptionId`), or all of them
   * (`'all'`). Without a watcher (the browser), any active subscription.
   * Returns the ended subscriptions.
   */
  /**
   * Ends a mirror here and leaves its end for the paired relay to learn on
   * the next fetch (at once when it answers, later when it does not).
   */
  function endMirror(row, reason) {
    if (!endSubscription(row.id, reason)) return false;
    try { remoteSql?.setRemoteSync.run('unsubscribe', row.id); } catch {}
    return true;
  }

  function notifyRemoteChange(relayIds) {
    for (const relayId of new Set(relayIds)) {
      try { onRemoteChange(relayId); } catch {}
    }
  }

  /**
   * Ends one subscription of the watcher (`subscriptionId`: its id, or for
   * one on a paired relay also that relay's id for it), or all of them
   * (`'all'`; with `relayId` only those watching that relay). Without a
   * watcher (the browser), any active subscription. Returns the ended ones.
   */
  function unsubscribe({ watcherConversationId = '', subscriptionId, reason = 'unsubscribed', relayId = null } = {}) {
    if (!available) throw new RelayEventError('unavailable', 'Event subscriptions are not available on this relay right now.');
    const watcher = toText(watcherConversationId);
    const target = toText(subscriptionId);
    if (!target) throw new RelayEventError('invalid', 'unsubscribe needs subscription_id (from subscribe or list_subscriptions), or "all".');
    const relay = relayId === null ? null : toText(relayId);
    const rows = activeRows().filter((row) => (!watcher || row.watcher_conversation_id === watcher)
      && (target === 'all'
        ? !!watcher && (relay === null || toText(row.relay_id) === relay)
        : row.id === target || (isMirror(row) && row.remote_subscription_id === target)));
    if (!rows.length) {
      throw new RelayEventError('notFound', target === 'all'
        ? `This conversation has no active subscriptions${relay && relay !== RELAY_EVENT_SELF_RELAY_ID ? ' on that relay' : ''}.`
        : `No active subscription ${target}${watcher ? ' of this conversation' : ''}.`);
    }
    const ended = [];
    const remoteRelays = [];
    for (const row of rows) {
      const done = isMirror(row) ? endMirror(row, reason) : endSubscription(row.id, reason);
      if (!done) continue;
      if (isMirror(row)) remoteRelays.push(toText(row.relay_id));
      ended.push(shapeSubscription(sql.getSubscription.get(row.id)));
    }
    if (ended.length) {
      log(`${ended.map((sub) => sub.id).join(', ')} ended (${reason})`);
      dropOrphanedEvents(new Set(ended.map((sub) => sub.watcher)));
      broadcast();
      notifyRemoteChange(remoteRelays);
    }
    return ended;
  }

  /**
   * What a transfer from `fromConversationId` to `toConversationId` would
   * move, for the approval card: `{ from: { id, title }, count, includesAll,
   * subscriptions }`. Throws RelayEventError like transferSubscriptions.
   */
  function previewTransfer({ fromConversationId, toConversationId, relayId = null } = {}) {
    if (!available) throw new RelayEventError('unavailable', 'Event subscriptions are not available on this relay right now.');
    const from = toText(fromConversationId);
    const to = toText(toConversationId);
    const relay = relayId === null ? null : toText(relayId);
    if (!from) throw new RelayEventError('invalid', 'transfer_subscriptions needs from (the id of the conversation that watches now).');
    if (from === to) throw new RelayEventError('invalid', 'from is this conversation: its subscriptions are already here.');
    if (!isLive(conversation(to))) throw new RelayEventError('notFound', 'The watching conversation was not found or is archived.');
    const fromRow = conversation(from);
    const rows = activeRows().filter((row) => row.watcher_conversation_id === from && (relay === null || toText(row.relay_id) === relay));
    if (!rows.length) {
      throw new RelayEventError('notFound', fromRow
        ? `Session ${from} has no active subscriptions${relay !== null ? ' on that relay' : ''} to transfer${isLive(fromRow) ? '' : ' (it is archived, which ended them)'}.`
        : `No session with id ${from} on this relay.`);
    }
    const mine = activeRows().filter((row) => row.watcher_conversation_id === to).length;
    if (mine + rows.length > RELAY_EVENT_LIMITS.activeSubscriptionsPerWatcher) {
      throw new RelayEventError('limit', `This conversation has ${mine} subscriptions; with ${rows.length} more it would pass the limit of ${RELAY_EVENT_LIMITS.activeSubscriptionsPerWatcher}.`);
    }
    const subscriptions = rows.map(shapeSubscription);
    return {
      from: { id: from, title: toText(fromRow?.title) || null },
      count: rows.length,
      includesAll: rows.some((row) => toText(row.scope) === 'all'),
      // The paired relays among them, by name, for the card.
      relays: [...new Set(subscriptions.filter((sub) => sub.remoteId).map((sub) => sub.relayName || sub.relay))],
      subscriptions,
    };
  }

  /**
   * Moves every active subscription of `fromConversationId`, its settings
   * kept, and its undelivered events to `toConversationId`. The new watcher
   * is dropped from the moved session lists (it is never watched); a list
   * left empty ends. Returns `{ moved, ended }`.
   */
  function transferSubscriptions({ fromConversationId, toConversationId, relayId = null } = {}) {
    const preview = previewTransfer({ fromConversationId, toConversationId, relayId });
    const from = preview.from.id;
    const to = toText(toConversationId);
    const relay = relayId === null ? null : toText(relayId);
    const ended = [];
    const move = db.transaction(() => {
      if (relay === null) sql.moveSubscriptions.run(to, from);
      else remoteSql.moveSubscriptionsOfRelay.run(to, from, relay);
      for (const subscription of preview.subscriptions) {
        // A paired relay's session ids are never this relay's conversations.
        if (subscription.scope === 'all' || subscription.remoteId) continue;
        const ids = subscription.sessions.map((session) => session.id);
        if (!ids.includes(to)) continue;
        const rest = ids.filter((id) => id !== to);
        if (rest.length) sql.setSessions.run(JSON.stringify(rest), subscription.id);
        else if (endSubscription(subscription.id, 'transferred-empty')) ended.push(subscription.id);
      }
      if (relay === null) sql.moveUndelivered.run(to, from);
      else remoteSql.moveUndeliveredOfRelay.run(to, from, relay);
      sql.dropUndeliveredAbout.run(to, to);
    });
    move();
    const pending = flushTimers.get(from);
    if (pending) clearTimer(pending.timer);
    flushTimers.delete(from);
    for (const subscription of preview.subscriptions) {
      busySinceBySubscription.delete(subscription.id);
      if (!subscription.remoteId) noteBusy(sql.getSubscription.get(subscription.id));
    }
    scheduleFlush(to);
    log(`conv=${shortId(from)} → conv=${shortId(to)}: ${preview.count} subscription${preview.count === 1 ? '' : 's'} transferred`);
    broadcast();
    // The paired relays learn the new watcher's name with the next fetch.
    notifyRemoteChange(preview.subscriptions.filter((sub) => sub.remoteId).map((sub) => sub.relay));
    const moved = preview.subscriptions
      .filter((subscription) => !ended.includes(subscription.id))
      .map((subscription) => shapeSubscription(sql.getSubscription.get(subscription.id)));
    return { from: preview.from, moved, ended };
  }

  /** Undelivered events of a watcher with no active subscription left go. */
  function dropOrphanedEvents(watchers) {
    const stillWatching = new Set(activeRows().map((row) => row.watcher_conversation_id));
    for (const watcher of watchers) {
      // A paired relay's events wait for its fetch (and the retention bound):
      // its subscription's last events and its end must still reach it.
      if (stillWatching.has(watcher) || isServedKey(watcher)) continue;
      // The event of a one-shot subscription that fired is still owed: it
      // may be held by that subscription's options.
      try { sql.dropUndeliveredUnowed.run(watcher); } catch {}
      const pending = flushTimers.get(watcher);
      if (pending) clearTimer(pending.timer);
      flushTimers.delete(watcher);
      scheduleFlush(watcher);
    }
  }

  /** A conversation was archived or deleted: its subscriptions and its place in others end. */
  function noteConversationGone(conversationId, { deleted = false } = {}) {
    pipelineTaps.gone(conversationId, { deleted });
    if (!available) return;
    const id = toText(conversationId);
    if (!id) return;
    const touched = new Set();
    const remoteRelays = [];
    for (const row of activeRows()) {
      if (row.watcher_conversation_id === id) {
        const reason = deleted ? 'watcher-deleted' : 'watcher-archived';
        if (isMirror(row) ? endMirror(row, reason) : endSubscription(row.id, reason)) touched.add(row.watcher_conversation_id);
        if (isMirror(row)) remoteRelays.push(toText(row.relay_id));
        continue;
      }
      // A mirror lists a paired relay's sessions, never this one's.
      if (toText(row.scope) === 'all' || isMirror(row)) continue;
      const ids = parseJson(row.session_ids_json, []).map(toText);
      if (!ids.includes(id)) continue;
      const rest = ids.filter((sessionId) => sessionId !== id);
      if (rest.length) sql.setSessions.run(JSON.stringify(rest), row.id);
      else endSubscription(row.id, deleted ? 'deleted' : 'archived');
      touched.add(row.watcher_conversation_id);
    }
    tracker?.forget?.(id);
    if (touched.size) {
      log(`conv=${shortId(id)} ${deleted ? 'deleted' : 'archived'}: subscriptions updated`);
      dropOrphanedEvents(touched);
      broadcast();
      notifyRemoteChange(remoteRelays);
    }
  }

  // ─── Recording ─────────────────────────────────────────────────────────────

  function subscriptionCovers(row, sessionId) {
    if (row.watcher_conversation_id === sessionId) return false;
    if (toText(row.scope) === 'all') return !excludes(row, sessionId);
    return parseJson(row.session_ids_json, []).map(toText).includes(sessionId);
  }

  /** `event` is `{ type, detail }`: a task_finished's kind decides under subagent_finished. */
  function wants(row, event) {
    return relayEventTypesTake(storedTypes(row), event);
  }

  /** `match` filters the events it can be tried on; the others pass. */
  function passesMatch(row, event) {
    const pattern = toText(row.match) ? row.match : '';
    if (!pattern) return { pass: true, hit: false };
    const text = relayEventMatchText(event);
    if (text === null) return { pass: true, hit: false };
    const compiled = compileRelayEventMatch(pattern);
    if (!compiled.ok || !compiled.regex) return { pass: true, hit: false };
    const hit = compiled.regex.test(text);
    return { pass: hit, hit };
  }

  function buildEvent(type, sessionId, detail) {
    const session = sessionId ? conversation(sessionId) : null;
    return {
      v: RELAY_EVENT_VERSION,
      relay: { id: RELAY_EVENT_SELF_RELAY_ID, name: toText(relayName()) || null },
      session: sessionId ? { id: sessionId, title: toText(session?.title) || null } : null,
      type,
      at: isoNow(),
      detail: detail && typeof detail === 'object' ? detail : {},
    };
  }

  /**
   * One event of a session. Every active subscription that covers the
   * session and wants the type gets it, one row per watcher.
   */
  function record(type, sessionId, detail = {}) {
    if (!available || !RELAY_EVENT_TYPES.includes(type)) return 0;
    const id = toText(sessionId);
    if (!id) return 0;
    observers.tell(type, id, detail);
    const rows = localWatchRows().filter((row) => wants(row, { type, detail }) && subscriptionCovers(row, id));
    if (!rows.length) return 0;
    const event = buildEvent(type, id, detail);
    return enqueueForRows(rows, event, id);
  }

  function enqueueForRows(rows, event, sessionId) {
    const byWatcher = new Map();
    for (const row of rows) {
      const verdict = passesMatch(row, event);
      if (!verdict.pass) continue;
      const list = byWatcher.get(row.watcher_conversation_id) || [];
      list.push({ row, hit: verdict.hit });
      byWatcher.set(row.watcher_conversation_id, list);
    }
    const urgent = isUrgentRelayEventType(event.type);
    // The stored copy keeps the full reply for a match tried later; the
    // message shows the preview only.
    const stored = { ...event, detail: { ...event.detail } };
    delete stored.detail.replyText;
    let recorded = 0;
    for (const [watcher, matches] of byWatcher) {
      const first = matches[0].row;
      // A one-shot subscription ends with this event; with a match, only
      // with an event that matched.
      const heartbeat = event.type === RELAY_EVENT_HEARTBEAT_TYPE;
      const ending = heartbeat ? [] : matches
        .filter(({ row, hit }) => Number(row.once || 0) === 1 && (!toText(row.match) || hit))
        .map(({ row }) => row.id);
      // The watcher already has this reply (it waited for it itself), or
      // gets it as a late reply. One that ends a one-shot subscription still
      // goes, or it would never end.
      if (!ending.length && ownReplyCovered(watcher, event)) {
        log(`conv=${shortId(watcher)} turn_end of ${shortId(sessionId)} not recorded: the watcher received that reply itself or gets it as a late reply`);
        continue;
      }
      const payload = { ...stored, subscriptionIds: matches.map(({ row }) => row.id), ...(ending.length ? { ends: ending } : {}) };
      sql.insertEvent.run(first.id, watcher, RELAY_EVENT_SELF_RELAY_ID, sessionId || '', event.type, urgent ? 1 : 0, JSON.stringify(payload), event.at);
      if (!heartbeat) for (const { row } of matches) sql.markFired.run(event.at, row.id);
      for (const subscriptionId of ending) endSubscription(subscriptionId, 'fired');
      if (deferred) {
        deferred.broadcast ||= ending.length > 0;
        deferred.flushes.set(watcher, deferred.flushes.get(watcher) || urgent);
      } else {
        if (ending.length) broadcast();
        scheduleFlush(watcher, { urgent });
      }
      recorded += 1;
    }
    return recorded;
  }

  // ─── Flushing ──────────────────────────────────────────────────────────────

  function wakesInLastHour(watcher) {
    try {
      return Number(sql.countWakes.get(watcher, new Date(now() - HOUR_MS).toISOString(), RELAY_EVENT_HEARTBEAT_TYPE)?.n || 0);
    } catch {
      return 0;
    }
  }

  function overCap(watcher) {
    return wakesInLastHour(watcher) >= RELAY_EVENT_LIMITS.wakesPerHour;
  }

  const isHeartbeatRow = (row) => toText(row.type) === RELAY_EVENT_HEARTBEAT_TYPE;

  function coalescedDue(rows) {
    const first = Math.min(...rows.map((row) => Date.parse(String(row.created_at)) || now()));
    return Math.max(now(), first + RELAY_EVENT_LIMITS.coalesceMs);
  }

  function digestDue(watcher) {
    const last = Date.parse(String(sql.lastWake.get(watcher, RELAY_EVENT_HEARTBEAT_TYPE)?.at || '')) || now();
    return Math.max(now(), last + RELAY_EVENT_LIMITS.digestIntervalMs);
  }

  // ─── Held events: options and the watcher's own waits ─────────────────────

  function ownWaitKey(watcher, messageId) {
    return `${watcher}\n${messageId}`;
  }

  /** Until when a turn_end waits for the watcher's own wait on its reply, or 0. */
  function ownWaitHold(watcher, row, payload) {
    if (toText(row.type) !== 'turn_end') return 0;
    const messageId = toText(payload?.detail?.messageId);
    if (!messageId) return 0;
    const wait = ownWaits.get(ownWaitKey(watcher, messageId));
    return wait && wait.until > now() ? wait.until : 0;
  }

  /**
   * Whether a turn_end is of the watcher's own prompt whose finished reply it
   * received, or that is owed a late reply (open, or delivered as one): the
   * late reply carries the whole reply. A wait that returned without the
   * reply, and a prompt from before the upgrade, keep their turn_end.
   */
  function ownReplyCovered(watcher, event) {
    if (!ownSql || toText(event?.type) !== 'turn_end') return false;
    const messageId = toText(event?.detail?.messageId);
    if (!messageId) return false;
    try {
      const own = ownSql.get.get(messageId);
      if (!own || own.watcher_conversation_id !== watcher) return false;
      return !!own.received_at || (!!lateSql && (own.late_state === null || OWED_LATE_STATES.has(own.late_state)));
    } catch {
      return false;
    }
  }

  /**
   * When one subscription lets a non-urgent event go: at once without
   * options; with a digest, digest_minutes after its last digest row (or its
   * start); a time inside the quiet window moves to the window's end.
   */
  function optionRelease(sub, row) {
    const open = { releaseAt: 0, held: null, subscriptionId: null, digestSubscriptionId: null };
    if (!sub) return open;
    const { digest, quiet } = optionsOf(sub);
    if (!digest && !quiet) return open;
    let releaseAt = Date.parse(String(row.created_at)) || now();
    let held = null;
    if (digest) {
      const last = Date.parse(String(sub.digest_last_at || '')) || Date.parse(String(sub.created_at || '')) || 0;
      releaseAt = Math.max(releaseAt, last + digest * 60_000);
      held = { reason: 'digest', minutes: digest, subscriptionId: sub.id };
    }
    if (quiet) {
      const end = relayEventQuietWindowEnd(quiet, releaseAt);
      if (end !== null) {
        releaseAt = end;
        held = { reason: 'quiet', ...quiet };
      }
    }
    return { releaseAt, held, subscriptionId: sub.id, digestSubscriptionId: digest ? sub.id : null };
  }

  /**
   * When each undelivered event of a watcher may go: `{ row, payload,
   * releaseAt, held, subscriptionId, digestSubscriptionId }`, releaseAt 0
   * for at once. Urgent events and heartbeats are never held; a turn_end the
   * watcher is waiting for itself waits for that wait; the others go when
   * the first of the subscriptions that took them lets them (one without
   * options at once). A riding-along late reply (`riding`) goes with the
   * first other event that goes, never alone. Rebuilt from the rows and the
   * subscriptions each time, so a restart changes nothing.
   */
  function planDelivery(watcher, rows) {
    const subscriptions = new Map(activeRows().filter((row) => row.watcher_conversation_id === watcher).map((row) => [row.id, row]));
    // A one-shot subscription ends as its event is recorded: that event
    // still keeps to its options.
    const subscriptionOf = (id) => {
      if (subscriptions.has(id)) return subscriptions.get(id);
      let row = null;
      try {
        row = sql.getSubscription.get(id) || null;
      } catch {}
      const fired = row && row.watcher_conversation_id === watcher && toText(row.end_reason) === 'fired' ? row : null;
      subscriptions.set(id, fired);
      return fired;
    };
    const plan = rows.map((row) => {
      const payload = parseJson(row.payload_json, null);
      const open = { row, payload, releaseAt: 0, held: null, subscriptionId: null, digestSubscriptionId: null };
      if (Number(row.urgent) === 1 || isHeartbeatRow(row)) return open;
      const waitUntil = ownWaitHold(watcher, row, payload);
      if (waitUntil) return { ...open, releaseAt: waitUntil };
      const named = Array.isArray(payload?.subscriptionIds) && payload.subscriptionIds.length
        ? payload.subscriptionIds.map(toText)
        : [toText(row.subscription_id)];
      // A subscription that ended otherwise (unsubscribed) has no say any
      // more; with none left that has, the event goes as usual.
      let best = null;
      for (const id of named) {
        const subscription = subscriptionOf(id);
        if (!subscription) continue;
        const option = optionRelease(subscription, row);
        if (!best || option.releaseAt < best.releaseAt) best = option;
      }
      return best ? { ...open, ...best } : open;
    });
    const rides = (entry) => toText(entry.row.type) === RELAY_EVENT_LATE_REPLY_TYPE && entry.payload?.detail?.rides === true;
    const carrier = Math.min(...plan.filter((entry) => !rides(entry)).map((entry) => entry.releaseAt));
    return plan.map((entry) => (rides(entry) ? { ...entry, releaseAt: carrier, riding: true } : entry));
  }

  function readyDue(watcher, undelivered) {
    if (undelivered.some((row) => Number(row.urgent) === 1)) return now();
    if (overCap(watcher)) {
      // Heartbeats are not held for the digest: they go after the usual
      // coalescing, alone.
      const heartbeats = undelivered.filter(isHeartbeatRow);
      const others = undelivered.filter((row) => !isHeartbeatRow(row));
      const dues = [];
      if (heartbeats.length) dues.push(coalescedDue(heartbeats));
      if (others.length) dues.push(digestDue(watcher));
      return Math.min(...dues);
    }
    return coalescedDue(undelivered);
  }

  /** The next flush: what is ready by the usual rules, else the first held event's time. */
  function dueAtFor(watcher, plan) {
    const at = now();
    const ready = plan.filter((entry) => entry.releaseAt <= at && !entry.riding).map((entry) => entry.row);
    const dues = plan.filter((entry) => entry.releaseAt > at && Number.isFinite(entry.releaseAt)).map((entry) => entry.releaseAt);
    if (ready.length) dues.push(readyDue(watcher, ready));
    return Math.min(...dues);
  }

  function scheduleFlush(watcher, { urgent = false } = {}) {
    // A paired relay's events wait for its fetch.
    if (isServedKey(watcher)) return;
    let undelivered = [];
    try {
      undelivered = sql.listUndelivered.all(watcher);
    } catch {
      return;
    }
    if (!undelivered.length) return;
    const dueAt = urgent ? now() : dueAtFor(watcher, planDelivery(watcher, undelivered));
    // Only riding-along rows: they wait for the next event.
    if (!Number.isFinite(dueAt)) return;
    const current = flushTimers.get(watcher);
    if (current && current.dueAt <= dueAt) return;
    if (current) clearTimer(current.timer);
    const delay = Math.max(0, dueAt - now());
    armFlush(watcher, dueAt, delay);
  }

  // A failed flush is tried again with backoff (30 s, doubling, up to 10 min).
  function armFlush(watcher, dueAt, delay) {
    const timer = setTimer(() => {
      flushTimers.delete(watcher);
      try {
        flush(watcher);
        delivery?.flushSucceeded(watcher);
      } catch (error) {
        const retryMs = delivery?.flushFailed(watcher) ?? null;
        warn(`flush failed conv=${shortId(watcher)}: ${toText(error?.message || error).slice(0, 200)}${retryMs === null ? '' : `; trying again in ${Math.round(retryMs / 1000)} s`}`);
        if (retryMs !== null && !flushTimers.has(watcher)) armFlush(watcher, now() + retryMs, retryMs);
      }
    }, delay);
    flushTimers.set(watcher, { timer, dueAt });
  }

  /**
   * Writes the watcher's undelivered events that are not held into its
   * conversation now: appended to its event row that is still pending, else
   * as a new message. Returns `{ messageId, merged, digest, count }` or null.
   */
  function flush(watcher) {
    if (!available || isHeld() || isServedKey(watcher)) return null;
    const undelivered = dropWithheldTabEvents(watcher, sql.listUndelivered.all(watcher));
    if (!undelivered.length) return null;
    const target = conversation(watcher);
    if (!isLive(target)) {
      sql.dropUndelivered.run(watcher);
      return null;
    }
    const readyAt = now();
    const plan = new Map(planDelivery(watcher, undelivered).filter((entry) => entry.releaseAt <= readyAt).map((entry) => [entry.row.id, entry]));
    let rows = undelivered.filter((row) => plan.has(row.id));
    if (!rows.length) {
      scheduleFlush(watcher);
      return null;
    }
    const urgent = rows.some((row) => Number(row.urgent) === 1);
    const capped = overCap(watcher);
    let digest = false;
    // Past the cap only an urgent event or the digest's time sends all;
    // before that, heartbeats go alone.
    if (capped && !urgent) {
      if (digestDue(watcher) > now()) {
        const heartbeats = rows.filter(isHeartbeatRow);
        if (!heartbeats.length || coalescedDue(heartbeats) > now()) {
          scheduleFlush(watcher);
          return null;
        }
        rows = heartbeats;
      } else {
        digest = rows.some((row) => !isHeartbeatRow(row));
      }
    }
    // An event a subscription's options held says so in its line's message;
    // the mark is stored, for the text rebuilt when more is appended.
    const marked = rows.map((row) => {
      const { payload, held } = plan.get(row.id);
      return { row, payload: payload && held ? { ...payload, held } : payload, held };
    });
    const events = marked.map((entry) => entry.payload).filter(Boolean);
    const ended = [...new Set(events.flatMap((event) => (Array.isArray(event.ends) ? event.ends : [])))];
    const digestSubscriptions = [...new Set(rows.map((row) => plan.get(row.id).digestSubscriptionId).filter(Boolean))];
    const at = isoNow();
    let result = null;
    const write = db.transaction(() => {
      for (const entry of marked) {
        if (entry.held && entry.payload) sql.setEventPayload.run(JSON.stringify(entry.payload), entry.row.id);
      }
      for (const id of digestSubscriptions) optionSql?.markDigestDelivered.run(at, id);
      const pending = sql.findPendingEventRow.get(watcher, RELAY_EVENT_MESSAGE_KIND) || null;
      if (pending) {
        const earlier = sql.listEventsOfMessage.all(pending.id).map((row) => parseJson(row.payload_json, null)).filter(Boolean);
        const all = [...earlier, ...events];
        const allEnded = [...new Set(all.flatMap((event) => (Array.isArray(event.ends) ? event.ends : [])))];
        const text = buildRelayEventMessageText(all, { digest, ended: allEnded });
        sql.updateQueueText.run(text, pending.id);
        sql.updateMessageText.run(text, pending.id);
        for (const row of rows) sql.markDelivered.run(at, pending.id, row.id);
        const timestamp = sql.getMessageTimestamp.get(pending.id)?.timestamp || at;
        result = { messageId: String(pending.id), merged: true, digest, count: rows.length, text, timestamp };
        return;
      }
      const messageId = randomUUID();
      const text = buildRelayEventMessageText(events, { digest, ended });
      const runtimeSession = stmts.getRuntimeSessionByConversation?.get?.(watcher) || null;
      const latestModel = stmts.getLatestConversationModel?.get?.(watcher)?.model || null;
      // The model the conversation last ran on, as the usage-limit follow-up
      // picks it.
      const model = toText(latestModel) || toText(runtimeSession?.provider_model) || toText(runtimeSession?.model) || null;
      const modelVariant = model;
      const relayMode = toText(target.preferred_relay_mode) || 'agent';
      const owner = toText(runtimeSession?.sdk_session_id) || null;
      stmts.insertMsg.run(
        messageId,
        watcher,
        'user',
        text,
        modelVariant || null,
        relayMode,
        null,
        at,
        modelVariant || null,
        null,
        toText(modelVariant).toLowerCase() === 'auto' ? 'auto' : 'manual',
      );
      stmts.setMessageKind?.run?.(RELAY_EVENT_MESSAGE_KIND, messageId);
      stmts.updateConvTime?.run?.(at, watcher);
      const queueArgs = [
        messageId,
        watcher,
        runtimeSession?.id || null,
        0,
        model,
        modelVariant || null,
        toText(target.preferred_reasoning_effort) || null,
        null,
        relayMode,
        text,
        null,
        at,
        owner,
        owner ? at : null,
        null,
        null,
      ];
      if (stmts.queueHasImageOperationId || stmts.insertQ?.source?.includes?.('image_operation_id')) queueArgs.push(null);
      // The watcher is live (checked above); were it archived, the row
      // would bring it back rather than wait unseen.
      const { unarchived } = queueIntoConversation(db, stmts, queueArgs);
      for (const row of rows) sql.markDelivered.run(at, messageId, row.id);
      result = { messageId, merged: false, digest, count: rows.length, text, model: modelVariant, relayMode, owner, timestamp: at, unarchived };
    });
    write();
    if (!result) return null;
    // Whatever stayed behind (held for the digest) gets its own timer.
    scheduleFlush(watcher);
    if (result.merged) {
      try {
        emit('message_updated', {
          conversationId: watcher,
          messageId: result.messageId,
          message: { role: 'user', text: result.text, kind: RELAY_EVENT_MESSAGE_KIND, attachments: [], timestamp: result.timestamp },
        });
      } catch {}
    } else {
      if (result.unarchived) {
        try { emit(...unarchivedConversationEvent(watcher)); } catch {}
      }
      try {
        emit('user_message', {
          conversationId: watcher,
          messageId: result.messageId,
          senderClientId: null,
          message: {
            role: 'user',
            text: result.text,
            model: result.model,
            mode: result.relayMode,
            attachments: [],
            timestamp: result.timestamp,
            kind: RELAY_EVENT_MESSAGE_KIND,
          },
        });
      } catch {}
      try { emit('message_status', { messageId: result.messageId, conversationId: watcher, status: 'pending' }); } catch {}
      try { wakeWatcher({ conversationId: watcher, ownerSessionId: result.owner, messageId: result.messageId }); } catch {}
    }
    log(`conv=${shortId(watcher)} ${result.merged ? 'appended' : 'woken with'} ${result.count} event${result.count === 1 ? '' : 's'}${result.digest ? ' (digest)' : ''}`);
    return result;
  }

  // ─── Paired relays: the watched side ───────────────────────────────────────

  function requireCross() {
    if (!crossAvailable) {
      throw new RelayEventError('unavailable', 'Event subscriptions across relays are not available on this relay right now (its storage is missing; see the server log).');
    }
  }

  function subscriberOf(value) {
    const subscriber = cleanSubscriberRelayId(value);
    if (!subscriber) throw new RelayEventError('invalid', 'The calling relay sent no relay id (X-OAR-Remote-Origin).');
    return subscriber;
  }

  /**
   * A paired relay's agent subscribes to sessions here. `subscriberRelayId`
   * is that relay's own id as its request states it; the watcher is a
   * conversation there (`watcherId`, `watcherTitle`, for display only).
   * Same rules as subscribe; at most activeSubscriptionsPerWatcher per
   * watcher and remoteSubscriptionsPerRelay per relay. `dryRun` checks all
   * of it and stores nothing: the other relay asks its user only then.
   */
  function subscribeServed({
    subscriberRelayId,
    subscriberRelayName = '',
    watcherId = '',
    watcherTitle = '',
    scope = 'sessions',
    sessionIds = [],
    events = null,
    once = false,
    match = '',
    stalledMinutes = null,
    heartbeatMinutes = null,
    exclude = null,
    dryRun = false,
    project = null,
  } = {}) {
    if (!available) throw new RelayEventError('unavailable', 'Event subscriptions are not available on this relay right now (its storage is missing; see the server log).');
    requireCross();
    const subscriber = subscriberOf(subscriberRelayId);
    const watcher = toText(watcherId).slice(0, 200);
    // Digest and quiet hours are the watching relay's to apply; the sessions
    // an "all" subscription leaves out matter here too (all_idle, stalled,
    // the heartbeat's list).
    const prepared = prepareSubscription({ scope, sessionIds, events, match, stalledMinutes, heartbeatMinutes, exclude, project });
    const { all, ids, types } = prepared;
    browserTabHooks.check({ types, subscriberRelayId: subscriber });
    if (Number(remoteSql.countServedOfWatcher.get(subscriber, watcher)?.n || 0) >= RELAY_EVENT_LIMITS.activeSubscriptionsPerWatcher) {
      throw new RelayEventError('limit', `That conversation already has ${RELAY_EVENT_LIMITS.activeSubscriptionsPerWatcher} subscriptions on this relay; unsubscribe one first.`);
    }
    if (Number(remoteSql.countServedActive.get(subscriber)?.n || 0) >= RELAY_EVENT_LIMITS.remoteSubscriptionsPerRelay) {
      throw new RelayEventError('limit', `Your relay already has ${RELAY_EVENT_LIMITS.remoteSubscriptionsPerRelay} subscriptions on this relay; end some first.`);
    }
    if (dryRun) {
      return {
        id: null,
        scope: all ? 'all' : 'sessions',
        sessions: all ? 'all' : ids.map((sessionId) => ({ id: sessionId, title: toText(conversation(sessionId)?.title) || null })),
        events: types,
        once: once === true,
        ...(prepared.matchText ? { match: prepared.matchText } : {}),
        stalledMinutes: prepared.stalled,
        ...(prepared.heartbeat ? { heartbeatMinutes: prepared.heartbeat } : {}),
        ...(prepared.options.exclude.length ? { exclude: prepared.options.exclude } : {}),
        ...projectHooks.shape({ project_id: prepared.projectId }),
      };
    }
    const id = `sub_${randomBytes(5).toString('hex')}`;
    const at = isoNow();
    db.transaction(() => {
      remoteSql.insertServed.run(
        id,
        servedWatcherKey(subscriber),
        RELAY_EVENT_SELF_RELAY_ID,
        all ? 'all' : 'sessions',
        all ? null : JSON.stringify(ids),
        JSON.stringify(types),
        once ? 1 : 0,
        prepared.matchText,
        prepared.stalled,
        prepared.heartbeat,
        at,
        subscriber,
        toText(subscriberRelayName).slice(0, 60) || null,
        watcher || null,
        toText(watcherTitle).slice(0, 200) || null,
        at,
      );
      storeOptions(id, { exclude: prepared.options.exclude });
      projectHooks.store(id, prepared.projectId);
    })();
    const row = sql.getSubscription.get(id);
    noteBusy(row);
    log(`relay ${shortId(subscriber)} subscribed ${id} to ${all ? 'all sessions' : `${ids.length} session${ids.length === 1 ? '' : 's'}`} (${types.join(',')})${once ? ' once' : ''}`);
    broadcast();
    return shapeSubscription(row);
  }

  /** What a paired relay is told about one of its subscriptions here. */
  function servedState(row, subscriber, id) {
    if (!row || toText(row.subscriber_relay_id) !== subscriber) return { id, active: false, endReason: 'unknown' };
    const shaped = shapeSubscription(row);
    return {
      id,
      active: !row.ended_at,
      ...(row.ended_at ? { endedAt: row.ended_at, endReason: row.end_reason || null } : {}),
      scope: shaped.scope,
      sessions: shaped.sessions,
    };
  }

  /**
   * A paired relay fetches its events. Everything up to `after` (the last
   * event id it stored) is acknowledged and deleted here; `ended` are
   * subscriptions it ended (unsubscribe, its watcher archived), applied now;
   * `subscriptions` lists the ones it still holds, with their watcher, and
   * gets their state back. Returns `{ events, cursor, more, subscriptions,
   * ended, dropped }`: at most remotePullBatch events after `after`, oldest
   * first; `dropped` counts per subscription what was not kept since the
   * last fetch.
   */
  function pullServed({ subscriberRelayId, after = 0, subscriptions = [], ended = [] } = {}) {
    if (!available) throw new RelayEventError('unavailable', 'Event subscriptions are not available on this relay right now.');
    requireCross();
    const subscriber = subscriberOf(subscriberRelayId);
    const key = servedWatcherKey(subscriber);
    const ack = Math.max(0, Math.trunc(Number(after) || 0));
    const listed = (Array.isArray(subscriptions) ? subscriptions : [])
      .filter((entry) => entry && typeof entry === 'object')
      .slice(0, RELAY_EVENT_LIMITS.remoteSubscriptionsPerRelay)
      .map((entry) => ({ id: toText(entry.id), watcher: entry.watcher && typeof entry.watcher === 'object' ? entry.watcher : null }))
      .filter((entry) => entry.id);
    const endedIds = [...new Set((Array.isArray(ended) ? ended : []).map(toText).filter(Boolean))].slice(0, RELAY_EVENT_LIMITS.remoteSubscriptionsPerRelay);
    const at = isoNow();
    let result = null;
    let changed = false;
    db.transaction(() => {
      if (ack > 0) remoteSql.deleteServedThrough.run(key, ack);
      const acked = [];
      for (const id of endedIds) {
        const row = sql.getSubscription.get(id);
        if (row && toText(row.subscriber_relay_id) === subscriber && !row.ended_at && endSubscription(id, 'unsubscribed')) changed = true;
        // Unknown or someone else's: nothing to end here either.
        acked.push(id);
      }
      for (const entry of listed) {
        const row = sql.getSubscription.get(entry.id);
        if (!row || toText(row.subscriber_relay_id) !== subscriber || row.ended_at || !entry.watcher) continue;
        const watcherId = toText(entry.watcher.conversationId).slice(0, 200) || null;
        const watcherTitle = toText(entry.watcher.title).slice(0, 200) || null;
        if (watcherId !== (row.subscriber_watcher_id || null) || watcherTitle !== (row.subscriber_watcher_title || null)) {
          remoteSql.setServedWatcher.run(watcherId, watcherTitle, entry.id);
          changed = true;
        }
      }
      remoteSql.touchServed.run(at, subscriber);
      const batch = RELAY_EVENT_LIMITS.remotePullBatch;
      // Tab events that may not go out now are dropped before the page is read.
      dropWithheldServedTabEvents(key, subscriber);
      const rows = remoteSql.listServedEvents.all(key, ack, batch + 1);
      const page = rows.slice(0, batch);
      const dropped = {};
      for (const entry of listed) {
        const row = sql.getSubscription.get(entry.id);
        if (!row || toText(row.subscriber_relay_id) !== subscriber || !(Number(row.dropped_count) > 0)) continue;
        dropped[entry.id] = Number(row.dropped_count);
        remoteSql.takeDropped.run(entry.id);
      }
      result = {
        events: page.map((row) => ({
          id: Number(row.id),
          type: row.type,
          urgent: Number(row.urgent) === 1,
          createdAt: row.created_at,
          payload: parseJson(row.payload_json, null),
        })),
        cursor: page.length ? Number(page.at(-1).id) : ack,
        more: rows.length > batch,
        subscriptions: listed.map((entry) => servedState(sql.getSubscription.get(entry.id), subscriber, entry.id)),
        ended: acked,
        dropped,
      };
    })();
    if (changed) broadcast();
    return result;
  }

  /**
   * The retention bound of what paired relays have not fetched: per
   * subscription the newest remoteKeepEvents (questions and errors kept
   * longest), nothing older than remoteKeepDays; a subscription not fetched
   * for remoteKeepDays ends ('subscriber-gone'). On the watching side an end
   * not confirmed for as long is no longer sent: that relay ended it.
   */
  function pruneServed() {
    if (!crossAvailable) return;
    const cutoff = new Date(now() - RELAY_EVENT_LIMITS.remoteKeepDays * DAY_MS).toISOString();
    let ended = 0;
    db.transaction(() => {
      for (const row of remoteSql.countServedExpired.all(cutoff)) remoteSql.addDropped.run(Number(row.n) || 0, row.subscription_id);
      remoteSql.deleteServedExpired.run(cutoff);
      for (const row of remoteSql.listServedOverfull.all(RELAY_EVENT_LIMITS.remoteKeepEvents)) {
        const extra = Number(row.n) - RELAY_EVENT_LIMITS.remoteKeepEvents;
        remoteSql.deleteServedOldest.run(row.subscription_id, extra);
        remoteSql.addDropped.run(extra, row.subscription_id);
      }
      for (const row of remoteSql.listServedStale.all(cutoff)) {
        if (endSubscription(row.id, 'subscriber-gone')) ended += 1;
      }
      remoteSql.clearStaleSync.run(cutoff);
    })();
    if (ended) {
      log(`${ended} subscription${ended === 1 ? '' : 's'} of paired relays ended: not fetched for ${RELAY_EVENT_LIMITS.remoteKeepDays} days`);
      broadcast();
    }
  }

  // ─── Paired relays: the watching side ──────────────────────────────────────

  /**
   * Stores this relay's side of a subscription a paired relay accepted:
   * `remote` is that relay's subscription (id, scope, sessions with titles,
   * events, …). `digestMinutes`, `quietHours` and `exclude` are applied
   * here, where the events are delivered (exclude also to what that relay
   * sends, should it not know the option). Returns the subscription as
   * list_subscriptions shows it.
   */
  function addMirror({ watcherConversationId, relayId, relayName = '', remote, digestMinutes = null, quietHours = null, exclude = null } = {}) {
    if (!available) throw new RelayEventError('unavailable', 'Event subscriptions are not available on this relay right now.');
    requireCross();
    const watcher = toText(watcherConversationId);
    const relay = toText(relayId);
    const remoteId = toText(remote?.id);
    if (!relay || relay === RELAY_EVENT_SELF_RELAY_ID || !remoteId) throw new RelayEventError('invalid', 'The paired relay did not return a subscription.');
    if (!isLive(conversation(watcher))) throw new RelayEventError('notFound', 'The watching conversation was not found or is archived.');
    checkWatcherCapacity(watcher);
    const all = remote.scope === 'all';
    const options = prepareOptions({ all, digestMinutes, quietHours, exclude });
    const sessions = all ? [] : (Array.isArray(remote.sessions) ? remote.sessions : [])
      .map((session) => ({ id: toText(session?.id), title: toText(session?.title) || null }))
      .filter((session) => session.id);
    const types = (Array.isArray(remote.events) ? remote.events : []).filter((type) => RELAY_EVENT_SUBSCRIBABLE_TYPES.includes(type));
    const id = `sub_${randomBytes(5).toString('hex')}`;
    const at = isoNow();
    db.transaction(() => {
      remoteSql.insertMirror.run(
        id,
        watcher,
        relay,
        all ? 'all' : 'sessions',
        all ? null : JSON.stringify(sessions.map((session) => session.id)),
        JSON.stringify(types.length ? types : [...RELAY_EVENT_DEFAULT_TYPES]),
        remote.once === true ? 1 : 0,
        toText(remote.match) ? String(remote.match) : null,
        Number(remote.stalledMinutes) || RELAY_EVENT_LIMITS.stalledMinutesDefault,
        Number(remote.heartbeatMinutes) > 0 ? Number(remote.heartbeatMinutes) : null,
        at,
        remoteId,
        JSON.stringify({ relayName: toText(relayName) || null, sessions }),
      );
      storeOptions(id, options);
      projectHooks.store(id, remote.project);
    })();
    noteRemoteLinkOk(relay);
    log(`conv=${shortId(watcher)} subscribed ${id} on a paired relay (${remoteId} there)`);
    broadcast();
    return shapeSubscription(sql.getSubscription.get(id));
  }

  function mirrorsOf(relayId) {
    if (!crossAvailable) return [];
    try {
      return remoteSql.listMirrorsOfRelay.all(toText(relayId));
    } catch {
      return [];
    }
  }

  /** The paired relays to fetch from: active mirrors, or ends not delivered yet. */
  function remoteRelaysToPoll() {
    if (!crossAvailable) return [];
    try {
      return remoteSql.listRelaysToPoll.all().map((row) => toText(row.relay_id)).filter(Boolean);
    } catch {
      return [];
    }
  }

  /** The watchers with active subscriptions on a paired relay, with one of them each. */
  function remoteWatchers(relayId) {
    const watchers = new Map();
    for (const row of mirrorsOf(relayId)) {
      if (row.ended_at || watchers.has(row.watcher_conversation_id)) continue;
      watchers.set(row.watcher_conversation_id, row.id);
    }
    return watchers;
  }

  /** The body of the next fetch from a paired relay. */
  function buildRemotePull(relayId) {
    const rows = mirrorsOf(relayId);
    return {
      after: Number(getRemoteLink(relayId).cursor) || 0,
      subscriptions: rows.filter((row) => !row.ended_at).map((row) => ({
        id: row.remote_subscription_id,
        watcher: { conversationId: row.watcher_conversation_id, title: toText(conversation(row.watcher_conversation_id)?.title) || null },
      })),
      ended: rows.filter((row) => row.ended_at && toText(row.remote_sync) === 'unsubscribe').map((row) => row.remote_subscription_id),
    };
  }

  // What of a paired relay's event detail is stored here, by field: nothing
  // else of its payload is. The formatter one-lines every field; the
  // allow-list keeps a payload from carrying anything the formatter never
  // saw (an unknown key, a nested object).
  const REMOTE_DETAIL_FIELDS = Object.freeze({
    kind: 'text',
    message: 'text',
    messageId: 'text',
    status: 'text',
    preview: 'text',
    prompt: 'text',
    questionId: 'text',
    approvalCard: 'bool',
    personOnly: 'bool',
    // question_answered
    answer: 'text',
    choice: 'text',
    dismissed: 'bool',
    via: 'text',
    // board_settled
    boardId: 'text',
    boardType: 'text',
    action: 'text',
    actionLabel: 'text',
    title: 'text',
    queuedMessageId: 'text',
    description: 'text',
    summary: 'text',
    taskId: 'text',
    exitCode: 'int',
    statusReported: 'bool',
    quietMinutes: 'int',
    what: 'text',
    since: 'text',
    scope: 'text',
    sessionCount: 'int',
    subscriptionId: 'text',
    options: 'textList',
    busy: 'busyList',
    ...PROJECT_CHANGED_DETAIL_FIELDS,
    ...BROWSER_TAB_DETAIL_FIELDS, ...STORAGE_HOLD_DETAIL_FIELDS,
  });
  const REMOTE_TEXT_MAX = 2000;

  function remoteText(value, max = REMOTE_TEXT_MAX) {
    return value === null || value === undefined ? '' : String(value).slice(0, max);
  }

  function cleanRemoteDetail(detail) {
    const source = detail && typeof detail === 'object' && !Array.isArray(detail) ? detail : {};
    const clean = {};
    for (const [key, shape] of Object.entries(REMOTE_DETAIL_FIELDS)) {
      if (!(key in source)) continue;
      const value = source[key];
      if (value === null || value === undefined) continue;
      if (shape === 'text') {
        if (typeof value === 'string' || typeof value === 'number') clean[key] = remoteText(value);
      } else if (shape === 'url') {
        if (typeof value === 'string') clean[key] = remoteText(value, BROWSER_TAB_URL_MAX);
      } else if (shape === 'bool') {
        if (typeof value === 'boolean') clean[key] = value;
      } else if (shape === 'int') {
        if (Number.isInteger(value)) clean[key] = value;
      } else if (shape === 'textList') {
        if (Array.isArray(value)) clean[key] = value.slice(0, 50).filter((item) => typeof item === 'string' || typeof item === 'number').map((item) => remoteText(item, 200));
      } else if (shape === 'busyList') {
        if (Array.isArray(value)) {
          clean[key] = value.slice(0, 10)
            .filter((entry) => entry && typeof entry === 'object')
            .map((entry) => ({ id: remoteText(entry.id, 200), title: remoteText(entry.title, 200) || null, what: remoteText(entry.what, 40) }));
        }
      }
    }
    return clean;
  }

  function remoteIso(value) {
    const parsed = Date.parse(remoteText(value, 40));
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }

  // How an end on the paired relay reads here.
  const REMOTE_END_REASONS = Object.freeze({
    'unsubscribed-by-user': 'ended-on-relay',
    unknown: 'gone-on-relay',
    'subscriber-gone': 'expired-on-relay',
  });

  /**
   * Writes what a fetch from a paired relay brought: its events become this
   * relay's undelivered events of the watchers whose mirrors they name (an
   * event for a subscription this relay does not hold is dropped), ends and
   * session changes there end or update the mirrors, confirmed ends clear
   * their sync mark, and the cursor moves, all in one transaction. With
   * `replay` (the first fetch after a gap) events are marked replayed and
   * nothing is flushed yet: noteRemoteLinkRestored does that. They keep to
   * the subscriptions' options like any event (questions and errors go at
   * once).
   * Returns per watcher `{ kept, urgent, dropped, ended }`.
   */
  function applyRemotePull(relayId, { relayName = '', response = {}, replay = false } = {}) {
    requireCross();
    const relay = toText(relayId);
    const name = toText(relayName) || relay;
    const rows = mirrorsOf(relay);
    const byRemote = new Map(rows.map((row) => [row.remote_subscription_id, row]));
    const at = isoNow();
    const touched = new Map();
    const tally = (watcher) => {
      if (!touched.has(watcher)) touched.set(watcher, { kept: 0, urgent: false, dropped: 0, ended: [] });
      return touched.get(watcher);
    };
    let changed = false;
    // Sessions there whose turn ended: this relay's open prompts to them are due.
    const turnsEnded = new Set();
    db.transaction(() => {
      for (const item of Array.isArray(response.events) ? response.events : []) {
        const payload = item?.payload && typeof item.payload === 'object' ? item.payload : null;
        // Late replies are this relay's own deliveries, never a paired relay's.
        if (!payload || !isRelayEventType(payload.type) || RELAY_EVENT_DELIVERY_TYPES.includes(toText(payload.type))) continue;
        const named = (Array.isArray(payload.subscriptionIds) ? payload.subscriptionIds : []).map(toText);
        const payloadSessionId = payload.session && typeof payload.session === 'object' ? remoteText(payload.session.id, 200) : '';
        if (payloadSessionId && (payload.type === 'turn_end' || payload.type === 'error')) turnsEnded.add(payloadSessionId);
        const groups = new Map();
        for (const remoteId of named) {
          const row = byRemote.get(remoteId);
          if (!row || row.ended_at) continue;
          // Left out by this relay's exclude, should that relay not know it.
          if (excludes(row, payloadSessionId)) continue;
          if (!groups.has(row.watcher_conversation_id)) groups.set(row.watcher_conversation_id, []);
          groups.get(row.watcher_conversation_id).push(row);
        }
        for (const [watcher, mine] of groups) {
          // No heartbeat inside the quiet window (as for this relay's sessions).
          if (toText(payload.type) === RELAY_EVENT_HEARTBEAT_TYPE && mine.every((row) => inQuietHours(row))) continue;
          const endingRemote = new Set((Array.isArray(payload.ends) ? payload.ends : []).map(toText));
          const ends = mine.filter((row) => endingRemote.has(row.remote_subscription_id)).map((row) => row.id);
          // The watcher's own reply it received or gets as a late reply:
          // dropped, unless it ends a one-shot subscription.
          if (!ends.length && ownReplyCovered(watcher, { type: toText(payload.type), detail: { messageId: cleanRemoteDetail(payload.detail).messageId } })) continue;
          // The stored event is built from the allow-listed fields of the
          // payload, never from the payload itself.
          const detail = cleanRemoteDetail(payload.detail);
          // all_idle and heartbeat name their subscription: this relay's id for it.
          const named = mine.find((row) => row.remote_subscription_id === toText(detail.subscriptionId));
          if (named) detail.subscriptionId = named.id;
          else delete detail.subscriptionId;
          const sessionId = payload.session && typeof payload.session === 'object' ? remoteText(payload.session.id, 200) : '';
          const event = {
            v: RELAY_EVENT_VERSION,
            relay: { id: relay, name },
            session: sessionId ? { id: sessionId, title: remoteText(payload.session.title, 200) || null } : null,
            type: toText(payload.type),
            at: remoteIso(payload.at) || at,
            detail,
            subscriptionIds: mine.map((row) => row.id),
            ...(ends.length ? { ends } : {}),
            ...(replay ? { replayed: true } : {}),
          };
          const urgent = item.urgent === true || isUrgentRelayEventType(event.type);
          sql.insertEvent.run(mine[0].id, watcher, relay, toText(event.session?.id), event.type, urgent ? 1 : 0, JSON.stringify(event), at);
          if (event.type !== RELAY_EVENT_HEARTBEAT_TYPE) for (const row of mine) sql.markFired.run(at, row.id);
          for (const id of ends) {
            if (endSubscription(id, 'fired')) changed = true;
          }
          const entry = tally(watcher);
          entry.kept += 1;
          entry.urgent = entry.urgent || urgent;
        }
      }
      for (const state of Array.isArray(response.subscriptions) ? response.subscriptions : []) {
        const row = byRemote.get(toText(state?.id));
        if (!row || row.ended_at) continue;
        if (state.active === false) {
          const reason = REMOTE_END_REASONS[toText(state.endReason)] || toText(state.endReason) || 'gone-on-relay';
          if (endSubscription(row.id, reason)) {
            tally(row.watcher_conversation_id).ended.push(row.id);
            changed = true;
          }
          continue;
        }
        if (state.scope === 'sessions' && Array.isArray(state.sessions)) {
          const sessions = state.sessions.map((session) => ({ id: toText(session?.id), title: toText(session?.title) || null })).filter((session) => session.id);
          const meta = { ...parseJson(row.remote_meta_json, {}), relayName: name, sessions };
          const ids = JSON.stringify(sessions.map((session) => session.id));
          if (ids !== row.session_ids_json || JSON.stringify(meta) !== row.remote_meta_json) {
            remoteSql.setMirrorSessions.run(ids, JSON.stringify(meta), row.id);
            changed = true;
          }
        }
      }
      for (const remoteId of Array.isArray(response.ended) ? response.ended : []) {
        const row = byRemote.get(toText(remoteId));
        if (row && row.remote_sync) remoteSql.setRemoteSync.run(null, row.id);
      }
      for (const [remoteId, count] of Object.entries(response.dropped && typeof response.dropped === 'object' ? response.dropped : {})) {
        const row = byRemote.get(toText(remoteId));
        if (row && Number(count) > 0) tally(row.watcher_conversation_id).dropped += Number(count);
      }
      remoteSql.linkOk.run(relay, Math.max(0, Math.trunc(Number(response.cursor) || 0)), at);
    })();
    if (!replay) {
      for (const [watcher, entry] of touched) if (entry.kept) scheduleFlush(watcher, { urgent: entry.urgent });
    }
    for (const sessionId of turnsEnded) lateReplies?.nudge(relay, sessionId);
    if (changed) broadcast();
    return touched;
  }

  /**
   * The first fetch after a gap is done (every page of it): each watcher with
   * subscriptions on that relay gets link_lost and link_restored around what
   * was kept, and its events go out at once, as one row.
   * `perWatcher`: watcher → `{ subscriptionId, kept, dropped, ended }`.
   */
  function noteRemoteLinkRestored(relayId, { relayName = '', since = null, perWatcher = new Map() } = {}) {
    requireCross();
    const relay = toText(relayId);
    const at = isoNow();
    const sinceText = toText(since) || null;
    db.transaction(() => {
      for (const [watcher, info] of perWatcher) {
        if (!isLive(conversation(watcher))) continue;
        const base = { v: RELAY_EVENT_VERSION, relay: { id: relay, name: toText(relayName) || relay }, session: null, at, subscriptionIds: [info.subscriptionId] };
        const lost = { ...base, type: RELAY_EVENT_LINK_LOST_TYPE, detail: { since: sinceText } };
        const restored = {
          ...base,
          type: RELAY_EVENT_LINK_RESTORED_TYPE,
          detail: { since: sinceText, kept: Number(info.kept) || 0, dropped: Number(info.dropped) || 0, ended: info.ended || [] },
        };
        sql.insertEvent.run(info.subscriptionId, watcher, relay, '', lost.type, 1, JSON.stringify(lost), at);
        sql.insertEvent.run(info.subscriptionId, watcher, relay, '', restored.type, 1, JSON.stringify(restored), at);
      }
    })();
    for (const watcher of perWatcher.keys()) scheduleFlush(watcher, { urgent: true });
    const kept = [...perWatcher.values()].reduce((sum, info) => sum + (Number(info.kept) || 0), 0);
    log(`link to paired relay ${shortId(relay)} restored (no answer since ${sinceText || '?'}): ${kept} kept event${kept === 1 ? '' : 's'} replayed to ${perWatcher.size} watcher${perWatcher.size === 1 ? '' : 's'}`);
  }

  /** The link to a paired relay: `{ cursor, last_ok_at, first_fail_at, lost_at, last_error }`. */
  function getRemoteLink(relayId) {
    const empty = { relay_id: toText(relayId), cursor: 0, last_ok_at: null, first_fail_at: null, lost_at: null, last_error: null };
    if (!crossAvailable) return empty;
    try {
      return remoteSql.getLink.get(toText(relayId)) || empty;
    } catch {
      return empty;
    }
  }

  /** A call to the paired relay succeeded (subscribe): the link is up. */
  function noteRemoteLinkOk(relayId) {
    if (!crossAvailable) return;
    try { remoteSql.linkOk.run(toText(relayId), 0, isoNow()); } catch {}
  }

  /**
   * A fetch failed. Once nothing answered for remoteGapMs since the last
   * success, the link counts as lost from that success on.
   */
  function noteRemoteLinkFailure(relayId, error = '') {
    if (!crossAvailable) return getRemoteLink(relayId);
    const relay = toText(relayId);
    try {
      remoteSql.linkFailed.run(relay, isoNow(), toText(error).slice(0, 300) || null);
      const link = getRemoteLink(relay);
      const lastOk = Date.parse(String(link.last_ok_at || ''));
      if (!link.lost_at && Number.isFinite(lastOk) && now() - lastOk >= RELAY_EVENT_LIMITS.remoteGapMs) {
        remoteSql.linkLost.run(link.last_ok_at, relay);
        log(`link to paired relay ${shortId(relay)} lost (no answer since ${link.last_ok_at})`);
      }
    } catch {}
    return getRemoteLink(relay);
  }

  /** The pairing with a paired relay is gone: its mirrors end, nothing is left to deliver. */
  function noteRelayRemoved(relayId) {
    if (!crossAvailable) return [];
    const relay = toText(relayId);
    const ended = [];
    db.transaction(() => {
      for (const row of mirrorsOf(relay)) {
        if (!row.ended_at && endSubscription(row.id, 'pairing-removed')) ended.push(row.id);
      }
      remoteSql.clearRelaySync.run(relay);
      remoteSql.deleteLink.run(relay);
    })();
    if (ended.length) {
      log(`pairing removed: ${ended.length} subscription${ended.length === 1 ? '' : 's'} on it ended`);
      broadcast();
    }
    return ended;
  }

  // ─── The relay's own start: relay_restarted ────────────────────────────────

  /** Conversations whose running turn answers a relay_restarted event. */
  function restartWokenConversations() {
    if (!available) return [];
    try {
      return sql.listRestartWokenRunning.all(RELAY_EVENT_RELAY_RESTARTED_TYPE).map((row) => toText(row.conversation_id)).filter(Boolean);
    } catch {
      return [];
    }
  }

  /**
   * A restart or shutdown was requested: a conversation whose turn answers
   * relay_restarted right now is not woken by it (the request may be that
   * turn's). Called on every request while one is queued; returns them.
   */
  function noteRestartRequested() {
    const woken = restartWokenConversations();
    for (const id of woken) restartNoWake.add(id);
    if (woken.length) log(`restart requested while ${woken.map(shortId).join(', ')} answer${woken.length === 1 ? 's' : ''} relay_restarted: not woken by it`);
    return [...restartNoWake];
  }

  /** The queued request was withdrawn (or never queued): nothing is held back. */
  function noteRestartCancelled() {
    restartNoWake.clear();
  }

  /**
   * This runtime ends cleanly: how, for the next start to tell. The first
   * call wins (a queued request's details before the generic exit's); none
   * before noteRelayStarted. `requestedAt` set means the end was a queued (or immediate) request.
   */
  function noteRelayExit({ action = 'shutdown', reason = '', requestedBy = null, requestedAt = null } = {}) {
    // A runtime stopped before it listened (and took the record) leaves the
    // record of the run before it for the next start.
    if (!exitSql || exitNoted || !startNoted) return false;
    exitNoted = true;
    const requested = !!toText(requestedAt);
    // The runtime's own reasons may carry a process id (`owner-pid-missing:<pid>`):
    // not for an agent's eyes.
    const ownReason = requested ? toText(reason) : toText(reason).replace(/:\d+\b/g, '');
    const record = {
      v: 1,
      requested,
      action: action === 'restart' ? 'restart' : 'shutdown',
      reason: ownReason.slice(0, 140) || null,
      requestedBy: toText(requestedBy).slice(0, 80) || null,
      requestedAt: toText(requestedAt) || null,
      stoppedAt: isoNow(),
      noWake: [...restartNoWake],
    };
    try {
      exitSql.put.run(RELAY_LAST_EXIT_SETTING_KEY, JSON.stringify(record), record.stoppedAt);
      return true;
    } catch (error) {
      warn(`how this run ended was not stored: ${toText(error?.message || error).slice(0, 200)}`);
      return false;
    }
  }

  function restartedDetail(exit, startedAt) {
    if (!exit) return { stop: 'unknown', startedAt };
    const base = { startedAt, stoppedAt: toText(exit.stoppedAt) || null, reason: toText(exit.reason) || null };
    if (exit.requested !== true) return { stop: 'stopped', ...base };
    return {
      stop: 'requested',
      ...base,
      action: exit.action === 'shutdown' ? 'shutdown' : 'restart',
      requestedBy: toText(exit.requestedBy) || null,
      requestedAt: toText(exit.requestedAt) || null,
    };
  }

  /**
   * The runtime started (it listens). Takes how the run before ended (read
   * and deleted with the events written, so a start is told once) and gives
   * every active subscription of this relay's live watchers that names
   * relay_restarted one event; a `once` one ends with it. Watchers the
   * restart's request held back (noteRestartRequested) are left out, and
   * their `once` subscriptions end too (`held-back`): that restart was the
   * one they were for, and a later one would wake them with a stale "carry
   * on". A record older than RELAY_LAST_EXIT_MAX_AGE_MS is not the run just
   * before (an older OAR, which neither writes nor takes it, may have run in
   * between): it is dropped unread. Once per runtime. Returns `{ recorded,
   * skipped }`.
   */
  function noteRelayStarted() {
    if (!available || startNoted) return { recorded: 0, skipped: [] };
    startNoted = true;
    const startedAt = isoNow();
    let recorded = 0;
    let skipped = [];
    const heldBack = [];
    db.transaction(() => {
      let exit = null;
      if (exitSql) {
        exit = parseJson(exitSql.get.get(RELAY_LAST_EXIT_SETTING_KEY)?.value, null);
        exitSql.take.run(RELAY_LAST_EXIT_SETTING_KEY);
        const stoppedAt = Date.parse(String(exit?.stoppedAt || ''));
        if (exit && !(Number.isFinite(stoppedAt) && now() - stoppedAt <= RELAY_LAST_EXIT_MAX_AGE_MS)) exit = null;
      }
      const noWake = new Set((Array.isArray(exit?.noWake) ? exit.noWake : []).map(toText));
      const rows = activeRows().filter((row) => !isMirror(row)
        && !isServedKey(row.watcher_conversation_id)
        && wants(row, { type: RELAY_EVENT_RELAY_RESTARTED_TYPE })
        && isLive(conversation(row.watcher_conversation_id)));
      const held = rows.filter((row) => noWake.has(row.watcher_conversation_id));
      skipped = [...new Set(held.map((row) => row.watcher_conversation_id))];
      for (const row of held) {
        if (Number(row.once || 0) === 1 && endSubscription(row.id, 'held-back')) heldBack.push(row.id);
      }
      const woken = rows.filter((row) => !noWake.has(row.watcher_conversation_id));
      if (!woken.length) return;
      recorded = enqueueForRows(woken, buildEvent(RELAY_EVENT_RELAY_RESTARTED_TYPE, '', restartedDetail(exit, startedAt)), '');
    })();
    if (recorded || skipped.length) {
      log(`relay started: ${recorded} watcher${recorded === 1 ? '' : 's'} told${skipped.length ? `; not woken (answering relay_restarted when this restart was requested): ${skipped.map(shortId).join(', ')}` : ''}`
        + `${heldBack.length ? `; one-shot ${heldBack.join(', ')} ended (held-back)` : ''}`);
    }
    if (heldBack.length) broadcast();
    return { recorded, skipped };
  }

  // ─── The watcher's own prompts ─────────────────────────────────────────────

  /**
   * The watcher sent a prompt with send or create_session (`messageId` is
   * the prompt's, on this relay or a paired one). Returns whether it was noted.
   */
  function noteOwnPrompt({ watcherConversationId, relayId = RELAY_EVENT_SELF_RELAY_ID, sessionId, messageId, strict = false } = {}) {
    const watcher = toText(watcherConversationId);
    const id = toText(messageId);
    if (!ownSql || !watcher || !id) return false;
    try {
      const at = isoNow();
      // Open at once: the sweeper skips it while a wait on it runs.
      if (lateSql) lateSql.insert.run(id, watcher, toText(relayId) || RELAY_EVENT_SELF_RELAY_ID, toText(sessionId), at, at);
      else ownSql.insert.run(id, watcher, toText(relayId) || RELAY_EVENT_SELF_RELAY_ID, toText(sessionId), at);
      return true;
    } catch (error) {
      warn(`own prompt not noted conv=${shortId(watcher)}: ${toText(error?.message || error).slice(0, 200)}`);
      if (strict) throw error; // the sender hears it (remote-relay-dispatcher.mjs)
      return false;
    }
  }

  /**
   * The watcher starts waiting (up to `waitMs`) for the reply to a prompt
   * it noted: until endOwnWait, that turn's turn_end is held. Returns the
   * token for endOwnWait, or null for a prompt that is not its own.
   */
  function beginOwnWait({ watcherConversationId, messageId, waitMs = 0 } = {}) {
    const watcher = toText(watcherConversationId);
    const id = toText(messageId);
    if (!ownSql || !watcher || !id) return null;
    try {
      const own = ownSql.get.get(id);
      if (!own || own.watcher_conversation_id !== watcher) return null;
    } catch {
      return null;
    }
    const key = ownWaitKey(watcher, id);
    const wait = ownWaits.get(key) || { count: 0, until: 0 };
    wait.count += 1;
    wait.until = Math.max(wait.until, now() + Math.max(0, Number(waitMs) || 0) + OWN_WAIT_GRACE_MS);
    ownWaits.set(key, wait);
    return { watcher, messageId: id };
  }

  /**
   * The wait ended. `received`: it returned the finished reply (status done
   * with the reply), so the turn's turn_end is dropped (unless it ends a
   * one-shot subscription, which the watcher must hear of) and one that
   * comes later is not recorded. Otherwise the held turn_end goes as usual.
   * `returned` (implied by `received`): the agent got a final outcome, so no
   * late reply follows, and one recorded but not delivered yet is dropped.
   * Returns `{ dropped, lateReplyAt }`: the turn_ends dropped, and when a
   * late reply of it was delivered already (null when none).
   */
  function endOwnWait(token, { received = false, returned = received } = {}) {
    const watcher = toText(token?.watcher);
    const id = toText(token?.messageId);
    if (!watcher || !id) return { dropped: 0, lateReplyAt: null };
    const key = ownWaitKey(watcher, id);
    const wait = ownWaits.get(key);
    if (wait) {
      wait.count -= 1;
      if (wait.count <= 0) ownWaits.delete(key);
    }
    let dropped = 0;
    let lateReplyAt = null;
    if ((received || returned) && lateSql) {
      try {
        db.transaction(() => {
          const recorded = lateSql.dropUndeliveredReply.run(`${REPLY_DELIVERY_PREFIX}${id}`).changes > 0;
          const own = ownSql.get.get(id);
          if (recorded || (own && own.late_state === null)) lateSql.markReturned.run(isoNow(), id);
          else if (own && OWED_LATE_STATES.has(own.late_state)) lateReplyAt = own.late_at || null;
        })();
        lateReplies?.forget(id);
      } catch (error) {
        warn(`own prompt not marked returned conv=${shortId(watcher)}: ${toText(error?.message || error).slice(0, 200)}`);
      }
    } else if (lateSql) {
      // No final outcome (the wait ran out or its call was abandoned): the
      // sweeper looks at the next pass, not after its cadence step.
      try { lateSql.setNextAt.run(isoNow(), id); } catch {}
    }
    if (received && ownSql) {
      try {
        db.transaction(() => {
          ownSql.markReceived.run(isoNow(), id, watcher);
          for (const row of sql.listUndelivered.all(watcher)) {
            if (toText(row.type) !== 'turn_end' || Number(row.urgent) === 1) continue;
            const payload = parseJson(row.payload_json, null);
            if (toText(payload?.detail?.messageId) !== id || (Array.isArray(payload?.ends) && payload.ends.length)) continue;
            dropped += sql.deleteEvent.run(row.id).changes;
          }
        })();
      } catch (error) {
        warn(`own reply not marked conv=${shortId(watcher)}: ${toText(error?.message || error).slice(0, 200)}`);
      }
      if (dropped) log(`conv=${shortId(watcher)} received the reply it waited for: ${dropped} turn_end not delivered`);
    }
    scheduleFlush(watcher);
    return { dropped, lateReplyAt };
  }

  // ─── Late replies ──────────────────────────────────────────────────────────

  // The delivery (relay-late-reply-service.mjs) over this service's tables.
  const { liveSuccessor, recordLateReply, closeLateReply, promptOf } = createLateReplyDelivery({
    db,
    sql,
    lateSql,
    conversation,
    isLive,
    buildEvent,
    scheduleFlush,
    log,
    isoNow,
    relayName,
    selfRelayId: RELAY_EVENT_SELF_RELAY_ID,
    replyPrefix: REPLY_DELIVERY_PREFIX,
    undeliveredPrefix: UNDELIVERED_PREFIX,
  });

  /**
   * The told fate of queued project updates (services/project-outbox.mjs):
   * one urgent `project_outbox` row into the calling session, followed along
   * its compactions; none when it is archived or gone. Returns who was told.
   */
  function recordProjectOutbox({ conversationId, deliveryId, relay = {}, detail = {}, type = RELAY_EVENT_PROJECT_OUTBOX_TYPE } = {}) {
    const to = available ? liveSuccessor(conversationId) : null;
    if (!to) return null;
    const at = isoNow();
    const event = { v: RELAY_EVENT_VERSION, relay: { id: toText(relay.id), name: toText(relay.name) || null }, session: { id: toText(conversationId), title: null }, type, at, detail, subscriptionIds: [] };
    sql.insertEvent.run(`${OUTBOX_DELIVERY_PREFIX}${toText(deliveryId)}`, to, event.relay.id, event.session.id, event.type, 1, JSON.stringify(event), at);
    scheduleFlush(to, { urgent: true });
    return to;
  }

  /** The owner's answer to a verification a session here asked for: the same owed row, `project_verification`. */
  const recordProjectVerification = ({ conversationId, verificationId, relay = {}, detail = {} } = {}) => recordProjectOutbox({
    conversationId, deliveryId: `verification:${toText(verificationId)}`, relay, detail, type: RELAY_EVENT_PROJECT_VERIFICATION_TYPE,
  });

  /**
   * The owner's Reopen of a slice, told to the sessions that worked on it
   * (project-reopen-notice.mjs): one owed project_reopened row each, in its
   * live successor, with what that session did on the slice. Answers per
   * session { conversationId, to } (to: null when archived or gone; same:
   * true when an earlier one led to the same session, told once).
   */
  function recordProjectReopened({ sessions = [], deliveryId, relay = {}, detail = {} } = {}) {
    const seen = new Set();
    return (Array.isArray(sessions) ? sessions : []).map((session) => {
      const conversationId = toText(session?.conversationId);
      const to = available && conversationId ? liveSuccessor(conversationId) : null;
      if (!to) return { conversationId, to: null };
      if (seen.has(to)) return { conversationId, to: null, same: true };
      seen.add(to);
      recordProjectOutbox({
        conversationId,
        deliveryId: `reopen:${toText(deliveryId)}`,
        relay: { id: toText(relay.id) || RELAY_EVENT_SELF_RELAY_ID, name: relay.name },
        detail: { ...detail, roles: Array.isArray(session?.roles) ? session.roles : [] },
        type: RELAY_EVENT_PROJECT_REOPENED_TYPE,
      });
      return { conversationId, to };
    });
  }

  // The sweeper (relay-late-reply-service.mjs too) over the ledger above,
  // delivering through it.
  const lateReplies = lateSql ? createLateReplyService({
    selfRelayId: RELAY_EVENT_SELF_RELAY_ID,
    store: {
      listDue: (at, limit) => lateSql.listDue.all(at, limit),
      setNextAt: (messageId, at) => lateSql.setNextAt.run(at, messageId),
      deferRelay: (relayId, byMs, due) => lateSql.deferRelay.run(due, `+${byMs / 1000} seconds`, relayId, due),
      nudge: (relayId, sessionId, at) => lateSql.nudge.run(at, relayId, sessionId).changes,
      watcherLive: (watcher) => !!liveSuccessor(watcher),
      ownWaitLive: (watcher, messageId) => (ownWaits.get(ownWaitKey(watcher, messageId))?.until || 0) > now(),
      deliver: (row, outcome) => {
        const { watcher, ...rest } = promptOf(row);
        return recordLateReply({ watcher, ...rest, outcome });
      },
      close: (row, state, reason) => closeLateReply(promptOf(row), state, reason),
    },
    now,
    setTimer,
    clearTimer,
    logger,
  }) : null;

  // ─── Hooks ─────────────────────────────────────────────────────────────────

  /**
   * noteTurnEnd (`kind` 'turn_end') or noteError ('error') inside the
   * cause's transaction: the event rows commit or roll back with it, and a
   * failed write throws with it. Returns what to run after the commit.
   */
  function recordInTx(kind, args = {}) {
    const collected = { flushes: new Map(), broadcast: false };
    const outer = deferred;
    deferred = collected;
    try {
      if (available) recordRowsOf(kind, args);
    } finally {
      deferred = outer;
    }
    return () => {
      pipelineTaps[kind === 'turn_end' ? 'turnEnd' : 'turnError'](args);
      if (!available) return;
      lateReplies?.nudge(RELAY_EVENT_SELF_RELAY_ID, args.conversationId);
      if (collected.broadcast) broadcast();
      for (const [watcher, urgent] of collected.flushes) scheduleFlush(watcher, { urgent });
      afterStateChange(args.conversationId);
    };
  }

  /** In a failure's transaction: a failed relay-event row gives its events back. Returns what to run after the commit. */
  function releaseForFailedRowInTx(messageId, failureRecord = null) {
    const watcher = delivery?.releaseForFailedRow(messageId, failureRecord) || null;
    return () => { if (watcher) scheduleFlush(watcher); };
  }

  /** Every watcher with undelivered events, flushed now (the relay's writes work again). */
  function flushAllUndelivered() {
    if (!available) return 0;
    const watchers = sql.listWatchersWithUndelivered.all().map((row) => toText(row.watcher_conversation_id));
    for (const watcher of watchers) {
      if (flushTimers.has(watcher)) clearTimer(flushTimers.get(watcher).timer);
      flushTimers.delete(watcher);
      scheduleFlush(watcher, { urgent: true });
    }
    return watchers.length;
  }

  function isRelayEventTurn(queueMessageId) {
    const id = toText(queueMessageId);
    if (!id) return false;
    try {
      return toText(sql.getQueueMessageKind.get(id)?.kind) === RELAY_EVENT_MESSAGE_KIND;
    } catch {
      return false;
    }
  }

  /** Looks at all_idle again in a moment (one timer for every subscription). */
  function scheduleAllIdleCheck(delayMs = 1_000) {
    if (!available || !started || allIdleTimer) return;
    allIdleTimer = setTimer(() => {
      allIdleTimer = null;
      try { evaluateAllIdle(); } catch (error) { warn(`all_idle check failed: ${toText(error?.message || error).slice(0, 200)}`); }
    }, delayMs);
  }

  /** A watched session's turn or tasks changed. */
  function afterStateChange(conversationId) {
    void conversationId;
    scheduleAllIdleCheck();
  }

  /** A turn ended with a reply (`status` done or stopped). */
  function noteTurnEnd({ conversationId, queueMessageId = '', replyText = '', status = 'done' } = {}) {
    pipelineTaps.turnEnd({ conversationId, queueMessageId, replyText, status });
    if (!available) return;
    // Its prompts' senders that no longer wait get the reply now; a steered
    // prompt's reply came with this turn too.
    lateReplies?.nudge(RELAY_EVENT_SELF_RELAY_ID, conversationId);
    recordRowsOf('turn_end', { conversationId, queueMessageId, replyText, status });
    afterStateChange(conversationId);
  }

  function recordRowsOf(kind, { conversationId, queueMessageId = '', replyText = '', status = 'done', message = '', kind: errorKind = 'turn_failed' } = {}) {
    if (kind !== 'turn_end') {
      return void record('error', conversationId, {
        kind: errorKind,
        message: String(message || '').slice(0, 1000),
        ...(queueMessageId ? { messageId: toText(queueMessageId) } : {}),
      });
    }
    // A turn that answered relay events tells no other watcher: two
    // watchers of each other would otherwise wake each other for good.
    if (!isRelayEventTurn(queueMessageId)) {
      const text = String(replyText || '');
      record('turn_end', conversationId, {
        status,
        preview: text.slice(0, RELAY_EVENT_LIMITS.previewChars * 2),
        replyText: text.slice(0, 20_000),
        ...(queueMessageId ? { messageId: toText(queueMessageId) } : {}),
      });
    }
  }

  /** A turn or the session failed: `kind` turn_failed, usage_limit, worker_died. */
  function noteError({ conversationId, kind = 'turn_failed', message = '', queueMessageId = '' } = {}) {
    pipelineTaps.turnError({ conversationId, kind, message, queueMessageId });
    if (!available) return;
    lateReplies?.nudge(RELAY_EVENT_SELF_RELAY_ID, conversationId);
    recordRowsOf('error', { conversationId, kind, message, queueMessageId });
    afterStateChange(conversationId);
  }

  // A Safety check card's text names what waits for the person: a command,
  // or a sensitive file's new text (an .npmrc token line, say). Watchers and
  // paired relays get only the card's fixed lead line, plus its `File:` line
  // for a sensitive-file edit.
  function personOnlyEventPrompt(prompt, context) {
    const paragraphs = String(prompt || '').split('\n\n');
    const lines = [paragraphs[0]];
    if (toText(context?.kind) === SENSITIVE_FILE_QUESTION_KIND) {
      // The lead, then an optional Reason: line, then File: (one escaped line).
      const file = paragraphs.slice(1, 3).find((paragraph) => /^File: [^\n]*$/.test(paragraph));
      if (file) lines.push(file);
    }
    return lines.join('\n\n');
  }

  /** A question card was put on a session's turn (formatted question row). */
  function noteQuestion(question) {
    if (!available || !question) return;
    const conversationId = toText(question.conversationId || question.conversation_id);
    let choices = question.choices;
    if (typeof choices === 'string') choices = parseJson(choices, []);
    const options = (Array.isArray(choices) ? choices : [])
      .map((choice) => (choice && typeof choice === 'object' ? toText(choice.label || choice.value) : toText(choice)))
      .filter(Boolean);
    const context = question.context && typeof question.context === 'object'
      ? question.context
      : (parseJson(question.request, {})?.context || {});
    const personOnly = isPersonOnlyQuestion(context);
    const prompt = String(question.prompt || question.question || '');
    record('question_asked', conversationId, {
      prompt: (personOnly ? personOnlyEventPrompt(prompt, context) : prompt).slice(0, 2000),
      options,
      questionId: toText(question.id),
      ...(toText(context?.source) === REMOTE_RELAY_APPROVAL_SOURCE ? { approvalCard: true } : {}),
      // A Claude session's Safety check: the user's to answer.
      ...(personOnly ? { personOnly: true } : {}),
      // A question that does not block (relay_tool ask).
      ...(toText(question.kind) === 'ask' ? { kind: 'ask' } : {}),
    });
  }

  /**
   * The owner answered or dismissed a question that does not block
   * (services/relay-ask-service.mjs). Each conversation in `notify` (the
   * session the ask is in and the conversation whose agent asked, both of
   * this relay) is told at once, whether it subscribed or not; then the
   * subscriptions on that session that take question_asked, as for any
   * event (paired relays' through their fetch), each watcher once. For an
   * ask kept on a paired relay (this relay's agent asked there) `relay` and
   * `sessionTitle` describe it, and only `notify` is told. Returns how many
   * conversations or watchers got it.
   */
  function noteQuestionAnswered({ sessionId, sessionTitle = null, relay = null, notify = [], detail = {} } = {}) {
    if (!available) return 0;
    const id = toText(sessionId);
    const questionId = toText(detail.questionId);
    if (!id || !questionId) return 0;
    const clean = {
      questionId,
      prompt: String(detail.prompt ?? '').slice(0, 2000),
      ...(detail.dismissed === true
        ? { dismissed: true }
        : { answer: String(detail.answer ?? '').slice(0, 2000), choice: toText(detail.choice).slice(0, 200) }),
      kind: 'ask',
    };
    // Where the answer came from: a paired relay's Inbox, else this relay
    // (or, for an ask kept on a paired relay, what that relay said).
    const remoteId = toText(relay?.id);
    const remote = !!remoteId && remoteId !== RELAY_EVENT_SELF_RELAY_ID;
    const via = toText(detail.via).slice(0, 60) || (remote ? toText(relay?.name) : toText(relayName())) || '';
    if (via) clean.via = via;
    const event = remote
      ? {
        v: RELAY_EVENT_VERSION,
        relay: { id: remoteId, name: toText(relay.name) || remoteId },
        session: { id, title: toText(sessionTitle) || null },
        type: RELAY_EVENT_QUESTION_ANSWERED_TYPE,
        at: isoNow(),
        detail: clean,
      }
      : buildEvent(RELAY_EVENT_QUESTION_ANSWERED_TYPE, id, clean);
    const told = new Set();
    for (const watcher of new Set((Array.isArray(notify) ? notify : []).map(toText).filter(Boolean))) {
      if (isServedKey(watcher) || !isLive(conversation(watcher))) continue;
      sql.insertEvent.run(`${ASK_DELIVERY_PREFIX}${questionId}`, watcher, event.relay.id, id, event.type, 1, JSON.stringify({ ...event, subscriptionIds: [] }), event.at);
      scheduleFlush(watcher, { urgent: true });
      told.add(watcher);
    }
    let recorded = 0;
    if (!remote) {
      const rows = localWatchRows().filter((row) => !told.has(row.watcher_conversation_id) && wants(row, event) && subscriptionCovers(row, id));
      if (rows.length) recorded = enqueueForRows(rows, event, id);
    }
    log(`question ${shortId(questionId)} of ${shortId(id)} ${clean.dismissed ? 'dismissed' : 'answered'}: told ${told.size} asking, ${recorded} watching`);
    return told.size + recorded;
  }

  /**
   * The user settled a plan card (board) of a session (routes/relay-board-routes.mjs):
   * the subscriptions on that session that take board_settled are told, as
   * for any event (paired relays' through their fetch). `queuedMessageId` is
   * the follow-up message the action queued, null for exit_only. Returns how
   * many watchers got it.
   */
  function noteBoardSettled(conversationId, detail = {}) {
    if (!available) return 0;
    const boardId = toText(detail?.boardId);
    if (!toText(conversationId) || !boardId) return 0;
    const queuedMessageId = toText(detail.queuedMessageId);
    return record('board_settled', conversationId, {
      boardId,
      boardType: toText(detail.boardType).slice(0, 80) || null,
      action: toText(detail.action).slice(0, 80),
      actionLabel: toText(detail.actionLabel).slice(0, 200),
      title: String(detail.title ?? '').slice(0, 500),
      queuedMessageId: queuedMessageId || null,
    });
  }

  /** The tracker's edge: a background task started or ended. */
  function noteTaskEdge({ type, conversationId, task } = {}) {
    pipelineTaps.taskEdge({ type, conversationId, task });
    if (!available || !task) return;
    if (type === 'task_started' || type === 'task_finished' || type === 'task_failed') {
      record(type, conversationId, {
        kind: task.kind,
        description: task.description,
        status: task.status,
        ...(Number.isInteger(task.exitCode) ? { exitCode: task.exitCode } : {}),
        ...(task.statusReported === false ? { statusReported: false } : {}),
        ...(task.summary ? { summary: task.summary } : {}),
        ...(task.id ? { taskId: task.id } : {}),
      });
    }
    afterStateChange(conversationId);
  }

  // ─── Sweeps: stalled and all_idle ──────────────────────────────────────────

  function describe(conversationId) {
    try {
      return tracker?.describe?.(conversationId) || { state: 'idle', tasks: [], runningTaskCount: 0, lastActivityAt: null };
    } catch {
      return { state: 'idle', tasks: [], runningTaskCount: 0, lastActivityAt: null };
    }
  }

  function bootReporting() {
    try {
      return tracker?.bootReporting?.() || { active: false, remainingMs: 0 };
    } catch {
      return { active: false, remainingMs: 0 };
    }
  }

  /** Busy for events: a turn other than one answering events, or a running task. */
  function isSessionBusy(conversationId) {
    const view = describe(conversationId);
    if (view.runningTaskCount > 0) return true;
    if (view.state !== 'running_turn') return false;
    try {
      return Number(sql.countNonEventTurns.get(conversationId, RELAY_EVENT_MESSAGE_KIND)?.n || 0) > 0;
    } catch {
      return true;
    }
  }

  function candidateSessions(row) {
    if (toText(row.scope) !== 'all') {
      return parseJson(row.session_ids_json, []).map(toText).filter((id) => id && id !== row.watcher_conversation_id);
    }
    const ids = new Set();
    try { for (const r of sql.listBusyConversations.all()) ids.add(toText(r.conversation_id)); } catch {}
    try { for (const r of sql.listRunningRunConversations.all()) ids.add(toText(r.conversation_id)); } catch {}
    for (const id of tracker?.knownConversationIds?.() || []) ids.add(toText(id));
    ids.delete(row.watcher_conversation_id);
    for (const id of optionsOf(row).exclude) ids.delete(id);
    return [...ids].filter((id) => id && isLive(conversation(id)));
  }

  function isWatchedSetBusy(row) {
    if (!row) return false;
    return candidateSessions(row).some(isSessionBusy);
  }

  /** Where a subscription starts from (subscribe, transfer, boot): busy now or not. */
  function noteBusy(row, busy = isWatchedSetBusy(row)) {
    if (!row) return false;
    busyBySubscription.set(row.id, busy);
    idleSinceBySubscription.delete(row.id);
    noteHeartbeatBusy(row, busy);
    return busy;
  }

  function noteHeartbeatBusy(row, busy) {
    if (busy && !busySinceBySubscription.has(row.id)) busySinceBySubscription.set(row.id, now());
    if (!busy) busySinceBySubscription.delete(row.id);
  }

  function busyEntries(row) {
    return candidateSessions(row).filter(isSessionBusy).map((sessionId) => {
      const view = describe(sessionId);
      const what = view.state === 'running_turn'
        ? 'turn'
        : `${view.runningTaskCount} task${view.runningTaskCount === 1 ? '' : 's'}`;
      return { id: sessionId, title: toText(conversation(sessionId)?.title) || null, what };
    });
  }

  function evaluateHeartbeats() {
    const at = now();
    for (const row of localWatchRows()) {
      const minutes = Number(row.heartbeat_minutes);
      if (!(minutes > 0)) continue;
      const busy = busyEntries(row);
      noteHeartbeatBusy(row, busy.length > 0);
      if (!busy.length) continue;
      // None inside the quiet window: held, it would only say late that the
      // watching worked. The first after the window comes at once.
      if (inQuietHours(row, at)) continue;
      const since = Math.max(busySinceBySubscription.get(row.id) || at, Date.parse(String(row.last_heartbeat_at || '')) || 0);
      if (at - since < minutes * 60_000) continue;
      sql.markHeartbeat.run(new Date(at).toISOString(), row.id);
      const count = toText(row.scope) === 'all' ? null : parseJson(row.session_ids_json, []).length;
      const event = buildEvent(RELAY_EVENT_HEARTBEAT_TYPE, '', { scope: toText(row.scope), sessionCount: count, subscriptionId: row.id, busy });
      enqueueForRows([row], event, '');
    }
  }

  /**
   * all_idle: a watched set that was busy and now looks idle twice, at least
   * ALL_IDLE_SETTLE_MS apart, fires once; work in between starts over.
   */
  function evaluateAllIdle() {
    const at = now();
    for (const row of localWatchRows()) {
      const busy = isWatchedSetBusy(row);
      if (busy) {
        busyBySubscription.set(row.id, true);
        idleSinceBySubscription.delete(row.id);
        continue;
      }
      if (busyBySubscription.get(row.id) !== true) continue;
      // A runtime that only just started may not have heard yet from the
      // workers that outlived the one before it: a set that looks idle now
      // is not known to be idle, so the look does not count.
      const boot = bootReporting();
      if (boot.active) {
        idleSinceBySubscription.delete(row.id);
        scheduleAllIdleCheck(Math.max(1_000, boot.remainingMs));
        continue;
      }
      const since = idleSinceBySubscription.get(row.id);
      if (!since) {
        idleSinceBySubscription.set(row.id, at);
        scheduleAllIdleCheck(ALL_IDLE_SETTLE_MS);
        continue;
      }
      if (at - since < ALL_IDLE_SETTLE_MS) {
        scheduleAllIdleCheck(Math.max(1_000, since + ALL_IDLE_SETTLE_MS - at));
        continue;
      }
      busyBySubscription.set(row.id, false);
      idleSinceBySubscription.delete(row.id);
      if (!wants(row, { type: 'all_idle' })) continue;
      const count = toText(row.scope) === 'all' ? null : parseJson(row.session_ids_json, []).length;
      const event = buildEvent('all_idle', '', { scope: toText(row.scope), sessionCount: count, subscriptionId: row.id });
      enqueueForRows([row], event, '');
    }
  }

  function waitsOnQuestion(sessionId) {
    try {
      return !!sql.hasPendingQuestion?.get(sessionId);
    } catch {
      return false;
    }
  }

  function evaluateStalled() {
    const at = now();
    for (const row of localWatchRows()) {
      if (!wants(row, { type: 'stalled' })) continue;
      const limitMs = (Number(row.stalled_minutes) || RELAY_EVENT_LIMITS.stalledMinutesDefault) * 60_000;
      for (const sessionId of candidateSessions(row)) {
        const view = describe(sessionId);
        const key = `${row.id}:${sessionId}`;
        if (view.state === 'idle' || waitsOnQuestion(sessionId)) {
          stallReported.delete(key);
          continue;
        }
        const last = Date.parse(String(view.lastActivityAt || '')) || at;
        if (at - last < limitMs) {
          stallReported.delete(key);
          continue;
        }
        if (stallReported.get(key) === last) continue;
        stallReported.set(key, last);
        const what = view.state === 'running_turn'
          ? 'a turn'
          : `${view.runningTaskCount} background task${view.runningTaskCount === 1 ? '' : 's'}`;
        const event = buildEvent('stalled', sessionId, { quietMinutes: Math.floor((at - last) / 60_000), what, since: view.lastActivityAt });
        enqueueForRows([row], event, sessionId);
      }
    }
  }

  /**
   * Delivered events past RELAY_EVENT_DELIVERED_KEEP_MS and subscriptions
   * ended more than RELAY_EVENT_ENDED_SUBSCRIPTION_KEEP_MS ago go; without
   * this both tables only ever grew. Returns `{ events, subscriptions }`.
   */
  function pruneDelivered() {
    if (!available) return { events: 0, subscriptions: 0 };
    const at = now();
    const events = sql.deleteDeliveredBefore.run(new Date(at - RELAY_EVENT_DELIVERED_KEEP_MS).toISOString()).changes;
    const subscriptions = deleteEndedSubscriptionsBefore.run(new Date(at - RELAY_EVENT_ENDED_SUBSCRIPTION_KEEP_MS).toISOString()).changes;
    if (lateSql) {
      lateSql.pruneOpenBefore.run(new Date(at - RELAY_EVENT_OPEN_PROMPT_KEEP_MS).toISOString());
      lateSql.pruneClosedBefore.run(new Date(at - Math.max(RELAY_EVENT_OWN_PROMPT_KEEP_MS, RELAY_EVENT_DELIVERED_KEEP_MS)).toISOString());
      for (const row of lateSql.listStaleRides.all(new Date(at - RELAY_EVENT_LIMITS.lateReplyRideKeepMs).toISOString())) {
        if (!sql.deleteEvent.run(row.id).changes) continue;
        const detail = parseJson(row.payload_json, {})?.detail || {};
        const hours = Math.round((at - (Date.parse(String(row.created_at)) || at)) / HOUR_MS);
        log(`conv=${shortId(row.watcher_conversation_id)} riding late reply (${detail.ack ? 'ack' : toText(detail.status) || 'done'}) to prompt ${shortId(detail.messageId)} dropped after ${hours} h: nothing took it along`);
      }
    } else {
      ownSql?.pruneBefore.run(new Date(at - RELAY_EVENT_OWN_PROMPT_KEEP_MS).toISOString());
    }
    for (const [key, wait] of ownWaits) {
      if (wait.until <= at) ownWaits.delete(key);
    }
    const buildNotice = (watcher, count) => ({ ...buildEvent('error', watcher, { kind: 'events_dropped', message: `${count} relay event${count === 1 ? '' : 's'} older than 30 days could not be delivered and ${count === 1 ? 'was' : 'were'} dropped` }), subscriptionIds: [] });
    for (const watcher of delivery?.pruneUndelivered(at, { relayId: RELAY_EVENT_SELF_RELAY_ID, buildNotice }) || []) scheduleFlush(watcher, { urgent: true });
    if (events || subscriptions) {
      log(`pruned ${events} delivered event${events === 1 ? '' : 's'} and ${subscriptions} ended subscription${subscriptions === 1 ? '' : 's'}`);
    }
    return { events, subscriptions };
  }

  function sweep() {
    if (!available) return;
    try { evaluateStalled(); } catch (error) { warn(`stalled check failed: ${toText(error?.message || error).slice(0, 200)}`); }
    try { evaluateHeartbeats(); } catch (error) { warn(`heartbeat check failed: ${toText(error?.message || error).slice(0, 200)}`); }
    try { evaluateAllIdle(); } catch (error) { warn(`all_idle check failed: ${toText(error?.message || error).slice(0, 200)}`); }
    try { pruneServed(); } catch (error) { warn(`retention for paired relays failed: ${toText(error?.message || error).slice(0, 200)}`); }
    if (now() - lastPruneAt >= PRUNE_INTERVAL_MS) {
      lastPruneAt = now();
      try { pruneDelivered(); } catch (error) { warn(`pruning delivered events failed: ${toText(error?.message || error).slice(0, 200)}`); }
    }
  }

  /** Boot: the flush timers of undelivered events, the busy marks, the sweep. */
  function start() {
    if (!available || started) return;
    started = true;
    for (const row of localWatchRows()) noteBusy(row);
    try { for (const row of sql.listWatchersWithUndelivered.all()) scheduleFlush(toText(row.watcher_conversation_id)); } catch {}
    const tick = () => {
      sweepTimer = setTimer(() => {
        try { if (!isHeld()) sweep(); } catch {} // a failed sweep must not end the timer
        if (started) tick();
      }, sweepIntervalMs);
    };
    tick();
    lateReplies?.start();
  }

  function stop() {
    started = false;
    lateReplies?.stop();
    if (sweepTimer) clearTimer(sweepTimer);
    sweepTimer = null;
    if (allIdleTimer) clearTimer(allIdleTimer);
    allIdleTimer = null;
    for (const { timer } of flushTimers.values()) clearTimer(timer);
    flushTimers.clear();
  }

  return {
    isAvailable: () => available,
    isHeld: () => isHeld() === true,
    isCrossRelayAvailable: () => crossAvailable,
    subscribe,
    subscribeServed,
    pullServed,
    pruneServed,
    pruneDelivered,
    addMirror,
    mirrorsOf,
    remoteRelaysToPoll,
    remoteWatchers,
    buildRemotePull,
    applyRemotePull,
    noteRemoteLinkRestored,
    getRemoteLink,
    noteRemoteLinkOk,
    noteRemoteLinkFailure,
    noteRelayRemoved,
    checkWatcherCapacity,
    unsubscribe,
    previewTransfer,
    transferSubscriptions,
    listSubscriptions,
    listActive,
    record,
    flush,
    noteOwnPrompt,
    beginOwnWait,
    endOwnWait,
    // The dispatcher hands the sweeper its read (readOwnReplies).
    setLateReplyReader: (reader) => lateReplies?.setReader(reader),
    passLateReplies: () => lateReplies?.pass() || Promise.resolve(null),
    recordLateReply,
    recordProjectOutbox,
    recordProjectVerification,
    recordProjectReopened,
    ...observers.project(projectHooks.api({ isAvailable: () => available, localWatchRows, wants, buildEvent, enqueueForRows, endSubscription, broadcast, log })),
    ...browserTabHooks.api({ isAvailable: () => available, localWatchRows, wants, buildEvent, enqueueForRows }), dropHeldBrowserTabs,
    ...storageHoldEventApi({ isAvailable: () => available, localWatchRows, wants, buildEvent, enqueueForRows }),
    ...observers.botMessages({ isAvailable: () => available, localWatchRows, wants, buildEvent, enqueueForRows, logger }),
    ...observers.pipeline(pipelineHooks.api({ isAvailable: () => available, localWatchRows, wants, buildEvent, enqueueForRows, endSubscription, broadcast, log })),
    observeEvents: observers.add,
    usePipelineBus: pipelineTaps.use,
    noteAbsorbed: pipelineTaps.absorbed,
    noteSessionMoved: pipelineTaps.moved,
    areOptionsAvailable: () => optionsAvailable,
    noteTurnEnd,
    noteError,
    recordInTx,
    releaseForFailedRowInTx,
    flushAllUndelivered,
    noteQuestion,
    noteQuestionAnswered: observers.answered(noteQuestionAnswered),
    noteBoardSettled,
    noteTaskEdge,
    noteConversationGone,
    noteRestartRequested,
    noteRestartCancelled,
    noteRelayExit,
    noteRelayStarted,
    afterStateChange,
    sweep,
    start,
    stop,
  };
}
