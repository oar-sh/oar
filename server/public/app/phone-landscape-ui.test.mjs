import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';

// The wiring on the real index.html: the floating buttons, the body classes,
// the ⚙ panel keeping the message box's focus, the task overlay, and the
// list collapsing after a pick.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
globalThis.Element = window.Element;
globalThis.HTMLElement = window.HTMLElement;
globalThis.MutationObserver = window.MutationObserver;
globalThis.localStorage = window.localStorage;
globalThis.sessionStorage = window.sessionStorage;
// jsdom lays nothing out: a node counts as rendered unless it, or a parent, is hidden.
window.Element.prototype.getClientRects = function getClientRects() {
  for (let node = this; node; node = node.parentElement) {
    if (node.hidden) return [];
  }
  return [{}];
};

// A phone on its side, 915 x 412, its keyboard 220px tall.
const env = { coarse: true, narrow: false, orientation: 'landscape-primary', visualHeight: 412 };
window.matchMedia = (query) => ({
  get matches() {
    if (query === '(pointer: coarse)') return env.coarse;
    if (query === '(max-width: 680px)') return env.narrow;
    return false;
  },
  addEventListener() {},
  removeEventListener() {},
});
const landscape = () => env.orientation.startsWith('landscape');
Object.defineProperty(window.screen, 'width', { configurable: true, get: () => (landscape() ? 915 : 412) });
Object.defineProperty(window.screen, 'height', { configurable: true, get: () => (landscape() ? 412 : 915) });
Object.defineProperty(window.screen, 'orientation', { configurable: true, get: () => ({ type: env.orientation }) });
Object.defineProperty(window, 'innerWidth', { configurable: true, get: () => (landscape() ? 915 : 412) });
// Android shrinks the layout with the keyboard (interactive-widget=resizes-content).
Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => env.visualHeight });
const visualViewport = new window.EventTarget();
Object.defineProperty(visualViewport, 'height', { get: () => env.visualHeight });
Object.defineProperty(window, 'visualViewport', { configurable: true, value: visualViewport });

const settingsUi = await import('./composer-settings-ui.js');
const ui = await import('./phone-landscape-ui.js');
const store = await import('./store.js');

const el = (id) => document.getElementById(id);
const body = () => document.body;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const typing = () => body().classList.contains('phone-typing');
const press = (node) => {
  const event = new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 });
  node.dispatchEvent(event);
  return event;
};

async function keyboard(up) {
  env.visualHeight = up ? 192 : 412;
  visualViewport.dispatchEvent(new window.Event('resize'));
  await flush();
}

settingsUi.initComposerSettings({ isSharedReaderMode: () => false, showContext: () => {} });
ui.initPhoneLandscape({ isSharedReaderMode: () => false });

test.beforeEach(async () => {
  settingsUi.closeComposerSettings();
  el('msg-input').blur();
  await keyboard(false);
  env.orientation = 'landscape-primary';
  env.coarse = true;
  el('background-tasks-panel').hidden = true;
  el('background-tasks-chip').hidden = true;
  el('task-console-modal').setAttribute('aria-hidden', 'true');
  body().classList.remove('shared-reader-mode', 'sidebar-collapsed');
  ui.syncPhoneTyping();
  await flush();
});

test('the floating buttons are in the composer area, hidden outside typing mode', () => {
  assert.ok(el('input-area').contains(el('composer-floats')));
  assert.ok(el('composer-floats').contains(el('composer-float-settings')));
  assert.ok(el('composer-floats').contains(el('background-tasks-float')));
  assert.equal(document.documentElement.hasAttribute('data-phone-landscape'), true);
  assert.equal(typing(), false);
  assert.equal(el('composer-float-settings').hidden, true);
  assert.equal(el('background-tasks-float').hidden, true);
});

test('typing mode comes with the keyboard and goes with it', async () => {
  el('msg-input').focus();
  await flush();
  assert.equal(typing(), false, 'focused, the keyboard not up yet');
  await keyboard(true);
  assert.equal(typing(), true);
  assert.equal(el('composer-float-settings').hidden, false);
  // Android's back key hides the keyboard and leaves the focus.
  await keyboard(false);
  assert.equal(typing(), false);
  await keyboard(true);
  assert.equal(typing(), true);
  el('msg-input').blur();
  await flush();
  assert.equal(typing(), false);
});

test('no typing mode in portrait, on a desktop, or for a shared reader', async () => {
  env.orientation = 'portrait-primary';
  el('msg-input').focus();
  await keyboard(true);
  assert.equal(document.documentElement.hasAttribute('data-phone-landscape'), false);
  assert.equal(typing(), false);
  env.orientation = 'landscape-primary';
  env.coarse = false;
  ui.syncPhoneTyping();
  assert.equal(typing(), false);
  env.coarse = true;
  body().classList.add('shared-reader-mode');
  ui.syncPhoneTyping();
  assert.equal(typing(), false);
  body().classList.remove('shared-reader-mode');
  ui.syncPhoneTyping();
  assert.equal(typing(), true);
});

test('the floating ⚙ opens the panel and the message box keeps the focus', async () => {
  el('msg-input').focus();
  await keyboard(true);
  const gear = el('composer-float-settings');
  const down = press(gear);
  assert.equal(down.defaultPrevented, true, 'the press does not take the focus');
  gear.click();
  await flush();
  assert.equal(settingsUi.isComposerSettingsOpen(), true);
  assert.equal(el('composer-settings').hidden, false);
  assert.equal(document.activeElement, el('msg-input'));
  assert.equal(gear.getAttribute('aria-expanded'), 'true');
  // A second tap closes it; the press on the button is no outside press.
  press(gear);
  gear.click();
  await flush();
  assert.equal(settingsUi.isComposerSettingsOpen(), false);
  assert.equal(gear.getAttribute('aria-expanded'), 'false');
});

test('typing mode holds while the panel it opened is open, then ends', async () => {
  el('msg-input').focus();
  await keyboard(true);
  el('composer-float-settings').click();
  await flush();
  // A select in the panel takes the focus; the keyboard goes down.
  el('mode-select').focus();
  await keyboard(false);
  assert.equal(typing(), true, 'the panel stays where it opened');
  settingsUi.closeComposerSettings();
  await flush();
  assert.equal(typing(), false);
});

test('the 🤖 shows only while the task panel would, and opens it as an overlay', async () => {
  el('msg-input').focus();
  await keyboard(true);
  const robot = el('background-tasks-float');
  assert.equal(robot.hidden, true, 'no tasks, no 🤖');
  el('background-tasks-summary').textContent = tEn('bots.panel.running', { count: 2 });
  el('background-tasks-panel').hidden = false;
  await flush();
  assert.equal(robot.hidden, false);
  assert.equal(robot.getAttribute('aria-label'), tEn('bots.panel.chipLabel', { summary: tEn('bots.panel.running', { count: 2 }) }));
  assert.equal(press(robot).defaultPrevented, true);
  robot.click();
  assert.equal(body().classList.contains('tasks-overlay-open'), true);
  assert.equal(robot.getAttribute('aria-expanded'), 'true');
  // A press inside the overlay keeps it and the focus.
  assert.equal(press(el('background-tasks-summary')).defaultPrevented, true);
  assert.equal(body().classList.contains('tasks-overlay-open'), true);
  // A second tap hides it.
  press(robot);
  robot.click();
  assert.equal(body().classList.contains('tasks-overlay-open'), false);
  // A press elsewhere hides it too.
  robot.click();
  assert.equal(body().classList.contains('tasks-overlay-open'), true);
  press(el('messages'));
  assert.equal(body().classList.contains('tasks-overlay-open'), false);
  // The panel going hides the 🤖 and the overlay.
  robot.click();
  el('background-tasks-panel').hidden = true;
  await flush();
  assert.equal(robot.hidden, true);
  assert.equal(body().classList.contains('tasks-overlay-open'), false);
});

test('the keyboard going down brings the task line and the label row back', async () => {
  el('background-tasks-panel').hidden = false;
  el('msg-input').focus();
  await keyboard(true);
  el('background-tasks-float').click();
  assert.equal(body().classList.contains('tasks-overlay-open'), true);
  await keyboard(false);
  assert.equal(typing(), false, 'the overlay does not hold typing mode');
  assert.equal(body().classList.contains('tasks-overlay-open'), false);
  assert.equal(el('background-tasks-float').hidden, true);
  assert.equal(el('composer-float-settings').hidden, true);
});

const overlayOpen = () => body().classList.contains('tasks-overlay-open');

function showTaskPanel() {
  el('background-tasks-summary').textContent = `${tEn('bots.panel.running', { count: 1 })} · ${tEn('bots.panel.previews', { count: 2 })}`;
  el('background-tasks-panel').hidden = false;
  el('background-tasks-chip').hidden = false;
}

test('the task chip sits in the label row after the settings label', () => {
  const chip = el('background-tasks-chip');
  assert.equal(chip.parentElement, el('composer-label-row'));
  assert.equal(chip.previousElementSibling, el('composer-settings-label'));
  assert.equal(chip.getAttribute('aria-controls'), 'background-tasks-panel');
  assert.match(indexHtml, /<button id="background-tasks-chip"[^>]* hidden><\/button>/, 'hidden until there are tasks');
  // The panel is no row of its own: the stylesheet shows it only in the overlay.
  const css = indexHtml.replace(/\s+/g, ' ');
  assert.match(css, /#background-tasks-panel \{ display: none;/);
  assert.match(css, /body\.tasks-overlay-open #background-tasks-panel:not\(\[hidden\]\) \{ display: block; position: absolute;/);
});

test('outside typing mode the chip opens the panel as a slide-up, unfolded', async () => {
  showTaskPanel();
  await flush();
  const chip = el('background-tasks-chip');
  const panel = el('background-tasks-panel');
  assert.equal(typing(), false);
  chip.click();
  assert.equal(overlayOpen(), true);
  assert.equal(panel.open, true, 'the overlay shows the rows');
  assert.equal(chip.getAttribute('aria-expanded'), 'true');
  assert.equal(press(chip).defaultPrevented, false, 'no focus hold outside typing mode');
  // A second tap closes it, and the panel folds again.
  chip.click();
  assert.equal(overlayOpen(), false);
  assert.equal(panel.open, false);
  assert.equal(chip.getAttribute('aria-expanded'), 'false');
});

test('the overlay closes on a press elsewhere, Esc, its summary and the panel going', async () => {
  showTaskPanel();
  await flush();
  const chip = el('background-tasks-chip');
  chip.click();
  press(el('background-tasks-list'));
  assert.equal(overlayOpen(), true, 'a press inside keeps it');
  press(el('messages'));
  assert.equal(overlayOpen(), false);

  chip.click();
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(overlayOpen(), false);

  chip.click();
  const summaryClick = new window.MouseEvent('click', { bubbles: true, cancelable: true });
  el('background-tasks-summary').dispatchEvent(summaryClick);
  assert.equal(summaryClick.defaultPrevented, true, 'the summary does not fold the panel inside the overlay');
  assert.equal(overlayOpen(), false);

  chip.click();
  el('background-tasks-panel').hidden = true;
  await flush();
  assert.equal(overlayOpen(), false);
  assert.equal(chip.getAttribute('aria-expanded'), 'false');
  // No panel, no overlay.
  chip.click();
  assert.equal(overlayOpen(), false);
});

test('a console opened from a row keeps the overlay, and takes the Esc', async () => {
  showTaskPanel();
  await flush();
  el('background-tasks-chip').click();
  const consoleModal = el('task-console-modal');
  consoleModal.setAttribute('aria-hidden', 'false');
  press(consoleModal);
  assert.equal(overlayOpen(), true);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(overlayOpen(), true, 'the console closes first');
  consoleModal.setAttribute('aria-hidden', 'true');
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(overlayOpen(), false);
});

test('the 🤖 and the chip open the same overlay', async () => {
  showTaskPanel();
  el('background-tasks-chip').click();
  assert.equal(overlayOpen(), true);
  el('msg-input').focus();
  await keyboard(true);
  assert.equal(typing(), true);
  assert.equal(el('background-tasks-float').getAttribute('aria-expanded'), 'true', 'one overlay, both buttons say so');
  el('background-tasks-float').click();
  assert.equal(overlayOpen(), false);
  assert.equal(el('background-tasks-chip').getAttribute('aria-expanded'), 'false');
});

test('a shared reader gets no overlay', async () => {
  showTaskPanel();
  body().classList.add('shared-reader-mode');
  el('background-tasks-chip').click();
  assert.equal(overlayOpen(), false);
  body().classList.remove('shared-reader-mode');
});

test('a phone on its side focuses no message box on a pick; its list collapses after one', () => {
  assert.equal(store.isPhoneComposerViewport(), true);
  assert.equal(store.collapseSidebarAfterListPick(), true);
  assert.equal(body().classList.contains('sidebar-collapsed'), true);
  // Already collapsed: nothing to do.
  assert.equal(store.collapseSidebarAfterListPick(), false);
  body().classList.remove('sidebar-collapsed');
  // A desktop keeps both: the focus and the list.
  env.coarse = false;
  ui.syncPhoneTyping();
  assert.equal(store.isPhoneComposerViewport(), false);
  assert.equal(store.collapseSidebarAfterListPick(), false);
  assert.equal(body().classList.contains('sidebar-collapsed'), false);
  // A narrow phone's list is the overlay openConversation closes.
  env.coarse = true;
  env.narrow = true;
  ui.syncPhoneTyping();
  assert.equal(store.isPhoneComposerViewport(), true);
  assert.equal(store.collapseSidebarAfterListPick(), false);
  env.narrow = false;
});
