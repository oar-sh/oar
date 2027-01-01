import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import Database from 'better-sqlite3';
import { applySchema } from '../../db-schema.mjs';
import { PROJECT_REF_COLUMN } from '../../migrations/0045-session-project-ref.mjs';
import { createProjectPage } from '../../services/project-page.mjs';
import { createProjectParts } from '../../services/project-tool.mjs';
import { cleanOwnerPage } from '../../services/project-owner-page.mjs';
import { createSessionActivityTracker } from '../../services/session-activity-tracker.mjs';
import { pageModel, renderProjectPage } from './project-page-view.mjs';

// An in-progress slice spins while the session that claimed it works, also
// when that session is linked to another project or to none. Names invented.

const { document } = new JSDOM('<!doctype html><body></body>').window;
const SELF = 'relay-a';
const PEER = 'relay-b';
const AT = '2026-12-20T09:00:00.000Z';
const QUIET = { log() {}, warn() {} };
const OWNER = { kind: 'person' };
const agent = (conversationId, relayId = SELF) => ({ kind: 'agent', relayId, conversationId, relayName: relayId === SELF ? 'relay A' : 'relay B', rights: [], lineage: [{ relayId, conversationId }] });

// ─── The view model ─────────────────────────────────────────────────────────

const slice = (id, key, state, extra = {}) => ({ id, key, title: key, state, version: 1, commitCheck: 'none', claimed: null, awaitingOwner: false, verified: null, ...extra });
const claim = (conversationId, extra = {}) => ({ relayId: SELF, conversationId, at: AT, local: true, title: 'Builds the gate', relayName: '', ...extra });
const view = (slices, sessions = []) => ({
  project: { id: 'prj_orchard', key: 'orchard', name: 'Orchard', state: 'active', version: 2 },
  milestones: [{ id: 'mil_a', key: 'fence', title: 'Fence', state: 'open', version: 1, slices }],
  links: [],
  history: { entries: [] },
  activity: [{ id: 'self', self: true, reachable: true, sessions, cards: [] }],
});
const model = (page) => pageModel(page, { now: Date.parse(AT) }).blocks.milestones.milestones[0];

test('pageModel: a working claimer lights its in-progress slice and the milestone; an idle one, or one of a slice no longer in progress, does not', () => {
  const lit = model(view([slice('slc_gate', 'gate', 'in_progress', { claimed: claim('conv-gate', { working: true }) })]));
  assert.deepEqual([lit.slices[0].active, lit.running], [true, true]);
  const idle = model(view([slice('slc_gate', 'gate', 'in_progress', { claimed: claim('conv-gate') })]));
  assert.deepEqual([idle.slices[0].active, idle.running], [false, false]);
  const done = model(view([slice('slc_gate', 'gate', 'implemented', { claimed: claim('conv-gate', { working: true }) })]));
  assert.deepEqual([done.slices[0].active, done.running], [false, false]);
});

test('pageModel: a linked working session lights its slice as before; the claimer is not added to Running now, so nothing counts twice', () => {
  const linked = { id: 'conv-post', title: 'Sets the posts', sliceId: 'slc_post', working: true, lastActivityAt: AT };
  const page = view([
    slice('slc_post', 'post', 'in_progress'),
    slice('slc_gate', 'gate', 'in_progress', { claimed: claim('conv-gate', { working: true }) }),
    // Claimed by the linked session itself: one row in Running now.
    slice('slc_rail', 'rail', 'in_progress', { claimed: claim('conv-post', { working: true }) }),
  ], [linked]);
  const shown = pageModel(page, { now: Date.parse(AT) });
  assert.deepEqual(shown.blocks.milestones.milestones[0].slices.map((row) => row.active), [true, true, true]);
  assert.deepEqual(shown.blocks.running.sessions.map((row) => row.id), ['conv-post']);
  const root = renderProjectPage(document, page);
  assert.deepEqual([...root.querySelectorAll('.project-page-session-row')].map((row) => row.dataset.sessionId), ['conv-post']);
  assert.deepEqual([...root.querySelectorAll('.project-slice.is-active')].map((row) => row.dataset.sliceId), ['slc_post', 'slc_gate', 'slc_rail']);
});

// ─── The page as the relay reads it ─────────────────────────────────────────

function relay({ gather = async () => [] } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const tracker = createSessionActivityTracker({ db, now: () => Date.parse(AT), setTimer: () => ({}), clearTimer: () => {}, logger: QUIET });
  const parts = createProjectParts({ db, selfRelayId: () => SELF, logger: QUIET, tracker: () => tracker });
  const service = parts.service();
  service.createProject(OWNER, { key: 'orchard', name: 'Orchard' });
  service.addMilestone(OWNER, 'orchard', { key: 'fence', title: 'Fence' });
  for (const key of ['gate', 'post', 'rail']) service.addSlice(OWNER, 'orchard', { milestone: 'fence', key, title: key });
  const session = (id, ref = null) => {
    db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, `Session ${id}`, AT, AT);
    if (ref) db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = ?`).run(JSON.stringify(ref), id);
  };
  const turn = (id) => db.prepare(`INSERT INTO queue (id, conversation_id, text, timestamp, status) VALUES (?, ?, 'go on', ?, 'processing')`).run(`q-${id}`, id, AT);
  const background = (id) => db.prepare(`
    INSERT INTO subagent_runs (id, queue_message_id, conversation_id, display_name, status, started_at, updated_at, background)
    VALUES (?, 'q-fixture', ?, 'paint the rails', 'running', ?, ?, 1)`).run(`toolu_${id}`, id, AT, AT);
  const page = createProjectPage({ parts, sessionOf: (id) => db.prepare('SELECT id, title FROM conversations WHERE id = ?').get(id) || null, gather });
  const read = async () => {
    const data = await page.read('orchard');
    const shown = pageModel(data, { now: Date.parse(AT) }).blocks.milestones.milestones[0];
    return { data, shown, active: Object.fromEntries(shown.slices.map((row) => [row.key, row.active])) };
  };
  return { db, parts, service, session, turn, background, read };
}

test('the page: a claimer here linked to no project with a turn running, or linked to another project with only a background sub-agent running, lights its slice; an idle claimer does not', async () => {
  const r = relay();
  r.session('conv-gate');
  r.session('conv-post', { homeRelayId: SELF, projectId: 'prj_other', sliceId: 'slc_other', setAt: AT });
  r.session('conv-rail');
  for (const [conv, key] of [['conv-gate', 'gate'], ['conv-post', 'post'], ['conv-rail', 'rail']]) {
    r.service.setSliceState(agent(conv), 'orchard', key, { state: 'in_progress', note: 'claimed' });
  }
  assert.deepEqual((await r.read()).active, { gate: false, post: false, rail: false });
  r.turn('conv-gate');
  r.background('conv-post');
  const { data, shown, active } = await r.read();
  assert.deepEqual(active, { gate: true, post: true, rail: false });
  assert.equal(shown.running, true);
  const claims = Object.fromEntries(data.milestones[0].slices.map((row) => [row.key, row.claimed.working === true]));
  assert.deepEqual(claims, { gate: true, post: true, rail: false });
  // Neither claimer is linked: Running now lists none of them.
  assert.deepEqual(data.activity[0].sessions, []);
  // The open page follows every claimer's turns, the idle one's too.
  assert.deepEqual(data.activity[0].claimers, ['conv-gate', 'conv-post', 'conv-rail']);
});

test('the page: a compacted claimer, its claim kept under the root, lights its slice by its successor\'s turn; the page follows every link', async () => {
  const r = relay();
  r.session('conv-gate');
  r.session('conv-gate-next');
  r.db.prepare(`UPDATE conversations SET compacted_into = 'conv-gate-next' WHERE id = 'conv-gate'`).run();
  r.db.prepare(`UPDATE conversations SET compacted_from = 'conv-gate' WHERE id = 'conv-gate-next'`).run();
  r.service.setSliceState(agent('conv-gate'), 'orchard', 'gate', { state: 'in_progress', note: 'claimed' });
  assert.equal((await r.read()).active.gate, false);
  r.turn('conv-gate-next');
  const { data, active } = await r.read();
  assert.equal(active.gate, true);
  assert.deepEqual(data.activity[0].claimers, ['conv-gate', 'conv-gate-next']);
});

test('the page: a linked claimer at work counts once, its slice lit as before', async () => {
  const r = relay();
  r.session('conv-gate');
  r.service.setSliceState(agent('conv-gate'), 'orchard', 'gate', { state: 'in_progress', note: 'claimed' });
  const sliceId = r.service.readProject('orchard', { historyLimit: 0 }).milestones[0].slices.find((row) => row.key === 'gate').id;
  r.db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = 'conv-gate'`).run(JSON.stringify({ homeRelayId: SELF, projectId: r.service.readProject('orchard', { historyLimit: 0 }).project.id, sliceId, setAt: AT }));
  r.turn('conv-gate');
  const { data, active } = await r.read();
  assert.equal(active.gate, true);
  assert.deepEqual(data.activity[0].sessions.map((row) => [row.id, row.working]), [['conv-gate', true]]);
});

test('the page: a claimer on a paired relay lights the slice by that relay\'s answer; one it says is idle, or another relay\'s answer, does not; the paired relay\'s owner page keeps the light', async () => {
  let claimers = [];
  const r = relay({ gather: async () => [{ id: 'r-b', relayId: PEER, name: 'relay B', self: false, reachable: true, sessions: [], cards: [], claimers }] });
  r.service.setSliceState(agent('conv-far', PEER), 'orchard', 'gate', { state: 'in_progress', note: 'claimed' });
  r.service.setSliceState(agent('conv-near', PEER), 'orchard', 'post', { state: 'in_progress', note: 'claimed' });
  r.session('conv-same-id');
  r.turn('conv-same-id');
  r.service.setSliceState(agent('conv-same-id'), 'orchard', 'rail', { state: 'in_progress', note: 'claimed' });
  claimers = [{ id: 'conv-far', working: true }, { id: 'conv-near', working: false }];
  const { data, active } = await r.read();
  assert.deepEqual(active, { gate: true, post: false, rail: true });
  // The paired relay's entry carries no claimer list onwards.
  assert.equal('claimers' in data.activity[1], false);
  const owned = cleanOwnerPage(data, { home: { relayId: SELF, name: 'relay A' }, viewerRelayId: PEER, relayNameOf: () => 'relay B', now: AT, ops: [] });
  const ownedActive = pageModel(owned, { now: Date.parse(AT) }).blocks.milestones.milestones[0].slices.map((row) => [row.key, row.active]);
  assert.deepEqual(ownedActive, [['gate', true], ['post', false], ['rail', true]]);
  // The home's claimer ids stay on the home.
  assert.equal(data.activity[0].claimers.includes('conv-same-id'), true);
  assert.equal(owned.activity.some((entry) => 'claimers' in entry), false);
  // The same id on another relay lights nothing here.
  claimers = [{ id: 'conv-near', working: true }];
  const moved = await relay({ gather: async () => [{ id: 'r-c', relayId: 'relay-c', name: 'relay C', self: false, reachable: true, sessions: [], cards: [], claimers }] });
  moved.service.setSliceState(agent('conv-near', PEER), 'orchard', 'post', { state: 'in_progress', note: 'claimed' });
  assert.equal((await moved.read()).active.post, false);
});
