'use strict';

// A relay event subscription as the tools and the browser see it: the row
// of relay_event_subscriptions shaped into the subscription object
// (relay-event-service.mjs lists and broadcasts it).

import { RELAY_EVENT_LIMITS, RELAY_EVENT_SUBSCRIBABLE_TYPES } from '../../shared/relay-events.mjs';

const RELAY_EVENT_SELF_RELAY_ID = 'self';

function toText(value) {
  return String(value ?? '').trim();
}

function parseJson(value, fallback) {
  try {
    const parsed = JSON.parse(String(value ?? ''));
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

/** The service's readers of a row's options, types, sessions and hooks; returns shapeSubscription(row). */
export function createSubscriptionShaper({ optionsOf, storedTypes, conversation, projectHooks, pipelineHooks, isMirror }) {
  function shapeSubscription(row) {
    if (!row) return null;
    const options = optionsOf(row);
    const scope = toText(row.scope) === 'all' ? 'all' : 'sessions';
    const sessionIds = scope === 'all' ? [] : parseJson(row.session_ids_json, []).map(toText).filter(Boolean);
    const mirror = isMirror(row);
    const meta = mirror ? parseJson(row.remote_meta_json, {}) : null;
    const remoteTitles = new Map((Array.isArray(meta?.sessions) ? meta.sessions : []).map((session) => [toText(session?.id), toText(session?.title) || null]));
    return {
      id: row.id,
      watcher: row.watcher_conversation_id,
      relay: toText(row.relay_id) || RELAY_EVENT_SELF_RELAY_ID,
      ...(mirror ? {
        relayName: toText(meta?.relayName) || null,
        remoteId: row.remote_subscription_id,
        ...(toText(row.remote_sync) ? { pendingSync: toText(row.remote_sync) } : {}),
      } : {}),
      ...(toText(row.subscriber_relay_id) ? {
        subscriber: {
          relayId: row.subscriber_relay_id,
          name: toText(row.subscriber_relay_name) || null,
          watcherId: toText(row.subscriber_watcher_id) || null,
          watcherTitle: toText(row.subscriber_watcher_title) || null,
        },
      } : {}),
      scope,
      sessions: scope === 'all'
        ? 'all'
        : sessionIds.map((id) => ({ id, title: mirror ? (remoteTitles.get(id) || null) : (toText(conversation(id)?.title) || null) })),
      // A mirror shows what the paired relay applies; a subscription here,
      // stored with the old default, the default that applies now.
      events: (mirror ? parseJson(row.events_json, []) : storedTypes(row))
        .filter((type) => RELAY_EVENT_SUBSCRIBABLE_TYPES.includes(type)),
      once: Number(row.once || 0) === 1,
      ...(toText(row.match) ? { match: row.match } : {}),
      stalledMinutes: Number(row.stalled_minutes) || RELAY_EVENT_LIMITS.stalledMinutesDefault,
      ...(Number(row.heartbeat_minutes) > 0 ? { heartbeatMinutes: Number(row.heartbeat_minutes) } : {}),
      ...(options.digest ? { digestMinutes: options.digest } : {}),
      ...(options.quiet ? { quietHours: options.quiet } : {}),
      ...(options.exclude.length ? { exclude: options.exclude } : {}),
      ...projectHooks.shape(row),
      ...pipelineHooks.shape(row),
      createdAt: row.created_at,
      ...(row.ended_at ? { endedAt: row.ended_at, endReason: row.end_reason || null } : {}),
      firedCount: Number(row.fired_count || 0),
      lastEventAt: row.last_event_at || null,
    };
  }
  return shapeSubscription;
}
