import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BROWSER_ERROR_CODES } from '../../shared/browser-link-protocol.mjs';
import { createRemoteRelayDispatcher } from './remote-relay-dispatcher.mjs';
import { createRemoteRelayInfo } from './remote-relay-info.mjs';

// The action browser through the dispatcher: delegated next to the project
// actions, on this relay without the agent-sessions setting, and this relay's
// browser counts on list_relays and relay_info.

const TAB = { tabId: 4, url: 'https://docs.example.com/', title: 'Docs', site: 'docs.example.com', mode: 'look', paused: false, expiresAt: null };

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake-png-body')]);

function fakeBrowserLink({ linked = true, result = { title: 'Docs' } } = {}) {
  const link = { id: 'bl_one', label: 'Chrome', extensionId: 'a'.repeat(32), createdAt: '2026-12-01T00:00:00Z', lastSeenAt: null, userAgent: 'UA', connected: true, tabs: [TAB] };
  const calls = [];
  return {
    calls,
    list: () => (linked ? [link] : []),
    connected: () => (linked ? [link] : []),
    tabsOf: (id) => (linked && id === link.id ? link.tabs : null),
    pickLink: () => (linked ? { ok: true, linkId: link.id } : { ok: false, code: BROWSER_ERROR_CODES.offline, error: 'No linked browser is connected.' }),
    async call(linkId, input) {
      calls.push({ linkId, ...input });
      return { ok: true, result };
    },
  };
}

function setup({ agentSessions = null, browserLink = fakeBrowserLink(), browserLinkAgents = () => true, approve, dataDir } = {}) {
  const cards = [];
  let dispatcher;
  const inflightAtCard = [];
  dispatcher = createRemoteRelayDispatcher({
    registry: {
      list: () => [],
      get: () => null,
      resolve: () => ({ error: 'unknown', names: [] }),
      selfIdentity: () => ({ relayId: 'relay-self-id', name: 'relay-a', version: '0.9.38', publicUrl: 'https://relay-a.example.test' }),
      selfName: () => 'relay-a',
      instanceId: () => 'relay-self-id',
    },
    client: { request: async () => { throw new Error('no paired relay in this test'); } },
    getAgentSessionsSettings: () => agentSessions,
    repository: { hasUnlock: () => false, recordUnlock: () => true, latestHumanMessageId: () => null },
    getCallerContext: async (conversationId) => ({ conversationId, title: 'Docs pass', processingRowId: 'q-1' }),
    requestApproval: async (request) => {
      cards.push(request);
      inflightAtCard.push(dispatcher.inflight('c-1'));
      return approve ? approve(request) : { approved: true, scope: 'once' };
    },
    logger: { log() {}, warn() {} },
    browserLink,
    browserLinkAgents,
    dataDir,
  });
  const run = (action, args = {}) => dispatcher.dispatch({ conversationId: 'c-1', action, args });
  return { dispatcher, run, cards, inflightAtCard, browserLink };
}

test('browser on this relay needs no agent-sessions setting; it is in flight while its card waits', async () => {
  const { run, cards, inflightAtCard, browserLink, dispatcher } = setup();
  const answer = await run('browser', { relay: 'this', op: 'dom', tab: 4, args: { selector: 'h1' } });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { ok: true, relay: 'relay-a', summary: 'browser dom, tab 4', result: { title: 'Docs' } });
  assert.equal(cards.length, 1);
  assert.deepEqual(inflightAtCard, [1]);
  assert.equal(dispatcher.inflight('c-1'), 0);
  assert.deepEqual(browserLink.calls[0].args, { selector: 'h1', timeout_ms: 60_000 });
  assert.equal(browserLink.calls[0].waitMs, 75_000);
});

test('a screenshot goes to the dispatcher\'s data folder; without one it is not stored', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-dispatcher-shots-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const result = { image: { data: PNG.toString('base64'), mime: 'image/png', width: 640, height: 400 } };
  const stored = await setup({ dataDir, browserLink: fakeBrowserLink({ result }) }).run('browser', { relay: 'this', op: 'screenshot', tab: 4 });
  assert.equal(stored.status, 200, JSON.stringify(stored.body));
  const file = stored.body.result.image.path;
  assert.equal(path.dirname(file), path.join(dataDir, 'browser-screenshots', 'c-1'));
  assert.deepEqual(fs.readFileSync(file), PNG);
  const none = await setup({ browserLink: fakeBrowserLink({ result }) }).run('browser', { relay: 'this', op: 'screenshot', tab: 4 });
  assert.equal(none.body.result.image.error, 'This relay has no data folder to store the image in.');
});

test('browser refuses what the contract refuses, and names an argument it does not take', async () => {
  const { run, cards } = setup();
  const invalid = await run('browser', { relay: 'this', op: 'fly' });
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.error, /browser needs op/);
  const ignored = await run('browser', { relay: 'this', op: 'tabs', session: 'conv-x' });
  assert.equal(ignored.status, 200);
  assert.deepEqual(ignored.body.ignored, ['session']);
  assert.deepEqual(ignored.body.result.tabs.map((tab) => tab.tabId), [4]);
  assert.equal(cards.length, 1);
});

test('without a browser link service the action answers OFFLINE; the setting off answers DISABLED', async () => {
  assert.equal((await setup({ browserLink: null }).run('browser', { relay: 'this', op: 'status' })).body.code, BROWSER_ERROR_CODES.offline);
  assert.equal((await setup({ browserLinkAgents: () => false }).run('browser', { relay: 'this', op: 'status' })).body.code, BROWSER_ERROR_CODES.disabled);
});

test('list_relays shows this relay with its browser counts when only the browser is offered', async () => {
  const { run, dispatcher } = setup();
  assert.equal(dispatcher.browserOffered(), true);
  const listed = await run('list_relays');
  assert.deepEqual(listed.body.relays, [
    { name: 'relay-a', self: true, online: true, version: '0.9.38', permission: 'full', unlocked: true, storageHold: null, maintenanceHold: null, browser: { linked: 1, connected: 1, tabs: 1 } },
  ]);
  assert.equal(listed.body.limits.maxActiveSessions, undefined, 'no sessions here without the agent-sessions setting');
  assert.doesNotMatch(listed.body.hint, /marked self/);
  const off = setup({ browserLinkAgents: () => false });
  assert.equal(off.dispatcher.browserOffered(), false);
  assert.deepEqual((await off.run('list_relays')).body.relays, []);
  const sessions = setup({ agentSessions: { enabled: true }, browserLink: null });
  assert.equal(sessions.dispatcher.browserOffered(), false);
  const relays = (await sessions.run('list_relays')).body.relays;
  assert.equal(relays.length, 0, 'no loopback client in this test: the local target does not exist');
});

test('relay_info of this relay carries the browser counts; a paired relay\'s does not', async () => {
  const answers = {
    '/api/status': { version: '0.9.38' },
    '/api/relay/identity': { name: 'relay-a', remoteRelays: { protocol: 2 } },
  };
  const call = async (_ctx, _method, path) => {
    if (answers[path]) return answers[path];
    throw new Error('not here');
  };
  const { relayInfo } = createRemoteRelayInfo({ call, relayGroups: async () => ({ groups: [] }), refuse: (s, c, m) => new Error(m), browser: () => ({ linked: 1, connected: 0, tabs: 0 }) });
  const local = await relayInfo({ relay: { id: 'self', name: 'relay-a', url: '', local: true } }, {});
  assert.deepEqual(local.browser, { linked: 1, connected: 0, tabs: 0 });
  const paired = await relayInfo({ relay: { id: 'rr_b', name: 'relay-b', url: 'https://relay-b.example.test' } }, {});
  assert.equal(paired.browser, undefined);
  const none = createRemoteRelayInfo({ call, relayGroups: async () => ({ groups: [] }), refuse: (s, c, m) => new Error(m) });
  assert.equal((await none.relayInfo({ relay: { id: 'self', name: 'relay-a', url: '', local: true } }, {})).browser, undefined);
});
