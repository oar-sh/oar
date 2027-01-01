// The dots beside the transcript's scrollbar: one per day and compaction
// separator (transcript-separators.mjs inserts those rows), and one per
// message of the person's own, merged where they would crowd.
//
// The rail is a sibling of the scroll container, not a child: children of a
// scroller scroll away with the content. Dot positions are the rows' share
// of the scroll height, so they go stale whenever the transcript grows; a
// running reply grows it all the time. watchTranscriptRail keeps them in
// step: a ResizeObserver on every row (a row that changes height, whatever
// the cause: streamed text, a tool row, an image that loaded, a <details>
// opened) and on the scroller (the viewport), a MutationObserver for rows
// coming and going, and one refresh per animation frame at most, throttled
// while the growth goes on. Neither observer sees the rail, and a refresh
// writes nothing but the rail, so a refresh cannot trigger another.
import { t } from './i18n-core.mjs';
import { currentConvId, onCurrentConvChange } from './store.js';

export const RAIL_ID = 'transcript-separator-rail';
// transcript-separators.mjs owns the separator rows; it imports this module,
// so the class is named here rather than imported back.
const SEPARATOR_CLASS = 'transcript-separator';

export const MINE_PREVIEW_MAX = 60;
export const MINE_MERGE_MIN_PX = 4;
export const MAX_MINE_DOTS = 150;
export const RAIL_REFRESH_THROTTLE_MS = 250;

function elementChildren(node) {
  const list = node?.children || node?.childNodes || [];
  return Array.from(list).filter((child) => child?.nodeType === 1);
}

function hasClass(node, name) {
  return !!node?.classList?.contains?.(name);
}

/**
 * A message the person wrote: a user row that is not an agent's prompt (any
 * `origin` marks the row msg-from-remote-relay), not a relay event or a
 * restart note, and carries no kind. A user row with a kind is one the relay
 * wrote (a schedule firing, a usage-limit carry-on, an event digest), as the
 * media index's sender rule has it.
 */
export function isOwnMessageRow(node) {
  if (node?.nodeType !== 1) return false;
  if (!hasClass(node, 'msg') || !hasClass(node, 'user')) return false;
  if (hasClass(node, 'msg-from-remote-relay') || hasClass(node, 'relay-event')) return false;
  return !String(node.dataset?.messageKind || '').trim();
}

/** One line of plain text, at most `max` characters with the ellipsis. */
export function clipPreview(value, max = MINE_PREVIEW_MAX) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

// The bubble's own controls and attachments are not the message: they carry
// msg-* classes (pin and share controls, attachments, the cancel actions) or
// are buttons.
function isBubbleChrome(node) {
  if (String(node?.tagName || '').toUpperCase() === 'BUTTON') return true;
  return String(node?.className || '').split(/\s+/).some((name) => name.startsWith('msg-'));
}

function readMessageText(node) {
  const bubble = node.querySelector?.('.msg-bubble');
  if (!bubble) return '';
  return elementChildren(bubble)
    .filter((child) => !isBubbleChrome(child))
    .map((child) => String(child.textContent || ''))
    .join(' ');
}

// The preview per row node, kept while the row's text fingerprint stays the
// same: a row whose text was replaced in place gets a new one.
const previewCache = new WeakMap();

export function ownMessagePreview(node) {
  const key = String(node?.dataset?.messageTextFingerprint || '');
  const cached = previewCache.get(node);
  if (cached && cached.key === key) return cached.text;
  const text = clipPreview(readMessageText(node)) || t('tasks.rail.yourMessage', 'Your message');
  previewCache.set(node, { key, text });
  return text;
}

function mergedTitle(preview, extra) {
  if (!extra) return clipPreview(preview);
  const suffix = ` (+${extra})`;
  return `${clipPreview(preview, MINE_PREVIEW_MAX - suffix.length)}${suffix}`;
}

/**
 * Pure: the dots for one layout. `separators` are `{ top, kind, label }` and
 * `mine` `{ top, title }`, both in transcript order with `top` in scroll
 * pixels. Own messages closer on the rail than max(4 px, rail height / 150)
 * to the first of their group merge into that group's dot, which bounds them
 * at about 150; MAX_MINE_DOTS backs that up. The own-message dots come last,
 * so they paint over a separator dot at the same spot; the CSS sets them
 * beside its centre, so both stay visible.
 */
export function planRailDots({ separators = [], mine = [], scrollHeight = 0, railHeight = 0 } = {}) {
  const height = Number(scrollHeight) || 0;
  if (height <= 0) return [];
  const share = (top) => Math.min(100, Math.max(0, ((Number(top) || 0) / height) * 100));
  const dots = separators.map((row) => ({
    kind: row.kind === 'compact' ? 'compact' : 'day',
    top: share(row.top),
    title: String(row.label || ''),
  }));
  const rail = Number(railHeight) > 0 ? Number(railHeight) : height;
  const mergePx = Math.max(MINE_MERGE_MIN_PX, rail / MAX_MINE_DOTS);
  const groups = [];
  for (const row of mine) {
    const top = share(row.top);
    const px = (top / 100) * rail;
    const last = groups[groups.length - 1];
    if (last && px - last.px < mergePx) {
      last.extra += 1;
      continue;
    }
    groups.push({ top, px, preview: row.title, extra: 0 });
  }
  for (const group of groups.slice(0, MAX_MINE_DOTS)) {
    dots.push({ kind: 'mine', top: group.top, title: mergedTitle(group.preview, group.extra) });
  }
  return dots;
}

function findRail(container) {
  const parent = container.parentNode;
  return typeof parent?.querySelector === 'function' ? parent.querySelector(`#${RAIL_ID}`) : null;
}

function ensureRail(container) {
  const existing = findRail(container);
  if (existing) return existing;
  const parent = container.parentNode;
  const doc = container.ownerDocument;
  if (!parent || typeof parent.appendChild !== 'function' || typeof doc?.createElement !== 'function') return null;
  const rail = doc.createElement('div');
  rail.id = RAIL_ID;
  // Decoration only: the separators carry the accessible labels, and the
  // messages are in the transcript itself.
  rail.setAttribute('aria-hidden', 'true');
  parent.appendChild(rail);
  return rail;
}

// The last layout drawn, on the rail node: a refresh that would draw the same
// dots writes nothing.
const RAIL_SIGNATURE = '__railSignature';
const HIDDEN_SIGNATURE = 'hidden';

function hideRail(rail) {
  if (rail[RAIL_SIGNATURE] === HIDDEN_SIGNATURE) return;
  rail.replaceChildren();
  rail.hidden = true;
  rail[RAIL_SIGNATURE] = HIDDEN_SIGNATURE;
}

/**
 * Draws the rail for the rows `container` holds now. One read pass (the
 * scroller's box and every marked row's offset) and then one write pass, on
 * the rail only; nothing is written when the dots are the ones drawn.
 * Offsets only mean anything once the container is laid out, which is why
 * every read is guarded (the unit-test node model reports none).
 */
export function syncSeparatorRail(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return 0;
  if (!container.parentNode || typeof container.ownerDocument?.createElement !== 'function') return 0;
  // Read pass.
  const scrollHeight = Number(container.scrollHeight) || 0;
  const railHeight = Number(container.clientHeight) || 0;
  const railTop = Number(container.offsetTop) || 0;
  const separators = [];
  const mine = [];
  for (const node of elementChildren(container)) {
    if (hasClass(node, SEPARATOR_CLASS)) {
      separators.push({ top: node.offsetTop, kind: node.dataset?.separatorKind, label: node.dataset?.separatorLabel });
    } else if (isOwnMessageRow(node)) {
      mine.push({ top: node.offsetTop, title: ownMessagePreview(node) });
    }
  }
  const dots = planRailDots({ separators, mine, scrollHeight, railHeight });
  // Write pass.
  const rail = ensureRail(container);
  if (!rail || typeof rail.replaceChildren !== 'function') return 0;
  // A conversation with no markers gets no rail rather than an empty stripe.
  if (!dots.length) {
    hideRail(rail);
    return 0;
  }
  const signature = JSON.stringify([railTop, railHeight, dots]);
  if (rail[RAIL_SIGNATURE] === signature) return dots.length;
  const doc = container.ownerDocument;
  rail.hidden = false;
  // The rail spans the scroll viewport, which is only part of the positioned
  // parent (the header and composer sit outside it).
  rail.style.top = `${railTop}px`;
  rail.style.height = `${railHeight}px`;
  const fragment = doc.createDocumentFragment();
  for (const dot of dots) {
    const node = doc.createElement('div');
    node.className = dot.kind === 'day' ? 'transcript-rail-dot' : `transcript-rail-dot is-${dot.kind}`;
    node.style.top = `${dot.top}%`;
    // A property, never markup: the title of an own dot is the person's text.
    node.title = dot.title;
    fragment.appendChild(node);
  }
  rail.replaceChildren(fragment);
  rail[RAIL_SIGNATURE] = signature;
  return dots.length;
}

/**
 * Coalesces growth signals into refreshes: the first after a quiet spell on
 * the next animation frame, the ones after it no sooner than `throttleMs`
 * after the last refresh, with one at the end of a burst. A hidden page only
 * notes that it is behind and catches up once when it shows again. DOM-free:
 * the clock, the frame and the timer are passed in.
 */
export function createRailRefreshScheduler({
  refresh,
  now = () => Date.now(),
  requestFrame,
  cancelFrame = () => {},
  setTimer,
  clearTimer = () => {},
  isHidden = () => false,
  throttleMs = RAIL_REFRESH_THROTTLE_MS,
} = {}) {
  let frame = null;
  let timer = null;
  let dirty = false;
  let lastRun = -Infinity;
  let stopped = false;

  function run() {
    frame = null;
    if (stopped || isHidden()) return;
    dirty = false;
    lastRun = now();
    refresh();
  }

  function queueFrame() {
    if (frame === null) frame = requestFrame(run);
  }

  function signal() {
    if (stopped) return;
    dirty = true;
    if (isHidden() || frame !== null || timer !== null) return;
    const wait = lastRun + throttleMs - now();
    if (wait <= 0) {
      queueFrame();
      return;
    }
    timer = setTimer(() => {
      timer = null;
      if (!stopped && dirty) queueFrame();
    }, wait);
  }

  function shown() {
    if (!stopped && dirty && !isHidden()) signal();
  }

  function stop() {
    stopped = true;
    if (frame !== null) cancelFrame(frame);
    if (timer !== null) clearTimer(timer);
    frame = null;
    timer = null;
  }

  return {
    signal,
    shown,
    stop,
    get pending() { return frame !== null || timer !== null; },
  };
}

let watch = null;

function browserScheduler(container) {
  const raf = typeof globalThis.requestAnimationFrame === 'function'
    ? (fn) => globalThis.requestAnimationFrame(fn)
    : (fn) => setTimeout(fn, 16);
  const caf = typeof globalThis.cancelAnimationFrame === 'function'
    ? (id) => globalThis.cancelAnimationFrame(id)
    : (id) => clearTimeout(id);
  return createRailRefreshScheduler({
    refresh: () => syncSeparatorRail(container),
    requestFrame: raf,
    cancelFrame: caf,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (id) => clearTimeout(id),
    isHidden: () => globalThis.document?.hidden === true,
  });
}

/**
 * Keeps the rail in step with `container` while a conversation is open.
 * Idempotent per element: a new transcript element drops the old watch. A
 * change of the open conversation drops it too (see below).
 */
export function watchTranscriptRail(container) {
  if (!container) return;
  if (!currentConvId) {
    unwatchTranscriptRail();
    return;
  }
  if (watch?.container === container) return;
  unwatchTranscriptRail();
  const { ResizeObserver: Resize, MutationObserver: Mutation } = globalThis;
  if (typeof Resize !== 'function' || typeof Mutation !== 'function') return;
  const scheduler = browserScheduler(container);
  const resize = new Resize(() => scheduler.signal());
  resize.observe(container);
  for (const row of elementChildren(container)) resize.observe(row);
  // Direct children only: the rows' own growth is the ResizeObserver's.
  const mutation = new Mutation((records) => {
    for (const record of records) {
      for (const node of record.removedNodes || []) if (node?.nodeType === 1) resize.unobserve(node);
      for (const node of record.addedNodes || []) if (node?.nodeType === 1) resize.observe(node);
    }
    scheduler.signal();
  });
  mutation.observe(container, { childList: true });
  const onVisibility = () => scheduler.shown();
  globalThis.document?.addEventListener?.('visibilitychange', onVisibility);
  watch = { container, resize, mutation, scheduler, onVisibility };
}

export function unwatchTranscriptRail() {
  if (!watch) return;
  const { resize, mutation, scheduler, onVisibility } = watch;
  watch = null;
  scheduler.stop();
  resize.disconnect();
  mutation.disconnect();
  globalThis.document?.removeEventListener?.('visibilitychange', onVisibility);
}

/** Whether a watch is armed, and on which element (for the tests). */
export function watchedTranscriptElement() {
  return watch?.container || null;
}

// Another conversation, or none (Inbox, Status, Media, Projects): the watch,
// its row observations and anything it had queued go. Another conversation
// gets a fresh watch on the same element at once (a chat made by its first
// send is adopted while its first reply runs, with no render to arm one);
// with none open, the dots of the conversation left go too.
onCurrentConvChange((id) => {
  const container = watch?.container || null;
  unwatchTranscriptRail();
  if (!container) return;
  if (id) {
    if (container.isConnected !== false) watchTranscriptRail(container);
    return;
  }
  const rail = findRail(container);
  if (rail && typeof rail.replaceChildren === 'function') hideRail(rail);
});
