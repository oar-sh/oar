import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { REMOTE_RELAY_PROJECT_PEER_PATHS as PEER_PATHS } from '../../shared/remote-relay-contract.mjs';
import { applySchema } from '../db-schema.mjs';
import {
  SAME_NAME_CARD_PAIRS_MAX,
  SAME_NAME_ITEM_ID,
  SAME_NAME_KIND,
  SAME_NAME_SCAN_EVERY_MS,
  SAME_NAME_SCAN_FIRST_MS,
  SAME_NAME_SCAN_SETTING,
  SAME_NAME_SCAN_TIMEOUT_MS,
  createProjectSameNameScan,
  sameNameAskable,
  sameNamePairs,
} from './project-same-name-scan.mjs';
import { createProjectParts } from './project-tool.mjs';

// ─── Fixtures ────────────────────────────────────────────────────────────────
//
// This relay (SELF) keeps walnut "Walnut", cedar "Cedar Tree" and maple
// "Maple", a draft "drafty" and an archived "attic". The registry lists the
// paired relays of `fx.entries`; the client records each call and answers
// with the list `fx.lists[relayId]` (a function may throw instead). Timers
// are recorded, never run alone.

const SELF = 'relay-self';
const owner = { kind: 'person' };
const quiet = { log() {}, warn() {} };
const entry = (relayId, overrides = {}) => ({
  id: `r-${relayId}`, relayId, name: `${relayId}-test`, url: `https://${relayId}.example.test`, permission: 'read', lastStatus: 'online', ...overrides,
});
const tooOld = () => Object.assign(new Error('Not found'), { status: 404 });
const noAnswer = () => Object.assign(new Error('The relay did not answer'), { code: 'REMOTE_RELAY_OFFLINE' });

function setup({ entries = [], lists = {}, allows } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const clock = { now: Date.parse('2026-12-01T10:00:00.000Z') };
  const parts = createProjectParts({ db, selfRelayId: () => SELF, now: () => clock.now, logger: quiet });
  const service = parts.service();
  service.createProject(owner, { key: 'walnut', name: 'Walnut' });
  service.createProject(owner, { key: 'cedar', name: 'Cedar Tree' });
  service.createProject(owner, { key: 'maple', name: 'Maple' });
  service.createProject(owner, { key: 'drafty', name: 'Drafty', state: 'draft' });
  service.createProject(owner, { key: 'attic', name: 'Attic' });
  service.updateProject(owner, 'attic', { archived: true });
  const fx = { db, clock, parts, service, entries, lists, calls: [], timers: [], cleared: [], told: 0 };
  fx.idOf = (key) => service.readProject(key, { historyLimit: 0 }).project.id;
  fx.make = () => createProjectSameNameScan({
    parts,
    registry: { list: async () => fx.entries },
    client: {
      request: async (relay, method, route, opts) => {
        fx.calls.push({ relayId: relay.relayId, method, route, opts });
        const list = fx.lists[relay.relayId];
        if (typeof list === 'function') return list();
        return { projects: list || [] };
      },
    },
    inbox: () => { fx.told += 1; },
    ...(allows ? { allows } : {}),
    now: () => clock.now,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, unrefed: false, unref() { timer.unrefed = true; } };
      fx.timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { fx.cleared.push(timer); },
    logger: quiet,
  });
  fx.scan = fx.make();
  fx.asked = () => fx.calls.map((call) => call.relayId);
  fx.stored = () => JSON.parse(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(SAME_NAME_SCAN_SETTING)?.value || 'null');
  return fx;
}

// Relay B: one project with walnut's key, one with cedar's name, and some
// that pair with nothing (a draft or archived one on either side, or only
// the same id).
function relayBList(fx) {
  return [
    { id: 'prj_b_walnut', key: 'WALNUT', name: 'Another walnut', state: 'active' },
    { id: 'prj_b_cedar', key: 'cedar-b', name: '  cedar tree ', state: 'active' },
    { id: 'prj_b_drafty', key: 'drafty', name: 'Drafty', state: 'active' },
    { id: 'prj_b_attic', key: 'attic', name: 'Attic', state: 'active' },
    { id: 'prj_b_pine', key: 'pine', name: 'Pine', state: 'active' },
    { id: 'prj_b_maple', key: 'maple', name: 'Maple', state: 'draft' },
    { id: 'prj_b_oak', key: 'oak', name: 'Maple', state: 'active', archived: true },
    { id: fx.idOf('maple'), key: 'birch', name: 'Birch', state: 'active' },
  ];
}

const sides = (item) => item.pairs.map((pair) => [pair.relayName, pair.here.key, pair.here.name, pair.there.key, pair.there.name]);

// ─── Matching ────────────────────────────────────────────────────────────────

test('pairs by key or by name, case and outer spaces aside; drafts and archived left out on both sides; ids never compared', async () => {
  const fx = setup({ entries: [entry('relay-b')] });
  fx.lists['relay-b'] = relayBList(fx);
  const out = await fx.scan.pass();
  assert.deepEqual(out, { scanned: 1, fresh: 2 });
  assert.deepEqual(fx.calls.map((call) => [call.relayId, call.method, call.route, call.opts.body, call.opts.timeoutMs]),
    [['relay-b', 'POST', PEER_PATHS.list_projects, { args: {} }, SAME_NAME_SCAN_TIMEOUT_MS]]);
  const [item] = fx.scan.items();
  assert.deepEqual(sides(item), [
    ['relay-b-test', 'walnut', 'Walnut', 'WALNUT', 'Another walnut'],
    ['relay-b-test', 'cedar', 'Cedar Tree', 'cedar-b', 'cedar tree'],
  ]);
  assert.equal(fx.told, 1, 'the Inbox is told once');

  // The pure match, on its own.
  const pairs = sameNamePairs(
    [{ id: 'a1', key: 'Alpha', name: 'One' }, { id: 'a2', key: 'beta', name: 'Two', state: 'draft' }, { id: 'a3', key: 'gamma', name: 'Three', moving: true }],
    [{ id: 'b1', key: 'alpha', name: 'x' }, { id: 'b2', key: 'y', name: ' one ' }, { id: 'b3', key: 'beta', name: 'Two' }, { id: 'b4', key: 'gamma', name: 'Three' }, { id: 'a1', key: 'z', name: 'z' }],
  );
  assert.deepEqual(pairs.map((pair) => [pair.here.id, pair.there.id]), [['a1', 'b1'], ['a1', 'b2']]);
  assert.deepEqual(sameNamePairs([], [{ id: 'b1', key: 'alpha' }]), []);
});

// ─── Relays that cannot be asked now ─────────────────────────────────────────

test('an offline, too old, one-way, held or read-forbidden relay is not scanned; a later pass tries again, then scans it once', async () => {
  let forbidden = true;
  const fx = setup({
    entries: [
      entry('relay-off', { lastStatus: 'offline' }),
      entry('relay-unauth', { lastStatus: 'Unauthorized' }),
      entry('relay-one-way', { peerTokenState: 'unlisted' }),
      entry('relay-held', { identityHold: { reason: 'url' } }),
      entry('relay-ro', { permission: 'none' }),
      entry('relay-old'),
      entry('relay-silent'),
    ],
    allows: (permission, action) => !(forbidden && permission === 'none') && action === 'list_projects',
  });
  const walnut = [{ id: 'prj_x', key: 'walnut', name: 'Walnut', state: 'active' }];
  fx.lists['relay-old'] = tooOld;
  fx.lists['relay-silent'] = noAnswer;
  assert.deepEqual(await fx.scan.pass(), { scanned: 0, fresh: 0 });
  assert.deepEqual(fx.asked(), ['relay-old', 'relay-silent'], 'only the relays that can be asked are asked');
  assert.deepEqual(fx.scan.scanned(), []);
  assert.deepEqual(fx.scan.items(), []);
  assert.equal(fx.told, 0);

  // They all answer now.
  fx.calls.length = 0;
  forbidden = false;
  fx.entries = fx.entries.map((item) => entry(item.relayId, { permission: item.permission }));
  for (const item of fx.entries) fx.lists[item.relayId] = walnut;
  assert.deepEqual(await fx.scan.pass(), { scanned: 7, fresh: 7 });
  assert.deepEqual(fx.asked(), ['relay-off', 'relay-unauth', 'relay-one-way', 'relay-held', 'relay-ro', 'relay-old', 'relay-silent']);
  assert.deepEqual(fx.scan.scanned().sort(), fx.entries.map((item) => item.relayId).sort());

  // Scanned once: the next pass asks nobody.
  fx.calls.length = 0;
  assert.deepEqual(await fx.scan.pass(), { scanned: 0, fresh: 0 });
  assert.deepEqual(fx.calls, []);

  assert.equal(sameNameAskable(entry('relay-x')), true, 'a read pairing is asked');
  assert.equal(sameNameAskable({ ...entry('relay-x'), relayId: '' }), false, 'no relay id yet');
});

test('an answer without a list is no scan; a relay already scanned is not asked again, after a restart too; one paired later is scanned once', async () => {
  const fx = setup({ entries: [entry('relay-b')] });
  fx.lists['relay-b'] = () => ({ ok: true });
  assert.deepEqual(await fx.scan.pass(), { scanned: 0, fresh: 0 });
  fx.lists['relay-b'] = [{ id: 'prj_b1', key: 'walnut', name: 'Walnut', state: 'active' }];
  assert.deepEqual(await fx.scan.pass(), { scanned: 1, fresh: 1 });
  assert.deepEqual(fx.stored().relays['relay-b'], { at: '2026-12-01T10:00:00.000Z', name: 'relay-b-test', pairs: 1 });

  // A restart: the stored value says relay-b was scanned.
  fx.calls.length = 0;
  fx.scan = fx.make();
  assert.deepEqual(await fx.scan.pass(), { scanned: 0, fresh: 0 });
  assert.deepEqual(fx.calls, []);

  // Relay C is paired later, with no pair: scanned once all the same.
  fx.entries = [entry('relay-b'), entry('relay-c')];
  fx.lists['relay-c'] = [{ id: 'prj_c1', key: 'pine', name: 'Pine', state: 'active' }];
  assert.deepEqual(await fx.scan.pass(), { scanned: 1, fresh: 0 });
  assert.deepEqual(fx.asked(), ['relay-c']);
  assert.deepEqual(fx.stored().relays['relay-c'].pairs, 0);
  fx.calls.length = 0;
  await fx.scan.pass();
  assert.deepEqual(fx.calls, []);
});

// ─── The card ────────────────────────────────────────────────────────────────

test('the card lists up to 20 pairs, each side\'s key and name and the other relay\'s name, and the count of the rest', async () => {
  const fx = setup({ entries: [entry('relay-b', { name: 'relay B' })] });
  const keys = Array.from({ length: 25 }, (_, index) => `p${String(index + 1).padStart(2, '0')}`);
  for (const key of keys) fx.service.createProject(owner, { key, name: `Project ${key}` });
  fx.lists['relay-b'] = keys.map((key) => ({ id: `prj_b_${key}`, key, name: `There ${key}`, state: 'active' }));
  assert.deepEqual(await fx.scan.pass(), { scanned: 1, fresh: 25 });
  const items = fx.scan.items();
  assert.equal(items.length, 1);
  const [item] = items;
  assert.equal(SAME_NAME_CARD_PAIRS_MAX, 20);
  assert.deepEqual(
    { id: item.id, kind: item.kind, status: item.status, createdAt: item.createdAt, shown: item.pairs.length, more: item.more },
    { id: SAME_NAME_ITEM_ID, kind: SAME_NAME_KIND, status: 'pending', createdAt: '2026-12-01T10:00:00.000Z', shown: 20, more: 5 },
  );
  assert.equal(item.question, '25 projects here have the same key or name as a project on a paired relay.');
  assert.match(item.detail, /nothing was merged or moved/);
  assert.deepEqual(item.pairs[0], { relayName: 'relay B', here: { key: 'p01', name: 'Project p01' }, there: { key: 'p01', name: 'There p01' } });
  assert.equal(JSON.stringify(item).includes('prj_'), false, 'the card carries no ids');
});

test('Dismiss hides the card; a new pair brings it back with only the new pairs', async () => {
  const fx = setup({ entries: [entry('relay-b')] });
  fx.lists['relay-b'] = [{ id: 'prj_b1', key: 'walnut', name: 'Walnut', state: 'active' }];
  await fx.scan.pass();
  assert.equal(fx.scan.items().length, 1);
  assert.equal(fx.told, 1);

  assert.deepEqual(fx.scan.dismiss(), { ok: true });
  assert.deepEqual(fx.scan.items(), []);
  assert.equal(fx.told, 2, 'the Inbox is told of the Dismiss');
  assert.deepEqual(fx.scan.dismiss(), { ok: true }, 'a second Dismiss changes nothing');
  assert.equal(fx.told, 2);

  // Nothing new: the card stays away (relay-b is not asked again).
  await fx.scan.pass();
  assert.deepEqual(fx.scan.items(), []);

  // Relay C, paired later, has a pair: the card is back with it alone.
  fx.clock.now += 60_000;
  fx.entries = [entry('relay-b'), entry('relay-c', { name: 'relay C' })];
  fx.lists['relay-c'] = [{ id: 'prj_c1', key: 'cedar-c', name: 'Cedar Tree', state: 'active' }];
  assert.deepEqual(await fx.scan.pass(), { scanned: 1, fresh: 1 });
  const [item] = fx.scan.items();
  assert.deepEqual(sides(item), [['relay C', 'cedar', 'Cedar Tree', 'cedar-c', 'Cedar Tree']]);
  assert.equal(item.more, 0);
  assert.equal(item.createdAt, '2026-12-01T10:01:00.000Z');
  assert.equal(item.question, 'A project here has the same key or name as a project on a paired relay.');
  assert.equal(fx.told, 3);
});

// ─── The timer ───────────────────────────────────────────────────────────────

test('the pass runs 2 minutes after start, then every 10 minutes; stop ends it', async () => {
  const fx = setup({ entries: [entry('relay-b')] });
  fx.lists['relay-b'] = noAnswer;
  fx.scan.start();
  fx.scan.start();
  assert.deepEqual(fx.timers.map((timer) => timer.ms), [SAME_NAME_SCAN_FIRST_MS], 'one timer');
  assert.equal(SAME_NAME_SCAN_FIRST_MS, 2 * 60 * 1000);
  await fx.timers[0].fn();
  assert.deepEqual(fx.asked(), ['relay-b']);
  assert.deepEqual(fx.timers.map((timer) => timer.ms), [SAME_NAME_SCAN_FIRST_MS, SAME_NAME_SCAN_EVERY_MS]);
  assert.equal(SAME_NAME_SCAN_EVERY_MS, 10 * 60 * 1000);
  assert.deepEqual(fx.timers.map((timer) => timer.unrefed), [true, true], 'the timers never keep the process up');
  fx.scan.stop();
  assert.deepEqual(fx.cleared, [fx.timers[1]]);
  await fx.timers[1].fn();
  assert.equal(fx.timers.length, 2, 'a stopped scan arms no timer');
  assert.deepEqual(fx.asked(), ['relay-b'], 'and asks nobody');
});
