import test from 'node:test';
import assert from 'node:assert/strict';

import { BROWSER_LINKS_TABLE } from '../migrations/0051-browser-links.mjs';
import { BROWSER_LINK_LOCKOUT_LIMIT } from './browser-link-service.mjs';
import { browserLinkKeyHash, extensionProof } from './browser-link-crypto.mjs';
import {
  FAKE_EXTENSION_ID,
  OTHER_FAKE_EXTENSION_ID,
  closedWithin,
  createManualTimers,
  fakeTab,
  pairFakeExtension,
  startBrowserLinkTestRelay,
  startFakeExtension,
  untilDetached,
} from './browser-link-extension-test-harness.mjs';
import {
  BROWSER_ERROR_CODES,
  BROWSER_LINK_CLOSE_CODES,
  BROWSER_LINK_HELLO_TIMEOUT_MS,
  BROWSER_LINK_IDLE_MS,
  BROWSER_LINK_MAX_FRAME_BYTES,
  BROWSER_LINK_PROTOCOL_VERSION,
} from '../../shared/browser-link-protocol.mjs';

// The browser link's socket with a fake extension: a real `ws` client over
// loopback that speaks the frames (browser-link-extension-test-harness.mjs).

async function relayWith(t, options = {}) {
  const relay = await startBrowserLinkTestRelay(options);
  t.after(() => relay.close());
  return relay;
}

async function linked(t, options = {}) {
  const relay = await relayWith(t, options);
  const { key, linkId } = pairFakeExtension(relay.service);
  return { relay, key, linkId };
}

/** Waits until the relay has read everything sent before (a ping's pong). */
async function roundTrip(ext) {
  const pong = ext.next('pong');
  ext.ping();
  await pong;
}

const caller = { relay: '', conversationId: 'conv-a', title: 'A session' };

test('a good handshake: challenge, hello with the proof, welcome with the relay\'s proof; the link is connected', async (t) => {
  const { relay, key, linkId } = await linked(t);
  const ext = startFakeExtension({ url: relay.socketUrl, key });
  const welcome = await ext.welcome;
  assert.equal(ext.frames[0].type, 'challenge');
  assert.match(ext.frames[0].nonce, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(welcome.protocol, 1);
  assert.equal(welcome.linkId, linkId);
  assert.deepEqual(welcome.relay, { id: 'relay-a-id', name: 'relay A' });
  assert.deepEqual(welcome.limits, { maxFrameBytes: BROWSER_LINK_MAX_FRAME_BYTES });
  assert.equal(ext.welcomeVerified(), true, 'the relay proved it holds the key hash');
  assert.deepEqual(relay.service.connected().map((link) => link.id), [linkId]);
  assert.ok(relay.service.list()[0].lastSeenAt);
  assert.deepEqual(relay.service.tabsOf(linkId), []);
  await roundTrip(ext);
  await ext.close();
});

test('a wrong proof closes 4401; ten a minute lock the socket (4429), the right proof too', async (t) => {
  const { relay, key } = await linked(t);
  for (let i = 0; i < BROWSER_LINK_LOCKOUT_LIMIT - 1; i += 1) {
    const ext = startFakeExtension({ url: relay.socketUrl, key, hello: { proof: 'ab'.repeat(32) } });
    assert.equal((await closedWithin(ext)).code, BROWSER_LINK_CLOSE_CODES.unauthorized, `attempt ${i}`);
  }
  const last = startFakeExtension({ url: relay.socketUrl, key, hello: { proof: 'cd'.repeat(32) } });
  assert.equal((await closedWithin(last)).code, BROWSER_LINK_CLOSE_CODES.locked);
  const right = startFakeExtension({ url: relay.socketUrl, key });
  assert.equal((await closedWithin(right)).code, BROWSER_LINK_CLOSE_CODES.locked);
  assert.equal(await right.welcome, null);
  // Pairing shares the lockout.
  const code = relay.service.createPairingCode().code;
  assert.equal(relay.service.pair({ code, extensionId: FAKE_EXTENSION_ID }).status, 429);
});

test('the lockout opens again after its minute', async (t) => {
  const clock = createManualTimers();
  const { relay, key } = await linked(t, { serviceOptions: { timers: clock.timers, now: clock.now } });
  for (let i = 0; i < BROWSER_LINK_LOCKOUT_LIMIT; i += 1) {
    await closedWithin(startFakeExtension({ url: relay.socketUrl, key, hello: { proof: 'ef'.repeat(32) } }));
  }
  assert.equal((await closedWithin(startFakeExtension({ url: relay.socketUrl, key }))).code, BROWSER_LINK_CLOSE_CODES.locked);
  clock.advance(60_000);
  const ext = startFakeExtension({ url: relay.socketUrl, key });
  assert.ok(await ext.welcome);
  await ext.close();
});

test('protocol errors close 4400: a key in hello, a bad nonce, another protocol, no hello, not JSON', async (t) => {
  const { relay, key } = await linked(t);
  const cases = [
    { hello: { key } },
    { hello: { nonce: 'short' } },
    { hello: { nonce: 'has spaces and is long enough to pass' } },
    { hello: { protocol: 2 } },
  ];
  for (const { hello } of cases) {
    const ext = startFakeExtension({ url: relay.socketUrl, key, hello });
    assert.equal((await closedWithin(ext)).code, BROWSER_LINK_CLOSE_CODES.protocol, JSON.stringify(Object.keys(hello)));
  }
  const ping = startFakeExtension({ url: relay.socketUrl, key, autoHello: false });
  await ping.next('challenge');
  ping.ping();
  assert.equal((await closedWithin(ping)).code, BROWSER_LINK_CLOSE_CODES.protocol);
  const junk = startFakeExtension({ url: relay.socketUrl, key, autoHello: false });
  await junk.next('challenge');
  junk.send('not json');
  assert.equal((await closedWithin(junk)).code, BROWSER_LINK_CLOSE_CODES.protocol);
  // None of them counted toward the lockout.
  const ext = startFakeExtension({ url: relay.socketUrl, key });
  assert.ok(await ext.welcome);
  await ext.close();
});

test('a first frame that is no hello closes 4400 even with a hello\'s fields and the right proof; it counts toward no lockout', async (t) => {
  const { relay, key } = await linked(t);
  for (let i = 0; i < BROWSER_LINK_LOCKOUT_LIMIT; i += 1) {
    const ext = startFakeExtension({ url: relay.socketUrl, key, autoHello: false });
    const { nonce } = await ext.next('challenge');
    // The right proof first, wrong ones after: read as a hello, the first would welcome and the rest would lock.
    const proof = i === 0 ? extensionProof(browserLinkKeyHash(key), nonce) : 'ab'.repeat(32);
    ext.send({
      type: 'state',
      protocol: BROWSER_LINK_PROTOCOL_VERSION,
      nonce: ext.extensionNonce,
      proof,
      extension: { id: FAKE_EXTENSION_ID, version: '1.0.0' },
      tabs: [fakeTab(1)],
    });
    assert.equal(await ext.welcome, null, `attempt ${i}: no welcome`);
    assert.deepEqual(await closedWithin(ext), { code: BROWSER_LINK_CLOSE_CODES.protocol, reason: 'hello expected' }, `attempt ${i}`);
  }
  const ext = startFakeExtension({ url: relay.socketUrl, key });
  assert.ok(await ext.welcome, 'the lockout counted none of them');
  await ext.close();
});

test('the whole handshake within 5 s, else 4401', async (t) => {
  const clock = createManualTimers();
  const { relay, key } = await linked(t, { serviceOptions: { timers: clock.timers, now: clock.now } });
  const ext = startFakeExtension({ url: relay.socketUrl, key, autoHello: false });
  await ext.next('challenge');
  clock.advance(BROWSER_LINK_HELLO_TIMEOUT_MS - 1);
  assert.equal(ext.ws.readyState, 1, 'still open just before the deadline');
  clock.advance(1);
  assert.equal((await closedWithin(ext)).code, BROWSER_LINK_CLOSE_CODES.unauthorized);
});

test('the Origin must be a linked extension\'s: another extension, a web page or none is 4403', async (t) => {
  const { relay, key } = await linked(t);
  for (const origin of [`chrome-extension://${OTHER_FAKE_EXTENSION_ID}`, 'http://127.0.0.1:5173', null]) {
    const ext = startFakeExtension({ url: relay.socketUrl, key, origin });
    assert.equal((await closedWithin(ext)).code, BROWSER_LINK_CLOSE_CODES.forbidden, String(origin));
    assert.equal(ext.frames.length, 0, 'no challenge');
  }
});

test('not strictly local: HTTP 403 before the upgrade (X-Forwarded-Proto, a forwarding header, an edge marker)', async (t) => {
  const { relay, key } = await linked(t);
  for (const headers of [{ 'x-forwarded-proto': 'https' }, { 'x-forwarded-for': '203.0.113.9' }, { 'cf-ray': 'abc' }]) {
    const ext = startFakeExtension({ url: relay.socketUrl, key, headers });
    await assert.rejects(ext.opened, (error) => error.statusCode === 403, JSON.stringify(headers));
  }
  const remote = await relayWith(t, { serviceOptions: { localRequestCheck: { isTrulyLocal: () => false } } });
  const { key: remoteKey } = pairFakeExtension(remote.service);
  await assert.rejects(startFakeExtension({ url: remote.socketUrl, key: remoteKey }).opened, (error) => error.statusCode === 403);
});

test('one live socket per link: a new one closes the old with 4409', async (t) => {
  const { relay, key, linkId } = await linked(t);
  const first = startFakeExtension({ url: relay.socketUrl, key });
  await first.welcome;
  const second = startFakeExtension({ url: relay.socketUrl, key });
  await second.welcome;
  assert.equal((await closedWithin(first)).code, BROWSER_LINK_CLOSE_CODES.replaced);
  await roundTrip(second);
  assert.deepEqual(relay.service.connected().map((link) => link.id), [linkId], 'the new socket is the live one');
  await second.close();
});

test('revoke drops the socket with 4401; a re-pairing of the extension does too', async (t) => {
  const { relay, key, linkId } = await linked(t);
  const ext = startFakeExtension({ url: relay.socketUrl, key });
  await ext.welcome;
  assert.equal(relay.service.revoke(linkId), true);
  assert.equal((await closedWithin(ext)).code, BROWSER_LINK_CLOSE_CODES.unauthorized);
  assert.deepEqual(relay.service.connected(), []);
  // The old key opens nothing now: the extension is no longer linked (4403).
  assert.equal((await closedWithin(startFakeExtension({ url: relay.socketUrl, key }))).code, BROWSER_LINK_CLOSE_CODES.forbidden);

  const again = pairFakeExtension(relay.service);
  const ext2 = startFakeExtension({ url: relay.socketUrl, key: again.key });
  await ext2.welcome;
  const third = pairFakeExtension(relay.service);
  assert.equal((await closedWithin(ext2)).code, BROWSER_LINK_CLOSE_CODES.unauthorized);
  // The replaced key is dead: a wrong proof for the new link.
  assert.equal((await closedWithin(startFakeExtension({ url: relay.socketUrl, key: again.key }))).code, BROWSER_LINK_CLOSE_CODES.unauthorized);
  const ext3 = startFakeExtension({ url: relay.socketUrl, key: third.key });
  assert.equal((await ext3.welcome).linkId, third.linkId);
  await ext3.close();
});

// The extension names the cause from these exact texts (src/background/link.js,
// KNOWN_REASONS there): changing one here needs the extension changed too.
test('the close reasons the extension matches: "revoked", "replaced by a new pairing", "replaced by a newer socket"', async (t) => {
  const { relay, key, linkId } = await linked(t);
  const ext = startFakeExtension({ url: relay.socketUrl, key });
  await ext.welcome;
  assert.equal(relay.service.revoke(linkId), true);
  assert.deepEqual(await closedWithin(ext), { code: BROWSER_LINK_CLOSE_CODES.unauthorized, reason: 'revoked' });

  const again = pairFakeExtension(relay.service);
  const ext2 = startFakeExtension({ url: relay.socketUrl, key: again.key });
  await ext2.welcome;
  const third = pairFakeExtension(relay.service);
  assert.deepEqual(await closedWithin(ext2), { code: BROWSER_LINK_CLOSE_CODES.unauthorized, reason: 'replaced by a new pairing' });

  const first = startFakeExtension({ url: relay.socketUrl, key: third.key });
  await first.welcome;
  const second = startFakeExtension({ url: relay.socketUrl, key: third.key });
  await second.welcome;
  assert.deepEqual(await closedWithin(first), { code: BROWSER_LINK_CLOSE_CODES.replaced, reason: 'replaced by a newer socket' });
  await second.close();
});

test('call → result: the call frame, ids per link, an error passes its code through', async (t) => {
  const { relay, key, linkId } = await linked(t);
  const ext = startFakeExtension({
    url: relay.socketUrl,
    key,
    onCall: (frame) => (frame.op === 'dom' ? { ok: true, result: { html: '<p>x</p>' } } : { ok: false, code: 'TAB_NOT_SHARED', error: 'Not shared' }),
  });
  await ext.welcome;
  const answer = await relay.service.call(linkId, { op: 'dom', tab: 7, args: { selector: 'p' }, waitMs: 5_000, caller });
  assert.deepEqual(answer, { ok: true, result: { html: '<p>x</p>' } });
  assert.deepEqual(ext.calls[0], { type: 'call', id: 'c1', op: 'dom', tab: 7, args: { selector: 'p' }, caller });
  const refused = await relay.service.call(linkId, { op: 'eval', tab: 7, waitMs: 5_000, caller });
  assert.deepEqual(refused, { ok: false, code: 'TAB_NOT_SHARED', error: 'Not shared' });
  assert.equal(ext.calls[1].id, 'c2');
  assert.deepEqual(ext.calls[1].args, {});
  const status = await relay.service.call(linkId, { op: 'status', waitMs: 5_000, caller });
  assert.equal(status.ok, false);
  assert.equal('tab' in ext.calls[2], false, 'no tab when none is named');
  await ext.close();
});

test('cancel on abort: CANCELLED, and the extension gets cancel {id}', async (t) => {
  const { relay, key, linkId } = await linked(t);
  const ext = startFakeExtension({ url: relay.socketUrl, key });
  await ext.welcome;
  const controller = new AbortController();
  const pending = relay.service.call(linkId, { op: 'screenshot', tab: 1, waitMs: 60_000, caller, signal: controller.signal });
  const called = await ext.next('call');
  const cancelled = ext.next('cancel');
  controller.abort();
  assert.deepEqual(await pending, { ok: false, code: 'CANCELLED', error: 'The call was cancelled.' });
  assert.deepEqual(await cancelled, { type: 'cancel', id: called.id });
  // A late result for it is ignored.
  ext.result(called.id, { ok: true, result: 1 });
  await roundTrip(ext);
  const aborted = new AbortController();
  aborted.abort();
  assert.equal((await relay.service.call(linkId, { op: 'tabs', waitMs: 1_000, caller, signal: aborted.signal })).code, 'CANCELLED');
  await ext.close();
});

test('timeout: REMOTE_RELAY_BROWSER_TIMEOUT after waitMs, and a cancel', async (t) => {
  const clock = createManualTimers();
  const { relay, key, linkId } = await linked(t, { serviceOptions: { timers: clock.timers, now: clock.now } });
  const ext = startFakeExtension({ url: relay.socketUrl, key });
  await ext.welcome;
  const pending = relay.service.call(linkId, { op: 'dom', tab: 3, waitMs: 25_000, caller });
  const called = await ext.next('call');
  const cancelled = ext.next('cancel');
  clock.advance(24_999);
  clock.advance(1);
  const answer = await pending;
  assert.equal(answer.ok, false);
  assert.equal(answer.code, BROWSER_ERROR_CODES.timeout);
  assert.deepEqual(await cancelled, { type: 'cancel', id: called.id });
  await ext.close();
});

test('offline: a call to a link without a socket, and a socket that closes mid-call; call never throws', async (t) => {
  const { relay, key, linkId } = await linked(t);
  assert.equal((await relay.service.call(linkId, { op: 'tabs', waitMs: 1_000, caller })).code, BROWSER_ERROR_CODES.offline);
  assert.equal((await relay.service.call('bl_unknown', { op: 'tabs', waitMs: 1_000, caller })).code, BROWSER_ERROR_CODES.offline);
  assert.equal((await relay.service.call(linkId)).code, BROWSER_ERROR_CODES.offline);
  const ext = startFakeExtension({ url: relay.socketUrl, key });
  await ext.welcome;
  const pending = relay.service.call(linkId, { op: 'dom', tab: 1, waitMs: 60_000, caller });
  await ext.next('call');
  ext.ws.terminate();
  assert.equal((await pending).code, BROWSER_ERROR_CODES.offline);
});

test('idle: 60 s without any frame closes the socket; a ping keeps it', async (t) => {
  const clock = createManualTimers();
  const { relay, key, linkId } = await linked(t, { serviceOptions: { timers: clock.timers, now: clock.now } });
  const ext = startFakeExtension({ url: relay.socketUrl, key });
  await ext.welcome;
  clock.advance(40_000);
  await roundTrip(ext);
  clock.advance(40_000);
  assert.equal(ext.ws.readyState, 1, 'the ping 40 s ago keeps it');
  await roundTrip(ext);
  clock.advance(BROWSER_LINK_IDLE_MS);
  await closedWithin(ext);
  await untilDetached(relay.service, linkId);
  assert.deepEqual(relay.service.connected().map((link) => link.id).includes(linkId), false);
});

test('last seen: written at the welcome, then at most once a minute', async (t) => {
  const clock = createManualTimers();
  const { relay, key, linkId } = await linked(t, { serviceOptions: { timers: clock.timers, now: clock.now } });
  const seen = () => relay.db.prepare(`SELECT last_seen_at FROM ${BROWSER_LINKS_TABLE} WHERE id = ?`).get(linkId).last_seen_at;
  const ext = startFakeExtension({ url: relay.socketUrl, key });
  await ext.welcome;
  const first = seen();
  assert.equal(first, new Date(clock.now()).toISOString());
  clock.advance(30_000);
  await roundTrip(ext);
  assert.equal(seen(), first);
  clock.advance(31_000);
  await roundTrip(ext);
  assert.equal(seen(), new Date(clock.now()).toISOString());
  await ext.close();
});

test('state frames keep the link\'s tabs; tabsOf and list show them', async (t) => {
  const { relay, key, linkId } = await linked(t);
  const ext = startFakeExtension({ url: relay.socketUrl, key });
  await ext.welcome;
  ext.sendState([fakeTab(4), fakeTab(5, { mode: 'debug', site: '127.0.0.1:5173' }), { tabId: 'x' }, fakeTab(4)]);
  await roundTrip(ext);
  assert.deepEqual(relay.service.tabsOf(linkId).map((tab) => [tab.tabId, tab.mode, tab.site]), [[4, 'look', 'example.com'], [5, 'debug', '127.0.0.1:5173']]);
  assert.equal(relay.service.list()[0].tabs.length, 2);
  await ext.close();
  await untilDetached(relay.service, linkId);
  assert.equal(relay.service.tabsOf(linkId), null);
  assert.equal(relay.service.list()[0].tabs.length, 0);
});

test('pickLink: link wins; else the one sharing the tab; else the only one; none offline, several ambiguous', async (t) => {
  const relay = await relayWith(t);
  const a = pairFakeExtension(relay.service);
  const b = pairFakeExtension(relay.service, { extensionId: OTHER_FAKE_EXTENSION_ID });
  assert.equal(relay.service.pickLink({}).code, BROWSER_ERROR_CODES.offline);
  assert.equal(relay.service.pickLink({ link: a.linkId }).code, BROWSER_ERROR_CODES.offline);
  const extA = startFakeExtension({ url: relay.socketUrl, key: a.key });
  await extA.welcome;
  assert.deepEqual(relay.service.pickLink({}), { ok: true, linkId: a.linkId });
  assert.deepEqual(relay.service.pickLink({ tab: 99 }), { ok: true, linkId: a.linkId }, 'the only link, even without the tab');
  const extB = startFakeExtension({ url: relay.socketUrl, key: b.key, extensionId: OTHER_FAKE_EXTENSION_ID });
  await extB.welcome;
  extA.sendState([fakeTab(1), fakeTab(2)]);
  extB.sendState([fakeTab(2), fakeTab(3)]);
  await roundTrip(extA);
  await roundTrip(extB);
  assert.deepEqual(relay.service.pickLink({ tab: 1 }), { ok: true, linkId: a.linkId });
  assert.deepEqual(relay.service.pickLink({ tab: 3 }), { ok: true, linkId: b.linkId });
  const both = relay.service.pickLink({ tab: 2 });
  assert.equal(both.code, BROWSER_ERROR_CODES.ambiguous);
  assert.deepEqual(both.links.sort(), [a.linkId, b.linkId].sort());
  assert.equal(relay.service.pickLink({ tab: 9 }).code, BROWSER_ERROR_CODES.ambiguous);
  assert.equal(relay.service.pickLink({}).code, BROWSER_ERROR_CODES.ambiguous);
  assert.deepEqual(relay.service.pickLink({ link: b.linkId, tab: 1 }), { ok: true, linkId: b.linkId });
  await extA.close();
  await extB.close();
});

test('the relay\'s path prefix: the socket answers there and on the plain path', async (t) => {
  const relay = await relayWith(t, { pathPrefix: '/oar' });
  const { key } = pairFakeExtension(relay.service);
  const prefixed = startFakeExtension({ url: relay.socketUrl, key });
  assert.ok(await prefixed.welcome);
  await prefixed.close();
  const plain = startFakeExtension({ url: relay.socketUrl.replace('/oar/', '/'), key });
  assert.ok(await plain.welcome);
  await plain.close();
});

test('bye closes it; close() ends every socket and answers pending calls offline', async (t) => {
  const { relay, key, linkId } = await linked(t);
  const ext = startFakeExtension({ url: relay.socketUrl, key });
  await ext.welcome;
  ext.bye();
  assert.equal((await closedWithin(ext)).code, 1000);
  const ext2 = startFakeExtension({ url: relay.socketUrl, key });
  await ext2.welcome;
  const pending = relay.service.call(linkId, { op: 'dom', tab: 1, waitMs: 60_000, caller });
  await ext2.next('call');
  relay.service.close();
  assert.equal((await pending).code, BROWSER_ERROR_CODES.offline);
  assert.equal((await closedWithin(ext2)).code, 1001);
  assert.deepEqual(relay.service.connected(), []);
});
