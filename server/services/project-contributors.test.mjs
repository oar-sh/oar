import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { PROJECT_REF_COLUMN } from '../migrations/0045-session-project-ref.mjs';
import { normalizeTurnTokenUsageReport } from '../../shared/turn-token-usage.mjs';
import { createTokenUsageService } from './token-usage-service.mjs';
import { createProjectService } from './project-service.mjs';
import { createProjectUsage, cleanUsage } from './project-usage.mjs';
import { readAction } from './project-peer.mjs';
import { createProjectParts } from './project-tool.mjs';
import { createProjectPage } from './project-page.mjs';
import { cleanOwnerPage } from './project-owner-page.mjs';
import {
  CONTRIBUTOR_ROLES,
  PROJECT_SESSIONS_MAX,
  SLICE_CONTRIBUTORS_MAX,
  cleanSessions,
  createProjectContributors,
} from './project-contributors.mjs';

// A slice's contributors: who booked a turn on it or moved it, once each,
// by relay and chain root, with a role. Names invented.

const SELF = 'relay-a';
const OTHER = 'relay-b';
const OWNER = { kind: 'person' };
const AT = '2026-12-20T09:00:00.000Z';
const QUIET = { log() {}, warn() {} };
const COMMIT = 'c'.repeat(40);

const agent = (conversationId, extra = {}) => ({ kind: 'agent', relayId: SELF, conversationId, relayName: 'relay A', rights: [], lineage: [], ...extra });

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  let tick = Date.parse(AT);
  const now = () => (tick += 1000);
  const projects = createProjectService({ db, selfRelayId: SELF, now, logger: QUIET });
  projects.createProject(OWNER, { key: 'alpha', name: 'Alpha' });
  projects.addMilestone(OWNER, 'alpha', { key: 'm1', title: 'First' });
  for (const key of ['parser', 'lexer']) projects.addSlice(OWNER, 'alpha', { milestone: 'm1', key, title: key });
  const tokens = createTokenUsageService({ db, now, timeZone: 'UTC', logger: QUIET });
  const contributors = createProjectContributors({ db, selfRelayId: () => SELF, logger: QUIET });
  const view = () => projects.readProject('alpha', { historyLimit: 0 });
  const s = {
    db,
    projects,
    contributors,
    view,
    projectId: view().project.id,
    sliceId: (key) => view().milestones[0].slices.find((slice) => slice.key === key).id,
    // A session row; `from`: the session it was compacted from.
    session(id, { from = null, slice = null } = {}) {
      db.prepare('INSERT INTO conversations (id, title, created_at, updated_at, compacted_from) VALUES (?, ?, ?, ?, ?)').run(id, id, AT, AT, from);
      if (from) db.prepare('UPDATE conversations SET compacted_into = ? WHERE id = ?').run(id, from);
      if (slice) db.prepare(`UPDATE conversations SET ${PROJECT_REF_COLUMN} = ? WHERE id = ?`).run(JSON.stringify({ homeRelayId: SELF, projectId: s.projectId, sliceId: s.sliceId(slice), setAt: AT }), id);
    },
    turn(conversationId, turnId) {
      const parsed = normalizeTurnTokenUsageReport({ conversationId, turnId, runId: 'run-1', models: [{ model: 'composer-2', inputTokens: 10 }] });
      assert.equal(parsed.ok, true, parsed.error);
      tokens.recordTurn({ conversationId, provider: 'cursor', billing: '', report: parsed.report });
    },
    move: (actor, key, state, extra = {}) => projects.setSliceState(actor, 'alpha', key, { state, note: 'moved', ...extra }),
    of: (key, options) => contributors.ofView(view(), options).get(s.sliceId(key)) || [],
  };
  return s;
}

test('who claimed, implemented and verified a slice is listed once each, with relay, chain root and role', () => {
  const s = setup();
  for (const id of ['conv-impl', 'conv-check']) s.session(id);
  s.move(agent('conv-impl'), 'parser', 'in_progress');
  s.move(agent('conv-impl'), 'parser', 'implemented', { commit: COMMIT });
  s.move(agent('conv-check'), 'parser', 'verified', { checkNote: 'read the diff' });
  assert.deepEqual(s.of('parser'), [
    { relayId: SELF, conversationId: 'conv-impl', role: CONTRIBUTOR_ROLES.implementer },
    { relayId: SELF, conversationId: 'conv-check', role: CONTRIBUTOR_ROLES.checker },
  ]);
  // A slice nobody worked on has no list; the owner's moves name no session.
  s.move(OWNER, 'lexer', 'ready');
  assert.equal(s.contributors.ofView(s.view()).has(s.sliceId('lexer')), false);
  const attached = s.contributors.attach(s.view()).milestones[0].slices;
  assert.deepEqual(attached.map((slice) => [slice.key, 'contributors' in slice]), [['parser', true], ['lexer', false]]);
  // implementers keeps its meaning: who vouched for the evidence.
  assert.deepEqual(attached[0].implementers.map((who) => who.conversationId), ['conv-impl']);
});

test('a session that only booked turns on the slice is a helper; one that also moved it keeps the higher role', () => {
  const s = setup();
  s.session('conv-impl', { slice: 'parser' });
  s.session('conv-help', { slice: 'parser' });
  s.session('conv-elsewhere', { slice: 'lexer' });
  s.move(agent('conv-impl'), 'parser', 'in_progress');
  s.turn('conv-impl', 'turn-1');
  s.turn('conv-help', 'turn-2');
  s.turn('conv-help', 'turn-3');
  s.turn('conv-elsewhere', 'turn-4');
  assert.deepEqual(s.of('parser'), [
    { relayId: SELF, conversationId: 'conv-impl', role: 'implementer' },
    { relayId: SELF, conversationId: 'conv-help', role: 'helper' },
  ]);
  assert.deepEqual(s.of('lexer'), [{ relayId: SELF, conversationId: 'conv-elsewhere', role: 'helper' }]);
});

test('a compacted session and the ones it became are one contributor, named by the chain\'s root', () => {
  const s = setup();
  s.session('conv-root', { slice: 'parser' });
  s.move(agent('conv-root'), 'parser', 'in_progress');
  s.turn('conv-root', 'turn-1');
  // Compacted twice; the later sessions book turns and the last one sets implemented.
  s.session('conv-second', { from: 'conv-root', slice: 'parser' });
  s.session('conv-third', { from: 'conv-second', slice: 'parser' });
  s.turn('conv-second', 'turn-2');
  s.turn('conv-third', 'turn-3');
  s.move(agent('conv-third', { lineage: [{ relayId: SELF, conversationId: 'conv-root' }] }), 'parser', 'implemented', { commit: COMMIT });
  assert.equal(s.contributors.rootOf('conv-third'), 'conv-root');
  assert.equal(s.contributors.rootOf('conv-unknown'), 'conv-unknown');
  assert.deepEqual(s.of('parser'), [{ relayId: SELF, conversationId: 'conv-root', role: 'implementer' }]);
  // What this relay would answer a home: the root, once.
  assert.deepEqual(s.contributors.sessions({ homeRelayId: SELF, projectId: s.projectId }), [{ sliceId: s.sliceId('parser'), conversationId: 'conv-root' }]);
});

test('a pipeline step\'s session has its segment as the role, over implementer and checker', () => {
  const s = setup();
  s.session('conv-step');
  const run = { runId: 'run_one', stepId: 'stp_one', segment: 'implement' };
  s.move(agent('conv-step', { run }), 'parser', 'in_progress');
  s.move(agent('conv-step', { run }), 'parser', 'implemented', { commit: COMMIT });
  // The same session on a paired relay, as the mirror writes it.
  s.move({ ...agent('conv-far', { run: { ...run, segment: 'build' } }), relayId: OTHER, lineage: [{ relayId: OTHER, conversationId: 'conv-far' }] }, 'lexer', 'in_progress');
  assert.deepEqual(s.of('parser'), [{ relayId: SELF, conversationId: 'conv-step', role: 'implement' }]);
  assert.deepEqual(s.of('lexer'), [{ relayId: OTHER, conversationId: 'conv-far', role: 'build' }]);
  // The run's own writes are no session.
  s.projects.addSlice(OWNER, 'alpha', { milestone: 'm1', key: 'gate', title: 'gate' });
  s.move(agent('pipeline run run_one'), 'gate', 'in_progress');
  assert.deepEqual(s.of('gate'), []);
});

test('a paired relay\'s answer adds no session by itself: a session no step of this relay names is dropped', () => {
  const s = setup();
  s.session('conv-impl');
  s.move(agent('conv-impl'), 'parser', 'in_progress');
  const peers = [{
    relayId: OTHER,
    sessions: [
      { sliceId: s.sliceId('parser'), conversationId: 'conv-claimed-by-b' },
      { sliceId: s.sliceId('lexer'), conversationId: 'conv-claimed-by-b' },
      { sliceId: 'slc_of_another_project', conversationId: 'conv-claimed-by-b' },
    ],
  }, { relayId: SELF, sessions: [{ sliceId: s.sliceId('lexer'), conversationId: 'conv-as-self' }] }, null, { relayId: '', sessions: [] }];
  assert.deepEqual(s.of('parser', { peers }), [{ relayId: SELF, conversationId: 'conv-impl', role: 'implementer' }]);
  assert.deepEqual(s.of('lexer', { peers }), []);
});

test('cleanSessions keeps ids only, no pair twice, and stops at the cap; a slice lists at most its cap', () => {
  assert.deepEqual(cleanSessions(null), []);
  assert.deepEqual(cleanSessions('many'), []);
  assert.deepEqual(cleanSessions([
    { sliceId: ' slc_a ', conversationId: 'conv-1', title: 'not kept' },
    { sliceId: 'slc_a', conversationId: 'conv-1' },
    { sliceId: 'slc_a' },
    { conversationId: 'conv-2' },
    { sliceId: 7, conversationId: 'conv-3' },
    { sliceId: 'slc_a', conversationId: 'x'.repeat(201) },
    null,
    { sliceId: 'slc_b', conversationId: 'conv-1' },
  ]), [{ sliceId: 'slc_a', conversationId: 'conv-1' }, { sliceId: 'slc_b', conversationId: 'conv-1' }]);
  const many = Array.from({ length: PROJECT_SESSIONS_MAX + 20 }, (_, at) => ({ sliceId: 'slc_a', conversationId: `conv-${at}` }));
  assert.equal(cleanSessions(many).length, PROJECT_SESSIONS_MAX);

  const s = setup();
  for (let at = 0; at < SLICE_CONTRIBUTORS_MAX + 5; at += 1) {
    s.session(`conv-${at}`, { slice: 'parser' });
    s.turn(`conv-${at}`, `turn-${at}`);
  }
  assert.equal(s.of('parser').length, SLICE_CONTRIBUTORS_MAX);
});

test('the usage answer to a home names the sessions of the booked turns, and only when there are any', () => {
  const s = setup();
  const usage = createProjectUsage({ db: s.db, now: () => Date.parse(AT), timeZone: 'UTC', logger: QUIET });
  const empty = usage.peerAnswer({ homeRelayId: SELF, projectId: s.projectId });
  assert.equal('sessions' in empty, false);
  s.session('conv-help', { slice: 'parser' });
  s.turn('conv-help', 'turn-1');
  const answer = usage.peerAnswer({ homeRelayId: SELF, projectId: s.projectId });
  assert.deepEqual(answer.sessions, [{ sliceId: s.sliceId('parser'), conversationId: 'conv-help' }]);
  // As the home keeps it: cleaned, and gone when nothing valid is left.
  const kept = cleanUsage(JSON.parse(JSON.stringify({ ...answer, sessions: [...answer.sessions, { sliceId: '', conversationId: 'conv-x' }, { sliceId: 'slc_a', conversationId: 'conv-y', title: 'dropped field' }] })));
  assert.deepEqual(kept.sessions, [{ sliceId: s.sliceId('parser'), conversationId: 'conv-help' }, { sliceId: 'slc_a', conversationId: 'conv-y' }]);
  assert.equal('sessions' in cleanUsage({ ...answer, sessions: [{ sliceId: '' }] }), false);
});

test('the usage answer names no session to another home than the one the turns were booked for', () => {
  const s = setup();
  const usage = createProjectUsage({ db: s.db, now: () => Date.parse(AT), timeZone: 'UTC', logger: QUIET });
  s.session('conv-help', { slice: 'parser' });
  s.turn('conv-help', 'turn-1');
  assert.equal(usage.peerAnswer({ homeRelayId: SELF, projectId: s.projectId }).sessions.length, 1);
  // Asked as another home, for the same project id: no session and no turn of this home's.
  const other = usage.peerAnswer({ homeRelayId: OTHER, projectId: s.projectId });
  assert.deepEqual(other?.sessions ?? [], []);
  assert.deepEqual(other?.rows ?? [], []);
  assert.deepEqual(s.contributors.sessions({ homeRelayId: OTHER, projectId: s.projectId }), []);
});

test('read_project: the full view lists each slice\'s contributors, the compact view carries their count, a slice without any has no field', () => {
  const s = setup();
  for (const id of ['conv-impl', 'conv-check']) s.session(id);
  s.move(agent('conv-impl'), 'parser', 'in_progress');
  s.move(agent('conv-impl'), 'parser', 'implemented', { commit: COMMIT });
  s.move(agent('conv-check'), 'parser', 'verified', { checkNote: 'read the diff' });
  const read = (args) => readAction(s.projects, 'read_project', { project: 'alpha', ...args }, { contributors: s.contributors });
  const slicesOf = (answer) => answer.milestones.flatMap((milestone) => milestone.slices);
  const full = slicesOf(read({}));
  assert.deepEqual(full.find((slice) => slice.key === 'parser').contributors, [
    { relayId: SELF, conversationId: 'conv-impl', role: 'implementer' },
    { relayId: SELF, conversationId: 'conv-check', role: 'checker' },
  ]);
  assert.equal('contributors' in full.find((slice) => slice.key === 'lexer'), false);
  const compact = slicesOf(read({ view: 'compact' }));
  assert.equal(compact.find((slice) => slice.key === 'parser').contributors, 2);
  assert.equal('contributors' in compact.find((slice) => slice.key === 'lexer'), false);
  // Without the reader (no database), the views are what they were.
  const bare = slicesOf(readAction(s.projects, 'read_project', { project: 'alpha' }, {}));
  assert.equal(bare.some((slice) => 'contributors' in slice), false);
});

test('the page: a contributor here by its title, a session of a paired relay by that relay\'s name; the paired relay\'s owner page keeps no third relay\'s session', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createProjectParts({ db, selfRelayId: () => SELF, logger: QUIET });
  const service = parts.service();
  service.createProject(OWNER, { key: 'alpha', name: 'Alpha' });
  service.addMilestone(OWNER, 'alpha', { key: 'm1', title: 'First' });
  service.addSlice(OWNER, 'alpha', { milestone: 'm1', key: 'parser', title: 'Parser' });
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run('conv-check', 'Checks the parser', AT, AT);
  const run = { runId: 'run_one', stepId: 'stp_one', segment: 'implement' };
  const far = (relayId, conversationId, extra = {}) => ({ ...agent(conversationId, extra), relayId, lineage: [{ relayId, conversationId }] });
  service.setSliceState(far(OTHER, 'conv-far', { run }), 'alpha', 'parser', { state: 'in_progress', note: 'claimed' });
  service.setSliceState(far(OTHER, 'conv-far', { run }), 'alpha', 'parser', { state: 'implemented', note: 'done', commit: COMMIT });
  service.setSliceState(far('relay-c', 'conv-third'), 'alpha', 'parser', { state: 'in_progress', note: 'again' });
  service.setSliceState(far('relay-c', 'conv-third'), 'alpha', 'parser', { state: 'implemented', note: 'done again', commit: COMMIT });
  service.setSliceState(agent('conv-check'), 'alpha', 'parser', { state: 'verified', checkNote: 'read the diff' });
  // A session of this relay that is gone from its list.
  service.addSlice(OWNER, 'alpha', { milestone: 'm1', key: 'lexer', title: 'Lexer' });
  service.setSliceState(agent('conv-gone'), 'alpha', 'lexer', { state: 'in_progress', note: 'claimed' });
  const names = { [OTHER]: 'relay B', 'relay-c': 'relay C' };
  const page = await createProjectPage({
    parts,
    sessionOf: (id) => (id === 'conv-check' ? { id, title: 'Checks the parser' } : null),
    relayNameOf: (id) => names[id] || '',
  }).read('alpha');
  const [parser, lexer] = page.milestones[0].slices;
  assert.deepEqual(parser.contributors, [
    { relayId: OTHER, conversationId: 'conv-far', role: 'implement', local: false, title: null, relayName: 'relay B' },
    { relayId: 'relay-c', conversationId: 'conv-third', role: 'implementer', local: false, title: null, relayName: 'relay C' },
    { relayId: SELF, conversationId: 'conv-check', role: 'checker', local: true, here: true, title: 'Checks the parser', relayName: '' },
  ]);
  assert.deepEqual(lexer.contributors, [{ relayId: SELF, conversationId: 'conv-gone', role: 'implementer', local: false, here: true, title: null, relayName: '' }]);

  // As relay B's owner page gets it from the home.
  const owned = cleanOwnerPage(page, { home: { relayId: SELF, name: 'relay A' }, viewerRelayId: OTHER, relayNameOf: (id) => names[id] || '', now: AT, ops: [] });
  assert.deepEqual(owned.milestones[0].slices[0].contributors, [
    { relayId: OTHER, conversationId: 'conv-far', role: 'implement', local: false, title: null, relayName: 'relay B', viewer: true },
    { relayId: 'relay-c', conversationId: null, role: 'implementer', local: false, title: null, relayName: 'relay C' },
    { relayId: SELF, conversationId: 'conv-check', role: 'checker', local: false, title: 'Checks the parser', relayName: 'relay A' },
  ]);
  assert.ok(!JSON.stringify(owned.milestones).includes('conv-third'));
});
