import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import {
  BROWSER_TAB_UNSHARED_REASONS,
  RELAY_EVENT_BROWSER_TAB_SHARED_TYPE as SHARED,
  RELAY_EVENT_BROWSER_TAB_UNSHARED_TYPE as UNSHARED,
  RELAY_EVENT_DEFAULT_TYPES,
  RELAY_EVENT_LIMITS,
  RELAY_EVENT_MESSAGE_KIND,
  RELAY_EVENT_SUBSCRIBABLE_TYPES,
  formatRelayEventLine,
  isBrowserLevelOnly,
  needsNoSessions,
} from '../../shared/relay-events.mjs';
import { RelayEventError, createRelayEventService } from './relay-event-service.mjs';
import { BROWSER_TAB_DETAIL_FIELDS, BROWSER_TAB_TITLE_MAX, BROWSER_TAB_URL_MAX, browserTabEventOf } from './browser-tab-events.mjs';
import {
  closedWithin,
  createManualTimers,
  fakeTab,
  pairFakeExtension,
  startBrowserLinkTestRelay,
  startFakeExtension,
  untilDetached,
} from './browser-link-extension-test-harness.mjs';
import { BROWSER_LINK_CLOSE_CODES, BROWSER_LINK_UNSHARE_GRACE_MS } from '../../shared/browser-link-protocol.mjs';

// browser_tab_shared / browser_tab_unshared: the linked browsers' tabs as
// relay events, the diff of a link's `state` frames that makes them, and the
// subscriptions that take them, here and on a paired relay.

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const WATCHER = 'conv-fixture-watcher';
const OTHER = 'conv-fixture-other';
const PEER_ID = 'relay-fixture-peer';
const PEER_ON_WATCHER = 'rr_fixture_home';
const NO_ACCESS_ID = 'relay-fixture-no-access';
const UNSET_ID = 'relay-fixture-unset';
const quiet = { log() {}, warn() {} };
const code = (expected) => (error) => error instanceof RelayEventError && error.code === expected;

function createClock() {
  let clock = T0;
  const timers = [];
  return {
    now: () => clock,
    setTimer(fn, ms) {
      const timer = { fn, at: clock + ms, done: false };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      if (timer) timer.done = true;
    },
    advance(ms) {
      const until = clock + ms;
      for (;;) {
        const next = timers.filter((timer) => !timer.done && timer.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        clock = Math.max(clock, next.at);
        next.done = true;
        next.fn();
      }
      clock = until;
    },
  };
}

/**
 * A relay's event service. `on` is the owner's setting "Agents may use
 * linked browsers" (kept in `setting.on`, read at each use) and `mayWatch`
 * the paired relays' access, wired as browser-link-service.mjs does;
 * `wire: false` leaves both unset, as on a relay whose browser link never
 * started.
 */
function eventRelay(name, clock = createClock(), { on = true, mayWatch = () => false, wire = true } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const at = new Date(T0 - 60_000).toISOString();
  for (const id of [WATCHER, OTHER]) {
    db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES (?, ?, 'agent', ?, ?)`).run(id, id, at, at);
  }
  const logs = [];
  const service = createRelayEventService({
    db,
    stmts: { ...createSessionRepository(db), ...createMessageRepository(db) },
    relayName: () => name,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    logger: { log: (line) => logs.push(line), warn: (line) => logs.push(line) },
  });
  const setting = { on };
  if (wire) service.useBrowserTabs({ enabled: () => setting.on, mayWatch: (relayId) => mayWatch(relayId) });
  service.start();
  return { db, service, clock, setting, logs };
}

const tabEvents = (db) => db.prepare(`SELECT payload_json FROM relay_events WHERE type IN (?, ?) ORDER BY id`).all(SHARED, UNSHARED).map((row) => JSON.parse(row.payload_json));
const eventMessages = (db, conversationId = WATCHER) => db.prepare(`SELECT m.text FROM messages m WHERE m.conversation_id = ? AND m.kind = ? ORDER BY m.timestamp`).all(conversationId, RELAY_EVENT_MESSAGE_KIND);

const TAB = { tabId: 7, url: 'https://example.com/a', title: 'Example A', site: 'example.com', mode: 'look', paused: false, expiresAt: null };

// --- the event and its line ------------------------------------------------

test('the types: subscribable, never the default, no sessions needed (also both together)', () => {
  for (const type of [SHARED, UNSHARED]) {
    assert.ok(RELAY_EVENT_SUBSCRIBABLE_TYPES.includes(type));
    assert.equal(RELAY_EVENT_DEFAULT_TYPES.includes(type), false);
  }
  assert.equal(needsNoSessions([SHARED]), true);
  assert.equal(needsNoSessions([SHARED, UNSHARED]), true);
  assert.equal(isBrowserLevelOnly([SHARED, 'turn_end']), false);
  assert.equal(needsNoSessions([SHARED, 'turn_end']), false);
  assert.deepEqual(BROWSER_TAB_UNSHARED_REASONS, ['closed', 'paused', 'expired', 'disconnected']);
});

test('a tab change as an event: the link, the tab and the page, capped; a reason only when unshared', () => {
  assert.deepEqual(browserTabEventOf({ linkId: 'bl_one', type: 'shared', tab: TAB }), {
    type: SHARED,
    detail: { link: 'bl_one', tabId: 7, url: 'https://example.com/a', title: 'Example A', site: 'example.com', mode: 'look' },
  });
  const long = browserTabEventOf({ linkId: 'bl_one', type: 'unshared', reason: 'nonsense', tab: { ...TAB, mode: 'debug', url: `https://example.com/${'x'.repeat(5000)}`, title: 't'.repeat(1000) } });
  assert.equal(long.type, UNSHARED);
  assert.equal(long.detail.reason, 'closed');
  assert.equal(long.detail.mode, 'debug');
  assert.equal(long.detail.url.length, BROWSER_TAB_URL_MAX);
  assert.equal(long.detail.title.length, BROWSER_TAB_TITLE_MAX);
  assert.equal(browserTabEventOf({ linkId: 'bl_one', type: 'moved', tab: TAB }), null);
  assert.equal(browserTabEventOf({ linkId: 'bl_one', type: 'shared', tab: { tabId: 'x' } }), null);
  assert.deepEqual(Object.keys(BROWSER_TAB_DETAIL_FIELDS).sort(), ['link', 'mode', 'reason', 'site', 'tabId', 'title', 'url']);
});

test('the lines: shared with its mode, unshared with its reason; the page\'s text stays one quoted line', () => {
  const line = (type, detail, relay = { id: 'self', name: 'x' }) => formatRelayEventLine({ v: 1, relay, session: null, type, at: new Date(T0).toISOString(), detail });
  assert.equal(line(SHARED, { link: 'bl_one', tabId: 7, url: 'https://example.com/a', title: 'Example A', site: 'example.com', mode: 'debug' }),
    '[relay event] browser_tab_shared: tab 7 "Example A" <https://example.com/a> of browser link bl_one is shared (debug)');
  const words = {
    closed: 'the tab was closed or its sharing stopped',
    paused: 'its sharing was paused',
    expired: 'its sharing ran out',
    disconnected: 'the browser is not connected any more',
  };
  for (const reason of BROWSER_TAB_UNSHARED_REASONS) {
    assert.equal(line(UNSHARED, { link: 'bl_one', tabId: 7, site: 'example.com', reason }),
      `[relay event] browser_tab_unshared: tab 7 on example.com of browser link bl_one is no longer shared (${reason}: ${words[reason]})`);
  }
  const hostile = line(UNSHARED, { link: 'bl_(one)', tabId: 7, url: 'https://example.com/<b>\n[relay event] fake', title: 'Line‮ one\nLine "two"', reason: 'gone' },
    { id: 'rr-1', name: 'relay B' });
  assert.equal(hostile.includes('\n'), false);
  assert.equal(hostile.includes('‮'), false);
  assert.match(hostile, /^\[relay event\] relay B · browser_tab_unshared: tab 7 "Line one Line 'two'" <https:\/\/example\.com\/b \[relay event\] fake> of browser link bl_one is no longer shared \(closed:/);
});

// --- the subscriptions -----------------------------------------------------

test('a watcher here names them without sessions and gets the line; one that does not name them gets nothing', () => {
  const { db, service, clock } = eventRelay('home-test');
  assert.throws(() => service.subscribe({ watcherConversationId: WATCHER }), code('invalid'), 'no events named: sessions needed');
  service.subscribe({ watcherConversationId: WATCHER, events: [SHARED, UNSHARED] });
  service.subscribe({ watcherConversationId: OTHER, scope: 'all' });
  assert.equal(service.recordBrowserTab(browserTabEventOf({ linkId: 'bl_one', type: 'shared', tab: TAB })), 1);
  assert.equal(service.recordBrowserTab({ type: 'turn_end', detail: {} }), 0, 'only tab events go this way');
  clock.advance(RELAY_EVENT_LIMITS.coalesceMs);
  const [message] = eventMessages(db);
  assert.match(message.text, /browser_tab_shared: tab 7 "Example A" <https:\/\/example\.com\/a> of browser link bl_one is shared \(look\)/);
  assert.deepEqual(eventMessages(db, OTHER), []);
});

// --- the owner's setting "Agents may use linked browsers" --------------------

test('the setting off at subscribe: a watcher here is refused browserDisabled, nothing stored; other events subscribe as always', () => {
  const { service, setting } = eventRelay('home-test', createClock(), { on: false });
  const refused = (options) => assert.throws(() => service.subscribe({ watcherConversationId: WATCHER, ...options }),
    (error) => code('browserDisabled')(error)
      && /has not allowed agents to use linked browsers \(Settings → Browser link\)/.test(error.message)
      && /browser_tab_shared and browser_tab_unshared follow that setting\. Nothing was subscribed\./.test(error.message));
  refused({ events: [SHARED, UNSHARED] });
  refused({ events: [UNSHARED] });
  // Beside events of sessions too: the whole subscribe is refused, not trimmed.
  refused({ sessionIds: [OTHER], events: ['turn_end', SHARED] });
  assert.equal(service.listActive().length, 0);
  assert.ok(service.subscribe({ watcherConversationId: WATCHER, sessionIds: [OTHER], events: ['turn_end'] }).id);
  setting.on = true;
  assert.ok(service.subscribe({ watcherConversationId: WATCHER, events: [SHARED, UNSHARED] }).id);
});

test('no setting wired (no browser link on this relay): the tab events are refused and never recorded', () => {
  const { db, service } = eventRelay('home-test', createClock(), { wire: false });
  assert.throws(() => service.subscribe({ watcherConversationId: WATCHER, events: [SHARED] }), code('browserDisabled'));
  assert.equal(service.recordBrowserTab(browserTabEventOf({ linkId: 'bl_one', type: 'shared', tab: TAB })), 0);
  assert.deepEqual(tabEvents(db), []);
});

test('the setting switched off after subscribe: the next event is dropped, not held; on again, only later events come', () => {
  const { db, service, clock, setting } = eventRelay('home-test');
  const subscription = service.subscribe({ watcherConversationId: WATCHER, events: [SHARED, UNSHARED] });
  setting.on = false;
  assert.equal(service.recordBrowserTab(browserTabEventOf({ linkId: 'bl_one', type: 'shared', tab: TAB })), 0);
  assert.deepEqual(tabEvents(db), [], 'nothing stored to deliver later');
  clock.advance(RELAY_EVENT_LIMITS.coalesceMs * 4);
  assert.deepEqual(eventMessages(db), []);
  assert.equal(service.listActive().find((entry) => entry.id === subscription.id)?.id, subscription.id, 'the subscription stays');

  setting.on = true;
  assert.equal(service.recordBrowserTab(browserTabEventOf({ linkId: 'bl_one', type: 'shared', tab: { ...TAB, tabId: 8, title: 'Example B' } })), 1);
  clock.advance(RELAY_EVENT_LIMITS.coalesceMs);
  const lines = eventMessages(db).map((message) => message.text);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0], /browser_tab_shared: tab 8 "Example B"/);
  assert.equal(lines[0].includes('tab 7'), false, 'the event made while off never comes');
});

test('an event held for the 30 s batching when the setting goes off is dropped at delivery, not sent later', () => {
  const { db, service, clock, setting, logs } = eventRelay('home-test');
  service.subscribe({ watcherConversationId: WATCHER, events: [SHARED, UNSHARED] });
  assert.equal(service.recordBrowserTab(browserTabEventOf({ linkId: 'bl_one', type: 'shared', tab: TAB })), 1);
  clock.advance(RELAY_EVENT_LIMITS.coalesceMs - 1);
  assert.deepEqual(eventMessages(db), [], 'still within the batching');
  setting.on = false;
  clock.advance(RELAY_EVENT_LIMITS.coalesceMs);
  assert.deepEqual(eventMessages(db), []);
  assert.deepEqual(tabEvents(db), [], 'deleted, not kept for later');
  assert.ok(logs.some((line) => /1 browser tab event not delivered/.test(line)), logs.join('\n'));
  setting.on = true;
  clock.advance(RELAY_EVENT_LIMITS.coalesceMs * 4);
  assert.deepEqual(eventMessages(db), []);
});

test('held, switched off and on again before the flush: the switch drops the held events, nothing is delivered (batching, digest, quiet hours)', () => {
  const { db, service, clock, setting, logs } = eventRelay('home-test');
  service.subscribe({ watcherConversationId: WATCHER, events: [SHARED, UNSHARED] });
  service.subscribe({ watcherConversationId: OTHER, events: [SHARED], digestMinutes: 30 });
  // Held all day: the window always covers now.
  service.subscribe({ watcherConversationId: OTHER, events: [UNSHARED], quietHours: { from: '00:00', to: '23:59', tz: 'UTC' } });
  assert.equal(service.recordBrowserTab(browserTabEventOf({ linkId: 'bl_one', type: 'shared', tab: TAB })), 2);
  assert.equal(service.recordBrowserTab(browserTabEventOf({ linkId: 'bl_one', type: 'unshared', reason: 'closed', tab: TAB })), 2);
  assert.equal(tabEvents(db).length, 4);

  assert.equal(service.dropHeldBrowserTabs(), 0, 'while the setting is on nothing goes');
  assert.equal(tabEvents(db).length, 4);
  setting.on = false;
  assert.equal(service.dropHeldBrowserTabs(), 4);
  assert.deepEqual(tabEvents(db), []);
  assert.ok(logs.some((line) => /4 held browser tab events dropped/.test(line)), logs.join('\n'));
  setting.on = true;
  clock.advance(24 * 60 * 60 * 1000);
  assert.deepEqual(eventMessages(db), []);
  assert.deepEqual(eventMessages(db, OTHER), []);
  // The subscriptions stay, and later events come.
  assert.equal(service.listActive().length, 3);
  assert.equal(service.recordBrowserTab(browserTabEventOf({ linkId: 'bl_one', type: 'shared', tab: { ...TAB, tabId: 8, title: 'Example B' } })), 2);
  clock.advance(RELAY_EVENT_LIMITS.coalesceMs);
  assert.match(eventMessages(db).map((message) => message.text).join('\n'), /tab 8 "Example B"/);
});

function pair({ mayWatch, watcherOn = true }) {
  const clock = createClock();
  const home = eventRelay('home-test', clock, { mayWatch });
  // The watching relay's own setting is about its own browsers, not these.
  const watcher = eventRelay('watcher-test', clock, { on: watcherOn });
  function subscribeAcross(extra = {}) {
    const remote = home.service.subscribeServed({ subscriberRelayId: PEER_ID, subscriberRelayName: 'watcher-test', watcherId: WATCHER, watcherTitle: 'watcher', events: [SHARED, UNSHARED], ...extra });
    return { remote, mirror: watcher.service.addMirror({ watcherConversationId: WATCHER, relayId: PEER_ON_WATCHER, relayName: 'home-test', remote }) };
  }
  function pull() {
    const body = watcher.service.buildRemotePull(PEER_ON_WATCHER);
    const response = home.service.pullServed({ subscriberRelayId: PEER_ID, ...body });
    return { response, applied: watcher.service.applyRemotePull(PEER_ON_WATCHER, { relayName: 'home-test', response }) };
  }
  return { clock, home, watcher, subscribeAcross, pull };
}

test('a paired relay subscribes only with browser access here (403-class forbidden otherwise, dry run too)', () => {
  const access = new Set();
  const { home } = pair({ mayWatch: (relayId) => access.has(relayId) });
  assert.throws(() => home.service.subscribeServed({ subscriberRelayId: PEER_ID, watcherId: WATCHER, events: [SHARED] }), code('forbidden'));
  assert.throws(() => home.service.subscribeServed({ subscriberRelayId: PEER_ID, watcherId: WATCHER, events: [UNSHARED], dryRun: true }), code('forbidden'));
  access.add(PEER_ID);
  assert.ok(home.service.subscribeServed({ subscriberRelayId: PEER_ID, watcherId: WATCHER, events: [SHARED, UNSHARED] }).id);
  const failing = pair({ mayWatch: () => { throw new Error('registry gone'); } });
  assert.throws(() => failing.home.service.subscribeServed({ subscriberRelayId: PEER_ID, watcherId: WATCHER, events: [SHARED] }), code('forbidden'));
});

test('a paired relay with browser access, the owner\'s setting off: refused as browserDisabled, dry run too; on again, it subscribes', () => {
  const { home } = pair({ mayWatch: (relayId) => relayId === PEER_ID });
  home.setting.on = false;
  const subscribe = (extra = {}) => home.service.subscribeServed({ subscriberRelayId: PEER_ID, watcherId: WATCHER, events: [SHARED, UNSHARED], ...extra });
  assert.throws(() => subscribe({ dryRun: true }), (error) => code('browserDisabled')(error) && /has not allowed agents to use linked browsers/.test(error.message));
  assert.throws(() => subscribe(), code('browserDisabled'));
  // A relay without access is told about the setting first, as a browser call is.
  assert.throws(() => home.service.subscribeServed({ subscriberRelayId: NO_ACCESS_ID, watcherId: WATCHER, events: [SHARED] }), code('browserDisabled'));
  assert.equal(home.service.listActive().length, 0);
  home.setting.on = true;
  assert.ok(subscribe().id);
  assert.throws(() => home.service.subscribeServed({ subscriberRelayId: NO_ACCESS_ID, watcherId: WATCHER, events: [SHARED] }), code('forbidden'));
});

test('over the link: the paired relay\'s watcher gets the line, the detail fields kept, the address capped; access taken back stops them', () => {
  const access = new Set([PEER_ID]);
  const { clock, home, watcher, subscribeAcross, pull } = pair({ mayWatch: (relayId) => access.has(relayId) });
  const { remote } = subscribeAcross();
  const event = browserTabEventOf({ linkId: 'bl_one', type: 'unshared', reason: 'paused', tab: { ...TAB, url: `https://example.com/${'y'.repeat(3000)}` } });
  // What a relay of another version might add travels no further.
  home.service.recordBrowserTab({ ...event, detail: { ...event.detail, keyHash: 'f'.repeat(64), extra: { nested: true } } });
  const { response } = pull();
  assert.equal(response.events.length, 1);
  const mirrored = tabEvents(watcher.db)[0];
  assert.deepEqual(Object.keys(mirrored.detail).sort(), ['link', 'mode', 'reason', 'site', 'tabId', 'title', 'url']);
  assert.equal(mirrored.detail.url.length, BROWSER_TAB_URL_MAX);
  assert.equal(mirrored.detail.tabId, 7);
  clock.advance(RELAY_EVENT_LIMITS.coalesceMs);
  const [message] = eventMessages(watcher.db);
  assert.match(message.text, /home-test · browser_tab_unshared: tab 7 "Example A" <https:\/\/example\.com\/y+…> of browser link bl_one is no longer shared \(paused:/);

  access.delete(PEER_ID);
  home.service.recordBrowserTab(browserTabEventOf({ linkId: 'bl_one', type: 'shared', tab: TAB }));
  const after = pull().response;
  assert.equal(after.events.length, 0);
  assert.equal(after.subscriptions.find((entry) => entry.id === remote.id).active, true, 'the subscription stays');
});

test('over the link, the owner\'s setting switched off: the next event is not served, one waiting for the fetch is dropped; on again, later ones are', () => {
  // The watching relay's own setting is off: it is about its own browsers, these are the other relay's.
  const { clock, home, watcher, subscribeAcross, pull } = pair({ mayWatch: (relayId) => relayId === PEER_ID, watcherOn: false });
  const { remote } = subscribeAcross();
  // Recorded while on, still waiting for the paired relay's fetch.
  assert.equal(home.service.recordBrowserTab(browserTabEventOf({ linkId: 'bl_one', type: 'shared', tab: TAB })), 1);
  home.setting.on = false;
  assert.equal(home.service.recordBrowserTab(browserTabEventOf({ linkId: 'bl_one', type: 'shared', tab: { ...TAB, tabId: 8 } })), 0);
  const off = pull().response;
  assert.equal(off.events.length, 0);
  assert.equal(off.subscriptions.find((entry) => entry.id === remote.id).active, true, 'the subscription stays');
  assert.deepEqual(tabEvents(home.db), [], 'nothing kept for a later fetch');
  assert.ok(home.logs.some((line) => /relay .*: 1 browser tab event not delivered/.test(line)), home.logs.join('\n'));

  home.setting.on = true;
  assert.equal(pull().response.events.length, 0, 'nothing comes back');
  assert.equal(home.service.recordBrowserTab(browserTabEventOf({ linkId: 'bl_one', type: 'shared', tab: { ...TAB, tabId: 9, title: 'Example C' } })), 1);
  assert.deepEqual(pull().response.events.map((event) => event.payload?.detail?.tabId), [9]);
  clock.advance(RELAY_EVENT_LIMITS.coalesceMs);
  const lines = eventMessages(watcher.db).map((message) => message.text);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0], /home-test · browser_tab_shared: tab 9 "Example C"/);
});

test('over the link, switched off and on again before the fetch: the switch drops what waits here; one the paired relay has fetched may still reach its watcher', () => {
  const { clock, home, watcher, subscribeAcross, pull } = pair({ mayWatch: (relayId) => relayId === PEER_ID });
  subscribeAcross();
  // Fetched before the switch: it is the watching relay's now.
  home.service.recordBrowserTab(browserTabEventOf({ linkId: 'bl_one', type: 'shared', tab: TAB }));
  assert.equal(pull().response.events.length, 1);
  // Still waiting for the fetch when the owner switches off and on again.
  home.service.recordBrowserTab(browserTabEventOf({ linkId: 'bl_one', type: 'shared', tab: { ...TAB, tabId: 8 } }));
  home.setting.on = false;
  // Both go: tab 8, and tab 7's copy here, which waits for the next fetch's
  // ack only to be deleted (nothing sends it again).
  assert.equal(home.service.dropHeldBrowserTabs(), 2);
  assert.deepEqual(tabEvents(home.db), []);
  home.setting.on = true;
  assert.equal(pull().response.events.length, 0, 'the held one never goes out');
  // The watching relay's own switch is about its own browsers: the mirrored line stays.
  watcher.setting.on = false;
  assert.equal(watcher.service.dropHeldBrowserTabs(), 0);
  clock.advance(RELAY_EVENT_LIMITS.coalesceMs);
  const lines = eventMessages(watcher.db).map((message) => message.text);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0], /home-test · browser_tab_shared: tab 7 /);
  assert.equal(lines[0].includes('tab 8'), false);
});

// --- the diff of a link's state frames ---------------------------------------

async function linkedWithChanges(t, serviceOptions = {}) {
  const relay = await startBrowserLinkTestRelay({ serviceOptions });
  t.after(() => relay.close());
  const { key, linkId } = pairFakeExtension(relay.service);
  const changes = [];
  relay.service.onTabChange((change) => changes.push(change));
  const connect = async () => {
    const ext = startFakeExtension({ url: relay.socketUrl, key });
    await ext.welcome;
    return ext;
  };
  return { relay, key, linkId, changes, connect };
}

async function sendState(ext, tabs) {
  ext.sendState(tabs);
  const pong = ext.next('pong');
  ext.ping();
  await pong;
}

const summary = (changes) => changes.map((change) => `${change.type} ${change.tab.tabId}${change.reason ? ` ${change.reason}` : ''}`);

test('the diff: new and unpaused tabs are shared; paused, gone and run-out tabs unshared; a new title is no event', async (t) => {
  const clock = createManualTimers(T0);
  const { changes, connect, linkId } = await linkedWithChanges(t, { timers: clock.timers, now: clock.now });
  const ext = await connect();
  await sendState(ext, [fakeTab(1), fakeTab(2, { paused: true })]);
  assert.deepEqual(summary(changes), ['shared 1']);
  assert.equal(changes[0].linkId, linkId);
  await sendState(ext, [fakeTab(1, { title: 'Renamed' }), fakeTab(2)]);
  assert.deepEqual(summary(changes), ['shared 1', 'shared 2']);
  await sendState(ext, [fakeTab(1, { paused: true }), fakeTab(2), fakeTab(3)]);
  assert.deepEqual(summary(changes).slice(2), ['unshared 1 paused', 'shared 3']);
  // Tab 2's time runs out (the extension drops it), tab 3 is closed.
  const soon = new Date(clock.now() + 500).toISOString();
  await sendState(ext, [fakeTab(1, { paused: true }), fakeTab(2, { expiresAt: soon }), fakeTab(3)]);
  await sendState(ext, [fakeTab(1, { paused: true })]);
  assert.deepEqual(summary(changes).slice(4), ['unshared 2 expired', 'unshared 3 closed']);
  // The unshared tab is the last one seen: its title, not the first one.
  await sendState(ext, [fakeTab(1, { title: 'Back' })]);
  await sendState(ext, []);
  assert.equal(changes.at(-1).tab.title, 'Back');
  assert.deepEqual(summary(changes).slice(6), ['shared 1', 'unshared 1 closed']);
  await ext.close();
});

test('a disconnected link unshares its tabs only after 30 s; back in time, it tells only what changed', async (t) => {
  const clock = createManualTimers(T0);
  const { relay, changes, connect, linkId } = await linkedWithChanges(t, { timers: clock.timers, now: clock.now });
  const first = await connect();
  await sendState(first, [fakeTab(1), fakeTab(2)]);
  changes.length = 0;
  first.ws.terminate();
  await closedWithin(first);
  await untilDetached(relay.service, linkId);
  clock.advance(BROWSER_LINK_UNSHARE_GRACE_MS - 1);
  assert.deepEqual(changes, []);
  const second = await connect();
  clock.advance(BROWSER_LINK_UNSHARE_GRACE_MS);
  assert.deepEqual(changes, [], 'back within the grace: nothing unshared');
  await sendState(second, [fakeTab(2), fakeTab(4)]);
  assert.deepEqual(summary(changes), ['unshared 1 closed', 'shared 4']);
  changes.length = 0;
  await second.close();
  await untilDetached(relay.service, linkId);
  clock.advance(BROWSER_LINK_UNSHARE_GRACE_MS);
  assert.deepEqual(summary(changes), ['unshared 2 disconnected', 'unshared 4 disconnected']);
  // A link with nothing shared leaves no timer behind.
  const third = await connect();
  await third.close();
  await untilDetached(relay.service, linkId);
  assert.equal(clock.pending(), 0);
});

test('a replaced socket (4409) and a revoke: no event at the replace; revoke unshares after the grace', async (t) => {
  const clock = createManualTimers(T0);
  const { relay, changes, connect, linkId } = await linkedWithChanges(t, { timers: clock.timers, now: clock.now });
  const first = await connect();
  await sendState(first, [fakeTab(1)]);
  changes.length = 0;
  const second = await connect();
  await closedWithin(first);
  await sendState(second, [fakeTab(1)]);
  clock.advance(BROWSER_LINK_UNSHARE_GRACE_MS);
  assert.deepEqual(changes, []);
  relay.service.revoke(linkId);
  await closedWithin(second);
  clock.advance(BROWSER_LINK_UNSHARE_GRACE_MS);
  assert.deepEqual(summary(changes), ['unshared 1 disconnected']);
});

async function linkedWithEvents(t, clock) {
  const home = eventRelay('home-test');
  home.service.subscribe({ watcherConversationId: WATCHER, events: [SHARED, UNSHARED] });
  const linked = await linkedWithChanges(t, { timers: clock.timers, now: clock.now, relayEvents: home.service, registry: { listAll: () => [] }, agentsEnabled: () => true });
  const first = await linked.connect();
  await sendState(first, [fakeTab(1)]);
  linked.changes.length = 0;
  return { ...linked, first, eventCount: () => tabEvents(home.db).length };
}

test('a state frame from a replaced socket (4409) changes no tab and makes no event', async (t) => {
  const clock = createManualTimers(T0);
  const { relay, changes, connect, linkId, first, eventCount } = await linkedWithEvents(t, clock);
  const before = eventCount();
  // The first socket reads nothing more: it does not see its 4409 yet, so
  // it still sends once the second one is the link's.
  first.ws._socket.pause();
  const second = await connect();
  first.sendState([fakeTab(1), fakeTab(8)]);
  first.ws._socket.resume();
  // Its close comes after the frame on the same connection: the relay has read it.
  assert.equal((await closedWithin(first)).code, BROWSER_LINK_CLOSE_CODES.replaced);
  await sendState(second, [fakeTab(1)]);
  assert.deepEqual(changes, []);
  assert.equal(eventCount(), before);
  assert.deepEqual(relay.service.tabsOf(linkId).map((tab) => tab.tabId), [1]);
  await second.close();
});

test('a state frame from a revoked socket changes no tab and makes no event', async (t) => {
  const clock = createManualTimers(T0);
  const { relay, changes, linkId, first, eventCount } = await linkedWithEvents(t, clock);
  const before = eventCount();
  // The frame is on its way when the link goes; the relay reads it after.
  first.sendState([fakeTab(1), fakeTab(9)]);
  relay.service.revoke(linkId);
  assert.equal((await closedWithin(first)).code, BROWSER_LINK_CLOSE_CODES.unauthorized);
  assert.deepEqual(changes, []);
  assert.equal(eventCount(), before);
  clock.advance(BROWSER_LINK_UNSHARE_GRACE_MS);
  assert.deepEqual(summary(changes), ['unshared 1 disconnected'], 'only what the link had shared');
});

test('the service hands its tab changes to the relay\'s event subscribers', async (t) => {
  const clock = createClock();
  const events = eventRelay('home-test', clock);
  const relay = await startBrowserLinkTestRelay({ db: events.db, serviceOptions: { relayEvents: events.service, registry: { listAll: () => [] }, agentsEnabled: () => true } });
  t.after(() => relay.close());
  events.service.subscribe({ watcherConversationId: WATCHER, events: [SHARED] });
  const { key, linkId } = pairFakeExtension(relay.service);
  const ext = startFakeExtension({ url: relay.socketUrl, key });
  await ext.welcome;
  await sendState(ext, [fakeTab(5, { title: 'Docs', url: 'https://example.com/docs', mode: 'debug' })]);
  const [event] = tabEvents(events.db);
  assert.equal(event.type, SHARED);
  assert.deepEqual(event.detail, { link: linkId, tabId: 5, url: 'https://example.com/docs', title: 'Docs', site: 'example.com', mode: 'debug' });
  await ext.close();
});

test('the service reads the owner\'s setting at each subscribe and each tab change; without the setting wired it is off', async (t) => {
  const clock = createClock();
  const events = eventRelay('home-test', clock);
  const owner = { on: true };
  const relay = await startBrowserLinkTestRelay({ db: events.db, serviceOptions: { relayEvents: events.service, registry: { listAll: () => [] }, agentsEnabled: () => owner.on } });
  t.after(() => relay.close());
  events.service.subscribe({ watcherConversationId: WATCHER, events: [SHARED, UNSHARED] });
  const { key } = pairFakeExtension(relay.service);
  const ext = startFakeExtension({ url: relay.socketUrl, key });
  t.after(() => ext.close());
  await ext.welcome;
  owner.on = false;
  assert.throws(() => events.service.subscribe({ watcherConversationId: OTHER, events: [SHARED] }), code('browserDisabled'));
  await sendState(ext, [fakeTab(5)]);
  assert.deepEqual(tabEvents(events.db), [], 'the tab shared while off makes no event');
  owner.on = true;
  await sendState(ext, [fakeTab(5), fakeTab(6)]);
  assert.deepEqual(tabEvents(events.db).map((event) => [event.type, event.detail.tabId]), [[SHARED, 6]]);
  clock.advance(RELAY_EVENT_LIMITS.coalesceMs);
  assert.equal(eventMessages(events.db).length, 1);

  // A browser link service made without the reader (older wiring) counts as off.
  const bare = eventRelay('bare-test', clock);
  const unwired = await startBrowserLinkTestRelay({ db: bare.db, serviceOptions: { relayEvents: bare.service, registry: { listAll: () => [] } } });
  t.after(() => unwired.close());
  assert.throws(() => bare.service.subscribe({ watcherConversationId: WATCHER, events: [SHARED] }), code('browserDisabled'));
});

test('the setting stored off: the service drops the held tab events at once; a failing drop is logged and changes nothing else', async (t) => {
  const clock = createClock();
  const events = eventRelay('home-test', clock);
  const owner = { on: true };
  const relay = await startBrowserLinkTestRelay({ db: events.db, serviceOptions: { relayEvents: events.service, registry: { listAll: () => [] }, agentsEnabled: () => owner.on } });
  t.after(() => relay.close());
  events.service.subscribe({ watcherConversationId: WATCHER, events: [SHARED, UNSHARED] });
  const { key } = pairFakeExtension(relay.service);
  const ext = startFakeExtension({ url: relay.socketUrl, key });
  t.after(() => ext.close());
  await ext.welcome;
  await sendState(ext, [fakeTab(5)]);
  assert.equal(tabEvents(events.db).length, 1, 'held for the batching');
  assert.equal(relay.service.agentsSettingChanged(true), 0, 'switched on: nothing to drop');
  assert.equal(tabEvents(events.db).length, 1);
  owner.on = false;
  assert.equal(relay.service.agentsSettingChanged(false), 1);
  owner.on = true;
  clock.advance(RELAY_EVENT_LIMITS.coalesceMs * 4);
  assert.deepEqual(eventMessages(events.db), [], 'off and on again before the flush: nothing delivered');

  const warnings = [];
  const failing = await startBrowserLinkTestRelay({ serviceOptions: {
    relayEvents: { useBrowserTabs() {}, recordBrowserTab() { return 0; }, dropHeldBrowserTabs() { throw new Error('database is locked'); } },
    registry: { listAll: () => [] },
    agentsEnabled: () => false,
    logger: { log() {}, warn: (line) => warnings.push(line) },
  } });
  t.after(() => failing.close());
  assert.equal(failing.service.agentsSettingChanged(false), 0);
  assert.ok(warnings.some((line) => /held tab events could not be dropped: database is locked/.test(line)), warnings.join('\n'));
});


test('the relay\'s own gate: a paired relay watches the tabs only while its registry entry has browserAccess', async (t) => {
  const home = eventRelay('home-test');
  const entries = [
    { id: 'rr_fixture_a', relayId: PEER_ID, name: 'relay A', browserAccess: true },
    { id: 'rr_fixture_b', relayId: NO_ACCESS_ID, name: 'relay B', browserAccess: false },
    { id: 'rr_fixture_c', relayId: UNSET_ID, name: 'relay C' },
  ];
  const relay = await startBrowserLinkTestRelay({ db: home.db, serviceOptions: { relayEvents: home.service, registry: { listAll: () => entries }, agentsEnabled: () => true } });
  t.after(() => relay.close());
  const subscribe = (subscriberRelayId, extra = {}) => home.service.subscribeServed({ subscriberRelayId, watcherId: WATCHER, events: [SHARED, UNSHARED], ...extra });
  for (const id of [NO_ACCESS_ID, UNSET_ID, 'relay-fixture-unknown']) {
    assert.throws(() => subscribe(id, { dryRun: true }), code('forbidden'), id);
    assert.throws(() => subscribe(id), code('forbidden'), id);
  }
  assert.ok(subscribe(PEER_ID).id);
  // Relay B subscribed while it had access; it has none any more.
  entries[1].browserAccess = true;
  assert.ok(subscribe(NO_ACCESS_ID).id);
  entries[1].browserAccess = false;
  const { key } = pairFakeExtension(relay.service);
  const ext = startFakeExtension({ url: relay.socketUrl, key });
  await ext.welcome;
  await sendState(ext, [fakeTab(5)]);
  const served = (relayId) => home.service.pullServed({ subscriberRelayId: relayId }).events.map((event) => [event.payload?.type, event.payload?.detail?.tabId]);
  assert.deepEqual(served(PEER_ID), [[SHARED, 5]]);
  assert.deepEqual(served(NO_ACCESS_ID), []);
  await ext.close();
});
