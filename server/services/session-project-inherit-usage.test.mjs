import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

import { REMOTE_RELAY_ERROR_CODES as CODES, REMOTE_RELAY_PROJECT_PEER_PATHS as PEER_PATHS } from '../../shared/remote-relay-contract.mjs';
import { normalizeTurnTokenUsageReport } from '../../shared/turn-token-usage.mjs';
import { applySchema } from '../db-schema.mjs';
import { PROJECT_USAGE_TURNS_TABLE } from '../migrations/0050-project-usage.mjs';
import { PROJECT_ACTIVITY_ACTION } from './project-activity.mjs';
import { IDS, PATHS, addConversation, owner, timedOut, world as relays } from './project-move-test-harness.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import { createProjectParts, createProjectTool } from './project-tool.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { peerPrincipal } from './relay-principal-test-harness.mjs';
import { RemoteRelayError } from './remote-relay-client.mjs';
import { shortId } from './remote-relay-replies.mjs';
import { createSessionProjectRefs } from './session-project-ref.mjs';
import { createTokenUsageService } from './token-usage-service.mjs';

// The usage of a session whose inherited project link its home has not
// answered for, with the relay's own parts: the token usage service records
// the turns, the project tool answers the home's question about its project
// (the pull) and settles the link. Invented relays and sessions only: relay B
// is this relay, relay A keeps the project.

const AT = '2026-12-01T08:00:00.000Z';
const SELF = 'relay-b-instance';
const HOME = 'relay-a-instance';
const PROJECT = 'prj_alpha01';
const SLICE = 'slc_one01';
const CHILD = 'conv-child';
const HOME_ENTRY = { id: 'r-a', relayId: HOME, name: 'relay A', url: 'https://relay-a.example.test', epoch: 0, permission: 'full' };
const LINK = { homeRelayId: HOME, projectId: PROJECT, sliceId: SLICE };
const PENDING = { ...LINK, unverified: true, inherited: true };
const quiet = { log() {}, warn() {} };
const offline = () => { throw new RemoteRelayError(CODES.offline, 'the relay did not answer'); };
const view = (project = {}) => ({
  ok: true,
  project: { id: PROJECT, key: 'alpha', state: 'active', archived: false, rules: '', ...project },
  milestones: [{ slices: [{ id: SLICE, key: 's1' }] }],
});

/** Relay B after a create whose settle found relay A offline: conv-child holds the link, pending. */
function relayB() {
  const db = new Database(':memory:');
  applySchema(db);
  db.prepare("INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, 'Helper', ?, ?)").run(CHILD, AT, AT);
  const refs = createSessionProjectRefs({ db, selfRelayId: () => SELF, now: () => Date.parse(AT) });
  refs.write(CHILD, PENDING);
  const r = { db, refs, calls: [], events: [], identity: offline, answer: () => view() };
  const relayEvents = { recordProjectOutbox: (input) => { r.events.push(input); return input.conversationId; } };
  const parts = createProjectParts({ db, selfRelayId: () => SELF, relayEvents, logger: quiet });
  const registry = {
    list: () => [HOME_ENTRY],
    get: (id) => (id === HOME_ENTRY.id ? HOME_ENTRY : null),
    resolve: (name) => (String(name || '').toLowerCase() === 'relay a' ? { relay: HOME_ENTRY } : { error: 'unknown', names: [] }),
    selfName: () => 'relay B',
  };
  const client = {
    request: async (entry, method, path, opts = {}) => {
      r.calls.push({ relayId: entry.relayId, method, path, body: opts.body ?? null });
      if (method === 'GET') return r.identity(entry);
      if (path === PEER_PATHS.read_project) return r.answer(entry, opts.body);
      throw new Error('not asked here');
    },
  };
  const tool = createProjectTool({ parts, registry, client, projectRefs: refs, logger: quiet });
  tool.outbox?.stop?.();
  parts.outbox?.()?.stop?.();
  // Relay A asks about its project, with its own key: the whole answer.
  r.ask = async (more = {}) => {
    const out = await tool.peer({
      action: PROJECT_ACTIVITY_ACTION,
      req: tagPrincipal({ headers: {}, body: { args: { projectId: PROJECT, homeRelayId: HOME, ...more } } }, peerPrincipal(HOME_ENTRY)),
      inbound: { inboundEnabled: () => true },
    });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    return out.body;
  };
  r.pull = async () => {
    const body = await r.ask();
    // What it has of the turns: the token rows, and the sessions named with them.
    return {
      rows: (body.usage?.rows || []).map((row) => [row.sliceId, row.inputTokens]),
      sessions: (body.usage?.sessions || []).map((row) => row.conversationId),
      links: body.usageLinks || [],
    };
  };
  // A card of a session: an ask, filed under the session's link as it is then.
  r.card = (id, conversationId) => db.prepare(`INSERT INTO relay_asks (id, relay_id, conversation_id, question, created_at, updated_at)
    VALUES (?, 'self', ?, 'Which colour?', ?, ?)`).run(id, conversationId, AT, AT);
  r.cardsFiled = () => db.prepare('SELECT card_id AS id FROM project_filings WHERE home_relay_id = ? AND project_id = ? ORDER BY card_id').all(HOME, PROJECT).map((row) => row.id);
  const tokens = createTokenUsageService({ db, now: () => Date.parse(AT), timeZone: 'UTC', logger: quiet });
  r.turn = (turnId, inputTokens, conversationId = CHILD) => {
    const parsed = normalizeTurnTokenUsageReport({ conversationId, turnId, runId: 'run-1', models: [{ model: 'model-one', inputTokens }] });
    tokens.recordTurn({ conversationId, provider: 'claude', billing: '', report: parsed.report });
  };
  r.link = () => {
    const stored = refs.read(CHILD);
    if (!stored) return null;
    const { setAt: _setAt, ...rest } = stored;
    return rest;
  };
  r.own = () => db.prepare('SELECT turn_id AS turn, input_tokens AS input FROM turn_token_usage WHERE conversation_id = ? ORDER BY turn_id').all(CHILD);
  r.filed = () => db.prepare(`SELECT COUNT(*) AS n FROM ${PROJECT_USAGE_TURNS_TABLE} WHERE home_relay_id = ? AND project_id = ?`).get(HOME, PROJECT).n;
  return r;
}

// Lets what is already answered run on; nothing here waits on a clock.
const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); };

test('the home was offline at the create and the session never calls it: its turns are recorded and filed here, each turn asks the home again, and the home\'s pull settles the link and gets every row', async () => {
  const r = relayB();
  r.turn('turn-1', 100);
  r.turn('turn-2', 20);
  await settle();
  // Recorded and filed at once, as any linked session's turns.
  assert.deepEqual(r.own(), [{ turn: 'turn-1', input: 100 }, { turn: 'turn-2', input: 20 }]);
  assert.equal(r.filed(), 2);
  // Each turn asked the home, which is still offline: nothing but its identity was asked for.
  assert.ok(r.calls.length >= 1);
  assert.deepEqual(r.calls.filter((call) => call.method !== 'GET'), []);
  assert.deepEqual(r.link(), PENDING);

  // The home is back and pulls. This answer has nothing of the session yet.
  r.identity = () => ({ remoteRelays: { projects: 1 } });
  assert.deepEqual(await r.pull(), { rows: [], sessions: [], links: [] });
  await settle();
  // The pull settled the link: one read of the project, with no usage in it.
  const reads = r.calls.filter((call) => call.path === PEER_PATHS.read_project);
  assert.equal(reads.length, 1);
  assert.ok(!JSON.stringify(reads[0].body).includes('inputTokens'));
  assert.deepEqual(r.link(), LINK);
  // The next pull carries both turns.
  assert.deepEqual(await r.pull(), { rows: [[SLICE, 120]], sessions: [CHILD], links: [] });
  assert.deepEqual(r.events, []);
});

test('the same for a session archived before the home came back: its rows arrive, and the archived session keeps everything but the link\'s marks', async () => {
  const r = relayB();
  r.turn('turn-1', 100);
  await settle();
  r.db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run(CHILD);
  const rowOf = () => {
    const { project_ref_json: _ref, ...rest } = r.db.prepare('SELECT * FROM conversations WHERE id = ?').get(CHILD);
    return rest;
  };
  const before = rowOf();
  r.identity = () => ({ remoteRelays: { projects: 1 } });
  assert.deepEqual((await r.pull()).rows, []);
  await settle();
  assert.deepEqual(r.link(), LINK);
  assert.deepEqual(rowOf(), before);
  assert.deepEqual(await r.pull(), { rows: [[SLICE, 100]], sessions: [CHILD], links: [] });
});

test('a home that refuses the link at its pull gets nothing: the filings go, and the turns stay this relay\'s own usage', async () => {
  const r = relayB();
  r.turn('turn-1', 100);
  r.turn('turn-2', 20);
  await settle();
  r.identity = () => ({ remoteRelays: { projects: 1 } });
  r.answer = () => view({ archived: true });
  assert.deepEqual((await r.pull()).rows, []);
  await settle();
  assert.equal(r.link(), null);
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].conversationId, CHILD);
  assert.equal(r.events[0].detail.rows[0].code, E.archived);
  assert.deepEqual(await r.pull(), { rows: [], sessions: [], links: [] });
  assert.equal(r.filed(), 0);
  assert.deepEqual(r.own(), [{ turn: 'turn-1', input: 100 }, { turn: 'turn-2', input: 20 }]);
  // A later turn is recorded the same way, under no project.
  r.turn('turn-3', 5);
  await settle();
  assert.equal(r.own().length, 3);
  assert.equal(r.filed(), 0);
});

// Another session of relay B named the same project and slice while relay A
// was away: its link is unchecked too, and relay B tells relay A how many
// turns it booked under it.
const OTHER = 'conv-other';
function withNamedLink(r) {
  r.db.prepare("INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, 'Other', ?, ?)").run(OTHER, AT, AT);
  r.refs.write(OTHER, { ...LINK, unverified: true });
  r.turn('turn-other', 7, OTHER);
  r.turn('turn-1', 100);
  r.turn('turn-2', 20);
}
const namedLink = (turns) => [{ projectId: PROJECT, sliceId: SLICE, sessions: 1, turns, since: AT }];

test('the count of turns under another session\'s unchecked link to the same slice leaves the held turns out, and still does once the inherited link is dropped', async () => {
  const r = relayB();
  withNamedLink(r);
  await settle();
  assert.equal(r.filed(), 3);
  // The home's pull: the other session's one turn, as tokens, as a name and as a count.
  assert.deepEqual(await r.pull(), { rows: [[SLICE, 7]], sessions: [OTHER], links: namedLink(1) });
  await settle();
  assert.deepEqual(r.link(), PENDING);
  assert.deepEqual(r.calls.filter((call) => call.method !== 'GET'), []);

  // The home is back and refuses the inherited link: the count never had its turns, and never gets them.
  r.identity = () => ({ remoteRelays: { projects: 1 } });
  r.answer = () => view({ archived: true });
  assert.deepEqual(await r.pull(), { rows: [[SLICE, 7]], sessions: [OTHER], links: namedLink(1) });
  await settle();
  assert.equal(r.link(), null);
  assert.deepEqual(await r.pull(), { rows: [[SLICE, 7]], sessions: [OTHER], links: namedLink(1) });
  assert.equal(r.filed(), 1);
});

test('once the inherited link is checked, its turns count as the project\'s like any other turn of that slice', async () => {
  const r = relayB();
  withNamedLink(r);
  await settle();
  r.identity = () => ({ remoteRelays: { projects: 1 } });
  assert.deepEqual(await r.pull(), { rows: [[SLICE, 7]], sessions: [OTHER], links: namedLink(1) });
  await settle();
  assert.deepEqual(r.link(), LINK);
  const next = await r.pull();
  assert.deepEqual(next.rows, [[SLICE, 127]]);
  assert.deepEqual([...next.sessions].sort(), [CHILD, OTHER]);
  assert.deepEqual(next.links, namedLink(3));
});

// ─── The whole answer to the home's pull ─────────────────────────────────────
// Every field of the answer, not the usage alone: the sessions, the cards,
// the usage with its sessions, the unchecked links and, after a move, how
// the repoint went. conv-child ("Helper") holds the pending link and has an
// open card; conv-plain ("Bench") holds the same link, checked, with a card
// and a turn of its own.
const PLAIN = 'conv-plain';
const CHILD_CARD = 'ask_child01';
const PLAIN_CARD = 'ask_plain01';
function withPlainSession(r) {
  r.db.prepare("INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, 'Bench', ?, ?)").run(PLAIN, AT, AT);
  r.refs.write(PLAIN, LINK);
  r.card(PLAIN_CARD, PLAIN);
  r.card(CHILD_CARD, CHILD);
  r.turn('turn-plain', 7, PLAIN);
  r.turn('turn-1', 100);
}
// The answer field by field, as the home reads it.
const shape = (body) => ({
  fields: Object.keys(body).sort(),
  sessions: body.sessions.map((row) => [row.id, row.title, row.sliceId]).sort(),
  cards: body.cards.map((row) => [row.id, row.conversationId]).sort(),
  rows: (body.usage?.rows || []).map((row) => [row.sliceId, row.inputTokens]),
  usageSessions: (body.usage?.sessions || []).map((row) => row.conversationId).sort(),
  links: body.usageLinks || [],
});
const PLAIN_ONLY = {
  fields: ['cards', 'ok', 'projectId', 'relay', 'sessions', 'usage'],
  sessions: [[PLAIN, 'Bench', SLICE]],
  cards: [[PLAIN_CARD, PLAIN]],
  rows: [[SLICE, 7]],
  usageSessions: [PLAIN],
  links: [],
};
// Nowhere in the answer, under any field: the session's id, its title, its card.
function namesNothingOfChild(body, when) {
  const sent = JSON.stringify(body);
  for (const word of [CHILD, 'Helper', CHILD_CARD]) assert.ok(!sent.includes(word), `${when}: the answer carries ${word}`);
}

test('the home\'s pull while the link is pending: no field of the answer has the session, its title, its card or its turns, on any pull', async () => {
  const r = relayB();
  withPlainSession(r);
  await settle();
  // Both cards are filed here; only the checked session's is read for the home.
  assert.deepEqual(r.cardsFiled(), [CHILD_CARD, PLAIN_CARD]);
  for (const when of ['the first pull', 'the second pull']) {
    const body = await r.ask();
    assert.deepEqual(shape(body), PLAIN_ONLY, when);
    namesNothingOfChild(body, when);
    await settle();
    assert.deepEqual(r.link(), PENDING, when);
  }
  // A home that is back and paused, with nobody to ask on this relay: the link stays pending, and so does the answer.
  r.identity = () => ({ remoteRelays: { projects: 1 } });
  r.answer = () => view({ state: 'paused', pausedUntil: '2027-01-15T00:00:00Z' });
  for (const when of ['the paused home\'s pull', 'its next pull']) {
    const body = await r.ask();
    assert.deepEqual(shape(body), PLAIN_ONLY, when);
    namesNothingOfChild(body, when);
    await settle();
    assert.deepEqual(r.link(), PENDING, when);
  }
});

test('the home\'s pull once the link is checked: the session, its card and its turns are in the answer', async () => {
  const r = relayB();
  withPlainSession(r);
  await settle();
  r.identity = () => ({ remoteRelays: { projects: 1 } });
  // The pull that settles the link is answered before the settle: nothing of the session yet.
  const first = await r.ask();
  assert.deepEqual(shape(first), PLAIN_ONLY);
  namesNothingOfChild(first, 'the settling pull');
  await settle();
  assert.deepEqual(r.link(), LINK);
  assert.deepEqual(shape(await r.ask()), {
    ...PLAIN_ONLY,
    sessions: [[CHILD, 'Helper', SLICE], [PLAIN, 'Bench', SLICE]],
    cards: [[CHILD_CARD, CHILD], [PLAIN_CARD, PLAIN]],
    rows: [[SLICE, 107]],
    usageSessions: [CHILD, PLAIN],
  });
});

test('the home\'s pull after it refused the link: the answer never has the session, its title, its card or its turns, and the card\'s filing is gone', async () => {
  const r = relayB();
  withPlainSession(r);
  await settle();
  r.identity = () => ({ remoteRelays: { projects: 1 } });
  r.answer = () => view({ archived: true });
  const first = await r.ask();
  assert.deepEqual(shape(first), PLAIN_ONLY);
  namesNothingOfChild(first, 'the settling pull');
  await settle();
  assert.equal(r.link(), null);
  for (const when of ['the pull after the drop', 'the next one']) {
    const body = await r.ask();
    assert.deepEqual(shape(body), PLAIN_ONLY, when);
    namesNothingOfChild(body, when);
    await settle();
  }
  // The card itself stays this relay's; its filing under the project went with the link.
  assert.deepEqual(r.cardsFiled(), [PLAIN_CARD]);
  assert.equal(r.db.prepare('SELECT COUNT(*) AS n FROM relay_asks WHERE id = ?').get(CHILD_CARD).n, 1);
  // A card the session opens afterwards is filed under no project.
  r.card('ask_child02', CHILD);
  assert.deepEqual(r.cardsFiled(), [PLAIN_CARD]);
  namesNothingOfChild(await r.ask(), 'after a later card');
});

test('a project that moved to the asking relay: what is held back with a pending link gives the answer of a relay that holds nothing', async () => {
  const OLD = 'relay-old-instance';
  const WAS = { homeRelayId: OLD, projectId: PROJECT, sliceId: SLICE };
  // Only the pending session names the project under its old relay.
  const r = relayB();
  r.refs.write(CHILD, { ...WAS, unverified: true, inherited: true });
  r.card(CHILD_CARD, CHILD);
  const held = await r.ask({ movedFrom: OLD });
  assert.equal(held.repoint, 'none');
  namesNothingOfChild(held, 'the pull after a move');
  // A session with a checked link there: the answer says that this relay could not follow.
  const other = relayB();
  other.refs.write(CHILD, WAS);
  assert.equal((await other.ask({ movedFrom: OLD })).repoint, 'refused');
});

// ─── The settle between two relays, and what the home keeps of it ────────────
// Three relays in one process, each with its real dispatcher on both sides
// (project-move-test-harness.mjs): tin keeps "quince", a session on oak
// holds an inherited link to it that tin has not answered for. Every caller
// there has the title "worker" and the provider "claude".

const WAITING = 'c-waiting-4e1f';

function pendingOnOak({ projectId = null, slice = true } = {}) {
  const w = relays();
  addConversation(w.oak.db, WAITING);
  w.linkOf = { homeRelayId: IDS.tin, projectId: projectId || w.quince.id, sliceId: slice ? w.s1.id : null };
  w.oak.refs.write(WAITING, { ...w.linkOf, unverified: true, inherited: true });
  w.link = () => {
    const stored = w.oak.refs.read(WAITING);
    if (!stored) return null;
    const { setAt: _setAt, ...rest } = stored;
    return rest;
  };
  // Every message tin got, whole.
  w.toTin = () => w.log.filter((row) => row.to === 'tin').map((row) => ({ from: row.from, method: row.method, path: row.path, body: row.body }));
  // The two messages of one settle: the fields named here and no other.
  w.settleMessages = () => [
    { from: 'oak', method: 'GET', path: '/api/relay/identity', body: null },
    { from: 'oak', method: 'POST', path: PATHS.read_project, body: { args: { project: w.linkOf.projectId }, origin: { relayId: IDS.oak, relayName: 'oak-test', hops: 1, conversationId: WAITING } } },
  ];
  w.call = () => w.oak.run('read_project', { relay: 'tin-test', project: w.linkOf.projectId }, { conversationId: WAITING });
  return w;
}

// Every row of every table of a relay, and every line it logged or audited.
function everythingOn(relay) {
  const tables = relay.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
  return JSON.stringify([tables.map((name) => [name, relay.db.prepare(`SELECT * FROM "${name}"`).all()]), relay.logs, relay.audits]);
}

function keepsNothing(w, when) {
  const kept = everythingOn(w.tin);
  assert.ok(kept.includes(w.quince.id), `${when}: the rows were read`);
  for (const word of [WAITING, shortId(WAITING)]) assert.ok(!kept.includes(word), `${when}: the home keeps ${word}`);
}

test('the settle sends the home two messages: its identity is read, and one project read with the project, this relay and the session\'s bare id, for a link with and without a slice', async () => {
  for (const slice of [true, false]) {
    const w = pendingOnOak({ slice });
    w.tin.service().updateProject(owner, 'quince', { archived: true });
    const out = await w.call();
    assert.equal(out.body.code, E.archived, JSON.stringify(out.body));
    assert.deepEqual(w.toTin(), w.settleMessages());
    // Not the slice, and nothing of the caller the dispatcher knows.
    const sent = JSON.stringify(w.toTin());
    for (const word of [w.s1.id, 'worker', 'claude', 'lineage', 'conversationTitle', 'provider', 'model', 'c-a']) assert.ok(!sent.includes(word), word);
    assert.equal(w.link(), null);
  }
});

test('a link the home answers for: the settle\'s two messages come first and are the same; only the call after them is the session\'s own', async () => {
  const w = pendingOnOak();
  const out = await w.call();
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.deepEqual(w.toTin().slice(0, 2), w.settleMessages());
  assert.deepEqual(w.link(), w.linkOf);
});

test('after a refusal, an owner\'s Deny and an answer that is lost, the home keeps nothing with the session\'s id: no row of any table, no log line, no audit entry', async () => {
  const archived = pendingOnOak();
  archived.tin.service().updateProject(owner, 'quince', { archived: true });
  assert.equal((await archived.call()).body.code, E.archived);
  assert.equal(archived.link(), null);
  keepsNothing(archived, 'archived');

  const unknown = pendingOnOak({ projectId: 'prj_gone01', slice: false });
  assert.equal((await unknown.call()).body.code, E.notFound);
  assert.equal(unknown.link(), null);
  assert.deepEqual(unknown.toTin(), unknown.settleMessages());
  keepsNothing(unknown, 'unknown project');

  const denied = pendingOnOak();
  denied.tin.service().updateProject(owner, 'quince', { state: 'paused' });
  const cards = [];
  denied.approve = async (request) => { cards.push(request); return false; };
  assert.equal((await denied.call()).body.code, E.paused);
  assert.equal(cards.length, 1);
  assert.equal(denied.link(), null);
  assert.deepEqual(denied.toTin(), denied.settleMessages());
  keepsNothing(denied, 'the owner denied');

  // The home answered and its answer never arrived: the call ends as for a home that is offline.
  const lost = pendingOnOak();
  lost.fault(PATHS.read_project, timedOut(), { after: true, times: 5 });
  const out = await lost.call();
  assert.notEqual(out.status, 200);
  assert.deepEqual(lost.link(), { ...lost.linkOf, unverified: true, inherited: true });
  assert.ok(lost.toTin().length >= 2);
  for (const message of lost.toTin()) assert.ok(lost.settleMessages().some((known) => JSON.stringify(known) === JSON.stringify(message)), JSON.stringify(message));
  keepsNothing(lost, 'the answer was lost');
});

test('the home\'s answers to the settle say nothing of the session: for a project it has, has archived or does not know, they are the answers any read of that relay gets', async () => {
  const w = pendingOnOak();
  const asSettle = w.settleMessages()[1].body.origin;
  // A read of another session there, with what any call carries.
  const asCall = { kind: 'agent', relayId: IDS.oak, relayName: 'oak-test', hops: 1, conversationId: 'c-b', conversationTitle: 'worker', provider: 'claude', model: 'model-one' };
  const answered = async (project) => {
    const settle = await w.tin.peerFrom('oak', 'read_project', { args: { project }, origin: asSettle });
    assert.deepEqual(settle, await w.tin.peerFrom('oak', 'read_project', { args: { project }, origin: asCall }), project);
    assert.ok(!JSON.stringify(settle).includes(shortId(WAITING)), project);
    return settle;
  };
  assert.equal((await answered(w.quince.id)).status, 200);
  assert.equal((await answered('prj_gone01')).status, 404);
  w.tin.service().updateProject(owner, 'quince', { archived: true });
  assert.equal((await answered(w.quince.id)).body.project.archived, true);
});

// ─── Every mention of what is held back ──────────────────────────────────────
// Three things carry a pending link: the session's stored link
// (conversations.project_ref_json), its filed turns (project_usage_turns)
// and its filed cards (project_filings). Per shipped file, counted over the
// whole text with the comments taken out (so a query split over lines
// counts too): `reads`, the FROM and JOIN of the filed turns; `turns`,
// `links` and `filings`, every mention of the three by name or by their
// constant, an import and a hand-on to another function included; `held`
// and `pending`, the uses of the filter for held turns and of the one test
// for a pending link. A new mention anywhere fails here until its file's
// row says so, which is when it is read against the list below.
//
// What leaves this relay takes the filter: the sessions, cards and group
// names (project-filings.mjs), the sessions named with usage
// (project-contributors.mjs), the usage rows (project-usage.mjs: one read
// with the filter, the booking's lookup and the late filing without), the
// unchecked links (project-usage-links.mjs), the answer after a move
// (project-usage-move.mjs), the reopen notice (project-reopen-notice.mjs),
// who works on it now (project-live-activity-push.mjs).
// The other files decide something on this relay, write, or answer this
// relay's own readers and the pairing's session read.
//
// What a count of names cannot see: a name built from parts, a constant
// imported under another name from a module that renames it, and a read
// through another module's function (readProjectRef, the ref store). The
// tests of the whole pull answer above are the proof; this is the tripwire.
const MENTIONS = {
  'repositories/pipeline-run-repository.mjs': { links: 2 },
  'repositories/session-repository.mjs': { links: 3 },
  'routes/conversation-read-routes.mjs': { links: 3 },
  'routes/conversation-settings-routes.mjs': { links: 4 },
  'routes/messages-intake-routes.mjs': { links: 1 },
  'routes/messages-worker-claim-routes.mjs': { links: 1 },
  'services/claude-billing-switch-service.mjs': { links: 3 },
  'services/gemini-plan-cost.mjs': { turns: 2 },
  'services/idle-worker-stop-service.mjs': { links: 2 },
  'services/pipeline-engine.mjs': { links: 1 },
  'services/pending-link.mjs': { links: 2, pending: 2 },
  'services/pipeline-project-link.mjs': { links: 3 },
  'services/project-contributors.mjs': { reads: 1, turns: 2, links: 8, held: 2, pending: 1 },
  'services/project-filings.mjs': { turns: 3, links: 6, filings: 2, pending: 4 },
  'services/project-import.mjs': { links: 2 },
  'services/project-live-activity-push.mjs': { links: 4, pending: 1 },
  'services/project-reopen-notice.mjs': { links: 2, pending: 1 },
  'services/project-rules.mjs': { links: 6 },
  'services/project-session-hint.mjs': { links: 3 },
  'services/project-usage-links.mjs': { reads: 1, turns: 1, links: 8, held: 1, pending: 1 },
  'services/project-usage-move.mjs': { reads: 2, turns: 4, links: 5, filings: 3, held: 1, pending: 2 },
  'services/project-usage-snapshot.mjs': { reads: 1, turns: 2, held: 1 },
  'services/project-usage.mjs': { reads: 3, turns: 8, links: 4, held: 1 },
  'services/project-warnings.mjs': { links: 2 },
  'services/relay-schedule-service.mjs': { links: 3 },
  'services/session-project-ref.mjs': { turns: 5, links: 12, filings: 1, pending: 2 },
};
const COUNTED = {
  reads: /(?<!DELETE )\b(?:FROM|JOIN)\s+(?:\$\{PROJECT_USAGE_TURNS_TABLE\}|project_usage_turns\b)/g,
  turns: /PROJECT_USAGE_TURNS_TABLE|project_usage_turns\b/g,
  links: /project_ref_json|PROJECT_REF_COLUMN/g,
  filings: /PROJECT_FILINGS_TABLE|project_filings\b/g,
  held: /heldFilingSql\(/g,
  pending: /pendingLinkSql\(|isPendingLink\(/g,
};

test('every mention of the stored links, the filed turns and the filed cards is listed with its filters; a new one is listed here first', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const found = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!['node_modules', 'migrations', 'public'].includes(entry.name) && !entry.name.startsWith('.')) walk(file);
      } else if (entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs')) {
        const code = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
        const row = {};
        for (const [name, pattern] of Object.entries(COUNTED)) {
          const count = (code.match(pattern) || []).length;
          if (count) row[name] = count;
        }
        if (row.turns || row.links || row.filings) found[path.relative(root, file).split(path.sep).join('/')] = row;
      }
    }
  };
  walk(root);
  assert.deepEqual(found, MENTIONS);
});
