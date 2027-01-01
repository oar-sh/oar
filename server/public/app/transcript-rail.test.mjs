import test from 'node:test';
import assert from 'node:assert/strict';
import { tEn } from './i18n-test-helper.mjs';

// store.js touches window, document and the storages at import time and on
// setCurrentConv; the same browser-global stub the other transcript suites
// install, plus the listeners the rail's watch registers.
const documentListeners = new Map();
globalThis.window = {
  location: { pathname: '/' },
  innerHeight: 0,
  addEventListener() {},
};
globalThis.document = {
  hidden: false,
  documentElement: { clientHeight: 0 },
  addEventListener(type, fn) { documentListeners.set(type, fn); },
  removeEventListener(type, fn) { if (documentListeners.get(type) === fn) documentListeners.delete(type); },
  getElementById() { return null; },
};
globalThis.sessionStorage = { getItem() { return ''; }, setItem() {} };
globalThis.localStorage = { getItem() { return ''; }, setItem() {}, removeItem() {} };

const {
  MAX_MINE_DOTS,
  MINE_PREVIEW_MAX,
  RAIL_ID,
  clipPreview,
  createRailRefreshScheduler,
  isOwnMessageRow,
  ownMessagePreview,
  planRailDots,
  syncSeparatorRail,
  unwatchTranscriptRail,
  watchTranscriptRail,
  watchedTranscriptElement,
} = await import('./transcript-rail.mjs');
const { setCurrentConv } = await import('./store.js');

// ─── A small node model ─────────────────────────────────────────────────────
// Children, classes, dataset, the two selectors the rail uses (`.class` on
// children, `#id` on children) and a log of layout reads and rail writes.

class FakeNode {
  constructor(doc, tag = 'div') {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.parentNode = null;
    this.childNodes = [];
    this.dataset = {};
    this.attributes = {};
    this.textContent = '';
    this.title = '';
    this.style = {};
    this.hidden = false;
    this.offsetTop = 0;
    this._classes = new Set();
    this.classList = {
      add: (...names) => names.forEach((name) => this._classes.add(name)),
      contains: (name) => this._classes.has(name),
    };
  }

  get children() { return this.childNodes.filter((node) => node.nodeType === 1); }

  set className(value) { this._classes = new Set(String(value || '').split(/\s+/).filter(Boolean)); }

  get className() { return [...this._classes].join(' '); }

  set innerHTML(value) { this.ownerDocument.innerHtmlWrites.push(String(value)); }

  setAttribute(name, value) { this.attributes[name] = String(value); }

  appendChild(node) {
    node.parentNode?.removeChildNode(node);
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }

  removeChildNode(node) {
    const index = this.childNodes.indexOf(node);
    if (index >= 0) this.childNodes.splice(index, 1);
    node.parentNode = null;
  }

  remove() { this.parentNode?.removeChildNode(this); }

  replaceChildren(...nodes) {
    for (const child of [...this.childNodes]) this.removeChildNode(child);
    for (const node of nodes) {
      if (node?.nodeType === 11) {
        for (const child of [...node.childNodes]) this.appendChild(child);
        continue;
      }
      this.appendChild(node);
    }
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }

  querySelectorAll(selector) {
    const raw = String(selector);
    if (raw.startsWith('#')) return this.childNodes.filter((node) => node.id === raw.slice(1));
    return this.childNodes.filter((node) => node._classes.has(raw.replace(/^\./, '')));
  }
}

function makeDoc() {
  const doc = { innerHtmlWrites: [] };
  doc.createElement = (tag) => new FakeNode(doc, tag);
  doc.createDocumentFragment = () => {
    const fragment = new FakeNode(doc, '#fragment');
    fragment.nodeType = 11;
    return fragment;
  };
  return doc;
}

function makeTranscript({ scrollHeight = 1000, clientHeight = 400, offsetTop = 60 } = {}) {
  const doc = makeDoc();
  const parent = new FakeNode(doc);
  const container = new FakeNode(doc);
  parent.appendChild(container);
  Object.assign(container, { scrollHeight, clientHeight, offsetTop });
  return { doc, parent, container };
}

// A row as createMessageNode builds it: the classes, the dataset and a
// bubble whose direct children are the rendered text and the bubble's own
// controls.
function addRow(container, {
  role = 'user',
  classes = [],
  kind = '',
  text = 'hello there',
  top = 0,
  chrome = [],
} = {}) {
  const doc = container.ownerDocument;
  const row = new FakeNode(doc);
  row.className = ['msg', role, ...classes].join(' ');
  if (kind) row.dataset.messageKind = kind;
  row.dataset.messageTextFingerprint = text.toLowerCase();
  row.offsetTop = top;
  const bubble = new FakeNode(doc);
  bubble.className = 'msg-bubble';
  for (const item of chrome) {
    const node = new FakeNode(doc, item.tag || 'div');
    if (item.className) node.className = item.className;
    node.textContent = item.text;
    bubble.appendChild(node);
  }
  const paragraph = new FakeNode(doc, 'p');
  paragraph.textContent = text;
  bubble.appendChild(paragraph);
  row.appendChild(bubble);
  container.appendChild(row);
  return row;
}

function addSeparator(container, { kind = 'day', label = tEn('tasks.day.today'), top = 0 } = {}) {
  const node = new FakeNode(container.ownerDocument);
  node.className = `transcript-separator is-${kind}`;
  node.dataset.separatorKind = kind;
  node.dataset.separatorLabel = label;
  node.offsetTop = top;
  container.appendChild(node);
  return node;
}

function railOf(parent) {
  return parent.querySelector(`#${RAIL_ID}`);
}

function dotsOf(parent) {
  return (railOf(parent)?.childNodes || []).map((dot) => ({
    kind: dot._classes.has('is-mine') ? 'mine' : (dot._classes.has('is-compact') ? 'compact' : 'day'),
    top: dot.style.top,
    title: dot.title,
  }));
}

// ─── Whose message a row is ─────────────────────────────────────────────────

test('only the person\'s own messages are marked', () => {
  const { container } = makeTranscript();
  const cases = [
    // A message from the composer, before and after the relay took it, and
    // a steered or queued one: the same plain user row.
    [{}, true, 'own message'],
    [{ classes: ['steered-into-turn'] }, true, 'steered message'],
    // A plan card's follow-up the person chose: no kind, no origin.
    [{ text: 'Go ahead with the plan.' }, true, 'plan card follow-up'],
    [{ classes: ['msg-from-remote-relay'] }, false, 'agent prompt (another relay or this one)'],
    [{ kind: 'relay-schedule' }, false, 'schedule firing set on the person\'s words'],
    [{ kind: 'relay-schedule', classes: ['msg-from-remote-relay'] }, false, 'schedule firing an agent set'],
    [{ kind: 'claude-usage-limit' }, false, 'usage-limit carry-on prompt'],
    [{ role: 'relay-event' }, false, 'relay event row'],
    [{ role: 'relay-event', classes: ['relay-restart-resume'] }, false, 'restart resume note'],
    [{ role: 'assistant' }, false, 'reply'],
    [{ role: 'assistant', kind: 'continuation' }, false, 'self-started continuation'],
  ];
  for (const [shape, expected, name] of cases) {
    assert.equal(isOwnMessageRow(addRow(container, shape)), expected, name);
  }
  assert.equal(isOwnMessageRow(null), false);
  assert.equal(isOwnMessageRow({ nodeType: 3 }), false);
});

test('own messages draw dark-green dots at their share of the scroll height', () => {
  const { parent, container } = makeTranscript({ scrollHeight: 1000 });
  addSeparator(container, { top: 0, label: tEn('tasks.day.today') });
  addRow(container, { text: 'first question', top: 40 });
  addRow(container, { role: 'assistant', text: 'an answer', top: 120 });
  addRow(container, { text: 'second question', top: 500 });
  addRow(container, { kind: 'relay-schedule', text: 'carry on', top: 700 });
  addRow(container, { classes: ['msg-from-remote-relay'], text: 'a note from an agent', top: 800 });

  assert.equal(syncSeparatorRail(container), 3);
  assert.deepEqual(dotsOf(parent), [
    { kind: 'day', top: '0%', title: tEn('tasks.day.today') },
    { kind: 'mine', top: '4%', title: 'first question' },
    { kind: 'mine', top: '50%', title: 'second question' },
  ]);
  assert.equal(railOf(parent).hidden, false);
  assert.equal(railOf(parent).attributes['aria-hidden'], 'true');
});

test('a day dot on the same spot as an own dot stays', () => {
  const plan = planRailDots({
    separators: [{ top: 300, kind: 'day', label: tEn('tasks.day.yesterday') }, { top: 300, kind: 'compact', label: tEn('tasks.compact.done') }],
    mine: [{ top: 300, title: 'same spot' }],
    scrollHeight: 1000,
    railHeight: 400,
  });
  assert.deepEqual(plan.map((dot) => [dot.kind, dot.top]), [['day', 30], ['compact', 30], ['mine', 30]]);
});

// ─── Titles ─────────────────────────────────────────────────────────────────

test('the title is plain text on one line, clipped to 60 characters', () => {
  const { doc, parent, container } = makeTranscript({ scrollHeight: 1000 });
  const long = `<b>bold</b> and\n\n  ${'word '.repeat(30)}`;
  addRow(container, {
    text: long,
    top: 100,
    chrome: [
      { className: 'msg-share-visibility', text: 'Pin Hide' },
      { className: 'msg-attachments', text: 'report.pdf' },
    ],
  });
  syncSeparatorRail(container);
  const [dot] = dotsOf(parent);
  assert.equal(dot.title.length, MINE_PREVIEW_MAX);
  assert.ok(dot.title.startsWith('<b>bold</b> and word word'), dot.title);
  assert.ok(dot.title.endsWith('…'));
  assert.ok(!/[\n\r]/.test(dot.title));
  assert.ok(!dot.title.includes(tEn('common.action.hide')) && !dot.title.includes('report.pdf'), 'the bubble\'s controls are not the message');
  assert.deepEqual(doc.innerHtmlWrites, [], 'no markup is written anywhere');
  assert.equal(clipPreview('  short \n text  '), 'short text');
});

test('a row without text is titled as a message of yours', () => {
  const { container } = makeTranscript();
  assert.equal(ownMessagePreview(addRow(container, { text: '' })), tEn('tasks.rail.yourMessage'));
});

test('a cached preview is renewed when the row\'s text changes, even to one of the same length', () => {
  const { container } = makeTranscript();
  const row = addRow(container, { text: 'draft one' });
  const paragraph = row.childNodes[0].childNodes.at(-1);
  const replace = (text) => {
    paragraph.textContent = text;
    row.dataset.messageTextFingerprint = text.toLowerCase();
  };
  assert.equal(ownMessagePreview(row), 'draft one');
  // Unchanged fingerprint: read from the cache, not from the row again.
  paragraph.textContent = 'not read again';
  assert.equal(ownMessagePreview(row), 'draft one');
  // Replaced in place with a text of the same length.
  replace('draft two');
  assert.equal(ownMessagePreview(row), 'draft two');
  replace('the message as the relay took it');
  assert.equal(ownMessagePreview(row), 'the message as the relay took it');
});

// ─── Merging and the cap ────────────────────────────────────────────────────

test('own dots closer than a few pixels merge, and the count is capped', () => {
  const close = planRailDots({
    mine: [{ top: 100, title: 'one' }, { top: 104, title: 'two' }, { top: 108, title: 'three' }, { top: 300, title: 'four' }],
    scrollHeight: 1000,
    railHeight: 400,
  });
  // 4 scroll px are 1.6 rail px: the first three fall within 4 rail px.
  assert.deepEqual(close.map((dot) => dot.title), ['one (+2)', 'four']);

  const many = Array.from({ length: 2000 }, (_, index) => ({ top: index * 50, title: `message number ${index} ${'x'.repeat(60)}` }));
  for (const railHeight of [300, 900, 4000]) {
    const dots = planRailDots({ mine: many, scrollHeight: 100_000, railHeight });
    assert.ok(dots.length <= MAX_MINE_DOTS, `${railHeight}: ${dots.length} dots`);
    assert.ok(dots.length > 50, `${railHeight}: still spread over the rail`);
    for (const dot of dots) assert.ok(dot.title.length <= MINE_PREVIEW_MAX, dot.title);
    assert.ok(dots.some((dot) => / \(\+\d+\)$/.test(dot.title)), 'merged dots say how many they hold');
  }
});

// ─── The rail's writes ──────────────────────────────────────────────────────

test('a refresh reads every offset before it writes anything', () => {
  const { parent, container } = makeTranscript({ scrollHeight: 1000 });
  addSeparator(container, { top: 0 });
  addRow(container, { top: 100 });
  addRow(container, { top: 600 });
  syncSeparatorRail(container);
  const rail = railOf(parent);
  const log = [];
  for (const node of container.childNodes) {
    const top = node.offsetTop;
    Object.defineProperty(node, 'offsetTop', { get() { log.push('read'); return top; }, configurable: true });
  }
  const scrollHeight = 1200;
  Object.defineProperty(container, 'scrollHeight', { get() { log.push('read'); return scrollHeight; }, configurable: true });
  const style = {};
  rail.style = new Proxy(style, { set(target, key, value) { log.push('write'); target[key] = value; return true; } });
  const replace = rail.replaceChildren.bind(rail);
  rail.replaceChildren = (...nodes) => { log.push('write'); return replace(...nodes); };

  syncSeparatorRail(container);
  const firstWrite = log.indexOf('write');
  assert.ok(firstWrite > 0, 'it wrote');
  assert.equal(log.lastIndexOf('read') < firstWrite, true, log.join(' '));
});

test('a growing reply that moves no dot writes nothing to the rail', () => {
  const { parent, container } = makeTranscript({ scrollHeight: 1000 });
  addSeparator(container, { top: 0 });
  addRow(container, { top: 200 });
  const reply = addRow(container, { role: 'assistant', top: 260 });
  syncSeparatorRail(container);
  const rail = railOf(parent);
  let writes = 0;
  rail.style = new Proxy({}, { set(target, key, value) { writes += 1; target[key] = value; return true; } });
  rail.replaceChildren = () => { writes += 1; };
  Object.defineProperty(rail, 'hidden', { get() { return false; }, set() { writes += 1; }, configurable: true });
  // The reply's text grows within its last line: its row resized, the
  // marked rows and the scroll height did not move.
  reply.textContent = 'a longer answer';
  syncSeparatorRail(container);
  syncSeparatorRail(container);
  assert.equal(writes, 0);
});

test('with no own messages and no separators the rail stays hidden', () => {
  const { parent, container } = makeTranscript();
  addRow(container, { role: 'assistant', top: 0 });
  addRow(container, { classes: ['msg-from-remote-relay'], top: 100 });
  assert.equal(syncSeparatorRail(container), 0);
  assert.equal(railOf(parent).hidden, true);
  assert.equal(railOf(parent).childNodes.length, 0);
});

// ─── The refresh scheduler ──────────────────────────────────────────────────

function fakeClock() {
  let time = 0;
  let nextId = 1;
  const frames = new Map();
  const timers = new Map();
  return {
    now: () => time,
    requestFrame: (fn) => { const id = nextId++; frames.set(id, fn); return id; },
    cancelFrame: (id) => frames.delete(id),
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: time + ms }); return id; },
    clearTimer: (id) => timers.delete(id),
    frames,
    timers,
    // One animation frame: due timers first, then the frames queued so far.
    tick(ms = 16) {
      time += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= time) { timers.delete(id); timer.fn(); }
      }
      const due = [...frames];
      frames.clear();
      for (const [, fn] of due) fn();
    },
  };
}

function makeScheduler(clock, { hidden = () => false } = {}) {
  const runs = [];
  const scheduler = createRailRefreshScheduler({
    refresh: () => runs.push(clock.now()),
    now: clock.now,
    requestFrame: clock.requestFrame,
    cancelFrame: clock.cancelFrame,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    isHidden: hidden,
  });
  return { scheduler, runs };
}

test('many growth signals in a frame make one refresh', () => {
  const clock = fakeClock();
  const { scheduler, runs } = makeScheduler(clock);
  for (let i = 0; i < 50; i += 1) scheduler.signal();
  assert.equal(clock.frames.size, 1);
  clock.tick();
  assert.deepEqual(runs, [16]);
  assert.equal(scheduler.pending, false);
});

test('while the transcript keeps growing, refreshes come about every 250 ms and one at the end', () => {
  const clock = fakeClock();
  const { scheduler, runs } = makeScheduler(clock);
  // A reply that grows every frame for a second.
  for (let frame = 0; frame < 62; frame += 1) {
    scheduler.signal();
    clock.tick();
  }
  for (let frame = 0; frame < 30; frame += 1) clock.tick();
  assert.ok(runs.length >= 4 && runs.length <= 6, `${runs.length} refreshes: ${runs}`);
  for (let i = 1; i < runs.length; i += 1) assert.ok(runs[i] - runs[i - 1] >= 250, `${runs}`);
  assert.ok(runs.at(-1) >= 62 * 16, 'the last growth is drawn');
  assert.equal(scheduler.pending, false);
});

test('nothing refreshes while the page is hidden; it catches up once when shown', () => {
  const clock = fakeClock();
  let hidden = true;
  const { scheduler, runs } = makeScheduler(clock, { hidden: () => hidden });
  for (let i = 0; i < 20; i += 1) { scheduler.signal(); clock.tick(100); }
  assert.deepEqual(runs, []);
  assert.equal(scheduler.pending, false);
  hidden = false;
  scheduler.shown();
  clock.tick();
  assert.equal(runs.length, 1);
  scheduler.shown();
  clock.tick();
  assert.equal(runs.length, 1, 'nothing new to draw');
});

test('a stopped scheduler drops what it had queued and ignores later signals', () => {
  const clock = fakeClock();
  const { scheduler, runs } = makeScheduler(clock);
  scheduler.signal();
  clock.tick();
  scheduler.signal();
  assert.equal(scheduler.pending, true);
  scheduler.stop();
  assert.equal(clock.frames.size + clock.timers.size, 0);
  scheduler.signal();
  scheduler.shown();
  for (let i = 0; i < 30; i += 1) clock.tick();
  assert.equal(runs.length, 1);
});

// ─── The watch ──────────────────────────────────────────────────────────────

const observers = [];
class FakeResizeObserver {
  constructor(callback) { this.callback = callback; this.observed = new Set(); this.connected = true; observers.push(this); }
  observe(node) { if (this.connected) this.observed.add(node); }
  unobserve(node) { this.observed.delete(node); }
  disconnect() { this.connected = false; this.observed.clear(); }
}
class FakeMutationObserver {
  constructor(callback) { this.callback = callback; this.target = null; this.options = null; this.connected = true; observers.push(this); }
  observe(target, options) { this.target = target; this.options = options; }
  disconnect() { this.connected = false; this.target = null; }
}

const frameQueue = new Map();
let frameIds = 0;
function installBrowserFakes() {
  observers.length = 0;
  frameQueue.clear();
  globalThis.ResizeObserver = FakeResizeObserver;
  globalThis.MutationObserver = FakeMutationObserver;
  globalThis.requestAnimationFrame = (fn) => { frameIds += 1; frameQueue.set(frameIds, fn); return frameIds; };
  globalThis.cancelAnimationFrame = (id) => frameQueue.delete(id);
}
function runFrames() {
  const due = [...frameQueue.values()];
  frameQueue.clear();
  for (const fn of due) fn();
}
const liveObservers = () => observers.filter((observer) => observer.connected);

test('the watch observes the scroller and its rows, only while a conversation is open', () => {
  installBrowserFakes();
  setCurrentConv(null);
  const { container } = makeTranscript();
  const row = addRow(container, { top: 100 });
  watchTranscriptRail(container);
  assert.equal(watchedTranscriptElement(), null, 'nothing open, nothing watched');
  assert.equal(observers.length, 0);

  setCurrentConv('conv-rail-a');
  watchTranscriptRail(container);
  const [resize, mutation] = liveObservers();
  assert.ok(resize.observed.has(container) && resize.observed.has(row));
  assert.equal(mutation.target, container);
  assert.deepEqual(mutation.options, { childList: true }, 'no subtree, no text: not one callback per token');
  watchTranscriptRail(container);
  assert.equal(observers.length, 2, 'idempotent for the same element');

  // Rows coming and going are observed and dropped.
  const added = addRow(container, { top: 300 });
  row.remove();
  mutation.callback([{ addedNodes: [added], removedNodes: [row] }]);
  assert.ok(resize.observed.has(added) && !resize.observed.has(row));
  assert.equal(frameQueue.size, 1);
  resize.callback([]);
  resize.callback([]);
  assert.equal(frameQueue.size, 1, 'coalesced into the frame already queued');
  runFrames();
  assert.equal(dotsOf(container.parentNode).length, 1);
  unwatchTranscriptRail();
});

test('a new transcript element moves the watch to it', () => {
  installBrowserFakes();
  setCurrentConv('conv-rail-b');
  const first = makeTranscript().container;
  const second = makeTranscript().container;
  watchTranscriptRail(first);
  const [oldResize, oldMutation] = liveObservers();
  watchTranscriptRail(second);
  assert.equal(oldResize.connected || oldMutation.connected, false, 'the old element is let go');
  assert.equal(watchedTranscriptElement(), second);
  const [resize, mutation] = liveObservers();
  assert.ok(resize.observed.has(second));
  assert.equal(mutation.target, second);
  unwatchTranscriptRail();
});

// The scheduler's throttle timers, held here instead of in node's timers
// while `fn` runs (synchronously).
function withFakeTimers(fn) {
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const timers = new Map();
  let ids = 0;
  globalThis.setTimeout = (callback) => { ids += 1; timers.set(ids, callback); return ids; };
  globalThis.clearTimeout = (id) => timers.delete(id);
  const runTimers = () => {
    const due = [...timers.values()];
    timers.clear();
    for (const callback of due) callback();
  };
  try { return fn({ timers, runTimers }); } finally { Object.assign(globalThis, real); }
}

test('another conversation gets fresh observers; none open leaves no observer, frame or timer', () => withFakeTimers(({ timers }) => {
  installBrowserFakes();
  setCurrentConv('conv-rail-c');
  const { parent, container } = makeTranscript();
  addRow(container, { top: 100 });
  watchTranscriptRail(container);
  const [firstResize] = liveObservers();
  firstResize.callback([]);
  assert.equal(frameQueue.size, 1);

  setCurrentConv('conv-rail-d');
  assert.equal(firstResize.connected, false);
  assert.equal(frameQueue.size, 0, 'the queued refresh went with it');
  assert.equal(liveObservers().length, 2, 'the same element, watched afresh');
  runFrames();
  syncSeparatorRail(container);
  assert.equal(dotsOf(parent).length, 1);

  const [resize, mutation] = liveObservers();
  // A refresh just ran, so the next growth waits on the throttle's timer.
  resize.callback([]);
  runFrames();
  resize.callback([]);
  assert.equal(timers.size, 1, 'the throttle holds the next refresh');
  setCurrentConv(null);
  assert.equal(liveObservers().length, 0);
  assert.equal(frameQueue.size, 0);
  assert.equal(timers.size, 0, 'and lets go of it');
  assert.equal(documentListeners.has('visibilitychange'), false);
  assert.equal(watchedTranscriptElement(), null);
  assert.equal(railOf(parent).hidden, true, 'the dots of the conversation left go');
  // A callback the browser had already queued changes nothing.
  resize.callback([]);
  mutation.callback([{ addedNodes: [], removedNodes: [] }]);
  assert.equal(frameQueue.size + timers.size, 0);
}));

test('the rail\'s own writes, even if observed, cause no second write', () => withFakeTimers(({ runTimers }) => {
  installBrowserFakes();
  setCurrentConv('conv-rail-f');
  const { parent, container } = makeTranscript();
  addRow(container, { top: 100 });
  watchTranscriptRail(container);
  const [resize] = liveObservers();
  resize.callback([]);
  runFrames();
  const rail = railOf(parent);
  assert.equal(rail.childNodes.length, 1);
  let writes = 0;
  const replace = rail.replaceChildren.bind(rail);
  rail.replaceChildren = (...nodes) => { writes += 1; return replace(...nodes); };
  // As if the rail were observed: its write wakes the watch once more.
  resize.observe(rail);
  resize.callback([{ target: rail }]);
  runTimers();
  runFrames();
  assert.equal(writes, 0);
  unwatchTranscriptRail();
  setCurrentConv(null);
}));

test('a hidden page queues no frame and catches up when it shows', () => {
  installBrowserFakes();
  setCurrentConv('conv-rail-e');
  const { container } = makeTranscript();
  watchTranscriptRail(container);
  const [resize] = liveObservers();
  globalThis.document.hidden = true;
  resize.callback([]);
  assert.equal(frameQueue.size, 0);
  globalThis.document.hidden = false;
  documentListeners.get('visibilitychange')();
  assert.equal(frameQueue.size, 1);
  unwatchTranscriptRail();
  setCurrentConv(null);
});
