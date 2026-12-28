import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { AGENT_TOKEN_KINDS } from '../../shared/relay-credentials.mjs';
import { REMOTE_RELAY_ACTIONS, REMOTE_RELAY_ERROR_CODES as CODES, REMOTE_RELAY_LIMITS } from '../../shared/remote-relay-contract.mjs';
import { INBOX_REMOTE_CHANGED_EVENT } from '../../shared/relay-asks.mjs';
import { applySchema } from '../db-schema.mjs';
import { createAgentRightsService } from './agent-rights-service.mjs';
import { PROJECT_ERRORS as E } from './project-service.mjs';
import { createProjectParts } from './project-tool.mjs';
import { IMPORT_UNCONFIRMED_NOTE, IMPORT_WRITE_CAP, importRelayRefusal, importedSliceState } from './project-import.mjs';
import { IMPORT_GIT_COMMANDS, projectImportPrompt } from './project-import-start.mjs';
import { createProjectSessionHint } from './project-session-hint.mjs';
import { createSessionProjectRefs, planProjectRefUpdate, readProjectRef } from './session-project-ref.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { createRemoteRelayDispatcher } from './remote-relay-dispatcher.mjs';
import { IMPORT_RELAY_ACTIONS } from '../../shared/import-session-guard.mjs';

// The import session's tracker calls through the real dispatcher and
// project parts: its own draft without rights cards, the state rule, the
// rate and the cap, and what a decision changes. Names are invented.

const SELF = 'relay-self-id';
const NAME = 'linux-test';
const COMMIT = 'a'.repeat(40);
const REPO = { url: 'https://example.com/walnut.git', branch: 'main' };
const WORKSPACE = '/home/dev/walnut-checkout';
const owner = { kind: 'person' };

function addConversation(db, id) {
  const at = '2026-12-01T08:00:00.000Z';
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at, runtime_workspace_root_path)
    VALUES (?, ?, ?, ?, ?)`).run(id, id, at, at, WORKSPACE);
}

function setup({ repo = null, check = { result: 'ok', ref: 'refs/remotes/origin/main', checkedAt: '2026-12-01T09:00:00.000Z' }, rightAnswer = { approved: false }, wire = {} } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  for (const id of ['c-imp', 'c-other']) addConversation(db, id);
  const emitted = [];
  const checks = [];
  const checker = { async checkCommit(input) { checks.push(input); return typeof check === 'function' ? check(input) : check; } };
  const parts = createProjectParts({ db, selfRelayId: () => SELF, checker, emit: (event, payload) => emitted.push([event, payload]), logger: { log() {}, warn() {} } });
  const service = parts.service();
  const draft = service.createProject(owner, { key: 'walnut', name: 'Walnut', state: 'draft', ...(repo ? { repo } : {}) });
  service.createProject(owner, { key: 'garden', name: 'Garden' });
  service.addMilestone(owner, 'garden', { key: 'm1', title: 'Beds' });
  service.addSlice(owner, 'garden', { milestone: 'm1', key: 's1', title: 'Soil' });
  const refs = createSessionProjectRefs({ db, selfRelayId: () => SELF });
  refs.writeImport('c-imp', draft.projectId);
  const rightCards = [];
  const agentRights = createAgentRightsService({
    readLevels: () => ({}),
    writeLevels: () => {},
    repository: { hasUnlock: () => false, recordUnlock: () => true, deleteUnlock: () => true },
    requestApproval: async (request) => { rightCards.push(request.agentRight.right); return rightAnswer; },
  });
  const clock = { now: Date.parse('2026-12-01T10:00:00.000Z') };
  let uuid = 0;
  const events = [];
  const dispatcher = createRemoteRelayDispatcher({
    db,
    registry: {
      list: () => [],
      resolve: () => ({ error: 'unknown', names: [] }),
      selfIdentity: () => ({ relayId: SELF, name: NAME, version: '0.9.4', remoteRelays: { protocol: 1, inbound: true } }),
      selfName: () => NAME,
      instanceId: () => SELF,
      agentRights,
      ...wire.registry,
    },
    client: { request: async () => { throw new Error('no paired relay in this test'); } },
    localClient: { request: async () => { throw new Error('no route of this relay in this test'); } },
    getAgentSessionsSettings: () => null,
    repository: {},
    getCallerContext: async (conversationId) => ({ conversationId, title: 'importer', provider: 'claude', mode: 'plan', processingRowId: 'q-1', userMessageId: 'q-1', hops: 0, origins: [] }),
    requestApproval: async () => true,
    now: () => clock.now,
    logger: { log() {}, warn() {} },
    emitStatusEvent: (event) => events.push(event),
    randomUUID: () => `uuid-${++uuid}`,
    projects: parts,
    ...wire.dispatcher,
  });
  const token = (conversationId) => tagPrincipal({}, { kind: 'agent', agentKind: AGENT_TOKEN_KINDS.session, conversationId });
  const run = (action, args = {}, conversationId = 'c-imp') => dispatcher.dispatch({ conversationId, action, args, req: token(conversationId) });
  const slice = (key) => db.prepare('SELECT s.* FROM project_slices s JOIN projects p ON p.id = s.project_id WHERE p.key = ? AND s.key = ?').get('walnut', key);
  const history = (action) => db.prepare('SELECT * FROM project_history WHERE project_id = ? AND action = ? ORDER BY seq').all(draft.projectId, action);
  return { db, parts, service, refs, run, draft, rightCards, checks, emitted, events, clock, slice, history };
}

async function plan(ctx) {
  const answer = await ctx.run('update_project', {
    project: 'walnut',
    goal: 'Ship the walnut tracker',
    milestones: { add: [{ key: 'm1', title: 'First cut' }] },
    slices: { add: ['s1', 's2', 's3', 's4'].map((key) => ({ milestone: 'm1', key, title: `Slice ${key}`, spec_ref: `docs/tasks/${key}.md` })) },
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer;
}

// ─── The state rule (pure) ───────────────────────────────────────────────────

test('importedSliceState: claimed states, implemented needs its evidence, verified only with an ok check', () => {
  const base = { slice: { state: 'planned' }, record: { relayId: SELF, conversationId: 'c-imp', importer: true }, at: '2026-12-01T10:00:00.000Z' };
  const claim = (state, extra = {}) => ({ state, note: '', checkNote: '', commit: '', branch: '', ...extra });
  assert.equal(importedSliceState({ ...base, claim: claim('planned'), check: null, repoValue: null }), null, 'unchanged');
  for (const state of ['ready', 'in_progress']) {
    const out = importedSliceState({ ...base, claim: claim(state), check: null, repoValue: null });
    assert.equal(out.next.state, state);
    assert.equal(out.next.claimed_json, null, `${state}: no claimer`);
  }
  assert.throws(() => importedSliceState({ ...base, claim: claim('dropped'), check: null, repoValue: null }), { code: E.noteRequired });
  assert.throws(() => importedSliceState({ ...base, claim: claim('implemented'), check: null, repoValue: null }), { code: E.noteRequired });
  assert.throws(() => importedSliceState({ ...base, claim: claim('implemented', { note: 'tasks/s1.md' }), check: null, repoValue: REPO }), { code: E.evidenceRequired });
  const implemented = importedSliceState({ ...base, claim: claim('implemented', { note: 'tasks/s1.md', branch: 'feat/s1' }), check: null, repoValue: REPO });
  assert.equal(implemented.next.state, 'implemented');
  assert.equal(implemented.next.implementers_json, '[]', 'the importer is not the implementer');
  assert.equal(JSON.parse(implemented.next.implemented_json).conversationId, null);
  assert.throws(() => importedSliceState({ ...base, claim: claim('verified', { checkNote: 'tests pass' }), check: null, repoValue: REPO }), { code: E.evidenceRequired });
  assert.throws(() => importedSliceState({ ...base, claim: claim('verified', { commit: COMMIT }), check: null, repoValue: REPO }), { code: E.noteRequired });
  const ok = importedSliceState({ ...base, claim: claim('verified', { commit: COMMIT, checkNote: 'tests pass' }), check: { result: 'ok', checkedAt: base.at }, repoValue: REPO });
  assert.equal(ok.next.state, 'verified');
  assert.equal(ok.next.commit_check, 'ok');
  for (const result of ['missing', 'not_on_target', 'pending']) {
    const down = importedSliceState({ ...base, claim: claim('verified', { commit: COMMIT, checkNote: 'tests pass' }), check: { result }, repoValue: REPO });
    assert.equal(down.next.state, 'implemented', result);
    assert.equal(down.extra.check, result);
    assert.equal(down.extra.note, IMPORT_UNCONFIRMED_NOTE);
    assert.equal(JSON.parse(down.next.implemented_json).note, IMPORT_UNCONFIRMED_NOTE);
  }
  const noRepo = importedSliceState({ ...base, claim: claim('verified', { commit: COMMIT, checkNote: 'tests pass' }), check: null, repoValue: null });
  assert.equal(noRepo.next.state, 'implemented');
  assert.equal(noRepo.extra.check, 'no_repo');
});

// ─── The importer's writes ───────────────────────────────────────────────────

test('on a bare relay (nothing paired, agent sessions off) the importer still writes its draft: project actions need relay_tool, not the setting', async () => {
  const ctx = setup();
  const listed = await ctx.run('list_relays');
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.match(listed.body.note, /^No relay is paired and this relay's agent sessions are off/);
  await plan(ctx);
  assert.equal(ctx.slice('s1').state, 'planned');
});

test('the importer reads and plans its own draft with no rights card; history names it, states come in as slice.import', async () => {
  const ctx = setup();
  const read = await ctx.run('read_project', { project: 'walnut' });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.project.state, 'draft');
  await plan(ctx);
  const moved = await ctx.run('update_slice', { project: 'walnut', slice: 's1', state: 'in_progress', note: 'tasks/s1.md says started' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(ctx.slice('s1').state, 'in_progress');
  assert.equal(ctx.slice('s1').claimed_json, null, 'claimed without a claimer');
  assert.deepEqual(ctx.rightCards, []);
  const [row] = ctx.history('slice.import');
  assert.equal(JSON.parse(row.actor_json).importer, true);
  assert.equal(JSON.parse(row.actor_json).conversationId, 'c-imp');
});

test('another session gets PROJECT_DRAFT on the draft, even with a ref to it; update_session cannot set the marker', async () => {
  const ctx = setup();
  ctx.refs.write('c-other', { homeRelayId: SELF, projectId: ctx.draft.projectId, sliceId: null, importer: true });
  assert.equal(ctx.refs.importerOf('c-other'), '', 'write() never writes the marker');
  for (const [action, args] of [['read_project', { project: 'walnut' }], ['update_project', { project: 'walnut', goal: 'mine' }]]) {
    const answer = await ctx.run(action, args, 'c-other');
    assert.equal(answer.body.code, E.draft, action);
  }
  const current = JSON.stringify({ homeRelayId: SELF, projectId: ctx.draft.projectId, sliceId: null, setAt: 'x', importer: true });
  assert.equal(planProjectRefUpdate(ctx.refs, { project: 'garden' }, current).refusal?.body.code, E.importOnly);
});

test('the importer touches no owner-only field, no other project and makes no project', async () => {
  const ctx = setup();
  for (const args of [{ project: 'walnut', key: 'walnut2' }, { project: 'walnut', rules: 'mine' }, { project: 'walnut', archived: true }]) {
    const answer = await ctx.run('update_project', args);
    assert.notEqual(answer.status, 200, JSON.stringify(args));
    assert.ok([E.ownerOnly, CODES.invalidInput].includes(answer.body.code), `${JSON.stringify(args)} → ${answer.body.code}`);
  }
  const other = await ctx.run('update_slice', { project: 'garden', slice: 's1', state: 'ready' });
  assert.equal(other.status, 403);
  assert.equal(other.body.code, E.importOnly);
  const created = await ctx.run('update_project', { project: 'orchard', create: true, name: 'Orchard' });
  assert.equal(created.body.code, E.importOnly);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM projects WHERE key = 'orchard'").get().n, 0);
  assert.equal(ctx.service.readProject('walnut').project.state, 'draft');
  assert.deepEqual(ctx.rightCards, []);
});

test('the importer\'s repo and branch are ignored, the rest of its call goes through; a plain agent on an active project still proposes', async () => {
  const ctx = setup();
  const answer = await ctx.run('update_project', { project: 'walnut', goal: 'Ship the walnut tracker', repo: REPO.url, branch: 'main' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.ignored, ['branch', 'repo']);
  assert.equal(answer.body.repoProposal, undefined);
  assert.deepEqual(answer.body.done.map((item) => item.step), ['update']);
  const { project } = ctx.service.readProject('walnut', { historyLimit: 0 });
  assert.equal(project.goal, 'Ship the walnut tracker');
  assert.equal(project.repo, null);
  assert.equal(project.repoProposal, null);
  const alone = await ctx.run('update_project', { project: 'walnut', repo: 'not a url', branch: 'main' });
  assert.equal(alone.status, 200, JSON.stringify(alone.body));
  assert.deepEqual(alone.body.ignored, ['branch', 'repo']);
  assert.deepEqual(alone.body.done, []);
  // An argument update_project never takes joins them; neither list is lost.
  const withRules = await ctx.run('update_project', { project: 'walnut', repo: REPO.url, branch: 'main', rules: 'Keep it short' });
  assert.equal(withRules.status, 200, JSON.stringify(withRules.body));
  assert.deepEqual(withRules.body.ignored, ['branch', 'repo', 'rules']);
  assert.equal(withRules.body.repoProposal, undefined);
  const plain = await ctx.run('update_project', { project: 'garden', repo: REPO.url, branch: 'main' }, 'c-other');
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.equal(plain.body.ignored, undefined);
  assert.equal(plain.body.repoProposal.status, 'pending');
});

// ─── The state rule through the tool ─────────────────────────────────────────

test('verified with an ok check stays verified; any other check comes in as implemented, unconfirmed', async () => {
  const results = { s1: 'ok', s2: 'missing', s3: 'not_on_target', s4: 'pending' };
  let current = 'ok';
  const ctx = setup({ repo: REPO, check: () => ({ result: current, ...(current === 'pending' ? { reason: 'ref_missing' } : {}), ref: 'refs/remotes/origin/main', checkedAt: '2026-12-01T09:00:00.000Z' }) });
  await plan(ctx);
  for (const key of Object.keys(results)) {
    current = results[key];
    const answer = await ctx.run('update_slice', { project: 'walnut', slice: key, state: 'verified', commit: COMMIT, check_note: 'its tests pass' });
    assert.equal(answer.status, 200, `${key}: ${JSON.stringify(answer.body)}`);
    const row = ctx.slice(key);
    if (results[key] === 'ok') {
      assert.equal(row.state, 'verified', key);
    } else {
      assert.equal(row.state, 'implemented', key);
      assert.equal(JSON.parse(row.implemented_json).note, IMPORT_UNCONFIRMED_NOTE, key);
      assert.equal(JSON.parse(row.implemented_json).check?.result, results[key], `${key}: ${row.implemented_json}`);
    }
  }
  const refused = await ctx.run('update_slice', { project: 'walnut', slice: 's1', state: 'implemented', note: 'tasks/s1.md' });
  assert.equal(refused.body.code, E.evidenceRequired, 'implemented on a repo project needs a commit or branch');
});

test('no repo: verified comes in as implemented', async () => {
  const ctx = setup();
  await plan(ctx);
  const answer = await ctx.run('update_slice', { project: 'walnut', slice: 's1', state: 'verified', commit: COMMIT, check_note: 'read the tests' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(ctx.slice('s1').state, 'implemented');
  assert.equal(answer.body.done?.length >= 0, true);
});

test('a commit id padded with zeros is refused in the draft too, before any commit check', async () => {
  const ctx = setup({ repo: REPO });
  await plan(ctx);
  const padded = `bbbf8c85${'0'.repeat(32)}`;
  for (const state of ['implemented', 'verified']) {
    const refused = await ctx.run('update_slice', { project: 'walnut', slice: 's1', state, commit: padded, check_note: 'its tests pass' });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.code, E.invalid);
    assert.match(refused.body.error, /Looks padded with zeros: pass the real full id \(git rev-parse <hex>\)/);
  }
  assert.equal(ctx.checks.length, 0, 'no checkout is read for it');
  assert.equal(ctx.slice('s1').state, 'planned');
  const answer = await ctx.run('update_slice', { project: 'walnut', slice: 's1', state: 'verified', commit: COMMIT, check_note: 'its tests pass' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(ctx.slice('s1').state, 'verified');
});

// ─── Rate and cap ────────────────────────────────────────────────────────────

test('the importer\'s draft writes count at the read rate; another session keeps the write limit', async () => {
  const ctx = setup();
  await plan(ctx);
  const states = ['ready', 'planned'];
  for (let index = 0; index < REMOTE_RELAY_LIMITS.writesPerMinute + 5; index += 1) {
    const answer = await ctx.run('update_slice', { project: 'walnut', slice: 's1', state: states[index % 2] });
    assert.equal(answer.status, 200, `importer write ${index + 1}: ${JSON.stringify(answer.body)}`);
  }
  let limited = null;
  for (let index = 0; index <= REMOTE_RELAY_LIMITS.writesPerMinute; index += 1) {
    limited = await ctx.run('update_slice', { project: 'garden', slice: 's1', state: states[index % 2] }, 'c-other');
  }
  assert.equal(limited.status, 429);
  assert.equal(limited.body.code, CODES.rateLimited);
});

test('past the cap: PROJECT_IMPORT_FULL, the draft stays, propose still goes through', async () => {
  const ctx = setup();
  await plan(ctx);
  const insert = ctx.db.prepare(`INSERT INTO project_history (project_id, at, actor_json, action, write_id) VALUES (?, ?, '{}', 'slice.edit', ?)`);
  const have = ctx.parts.database().prepare('SELECT COUNT(*) AS n FROM project_history WHERE project_id = ? AND write_id IS NOT NULL').get(ctx.draft.projectId).n;
  assert.equal(IMPORT_WRITE_CAP, 3000);
  ctx.db.transaction(() => { for (let i = have; i < IMPORT_WRITE_CAP - 1; i += 1) insert.run(ctx.draft.projectId, '2026-12-01T10:00:00.000Z', `w-${i}`); })();
  const last = await ctx.run('update_slice', { project: 'walnut', slice: 's1', state: 'ready' });
  assert.equal(last.status, 200, `one under the cap: ${JSON.stringify(last.body)}`);
  const rows = ctx.db.prepare('SELECT COUNT(*) AS n FROM project_history WHERE project_id = ?').get(ctx.draft.projectId).n;
  const full = await ctx.run('update_slice', { project: 'walnut', slice: 's1', state: 'planned' });
  assert.equal(full.status, 409);
  assert.equal(full.body.code, E.importFull);
  assert.equal(full.body.details?.cap ?? IMPORT_WRITE_CAP, IMPORT_WRITE_CAP);
  const slice = ctx.service.readProject('walnut').milestones.flatMap((m) => m.slices).find((s) => s.key === 's1');
  assert.equal(slice.state, 'ready', 'the refused write changed nothing');
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM project_history WHERE project_id = ?').get(ctx.draft.projectId).n, rows, 'and wrote no history');
  assert.deepEqual(ctx.rightCards, [], 'and raised no card');
  assert.equal(ctx.service.readProject('walnut').project.state, 'draft');
  const proposed = await ctx.run('update_project', { project: 'walnut', propose: true });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  assert.equal(ctx.history('project.propose').length, 1);
});

test('propose raises the Inbox once its write commits', async () => {
  const ctx = setup();
  ctx.emitted.length = 0;
  const answer = await ctx.run('update_project', { project: 'walnut', propose: true });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.ok(ctx.emitted.some(([event]) => event === INBOX_REMOTE_CHANGED_EVENT));
  const other = await ctx.run('update_project', { project: 'garden', propose: true }, 'c-other');
  assert.equal(other.body.code, E.importOnly, 'propose is an import session\'s only');
  assert.equal(ctx.history('project.propose').length, 1);
});

// ─── Proposed, until the importer works again ────────────────────────────────

const card = (ctx) => ctx.parts.importCard().items().find((item) => item.projectId === ctx.draft.projectId);

test('a write of the importer\'s after its propose takes the proposal back; a new propose sets it', async () => {
  const ctx = setup();
  await plan(ctx);
  assert.equal((await ctx.run('update_project', { project: 'walnut', propose: true })).status, 200);
  assert.equal(card(ctx).proposed, true);
  assert.equal(card(ctx).state, 'proposed');
  const write = await ctx.run('update_slice', { project: 'walnut', slice: 's1', state: 'ready' });
  assert.equal(write.status, 200, JSON.stringify(write.body));
  assert.equal(card(ctx).proposed, false);
  assert.equal(card(ctx).state, 'stopped');
  const early = ctx.parts.importCard().answer({ projectId: ctx.draft.projectId, decision: 'confirm' });
  assert.equal(early.body.code, 'PROJECT_IMPORT_NOT_PROPOSED');
  assert.equal((await ctx.run('update_project', { project: 'walnut', propose: true })).status, 200);
  assert.equal(card(ctx).proposed, true);
  assert.equal(ctx.history('project.propose').length, 2);
});

test('a chat with the importer that writes nothing leaves the proposal standing', async () => {
  const ctx = setup();
  await plan(ctx);
  assert.equal((await ctx.run('update_project', { project: 'walnut', propose: true })).status, 200);
  ctx.db.prepare(`INSERT INTO messages (id, conversation_id, role, text, timestamp) VALUES (?, 'c-imp', ?, ?, ?)`)
    .run('m-ask', 'user', 'Why is s2 only planned?', '2026-12-01T11:00:00.000Z');
  ctx.db.prepare(`INSERT INTO messages (id, conversation_id, role, text, timestamp) VALUES (?, 'c-imp', ?, ?, ?)`)
    .run('m-reply', 'assistant', 'Its spec names no commit.', '2026-12-01T11:00:05.000Z');
  assert.equal((await ctx.run('read_project', { project: 'walnut' })).status, 200);
  assert.equal(card(ctx).proposed, true);
  assert.equal(card(ctx).state, 'proposed');
});

test('the owner\'s own edits to the draft leave the proposal standing', async () => {
  const ctx = setup();
  await plan(ctx);
  assert.equal((await ctx.run('update_project', { project: 'walnut', propose: true })).status, 200);
  ctx.service.updateProject(owner, 'walnut', { goal: 'Ship the walnut tracker by spring' });
  ctx.service.setSliceState(owner, 'walnut', 's2', { state: 'ready' });
  assert.ok(ctx.db.prepare('SELECT COUNT(*) AS n FROM project_history WHERE project_id = ? AND seq > (SELECT MAX(seq) FROM project_history WHERE action = ?)')
    .get(ctx.draft.projectId, 'project.propose').n >= 2, 'the owner\'s edits are logged after the propose');
  assert.equal(card(ctx).proposed, true);
  const decided = ctx.parts.importCard().answer({ projectId: ctx.draft.projectId, decision: 'confirm' });
  assert.equal(decided.status, 200, JSON.stringify(decided.body));
});

// ─── A decision while the importer runs ──────────────────────────────────────

test('after Confirm the importer\'s next write is a plain agent\'s, needing rights', async () => {
  const ctx = setup();
  await plan(ctx);
  assert.equal((await ctx.run('update_project', { project: 'walnut', propose: true })).status, 200);
  assert.deepEqual(ctx.rightCards, []);
  const decided = ctx.parts.importCard().answer({ projectId: ctx.draft.projectId, decision: 'confirm' });
  assert.equal(decided.status, 200, JSON.stringify(decided.body));
  assert.equal(ctx.refs.importerOf('c-imp'), '');
  const answer = await ctx.run('update_project', { project: 'walnut', milestones: { add: [{ key: 'm2', title: 'Second cut' }] } });
  assert.notEqual(answer.status, 200);
  assert.equal(answer.body.code, E.rightRequired);
  assert.ok(ctx.rightCards.length > 0, 'the rights card is asked');
});

test('after Discard the importer gets the deleted project\'s code', async () => {
  const ctx = setup();
  await plan(ctx);
  const decided = ctx.parts.importCard().answer({ projectId: ctx.draft.projectId, decision: 'discard' });
  assert.equal(decided.status, 200, JSON.stringify(decided.body));
  const answer = await ctx.run('update_slice', { project: 'walnut', slice: 's1', state: 'ready' });
  assert.equal(answer.body.code, E.deleted, JSON.stringify(answer.body));
});

test('a milestone the importer parked stays parked after Confirm; Discard leaves no project and no milestone behind', async () => {
  for (const decision of ['confirm', 'discard']) {
    const ctx = setup();
    await plan(ctx);
    const parked = await ctx.run('update_project', { project: 'walnut', milestones: { add: [{ key: 'later', title: 'Later' }], park: ['later'] } });
    assert.equal(parked.status, 200, JSON.stringify(parked.body));
    assert.equal((await ctx.run('update_project', { project: 'walnut', propose: true })).status, 200);
    const decided = ctx.parts.importCard().answer({ projectId: ctx.draft.projectId, decision });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    const count = (table) => ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table === 'projects' ? 'id' : 'project_id'} = ?`).get(ctx.draft.projectId).n;
    if (decision === 'confirm') {
      const read = ctx.service.readProject('walnut');
      assert.equal(read.project.state, 'active');
      assert.deepEqual(read.milestones.map((m) => [m.key, m.state]), [['m1', 'open'], ['later', 'parked']]);
      assert.equal(read.currentMilestone.key, 'm1');
    } else {
      for (const table of ['projects', 'project_milestones', 'project_slices']) assert.equal(count(table), 0, `${table} after Discard`);
    }
  }
});

test('a draft deleted from the Projects view: the importer gets the deleted project\'s code too', async () => {
  const ctx = setup();
  ctx.service.deleteProject(owner, 'walnut', { confirm: true });
  const answer = await ctx.run('update_project', { project: 'walnut', goal: 'x' });
  assert.equal(answer.body.code, E.deleted, JSON.stringify(answer.body));
});

// ─── relay_tool beyond the draft ─────────────────────────────────────────────

const PAIRED = { id: 'r-lab', relayId: 'instance-lab', name: 'lab-relay', url: 'https://relay-b.example.test', lastStatus: 'online', permission: 'full' };
// Every action but the importer's own, with arguments the contract takes.
const REFUSED_CALLS = {
  relay_info: { relay: 'this' },
  usage: { relay: 'this' },
  list_sessions: { relay: 'this' },
  read_session: { relay: 'this', session: 'c-other' },
  read_task_output: { relay: 'this', session: 'c-other', task_id: 'task-1' },
  read_worker_log: {},
  wait: { relay: 'this', session: 'c-other', message_id: 'm-9' },
  send: { relay: 'this', session: 'c-other', text: 'hello' },
  create_session: { relay: 'this', text: 'hello', provider: 'claude' },
  update_session: { relay: 'this', session: 'c-other', title: 'renamed' },
  answer_question: { relay: 'this', question_id: 'q-1', answer: 'yes' },
  stop: { relay: 'this', session: 'c-other' },
  archive: { relay: 'this', session: 'c-other' },
  subscribe: { session: 'c-other' },
  unsubscribe: { subscription_id: 'sub-1' },
  list_subscriptions: {},
  transfer_subscriptions: { from: 'c-other' },
  schedule: { text: 'tick', every_minutes: 30 },
  list_schedules: {},
  unschedule: { schedule_id: 'sch-1' },
  ask: { question: 'Which way?' },
  list_questions: {},
  withdraw: { question_id: 'q-1' },
  propose_rule: { project: 'walnut', text: 'Run the tests before a commit.' },
  browser: { relay: 'this', op: 'tabs' },
  list_pipelines: {},
  read_pipeline: { pipeline: 'nightly' },
  update_pipeline: { pipeline: 'fresh', create: true },
  run_pipeline: { pipeline: 'nightly', inputs: { topic: 'soil' } },
  read_run: { run: 'run_fixture1' },
  control_run: { run: 'run_fixture1', control: 'send_back', segment: 'draft' },
  step_result: { run: 'run_fixture1', step: 'stp_fixture1', outputs: { summary: 'Done' } },
  organize_pipelines: { pipeline: 'nightly', group: 'none' },
  list_mcp_servers: {},
  update_mcp_server: { server: 'docs', config: { enabled: false } },
  test_mcp_server: { server: 'docs' },
  accept_mcp_tools: { server: 'docs', tools_hash: 'a'.repeat(64) },
  set_secret: { name: 'API_KEY', value: 'fake-value' },
};

// Every service a refused call could reach records each use.
function gated() {
  const touched = [];
  const spy = (name) => new Proxy({}, {
    get: (_target, key) => (typeof key !== 'string' || key === 'then' ? undefined : (...args) => { touched.push(`${name}.${key}`); return undefined; }),
  });
  const services = Object.fromEntries(['repository', 'relayEvents', 'relayEventLink', 'relaySchedules', 'relayAsks', 'relayAskLink', 'loopGuard'].map((name) => [name, spy(name)]));
  const ctx = setup({
    wire: {
      registry: {
        list: () => [PAIRED],
        get: (id) => (id === PAIRED.id ? PAIRED : null),
        resolve: (name) => (String(name).replace(/^@/, '').toLowerCase() === PAIRED.name ? { relay: PAIRED } : { error: 'unknown', names: [PAIRED.name] }),
      },
      dispatcher: {
        ...services,
        getAgentSessionsSettings: () => ({ enabled: true }),
        client: { request: async (...args) => { touched.push('client.request'); throw new Error(`no paired relay here: ${args[1] || ''}`); } },
        localClient: { request: async () => { touched.push('localClient.request'); throw new Error('no local route here'); } },
        requestApproval: async () => { touched.push('requestApproval'); return false; },
        sleep: async () => {},
      },
    },
  });
  touched.length = 0;
  const count = (table) => ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  const counts = () => ['conversations', 'messages', 'projects', 'project_history'].map(count);
  return { ...ctx, touched, counts };
}

test('an import session: every relay_tool action but its draft, the project reads and list_relays is refused, before any card, and nothing is done', async () => {
  const ctx = gated();
  assert.deepEqual([...IMPORT_RELAY_ACTIONS, ...Object.keys(REFUSED_CALLS)].sort(), [...REMOTE_RELAY_ACTIONS].sort(), 'each action is either allowed or refused here');
  const before = ctx.counts();
  for (const [action, args] of Object.entries(REFUSED_CALLS)) {
    const answer = await ctx.run(action, args);
    assert.equal(answer.status, 403, `${action}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, E.importOnly, action);
    assert.equal(answer.body.error, `an import session uses relay_tool for its draft project only: ${action} is refused. Nothing was done.`);
  }
  assert.deepEqual(ctx.touched, [], 'no card, no session, no queue, no schedule, no subscription, no question, no call out');
  assert.deepEqual(ctx.counts(), before, 'no row written');
  assert.deepEqual(ctx.rightCards, []);
});

test('an import session: its allow list is its draft, the project reads and list_relays, nothing more', () => {
  assert.deepEqual([...IMPORT_RELAY_ACTIONS].sort(), ['list_projects', 'list_relays', 'next_slice', 'read_project', 'update_project', 'update_slice']);
});

for (const action of ['organize_pipelines', 'accept_mcp_tools', 'list_mcp_servers', 'set_secret', 'test_mcp_server', 'update_mcp_server']) {
  test(`an import session: ${action} is refused with the import code, and nothing is done`, async () => {
    const ctx = gated();
    const before = ctx.counts();
    const answer = await ctx.run(action, REFUSED_CALLS[action]);
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
    assert.equal(answer.body.code, E.importOnly);
    assert.equal(answer.body.error, `an import session uses relay_tool for its draft project only: ${action} is refused. Nothing was done.`);
    assert.deepEqual(ctx.touched, []);
    assert.deepEqual(ctx.counts(), before);
    assert.deepEqual(ctx.rightCards, []);
  });
}

test('an import session: list_relays, the project reads and its draft writes go through on this relay, however it is named', async () => {
  const ctx = gated();
  const relays = await ctx.run('list_relays');
  assert.equal(relays.status, 200, JSON.stringify(relays.body));
  const listed = await ctx.run('list_projects');
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  for (const relay of [undefined, 'this', '@this', 'THIS', NAME, NAME.toUpperCase(), `@${NAME}`]) {
    const read = await ctx.run('read_project', { project: 'walnut', ...(relay ? { relay } : {}) });
    assert.equal(read.status, 200, `${relay}: ${JSON.stringify(read.body)}`);
  }
  const next = await ctx.run('next_slice', { project: 'garden', relay: NAME });
  assert.notEqual(next.body.code, E.importOnly, JSON.stringify(next.body));
  await plan(ctx);
  const moved = await ctx.run('update_slice', { project: 'walnut', slice: 's1', state: 'ready', relay: 'this' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const proposed = await ctx.run('update_project', { project: 'walnut', propose: true, relay: NAME });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  assert.equal(ctx.touched.includes('client.request'), false);
});

test('an import session: a call naming another relay is refused, nothing goes out', async () => {
  const ctx = gated();
  const before = ctx.counts();
  for (const [action, args] of [
    ['read_project', { project: 'walnut', relay: PAIRED.name }],
    ['read_project', { project: 'walnut', relay: '@LAB-RELAY' }],
    ['next_slice', { project: 'walnut', relay: PAIRED.name }],
    ['list_projects', { relay: 'all' }],
    ['list_projects', { relay: 'nowhere' }],
    ['update_slice', { project: 'walnut', slice: 's1', state: 'ready', relay: PAIRED.name }],
    ['update_project', { project: 'walnut', propose: true, relay: PAIRED.name }],
  ]) {
    const answer = await ctx.run(action, args);
    assert.equal(answer.status, 403, `${action} ${args.relay}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, E.importOnly);
    assert.equal(answer.body.error, `an import session uses relay_tool on this relay only: ${action} on relay "${args.relay}" is refused. Nothing was done.`);
  }
  assert.deepEqual(ctx.touched, []);
  assert.deepEqual(ctx.counts(), before);
});

test('after Confirm or Discard the session is a plain agent: the same calls are not refused as an import', async () => {
  for (const decision of ['confirm', 'discard']) {
    const ctx = gated();
    if (decision === 'confirm') assert.equal((await ctx.run('update_project', { project: 'walnut', propose: true })).status, 200);
    const decided = ctx.parts.importCard().answer({ projectId: ctx.draft.projectId, decision });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    for (const [action, args] of [
      ['list_sessions', REFUSED_CALLS.list_sessions],
      ['create_session', REFUSED_CALLS.create_session],
      ['schedule', REFUSED_CALLS.schedule],
      ['read_project', { project: 'garden', relay: PAIRED.name }],
    ]) {
      const answer = await ctx.run(action, args);
      assert.notEqual(answer.body.code, E.importOnly, `${decision} ${action}: ${JSON.stringify(answer.body)}`);
    }
    assert.ok(ctx.touched.length > 0, `${decision}: the calls reached the relay's services`);
  }
});

test('importRelayRefusal: no marker or a failed marker lookup lets the call through; the marker refuses', async () => {
  const warnings = [];
  const deps = (importerOf) => ({ projectRefs: { importerOf }, registry: { resolve: () => ({ error: 'unknown', names: [] }), selfName: () => NAME }, logger: { warn: (line) => warnings.push(line) } });
  assert.equal(await importRelayRefusal(deps(() => ''), 'c-plain', 'send', { relay: 'this' }), null);
  assert.equal(await importRelayRefusal({ projectRefs: null }, 'c-plain', 'send', { relay: 'this' }), null);
  assert.equal(await importRelayRefusal(deps(() => { throw new Error('database is locked'); }), 'c-plain', 'send', { relay: 'this' }), null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /import marker unreadable/);
  const refused = await importRelayRefusal(deps(() => 'prj_demo'), 'c-imp', 'send', { relay: 'this' });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, E.importOnly);
  assert.equal(await importRelayRefusal(deps(() => 'prj_demo'), 'c-imp', 'read_project', { project: 'walnut', relay: NAME }), null);
  const lookupFails = { ...deps(() => 'prj_demo'), registry: { resolve: () => { throw new Error('registry unreadable'); } } };
  assert.equal((await importRelayRefusal(lookupFails, 'c-imp', 'read_project', { relay: NAME })).body.code, E.importOnly, 'a relay it cannot place is not this one');
});

// ─── The marker does not leak ────────────────────────────────────────────────

test('the marker: a compaction successor stays the importer; a read ref never carries it; the hint leaves an importer out', () => {
  const ctx = setup();
  addConversation(ctx.db, 'c-next');
  assert.equal(ctx.refs.carryToCompacted('c-imp', 'c-next'), true);
  assert.equal(ctx.refs.importerOf('c-next'), ctx.draft.projectId);
  const raw = ctx.db.prepare('SELECT project_ref_json AS ref FROM conversations WHERE id = ?').get('c-imp').ref;
  assert.equal('importer' in readProjectRef(raw), false);
  // A session the importer starts is written through write(): no marker.
  addConversation(ctx.db, 'c-child');
  ctx.refs.write('c-child', ctx.refs.read('c-imp'));
  assert.equal(ctx.refs.importerOf('c-child'), '');
  // No first-prompt hint on the import session.
  ctx.db.prepare(`INSERT INTO messages (id, conversation_id, role, text, timestamp) VALUES ('m-1', 'c-imp', 'user', 'go', '2026-12-01T10:00:00.000Z')`).run();
  ctx.db.prepare(`INSERT INTO messages (id, conversation_id, role, text, timestamp) VALUES ('m-2', 'c-child', 'user', 'go', '2026-12-01T10:00:00.000Z')`).run();
  ctx.refs.write('c-child', { homeRelayId: SELF, projectId: ctx.service.readProject('garden').project.id, sliceId: null });
  const hint = createProjectSessionHint({ db: ctx.db, selfRelayId: () => SELF, readProject: (id) => ctx.service.readProject(id) });
  assert.equal(hint('c-imp', 'm-1'), '');
  assert.notEqual(hint('c-child', 'm-2'), '', 'a plain session with a project gets the hint');
});

// ─── The prompt ──────────────────────────────────────────────────────────────

test('the fixed prompt: key and id, the relay_tool writes as the task, read only, the git commands, propose', () => {
  const prompt = projectImportPrompt({ key: 'walnut', projectId: 'prj_demo', repo: REPO.url, branch: 'main', providerType: 'claude' });
  assert.equal(prompt, [
    'Import this folder\'s project tracking into the draft project "walnut" (id prj_demo) on this relay.',
    'The draft is visible only to the owner, who confirms or discards it once you have proposed it. The project\'s repo is https://example.com/walnut.git, target branch main.',
    '',
    'Your task is to write the draft with relay_tool. Those writes are the work: there is no plan to write and none to have approved.',
    '- Write no plan file and do not ask to leave plan mode: this session is not in plan mode, and its own file writes are refused.',
    '- Ask the owner only through your ask-the-user tool (AskUserQuestion), and only what the files and history cannot answer; never end a turn to ask.',
    '- Do not end your turn before the draft is written and proposed.',
    '',
    'Read only:',
    '- Read the folder\'s plan, spec and task files, and its git history, inside this folder.',
    '- Write no files, make no commits, change no branch, fetch nothing from the network.',
    `- Run no shell command except one of these git commands at a time: ${IMPORT_GIT_COMMANDS.join(', ')}. No pipes, redirections or other commands.`,
    '- If this folder is a subfolder of its repo, git reads only what lies inside the folder: git log and git show cover only the commits that change it and print nothing for a commit outside it; diffs come from git log -p and git show (git diff is refused), with files after -- (git log -p -- src); name a commit by its full hash, HEAD, or a branch or tag name (HEAD~2, main..HEAD), a file in a commit from here (HEAD~1:src/app.js is this folder\'s src/app.js), and search a commit with git grep <pattern> <commit> --. git describe and git branch -v are refused there.',
    '',
    'Write the draft with relay_tool on this relay:',
    '- update_project on "walnut": the name and goal, milestones.add, and slices.add (milestone, key, title, notes, and spec_ref to each slice\'s task file). New slices start planned or ready.',
    '- update_slice for each slice\'s state, with a note naming where the claim comes from (the file, the commit):',
    '  - planned, ready, in_progress and dropped as the files say (dropped needs a note);',
    '  - implemented with the commit (a full hash) or the branch when the project has a repo;',
    '  - verified only with the commit and check_note saying how it was checked (the tests, files or commits that show it). The relay checks the commit in this folder; if the check does not answer ok, it stores the slice as implemented, "claimed verified; not confirmed".',
    '- Check each claimed state against the commits before you set it. Claim no more than the history shows.',
    '- You may write to this draft only: no other project, no new project, no other session.',
    '',
    'Then call update_project on "walnut" with propose: true, and reply with a short summary: what you found, and what you could not confirm.',
  ].join('\n'));
  assert.doesNotMatch(prompt, /ExitPlanMode|exit_plan_mode/, 'no plan approval step is named');
  assert.match(projectImportPrompt({ key: 'walnut', projectId: 'prj_demo' }), /The project has no repo set\./);
});

test('on the Copilot runtime (Copilot, OpenAI) the prompt names no git command: the session has no shell, it reads the files', () => {
  const claude = projectImportPrompt({ key: 'walnut', projectId: 'prj_demo', repo: REPO.url, branch: 'main', providerType: 'claude' }).split('\n');
  for (const providerType of ['github', 'openai']) {
    const prompt = projectImportPrompt({ key: 'walnut', projectId: 'prj_demo', repo: REPO.url, branch: 'main', providerType });
    const lines = prompt.split('\n');
    assert.doesNotMatch(prompt, /git (log|show|grep|describe|branch|diff)|git history|history shows/, providerType);
    for (const command of IMPORT_GIT_COMMANDS) assert.ok(!prompt.includes(command), `${providerType}: ${command}`);
    assert.ok(lines.includes('- Read the folder\'s plan, spec and task files, inside this folder.'), providerType);
    assert.ok(lines.includes('- This session has no shell: run no command, git included. Of the history you know only what the files say (a commit\'s hash, a branch\'s name).'), providerType);
    assert.ok(lines.includes('- Check each claimed state against the files before you set it. Claim no more than they show.'), providerType);
    assert.ok(lines.includes('- Ask the owner only through your ask-the-user tool (AskUserQuestion), and only what the files cannot answer; never end a turn to ask.'), providerType);
    // The rest of the prompt is the same as Claude's.
    assert.equal(lines.length, claude.length - 1, providerType);
    assert.deepEqual(lines.slice(0, 5), claude.slice(0, 5));
    assert.deepEqual(lines.slice(-3), claude.slice(-3), providerType);
  }
});
