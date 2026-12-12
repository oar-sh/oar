// Tracks whether the user is interacting with a container (active text
// selection or pointer drag) so renderers can defer destructive DOM updates
// instead of wiping the selection out from under them.

export function createSelectionGuard() {
  const pointerHolds = new Set();
  const selectionHolds = new Set();
  const releaseCallbacks = new Set();
  let wasHeld = false;

  const anyHeld = () => pointerHolds.size > 0 || selectionHolds.size > 0;
  const update = () => {
    const held = anyHeld();
    if (wasHeld && !held) {
      for (const callback of [...releaseCallbacks]) {
        try { callback(); } catch {}
      }
    }
    wasHeld = held;
  };

  return {
    pointerDown(containerKey) {
      const key = String(containerKey || '').trim();
      if (!key) return;
      pointerHolds.add(key);
      update();
    },
    pointerUp() {
      pointerHolds.clear();
      update();
    },
    setSelectionHolds(containerKeys) {
      selectionHolds.clear();
      for (const containerKey of containerKeys || []) {
        const key = String(containerKey || '').trim();
        if (key) selectionHolds.add(key);
      }
      update();
    },
    isPointerHeld(containerKey) {
      return pointerHolds.has(String(containerKey || '').trim());
    },
    isHeld(containerKey) {
      const key = String(containerKey || '').trim();
      if (!key) return anyHeld();
      return pointerHolds.has(key) || selectionHolds.has(key);
    },
    onRelease(callback) {
      if (typeof callback !== 'function') return () => {};
      releaseCallbacks.add(callback);
      return () => releaseCallbacks.delete(callback);
    },
  };
}

export function selectionIntersectsNode(node, doc = globalThis.document) {
  if (!node || typeof doc?.getSelection !== 'function') return false;
  let selection;
  try { selection = doc.getSelection(); } catch { return false; }
  if (!selection || selection.isCollapsed || !selection.rangeCount) return false;
  for (let i = 0; i < selection.rangeCount; i += 1) {
    try {
      if (selection.getRangeAt(i).intersectsNode(node)) return true;
    } catch {}
  }
  return false;
}

export const CHAT_CONTAINER_KEY = 'messages';

// The roots of the views drawn in #messages in the transcript's place
// (Projects' list and a project's page, Status, Inbox, Media).
export const TRANSCRIPT_VIEW_ROOTS = '.projects-view, .project-page, .status-view, .inbox-view, .media-gallery';

const elementOf = (node) => (node?.nodeType === 1 ? node : node?.parentElement || null);

/**
 * True when the selection lies on the transcript in `messagesEl`: it touches
 * it, and neither of its ends sits in a node no longer in the page or on a
 * view drawn there. Decided by where the selection lies, not by which view
 * is up, so it holds at any moment of a view's coming and going.
 */
export function selectionHoldsTranscript(messagesEl, doc = globalThis.document) {
  if (!messagesEl || !selectionIntersectsNode(messagesEl, doc)) return false;
  let selection;
  try { selection = doc.getSelection(); } catch { return false; }
  for (const node of [selection?.anchorNode, selection?.focusNode]) {
    if (!node) continue;
    if (node.isConnected === false) return false;
    const at = elementOf(node);
    if (at && messagesEl.contains(at) && at.closest?.(TRANSCRIPT_VIEW_ROOTS)) return false;
  }
  return true;
}

export const chatSelectionGuard = createSelectionGuard();

export function isChatInteractionHeld(doc = globalThis.document) {
  if (chatSelectionGuard.isPointerHeld(CHAT_CONTAINER_KEY)) return true;
  if (!chatSelectionGuard.isHeld(CHAT_CONTAINER_KEY)) return false;
  // A selection hold is judged again where the selection lies now: one set
  // before its nodes went (a view left, the transcript redrawn) holds nothing.
  return selectionHoldsTranscript(doc?.getElementById?.('messages'), doc);
}

export function bindChatSelectionGuard(doc = globalThis.document) {
  if (!doc?.addEventListener) return;
  const messagesEl = () => doc.getElementById('messages');
  doc.addEventListener('pointerdown', (event) => {
    const el = messagesEl();
    if (el && event.target instanceof Node && el.contains(event.target)) {
      chatSelectionGuard.pointerDown(CHAT_CONTAINER_KEY);
    }
  }, { passive: true });
  const clearPointer = () => chatSelectionGuard.pointerUp();
  doc.addEventListener('pointerup', clearPointer, { passive: true });
  doc.addEventListener('pointercancel', clearPointer, { passive: true });
  doc.addEventListener('selectionchange', () => {
    const el = messagesEl();
    chatSelectionGuard.setSelectionHolds(selectionHoldsTranscript(el, doc) ? [CHAT_CONTAINER_KEY] : []);
  });
}
