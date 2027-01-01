// A conversation record from the relay (a list row, a single payload) laid
// over the one the page holds. DOM-free.

// The draft as a list row carries it.
const DRAFT_FIELDS = ['draftText', 'draftAttachments', 'draftUpdatedAt', 'draftUpdatedByClientId'];

/**
 * `next` over `current`, field by field, with two exceptions:
 * - localTurnStatus is optimistic client state driven by one-shot
 *   message_status socket events. If the socket drops between a turn finishing
 *   and the event being delivered (a relay restart is the obvious case), the
 *   flag would stay 'processing' until it aged out, leaving the list row marked
 *   as working forever. The server's activeTurn flag is authoritative, so it
 *   clears the flag.
 * - `draftSaving`: this page is still saving the conversation's draft (a
 *   switch away flushed it, and the save has not answered yet). A row read
 *   meanwhile holds the draft from before that save, so the page's draft
 *   stays: the save's answer sets it, and a switch back shows it.
 */
export function mergeConversationRecord(current, next, { draftSaving = false } = {}) {
  const merged = {
    ...(current && typeof current === 'object' ? current : {}),
    ...(next && typeof next === 'object' ? next : {}),
  };
  if (draftSaving && current && typeof current === 'object') {
    for (const field of DRAFT_FIELDS) {
      if (field in current) merged[field] = current[field];
      else delete merged[field];
    }
  }
  if (next && typeof next === 'object' && next.activeTurn === false) {
    delete merged.localTurnStatus;
    delete merged.localTurnStatusUpdatedAt;
  }
  return merged;
}
