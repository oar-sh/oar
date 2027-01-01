import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import { tEn } from './i18n-test-helper.mjs';

// The sidebar's head takes its form from the docked list's own width: W (all
// words) where W's row fits, else S (+ New) where S's row fits, else I (the
// icons); a phone is I. The list goes down to I's row; a drag catches near
// W's and S's widths and holds there a little past the catch; a list a drag
// caught on one of them stays on it as that row changes, on a reload too.
// The real index.html and store.js; the boxes are faked: a word 8 px a
// letter, an icon-only button 44 px (New's border, as jsdom computes it, adds
// 32), and ⬇ (shown while the app can be installed) as wide as an 8-letter
// word's button, 44 px in I. With the Inbox count at "3": W 398, S 358, I 204;
// each digit adds 8 px to W and S, and the count adds 8 px more (empty: W
// 382, S 342). The badge says when the count is in (data-loaded), as the
// Inbox sets it.
const read = (relative) => readFile(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const dom = new JSDOM(await read('../index.html'), { url: 'http://localhost/' });
for (const name of ['document', 'Element', 'HTMLElement', 'Node', 'getComputedStyle', 'localStorage', 'sessionStorage']) {
  globalThis[name] = dom.window[name];
}
globalThis.window = dom.window;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
window.matchMedia = (query) => ({
  matches: /max-width: 680px/.test(query) && window.innerWidth <= 680,
  addEventListener() {}, removeEventListener() {},
});
// The observers store.js starts, with what each watches.
const observers = [];
globalThis.ResizeObserver = class {
  constructor(callback) { this.callback = callback; this.targets = []; observers.push(this); }
  observe(node) { this.targets.push(node.id); }
};

// The font scale: words, the dot and the icons grow with it.
let scale = 1;
const LETTER = 8;
const header = document.querySelector('#sidebar .sidebar-header');
const form = () => (header.classList.contains('head-icons-only') ? 'I' : header.classList.contains('head-short') ? 'S' : 'W');
function fakeWidth(node) {
  if (node.id === 'cli-dot') return 12 * scale;
  if (node.id === 'install-btn') return form() === 'I' ? Math.max(44, 44 * scale) : 16 + 18 + 8 * LETTER * scale;
  if (!['status-btn', 'inbox-btn'].includes(node.id)) return 0;
  if (form() === 'I') return 44 * scale;
  const count = node.querySelector('.inbox-count')?.textContent.length || 0;
  const letters = node.querySelector('.head-word').textContent.length + count;
  return 16 + 18 + letters * LETTER * scale + (count ? 8 : 0);
}
const box = (width) => ({ x: 0, y: 0, left: 0, top: 0, right: width, bottom: 28, width, height: 28 });
window.Element.prototype.getBoundingClientRect = function () { return box(fakeWidth(this)); };
const NEW_SHORT = tEn('shell.sidebar.newChatShort');
const NEW_LABEL = { W: `${NEW_SHORT} ${tEn('shell.sidebar.newChatWide')}`, S: NEW_SHORT, I: tEn('shell.sidebar.newChatPhone') };
window.Range.prototype.getBoundingClientRect = function () {
  const label = this.startContainer?.id === 'new-conv-btn' ? NEW_LABEL[form()] : '';
  return box(label.length * LETTER * scale);
};

// Not installed yet: ⬇ shows, as pwa-install.js shows it.
document.getElementById('install-btn').style.display = 'inline-flex';
const store = await import('./store.js');
const badge = document.getElementById('inbox-count');
badge.textContent = '3';
badge.toggleAttribute('data-loaded', true);
store.initSidebarLayout();
const headObserver = observers.find((observer) => observer.targets.includes('inbox-count'));

const listPx = () => Number.parseFloat(document.documentElement.style.getPropertyValue('--sidebar-width'));
const state = () => ({ form: form(), list: listPx() });
function windowWidth(width) {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
  window.dispatchEvent(new window.Event('resize'));
}
// Where the list's share of the window is stored (jsdom's window is landscape),
// and the edge a drag caught it on.
const KEY = 'copilot_sidebar_width_pct_landscape';
const EDGE = 'copilot_sidebar_width_edge_landscape';
// A list this wide, as an older build or an earlier drag stored it, no edge.
function stored(percent) {
  if (percent === null) localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, String(percent));
  for (const key of ['copilot_sidebar_width_pct_portrait', EDGE, 'copilot_sidebar_width_edge_portrait']) localStorage.removeItem(key);
  store.syncSidebarLayoutState();
}
const listAt = (px) => stored((px / window.innerWidth) * 100);
// The resizes a browser reports after a switch of form (or a new count).
function observed() {
  headObserver.callback([]);
}
// One drag: the handle moves through each x in turn; the list and form after each step.
function drag(fromX, ...xs) {
  const steps = [];
  document.getElementById('sidebar-resizer').dispatchEvent(new window.MouseEvent('pointerdown', { button: 0, clientX: fromX, bubbles: true }));
  for (const x of xs) {
    window.dispatchEvent(new window.MouseEvent('pointermove', { clientX: x }));
    steps.push(`${listPx()}:${form()}`);
  }
  window.dispatchEvent(new window.MouseEvent('pointerup', {}));
  return steps;
}

// jsdom leaves calc() unresolved: at 1.5 the test gives the head's padding
// (10 px a side) and New's min-width outside I and S (80 px), scaled, as a
// browser would. Then W 554, S 494, I 318.
const scaled = document.head.appendChild(document.createElement('style'));
function fontScale(value) {
  scale = value;
  header.style.padding = value === 1 ? '' : `0 ${10 * value}px`;
  scaled.textContent = value === 1 ? '' : `#new-conv-btn { min-width: ${80 * value}px; }`;
  window.dispatchEvent(new window.Event('oar:font-scale-change'));
}

test('the form at each edge: W from its own width, S below it, I below S, nothing under I', () => {
  windowWidth(1280);
  const at = (px) => { listAt(px); return state(); };
  assert.deepEqual(at(640), { form: 'W', list: 640 });
  assert.deepEqual(at(398), { form: 'W', list: 398 });
  assert.deepEqual(at(397), { form: 'S', list: 397 });
  assert.deepEqual(at(358), { form: 'S', list: 358 });
  assert.deepEqual(at(357), { form: 'I', list: 357 });
  assert.deepEqual(at(204), { form: 'I', list: 204 });
  assert.deepEqual(at(150), { form: 'I', list: 204 }, 'the minimum is I\'s row');
  assert.deepEqual(at(800), { form: 'W', list: 640 }, 'half the window at most');
});

test('at the largest font the edges move with the type: measured again on the change', () => {
  windowWidth(1280);
  listAt(500);
  assert.equal(form(), 'W');
  fontScale(1.5);
  assert.deepEqual(state(), { form: 'S', list: 500 }, 'W now needs 554');
  const at = (px) => { listAt(px); return state(); };
  assert.deepEqual(at(554), { form: 'W', list: 554 });
  assert.deepEqual(at(553), { form: 'S', list: 553 });
  assert.deepEqual(at(494), { form: 'S', list: 494 });
  assert.deepEqual(at(493), { form: 'I', list: 493 });
  assert.deepEqual(at(100), { form: 'I', list: 318 });
  windowWidth(700);
  assert.deepEqual(at(100), { form: 'I', list: 318 });
  fontScale(1);
  windowWidth(1280);
  assert.deepEqual(at(100), { form: 'I', list: 204 });
});

test('a drag catches within 10 px of W\'s and S\'s widths, both ways, and lets go 14 px past them', () => {
  windowWidth(1280);
  listAt(300);
  assert.deepEqual(
    drag(300, 380, 389, 395, 407, 413, 405, 390, 383, 366, 350, 343, 300),
    ['380:S', '398:W', '398:W', '398:W', '413:W', '398:W', '398:W', '383:S', '358:S', '358:S', '343:I', '300:I'],
  );
  assert.deepEqual(drag(300, 0), ['204:I'], 'no catch at the minimum');
  // A stored width never snaps: only a drag catches.
  listAt(395);
  assert.deepEqual(state(), { form: 'S', list: 395 });
});

test('a hand resting at the border of the catch holds the list: caught, it stays caught; let go, it stays free', () => {
  windowWidth(1280);
  listAt(300);
  assert.deepEqual(
    drag(300, 387, 388.5, 387.9, 388.6, 387.5, 383.9, 389, 411.9, 413, 409, 407.5, 408.4, 415),
    ['387:S', '398:W', '398:W', '398:W', '398:W', '384:S', '398:W', '398:W', '413:W', '409:W', '398:W', '398:W', '415:W'],
  );
  listAt(300);
  assert.deepEqual(
    drag(300, 347, 348.5, 347.9, 348.6, 343.9, 367.9, 371, 372.5),
    ['347:I', '358:S', '358:S', '358:S', '344:I', '358:S', '358:S', '372:S'],
    'S\'s catch the same',
  );
});

test('a width dragged narrow to S or I opens there again: a reload keeps it and what is stored', () => {
  windowWidth(1280);
  for (const [px, form] of [[380, 'S'], [300, 'I']]) {
    listAt(px);
    assert.deepEqual(drag(px, px), [`${px}:${form}`]);
    const kept = localStorage.getItem(KEY);
    for (let reload = 0; reload < 2; reload += 1) {
      // The forms measured afresh, as on a page load.
      windowWidth(1280);
      observed();
      assert.deepEqual(state(), { form, list: px }, `${px} px, reload ${reload}`);
      assert.equal(localStorage.getItem(KEY), kept, `${px} px, reload ${reload}: stored as it was`);
    }
  }
  stored(null);
});

test('a width this version stored loads within I\'s row and half the window; none stored: W\'s', () => {
  windowWidth(1280);
  stored(5);
  assert.deepEqual(state(), { form: 'I', list: 204 });
  stored(70);
  assert.deepEqual(state(), { form: 'W', list: 640 });
  stored(29);
  assert.deepEqual(state(), { form: 'S', list: 371 });
  stored(null);
  assert.deepEqual(state(), { form: 'W', list: 398 });
  stored('');
  assert.deepEqual(state(), { form: 'W', list: 398 });
});

test('a narrower window clamps the list to I\'s row and the form follows; wider again, the stored share', () => {
  windowWidth(1280);
  stored(50);
  assert.deepEqual(state(), { form: 'W', list: 640 });
  windowWidth(760);
  assert.deepEqual(state(), { form: 'S', list: 380 });
  windowWidth(700);
  assert.deepEqual(state(), { form: 'I', list: 350 });
  windowWidth(1280);
  assert.deepEqual(state(), { form: 'W', list: 640 });
  stored(16);
  assert.deepEqual(state(), { form: 'I', list: 205 });
  windowWidth(900);
  assert.deepEqual(state(), { form: 'I', list: 204 }, 'clamped to I\'s row');
});

// At 1.75 (a font past the largest, so the fake's I outgrows the narrowest
// docked half): I's row is 365 px.
test('a font so large that even I\'s row outgrows half the window: the list is I\'s row, a drag either way holds it, one form', () => {
  windowWidth(1280);
  fontScale(1.75);
  for (const width of [681, 720]) {
    windowWidth(width);
    stored(null);
    assert.deepEqual(state(), { form: 'I', list: 365 }, `${width} px, half of it ${width / 2}`);
    assert.deepEqual(drag(365, 100), ['365:I'], `${width} px: not narrower than I's row`);
    assert.deepEqual(drag(365, 600), ['365:I'], `${width} px: nor wider, past half the window`);
  }
  fontScale(1);
  windowWidth(1280);
  stored(null);
});

test('a phone is I whatever the width, its list as before', () => {
  fontScale(0.5);
  windowWidth(680);
  stored(50);
  assert.deepEqual(state(), { form: 'I', list: 340 }, 'W would fit 340 here (it needs 282)');
  fontScale(1.5);
  windowWidth(400);
  assert.deepEqual(state(), { form: 'I', list: 200 }, 'half the window, though I\'s row needs 318');
  fontScale(1);
  windowWidth(1280);
});

test('no feedback: a switch of form never feeds the next decision', () => {
  windowWidth(1280);
  for (const [px, expected] of [[398, 'W'], [397, 'S'], [358, 'S'], [357, 'I']]) {
    listAt(px);
    for (let i = 0; i < 3; i += 1) {
      observed();
      store.syncSidebarLayoutState();
      assert.deepEqual(state(), { form: expected, list: px }, `${px} px, pass ${i}`);
    }
  }
});

// The Inbox count, as it changes, and the head after each: two resizes, as a browser reports them.
function counts(...values) {
  return values.map((count) => {
    badge.textContent = count;
    observed();
    observed();
    return `${count}:${listPx()}:${form()}`;
  });
}

// A page load with the count at that: the badge is empty on the first pass
// (the Inbox answers later), then it fills. The head after each.
function reload(count) {
  badge.textContent = '';
  badge.toggleAttribute('data-loaded', false);
  windowWidth(window.innerWidth);
  const first = `${listPx()}:${form()}`;
  badge.textContent = count;
  badge.toggleAttribute('data-loaded', true);
  observed();
  return [first, `${count}:${listPx()}:${form()}`];
}

test('a list on W\'s caught width keeps W as the count grows (9, 10, 100) and goes back with it; nothing stored changes', () => {
  windowWidth(1280);
  badge.textContent = '9';
  observed();
  listAt(300);
  assert.deepEqual(drag(300, 392), ['398:W'], 'caught on W\'s edge');
  const kept = localStorage.getItem(KEY);
  assert.equal(localStorage.getItem(EDGE), 'W');
  // W's row is 8 px wider a digit.
  assert.deepEqual(counts('9', '10', '10', '100', '10', '9'), ['9:398:W', '10:406:W', '10:406:W', '100:414:W', '10:406:W', '9:398:W']);
  assert.equal(localStorage.getItem(KEY), kept);
  assert.equal(localStorage.getItem(EDGE), 'W');
  badge.textContent = '3';
  observed();
});

test('caught on W\'s or S\'s edge, a reload with another count (the badge empty at first) keeps that form', () => {
  windowWidth(1280);
  badge.textContent = '9';
  observed();
  listAt(300);
  assert.deepEqual(drag(300, 392), ['398:W'], 'caught on W\'s edge at "9"');
  const kept = localStorage.getItem(KEY);
  assert.deepEqual(reload('10'), ['398:W', '10:406:W']);
  assert.deepEqual(reload('100'), ['398:W', '100:414:W']);
  assert.deepEqual(reload('9'), ['398:W', '9:398:W']);
  assert.equal(localStorage.getItem(KEY), kept, 'the width as the drag stored it');
  assert.equal(localStorage.getItem(EDGE), 'W');

  badge.textContent = '10';
  observed();
  listAt(300);
  assert.deepEqual(drag(300, 400), ['406:W'], 'caught on W\'s edge at "10"');
  assert.deepEqual(reload('3'), ['406:W', '3:398:W'], 'back on W\'s edge, not left at 406');

  badge.textContent = '9';
  observed();
  listAt(300);
  assert.deepEqual(drag(300, 352), ['358:S'], 'caught on S\'s edge at "9"');
  assert.deepEqual(reload('10'), ['358:S', '10:366:S']);
  assert.deepEqual(reload('100'), ['358:S', '100:374:S']);
  assert.equal(localStorage.getItem(EDGE), 'S');
  badge.textContent = '3';
  observed();
  stored(null);
});

test('until the Inbox count is in, a caught list only widens: a reload never narrows it on the way to its edge', () => {
  windowWidth(1280);
  badge.textContent = '10';
  observed();
  listAt(300);
  assert.deepEqual(drag(300, 400), ['406:W'], 'caught on W\'s edge at "10"');
  // The page again: the badge empty, the count not in yet.
  badge.textContent = '';
  badge.toggleAttribute('data-loaded', false);
  windowWidth(1280);
  assert.deepEqual(state(), { form: 'W', list: 406 }, 'not W\'s row without the count (382)');
  observed();
  store.syncSidebarLayoutState();
  assert.deepEqual(state(), { form: 'W', list: 406 }, 'nor on a later pass');
  badge.textContent = '100';
  badge.toggleAttribute('data-loaded', true);
  observed();
  assert.deepEqual(state(), { form: 'W', list: 414 }, 'the count in: on W\'s edge');
  badge.textContent = '3';
  observed();
  assert.deepEqual(state(), { form: 'W', list: 398 }, 'and down with it');
  assert.equal(localStorage.getItem(EDGE), 'W');
  stored(null);
});

test('no edge stored: a width on W\'s edge stays where it is, as the count changes and on a reload', () => {
  windowWidth(1280);
  badge.textContent = '9';
  observed();
  listAt(398);
  const kept = localStorage.getItem(KEY);
  assert.deepEqual(counts('10', '9'), ['10:398:S', '9:398:W']);
  assert.deepEqual(reload('10'), ['398:W', '10:398:S']);
  assert.equal(localStorage.getItem(KEY), kept);
  assert.equal(localStorage.getItem(EDGE), null);
  badge.textContent = '3';
  observed();
});

test('a caught edge is let go by a drag elsewhere; more than 40 px off it, a load keeps the width as stored and the edge, the next resize lets the edge go', () => {
  windowWidth(1280);
  badge.textContent = '3';
  observed();
  listAt(300);
  assert.deepEqual(drag(300, 392), ['398:W']);
  assert.deepEqual(drag(398, 450), ['450:W'], 'a drag that ends free');
  assert.equal(localStorage.getItem(EDGE), null);
  assert.deepEqual(counts('10', '3'), ['10:450:W', '3:450:W']);

  assert.deepEqual(drag(450, 400), ['398:W']);
  assert.equal(localStorage.getItem(EDGE), 'W');
  // The width beside the edge, as if it were older: 40 px off W's still follows W.
  localStorage.setItem(KEY, String((438 / 1280) * 100));
  store.syncSidebarLayoutState();
  assert.deepEqual(state(), { form: 'W', list: 398 });
  assert.equal(localStorage.getItem(EDGE), 'W');
  localStorage.setItem(KEY, String((439 / 1280) * 100));
  store.syncSidebarLayoutState();
  assert.deepEqual(state(), { form: 'W', list: 439 }, '41 px off: the width as stored');
  assert.equal(localStorage.getItem(EDGE), 'W', 'a page still loading lets nothing go');
  windowWidth(1280);
  assert.deepEqual(state(), { form: 'W', list: 439 });
  assert.equal(localStorage.getItem(EDGE), null, 'a resize lets the edge go');
  localStorage.setItem(KEY, String((438 / 1280) * 100));
  store.syncSidebarLayoutState();
  assert.deepEqual(state(), { form: 'W', list: 438 }, 'for good');

  assert.deepEqual(drag(438, 400), ['398:W']);
  windowWidth(1000);
  assert.deepEqual(state(), { form: 'I', list: 311 }, 'a narrower window: the share as stored');
  assert.equal(localStorage.getItem(EDGE), null);
  windowWidth(1280);
  assert.deepEqual(counts('10', '3'), ['10:398:S', '3:398:W']);
  stored(null);
});

test('W past half the window as the count grows: the list stops at half, and follows W back down', () => {
  windowWidth(800);
  badge.textContent = '3';
  observed();
  listAt(300);
  assert.deepEqual(drag(300, 392), ['398:W'], 'half the window is 400');
  assert.deepEqual(counts('10', '100', '10', '3'), ['10:400:S', '100:400:S', '10:400:S', '3:398:W']);
  assert.deepEqual(reload('10'), ['398:W', '10:400:S']);
  assert.deepEqual(reload('3'), ['398:W', '3:398:W']);
  assert.equal(localStorage.getItem(EDGE), 'W');
  windowWidth(1280);
  stored(null);
});

test('S\'s caught width the same; a list dragged elsewhere never moves; none stored: W\'s, and nothing written', () => {
  windowWidth(1280);
  badge.textContent = '3';
  listAt(300);
  assert.deepEqual(drag(300, 352), ['358:S'], 'caught on S\'s edge');
  assert.deepEqual(counts('10', '3'), ['10:366:S', '3:358:S']);

  listAt(402);
  assert.deepEqual(counts('10', '100', '3'), ['10:402:S', '100:402:S', '3:402:W'], 'dragged elsewhere: the form follows the list');

  windowWidth(1280);
  stored(null);
  assert.deepEqual(counts('3', '10', '100', '3'), ['3:398:W', '10:406:W', '100:414:W', '3:398:W']);
  assert.equal(localStorage.getItem(KEY), null);

  // Only the other orientation's width: it is used, and nothing is written.
  localStorage.setItem('copilot_sidebar_width_pct_portrait', String((398 / 1280) * 100));
  store.syncSidebarLayoutState();
  assert.deepEqual(counts('10', '3'), ['10:398:S', '3:398:W']);
  assert.equal(localStorage.getItem(KEY), null);
  stored(null);
});

test('a width taken without a toggle comes at once, though an easing already runs; a toggle under way keeps easing until it ends', () => {
  windowWidth(1280);
  const sidebar = document.getElementById('sidebar');
  const seen = [];
  const style = sidebar.style;
  const real = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(style), 'transition') || null;
  Object.defineProperty(style, 'transition', {
    configurable: true,
    get() { return real ? real.get.call(style) : ''; },
    set(value) { seen.push(value); if (real) real.set.call(style, value); },
  });
  const eased = () => {
    const ended = new window.Event('transitionend');
    ended.propertyName = 'width';
    sidebar.dispatchEvent(ended);
  };
  store.toggleSidebar(true);
  eased();
  assert.equal(store.isSidebarOpen(), true);
  // The phone breakpoint crossed: the style flush already started its easing.
  sidebar.getAnimations = () => [{ transitionProperty: 'width', playState: 'running' }];
  try {
    seen.length = 0;
    store.syncSidebarLayoutState();
    assert.deepEqual(seen, ['none', ''], 'at once: no easing, then the sidebar\'s own transition back');

    seen.length = 0;
    store.toggleSidebar(false);
    store.syncSidebarLayoutState();
    assert.deepEqual(seen, [], 'shutting: the easing is left alone');
    eased();
    store.syncSidebarLayoutState();
    assert.deepEqual(seen, ['none', ''], 'shut: at once again');
  } finally {
    delete style.transition;
    delete sidebar.getAnimations;
    store.toggleSidebar(true);
    eased();
    stored(null);
  }
});

// The sidebar's inline transition, each value written to it, while `body` runs.
function watchTransition() {
  const style = document.getElementById('sidebar').style;
  const seen = [];
  const real = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(style), 'transition') || null;
  Object.defineProperty(style, 'transition', {
    configurable: true,
    get() { return real ? real.get.call(style) : ''; },
    set(value) { seen.push(value); if (real) real.set.call(style, value); },
  });
  // A pass of the layout with no toggle asked: it comes at once (`none`, then
  // the sidebar's own transition back), or it leaves a toggle's easing alone.
  const settles = () => {
    seen.length = 0;
    store.syncSidebarLayoutState();
    const what = seen.length === 0 ? 'eases' : seen.join(',') === 'none,' ? 'at once' : `wrote ${seen.join(',')}`;
    seen.length = 0;
    return what;
  };
  return { seen, settles, restore: () => { delete style.transition; } };
}
// The end of an easing, of one property, on the sidebar or a node in it.
function ended(propertyName, node = document.getElementById('sidebar')) {
  const event = new window.Event('transitionend', { bubbles: true });
  event.propertyName = propertyName;
  node.dispatchEvent(event);
}

test('no transitionend at all (reduced motion, an easing that never ends): the toggle is over after the 1 s fallback, and the next one eases again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  windowWidth(1280);
  const sidebar = document.getElementById('sidebar');
  const { seen, settles, restore } = watchTransition();
  try {
    assert.equal(store.isSidebarOpen(), true);
    assert.equal(settles(), 'at once', 'no toggle under way');
    store.toggleSidebar(false);
    assert.equal(store.isSidebarOpen(), false);
    assert.deepEqual(seen, [], 'the toggle writes no transition: the sidebar\'s own eases it');
    // Another property's end, or one inside the list, ends nothing.
    ended('opacity');
    ended('width', sidebar.querySelector('.sidebar-header'));
    t.mock.timers.tick(999);
    assert.equal(settles(), 'eases', 'under way until the fallback');
    t.mock.timers.tick(1);
    assert.equal(settles(), 'at once', 'the fallback ended it');
    assert.equal(sidebar.style.transition, '');

    store.toggleSidebar(true);
    assert.equal(store.isSidebarOpen(), true);
    assert.equal(settles(), 'eases', 'the next toggle eases');
    ended('width');
    assert.equal(settles(), 'at once');
    t.mock.timers.tick(1000);
    assert.equal(settles(), 'at once');
    assert.equal(sidebar.style.transition, '');
  } finally {
    restore();
  }
});

test('a fast double toggle: the second eases on its own, the first one\'s fallback gone; over at its end, no transition left inline', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  windowWidth(1280);
  const sidebar = document.getElementById('sidebar');
  const { seen, settles, restore } = watchTransition();
  try {
    store.toggleSidebar(false);
    t.mock.timers.tick(600);
    store.toggleSidebar(true);
    assert.equal(store.isSidebarOpen(), true);
    t.mock.timers.tick(600);
    assert.equal(settles(), 'eases', 'the first toggle\'s fallback (due at 1 s) does not end the second');
    ended('width');
    assert.equal(settles(), 'at once', 'over at the second one\'s end');
    assert.equal(sidebar.style.transition, '');

    // Three at once: one end is the end of all.
    store.toggleSidebar(false);
    store.toggleSidebar(true);
    store.toggleSidebar(false);
    assert.deepEqual(seen, [], 'no toggle writes a transition');
    assert.equal(store.isSidebarOpen(), false);
    ended('width');
    assert.equal(settles(), 'at once');
    t.mock.timers.tick(1000);
    assert.equal(settles(), 'at once', 'no fallback left to fire');
    assert.equal(sidebar.style.transition, '');
    assert.equal(localStorage.getItem('copilot_sidebar_collapsed_desktop'), '1');
  } finally {
    store.toggleSidebar(true);
    ended('width');
    restore();
  }
});

test('either side of the phone breakpoint (679 and 681 px): open, close and toggle ease; a resize across it with no toggle comes at once; a toggle under way keeps easing across it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sidebar = document.getElementById('sidebar');
  const overlay = document.getElementById('sidebar-overlay');
  const { seen, settles, restore } = watchTransition();
  // The list as each toggle leaves it: open, its class, the overlay, collapsed.
  const shown = () => [store.isSidebarOpen(), sidebar.classList.contains('open'), overlay.classList.contains('visible'), document.body.classList.contains('sidebar-collapsed')];
  try {
    windowWidth(679);
    assert.deepEqual(shown(), [false, false, false, false], 'the phone\'s list, shut');
    store.openSidebar();
    assert.deepEqual(shown(), [true, true, true, false]);
    assert.equal(settles(), 'eases', '679: open eases');
    ended('transform');
    assert.equal(settles(), 'at once', 'its slide over');
    store.closeSidebar();
    assert.deepEqual(shown(), [false, false, false, false]);
    assert.equal(settles(), 'eases', '679: close eases');
    ended('transform');
    store.toggleSidebar();
    assert.deepEqual(shown(), [true, true, true, false]);
    assert.equal(settles(), 'eases', '679: toggle eases');
    ended('transform');
    store.toggleSidebar();
    assert.deepEqual(shown(), [false, false, false, false]);
    ended('transform');
    store.closeSidebar();
    assert.equal(settles(), 'at once', 'a close of a shut list is no toggle');

    windowWidth(681);
    assert.deepEqual(shown(), [true, false, false, false], 'the docked list, open');
    store.toggleSidebar(false);
    assert.deepEqual(shown(), [false, false, false, true]);
    assert.equal(settles(), 'eases', '681: close eases');
    ended('width');
    store.openSidebar();
    assert.deepEqual(shown(), [true, false, false, false]);
    assert.equal(settles(), 'eases', '681: open eases');
    ended('width');
    store.toggleSidebar();
    assert.deepEqual(shown(), [false, false, false, true]);
    assert.equal(settles(), 'eases', '681: toggle eases');
    ended('width');
    store.toggleSidebar();
    ended('width');
    assert.equal(settles(), 'at once');

    // Across the breakpoint, no toggle: at once, both ways.
    windowWidth(679);
    assert.deepEqual(seen, ['none', ''], 'to 679 at once');
    seen.length = 0;
    windowWidth(681);
    assert.deepEqual(seen, ['none', ''], 'to 681 at once');

    // A toggle, then the window across before its easing ends: it keeps easing.
    seen.length = 0;
    store.toggleSidebar(false);
    windowWidth(679);
    assert.deepEqual(seen, [], 'the resize leaves the toggle\'s easing');
    assert.deepEqual(shown(), [false, false, false, false]);
    ended('width');
    assert.equal(settles(), 'at once');
    windowWidth(681);
    assert.deepEqual(seen, ['none', ''], 'back across, no toggle: at once');
    assert.deepEqual(shown(), [false, false, false, true], 'docked, collapsed as it was left');
  } finally {
    store.toggleSidebar(true);
    ended('width');
    restore();
    windowWidth(1280);
  }
});
