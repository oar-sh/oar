'use strict';

// The project link a pipeline step's prompt was sent under, by its queue
// message id (the id its turn is booked under): a step session's link
// follows the step that runs in it, set at each step's dispatch
// (pipeline-step-link.mjs), and a turn books under the link in force when
// it started, also when its usage is reported after the next step set
// another (project-usage.mjs). One store per database, so two relays in one
// process keep their own. Kept in memory and bounded: after a restart a
// turn books under the session's link as it is then.

const TURN_LINKS_MAX = 2000;
const stores = new WeakMap();

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** The step turn links of `db`'s relay: note(conversationId, messageId, ref) and of(conversationId, turnId). */
export function stepTurnLinks(db) {
  if (!db || typeof db !== 'object') return { note() {}, of: () => null };
  let store = stores.get(db);
  if (!store) {
    store = new Map();
    stores.set(db, store);
  }
  return {
    note(conversationId, messageId, ref) {
      const id = text(messageId);
      if (!id || !text(conversationId) || !ref) return;
      store.delete(id);
      store.set(id, { conversationId: text(conversationId), ref });
      while (store.size > TURN_LINKS_MAX) store.delete(store.keys().next().value);
    },
    of(conversationId, turnId) {
      const kept = store.get(text(turnId));
      return kept && kept.conversationId === text(conversationId) ? kept.ref : null;
    },
  };
}
