// A phone turned sideways: keeps :root[data-phone-landscape] in step
// (phone-landscape.mjs) and runs its typing mode (phone-typing-state.mjs).
// It also owns the task overlay at every width.
//
// The task overlay: the background-task panel never stands as a row of its
// own. The chip in the composer's label row (#background-tasks-chip) opens
// it as a slide-up above the composer (body.tasks-overlay-open); a second
// tap, a press elsewhere or Esc closes it, and so does the panel going away.
//
// While the keyboard is up (body.phone-typing):
// - the label row (with the chip) folds into a floating ⚙
//   (#composer-float-settings) that opens the ⚙ panel and leaves the focus
//   in the message box;
// - a floating 🤖 (#background-tasks-float) takes the chip's place, shown
//   only while the panel would show; it opens the same overlay.
// Both buttons sit on the composer's top edge on the right (index.html).
// Everything comes back when the keyboard goes down; an open ⚙ panel holds
// typing mode until it closes (phone-typing-state.mjs).

import {
  closeComposerSettings,
  isComposerSettingsOpen,
  openComposerSettings,
  repositionComposerSettings,
} from './composer-settings-ui.js';
import { PHONE_LANDSCAPE_CHANGE_EVENT, syncPhoneLandscapeAttribute } from './phone-landscape.mjs';
import { createPhoneTypingBaseline, resolvePhoneTyping } from './phone-typing-state.mjs';
import { t } from './i18n-core.mjs';

export const PHONE_TYPING_CLASS = 'phone-typing';
export const TASKS_OVERLAY_OPEN_CLASS = 'tasks-overlay-open';
// The consoles the overlay's rows open: while one is up, the overlay stays
// under it and leaves the Esc to it.
const OVERLAY_COMPANION_IDS = new Set(['task-console-modal', 'subagent-viewer-modal']);

let deps = {};
let bound = false;
let typing = false;
let taskOverlayOpen = false;
let baseline = createPhoneTypingBaseline();

function el(id) {
  return typeof document === 'undefined' ? null : document.getElementById(id);
}

function isShared() {
  try {
    if (deps.isSharedReaderMode?.() === true) return true;
  } catch {}
  return document.body?.classList?.contains('shared-reader-mode') === true;
}

// The visible height, and the tallest seen at this width (the layout height
// with no keyboard under it; a turn of the phone starts from the old one).
function measureViewport() {
  const innerHeight = Number(window.innerHeight) || 0;
  const visualHeight = Number(window.visualViewport?.height) || innerHeight;
  const layoutHeight = baseline.note(Number(window.innerWidth) || 0, Math.max(innerHeight, visualHeight));
  return { layoutHeight, visualHeight };
}

function syncFloats() {
  const gear = el('composer-float-settings');
  if (gear) {
    gear.hidden = !typing;
    gear.setAttribute('aria-expanded', isComposerSettingsOpen() ? 'true' : 'false');
  }
  const robot = el('background-tasks-float');
  if (taskOverlayOpen && !(panelShows() && !isShared())) setTaskOverlayOpen(false);
  syncOverlayExpanded();
  if (robot) {
    robot.hidden = !(typing && panelShows());
    const summary = String(el('background-tasks-summary')?.textContent || '').trim();
    const label = summary
      ? t('general.phoneTyping.tasksWithSummary', 'Background tasks: {summary}', { summary })
      : t('general.phoneTyping.tasks', 'Background tasks');
    if (robot.title !== label) robot.title = label;
    if (robot.getAttribute('aria-label') !== label) robot.setAttribute('aria-label', label);
  }
}

function panelShows() {
  const panel = el('background-tasks-panel');
  return !!panel && !panel.hidden;
}

function syncOverlayExpanded() {
  const expanded = taskOverlayOpen ? 'true' : 'false';
  for (const id of ['background-tasks-float', 'background-tasks-chip']) {
    const node = el(id);
    if (node && node.getAttribute('aria-expanded') !== expanded) node.setAttribute('aria-expanded', expanded);
  }
}

// The overlay shows the panel unfolded; closed, the panel folds again, so
// its elapsed clocks stop ticking (background-tasks-view.mjs).
function setTaskOverlayOpen(open) {
  const next = !!open && panelShows() && !isShared();
  const changed = next !== taskOverlayOpen;
  taskOverlayOpen = next;
  document.body?.classList?.toggle(TASKS_OVERLAY_OPEN_CLASS, taskOverlayOpen);
  const panel = el('background-tasks-panel');
  if (panel && changed) panel.open = taskOverlayOpen;
  syncOverlayExpanded();
}

function setTyping(next) {
  if (next === typing) return;
  typing = next;
  document.body?.classList?.toggle(PHONE_TYPING_CLASS, typing);
  if (!typing) setTaskOverlayOpen(false);
  // An open ⚙ panel moves between the label row and the floating ⚙.
  syncFloats();
  repositionComposerSettings();
}

/** Recomputes phone landscape and typing mode; returns whether typing mode is on. */
export function syncPhoneTyping() {
  if (typeof document === 'undefined' || !document.body) return false;
  const phoneLandscape = syncPhoneLandscapeAttribute(window);
  const input = el('msg-input');
  const inputFocused = !!input && document.activeElement === input;
  const { layoutHeight, visualHeight } = measureViewport();
  // Only the ⚙ panel holds: its selects take the focus (the keyboard goes),
  // while a press in the task overlay keeps it (bindEvents).
  const held = typing && isComposerSettingsOpen();
  setTyping(!isShared() && resolvePhoneTyping({ phoneLandscape, inputFocused, layoutHeight, visualHeight, held }));
  syncFloats();
  return typing;
}

export function isPhoneTypingActive() {
  return typing;
}

export function isTasksOverlayOpen() {
  return taskOverlayOpen;
}

/** The chip's or the floating 🤖's tap: shows or hides the task panel over the composer. */
export function toggleTasksOverlay() {
  setTaskOverlayOpen(!taskOverlayOpen);
  syncPhoneTyping();
}

/** Closes the task overlay (a conversation switch, Esc). */
export function closeTasksOverlay() {
  if (!taskOverlayOpen) return;
  setTaskOverlayOpen(false);
  syncPhoneTyping();
}

/** The floating ⚙'s tap: opens the ⚙ panel, the message box keeping the focus. */
export function togglePhoneTypingSettings() {
  if (isComposerSettingsOpen()) closeComposerSettings();
  else openComposerSettings({ keepComposerFocus: true });
  syncPhoneTyping();
}

function eventPath(event) {
  return typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
}

// A press that would take the focus from the message box (and the keyboard
// with it) is cancelled; the click still comes.
function keepComposerFocus(event) {
  if (event.button !== undefined && event.button !== 0) return;
  event.preventDefault();
}

function isTextEntry(node) {
  return !!node && typeof node.closest === 'function'
    && !!node.closest('input, textarea, select, [contenteditable="true"]');
}

function companionOpen() {
  for (const id of OVERLAY_COMPANION_IDS) {
    const node = el(id);
    if (node && node.getAttribute('aria-hidden') === 'false') return true;
  }
  return false;
}

function bindEvents() {
  if (bound) return;
  bound = true;
  const sync = () => { syncPhoneTyping(); };
  const gear = el('composer-float-settings');
  if (gear) {
    gear.addEventListener('pointerdown', keepComposerFocus);
    gear.addEventListener('mousedown', keepComposerFocus);
    gear.addEventListener('click', (event) => {
      event.preventDefault();
      togglePhoneTypingSettings();
    });
  }
  const robot = el('background-tasks-float');
  if (robot) {
    robot.addEventListener('pointerdown', keepComposerFocus);
    robot.addEventListener('mousedown', keepComposerFocus);
    robot.addEventListener('click', (event) => {
      event.preventDefault();
      toggleTasksOverlay();
    });
  }
  const chip = el('background-tasks-chip');
  chip?.addEventListener('click', (event) => {
    event.preventDefault();
    toggleTasksOverlay();
  });
  const panel = el('background-tasks-panel');
  if (panel) {
    // In typing mode's overlay the summary and the rows keep the keyboard
    // up, so the panel does not move under the finger; a text field still
    // takes the focus.
    const holdFocus = (event) => {
      if (!taskOverlayOpen || !typing || isTextEntry(event.target)) return;
      keepComposerFocus(event);
    };
    panel.addEventListener('pointerdown', holdFocus);
    panel.addEventListener('mousedown', holdFocus);
    // The overlay shows the panel unfolded: a tap on its summary line
    // closes the overlay instead of folding the panel inside it.
    el('background-tasks-summary')?.addEventListener('click', (event) => {
      if (!taskOverlayOpen) return;
      event.preventDefault();
      closeTasksOverlay();
    });
  }
  // A press anywhere but the overlay, its chip and its 🤖 hides the overlay;
  // while a console its rows opened is up (and the confirms it asks), the
  // overlay stays under it. Capture phase, so a control that stops the event
  // still counts.
  document.addEventListener('pointerdown', (event) => {
    if (!taskOverlayOpen || companionOpen()) return;
    const path = eventPath(event);
    if ([panel, robot, chip].some((node) => node && path.includes(node))) return;
    closeTasksOverlay();
  }, true);
  // Esc closes the overlay, unless a console opened from it takes the Esc.
  document.addEventListener('keydown', (event) => {
    if (!taskOverlayOpen || event.key !== 'Escape' || companionOpen()) return;
    closeTasksOverlay();
    if (chip && !chip.hidden && panel?.contains(document.activeElement)) {
      try { chip.focus({ preventScroll: true }); } catch {}
    }
  }, true);

  const input = el('msg-input');
  input?.addEventListener('focus', sync);
  input?.addEventListener('blur', sync);
  window.addEventListener('resize', sync, { passive: true });
  window.addEventListener('orientationchange', sync, { passive: true });
  window.visualViewport?.addEventListener?.('resize', sync, { passive: true });
  // store.js flips the attribute on its own viewport pass too.
  window.addEventListener(PHONE_LANDSCAPE_CHANGE_EVENT, sync);
  try {
    window.matchMedia?.('(pointer: coarse)')?.addEventListener?.('change', sync);
  } catch {}
  if (typeof MutationObserver === 'function') {
    // The ⚙ panel closing ends a hold; the task panel showing or going
    // shows or hides the 🤖; the summary names it.
    const settings = el('composer-settings');
    if (settings) new MutationObserver(sync).observe(settings, { attributes: true, attributeFilter: ['hidden'] });
    if (panel) new MutationObserver(() => syncFloats()).observe(panel, { attributes: true, attributeFilter: ['hidden'] });
    const summary = el('background-tasks-summary');
    if (summary) new MutationObserver(() => syncFloats()).observe(summary, { childList: true, characterData: true, subtree: true });
  }
}

export function initPhoneLandscape(options = {}) {
  if (typeof document === 'undefined') return;
  deps = options && typeof options === 'object' ? options : {};
  bindEvents();
  syncPhoneTyping();
}

export function __resetPhoneLandscapeForTests() {
  deps = {};
  bound = false;
  typing = false;
  taskOverlayOpen = false;
  baseline = createPhoneTypingBaseline();
  document.body?.classList?.remove(PHONE_TYPING_CLASS, TASKS_OVERLAY_OPEN_CLASS);
}
