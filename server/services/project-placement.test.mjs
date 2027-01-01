import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { executeSteps, planProjectWrite } from './project-peer.mjs';
import {
  DEFAULT_PROJECT_PLACEMENT,
  newOnTop,
  parseProjectPlacementUpdate,
  placeOnTop,
  readProjectPlacement,
  releaseOrderSetting,
} from './project-placement.mjs';
import { createProjectService } from './project-service.mjs';

// Where a new milestone or slice goes without `after`: the relay's setting,
// applied by the service that keeps the project, for the page, agents (one
// call's adds as one block) and plan stubs; an import and a move keep the end.

const SELF = 'relay-a-instance';
const owner = { kind: 'person' };
const worker = { kind: 'agent', relayId: SELF, conversationId: 'conv-plan', relayName: 'relay A', calledAs: 'conv-plan', rights: ['slices', 'milestones', 'projects'], lineage: [] };

function setup(placement = { milestones: 'top', slices: 'top' }) {
  const db = new Database(':memory:');
  applySchema(db);
  const setting = { value: JSON.stringify(placement) };
  let n = 0;
  const service = createProjectService({
    db,
    selfRelayId: SELF,
    now: () => Date.parse('2026-12-20T10:00:00Z'),
    randomId: (prefix) => `${prefix}${String((n += 1)).padStart(4, '0')}`,
    newItemsAt: () => setting.value,
  });
  service.createProject(owner, { key: 'alpha', name: 'Alpha' });
  service.updateProject(owner, 'alpha', { state: 'active' });
  const read = () => service.readProject('alpha', { historyLimit: 0 });
  const milestones = () => read().milestones.map((m) => m.key);
  const slices = (key) => read().milestones.find((m) => m.key === key).slices.map((s) => s.key);
  // update_project as an agent of this relay writes it: planned, then run step by step.
  const update = (args, writeId = `w-${(n += 1)}`) => {
    const plan = planProjectWrite('update_project', { project: 'alpha', ...args }, read());
    const done = [];
    executeSteps(service, plan, worker, { writeId }, done);
    return done;
  };
  const set = (value) => { setting.value = JSON.stringify(value); };
  return { db, service, read, milestones, slices, update, set };
}

test('the stored setting: bottom unless a kind says top; a bad or missing value is bottom', () => {
  assert.deepEqual(readProjectPlacement(''), DEFAULT_PROJECT_PLACEMENT);
  assert.deepEqual(readProjectPlacement('not json'), DEFAULT_PROJECT_PLACEMENT);
  assert.deepEqual(readProjectPlacement('{"milestones":"top","slices":"sideways"}'), { milestones: 'top', slices: 'bottom', releaseOrder: 'manual' });
  assert.deepEqual(readProjectPlacement({ slices: 'top' }), { milestones: 'bottom', slices: 'top', releaseOrder: 'manual' });
  // A relay that stored only the two kinds (before Release groups) starts on Manual.
  assert.equal(readProjectPlacement('{"milestones":"top","slices":"top"}').releaseOrder, 'manual');
  assert.equal(readProjectPlacement({ releaseOrder: 'newest' }).releaseOrder, 'newest');
  assert.equal(readProjectPlacement({ releaseOrder: 'by-date' }).releaseOrder, 'manual');
  assert.equal(releaseOrderSetting(() => '{"releaseOrder":"oldest"}'), 'oldest');
  assert.equal(releaseOrderSetting(() => { throw new Error('no db'); }), 'manual');
  assert.equal(releaseOrderSetting(null), 'manual');
});

test('a change names one kind or both, each bottom or top, over the current value', () => {
  assert.deepEqual(parseProjectPlacementUpdate({ milestones: 'top' }), { ok: true, placement: { milestones: 'top', slices: 'bottom', releaseOrder: 'manual' } });
  assert.deepEqual(parseProjectPlacementUpdate({ slices: 'bottom' }, { milestones: 'top', slices: 'top' }).placement, { milestones: 'top', slices: 'bottom', releaseOrder: 'manual' });
  assert.deepEqual(parseProjectPlacementUpdate({ releaseOrder: 'oldest' }, { milestones: 'top', slices: 'top', releaseOrder: 'newest' }).placement, { milestones: 'top', slices: 'top', releaseOrder: 'oldest' });
  assert.equal(parseProjectPlacementUpdate({ releaseOrder: 'top' }).ok, false);
  assert.equal(parseProjectPlacementUpdate({ milestones: 'first' }).ok, false);
  assert.equal(parseProjectPlacementUpdate({}).ok, false);
  assert.equal(parseProjectPlacementUpdate(null).ok, false);
  assert.equal(parseProjectPlacementUpdate(['top']).ok, false);
});

test('newOnTop and placeOnTop: on top, after the one before it in the same call, never for an import', () => {
  const top = () => '{"milestones":"top"}';
  assert.equal(newOnTop(top, 'slices', worker), null);
  assert.equal(newOnTop(() => '', 'milestones', worker), null);
  assert.equal(newOnTop(null, 'milestones', worker), null);
  assert.equal(newOnTop(() => { throw new Error('no db'); }, 'milestones', worker), null);
  assert.equal(newOnTop(top, 'milestones', { ...worker, importFor: 'prj_1' }), null);
  assert.deepEqual(newOnTop(top, 'milestones', worker, { topAfter: 'b' }), { after: 'b' });
  assert.deepEqual(newOnTop(() => '{"slices":"top"}', 'slices', worker, { topAfter: (scope) => `last-of-${scope}` }, 'mst_1'), { after: 'last-of-mst_1' });
  assert.equal(newOnTop(() => '{"slices":"bottom"}', 'slices', worker, { topAfter: () => 'x' }, 'mst_1'), null);
  assert.deepEqual(placeOnTop(['a', 'b', 'c'], 'n', { after: null }), ['n', 'a', 'b', 'c']);
  assert.deepEqual(placeOnTop(['a', 'b', 'c'], 'n', { after: 'b' }), ['a', 'b', 'n', 'c']);
  assert.deepEqual(placeOnTop(['a', 'b', 'c'], 'n', { after: 'gone' }), ['n', 'a', 'b', 'c']);
});

test('Top: the page\'s Add milestone goes above open, parked and closed ones; Bottom: last, as before; the setting is read at each add', () => {
  const fx = setup({ milestones: 'bottom', slices: 'bottom' });
  for (const key of ['m1', 'm2', 'm3']) fx.service.addMilestone(owner, 'alpha', { key, title: key });
  fx.service.parkMilestone(owner, 'alpha', 'm2');
  fx.service.closeMilestone(owner, 'alpha', 'm3');
  fx.service.addMilestone(owner, 'alpha', { key: 'low', title: 'Low' });
  assert.deepEqual(fx.milestones(), ['m1', 'm2', 'm3', 'low']);
  fx.set({ milestones: 'top', slices: 'bottom' });
  fx.service.addMilestone(owner, 'alpha', { key: 'top', title: 'Top' });
  assert.deepEqual(fx.read().milestones.map((m) => `${m.key}:${m.state}`), ['top:open', 'm1:open', 'm2:parked', 'm3:closed', 'low:open']);
  // An explicit after wins over the setting.
  fx.service.addMilestone(owner, 'alpha', { key: 'mid', title: 'Mid', after: 'm2' });
  assert.deepEqual(fx.milestones(), ['top', 'm1', 'm2', 'mid', 'm3', 'low']);
});

test('Top: the current milestone and next_slice follow the order, so a new open milestone with a slice becomes the current one', () => {
  const fx = setup({ milestones: 'top', slices: 'bottom' });
  fx.service.addMilestone(owner, 'alpha', { key: 'm1', title: 'One' });
  fx.service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's1', title: 'S1', state: 'ready' });
  assert.equal(fx.read().currentMilestone.key, 'm1');
  fx.service.addMilestone(owner, 'alpha', { key: 'm2', title: 'Two' });
  fx.service.addSlice(owner, 'alpha', { milestone: 'm2', key: 's2', title: 'S2', state: 'ready' });
  assert.equal(fx.read().milestones[0].key, 'm2');
  assert.equal(fx.read().currentMilestone.key, 'm2');
});

test('an agent\'s add follows the setting too; several in one call stay one block on top in their given order', () => {
  const fx = setup();
  fx.service.addMilestone(owner, 'alpha', { key: 'old', title: 'Old' });
  fx.update({ milestones: { add: [{ key: 'p1', title: 'Plan 1' }, { key: 'p2', title: 'Plan 2' }, { key: 'p3', title: 'Plan 3' }] } });
  assert.deepEqual(fx.milestones(), ['p1', 'p2', 'p3', 'old']);
  fx.update({ milestones: { add: [{ key: 'q1', title: 'Q1' }] } });
  assert.deepEqual(fx.milestones(), ['q1', 'p1', 'p2', 'p3', 'old']);
});

test('a mixed call: the ones with after go there, the others stay a block on top in their order', () => {
  const fx = setup();
  fx.service.addMilestone(owner, 'alpha', { key: 'old', title: 'Old' });
  fx.service.addMilestone(owner, 'alpha', { key: 'base', title: 'Base', after: 'old' });
  fx.update({ milestones: { add: [
    { key: 'a', title: 'A' },
    { key: 'x', title: 'X', after: 'old' },
    { key: 'b', title: 'B' },
    { key: 'y', title: 'Y', after: 'a' },
    { key: 'c', title: 'C' },
  ] } });
  // a, b and c a block on top (y lies after a, the block goes round it).
  assert.deepEqual(fx.milestones(), ['a', 'y', 'b', 'c', 'old', 'x', 'base']);
});

test('an add whose after names the block\'s last stays in the block: milestones and slices keep the call\'s order', () => {
  const fx = setup();
  fx.service.addMilestone(owner, 'alpha', { key: 'old', title: 'Old' });
  fx.service.addSlice(owner, 'alpha', { milestone: 'old', key: 'was', title: 'Was' });
  fx.update({ milestones: { add: [{ key: 'A', title: 'A' }, { key: 'B', title: 'B', after: 'A' }, { key: 'C', title: 'C' }] } });
  assert.deepEqual(fx.milestones(), ['A', 'B', 'C', 'old']);
  fx.update({ milestones: { add: [{ key: 'P', title: 'P' }, { key: 'Q', title: 'Q', after: 'P' }, { key: 'R', title: 'R', after: 'q' }, { key: 'S', title: 'S' }] } });
  assert.deepEqual(fx.milestones(), ['P', 'Q', 'R', 'S', 'A', 'B', 'C', 'old']);
  fx.update({ slices: { add: [
    { milestone: 'old', key: 'a', title: 'A' },
    { milestone: 'old', key: 'b', title: 'B', after: 'a' },
    { milestone: 'old', key: 'c', title: 'C', after: 'b' },
    { milestone: 'old', key: 'd', title: 'D' },
  ] } });
  assert.deepEqual(fx.slices('old'), ['a', 'b', 'c', 'd', 'was']);
  // An after naming a row outside the call goes there and leaves the block where it is.
  fx.update({ slices: { add: [
    { milestone: 'old', key: 'e', title: 'E' },
    { milestone: 'old', key: 'x', title: 'X', after: 'was' },
    { milestone: 'old', key: 'f', title: 'F' },
  ] } });
  assert.deepEqual(fx.slices('old'), ['e', 'f', 'a', 'b', 'c', 'd', 'was', 'x']);
});

test('the slice block is one per milestone however the call spells it: key, other case, or id', () => {
  const fx = setup({ milestones: 'bottom', slices: 'top' });
  fx.service.addMilestone(owner, 'alpha', { key: 'M0', title: 'Zero' });
  fx.service.addSlice(owner, 'alpha', { milestone: 'M0', key: 'old', title: 'Old' });
  const id = fx.read().milestones[0].id;
  fx.update({ slices: { add: [
    { milestone: 'M0', key: 's1', title: 'S1' },
    { milestone: 'm0', key: 's2', title: 'S2' },
    { milestone: id, key: 's3', title: 'S3' },
  ] } });
  assert.deepEqual(fx.slices('M0'), ['s1', 's2', 's3', 'old']);
});

test('Bottom: a call\'s adds land exactly as before, also mixed with after', () => {
  const fx = setup({ milestones: 'bottom', slices: 'bottom' });
  fx.service.addMilestone(owner, 'alpha', { key: 'old', title: 'Old' });
  fx.update({ milestones: { add: [{ key: 'a', title: 'A' }, { key: 'x', title: 'X', after: 'a' }, { key: 'b', title: 'B' }] } });
  assert.deepEqual(fx.milestones(), ['old', 'a', 'x', 'b']);
  fx.update({ milestones: { add: [{ key: 'c', title: 'C' }, { key: 'y', title: 'Y', after: 'a' }, { key: 'd', title: 'D' }] } });
  assert.deepEqual(fx.milestones(), ['old', 'a', 'y', 'x', 'b', 'c', 'd']);
  fx.update({ slices: { add: [
    { milestone: 'old', key: 's1', title: 'S1' },
    { milestone: 'OLD', key: 's2', title: 'S2' },
    { milestone: 'old', key: 's3', title: 'S3', after: 's1' },
  ] } });
  assert.deepEqual(fx.slices('old'), ['s1', 's3', 's2']);
});

test('slices: one call\'s adds stay a block on top of each milestone; after wins; a move without after still goes last', () => {
  const fx = setup({ milestones: 'bottom', slices: 'top' });
  fx.service.addMilestone(owner, 'alpha', { key: 'm1', title: 'One' });
  fx.service.addMilestone(owner, 'alpha', { key: 'm2', title: 'Two' });
  fx.service.addSlice(owner, 'alpha', { milestone: 'm1', key: 'old', title: 'Old' });
  fx.service.addSlice(owner, 'alpha', { milestone: 'm2', key: 'other', title: 'Other' });
  fx.update({ slices: { add: [
    { milestone: 'm1', key: 's1', title: 'S1' },
    { milestone: 'm2', key: 't1', title: 'T1' },
    { milestone: 'm1', key: 's2', title: 'S2' },
    { milestone: 'm1', key: 'sx', title: 'SX', after: 'old' },
    { milestone: 'm1', key: 'sy', title: 'SY', after: 's2' },
    { milestone: 'm1', key: 's3', title: 'S3' },
  ] } });
  // sy after s2, the block's last, so the block's last now; s3 joins right after it.
  assert.deepEqual(fx.slices('m1'), ['s1', 's2', 'sy', 's3', 'old', 'sx']);
  assert.deepEqual(fx.slices('m2'), ['t1', 'other']);
  // The page's Add slice (the owner's) on top too.
  fx.service.addSlice(owner, 'alpha', { milestone: 'm2', key: 't0', title: 'T0' });
  assert.deepEqual(fx.slices('m2'), ['t0', 't1', 'other']);
  // Moving an existing slice: last, as before.
  fx.service.moveSlice(owner, 'alpha', 's2', { milestone: 'm2' });
  assert.deepEqual(fx.slices('m2'), ['t0', 't1', 'other', 's2']);
});

test('a resent call whose first add was written already keeps the block\'s order (the stored answer names it)', () => {
  const fx = setup();
  fx.service.addMilestone(owner, 'alpha', { key: 'old', title: 'Old' });
  const args = { milestones: { add: [{ key: 'p1', title: 'P1' }, { key: 'p2', title: 'P2' }] } };
  // The first step went through before the link dropped.
  const first = planProjectWrite('update_project', { project: 'alpha', ...args }, fx.read());
  first.steps[0].apply(fx.service, worker, { writeId: 'w-r.1' });
  assert.deepEqual(fx.milestones(), ['p1', 'old']);
  fx.update(args, 'w-r');
  assert.deepEqual(fx.milestones(), ['p1', 'p2', 'old']);
});

test('a plan stub follows the slices setting; an import\'s draft keeps the order it read', () => {
  const fx = setup({ milestones: 'top', slices: 'top' });
  fx.service.addMilestone(owner, 'alpha', { key: 'parked', title: 'Parked' });
  fx.service.addSlice(owner, 'alpha', { milestone: 'parked', key: 'ps-0001', title: 'First stub' });
  fx.service.parkMilestone(owner, 'alpha', 'parked');
  fx.service.addSlice(owner, 'alpha', { milestone: 'parked', key: 'ps-0002', title: 'Second stub' });
  assert.deepEqual(fx.slices('parked'), ['ps-0002', 'ps-0001']);

  fx.service.createProject(owner, { key: 'draft', name: 'Draft', state: 'draft' });
  const draftId = fx.service.readProject('draft').project.id;
  const importer = { ...worker, conversationId: 'conv-import', importer: true, importProjectId: draftId };
  for (const key of ['d1', 'd2', 'd3']) fx.service.addMilestone(importer, 'draft', { key, title: key });
  fx.service.addSlice(importer, 'draft', { milestone: 'd1', key: 'e1', title: 'E1' });
  fx.service.addSlice(importer, 'draft', { milestone: 'd1', key: 'e2', title: 'E2' });
  const draft = fx.service.readProject('draft');
  assert.deepEqual(draft.milestones.map((m) => m.key), ['d1', 'd2', 'd3']);
  assert.deepEqual(draft.milestones[0].slices.map((s) => s.key), ['e1', 'e2']);
});
