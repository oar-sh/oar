import test from 'node:test';
import assert from 'node:assert/strict';

const { tabStripFadeState, syncTabStripFade, revealTab, keepSelectedTabInView, sortTabsByLabel } = await import('./tab-strip-fade.mjs');

test('provider tabs sort A to Z by the label shown, case-insensitive; equal labels keep their order; the input stays', () => {
  const items = [{ id: 1, label: 'grok' }, { id: 2, label: 'Claude API' }, { id: 3, label: ' DeepSeek' }, { id: 4, label: 'claude' }, { id: 5, label: 'OpenAI' }, { id: 6, label: 'Claude' }];
  const sorted = sortTabsByLabel(items);
  assert.deepEqual(sorted.map((item) => item.id), [4, 6, 2, 3, 1, 5]);
  assert.deepEqual(items.map((item) => item.id), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(sortTabsByLabel(['b', 'A', 'c'], (item) => item), ['A', 'b', 'c']);
  assert.deepEqual(sortTabsByLabel(null), []);
});

test('the fade follows the scroll: right at the start, both between, left at the end, none when it fits', () => {
  assert.equal(tabStripFadeState({ scrollLeft: 0, scrollWidth: 300, clientWidth: 300 }), '');
  assert.equal(tabStripFadeState({ scrollLeft: 0, scrollWidth: 300.6, clientWidth: 300 }), '', 'a sub-pixel overflow fits');
  assert.equal(tabStripFadeState({ scrollLeft: 0, scrollWidth: 400, clientWidth: 300 }), 'right');
  assert.equal(tabStripFadeState({ scrollLeft: 50, scrollWidth: 400, clientWidth: 300 }), 'both');
  assert.equal(tabStripFadeState({ scrollLeft: 100, scrollWidth: 400, clientWidth: 300 }), 'left');
  assert.equal(tabStripFadeState({ scrollLeft: 99.4, scrollWidth: 400, clientWidth: 300 }), 'left', 'a zoomed end counts');
  assert.equal(tabStripFadeState({ scrollLeft: 0, scrollWidth: 0, clientWidth: 0 }), '', 'not laid out');
});

// A strip of tabs `widths` wide each, `gap` apart, `clientWidth` wide.
function fakeStrip({ clientWidth, widths, gap = 4, fade = 44 }) {
  const attributes = new Map();
  const lefts = [];
  let x = 0;
  for (const width of widths) {
    lefts.push(x);
    x += width + gap;
  }
  const strip = {
    clientWidth,
    clientLeft: 0,
    scrollWidth: x - gap,
    scrollLeft: 0,
    fade,
    getAttribute: (name) => (attributes.has(name) ? attributes.get(name) : null),
    setAttribute: (name, value) => attributes.set(name, String(value)),
    hasAttribute: (name) => attributes.has(name),
    removeAttribute: (name) => attributes.delete(name),
    getBoundingClientRect: () => ({ left: 0, width: clientWidth }),
    contains: (node) => tabs.includes(node),
  };
  const tabs = widths.map((width, index) => ({
    getBoundingClientRect: () => ({ left: lefts[index] - strip.scrollLeft, width }),
  }));
  return { strip, tabs };
}

test('a chosen tab is scrolled whole into view, clear of the fade; at an end the strip stops there', () => {
  globalThis.getComputedStyle = (element) => ({ scrollPaddingLeft: `${element.fade}px` });
  const { strip, tabs } = fakeStrip({ clientWidth: 300, widths: [80, 80, 80, 80, 80, 80] });
  // The last tab: to the end, and only the left edge fades.
  revealTab(strip, tabs[5]);
  assert.equal(strip.scrollLeft, strip.scrollWidth - strip.clientWidth);
  assert.equal(strip.getAttribute('data-fade'), 'left');
  // One in the middle, cut by the left fade: it moves right of it.
  revealTab(strip, tabs[2]);
  const box = tabs[2].getBoundingClientRect();
  assert.equal(box.left, 44);
  assert.equal(strip.getAttribute('data-fade'), 'both');
  // Already clear: nothing moves.
  const before = strip.scrollLeft;
  revealTab(strip, tabs[3]);
  assert.equal(strip.scrollLeft, before);
  // The first: back to the start.
  revealTab(strip, tabs[0]);
  assert.equal(strip.scrollLeft, 0);
  assert.equal(strip.getAttribute('data-fade'), 'right');
});

// A strip whose tabs can grow (a dot that comes or goes), one of them selected.
function growingStrip({ clientWidth, widths, selected, gap = 4, fade = 44 }) {
  const attributes = new Map();
  const sizes = [...widths];
  const leftOf = (index) => sizes.slice(0, index).reduce((sum, width) => sum + width + gap, 0);
  const tabs = sizes.map((_, index) => ({
    getBoundingClientRect: () => ({ left: leftOf(index) - strip.scrollLeft, width: sizes[index] }),
  }));
  const strip = {
    clientWidth,
    clientLeft: 0,
    get scrollWidth() { return Math.max(clientWidth, leftOf(sizes.length) - gap); },
    scrollLeft: 0,
    fade,
    getAttribute: (name) => (attributes.has(name) ? attributes.get(name) : null),
    setAttribute: (name, value) => attributes.set(name, String(value)),
    hasAttribute: (name) => attributes.has(name),
    removeAttribute: (name) => attributes.delete(name),
    getBoundingClientRect: () => ({ left: 0, width: clientWidth }),
    contains: (node) => tabs.includes(node),
    querySelector: (selector) => (selector === '[aria-selected="true"]' ? tabs[selected] ?? null : null),
  };
  const grow = (index, by) => () => { sizes[index] += by; return true; };
  return { strip, tabs, grow };
}

test('a tab that grows keeps the selected tab in view when it was, clear of the fade', () => {
  globalThis.getComputedStyle = (element) => ({ scrollPaddingLeft: `${element.fade}px` });
  // Six tabs, the fourth selected and shown just clear of the right fade.
  const { strip, tabs, grow } = growingStrip({ clientWidth: 300, widths: [60, 60, 60, 60, 60, 60], selected: 3 });
  revealTab(strip, tabs[3]);
  const shown = strip.scrollLeft;
  // A dot on the first tab: the selected one would slide under the fade.
  assert.equal(keepSelectedTabInView(strip, grow(0, 24)), true, 'answers what the change answers');
  const box = tabs[3].getBoundingClientRect();
  assert.ok(box.left >= 44 && box.left + box.width <= 300 - 44, JSON.stringify(box));
  assert.ok(strip.scrollLeft > shown, 'scrolled on by the dot');
  // A dot that goes: the selected tab is still clear, nothing jumps back.
  const after = strip.scrollLeft;
  keepSelectedTabInView(strip, grow(0, -24));
  const back = tabs[3].getBoundingClientRect();
  assert.ok(back.left >= 44 && back.left + back.width <= 300 - 44, JSON.stringify(back));
  assert.equal(strip.scrollLeft, after);
});

test('a strip the person scrolled away from the selected tab stays where it is', () => {
  globalThis.getComputedStyle = (element) => ({ scrollPaddingLeft: `${element.fade}px` });
  const { strip, grow } = growingStrip({ clientWidth: 300, widths: [60, 60, 60, 60, 60, 60, 60, 60], selected: 0 });
  strip.scrollLeft = 150;
  keepSelectedTabInView(strip, grow(5, 24));
  assert.equal(strip.scrollLeft, 150);
  assert.equal(strip.getAttribute('data-fade'), 'both', 'its fade is marked again');
});

test('a strip that fits does not move when a dot comes, nor when its tab then overflows nothing', () => {
  globalThis.getComputedStyle = (element) => ({ scrollPaddingLeft: `${element.fade}px` });
  const { strip, grow } = growingStrip({ clientWidth: 300, widths: [60, 60, 60], selected: 2 });
  keepSelectedTabInView(strip, grow(0, 24));
  assert.equal(strip.scrollLeft, 0);
  assert.equal(strip.hasAttribute('data-fade'), false);
  // Without a strip, the change still runs.
  let ran = false;
  assert.equal(keepSelectedTabInView(null, () => { ran = true; return 'x'; }), 'x');
  assert.equal(ran, true);
});

test('a strip that fits loses its mark', () => {
  const { strip } = fakeStrip({ clientWidth: 300, widths: [80, 80] });
  strip.setAttribute('data-fade', 'right');
  assert.equal(syncTabStripFade(strip), '');
  assert.equal(strip.hasAttribute('data-fade'), false);
});
