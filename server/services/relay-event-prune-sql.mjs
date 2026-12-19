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
