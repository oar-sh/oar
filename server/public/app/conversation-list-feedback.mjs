// What the sidebar shows and says after a row moved (a drop, or a step from
// the row menu): the moved row flashes and comes into view, and a screen
// reader hears what happened. Moved out of journal-view.js as they were.

const CONV_ROW_FLASH_MS = 1200;

/** Says what a drop did, for a screen reader. */
export function announceConversationList(text, { documentRef = document, frame = requestAnimationFrame } = {}) {
  const region = documentRef.getElementById('conv-list-announce');
  if (!region || !text) return;
  // Emptied first so the same sentence twice is announced twice.
  region.textContent = '';
  frame(() => { region.textContent = text; });
}

/** The moved row, briefly highlighted and brought into view. */
export function flashConversationRow(conversationId, { documentRef = document, setTimer = setTimeout } = {}) {
  const row = documentRef.querySelector(`#conv-list .conv-item[data-conversation-id="${CSS.escape(String(conversationId))}"]`);
  if (!row) return;
  row.classList.remove('conv-drop-flash');
  // Restarts the animation on a row that is still flashing.
  void row.offsetWidth;
  row.classList.add('conv-drop-flash');
  setTimer(() => row.classList.remove('conv-drop-flash'), CONV_ROW_FLASH_MS);
  row.scrollIntoView?.({ block: 'nearest' });
}
