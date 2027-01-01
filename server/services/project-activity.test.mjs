import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { REMOTE_RELAY_ERROR_CODES as CODES, REMOTE_RELAY_PROJECT_PEER_PATHS } from '../../shared/remote-relay-contract.mjs';
import { applySchema } from '../db-schema.mjs';
import { PROJECT_REF_COLUMN } from '../migrations/0045-session-project-ref.mjs';
import { createRelayAskService } from './relay-ask-service.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import { createProjectParts, createProjectTool } from './project-tool.mjs';
import { TOO_OLD } from './project-remote.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { createTokenUsageService } from './token-usage-service.mjs';
import { createSessionActivityTracker } from './session-activity-tracker.mjs';
import { createProjectUsage } from './project-usage.mjs';
import { normalizeTurnTokenUsageReport } from '../../shared/turn-token-usage.mjs';
import { peerPrincipal } from './relay-principal-test-harness.mjs';
import {
  PROJECT_ACTIVITY_ACTION,
  PROJECT_ACTIVITY_ASK_EVERY_MS,
  PROJECT_ACTIVITY_STALE_HIDE_MS,
  PROJECT_ACTIVITY_TIMEOUT_MS,
  PROJECT_ACTIVITY_TITLE_MAX,
  PROJECT_ACTIVITY_WAITING_MAX,
  cleanActivity,
  createProjectActivityGather,
  inProgressClaims,
} from './project-activity.mjs';

// What a paired relay answers of a project's sessions and cards, and how the
// project's relay asks for it and keeps it.

const AT = '2026-12-01T08:00:00.000Z';
const SELF = 'instance-lab';
const HOME = 'instance-bench';
const OTHER = 'instance-shed';
const quiet = { log() {}, warn() {} };
const MARKER = 'MARKER-card-text-7f3a';
const HOME_ENTRY = { id: 'r-bench', relayId: HOME, name: 'bench-relay', url: 'https://relay-a.example.test', epoch: 0 };
const OTHER_ENTRY = { id: 'r-shed', relayId: OTHER, name: 'shed-relay', url: 'https://relay-c.example.test', epoch: 0 };

/** The paired relay: sessions filed under the bench relay's project `prj_walnut`. */
function pairedRelay({ tracker = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const asks = createRelayAskService({ db, logger: quiet });
  const session = (id, { title = id, ref = { homeRelayId: HOME, projectId: 'prj_walnut', sliceId: 'slc_soil', setAt: AT }, archived = 0 } = {}) => {
    db.prepare(`INSERT INTO conversations (id, title, archived, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run(id, title, archived, AT, AT);
    db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = ?`).run(JSON.stringify(ref), id);
  };
  const activity = tracker ? tracker(db) : null;
  const parts = createProjectParts({ db, selfRelayId: () => SELF, logger: quiet, ...(activity ? { tracker: () => activity } : {}) });
  const registry = { list: () => [HOME_ENTRY, OTHER_ENTRY], get: (id) => [HOME_ENTRY, OTHER_ENTRY].find((entry) => entry.id === id) || null, selfName: () => 'lab-relay' };
  const tool = createProjectTool({ parts, registry, client: { request: async () => { throw new Error('not asked here'); } }, logger: quiet });
  tool.outbox?.stop?.();
  parts.outbox?.()?.stop?.();
  const call = (entry, args, { inbound = true, principal = peerPrincipal(entry) } = {}) => tool.peer({
    action: PROJECT_ACTIVITY_ACTION,
    req: tagPrincipal({ headers: {}, body: { args } }, principal),
    inbound: { inboundEnabled: () => inbound },
  });
  const tokens = createTokenUsageService({ db, now: () => Date.parse(AT), timeZone: 'UTC', logger: quiet });
  const turn = (conversationId, turnId, inputTokens) => {
    const parsed = normalizeTurnTokenUsageReport({ conversationId, turnId, runId: 'run-1', models: [{ model: 'composer-2', inputTokens }] });
    tokens.recordTurn({ conversationId, provider: 'cursor', billing: '', report: parsed.report });
  };
  return { db, asks, session, call, turn, tracker: activity };
}

test('the activity route is a project peer path and its peer route', async () => {
  const { REMOTE_RELAY_PEER_ROUTES } = await import('../../shared/remote-relay-contract.mjs');
  assert.equal(REMOTE_RELAY_PROJECT_PEER_PATHS.project_activity, '/api/remote-projects/activity');
  assert.ok(REMOTE_RELAY_PEER_ROUTES.includes('POST /api/remote-projects/activity'));
});

test('a paired relay answers only with a current pairing\'s key, inbound on, and for the caller\'s own projects', async () => {
  const r = pairedRelay();
  r.session('c-soil');
  const args = { projectId: 'prj_walnut', homeRelayId: HOME };
  const stranger = await r.call({ id: 'r-gone', relayId: 'instance-gone', name: 'gone' }, args);
  assert.equal(stranger.status, 403);
  assert.equal(stranger.body.code, CODES.peerKeyRequired);
  const off = await r.call(HOME_ENTRY, args, { inbound: false });
  assert.equal(off.status, 403);
  assert.equal(off.body.code, CODES.inboundDisabled);
  // Another relay may not read the bench relay's project here.
  const other = await r.call(OTHER_ENTRY, args);
  assert.equal(other.status, 403);
  assert.equal(other.body.code, E.ownerOnly);
  assert.ok(!JSON.stringify(other.body).includes('c-soil'));
  const bad = await r.call(HOME_ENTRY, { projectId: 'walnut; drop', homeRelayId: HOME });
  assert.equal(bad.status, 400);
  const ok = await r.call(HOME_ENTRY, args);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.sessions.map((row) => row.id), ['c-soil']);
});

test('the answer: ids, kinds, states and times, a title cleaned and clipped; never a card\'s text', async () => {
  const r = pairedRelay();
  const hostile = `‮evil\u0007 <img src=x onerror=alert(1)> ${'long title '.repeat(20)}`;
  r.session('c-soil', { title: hostile });
  r.session('c-old', { archived: 1 });
  r.session('c-hazel', { ref: { homeRelayId: HOME, projectId: 'prj_hazel', setAt: AT } });
  const open = r.asks.create({ conversationId: 'c-soil', createdBy: 'c-soil', question: `${MARKER} which colour?` }).id;
  const done = r.asks.create({ conversationId: 'c-soil', createdBy: 'c-soil', question: `${MARKER} done?` }).id;
  r.db.prepare(`UPDATE relay_asks SET status = 'answered' WHERE id = ?`).run(done);
  r.db.prepare(`INSERT INTO queue (id, conversation_id, text, timestamp, status) VALUES ('q-1', 'c-soil', ?, ?, 'processing')`).run(MARKER, AT);
  const { status, body } = await r.call(HOME_ENTRY, { projectId: 'prj_walnut', homeRelayId: HOME });
  assert.equal(status, 200);
  assert.ok(!JSON.stringify(body).includes(MARKER), 'no card text, no prompt');
  const [session] = body.sessions;
  assert.deepEqual(Object.keys(session).sort(), ['id', 'lastActivityAt', 'sliceId', 'title', 'working']);
  assert.equal(session.working, true);
  assert.equal(session.sliceId, 'slc_soil');
  assert.ok(session.title.length <= PROJECT_ACTIVITY_TITLE_MAX);
  assert.doesNotMatch(session.title, /[‮\u0007<>]/u);
  assert.ok(session.title.startsWith('evil img src=x onerror=alert(1)'), session.title);
  assert.deepEqual(body.sessions.map((row) => row.id), ['c-soil'], 'no archived session, no other project');
  assert.deepEqual(body.cards, [{ kind: 'ask', id: open, conversationId: 'c-soil', sliceId: 'slc_soil', status: 'pending', filedAt: body.cards[0].filedAt }]);
  assert.ok(!Number.isNaN(Date.parse(body.cards[0].filedAt)));
});

test('the answer: a session with only a running background task works and names it, clipped; an ended one does not', async () => {
  let clock = Date.parse(AT);
  const r = pairedRelay({ tracker: (db) => createSessionActivityTracker({ db, now: () => clock, setTimer: () => ({}), clearTimer: () => {}, logger: quiet }) });
  const { tracker } = r;
  r.session('c-kiln');
  r.session('c-glaze');
  tracker.noteTaskSet('c-kiln', [{ taskId: 'task-kiln', taskType: 'local_bash', description: `‮fire <b>the kiln</b>\u0007 ${'slowly '.repeat(30)}`, startedAt: clock }]);
  tracker.noteTaskSet('c-glaze', [{ taskId: 'task-glaze', taskType: 'local_bash', description: `${MARKER} mix the glaze`, startedAt: clock }]);
  tracker.noteTaskSettled('c-glaze', { taskId: 'task-glaze', status: 'completed', summary: MARKER });
  clock += 10 * 60 * 1000;
  const { status, body } = await r.call(HOME_ENTRY, { projectId: 'prj_walnut', homeRelayId: HOME });
  assert.equal(status, 200, JSON.stringify(body));
  const byId = Object.fromEntries(body.sessions.map((row) => [row.id, row]));
  assert.deepEqual(Object.keys(byId['c-kiln']).sort(), ['id', 'lastActivityAt', 'sliceId', 'title', 'waitingOn', 'working']);
  assert.equal(byId['c-kiln'].working, true);
  assert.ok(byId['c-kiln'].waitingOn.length <= PROJECT_ACTIVITY_WAITING_MAX, byId['c-kiln'].waitingOn);
  assert.ok(byId['c-kiln'].waitingOn.startsWith('fire bthe kiln/b slowly'), byId['c-kiln'].waitingOn);
  assert.deepEqual(Object.keys(byId['c-glaze']).sort(), ['id', 'lastActivityAt', 'sliceId', 'title', 'working']);
  assert.equal(byId['c-glaze'].working, false, 'a task that ended within the hour is no work');
  assert.ok(!JSON.stringify(body).includes(MARKER), 'no ended task, no summary');
});

test('the answer: a shell task whose description is its command (a Grok terminal, a Copilot shell) names the kind; the command never crosses', async () => {
  const clock = Date.parse(AT);
  const r = pairedRelay({ tracker: (db) => createSessionActivityTracker({ db, now: () => clock, setTimer: () => ({}), clearTimer: () => {}, logger: quiet }) });
  const { tracker } = r;
  r.session('c-grok');
  r.session('c-copilot');
  const grokCommand = `./fire-kiln.sh --note ${MARKER} ${'--hold '.repeat(100)}`;
  tracker.noteTaskSet('c-grok', [{ taskId: 'term-1', taskType: 'local_bash', description: grokCommand.slice(0, 500), command: grokCommand, startedAt: clock }]);
  tracker.noteTaskSet('c-copilot', [{ taskId: 'shell-1', taskType: 'local_bash', description: `mix-glaze ${MARKER}`, command: `mix-glaze ${MARKER}`, startedAt: clock }]);
  const { status, body } = await r.call(HOME_ENTRY, { projectId: 'prj_walnut', homeRelayId: HOME });
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.sessions.map((row) => [row.id, row.working, row.waitingOn]).sort(), [['c-copilot', true, 'shell task'], ['c-grok', true, 'shell task']]);
  assert.ok(!JSON.stringify(body).includes(MARKER), 'no command in the answer');
});

test('cleanActivity: a working session\'s wait that cleans to nothing still names one', () => {
  const out = cleanActivity({ sessions: [{ id: 'c-a', working: true, waitingOn: '\u202e\u0007' }, { id: 'c-b', working: true, waitingOn: '' }] }).sessions;
  assert.deepEqual(out.map((row) => row.waitingOn), ['background task', undefined]);
});

test('the answer carries the usage of the turns run here under the asking relay\'s project, per slice, week and provider', async () => {
  const r = pairedRelay();
  r.session('c-soil');
  r.session('c-hazel', { ref: { homeRelayId: HOME, projectId: 'prj_hazel', setAt: AT } });
  r.turn('c-soil', 'turn-1', 100);
  r.turn('c-soil', 'turn-2', 20);
  r.turn('c-hazel', 'turn-3', 999);
  const { body } = await r.call(HOME_ENTRY, { projectId: 'prj_walnut', homeRelayId: HOME });
  assert.equal(body.usage.since, '2026-12-01');
  assert.deepEqual(body.usage.rows.map((row) => [row.sliceId, row.week, row.provider, row.inputTokens]), [['slc_soil', '2026-11-30', 'cursor', 120]]);
  assert.deepEqual(body.usage.sliceTurns.map((entry) => [entry.slices, entry.noCost, entry.turns]), [[['slc_soil'], ['slc_soil'], 2]]);
  assert.deepEqual(body.usage.weekTurns.map((entry) => [entry.week, entry.turns, entry.noCostTurns]), [['2026-11-30', 2, 2]]);
  // The counts name no session and no turn; the sessions that booked them are listed apart, by slice.
  const { sessions, ...counts } = body.usage;
  assert.ok(!JSON.stringify(counts).includes('c-soil'), 'counts only: no session, no turn');
  assert.deepEqual(sessions, [{ sliceId: 'slc_soil', conversationId: 'c-soil' }]);
});

test('the answer lists the unchecked links toward the asking relay that have booked turns, also under a project it did not ask about; checked ones and another relay\'s never', async () => {
  const r = pairedRelay();
  r.session('c-soil');
  r.session('c-typo', { ref: { homeRelayId: HOME, projectId: 'prj_walnut', sliceId: 'slc_typo', setAt: AT, unverified: true } });
  r.session('c-typo-2', { ref: { homeRelayId: HOME, projectId: 'prj_walnut', sliceId: 'slc_typo', setAt: AT, unverified: true } });
  r.session('c-lost', { ref: { homeRelayId: HOME, projectId: 'prj_lost', setAt: AT, unverified: true } });
  r.session('c-idle', { ref: { homeRelayId: HOME, projectId: 'prj_idle', setAt: AT, unverified: true } });
  r.session('c-shed', { ref: { homeRelayId: OTHER, projectId: 'prj_shed', setAt: AT, unverified: true } });
  r.turn('c-soil', 'turn-1', 100);
  r.turn('c-typo', 'turn-2', 10);
  r.turn('c-typo-2', 'turn-3', 10);
  r.turn('c-lost', 'turn-4', 10);
  r.turn('c-shed', 'turn-5', 10);
  const { body } = await r.call(HOME_ENTRY, { projectId: 'prj_walnut', homeRelayId: HOME });
  assert.deepEqual(body.usageLinks, [
    { projectId: 'prj_lost', sessions: 1, turns: 1, since: AT },
    { projectId: 'prj_walnut', sliceId: 'slc_typo', sessions: 2, turns: 2, since: AT },
  ]);
  assert.ok(!JSON.stringify(body.usageLinks).includes('c-typo'), 'counts only: no session, no turn');
  const shed = await r.call(OTHER_ENTRY, { projectId: 'prj_shed', homeRelayId: OTHER });
  assert.deepEqual(shed.body.usageLinks, [{ projectId: 'prj_shed', sessions: 1, turns: 1, since: AT }]);
  // Checked or corrected: gone from the next answer.
  for (const id of ['c-typo', 'c-typo-2', 'c-lost']) r.db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = ?`).run(JSON.stringify({ homeRelayId: HOME, projectId: 'prj_walnut', sliceId: 'slc_soil', setAt: AT }), id);
  const after = await r.call(HOME_ENTRY, { projectId: 'prj_walnut', homeRelayId: HOME });
  assert.equal('usageLinks' in after.body, false);
});

test('cleanActivity keeps of usageLinks ids and counts only, 20 at most', () => {
  const links = Array.from({ length: 30 }, (_, i) => ({ projectId: `prj_${i}`, sliceId: 'slc_a', sessions: 2, turns: 3, since: AT, title: MARKER }));
  const out = cleanActivity({ usageLinks: [{ projectId: 'prj bad id', turns: 1 }, { projectId: 'prj_zero', turns: 0 }, ...links] }).usageLinks;
  assert.equal(out.length, 20);
  assert.deepEqual(out[0], { projectId: 'prj_0', sliceId: 'slc_a', sessions: 2, turns: 3, since: AT });
  assert.ok(!JSON.stringify(out).includes(MARKER));
  assert.equal('usageLinks' in cleanActivity({ usageLinks: [] }), false);
});

test('cleanActivity keeps the listed fields only, open cards only, 200 of each at most', () => {
  const sessions = Array.from({ length: 250 }, (_, i) => ({ id: `c-${i}`, title: 't', secret: MARKER, working: 'yes' }));
  const cards = [
    { kind: 'ask', id: 'a-1', status: 'pending', title: MARKER, question: MARKER, filedAt: AT },
    { kind: 'ask', id: 'a-2', status: 'answered', filedAt: AT },
    { kind: 'script', id: 'x-1', status: 'pending' },
    ...Array.from({ length: 205 }, (_, i) => ({ kind: 'board', id: `b-${i}`, status: 'pending', filedAt: 'not a time' })),
  ];
  const out = cleanActivity({ sessions, cards, extra: MARKER });
  assert.equal(out.sessions.length, 200);
  assert.equal(out.cards.length, 200);
  assert.ok(!JSON.stringify(out).includes(MARKER));
  assert.equal(out.sessions[0].working, false, 'only true is working');
  const waits = cleanActivity({ sessions: [{ id: 'c-a', working: true, waitingOn: 'fire the kiln' }, { id: 'c-b', working: false, waitingOn: 'mix the glaze' }] }).sessions;
  assert.deepEqual(waits.map((row) => row.waitingOn), ['fire the kiln', undefined], 'only a working session names a wait');
  assert.deepEqual(out.cards[0], { kind: 'ask', id: 'a-1', conversationId: null, sliceId: null, status: 'pending', filedAt: AT });
  // The root of a compacted session's chain, only where it is another session.
  const roots = cleanActivity({ sessions: [{ id: 'c-late', rootId: 'c-first' }, { id: 'c-same', rootId: 'c-same' }, { id: 'c-odd', rootId: { id: MARKER } }, { id: 'c-long', rootId: 'x'.repeat(400) }] }).sessions;
  assert.deepEqual(roots.slice(0, 3).map((row) => row.rootId), ['c-first', undefined, undefined]);
  assert.ok((roots[3].rootId || '').length <= 200);
  assert.equal(out.cards[1].filedAt, null);
  assert.deepEqual(cleanActivity(null), { sessions: [], cards: [] });
  const usage = {
    since: '2026-11-30',
    rows: [{ sliceId: 'slc_soil', week: '2026-12-02', provider: 'cursor', billing: '', turns: 1, inputTokens: 5, note: MARKER }, { provider: '<b>' }],
    sliceTurns: [{ slices: ['slc_soil'], noCost: ['slc_soil'], turns: 1, note: MARKER }],
    weekTurns: [{ week: '2026-12-02', turns: 1, noCostTurns: 1 }],
    extra: MARKER,
  };
  assert.deepEqual(cleanActivity({ usage }).usage, {
    since: '2026-11-30',
    rows: [{ sliceId: 'slc_soil', week: '2026-11-30', provider: 'cursor', billing: '', inputTokens: 5, outputTokens: null, cacheTokens: null, costUsd: null, costIncomplete: false }],
    sliceTurns: [{ slices: ['slc_soil'], noCost: ['slc_soil'], turns: 1 }],
    weekTurns: [{ week: '2026-11-30', turns: 1, noCostTurns: 1 }],
  });
});

// ─── The home side ───────────────────────────────────────────────────────────

function home({ relays, answer, usage = () => null, claims = undefined }) {
  const clock = { now: Date.parse('2026-12-01T10:00:00.000Z') };
  const calls = [];
  let running = 0;
  let most = 0;
  const client = {
    async request(relay, method, path, options) {
      calls.push({ relay: relay.id, method, path, body: options.body, timeoutMs: options.timeoutMs });
      running += 1;
      most = Math.max(most, running);
      try {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return await answer(relay);
      } finally {
        running -= 1;
      }
    },
  };
  const gather = createProjectActivityGather({ registry: { list: () => relays }, client, selfRelayId: () => HOME, usage, now: () => clock.now, ...(claims ? { claims } : {}) });
  return { clock, calls, gather, most: () => most };
}

const lab = { id: 'r-lab', relayId: SELF, name: 'lab-relay', url: 'https://relay-b.example.test', lastStatus: 'online' };
const reply = (extra = {}) => ({
  ok: true,
  relay: 'lab-relay',
  projectId: 'prj_walnut',
  sessions: [{ id: 'c-soil', title: 'Soil', sliceId: 'slc_soil', working: true, lastActivityAt: AT, prompt: MARKER }],
  cards: [{ kind: 'ask', id: 'a-1', conversationId: 'c-soil', sliceId: 'slc_soil', status: 'pending', filedAt: AT, question: MARKER }],
  ...extra,
});

test('a live refresh asks no relay; the page opening asks each, once per 30 s, and keeps only the listed fields', async () => {
  let fail = null;
  const h = home({ relays: [lab], answer: async () => { if (fail) throw fail; return reply(); } });
  const live = await h.gather.gather('prj_walnut');
  assert.equal(h.calls.length, 0);
  assert.deepEqual(live.map((row) => ({ reachable: row.reachable, seenAt: row.seenAt, sessions: row.sessions })), [{ reachable: true, seenAt: null, sessions: [] }]);
  const [first] = await h.gather.gather('prj_walnut', { ask: true });
  assert.deepEqual(h.calls, [{ relay: 'r-lab', method: 'POST', path: REMOTE_RELAY_PROJECT_PEER_PATHS.project_activity, body: { args: { projectId: 'prj_walnut', homeRelayId: HOME } }, timeoutMs: PROJECT_ACTIVITY_TIMEOUT_MS }]);
  assert.equal(first.seenAt, new Date(h.clock.now).toISOString());
  assert.ok(!JSON.stringify(first).includes(MARKER), 'the kept answer is whitelisted');
  assert.deepEqual(first.sessions, cleanActivity(reply()).sessions);
  // Within 30 s: the kept answer, no call.
  h.clock.now += PROJECT_ACTIVITY_ASK_EVERY_MS - 1;
  const again = await h.gather.gather('prj_walnut', { ask: true });
  assert.equal(h.calls.length, 1);
  assert.deepEqual(again[0].cards, first.cards);
  // Later, the relay times out: what it said last, and when.
  h.clock.now += 1;
  fail = Object.assign(new Error('The relay did not answer in 5 s.'), { code: CODES.timeout || 'REMOTE_RELAY_TIMEOUT' });
  const [late] = await h.gather.gather('prj_walnut', { ask: true });
  assert.equal(h.calls.length, 2);
  assert.equal(late.reachable, false);
  assert.equal(late.error, 'The relay did not answer in 5 s.');
  assert.equal(late.seenAt, first.seenAt);
  assert.deepEqual(late.sessions, first.sessions);
});

test('lastState: a kept answer says the relay\'s last asking failed or that it is offline now; a live refresh still leaves it out', async () => {
  let fail = null;
  const relay = { ...lab };
  const h = home({ relays: [relay], answer: async () => { if (fail) throw fail; return reply(); } });
  const pick = ([row]) => ({ reachable: row.reachable, error: row.error });
  assert.deepEqual(pick(await h.gather.gather('prj_walnut', { lastState: true })), { reachable: true, error: undefined }, 'never asked: nothing known against it');
  await h.gather.gather('prj_walnut', { ask: true });
  fail = Object.assign(new Error('The relay did not answer in 5 s.'), { code: 'REMOTE_RELAY_TIMEOUT' });
  h.clock.now += PROJECT_ACTIVITY_ASK_EVERY_MS;
  await h.gather.gather('prj_walnut', { ask: true });
  assert.deepEqual(pick(await h.gather.gather('prj_walnut')), { reachable: true, error: undefined });
  assert.deepEqual(pick(await h.gather.gather('prj_walnut', { lastState: true })), { reachable: false, error: 'The relay did not answer in 5 s.' });
  assert.deepEqual(pick(await h.gather.gather('prj_walnut', { keptOnly: true, lastState: true })), { reachable: false, error: 'The relay did not answer in 5 s.' });
  // It answers again: the failure is gone.
  fail = null;
  h.clock.now += PROJECT_ACTIVITY_ASK_EVERY_MS;
  await h.gather.gather('prj_walnut', { ask: true });
  assert.deepEqual(pick(await h.gather.gather('prj_walnut', { lastState: true })), { reachable: true, error: undefined });
  // Offline in the registry now, before any asking.
  relay.lastStatus = 'offline';
  assert.equal((await h.gather.gather('prj_walnut', { lastState: true }))[0].reachable, false);
  assert.equal((await h.gather.gather('prj_walnut'))[0].reachable, true);
});

test('a kept answer older than 24 h shows no sessions, cards or group names, only when it came (stale); its usage stays', async () => {
  const usage = { since: '2026-11-30', rows: [{ sliceId: 'slc_soil', week: '2026-11-30', provider: 'cursor', billing: '', inputTokens: 50 }], sliceTurns: [{ slices: ['slc_soil'], turns: 2 }] };
  let fail = null;
  const h = home({ relays: [lab], answer: async () => { if (fail) throw fail; return reply({ usage, groupNames: { grp_1: 'Orchard' } }); } });
  const [first] = await h.gather.gather('prj_walnut', { ask: true });
  assert.deepEqual([first.sessions.length, first.cards.length, first.groupNames, first.stale], [1, 1, { grp_1: 'Orchard' }, undefined]);
  fail = Object.assign(new Error('The relay did not answer in 5 s.'), { code: 'REMOTE_RELAY_TIMEOUT' });
  h.clock.now += PROJECT_ACTIVITY_STALE_HIDE_MS;
  const [day] = await h.gather.gather('prj_walnut', { ask: true });
  assert.deepEqual([day.sessions.length, day.stale], [1, undefined], 'at 24 h it still shows');
  h.clock.now += 1;
  const [late] = await h.gather.gather('prj_walnut');
  assert.deepEqual(
    { reachable: late.reachable, stale: late.stale, seenAt: late.seenAt, sessions: late.sessions, cards: late.cards, groupNames: late.groupNames, turns: late.usage.sliceTurns[0].turns, usageAt: late.usageAt },
    { reachable: true, stale: true, seenAt: first.seenAt, sessions: [], cards: [], groupNames: undefined, turns: 2, usageAt: first.seenAt },
  );
  h.clock.now += PROJECT_ACTIVITY_ASK_EVERY_MS;
  const [asked] = await h.gather.gather('prj_walnut', { ask: true });
  assert.deepEqual([asked.reachable, asked.stale, asked.sessions, asked.error], [false, true, [], 'The relay did not answer in 5 s.']);
  // It answers again: all of it shows.
  fail = null;
  h.clock.now += PROJECT_ACTIVITY_ASK_EVERY_MS;
  const [back] = await h.gather.gather('prj_walnut', { ask: true });
  assert.deepEqual([back.reachable, back.stale, back.sessions.length], [true, undefined, 1]);
});

test('a second page opened while the relays are asked waits for their answers; no relay is asked twice', async () => {
  let release = null;
  const held = new Promise((resolve) => { release = resolve; });
  const h = home({ relays: [lab], answer: async () => { await held; return reply(); } });
  const first = h.gather.gather('prj_walnut', { ask: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = h.gather.gather('prj_walnut', { ask: true });
  const live = h.gather.gather('prj_walnut');
  release();
  const [a, b, c] = await Promise.all([first, second, live]);
  assert.equal(h.calls.length, 1);
  for (const [row] of [b, c]) {
    assert.equal(row.seenAt, a[0].seenAt);
    assert.deepEqual(row.sessions, cleanActivity(reply()).sessions);
  }
  // Done: the next opening within 30 s takes the kept answers, with no call.
  const [kept] = await h.gather.gather('prj_walnut', { ask: true });
  assert.equal(h.calls.length, 1);
  assert.deepEqual(kept.sessions, a[0].sessions);
});

test('two pages opened in the same tick share one asking: both get the answers, the relay is asked once', async () => {
  const h = home({ relays: [lab], answer: async () => reply() });
  const [a, b] = await Promise.all([h.gather.gather('prj_walnut', { ask: true }), h.gather.gather('prj_walnut', { ask: true })]);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(b, a);
  assert.deepEqual(b[0].sessions, cleanActivity(reply()).sessions, 'not the empty kept answers');
});

test('a relay without the route is too old; one that takes no calls says so; offline and one-way relays are not asked', async () => {
  const old = { ...lab, id: 'r-old', relayId: 'instance-old' };
  const closed = { ...lab, id: 'r-closed', relayId: 'instance-closed' };
  const offline = { ...lab, id: 'r-off', relayId: 'instance-off', lastStatus: 'offline', lastError: 'connection refused' };
  const oneWay = { ...lab, id: 'r-one', relayId: 'instance-one', name: 'one-relay', peerTokenState: 'unlisted' };
  const h = home({
    relays: [old, closed, offline, oneWay],
    answer: async (relay) => {
      if (relay.id === 'r-old') throw Object.assign(new Error('no route'), { status: 404 });
      throw Object.assign(new Error('refused'), { remoteBody: { code: CODES.inboundDisabled } });
    },
  });
  const rows = await h.gather.gather('prj_walnut', { ask: true });
  assert.deepEqual(h.calls.map((call) => call.relay), ['r-old', 'r-closed']);
  const by = Object.fromEntries(rows.map((row) => [row.id, row]));
  assert.equal(by['r-old'].error, TOO_OLD);
  assert.equal(by['r-closed'].error, 'it takes no calls from other relays now');
  assert.equal(by['r-off'].reachable, false);
  assert.equal(by['r-off'].error, 'connection refused');
  assert.match(by['r-one'].note, /^Added one way/);
  assert.equal(by['r-one'].reachable, true);
});

test('at most four relays are asked at once; the kept answers stay at 200', async () => {
  const relays = Array.from({ length: 9 }, (_, i) => ({ ...lab, id: `r-${i}`, relayId: `instance-${i}` }));
  const h = home({ relays, answer: async () => reply() });
  await h.gather.gather('prj_walnut', { ask: true });
  assert.equal(h.calls.length, 9);
  assert.ok(h.most() <= 4, `${h.most()} at once`);
  const one = home({ relays: [lab], answer: async () => reply() });
  for (let i = 0; i < 220; i += 1) await one.gather.gather(`prj_p${i}`, { ask: true });
  assert.equal(one.gather.keptSize(), 200);
});

test('a relay\'s usage is kept with its time; after a restart a sleeping relay shows it from the database; an older relay needs a newer OAR', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const store = createProjectUsage({ db, logger: quiet });
  const usage = { since: '2026-11-30', rows: [{ sliceId: 'slc_soil', week: '2026-11-30', provider: 'cursor', billing: '', inputTokens: 50 }], sliceTurns: [{ slices: ['slc_soil'], turns: 2 }] };
  let answer = async () => reply({ usage });
  const h = home({ relays: [lab], answer: () => answer(), usage: () => store });
  const [first] = await h.gather.gather('prj_walnut', { ask: true });
  assert.deepEqual([first.usage.sliceTurns[0].turns, first.usageAt, first.usageMissing], [2, new Date(h.clock.now).toISOString(), undefined]);
  assert.deepEqual(store.keptPeers('prj_walnut').map((row) => [row.relayId, row.at, row.usage.rows[0].inputTokens]), [[SELF, first.usageAt, 50]]);
  // A restart: nothing in memory, the relay asleep.
  const later = home({ relays: [{ ...lab, lastStatus: 'offline' }], answer: async () => { throw new Error('not asked'); }, usage: () => store });
  later.clock.now += 3_600_000;
  const [asleep] = await later.gather.gather('prj_walnut', { ask: true });
  assert.equal(later.calls.length, 0);
  assert.deepEqual([asleep.reachable, asleep.seenAt, asleep.usage.sliceTurns[0].turns, asleep.usageAt], [false, null, 2, first.usageAt]);
  // An older relay answers without usage.
  answer = async () => reply();
  h.clock.now += PROJECT_ACTIVITY_ASK_EVERY_MS;
  const [older] = await h.gather.gather('prj_walnut', { ask: true });
  assert.deepEqual([older.usage, older.usageAt, older.usageMissing], [null, null, true]);
  // A relay no longer paired keeps its last usage, marked.
  const unpaired = home({ relays: [], answer: async () => reply(), usage: () => store });
  await unpaired.gather.gather('prj_walnut', { ask: true });
  assert.deepEqual(store.keptPeers('prj_walnut').map((row) => [row.relayId, row.unpaired, row.usage.rows[0].inputTokens]), [[SELF, true, 50]]);
  // Without a store (or a throwing one): the page still reads.
  const bare = home({ relays: [lab], answer: async () => reply({ usage }), usage: () => { throw new Error('no database'); } });
  const [plain] = await bare.gather.gather('prj_walnut', { ask: true });
  assert.equal(plain.usage.sliceTurns[0].turns, 2);
});

// ─── Claimers ────────────────────────────────────────────────────────────────

test('the answer: the claimers the home names work by a turn or a background sub-agent, linked to another project or to none; an idle one does not; none is named by title, an unknown id is left out', async () => {
  const r = pairedRelay({ tracker: (db) => createSessionActivityTracker({ db, now: () => Date.parse(AT), setTimer: () => ({}), clearTimer: () => {}, logger: quiet }) });
  r.session('c-turn', { title: MARKER, ref: null });
  r.session('c-agent', { title: MARKER, ref: { homeRelayId: OTHER, projectId: 'prj_hazel', setAt: AT } });
  r.session('c-idle', { title: MARKER, ref: null });
  r.db.prepare(`INSERT INTO queue (id, conversation_id, text, timestamp, status) VALUES ('q-turn', 'c-turn', ?, ?, 'processing')`).run(MARKER, AT);
  r.db.prepare(`
    INSERT INTO subagent_runs (id, queue_message_id, conversation_id, display_name, status, started_at, updated_at, background)
    VALUES ('toolu_fixture_claim', 'q-fixture', 'c-agent', 'paint the rails', 'running', ?, ?, 1)`).run(AT, AT);
  const { status, body } = await r.call(HOME_ENTRY, { projectId: 'prj_walnut', homeRelayId: HOME, claimers: ['c-turn', 'c-agent', 'c-idle', 'c-unknown', 7] });
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.claimers, [
    { id: 'c-turn', working: true },
    { id: 'c-agent', working: true, waitingOn: 'paint the rails' },
    { id: 'c-idle', working: false },
  ]);
  assert.deepEqual(body.sessions, [], 'a claimer is no session of the project');
  assert.ok(!JSON.stringify(body).includes(MARKER));
  // Not asked: no claimers.
  assert.equal('claimers' in (await r.call(HOME_ENTRY, { projectId: 'prj_walnut', homeRelayId: HOME })).body, false);
});

test('inProgressClaims: the claims of in-progress slices only', () => {
  const claimed = (conversationId, relayId) => ({ conversationId, relayId, at: AT });
  const view = { milestones: [
    { slices: [{ state: 'in_progress', claimed: claimed('c-a', SELF) }, { state: 'implemented', claimed: claimed('c-b', SELF) }] },
    { slices: [{ state: 'in_progress', claimed: { conversationId: 'c-c' } }, { state: 'in_progress', claimed: null }] },
  ] };
  assert.deepEqual(inProgressClaims(view), [{ relayId: SELF, conversationId: 'c-a' }, { relayId: '', conversationId: 'c-c' }]);
  assert.deepEqual(inProgressClaims(null), []);
});

test('the home names each relay its own claimers, keeps what it answers of them, and asks as before when there are none', async () => {
  const shed = { ...OTHER_ENTRY, lastStatus: 'online' };
  const h = home({
    relays: [lab, shed],
    claims: () => [{ relayId: SELF, conversationId: 'c-far' }, { relayId: HOME, conversationId: 'c-here' }],
    answer: async (relay) => (relay.id === 'r-lab' ? reply({ claimers: [{ id: 'c-far', working: true, title: MARKER }] }) : reply({ sessions: [] })),
  });
  const rows = await h.gather.gather('prj_walnut', { ask: true });
  const args = Object.fromEntries(h.calls.map((call) => [call.relay, call.body.args]));
  assert.deepEqual(args['r-lab'].claimers, ['c-far']);
  assert.equal('claimers' in args['r-shed'], false);
  assert.deepEqual(rows.find((row) => row.id === 'r-lab').claimers, [{ id: 'c-far', working: true }]);
  assert.equal('claimers' in rows.find((row) => row.id === 'r-shed'), false);
  // A live refresh: the kept answer, claimers included.
  assert.deepEqual((await h.gather.gather('prj_walnut')).find((row) => row.id === 'r-lab').claimers, [{ id: 'c-far', working: true }]);
  // A claims read that throws: asked as before.
  const broken = home({ relays: [lab], claims: () => { throw new Error('gone'); }, answer: async () => reply() });
  await broken.gather.gather('prj_walnut', { ask: true });
  assert.equal('claimers' in broken.calls[0].body.args, false);
});
