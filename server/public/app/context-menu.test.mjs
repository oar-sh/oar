import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { MENU_SEPARATOR, bindFilterReset, bindLongPress, closeContextMenu, filterResetHint, openContextMenu } from './context-menu.mjs';
import { tEn } from './i18n-test-helper.mjs';

const dom = new JSDOM('<!doctype html><body><div id="list"><div class="row" data-id="a">A</div><div class="row" data-id="b">B</div></div></body>', { url: 'http://localhost/' });
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
window.innerWidth = 400;
window.innerHeight = 800;

const menu = () => document.querySelector('.context-menu');
const items = () => [...document.querySelectorAll('.context-menu-item')].map((item) => item.textContent);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('a menu shows its entries, separators and danger items; a click runs the entry and closes it', async () => {
  const picked = [];
  openContextMenu(10, 20, [
    { id: 'open', label: 'Open', onSelect: () => picked.push('open') },
    MENU_SEPARATOR,
    { id: 'delete', label: 'Delete', danger: true, onSelect: () => picked.push('delete') }, // i18n-ignore: fixture data
    { id: 'stop', label: 'Stop', disabled: true, onSelect: () => picked.push('stop') }, // i18n-ignore: fixture data
  ]);
  assert.ok(menu());
  assert.deepEqual(items(), ['Open', 'Delete', 'Stop']); // i18n-ignore: fixture data
  assert.equal(document.querySelectorAll('.context-menu-sep').length, 1);
  assert.equal(document.querySelector('[data-menu-item="delete"]').classList.contains('context-menu-item-danger'), true);
  assert.equal(document.querySelector('[data-menu-item="stop"]').disabled, true);
  await tick();
  assert.equal(document.activeElement, document.querySelector('[data-menu-item="open"]'), 'the first entry has focus');

  document.querySelector('[data-menu-item="delete"]').click();
  assert.deepEqual(picked, ['delete']);
  assert.equal(menu(), null);
});

test('only one menu is open; Escape and a pointer-down outside close it, one inside does not', () => {
  openContextMenu(10, 20, [{ label: 'One', onSelect() {} }]);
  openContextMenu(30, 40, [{ label: 'Two', onSelect() {} }]);
  assert.deepEqual(items(), ['Two']);

  menu().dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true }));
  assert.ok(menu(), 'inside: stays');
  document.body.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true }));
  assert.equal(menu(), null, 'outside: closed');

  openContextMenu(10, 20, [{ label: 'Three', onSelect() {} }]);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(menu(), null);

  openContextMenu(10, 20, [{ label: 'Four', onSelect() {} }]);
  closeContextMenu();
  assert.equal(menu(), null);
});

test('a note is a line of text the arrow keys skip; Escape tells the opener', async () => {
  let escaped = 0;
  openContextMenu(10, 20, [
    { id: 'seen', label: 'Watched by <b>a session</b>', note: true },
    { id: 'go', label: 'Go there', onSelect() {} },
    { id: 'when', label: 'Scheduled · next 04:15', note: true },
  ], { onEscape: () => { escaped += 1; } });
  const note = document.querySelector('[data-menu-item="seen"]');
  assert.equal(note.tagName, 'DIV');
  assert.equal(note.className, 'context-menu-note');
  assert.equal(note.getAttribute('aria-disabled'), 'true');
  assert.equal(note.textContent, 'Watched by <b>a session</b>', 'text, not markup');
  assert.equal(note.querySelector('b'), null);
  await tick();
  assert.equal(document.activeElement, document.querySelector('[data-menu-item="go"]'), 'the first button has focus, not the note');
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  assert.equal(document.activeElement, document.querySelector('[data-menu-item="go"]'), 'the only button stays focused');
  assert.equal(escaped, 0);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(menu(), null);
  assert.equal(escaped, 1);
});

test('a menu of text lines only takes the focus itself and is named by them', async () => {
  const opener = document.createElement('button');
  document.body.append(opener);
  opener.focus();
  let escaped = 0;
  openContextMenu(10, 20, [
    { id: 'seen', label: 'Watched by 2 sessions: Moss garden, Tide tables', note: true },
    { id: 'when', label: 'Scheduled · next 04:15', note: true },
  ], { onEscape: () => { escaped += 1; opener.focus(); } });
  assert.equal(menu().getAttribute('tabindex'), '-1');
  assert.equal(menu().getAttribute('aria-label'), 'Watched by 2 sessions: Moss garden, Tide tables. Scheduled · next 04:15');
  await tick();
  assert.equal(document.activeElement, menu(), 'the menu has the focus, not the ⓘ');
  // The arrow keys have nothing to move to; Escape gives the focus back.
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  assert.equal(document.activeElement, menu());
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(menu(), null);
  assert.equal(escaped, 1);
  assert.equal(document.activeElement, opener);

  // A name from the opener wins; a menu with a button keeps no tabindex.
  openContextMenu(10, 20, [{ label: 'Only a line', note: true }], { label: 'Details of a row' });
  assert.equal(menu().getAttribute('aria-label'), 'Details of a row');
  closeContextMenu();
  openContextMenu(10, 20, [{ label: 'A line', note: true }, { label: 'Act', onSelect() {} }]);
  assert.equal(menu().hasAttribute('tabindex'), false);
  assert.equal(menu().hasAttribute('aria-label'), false);
  closeContextMenu();
  opener.remove();
});

test('a menu near the edge is kept on screen', () => {
  const node = openContextMenu(395, 795, [{ label: 'Edge', onSelect() {} }]);
  // JSDOM measures nothing, so the box is 0×0: the menu sits at the margin.
  assert.equal(node.style.left, '395px');
  assert.equal(node.style.top, '795px');
  closeContextMenu();
  const far = openContextMenu(5000, 5000, [{ label: 'Far', onSelect() {} }]);
  assert.equal(far.style.left, '396px');
  assert.equal(far.style.top, '796px');
  closeContextMenu();
});

test('a long press on a touch pointer fires after the delay unless the finger moves or lifts; a mouse never does', () => {
  const list = document.getElementById('list');
  const fired = [];
  const timers = [];
  bindLongPress(list, '.row', (row, x, y) => fired.push([row.dataset.id, x, y]), {
    setTimeoutImpl: (fn) => { timers.push(fn); return timers.length; },
    clearTimeoutImpl: (id) => { timers[id - 1] = null; },
  });
  const rowA = list.querySelector('[data-id="a"]');
  const press = (target, type, pointerType, x = 10, y = 10) => target.dispatchEvent(
    new window.PointerEvent(type, { bubbles: true, pointerType, clientX: x, clientY: y }),
  );

  press(rowA, 'pointerdown', 'touch', 12, 34);
  assert.equal(timers.filter(Boolean).length, 1);
  timers[0]();
  assert.deepEqual(fired, [['a', 12, 34]]);

  // Moved: cancelled. Lifted: cancelled.
  press(rowA, 'pointerdown', 'touch');
  press(rowA, 'pointermove', 'touch', 40, 10);
  assert.equal(timers.at(-1), null);
  press(rowA, 'pointerdown', 'touch');
  press(rowA, 'pointerup', 'touch');
  assert.equal(timers.at(-1), null);

  // A mouse pointer is left to the contextmenu event.
  const before = timers.length;
  press(rowA, 'pointerdown', 'mouse');
  assert.equal(timers.length, before);
  assert.deepEqual(fired, [['a', 12, 34]]);
});

test('a lifting long press opens on release without a move, offers a move as a drag, and swallows the release click', () => {
  const dom2 = new JSDOM('<!doctype html><body><div id="list"><div class="row" data-id="a">A</div></div></body>', { url: 'http://localhost/' });
  const win = dom2.window;
  const list = win.document.getElementById('list');
  const row = list.querySelector('.row');
  const log = [];
  const timers = [];
  let clock = 1000;
  let takeMoves = true;
  let liftable = true;
  bindLongPress(list, '.row', (target, x, y) => log.push(['menu', target.dataset.id, x, y]), {
    setTimeoutImpl: (fn) => { timers.push(fn); return timers.length; },
    clearTimeoutImpl: (id) => { timers[id - 1] = null; },
    now: () => clock,
    lift: {
      canLift: () => liftable,
      onLift: (target, x, y) => log.push(['lift', target.dataset.id, x, y]),
      onMove: (target, x, y, event) => { log.push(['move', target.dataset.id, x, y, event.clientY]); return takeMoves; },
      onEnd: (target) => log.push(['end', target.dataset.id]),
    },
  });
  const press = (type, x = 10, y = 10, pointerType = 'touch') => row.dispatchEvent(
    new win.PointerEvent(type, { bubbles: true, cancelable: true, pointerType, clientX: x, clientY: y }),
  );
  const clickRow = (detail = 1) => {
    const event = new win.MouseEvent('click', { bubbles: true, cancelable: true, detail });
    row.dispatchEvent(event);
    return event.defaultPrevented;
  };

  // Held, then released in place: lifted at the delay, the menu on release.
  press('pointerdown', 12, 34);
  timers.at(-1)();
  assert.deepEqual(log, [['lift', 'a', 12, 34]], 'nothing opens at the delay');
  press('pointermove', 15, 38);
  assert.equal(log.length, 1, 'a move inside the slop does nothing');
  press('pointerup', 15, 38);
  assert.deepEqual(log.slice(1), [['end', 'a'], ['menu', 'a', 12, 34]]);
  assert.equal(clickRow(0), false, 'a keyboard click is never swallowed');
  assert.equal(clickRow(), true, 'the click of that release is swallowed');
  assert.equal(clickRow(), false, 'only that one');
  // A new press right after the release is the user's: its click goes through.
  press('pointerdown', 12, 34);
  press('pointerup', 12, 34);
  assert.equal(clickRow(), false);
  press('pointerdown', 12, 34);
  timers.at(-1)();
  press('pointerup', 12, 34);
  press('pointerdown', 50, 50, 'mouse');
  assert.equal(clickRow(), false, 'a mouse press ends the guard too');
  clock += 1000;

  // Held, then moved: the move is offered, taken, and the release opens nothing.
  log.length = 0;
  press('pointerdown', 10, 10);
  timers.at(-1)();
  press('pointermove', 10, 40);
  assert.deepEqual(log, [['lift', 'a', 10, 10], ['move', 'a', 10, 10, 40]]);
  press('pointerup', 10, 40);
  assert.equal(log.length, 2, 'no menu, no end: the drag owns the gesture');
  assert.equal(clickRow(), false);

  // A move that is not taken (drag off) keeps the press lifted: the release opens the menu.
  log.length = 0;
  takeMoves = false;
  press('pointerdown', 10, 10);
  timers.at(-1)();
  press('pointermove', 10, 60);
  press('pointerup', 10, 60);
  assert.deepEqual(log.map(([kind]) => kind), ['lift', 'move', 'end', 'menu']);
  takeMoves = true;
  clock += 1000;

  // Moved before the delay: a scroll, nothing fires; a lift later is not owed.
  log.length = 0;
  press('pointerdown', 10, 10);
  press('pointermove', 10, 40);
  assert.equal(timers.at(-1), null, 'the timer is cancelled');
  press('pointerup', 10, 40);
  assert.deepEqual(log, []);
  assert.equal(clickRow(), false);

  // A cancel while lifted still opens the menu; a cancel before the delay does not.
  press('pointerdown', 10, 10);
  timers.at(-1)();
  press('pointercancel', 10, 10);
  assert.deepEqual(log.map(([kind]) => kind), ['lift', 'end', 'menu']);
  log.length = 0;
  press('pointerdown', 10, 10);
  press('pointercancel', 10, 10);
  assert.equal(timers.at(-1), null);
  assert.deepEqual(log, []);

  // A browser contextmenu during a touch press is swallowed; one without a press is not.
  press('pointerdown', 10, 10);
  const during = new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  let reached = false;
  list.addEventListener('contextmenu', () => { reached = true; });
  row.dispatchEvent(during);
  assert.equal(during.defaultPrevented, true);
  assert.equal(reached, false, 'the list\'s own handler does not see it');
  press('pointerup', 10, 10);
  const later = new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  row.dispatchEvent(later);
  assert.equal(reached, true);

  // A row that cannot lift keeps the plain long press: the menu at the delay, a move cancels it.
  log.length = 0;
  liftable = false;
  press('pointerdown', 12, 34);
  timers.at(-1)();
  assert.deepEqual(log, [['menu', 'a', 12, 34]]);
  press('pointerup', 12, 34);
  assert.deepEqual(log, [['menu', 'a', 12, 34]], 'nothing more on release');
  press('pointerdown', 10, 10);
  press('pointermove', 10, 40);
  assert.equal(timers.at(-1), null);
  liftable = true;

  // A page sent to the background ends a lifted press without a menu.
  log.length = 0;
  let hidden = false;
  Object.defineProperty(win.document, 'hidden', { configurable: true, get: () => hidden });
  press('pointerdown', 10, 10);
  timers.at(-1)();
  hidden = true;
  win.document.dispatchEvent(new win.Event('visibilitychange'));
  press('pointercancel', 10, 10);
  assert.deepEqual(log.map(([kind]) => kind), ['lift', 'end']);
  hidden = false;

  // A mouse is left to the real contextmenu.
  const before = timers.length;
  press('pointerdown', 10, 10, 'mouse');
  assert.equal(timers.length, before);
});

test('a filter button: a right click or Shift+Delete resets it; at its default nothing happens; the browser menu stays elsewhere', () => {
  const root = document.createElement('div');
  root.innerHTML = '<button class="funnel" data-filtered="1"><span class="count">3</span></button><button class="funnel plain"></button><button class="other"></button>';
  document.body.append(root);
  const resets = [];
  const unbind = bindFilterReset(root, '.funnel', {
    isDefault: (button) => button.dataset.filtered !== '1',
    reset: (button) => { resets.push(button); delete button.dataset.filtered; },
  });
  const [filtered, plain, other] = root.querySelectorAll('button');
  const rightClick = (node) => node.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  // On the badge inside the button: the button's filter goes back to its default.
  assert.equal(rightClick(filtered.querySelector('.count')), false, 'the browser menu is kept off');
  assert.deepEqual(resets, [filtered]);
  // Already at its default: no reset, and still no browser menu on it.
  assert.equal(rightClick(filtered), false);
  assert.equal(rightClick(plain), false);
  assert.equal(resets.length, 1);
  // Any other element keeps the browser's menu.
  assert.equal(rightClick(other), true);
  // Shift+Delete does the same; Delete alone does nothing.
  plain.dataset.filtered = '1';
  plain.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true })); // i18n-ignore: a KeyboardEvent key name
  assert.equal(resets.length, 1);
  assert.equal(plain.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Delete', shiftKey: true, bubbles: true, cancelable: true })), false); // i18n-ignore: a KeyboardEvent key name
  assert.deepEqual(resets, [filtered, plain]);
  unbind();
  filtered.dataset.filtered = '1';
  assert.equal(rightClick(filtered), true, 'unbound: the browser menu again');
  assert.equal(resets.length, 2);
  root.remove();
});

test('the reset hint follows a filter button tooltip, or stands alone', () => {
  const hint = tEn('common.filter.resetHint');
  assert.equal(filterResetHint('Filter'), `Filter · ${hint}`);
  assert.equal(filterResetHint(''), hint);
});
