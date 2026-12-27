import test from 'node:test';
import assert from 'node:assert/strict';

import { REMOTE_OWNER_WRITE_OPS, REMOTE_RELAY_ERROR_CODES as CODES, REMOTE_RELAY_PROJECT_PEER_PATHS as PEER } from '../../shared/remote-relay-contract.mjs';
import { createConversationGroupRepository } from '../repositories/conversation-group-repository.mjs';
import { createProjectOwnerOps } from '../services/project-owner-ops.mjs';
import { PROJECTS_WITH_OWNER_PAGE } from '../services/project-remote.mjs';
import { PROJECT_OWNER_PAGE_TIMEOUT_MS, PROJECT_OWNER_SLOW_OP_TIMEOUT_MS, PROJECT_OWNER_WRITE_TIMEOUT_MS } from '../services/project-remote-page.mjs';
import { PROJECT_ERRORS as E } from '../services/project-service.mjs';
import { IDS, owner, quiet, timedOut, world } from '../services/project-move-test-harness.mjs';
import { withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { registerProjectRoutes } from './project-routes.mjs';

// A paired relay's project page through this relay's routes, with two real
// relays (project-move-test-harness.mjs): oak's person opens "quince", kept
// on tin, and acts on it; each write goes oak's route → owner_write on tin
// → back.

const READ = '/api/projects/remote/:relayId/:projectId';
const WRITE = '/api/projects/remote/:relayId/:projectId/write';

function boot() {
  const w = world();
  w.tin.identity.remoteRelays.projects = PROJECTS_WITH_OWNER_PAGE;
  w.tin.parts.useOwnerOps(createProjectOwnerOps({ parts: w.tin.parts, groupExists: (id) => id === 'grp_new', relayName: () => 'tin-test', logger: quiet }));
  const sent = [];
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete', 'patch']) app[method] = (path, ...handlers) => routes.set(`${method.toUpperCase()} ${path}`, handlers.at(-1));
  registerProjectRoutes(app, {
    auth: (_req, _res, next) => next(),
    db: w.oak.db,
    parts: w.oak.parts,
    conversationGroups: null,
    remoteRelayRegistry: w.oak.registry,
    remoteRelayClient: {
      request(entry, method, path, options = {}) {
        sent.push({ to: entry.relayId, path, timeoutMs: options.timeoutMs, args: options.body?.args ?? null });
        return w.oak.client.request(entry, method, path, options);
      },
    },
    remoteRelayInbound: { listRelays: () => w.oak.entries, selfNames: () => ['oak-test'], inboundEnabled: () => true },
    logger: quiet,
  });
  async function call(method, path, { body = {}, params = {}, query = {} } = {}) {
    const captured = { status: 200, body: null };
    const res = { setHeader() {}, status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
    await routes.get(`${method} ${path}`)(withPrincipal({ body, headers: {}, params, query }), res);
    return captured;
  }
  const write = (op, params = {}, body = {}) => call('POST', WRITE, { params: { relayId: IDS.tin, projectId: 'quince' }, body: { op, params, body } });
  const tin = () => w.tin.service().readProject('quince', { historyLimit: 0 });
  const milestone = (key) => tin().milestones.find((row) => row.key === key);
  const slice = (key) => tin().milestones.flatMap((row) => row.slices).find((row) => row.key === key);
  const lastRow = () => w.tin.service().readHistory('quince', { limit: 1 }).entries.at(-1);
  const writes = () => sent.filter((row) => row.path === PEER.owner_write);
  return { w, sent, call, write, tin, milestone, slice, lastRow, writes };
}

test('every owner op goes oak → owner_write on tin → back, as oak\'s person (via), with its timeout', async () => {
  const fx = boot();
  const { w } = fx;
  // tin's own setup for the ops that answer something kept there.
  const tinService = w.tin.service();
  tinService.addMilestone(owner, 'quince', { key: 'm3', title: 'Done already' });
  tinService.closeMilestone(owner, 'quince', 'm3', { version: fx.milestone('m3').version });
  const agent = { kind: 'agent', relayId: IDS.tin, conversationId: 'c-a', relayName: 'tin-test', calledAs: 'c-a', rights: [], lineage: [{ relayId: IDS.tin, conversationId: 'c-a' }] };
  const { proposalId } = tinService.proposeRule(agent, 'quince', { text: 'Water at dawn.' });
  const linkId = fx.tin().links[0].id;

  const steps = [
    ['milestone.add', () => [{}, { key: 'm2', title: 'Pruning', version: fx.tin().project.version }]],
    ['milestone.change', () => [{ milestoneId: 'm2' }, { title: 'Pruning, late', version: fx.milestone('m2').version }]],
    ['slice.add', () => [{}, { milestone: 'm2', key: 's3', title: 'Shears', milestoneVersion: fx.milestone('m2').version }]],
    ['slice.change', () => [{ sliceId: 's3' }, { notes: 'Sharp ones.', version: fx.slice('s3').version }]],
    ['slice.move', () => [{ sliceId: 's2' }, { milestone: 'm2', version: fx.slice('s2').version, milestoneVersion: fx.milestone('m2').version }]],
    ['slices.order', () => [{ milestoneId: 'm2' }, { order: [fx.slice('s2').id, fx.slice('s3').id], version: fx.milestone('m2').version }]],
    ['milestones.order', () => [{}, { order: fx.tin().milestones.map((row) => row.id).reverse(), version: fx.tin().project.version }]],
    ['milestone.park', () => [{ milestoneId: 'm2' }, { version: fx.milestone('m2').version }]],
    ['milestone.unpark', () => [{ milestoneId: 'm2' }, { version: fx.milestone('m2').version }]],
    ['milestone.reopen', () => [{ milestoneId: 'm3' }, { version: fx.milestone('m3').version }]],
    ['verification.answer', () => [{ verificationId: 'vrf_pending1' }, { decision: 'verify', note: '', version: fx.slice('s1').version }]],
    ['slice.warning_dismiss', () => [{ sliceId: 's1' }, { kind: 'commit_check', note: 'checked by hand', commit: 'a'.repeat(40) }]],
    ['slice.check_again', () => [{ sliceId: 's1' }, {}]],
    ['slice.reopen', () => [{ sliceId: 's1' }, { state: 'implemented', note: 'One more row.', version: fx.slice('s1').version }]],
    ['link.remove', () => [{ linkId: String(linkId) }, {}]],
    ['group.detach', () => [{ groupId: 'grp_orchard' }, {}]],
    ['group.attach', () => [{}, { groupId: 'grp_new' }]],
    ['rule_proposal.answer', () => [{ proposalId }, { decision: 'add' }]],
  ];
  assert.deepEqual(steps.map(([op]) => op).sort(), Object.keys(REMOTE_OWNER_WRITE_OPS).sort());

  for (const [op, input] of steps) {
    const [params, body] = input();
    const answer = await fx.write(op, params, body);
    const out = fx.writes().at(-1);
    assert.equal(out.to, IDS.tin, op);
    assert.equal(out.args.op, op);
    assert.equal(out.timeoutMs, ['slice.check_again', 'group.attach'].includes(op) ? PROJECT_OWNER_SLOW_OP_TIMEOUT_MS : PROJECT_OWNER_WRITE_TIMEOUT_MS, op);
    if (op === 'slice.check_again') {
      // The verify kept no commit check to run again: tin's refusal, passed on.
      assert.equal(answer.body.code, E.noRecheck, JSON.stringify(answer.body));
      assert.equal(answer.body.details.relayName, 'tin-test');
      continue;
    }
    assert.equal(answer.status, 200, `${op}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.ok, true);
    assert.equal(answer.body.op, op);
    assert.equal(answer.body.homeRelayId, IDS.tin);
    const row = fx.lastRow();
    assert.equal(row.actor.kind, 'person', op);
    assert.equal(row.actor.via, IDS.oak, op);
  }
  const after = fx.tin();
  assert.equal(fx.milestone('m2').title, 'Pruning, late');
  assert.deepEqual(fx.milestone('m2').slices.map((row) => row.key), ['s2', 's3']);
  assert.equal(fx.slice('s1').state, 'implemented');
  assert.equal(after.links.length, 0);
  assert.equal(after.project.rules.includes('Water at dawn.'), true);
  assert.deepEqual(w.tin.db.prepare('SELECT group_id FROM project_groups WHERE project_id = ?').all(after.project.id).map((row) => row.group_id), ['grp_new']);

  // The page itself: tin's page, with oak's own part first.
  const page = await fx.call('GET', READ, { params: { relayId: IDS.tin, projectId: 'quince' } });
  assert.equal(page.status, 200, JSON.stringify(page.body));
  assert.equal(page.body.homeRelayId, IDS.tin);
  assert.equal(page.body.activity[0].self, true);
  assert.equal(page.body.activity[0].relayId, IDS.oak);
  assert.equal(fx.sent.find((row) => row.path === PEER.owner_page).timeoutMs, PROJECT_OWNER_PAGE_TIMEOUT_MS);
});

test('the page\'s groups: tin names its own, oak names its own, neither the other\'s', async () => {
  const fx = boot();
  const { w } = fx;
  const tinGroup = createConversationGroupRepository(w.tin.db).createGroup({ name: 'Orchard crew', conversationIds: ['c-a'] });
  const oakGroup = createConversationGroupRepository(w.oak.db).createGroup({ name: 'Oak pruners', conversationIds: ['c-b'] });
  w.tin.service().attachGroup(owner, 'quince', { groupId: tinGroup.id });
  w.tin.service().attachGroup(owner, 'quince', { relayId: IDS.oak, groupId: oakGroup.id });
  const page = await fx.call('GET', READ, { params: { relayId: IDS.tin, projectId: 'quince' } });
  assert.equal(page.status, 200, JSON.stringify(page.body));
  const byGroup = Object.fromEntries(page.body.groups.map((group) => [group.groupId, group]));
  assert.equal(byGroup[tinGroup.id].name, 'Orchard crew');
  assert.equal(byGroup[tinGroup.id].relayId, IDS.tin);
  assert.deepEqual({ ...byGroup[oakGroup.id], addedAt: null }, { relayId: IDS.oak, groupId: oakGroup.id, addedAt: null, viewer: true, name: 'Oak pruners' });
  assert.equal('name' in byGroup.grp_orchard, false, 'a group gone from tin: no name');
  const told = w.sent(PEER.owner_page).at(-1);
  assert.equal(JSON.stringify(told).includes('Oak pruners'), false, 'oak never sends its group\'s name');
});

test('online, but the answers are lost: one change on tin, both sends under one write id, the outcome unknown', async () => {
  const fx = boot();
  fx.w.fault(PEER.owner_write, timedOut(), { after: true, times: 2 });
  const before = fx.slice('s2');
  const answer = await fx.write('slice.change', { sliceId: 's2' }, { title: 'Saplings, staked', version: before.version });
  assert.equal(answer.status, 503, JSON.stringify(answer.body));
  assert.equal(answer.body.code, CODES.projectHomeOffline);
  assert.equal(answer.body.details.outcome, 'unknown');
  const [first, second] = fx.writes();
  assert.equal(fx.writes().length, 2);
  assert.equal(answer.body.details.writeId, first.args.writeId);
  assert.equal(second.args.writeId, first.args.writeId);
  const now = fx.slice('s2');
  assert.equal(now.title, 'Saplings, staked');
  assert.equal(now.version, before.version + 1);

  // Once the answers come through again, the same change is a new write.
  fx.w.clear();
  const again = await fx.write('slice.change', { sliceId: 's2' }, { title: 'Saplings, staked', version: before.version });
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.equal(again.body.details.relayName, 'tin-test');
});

test('a project that moved here since: tin says moved, and the page opens here', async () => {
  const fx = boot();
  const moved = await fx.w.tin.tool().moveProject(owner, 'quince', { toRelayId: IDS.oak });
  assert.equal(moved.homeRelayId, IDS.oak);
  for (const answer of [
    await fx.call('GET', READ, { params: { relayId: IDS.tin, projectId: 'quince' } }),
    await fx.write('slice.change', { sliceId: 's2' }, { title: 'Late', version: 1 }),
  ]) {
    assert.equal(answer.body.code, E.moved, JSON.stringify(answer.body));
    assert.equal(answer.body.details.homeRelayId, IDS.oak);
    assert.equal(answer.body.details.here, true);
  }
  assert.equal(fx.w.oak.service().readProject('quince').project.id, fx.w.quince.id);
});
