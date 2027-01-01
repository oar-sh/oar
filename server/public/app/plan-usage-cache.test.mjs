import assert from 'node:assert/strict';

import { tEn } from './i18n-test-helper.mjs';
import test from 'node:test';

import {
  USAGE_STALE_MS,
  createUsageFlow,
  failedLiveCards,
  mergeUsageReports,
  readUsageCache,
  usageAgeLabel,
  usageCacheKeys,
  usageCardAge,
  usageCardIsStale,
  usageCardReadState,
  usageReportToKeep,
  writeUsageCache,
} from './plan-usage-cache.mjs';

const NOW = Date.parse('2026-10-21T10:00:00.000Z');
const ago = (ms) => new Date(NOW - ms).toISOString();
const MIN = 60_000;

function fakeStorage(initial = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key) => (items.has(key) ? items.get(key) : null),
    setItem: (key, value) => { items.set(key, String(value)); },
    removeItem: (key) => { items.delete(key); },
  };
}

const card = (provider, used, extra = {}) => ({ provider, label: provider, status: 'ok', meters: [{ id: `${provider}-m`, used }], ...extra });
const report = (cards, fetchedAt, extra = {}) => ({ version: 1, generatedAt: ago(0), providers: cards, fetchedAt, ...extra });
const usedOf = (kept, provider) => kept.providers.find((entry) => entry.provider === provider)?.meters?.[0]?.used;

test('one entry per relay: a report is kept and read back under its relay, and the page points at the last one', () => {
  const storage = fakeStorage();
  const a = report([card('github', 10)], { github: ago(2 * MIN) });
  const b = report([card('github', 77)], { github: ago(9 * MIN) });
  assert.equal(writeUsageCache(storage, a, { basePath: '/', relayId: 'relay-a', now: NOW }), true);
  assert.equal(writeUsageCache(storage, b, { basePath: '/', relayId: 'relay-b', now: NOW }), true);
  assert.deepEqual([...storage.items.keys()].sort(), [
    'oar.usage.relay.v1:/',
    'oar.usage.report.v2:relay-a',
    'oar.usage.report.v2:relay-b',
  ]);
  assert.deepEqual(usageCacheKeys({ basePath: '', relayId: '' }), { pointer: 'oar.usage.relay.v1:/', entry: 'oar.usage.report.v2:local' });
  // Each relay's own cards.
  assert.equal(usedOf(readUsageCache(storage, { relayId: 'relay-a' }).report, 'github'), 10);
  assert.equal(usedOf(readUsageCache(storage, { relayId: 'relay-b' }).report, 'github'), 77);
  // Without a name: the relay this page saw last.
  assert.deepEqual(readUsageCache(storage, { basePath: '/' }), { relayId: 'relay-b', report: usageReportToKeep(b) });
  // Another page (another base path) has seen none yet.
  assert.equal(readUsageCache(storage, { basePath: '/other' }), null);
  // A relay without an id is kept as 'local'.
  writeUsageCache(storage, a, { basePath: '/other', relayId: '', now: NOW });
  assert.equal(readUsageCache(storage, { basePath: '/other' }).relayId, 'local');
  assert.equal(storage.items.get('oar.usage.relay.v1:/'), 'relay-b');
});

test('the entry holds the cards and their read times, nothing else of the answer', () => {
  const storage = fakeStorage();
  const answer = report([card('github', 10), null, { label: 'no provider' }], { github: ago(MIN), claude: 'not a time' }, {
    live: ['github'], relayId: 'relay-a', plan: 'example_plan', premiumInteractions: { remaining: 1 }, account: { email: 'user@example.com' },
  });
  writeUsageCache(storage, answer, { basePath: '/', relayId: 'relay-a', now: NOW });
  const stored = JSON.parse(storage.items.get('oar.usage.report.v2:relay-a'));
  assert.deepEqual(stored, {
    v: 2,
    relayId: 'relay-a',
    locale: 'en',
    savedAt: '2026-10-21T10:00:00.000Z',
    report: { version: 1, generatedAt: ago(0), providers: [card('github', 10)], fetchedAt: { github: ago(MIN) } },
  });
});

test('a bad, old-format or foreign entry is ignored', () => {
  const good = { v: 2, relayId: 'relay-a', savedAt: ago(0), report: report([card('github', 10)], { github: ago(MIN) }) };
  const read = (entry, pointer = 'relay-a') => readUsageCache(fakeStorage({
    'oar.usage.relay.v1:/': pointer,
    'oar.usage.report.v2:relay-a': typeof entry === 'string' ? entry : JSON.stringify(entry),
  }), { basePath: '/' });
  assert.equal(read(good).relayId, 'relay-a');
  assert.equal(read('{not json'), null);
  assert.equal(read('null'), null);
  assert.equal(read('"text"'), null);
  assert.equal(read({ ...good, v: 1 }), null);
  assert.equal(read({ ...good, relayId: 'relay-b' }), null);
  assert.equal(read({ ...good, report: { providers: 'none' } }), null);
  assert.equal(read({ ...good, report: null }), null);
  // The old sessionStorage shape (a bare report) is not an entry.
  assert.equal(read(report([card('github', 10)], {})), null);
  assert.equal(read(good, ''), null);
  assert.equal(read(good, 'relay-z'), null);
  // A storage that throws is no entry and no error.
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('full'); } };
  assert.equal(readUsageCache(broken, { basePath: '/' }), null);
  assert.equal(writeUsageCache(broken, good.report, { relayId: 'relay-a' }), false);
  assert.equal(writeUsageCache(fakeStorage(), { providers: null }, { relayId: 'relay-a' }), false);
});

test('the merge takes the newer read time per card', () => {
  const kept = report(
    [card('github', 10), card('claude', 20), card('deepseek', 30), card('cursor', 40)],
    { github: ago(2 * MIN), claude: ago(20 * MIN), deepseek: ago(3 * MIN) },
  );
  const answer = report(
    [card('github', 11), card('claude', 21), card('deepseek', 31, { status: 'unavailable' }), card('cursor', 41), card('grok', 51)],
    { github: ago(8 * MIN), claude: ago(MIN), deepseek: null, cursor: null, grok: null },
    { live: [] },
  );
  const merged = mergeUsageReports(kept, answer, { now: NOW });
  // The browser's reading is newer: it stays, with its time.
  assert.equal(usedOf(merged, 'github'), 10);
  assert.equal(merged.fetchedAt.github, ago(2 * MIN));
  // The relay's reading is newer: it wins.
  assert.equal(usedOf(merged, 'claude'), 21);
  assert.equal(merged.fetchedAt.claude, ago(MIN));
  // The relay has not read it (an empty cache): what we hold stays.
  assert.equal(usedOf(merged, 'deepseek'), 30);
  assert.equal(merged.fetchedAt.deepseek, ago(3 * MIN));
  // Neither side has a time: the answer's card, still without one.
  assert.equal(usedOf(merged, 'cursor'), 41);
  assert.equal('cursor' in merged.fetchedAt, false);
  // A card we never held comes in, "not read yet".
  assert.equal(usedOf(merged, 'grok'), 51);
  assert.equal(usageCardAge(merged, 'grok', NOW), null);
  // The answer names the cards there are.
  assert.deepEqual(merged.providers.map((entry) => entry.provider), ['github', 'claude', 'deepseek', 'cursor', 'grok']);
  assert.deepEqual(failedLiveCards(kept, answer), []);

  // A live reading always wins, also against a later kept time (a clock that is off).
  const live = mergeUsageReports(kept, report([card('github', 12)], { github: ago(4 * MIN) }, { live: ['github'] }), { now: NOW });
  assert.equal(usedOf(live, 'github'), 12);
  assert.equal(live.fetchedAt.github, ago(4 * MIN));
  // ... and is stamped now when the relay names no time for it.
  assert.equal(mergeUsageReports(kept, report([card('github', 12)], {}, { live: ['github'] }), { now: NOW }).fetchedAt.github, ago(0));

  // A live read that got nothing keeps the good card and its time, and is named.
  const failed = report([card('github', null, { status: 'unavailable' })], { github: ago(0) }, { live: ['github'] });
  const afterFailure = mergeUsageReports(kept, failed, { now: NOW });
  assert.equal(usedOf(afterFailure, 'github'), 10);
  assert.equal(afterFailure.fetchedAt.github, ago(2 * MIN));
  assert.deepEqual(failedLiveCards(kept, failed), ['github']);
  // The same for a card that came back as an error.
  const errored = report([card('github', null, { status: 'error', error: 'HTTP 500' })], { github: ago(0) }, { live: ['github'] }); // i18n-ignore: protocol values, not shown
  assert.equal(usedOf(mergeUsageReports(kept, errored, { now: NOW }), 'github'), 10);
  assert.deepEqual(failedLiveCards(kept, errored), ['github']);

  // Nothing kept: the answer as it is. No answer: what is kept.
  assert.deepEqual(mergeUsageReports(null, answer, { now: NOW }).providers, answer.providers);
  assert.equal(mergeUsageReports(kept, { premiumInteractions: {} }, { now: NOW }), kept);
  assert.equal(mergeUsageReports(null, null), null);
});

test('every provider: a newer relay reading wins over the kept card, an older one does not, also from the relay cache', () => {
  const providers = ['github', 'claude', 'claude-cloud', 'cursor', 'grok', 'deepseek', 'claude-api', 'gemini-plan', 'codex-plan', 'openai-api'];
  for (const provider of providers) {
    const kept = report([card(provider, 10)], { [provider]: ago(5 * MIN) });
    const newer = mergeUsageReports(kept, report([card(provider, 20)], { [provider]: ago(MIN) }, { live: [] }), { now: NOW });
    assert.equal(usedOf(newer, provider), 20, `${provider}: newer relay reading`);
    assert.equal(newer.fetchedAt[provider], ago(MIN), `${provider}: newer read time`);
    const older = mergeUsageReports(kept, report([card(provider, 30)], { [provider]: ago(9 * MIN) }, { live: [] }), { now: NOW });
    assert.equal(usedOf(older, provider), 10, `${provider}: older relay reading`);
    assert.equal(older.fetchedAt[provider], ago(5 * MIN), `${provider}: kept read time`);
  }
});

test('a newer turn snapshot without the live figure keeps the kept card that has it (Cursor, Grok, DeepSeek)', () => {
  for (const [provider, liveSource, without] of [['grok', 'live', 'manual'], ['grok', 'live', 'cache'], ['cursor', 'live', 'manual'], ['deepseek', 'cache', 'worker']]) {
    const kept = report([card(provider, 10, { source: liveSource })], { [provider]: ago(5 * MIN) });
    const snapshot = report([card(provider, 20, { source: without })], { [provider]: ago(MIN) }, { live: [] });
    const merged = mergeUsageReports(kept, snapshot, { now: NOW });
    assert.equal(usedOf(merged, provider), 10, `${provider}: the kept live figure stays`);
    assert.equal(merged.fetchedAt[provider], ago(5 * MIN), `${provider}: with its read time`);
    // A newer card with the live figure wins, and so does a live read without it.
    assert.equal(usedOf(mergeUsageReports(kept, report([card(provider, 30, { source: 'live' })], { [provider]: ago(MIN) }, { live: [] }), { now: NOW }), provider), 30);
    assert.equal(usedOf(mergeUsageReports(kept, report([card(provider, 40, { source: without })], { [provider]: ago(0) }, { live: [provider] }), { now: NOW }), provider), 40);
    // Nothing live kept: the newer snapshot wins.
    const plain = report([card(provider, 10, { source: without })], { [provider]: ago(5 * MIN) });
    assert.equal(usedOf(mergeUsageReports(plain, snapshot, { now: NOW }), provider), 20);
  }
});

test('age and staleness: five minutes, one rule for every card', () => {
  assert.equal(USAGE_STALE_MS, 300_000);
  const kept = report([card('github', 1)], { github: ago(5 * MIN), claude: ago(5 * MIN + 1), deepseek: new Date(NOW + MIN).toISOString() });
  assert.equal(usageCardIsStale(kept, 'github', NOW), false);
  assert.equal(usageCardIsStale(kept, 'claude', NOW), true);
  // Never read is stale; a time ahead of this clock is age 0.
  assert.equal(usageCardIsStale(kept, 'cursor', NOW), true);
  assert.equal(usageCardAge(kept, 'cursor', NOW), null);
  assert.equal(usageCardAge(kept, 'deepseek', NOW), 0);
  assert.equal(usageCardIsStale(null, 'github', NOW), true);
  // A fresh time from the turn snapshot, without the live figure, stays due;
  // the same card read live, or with its figure, is not.
  const turnAt = ago(MIN);
  const stamped = (source, at) => report([card('grok', 1, { source, capturedAt: turnAt })], { grok: at });
  assert.equal(usageCardIsStale(stamped('manual', turnAt), 'grok', NOW), true);
  assert.equal(usageCardIsStale(stamped('manual', ago(0)), 'grok', NOW), false);
  assert.equal(usageCardIsStale(stamped('live', turnAt), 'grok', NOW), false);

  assert.deepEqual([null, 0, 59_999, MIN, 3 * MIN + 5, 59 * MIN, 60 * MIN, 47 * 60 * MIN, 48 * 60 * MIN, 9 * 24 * 60 * MIN].map(usageAgeLabel), [
    tEn('usage.age.notRead'), 'read just now', 'read just now', 'read 1 min ago', 'read 3 min ago', 'read 59 min ago',
    'read 1 h ago', 'read 47 h ago', 'read 2 d ago', 'read 9 d ago',
  ]);
});

test('what a card says about its reading: age, stale, updating and the failed-read note', () => {
  const kept = report([card('github', 1), card('claude', 2)], { github: ago(3 * MIN), claude: ago(12 * MIN) });
  const state = { report: kept, updating: new Set(['claude']), failures: new Map() };
  const options = { now: NOW, timeZone: 'UTC' };
  assert.deepEqual(usageCardReadState(state, 'github', options), { label: 'read 3 min ago', stale: false, updating: false, note: '' });
  assert.deepEqual(usageCardReadState(state, 'claude', options), { label: 'read 12 min ago', stale: true, updating: true, note: '' });
  // The clock moves on: the same reading is older.
  assert.equal(usageCardReadState(state, 'github', { now: NOW + 4 * MIN, timeZone: 'UTC' }).label, 'read 7 min ago');
  assert.equal(usageCardReadState(state, 'github', { now: NOW + 4 * MIN, timeZone: 'UTC' }).stale, true);

  state.updating.clear();
  state.failures.set('claude', { at: NOW - 30_000 });
  assert.deepEqual(usageCardReadState(state, 'claude', options), {
    label: 'read 12 min ago',
    stale: true,
    updating: false,
    note: 'live read failed 09:59, showing data from 12 min ago · Refresh to retry',
  });
  // A card that was never read has no "from".
  state.failures.set('cursor', { at: NOW });
  assert.deepEqual(usageCardReadState(state, 'cursor', options), {
    label: tEn('usage.age.notRead'), stale: true, updating: false, note: 'live read failed 10:00 · Refresh to retry',
  });
  assert.deepEqual(usageCardReadState({}, 'github', options), { label: tEn('usage.age.notRead'), stale: true, updating: false, note: '' });
});

/** A flow over a scripted relay: every call is recorded; `answers` are taken in order. */
function flowHarness({ stored = null, relayId = 'relay-a', answers = [], open = true, storedLocale = 'en', locale = 'en' } = {}) {
  const storage = fakeStorage();
  if (stored) writeUsageCache(storage, stored, { basePath: '/', relayId, now: NOW, locale: storedLocale });
  const calls = [];
  const renders = [];
  const paints = [];
  const harness = { storage, calls, renders, paints, clock: NOW, open, answers: [...answers] };
  harness.locale = locale;
  harness.flow = createUsageFlow({
    locale: () => harness.locale,
    storage: () => storage,
    basePath: '/',
    now: () => harness.clock,
    isOpen: () => harness.open,
    load: async (options) => {
      calls.push(options);
      const next = harness.answers.shift();
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next(options) : next;
    },
    render: (shown) => {
      renders.push(JSON.parse(JSON.stringify(shown)));
      return Array.isArray(shown?.providers) && shown.providers.length > 0;
    },
    paint: () => {
      const state = harness.flow.state();
      paints.push({ updating: [...state.updating], failures: [...state.failures.keys()] });
    },
  });
  return harness;
}

const cachedAnswer = (cards, fetchedAt, relayId = 'relay-a') => report(cards, fetchedAt, { live: [], relayId });
const liveAnswer = (provider, used, relayId = 'relay-a') => (
  report([card('github', 1), card('claude', 2)].map((entry) => (entry.provider === provider ? card(provider, used) : entry)),
    { [provider]: ago(0) }, { live: [provider], relayId })
);
const liveCalls = (calls) => calls.filter((call) => Array.isArray(call.providers)).map((call) => call.providers);

test('open with a kept card under five minutes: shown at once, the relay is asked for its cache, nothing is read live', async () => {
  const kept = report([card('github', 1), card('claude', 2)], { github: ago(4 * MIN), claude: ago(40 * MIN) });
  const harness = flowHarness({
    stored: kept,
    answers: [cachedAnswer([card('github', 9), card('claude', 2)], { github: ago(6 * MIN), claude: ago(40 * MIN) })],
  });
  const opening = harness.flow.open(() => 'github');
  // Drawn before the relay has answered.
  assert.equal(harness.renders.length, 1);
  assert.equal(usedOf(harness.renders[0], 'github'), 1);
  assert.equal(await opening, true);
  assert.deepEqual(harness.calls, [{ cached: true }]);
  assert.deepEqual(liveCalls(harness.calls), []);
  // The browser's reading was the newer one and is still shown.
  assert.equal(usedOf(harness.flow.report(), 'github'), 1);
  // The other tab is stale, but it is not the open one: not read.
  assert.equal(usageCardIsStale(harness.flow.report(), 'claude', NOW), true);
});

test('Claude Cloud from the last turn only (no read time): due for a live read, and the live account answer replaces it', async () => {
  // What the relay sends without an account answer: the snapshot's card time, no read time.
  const lastTurn = card('claude-cloud', null, { status: 'partial', capturedAt: ago(5_000), meters: [] });
  const withCredit = report([card('github', 1), card('claude-cloud', 7.5)], { github: ago(MIN), 'claude-cloud': ago(0) }, { live: ['claude-cloud'], relayId: 'relay-a' });
  for (const kept of [null, report([card('claude-cloud', 3)], { 'claude-cloud': ago(6 * MIN) })]) {
    const harness = flowHarness({ stored: kept, answers: [cachedAnswer([card('github', 1), lastTurn], { github: ago(MIN), 'claude-cloud': null }), withCredit] });
    // The open tab is another, freshly read one: nothing is read live yet.
    assert.equal(await harness.flow.open(() => 'github'), true);
    assert.deepEqual(liveCalls(harness.calls), []);
    // A kept card with an older time stays due as well.
    assert.equal(usageCardIsStale(harness.flow.report(), 'claude-cloud', NOW), true);
    await harness.flow.select('claude-cloud');
    assert.deepEqual(liveCalls(harness.calls), [['claude-cloud']]);
    assert.equal(usedOf(harness.flow.report(), 'claude-cloud'), 7.5);
    assert.equal(harness.flow.report().fetchedAt['claude-cloud'], ago(0));
  }
});

test('open with a kept card over five minutes: exactly the open provider is read live', async () => {
  const kept = report([card('github', 1), card('claude', 2)], { github: ago(6 * MIN), claude: ago(40 * MIN) });
  const harness = flowHarness({
    stored: kept,
    answers: [cachedAnswer([card('github', 1), card('claude', 2)], { github: ago(6 * MIN), claude: null }), liveAnswer('github', 5)],
  });
  assert.equal(await harness.flow.open(() => 'github'), true);
  assert.deepEqual(harness.calls, [{ cached: true }, { providers: ['github'], cached: true }]);
  assert.equal(usedOf(harness.flow.report(), 'github'), 5);
  assert.equal(usageCardAge(harness.flow.report(), 'github', NOW), 0);
  // "updating…" was on that card while the read ran, and is off after it.
  assert.deepEqual(harness.paints[0], { updating: ['github'], failures: [] });
  assert.deepEqual(harness.paints[harness.paints.length - 1], { updating: [], failures: [] });
  // What the next open (or a reload) starts from.
  assert.equal(usedOf(readUsageCache(harness.storage, { basePath: '/' }).report, 'github'), 5);
});

test('open: the relay holds a newer reading, so the five-minute rule passes after the merge', async () => {
  const kept = report([card('github', 1), card('claude', 2)], { github: ago(30 * MIN) });
  const harness = flowHarness({
    stored: kept,
    answers: [cachedAnswer([card('github', 8), card('claude', 2)], { github: ago(MIN) })],
  });
  assert.equal(await harness.flow.open(() => 'github'), true);
  assert.deepEqual(harness.calls, [{ cached: true }]);
  assert.equal(usedOf(harness.flow.report(), 'github'), 8);
  assert.equal(harness.renders.length, 2);
});

test('open with nothing kept: the relay\'s cached cards, then the open provider when the relay has not read it', async () => {
  const harness = flowHarness({
    answers: [
      cachedAnswer([card('github', null, { status: 'unavailable' }), card('claude', 2)], { github: null, claude: ago(MIN) }),
      liveAnswer('github', 5),
    ],
  });
  assert.equal(harness.flow.restore(), null);
  assert.equal(await harness.flow.open(() => 'github'), true);
  assert.deepEqual(harness.calls, [{ cached: true }, { providers: ['github'], cached: true }]);
  assert.equal(usedOf(harness.flow.report(), 'github'), 5);
  // Nothing kept and no cards in the answer (a relay without the cards): the caller's fallback.
  const legacy = flowHarness({ answers: [{ premiumInteractions: { remaining: 1 } }] });
  assert.equal(await legacy.flow.open(() => 'github'), false);
  assert.deepEqual(legacy.calls, [{ cached: true }]);
  // Nothing kept and the call fails: the fallback too, no throw.
  const down = flowHarness({ answers: [new Error('offline')] });
  assert.equal(await down.flow.open(() => 'github'), false);
});

test('tab switch: a fresh tab reads nothing, a stale one reads that provider only', async () => {
  const kept = report([card('github', 1), card('claude', 2)], { github: ago(MIN), claude: ago(7 * MIN) });
  const harness = flowHarness({ stored: kept, answers: [liveAnswer('claude', 6)] });
  harness.flow.restore();
  await harness.flow.select('github');
  assert.deepEqual(harness.calls, []);
  await harness.flow.select('claude');
  assert.deepEqual(harness.calls, [{ providers: ['claude'], cached: true }]);
  assert.equal(usedOf(harness.flow.report(), 'claude'), 6);
  assert.equal(usedOf(harness.flow.report(), 'github'), 1);
  // Now fresh: showing the tab again reads nothing.
  await harness.flow.select('claude');
  assert.equal(harness.calls.length, 1);
  // Six minutes on, the same tab is read again.
  harness.clock = NOW + 6 * MIN;
  harness.answers.push(liveAnswer('claude', 7));
  await harness.flow.select('claude');
  assert.equal(harness.calls.length, 2);
  await harness.flow.select('');
  assert.equal(harness.calls.length, 2);
});

test('two requests for one stale tab make one read: the second finds the card fresh', async () => {
  const kept = report([card('github', 1), card('claude', 2)], { github: ago(9 * MIN) });
  const harness = flowHarness({ stored: kept, answers: [liveAnswer('github', 5), liveAnswer('github', 6)] });
  harness.flow.restore();
  await Promise.all([harness.flow.select('github'), harness.flow.select('github')]);
  assert.equal(harness.calls.length, 1);
});

test('Refresh reads the open provider even when its card is fresh', async () => {
  const kept = report([card('github', 1), card('claude', 2)], { github: ago(10_000), claude: ago(10_000) });
  const harness = flowHarness({ stored: kept, answers: [liveAnswer('github', 5)] });
  harness.flow.restore();
  await harness.flow.refresh('github');
  assert.deepEqual(harness.calls, [{ providers: ['github'], cached: true }]);
  assert.equal(usedOf(harness.flow.report(), 'github'), 5);
});

test('a failed live read keeps the card with the note; Refresh that works takes the note away', async () => {
  const kept = report([card('github', 1), card('claude', 2)], { github: ago(12 * MIN), claude: ago(MIN) });
  const harness = flowHarness({ stored: kept, answers: [new Error('relay unreachable')] });
  harness.flow.restore();
  // The call itself fails: no throw, the card stays.
  await harness.flow.select('github');
  assert.equal(usedOf(harness.flow.report(), 'github'), 1);
  const options = { now: NOW, timeZone: 'UTC' };
  assert.deepEqual(usageCardReadState(harness.flow.state(), 'github', options), {
    label: 'read 12 min ago',
    stale: true,
    updating: false,
    note: 'live read failed 10:00, showing data from 12 min ago · Refresh to retry',
  });
  assert.equal(usageCardReadState(harness.flow.state(), 'claude', options).note, '');

  // The page's fetch answers null for a request that failed: the same.
  harness.answers.push(null);
  await harness.flow.refresh('github');
  assert.equal(usedOf(harness.flow.report(), 'github'), 1);
  assert.equal(usageCardReadState(harness.flow.state(), 'github', options).note,
    'live read failed 10:00, showing data from 12 min ago · Refresh to retry');

  // The relay answers, but the provider gave nothing: the same.
  harness.clock = NOW + MIN;
  harness.answers.push(report([card('github', null, { status: 'unavailable', error: 'HTTP 500' }), card('claude', 2)], { github: new Date(harness.clock).toISOString() }, { live: ['github'], relayId: 'relay-a' }));
  await harness.flow.refresh('github');
  assert.equal(usedOf(harness.flow.report(), 'github'), 1);
  assert.equal(harness.flow.report().providers[0].status, 'ok');
  assert.equal(usageCardReadState(harness.flow.state(), 'github', { now: harness.clock, timeZone: 'UTC' }).note,
    'live read failed 10:01, showing data from 13 min ago · Refresh to retry');
  // The kept entry was not blanked either.
  assert.equal(usedOf(readUsageCache(harness.storage, { basePath: '/' }).report, 'github'), 1);

  // Refresh retries; a good answer replaces the card and the note goes.
  harness.answers.push(liveAnswer('github', 5));
  await harness.flow.refresh('github');
  assert.equal(usedOf(harness.flow.report(), 'github'), 5);
  assert.equal(usageCardReadState(harness.flow.state(), 'github', { now: harness.clock, timeZone: 'UTC' }).note, '');
  assert.deepEqual(harness.paints[harness.paints.length - 1], { updating: [], failures: [] });
});

test('with no card to fall back on, a failed live read is the caller\'s error', async () => {
  const harness = flowHarness({ answers: [new Error('relay unreachable')] });
  await assert.rejects(harness.flow.refresh('github'), /relay unreachable/);
  assert.deepEqual(harness.paints[harness.paints.length - 1], { updating: [], failures: [] });
});

test('an answer after the modal closed is kept but not drawn', async () => {
  const kept = report([card('github', 1), card('claude', 2)], { github: ago(9 * MIN) });
  const harness = flowHarness({ stored: kept, answers: [liveAnswer('github', 5)] });
  harness.flow.restore();
  harness.open = false;
  await harness.flow.refresh('github');
  assert.equal(harness.renders.length, 0);
  assert.equal(usedOf(readUsageCache(harness.storage, { basePath: '/' }).report, 'github'), 5);
});

test('another relay answering on the same address gets its own entry, not the other relay\'s cards', async () => {
  const keptA = report([card('github', 1), card('claude', 2)], { github: ago(MIN), claude: ago(MIN) });
  const harness = flowHarness({
    stored: keptA,
    answers: [cachedAnswer([card('github', 50), card('claude', 60)], { github: ago(2 * MIN), claude: null }, 'relay-b')],
  });
  assert.equal(await harness.flow.open(() => 'github'), true);
  // Relay A's reading is newer by its time, but it is another relay's.
  assert.equal(usedOf(harness.flow.report(), 'github'), 50);
  assert.equal(usedOf(harness.flow.report(), 'claude'), 60);
  assert.equal(usedOf(readUsageCache(harness.storage, { relayId: 'relay-a' }).report, 'github'), 1);
  assert.equal(readUsageCache(harness.storage, { basePath: '/' }).relayId, 'relay-b');
});

test('the relay writes the cards in the page\'s locale: kept cards of another locale are not shown or merged', async () => {
  const storage = fakeStorage();
  writeUsageCache(storage, report([card('github', 10)], { github: ago(MIN) }), { basePath: '/', relayId: 'relay-a', now: NOW, locale: 'de' });
  assert.equal(readUsageCache(storage, { basePath: '/', locale: 'de' }).relayId, 'relay-a');
  assert.equal(readUsageCache(storage, { basePath: '/', locale: 'en' }), null);
  // An entry from before the locale was kept is English.
  storage.items.set('oar.usage.report.v2:relay-a', JSON.stringify({ v: 2, relayId: 'relay-a', savedAt: ago(0), report: report([card('github', 10)], { github: ago(MIN) }) }));
  assert.equal(readUsageCache(storage, { basePath: '/', locale: 'en' }).relayId, 'relay-a');
  assert.equal(readUsageCache(storage, { basePath: '/', locale: 'fr' }), null);

  // Kept in German, the page now in English: nothing is drawn before the relay answers, and its answer is taken alone.
  const harness = flowHarness({ stored: report([card('github', 10), card('claude', 20)], { github: ago(MIN), claude: ago(MIN) }), storedLocale: 'de', answers: [cachedAnswer([card('github', 11)], { github: ago(0) })] });
  assert.equal(harness.flow.restore(), null);
  await harness.flow.open(() => 'github');
  assert.deepEqual(harness.flow.report().providers.map((entry) => entry.provider), ['github']);
  // The language changes while the page holds a report: the next answer replaces it.
  harness.locale = 'ja';
  harness.flow.take(cachedAnswer([card('claude', 3)], { claude: ago(0) }));
  assert.deepEqual(harness.flow.report().providers.map((entry) => entry.provider), ['claude']);
  assert.equal(JSON.parse(harness.storage.items.get('oar.usage.report.v2:relay-a')).locale, 'ja');
});

test('keep replaces the kept report (a card changed on the page)', () => {
  const harness = flowHarness({ stored: report([card('openai', 1)], { openai: ago(MIN) }) });
  const kept = harness.flow.restore();
  harness.flow.keep({ ...kept, providers: [card('openai', 2)] });
  assert.equal(usedOf(harness.flow.report(), 'openai'), 2);
  assert.equal(usedOf(readUsageCache(harness.storage, { basePath: '/' }).report, 'openai'), 2);
  assert.equal(harness.flow.report().fetchedAt.openai, ago(MIN));
});

test('a kept card keeps its token twins and money marks; one kept without them reads back as it was', () => {
  const storage = fakeStorage();
  const figures = {
    notes: [
      { id: 'spend', text: 'Spend: $1.20', label: 'Spend', value: '$1.20', hint: null, link: null, hours: null, tokens: { value: '1.2M tokens', hint: 'since 2026-10-01' } },
      { id: 'balance', text: 'Balance: $3.00', label: 'Balance', value: '$3.00', hint: null, link: null, hours: null, money: true },
    ],
    details: [{ id: 'by-model', label: 'By model', rows: [{ label: 'Model A', value: '$1.20', hint: null, tokens: { value: 'cache hit 1 · cache miss 2 · output 3' } }, { label: 'Search', value: '$0.10', hint: null, money: true }], note: null }],
  };
  const now = report([{ ...card('deepseek', 5, figures), meters: [{ id: 'deepseek-m', used: 5, unit: 'usd', money: true }] }], { deepseek: ago(MIN) });
  writeUsageCache(storage, now, { basePath: '/', relayId: 'relay-a', now: NOW });
  assert.deepEqual(readUsageCache(storage, { relayId: 'relay-a' }).report.providers, now.providers);

  // An entry written before the figures had the fields: nothing is added on the way back.
  const strip = (value) => JSON.parse(JSON.stringify(value, (key, entry) => (key === 'tokens' || key === 'money' ? undefined : entry))); // i18n-ignore: protocol values, not shown
  const before = strip(now);
  writeUsageCache(storage, before, { basePath: '/', relayId: 'relay-b', now: NOW });
  const read = readUsageCache(storage, { relayId: 'relay-b' }).report.providers;
  assert.deepEqual(read, before.providers);
  assert.doesNotMatch(JSON.stringify(read), /"tokens"|"money"/);
});
