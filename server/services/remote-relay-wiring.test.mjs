import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createRemoteRelayWiring } from './remote-relay-wiring.mjs';

// The wiring over fakes: an in-memory database, settings in a map, and io,
// app and the event link that throw if they are read while it is made.
function harness({ unlockTable = true, migratedOwnerToken = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  // As when migration 0005 failed this boot.
  if (!unlockTable) db.exec('DROP TABLE conversation_remote_relay_unlocks');
  const settings = new Map();
  const lines = [];
  const deps = {
    db,
    stmts: {
      upsertAppSetting: { run: (key, value) => { settings.set(key, value); } },
      getConv: { get: () => undefined },
    },
    readAppSettingValue: (key) => settings.get(key) ?? null,
    getPwaAppName: () => 'relay A',
    runningVersion: '0.0.0-test',
    relayEventService: { noteQuestion: () => {} },
    relayAskService: { noteRelayRemoved: () => {} },
    pushDispatchService: { notifyQuestion: () => {} },
    remotePath: '/',
    ownerSecretStore: {
      migratedOwnerToken: () => migratedOwnerToken,
      mintAgentToken: () => 'agent-token-fake',
    },
    resolveLiveTurnQueueRow: () => null,
    formatQuestionRow: (row) => row,
    normalizeRelayMode: (mode) => mode || 'agent',
    defaultRelayMode: 'agent',
    agentTokenForConversation: () => 'conversation-token-fake',
  };
  for (const name of ['io', 'app', 'relayEventLinkService']) {
    Object.defineProperty(deps, name, {
      get() { throw new Error(`${name} read while the wiring was made`); },
      configurable: true,
    });
  }
  const original = { log: console.log, warn: console.warn };
  console.log = (line) => lines.push(String(line));
  console.warn = (line) => lines.push(String(line));
  let wiring;
  try {
    wiring = createRemoteRelayWiring(deps);
  } finally {
    console.log = original.log;
    console.warn = original.warn;
  }
  return { db, deps, wiring, lines, settings };
}

test('makes the paired-relay services once, reading io, app and the event link only later', () => {
  const { db, wiring, lines } = harness();
  try {
    assert.deepEqual(Object.keys(wiring).sort(), [
      'relayAskLinkService',
      'relayEventLinkService',
      'remoteInboxWatchService',
      'remoteRelayCallerContext',
      'remoteRelayClient',
      'remoteRelayInbound',
      'remoteRelayLoopbackClient',
      'remoteRelayPairing',
      'remoteRelayPeerKeys',
      'remoteRelayRegistry',
      'remoteRelayRepository',
    ]);
    for (const [name, value] of Object.entries(wiring)) assert.ok(value, `${name} is made`);
    assert.deepEqual(lines, []);
  } finally {
    db.close();
  }
});

test('the inbound view reads the registry and the repository it was made with', () => {
  const { db, wiring } = harness();
  try {
    const inbound = wiring.remoteRelayInbound;
    assert.deepEqual(inbound.listRelays(), []);
    assert.deepEqual(inbound.selfNames(), [wiring.remoteRelayRegistry.selfName()]);
    assert.equal(inbound.describeRelay('rr_missing'), null);
    assert.equal(inbound.getRelay('rr_missing'), null);
    assert.equal(inbound.repository, wiring.remoteRelayRepository);
    assert.equal(inbound.agentRights, wiring.remoteRelayRegistry.agentRights);
    assert.equal(inbound.instanceId(), wiring.remoteRelayRegistry.instanceId());
  } finally {
    db.close();
  }
});

test('without its table the unlock storage is none, and says so once', () => {
  const { db, wiring, lines } = harness({ unlockTable: false });
  try {
    assert.equal(wiring.remoteRelayRepository, null);
    assert.equal(wiring.remoteRelayInbound.recordUnlock('c-1', 'rr_a', 'm-1'), false);
    assert.equal(lines.filter((line) => line.startsWith('[remote-relays] unlock storage unavailable')).length, 1);
  } finally {
    db.close();
  }
});

test('a migrated owner token with no pairings that used it converts none and logs nothing', () => {
  const { db, lines } = harness({ migratedOwnerToken: 'owner-token-fake' });
  try {
    assert.deepEqual(lines, []);
  } finally {
    db.close();
  }
});
