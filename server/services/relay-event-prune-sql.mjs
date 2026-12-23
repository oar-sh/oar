'use strict';

// The relay events' retention SQL (relay-event-service.mjs prunes with it;
// relay-event-service.retention.test.mjs checks its query plans).

// Delivered events past their keep, unless their event row is still pending
// (its text is rebuilt from them when more events are appended).
export const RELAY_EVENT_PRUNE_SQL = Object.freeze({
  deleteDeliveredBefore: `
    DELETE FROM relay_events
    WHERE delivered_at IS NOT NULL AND delivered_at < ?
      AND NOT EXISTS (SELECT 1 FROM queue WHERE queue.id = relay_events.message_id AND queue.status IN ('pending', 'parked'))
  `,
  // An ended mirror whose end the paired relay has not confirmed waits.
  deleteEndedSubscriptionsBefore: `
    DELETE FROM relay_event_subscriptions WHERE ended_at IS NOT NULL AND ended_at < ? AND remote_sync IS NULL
  `,
  deleteEndedSubscriptionsBeforeNoSync: `
    DELETE FROM relay_event_subscriptions WHERE ended_at IS NOT NULL AND ended_at < ?
  `,
});

// Retention of what paired relays have not fetched. A served event is never
// marked delivered (its fetch deletes it), and `delivered_at IS NULL` is the
// partial index's condition: without it SQLite scanned the whole table on
// every sweep. The watcher range is the served keys ('remote:' up to the
// next character); LIKE could not use the index.
const SERVED_RANGE = `watcher_conversation_id >= 'remote:' AND watcher_conversation_id < 'remote;' AND delivered_at IS NULL`;
export const RELAY_EVENT_SERVED_RETENTION_SQL = Object.freeze({
  listServedOverfull: `
    SELECT subscription_id, COUNT(*) AS n FROM relay_events
    WHERE ${SERVED_RANGE} GROUP BY subscription_id HAVING n > ?
  `,
  // Oldest first, questions and errors last.
  deleteServedOldest: `
    DELETE FROM relay_events WHERE id IN (
      SELECT id FROM relay_events WHERE ${SERVED_RANGE} AND subscription_id = ?
      ORDER BY urgent ASC, id ASC LIMIT ?
    )
  `,
  countServedExpired: `
    SELECT subscription_id, COUNT(*) AS n FROM relay_events
    WHERE ${SERVED_RANGE} AND created_at < ? GROUP BY subscription_id
  `,
  deleteServedExpired: `DELETE FROM relay_events WHERE ${SERVED_RANGE} AND created_at < ?`,
});
