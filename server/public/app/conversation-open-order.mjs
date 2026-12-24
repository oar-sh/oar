// Which of the opens of a session (journal-view.js's openConversation) counts:
// the newest one, and whether the person opened one.

// The newest open: { id, version, done }. An open overtaken by a newer one of
// the same session settles with it (see overtakenOpen).
let newestOpen = null;
// A session the person opened (the Inbox's Open, the list, a notification),
// not by an `automatic` open: the start's own (the address's session or the
// last one), a blocking question's, a compaction's successor. The start's
// own opens give way to the person's.
let openedByPerson = false;

/** Notes an open that started as `version` (0: it did not start); answers `done`. */
export function noteOpen(id, done, version, automatic = false) {
  if (!version) return done;
  newestOpen = { id: String(id || '').trim(), version, done };
  if (!automatic) openedByPerson = true;
  return done;
}

/**
 * An open a newer one overtook: when the newer one opens the same session
 * (a second click, a reopen of the session on screen), this one settles when
 * that one does, after the session is drawn: the Inbox's Open keeps 📓's
 * request until then. Another session: at once.
 */
export function overtakenOpen(id, version) {
  const newer = newestOpen;
  return newer && newer.version > version && newer.id === id ? newer.done : undefined;
}

/** True once the person opened a session (any open but an `automatic` one). */
export function conversationOpenedByPerson() {
  return openedByPerson;
}
