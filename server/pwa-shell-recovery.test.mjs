// The start's wait on the service worker (index.html, __activateCurrentPwaShell)
// run as the page runs it, over a fake worker and fake timers, through every
// path of the table below: one 15 s wait for the whole start, no reload while
// the recovery's unregister is still pending, a reload only once the marker
// is stored, at most one reload.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const indexPath = fileURLToPath(new URL('./public/index.html', import.meta.url));
const indexSource = fs.readFileSync(indexPath, 'utf8');
const from = indexSource.indexOf("  const __PWA_VERSION = '");
const to = indexSource.indexOf('  const __clearLegacyClientAuthCookie');
assert.ok(from > 0 && to > from, 'the start script is found');
const START_SCRIPT = indexSource.slice(from, to);
const WAIT_MS = 15_000;
const VERSION = START_SCRIPT.match(/const __PWA_VERSION = '([^']*)'/)[1];
const MARKER = `copilot_pwa_recovery_${VERSION}`;

/** A tab: its sessionStorage outlives a reload. `storage` is how that storage behaves. */
function freshTab(storage = 'stored') {
  const items = new Map(storage === 'already' ? [[MARKER, '1']] : []);
  const refuse = () => { throw new DOMException('The operation is insecure.', 'SecurityError'); };
  const sessionStorage = {
    stored: {
      getItem: (key) => (items.has(key) ? items.get(key) : null),
      setItem: (key, value) => items.set(key, String(value)),
      removeItem: (key) => items.delete(key),
    },
    // Every call throws (storage blocked).
    throws: { getItem: refuse, setItem: refuse, removeItem: refuse },
    // A write that does not stay (what reads back is not what was written).
    lost: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  }[storage === 'already' ? 'stored' : storage];
  return { reloads: 0, reloadedAt: null, sessionStorage, items };
}

/**
 * One load of the page in `tab` under an older worker. `update`,
 * `unregister` and `getRegistrations` give the worker's promises; `takesOver`
 * makes the newer worker control the page once the update is in. Another
 * scope's registration is always there and must never be unregistered.
 */
function loadPage(tab, { controller = 'http://localhost/sw.js?v=old', register, update, unregister, getRegistrations, takesOver = false } = {}) {
  const calls = { register: 0, update: 0, unregister: 0, otherScope: 0 };
  const listeners = new Set();
  const serviceWorker = {
    controller: controller ? { scriptURL: controller } : null,
    register: () => {
      calls.register += 1;
      return register ? register() : Promise.resolve(registration);
    },
    getRegistrations: () => (getRegistrations ? getRegistrations() : Promise.resolve([other, registration])),
    addEventListener: (_, listener) => listeners.add(listener),
    removeEventListener: (_, listener) => listeners.delete(listener),
  };
  const registration = {
    scope: 'http://localhost/',
    update: () => {
      calls.update += 1;
      return (update ? update() : Promise.resolve()).then((value) => {
        if (takesOver) {
          serviceWorker.controller = { scriptURL: `http://localhost/sw.js?v=${VERSION}` };
          listeners.forEach((listener) => listener());
        }
        return value;
      });
    },
    unregister: () => {
      calls.unregister += 1;
      return unregister ? unregister() : Promise.resolve(true);
    },
  };
  const other = {
    scope: 'http://localhost/other/',
    unregister: () => {
      calls.otherScope += 1;
      return Promise.resolve(true);
    },
  };
  const window = {
    location: { pathname: '/', reload: () => { tab.reloads += 1; tab.reloadedAt ??= Date.now(); } },
    addEventListener: () => {},
  };
  const activate = new Function(
    'window', 'navigator', 'sessionStorage', 'document', '__APP_BASE', '__IS_SHARED_ROUTE', '__APP_CONFIG',
    `${START_SCRIPT}\nreturn __activateCurrentPwaShell;`,
  )(window, { serviceWorker }, tab.sessionStorage, {}, '', false, {});
  const run = { settled: false, settledAt: null, error: null };
  const done = (error = null) => { run.settled = true; run.settledAt = Date.now(); run.error = error; };
  activate().then(() => done(), done);
  return { calls, run, serviceWorker };
}

const never = () => new Promise(() => {});
const after = (ms, value, fail = false) => () => new Promise((resolve, reject) => setTimeout(() => (fail ? reject(value) : resolve(value)), ms));

async function flush() {
  for (let at = 0; at < 30; at += 1) await Promise.resolve();
}
async function advance(ms, step = 50) {
  for (let left = ms; left > 0; left -= step) {
    mock.timers.tick(Math.min(step, left));
    await flush();
  }
}

function resetTimers() {
  mock.timers.reset();
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
}
test.beforeEach(resetTimers);
test.afterEach(() => mock.timers.reset());

// ---------------------------------------------------------------- the table

// The update (and what follows it), from a page under an older worker:
const UPDATES = {
  // in at 0.1 s, the newer worker takes the page over: no recovery
  'takes over': { update: after(100), takesOver: true },
  // in at 0.1 s, no take-over within its 5 s: the recovery starts at 5.1 s
  'works': { update: after(100) },
  // in at 12 s: the take-over has only the 3 s left, no recovery
  'works late': { update: after(12_000) },
  // never settles: no recovery
  'stalls': { update: never },
  // refused at 0.1 s: the recovery starts at once
  'fails': { update: after(100, new Error('update failed'), true) },
  // refused at 10 s: the recovery has the 5 s left, not 15 s of its own
  'fails late': { update: after(10_000, new Error('update failed'), true) },
};
// When the recovery starts, per update (null: none).
const RECOVERY_AT = { 'takes over': null, 'works': 5_100, 'works late': null, 'stalls': null, 'fails': 100, 'fails late': 10_000 };

// The recovery's unregister, 0.1 s after it is asked (not at once, so a
// zero wait would miss it), late (60 s), never, or refused at 0.1 s.
const UNREGISTERS = {
  'in time': after(100, true),
  'late': after(60_000, true),
  'never': never,
  'rejects': after(100, new DOMException('refused', 'InvalidStateError'), true),
};

// The marker: stored (written and read back), not stored (storage throws, or
// the write does not read back), or already set (this load follows a
// recovery's reload).
const MARKERS = ['stored', 'throws', 'lost', 'already'];

// The rows, '*' for any. The first row that matches decides; every
// combination is checked to match one. `shell`: the shell the app starts
// under ('new', 'old'), 'reload' (the page reloads, the start waits for it)
// or 'error' (the start ends with the error); `at`: when (ms after the start).
const TABLE = [
  { update: 'takes over', unregister: '*', marker: '*', shell: 'new', at: 100 },
  { update: 'stalls', unregister: '*', marker: '*', shell: 'old', at: WAIT_MS },
  { update: 'works late', unregister: '*', marker: '*', shell: 'old', at: WAIT_MS },
  // A load after the recovery's reload that needs it again: the error, at once.
  { update: '*', unregister: '*', marker: 'already', shell: 'error', at: 'recovery' },
  // The unregister still pending when the 15 s run out: no reload.
  { update: '*', unregister: 'late', marker: '*', shell: 'old', at: WAIT_MS },
  { update: '*', unregister: 'never', marker: '*', shell: 'old', at: WAIT_MS },
  // Settled in time (done or refused): one reload, only with the marker stored.
  { update: '*', unregister: '*', marker: 'stored', shell: 'reload', at: 'recovery+100' },
  { update: '*', unregister: '*', marker: '*', shell: 'error', at: 'recovery+100' },
];

const matches = (row, key, value) => row[key] === '*' || row[key] === value;
function rowFor(update, unregister, marker) {
  return TABLE.find((row) => matches(row, 'update', update) && matches(row, 'unregister', unregister) && matches(row, 'marker', marker));
}

test('every path of the table: the shell the app starts under, the reload, the error and when, within one 15 s wait', async () => {
  let checked = 0;
  for (const update of Object.keys(UPDATES)) {
    for (const unregister of Object.keys(UNREGISTERS)) {
      for (const marker of MARKERS) {
        resetTimers();
        const row = rowFor(update, unregister, marker);
        assert.ok(row, `a row for ${update} / ${unregister} / ${marker}`);
        const at = row.at === 'recovery' ? RECOVERY_AT[update] : row.at === 'recovery+100' ? RECOVERY_AT[update] + 100 : row.at;
        const name = `${update} / unregister ${unregister} / marker ${marker} → ${row.shell} at ${at} ms`;
        const tab = freshTab(marker);
        const { calls, run, serviceWorker } = loadPage(tab, { ...UPDATES[update], unregister: UNREGISTERS[unregister] });
        await advance(WAIT_MS + 1_000);
        // After the start: late answers change nothing.
        await advance(60_000, 1_000);

        assert.ok(tab.reloads <= 1, `${name}: at most one reload`);
        assert.equal(calls.otherScope, 0, `${name}: another scope's worker is left alone`);
        const ended = row.shell === 'reload' ? tab.reloadedAt : run.settledAt;
        assert.ok(ended !== null && ended <= WAIT_MS + 50, `${name}: within the 15 s (ended at ${ended})`);
        assert.ok(Math.abs(ended - at) <= 100, `${name}: ended at ${ended}`);
        if (row.shell === 'reload') {
          assert.equal(tab.reloads, 1, name);
          assert.equal(run.settled, false, `${name}: the start waits for the reload`);
          assert.equal(tab.items.get(MARKER), '1', `${name}: the marker outlives the reload`);
        } else {
          assert.equal(tab.reloads, 0, `${name}: no reload`);
          assert.equal(run.settled, true, name);
        }
        if (row.shell === 'error') assert.match(String(run.error?.message), /could not activate/, name);
        if (row.shell === 'old' || row.shell === 'new') assert.equal(run.error, null, `${name}: no error`);
        if (row.shell === 'old') assert.match(serviceWorker.controller.scriptURL, /v=old/, name);
        if (row.shell === 'new') assert.match(serviceWorker.controller.scriptURL, new RegExp(`v=${VERSION}$`), name);
        if (marker === 'already') assert.equal(calls.unregister, 0, `${name}: not asked again after the reload`);
        else if (RECOVERY_AT[update] !== null) assert.equal(calls.unregister, 1, `${name}: the recovery asked to unregister`);
        // A recovery with no reload leaves no marker behind for a later start.
        if (marker === 'stored' && row.shell !== 'reload') assert.equal(tab.items.has(MARKER), false, `${name}: no marker left`);
        checked += 1;
      }
    }
  }
  assert.equal(checked, Object.keys(UPDATES).length * Object.keys(UNREGISTERS).length * MARKERS.length);
});

// ---------------------------------------------------------------- around the table

test('the registrations are asked for within the wait: a getRegistrations that never answers ends with the 15 s', async () => {
  const tab = freshTab();
  const { run } = loadPage(tab, { getRegistrations: never });
  await advance(WAIT_MS - 100);
  assert.equal(run.settled, false);
  await advance(200);
  assert.equal(run.settled, true);
  assert.equal(run.error, null);
  assert.equal(tab.reloads, 0);
});

test('the wait already spent when the recovery begins (a frozen tab): no reload, the app starts at once, the unregister is still asked', async () => {
  const tab = freshTab();
  // The update takes 9 s; then the page is frozen past the 15 s, and the
  // take-over's timer fires late when it thaws.
  const { calls, run } = loadPage(tab, { update: after(9_000), unregister: never });
  await advance(9_100);
  assert.equal(calls.unregister, 0, 'the take-over waits');
  mock.timers.setTime(Date.now() + 10_000);
  await advance(100);
  assert.equal(calls.unregister, 1);
  assert.equal(run.settled, true);
  assert.equal(run.error, null);
  assert.equal(tab.reloads, 0);
});

test('across the reload, with the old worker still answering: no second reload, the start ends with the error', async () => {
  const tab = freshTab();
  loadPage(tab, { update: after(100), unregister: after(100, true) });
  await advance(WAIT_MS + 100);
  assert.equal(tab.reloads, 1);
  // The second load: the old worker still controls the page.
  const second = loadPage(tab, { update: after(100), unregister: never });
  await advance(WAIT_MS + 100);
  assert.equal(tab.reloads, 1, 'no second reload');
  assert.equal(second.calls.unregister, 0, 'not asked again');
  assert.match(String(second.run.error?.message), /could not activate/);
});

test('a normal start, a normal update and an offline start are unchanged', async () => {
  // The current worker controls the page: nothing is asked, the start goes on.
  const current = freshTab();
  const start = loadPage(current, { controller: `http://localhost/sw.js?v=${VERSION}` });
  await flush();
  assert.equal(start.run.settled, true);
  assert.equal(start.calls.register, 0);
  // The newer worker takes the page over after its update: no reload.
  const updating = freshTab();
  const update = loadPage(updating, { takesOver: true });
  await advance(200);
  assert.equal(update.run.settled, true);
  assert.equal(update.run.error, null);
  assert.equal(updating.reloads, 0);
  assert.equal(update.calls.unregister, 0);
  // A first visit offline: the register fails, the app starts.
  const offline = freshTab();
  const first = loadPage(offline, { controller: '', register: () => Promise.reject(new TypeError('offline')) });
  await advance(50);
  assert.equal(first.run.settled, true);
  assert.equal(first.run.error, null);
  assert.equal(offline.reloads, 0);
});
