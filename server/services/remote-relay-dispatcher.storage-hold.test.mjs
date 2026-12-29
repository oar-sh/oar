import test from 'node:test';
import assert from 'node:assert/strict';

import { createRemoteRelayDispatcher } from './remote-relay-dispatcher.mjs';

// relay_info and list_relays carry storageHold: null, or the hold as another
// relay may see it (never the folder), so an agent sees it before it sends.

const LINUX = Object.freeze({
  id: 'rr_linux', relayId: 'relay-linux-id', name: 'linux-test', url: 'https://relay-b.example.test',
  tokenMode: 'own', permission: 'full', lastStatus: 'online', version: '0.9.4', protocol: 1,
});
const SPARE = Object.freeze({
  id: 'rr_spare', relayId: 'relay-spare-id', name: 'spare-test', url: 'https://relay-c.example.test',
  tokenMode: 'own', permission: 'read', lastStatus: 'online', version: '0.9.4', protocol: 1,
});
const HELD = Object.freeze({ held: true, since: '2026-03-02T10:00:00.000Z', cause: 'sqlite-full', where: 'run INSERT INTO queue', freeBytes: 0, volume: '/home/dev/.oar/data' });
const SEEN = Object.freeze({ held: true, since: '2026-03-02T10:00:00.000Z', cause: 'sqlite-full', freeBytes: 0 });

function setup({ remoteStatusHold = undefined, peerHolds = {}, remoteMaintenance = undefined, ownMaintenance = null, listsSelf = false } = {}) {
  const relays = [LINUX, SPARE];
  const registry = {
    list: () => relays,
    get: (id) => relays.find((relay) => relay.id === id) || null,
    resolve(name) {
      const relay = relays.find((entry) => entry.name === String(name || '').replace(/^@/, ''));
      return relay ? { relay } : { error: 'unknown', names: relays.map((entry) => entry.name) };
    },
    selfIdentity: () => ({ relayId: 'relay-self-id', name: 'win-test', version: '0.9.4', platform: 'linux', remoteRelays: { protocol: 1, inbound: true }, storageHold: SEEN }),
    selfName: () => 'win-test',
    instanceId: () => 'relay-self-id',
    storageHoldOf: (id) => peerHolds[id] || null,
    ownMaintenanceHold: () => ownMaintenance,
  };
  const status = { version: '0.9.4', platform: 'linux', supportedRelayModes: ['agent'], defaultRelayMode: 'agent' };
  if (remoteStatusHold !== undefined) status.storageHold = remoteStatusHold;
  if (remoteMaintenance !== undefined) status.maintenanceHold = remoteMaintenance;
  const client = {
    async request(_relay, method, path) {
      if (method === 'GET' && path === '/api/status') return status;
      if (method === 'GET' && path === '/api/relay/identity') return { relayId: 'relay-linux-id', name: 'linux-test', version: '0.9.4', remoteRelays: { protocol: 1, inbound: true } };
      if (method === 'GET' && path === '/api/models') return { models: [], providersByModel: {} };
      return {};
    },
  };
  const dispatcher = createRemoteRelayDispatcher({
    registry,
    client,
    ...(listsSelf ? { localClient: { request: async () => ({}) }, getAgentSessionsSettings: () => ({ enabled: true, maxWaitSeconds: 600 }) } : {}),
    repository: { hasUnlock: () => true, hasContactFrom: () => false, latestHumanMessageId: () => null },
    logger: { log() {}, warn() {} },
  });
  return { dispatcher };
}

test('relay_info shows the relay\'s storage hold from its status, without the folder; null when not held or not said', async () => {
  const held = await setup({ remoteStatusHold: HELD }).dispatcher.dispatch({ conversationId: 'c-1', action: 'relay_info', args: { relay: 'linux-test' } });
  assert.equal(held.status, 200, JSON.stringify(held.body));
  assert.deepEqual(held.body.storageHold, SEEN);
  const free = await setup({ remoteStatusHold: null }).dispatcher.dispatch({ conversationId: 'c-1', action: 'relay_info', args: { relay: 'linux-test' } });
  assert.equal(free.body.storageHold, null);
  const older = await setup().dispatcher.dispatch({ conversationId: 'c-1', action: 'relay_info', args: { relay: 'linux-test' } });
  assert.ok('storageHold' in older.body);
  assert.equal(older.body.storageHold, null, 'an older relay says nothing: null');
});

test('list_relays shows each paired relay\'s storage hold as last answered', async () => {
  const { dispatcher } = setup({ peerHolds: { rr_spare: SEEN } });
  const listed = await dispatcher.dispatch({ conversationId: 'c-1', action: 'list_relays', args: {} });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const byName = Object.fromEntries(listed.body.relays.map((relay) => [relay.name, relay]));
  assert.equal(byName['linux-test'].storageHold, null);
  assert.deepEqual(byName['spare-test'].storageHold, SEEN);
});

test('relay_info shows the relay\'s maintenance hold from its status and never a hold id; list_relays shows this relay\'s own', async () => {
  const hold = { since: '2026-03-02T22:00:00.000Z', phase: 'waiting', until: '2026-03-02T23:00:00.000Z', by: { pipeline: 'night-maintenance', run: 4 } };
  const info = (options) => setup(options).dispatcher.dispatch({ conversationId: 'c-1', action: 'relay_info', args: { relay: 'linux-test' } });
  const held = await info({ remoteMaintenance: { ...hold, holdId: 'hold_made_up', id: 'hold_made_up' } });
  assert.equal(held.status, 200, JSON.stringify(held.body));
  assert.deepEqual(held.body.maintenanceHold, hold);
  assert.equal((await info({ remoteMaintenance: null })).body.maintenanceHold, null);
  assert.equal((await info()).body.maintenanceHold, null, 'an older relay says nothing: null');

  const listed = await setup({ ownMaintenance: hold, listsSelf: true }).dispatcher.dispatch({ conversationId: 'c-1', action: 'list_relays', args: {} });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.relays[0].self, true);
  assert.deepEqual(listed.body.relays[0].maintenanceHold, hold);
  assert.equal('maintenanceHold' in listed.body.relays[1], false, 'a paired relay\'s hold shows through relay_info');
  const free = await setup({ listsSelf: true }).dispatcher.dispatch({ conversationId: 'c-1', action: 'list_relays', args: {} });
  assert.equal(free.body.relays[0].maintenanceHold, null);
});
