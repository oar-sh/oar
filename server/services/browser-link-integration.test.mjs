import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import express from 'express';

import { BROWSER_ERROR_CODES, BROWSER_LINK_CLOSE_CODES } from '../../shared/browser-link-protocol.mjs';
import { REMOTE_RELAY_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { registerRemoteRelayRoutes } from '../routes/remote-relay-routes.mjs';
import { closedWithin, fakeTab, pairFakeExtension, startBrowserLinkTestRelay, startFakeExtension } from './browser-link-extension-test-harness.mjs';
import { BROWSER_SCREENSHOTS_DIR_NAME } from './browser-screenshots.mjs';
import { createRemoteRelayClient } from './remote-relay-client.mjs';
import { createRemoteRelayDispatcher } from './remote-relay-dispatcher.mjs';
import { peerPrincipal, withPrincipal } from './relay-principal-test-harness.mjs';
import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';

// Browser link end to end, in one process: relay B has the real browser link
// service with a fake extension paired and connected; relay A is paired with
// B and reaches B's routes over HTTP with B's key for it. Both run the real
// dispatcher. B's own agent uses the browser here; A's agent uses it through
// B, once B's owner let A.

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake-png-body')]);
const PEER_KEY = 'fixture-peer-key-not-real';
const A_ON_B = { id: 'rr_a', relayId: 'relay-a-id', name: 'relay-a', url: 'https://relay-a.example.test', permission: 'full', epoch: 0, browserAccess: false };

function waitUntil(check, what) {
  return (async () => {
    for (let i = 0; i < 200; i += 1) {
      if (check()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`timed out waiting for ${what}`);
  })();
}

function dispatcherFor({ name, relays = [], browserLink = null, dataDir = '', unlocked = [], client = null, logs = [] }) {
  const unlocks = new Set(unlocked);
  const cards = [];
  const dispatcher = createRemoteRelayDispatcher({
    registry: {
      list: () => relays,
      get: (id) => relays.find((relay) => relay.id === id) || null,
      resolve: (query) => {
        const found = relays.find((relay) => relay.name === String(query).replace(/^@/, '').toLowerCase());
        return found ? { relay: found } : { error: 'unknown', names: relays.map((relay) => relay.name) };
      },
      selfIdentity: () => ({ relayId: `${name}-id`, name, version: '0.9.38', publicUrl: '' }),
      selfName: () => name,
      instanceId: () => `${name}-id`,
    },
    client: client || { request: async () => { throw new Error('no paired relay here'); } },
    repository: {
      hasUnlock: (conversationId, key) => unlocks.has(`${conversationId}|${key}`),
      recordUnlock: (conversationId, key) => unlocks.add(`${conversationId}|${key}`),
      latestHumanMessageId: () => null,
    },
    getCallerContext: async (conversationId) => ({ conversationId, title: 'Docs pass', processingRowId: 'q-1' }),
    requestApproval: async (request) => {
      cards.push(request);
      return { approved: true, scope: 'once' };
    },
    logger: { log: (line) => logs.push(line), warn: (line) => logs.push(line) },
    browserLink,
    browserLinkAgents: () => true,
    dataDir,
  });
  return { dispatcher, cards, logs };
}

test('browser link end to end: pair, share, call here and from a paired relay, cancel, revoke', async (t) => {
  const dataDirA = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-browser-a-'));
  const dataDirB = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-browser-b-'));
  t.after(() => {
    fs.rmSync(dataDirA, { recursive: true, force: true });
    fs.rmSync(dataDirB, { recursive: true, force: true });
  });

  // Relay B: the service, a paired extension that shares tab 7, and the dispatcher.
  const relayB = await startBrowserLinkTestRelay();
  t.after(() => relayB.close());
  const { key, linkId } = pairFakeExtension(relayB.service);
  let hold = false;
  const ext = startFakeExtension({
    url: relayB.socketUrl,
    key,
    onCall: (frame) => {
      if (hold) return null;
      if (frame.op === 'screenshot') return { ok: true, result: { image: { data: PNG.toString('base64'), mime: 'image/png', width: 640, height: 480 } } };
      return { ok: true, result: { op: frame.op } };
    },
  });
  t.after(() => ext.close());
  assert.ok(await ext.welcome, 'the extension is welcomed');
  assert.equal(ext.welcomeVerified(), true, 'and the relay proved it holds the key');
  ext.sendState([fakeTab(7, { title: 'Checkout', site: 'shop.example.com' })]);
  await waitUntil(() => (relayB.service.tabsOf(linkId) || []).length === 1, 'the state frame');

  const entryA = { ...A_ON_B };
  const b = dispatcherFor({ name: 'relay-b', relays: [entryA], browserLink: relayB.service, dataDir: dataDirB });
  const runB = (args, extra = {}) => b.dispatcher.dispatch({ conversationId: 'conv-b-0123456', action: 'browser', args: { relay: 'this', ...args }, ...extra });

  // Here, on B: the tabs from the state, a screenshot as a file.
  const tabs = await runB({ op: 'tabs' });
  assert.equal(tabs.status, 200, JSON.stringify(tabs.body));
  assert.deepEqual(tabs.body.result.tabs.map((tab) => [tab.link, tab.tabId, tab.title]), [[linkId, 7, 'Checkout']]);
  const shot = await runB({ op: 'screenshot', tab: 7 });
  assert.deepEqual([b.cards[1].browser.tab, b.cards[1].browser.title, b.cards[1].browser.site], [7, 'Checkout', 'shop.example.com'], 'the card names the tab');
  assert.equal(shot.body.summary, 'browser screenshot, tab 7, image saved');
  assert.equal(path.dirname(shot.body.result.image.path), path.join(dataDirB, BROWSER_SCREENSHOTS_DIR_NAME, 'conv-b-0'));
  assert.deepEqual(fs.readFileSync(shot.body.result.image.path), PNG);
  assert.deepEqual(ext.calls.at(-1).caller, { relay: '', conversationId: 'conv-b-0123456', title: 'Docs pass' });
  assert.equal(ext.calls.at(-1).args.timeout_ms, 60_000);

  // A cancel here reaches the extension.
  hold = true;
  const controller = new AbortController();
  const pending = runB({ op: 'dom', tab: 7 }, { signal: controller.signal });
  const held = await ext.next('call');
  const cancelled = ext.next('cancel');
  controller.abort();
  assert.equal((await cancelled).id, held.id);
  assert.equal((await pending).body.code, 'CANCELLED');
  hold = false;

  // Relay B's routes over HTTP; A signs in with B's key for it.
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  const auth = (req, res, next) => {
    if (req.get('authorization') !== `Bearer ${PEER_KEY}`) return res.status(401).json({ error: 'unauthorized' });
    withPrincipal(req, peerPrincipal(entryA));
    return next();
  };
  registerRemoteRelayRoutes(app, { auth, registry: {}, pairing: {}, dispatcher: b.dispatcher, remoteRelayInbound: { inboundEnabled: () => true } });
  const server = http.createServer(app);
  await listenOnFetchablePort(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const entryB = { id: 'rr_b', relayId: 'relay-b-id', name: 'relay-b', url: `http://127.0.0.1:${server.address().port}`, tokenMode: 'custom', token: PEER_KEY, permission: 'full' };
  const a = dispatcherFor({ name: 'relay-a', relays: [entryB], dataDir: dataDirA, unlocked: ['conv-a-0123456|rr_b'], client: createRemoteRelayClient() });
  const runA = (args, extra = {}) => a.dispatcher.dispatch({ conversationId: 'conv-a-0123456', action: 'browser', args: { relay: 'relay-b', ...args }, ...extra });

  // Not yet: B's owner has not let A use its browsers.
  const refused = await runA({ op: 'tabs' });
  assert.equal(refused.body.code, REMOTE_RELAY_ERROR_CODES.forbidden);
  assert.match(refused.body.error, /has not let relay "relay-a" use the browsers linked to it/);

  // B's owner ticks "may use my linked browsers" for A.
  entryA.browserAccess = true;
  const remoteTabs = await runA({ op: 'tabs' });
  assert.equal(remoteTabs.status, 200, JSON.stringify(remoteTabs.body));
  assert.deepEqual(remoteTabs.body.result.tabs.map((tab) => tab.tabId), [7]);
  assert.equal(a.cards.at(-1).relay.name, 'relay-b', 'the card shows on A');
  const remoteShot = await runA({ op: 'screenshot', tab: 7 });
  assert.equal(path.dirname(remoteShot.body.result.image.path), path.join(dataDirA, BROWSER_SCREENSHOTS_DIR_NAME, 'conv-a-0'), 'A writes the image');
  assert.deepEqual(fs.readFileSync(remoteShot.body.result.image.path), PNG);
  assert.deepEqual(ext.calls.at(-1).caller, { relay: 'relay-a', conversationId: 'conv-a-0123456', title: 'Docs pass' });
  assert.ok(b.logs.some((line) => /^\[browser-link\] screenshot tab=7 link=\S+ conv=conv-a-0 from=relay-a → ok \d+ms$/.test(line)));

  // A cancel on A crosses to B's extension.
  hold = true;
  const remoteController = new AbortController();
  const remotePending = runA({ op: 'dom', tab: 7 }, { signal: remoteController.signal });
  const remoteHeld = await ext.next('call');
  const remoteCancelled = ext.next('cancel');
  remoteController.abort();
  assert.equal((await remoteCancelled).id, remoteHeld.id);
  assert.equal((await remotePending).body.code, 'CANCELLED');
  hold = false;

  // Revoke closes the socket with 4401; the browser is offline then.
  assert.equal(relayB.service.revoke(linkId), true);
  assert.equal((await closedWithin(ext)).code, BROWSER_LINK_CLOSE_CODES.unauthorized);
  assert.equal((await runB({ op: 'status' })).body.code, BROWSER_ERROR_CODES.offline);
  assert.equal((await runA({ op: 'status' })).body.code, BROWSER_ERROR_CODES.offline);
});
