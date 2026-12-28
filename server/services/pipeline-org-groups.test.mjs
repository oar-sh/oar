import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { PIPELINE_ORG_GROUPS_TABLE, PIPELINE_ORG_MEMBERS_TABLE } from '../migrations/0089-pipeline-org-groups.mjs';
import { PipelineError, createPipelineService } from './pipeline-service.mjs';
import { PIPELINE_ORG_ERRORS } from './pipeline-organizer.mjs';
import { PIPELINE_ORG_GROUP_LIMITS, pipelineFamilies } from './pipeline-org-families.mjs';

// The owner's groups (migration 0089) and the computed families of the
// pipelines overview, through the pipeline service on an in-memory database.

const OWNER = { kind: 'person' };
const AGENT = { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-1' };
const PEER = { kind: 'peer', relayId: 'relay-b', conversationId: 'conv-2' };
const QUIET = { warn() {}, log() {} };

const text = (key, calls = []) => [
  '---',
  `pipeline: ${key}`,
  'version: 1',
  'outputs: []',
  ...(calls.length ? ['segments:', ...calls.map((called) => `  call_${called}: { type: pipeline, pipeline: ${called} }`)] : []),
  '---',
  '',
].join('\n');

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  let clock = Date.parse('2026-12-01T08:00:00.000Z');
  let serial = 0;
  const service = createPipelineService({
    db,
    selfRelayId: 'relay-a',
    now: () => (clock += 1000),
    randomId: (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`,
    logger: QUIET,
  });
  const make = (key, calls) => service.create(OWNER, { text: text(key, calls), state: 'active' }).pipelineId;
  const create = (name, parentId) => service.organizeGroups(OWNER, { create: { name, ...(parentId ? { parentId } : {}) } }).groupId;
  const groups = () => service.organizerOverview().groups.map((g) => [g.name, g.parentId, g.position, g.collapsed]);
  return { db, service, make, create, groups };
}

function refused(fn, code) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof PipelineError, `expected a PipelineError, got ${error?.stack || error}`);
    assert.equal(error.code, code, error.message);
    return error;
  }
  return assert.fail(`expected ${code}`);
}

const untouched = (db) => JSON.stringify({
  pipelines: db.prepare('SELECT id, key, version, updated_at, text_md FROM pipelines ORDER BY id').all(),
  revisions: db.prepare('SELECT COUNT(*) AS n FROM pipeline_revisions').get().n,
});
const groupOf = (service, key) => service.list().find((entry) => entry.key === key).org.group ?? null;

// -- families ---------------------------------------------------------------------

const head = (key, calls = []) => ({ id: `ppl_${key}`, key, model: { segments: Object.fromEntries(calls.map((c) => [`call_${c}`, { type: 'pipeline', pipeline: c }])) } });

test('families: a chain is one family named by its root; lone pipelines are none', () => {
  assert.deepEqual(pipelineFamilies([head('report', ['fetch']), head('fetch', ['clean']), head('clean'), head('alone')]), [
    { id: 'fam:clean', name: 'report', ids: ['ppl_clean', 'ppl_fetch', 'ppl_report'] },
  ]);
  assert.deepEqual(pipelineFamilies([head('a', ['missing']), head('b', ['b'])]), [], 'a call to an unknown key or itself makes no family');
});

test('families: a root that calls itself stays the root; a cycle with no root is named by its prefix, else "family of"', () => {
  assert.deepEqual(pipelineFamilies([head('report', ['report', 'fetch']), head('fetch')]).map((f) => f.name), ['report']);
  assert.deepEqual(pipelineFamilies([head('job-a', ['job-b']), head('job-b', ['job-a'])]).map((f) => f.name), ['job']);
  assert.deepEqual(pipelineFamilies([head('a', ['b']), head('b', ['a'])]), [{ id: 'fam:a', name: 'family of a', ids: ['ppl_a', 'ppl_b'] }]);
});

test('families: a diamond stays whole', () => {
  const fams = pipelineFamilies([head('top', ['left', 'right']), head('left', ['base']), head('right', ['base']), head('base')]);
  assert.equal(fams.length, 1);
  assert.deepEqual(fams[0].ids.sort(), ['ppl_base', 'ppl_left', 'ppl_right', 'ppl_top']);
  assert.equal(fams[0].name, 'top');
  // Joined late: two parts first, the last edge joins them.
  const late = pipelineFamilies([head('z1', ['m']), head('a1', ['n']), head('m'), head('n'), head('k', ['m', 'n'])]);
  assert.deepEqual(late.map((f) => f.ids.length), [5]);
});

test('families: several roots are named by their common prefix, else "family of"', () => {
  const [one] = pipelineFamilies([head('asset-build', ['shared']), head('asset-check', ['shared']), head('shared')]);
  assert.equal(one.name, 'asset');
  const [two] = pipelineFamilies([head('assets', ['shared']), head('assetx', ['shared']), head('shared')]);
  assert.equal(two.name, 'family of assets', 'a prefix is cut back to a whole word');
  const [three] = pipelineFamilies([head('north', ['hub']), head('south', ['hub']), head('hub')]);
  assert.equal(three.name, 'family of hub');
});

test('families: 300 pipelines in well under 50 ms', () => {
  const heads = Array.from({ length: 300 }, (_, i) => head(`p${String(i).padStart(3, '0')}`, i % 10 ? [`p${String(i - 1).padStart(3, '0')}`] : []));
  pipelineFamilies(heads);
  const start = performance.now();
  const fams = pipelineFamilies(heads);
  assert.ok(performance.now() - start < 50, `took ${performance.now() - start} ms`);
  assert.equal(fams.length, 30);
});

test('families come with the overview, computed from the stored pipelines', () => {
  const { service, make } = setup();
  make('clean');
  make('report', ['clean']);
  make('alone');
  assert.deepEqual(service.organizerOverview().families.map((f) => [f.name, f.ids.length]), [['report', 2]]);
});

// -- groups -------------------------------------------------------------------------

test('groups: create, one level of sub-groups, rename, collapse; names unique among siblings', () => {
  const { db, service, make, create, groups } = setup();
  make('alpha');
  const before = untouched(db);
  const nightly = create('Nightly');
  const reports = create(' Reports ');
  const sub = create('Assets', nightly);
  assert.deepEqual(groups(), [['Nightly', null, 0, false], ['Assets', nightly, 0, false], ['Reports', null, 1, false]]);
  assert.equal(refused(() => create('Deeper', sub), PIPELINE_ORG_ERRORS.invalid).details.field, 'parentId');
  refused(() => create('nightly'), PIPELINE_ORG_ERRORS.invalid);
  assert.ok(create('Nightly', reports), 'the same name under another parent is fine');
  refused(() => create('  '), PIPELINE_ORG_ERRORS.invalid);
  refused(() => create('x'.repeat(PIPELINE_ORG_GROUP_LIMITS.nameLength + 1)), PIPELINE_ORG_ERRORS.limit);
  refused(() => create('Lost', 'pg_nope'), PIPELINE_ORG_ERRORS.invalid);
  service.organizeGroups(OWNER, { rename: { id: reports, name: 'Weekly' } });
  refused(() => service.organizeGroups(OWNER, { rename: { id: reports, name: 'NIGHTLY' } }), PIPELINE_ORG_ERRORS.invalid);
  service.organizeGroups(OWNER, { collapse: { id: nightly, collapsed: true } });
  refused(() => service.organizeGroups(OWNER, { collapse: { id: nightly, collapsed: 1 } }), PIPELINE_ORG_ERRORS.invalid);
  refused(() => service.organizeGroups(OWNER, {}), PIPELINE_ORG_ERRORS.invalid);
  assert.deepEqual(groups().filter((g) => !g[1]), [['Nightly', null, 0, true], ['Weekly', null, 1, false]]);
  assert.equal(untouched(db), before, 'groups make no revision and change no pipeline');
});

test('groups: at most 50 on a relay', () => {
  const { create } = setup();
  for (let i = 0; i < PIPELINE_ORG_GROUP_LIMITS.groups; i += 1) create(`g${i}`);
  assert.equal(refused(() => create('one more'), PIPELINE_ORG_ERRORS.limit).details.limit, 'groups');
});

test('members: one group per pipeline, appended at the end; null leaves; the list shows it', () => {
  const { service, make, create } = setup();
  const [a, b, c] = ['alpha', 'beta', 'gamma'].map((key) => make(key));
  const g1 = create('One');
  const g2 = create('Two');
  assert.equal(service.organize(OWNER, 'alpha', { groupId: g1 }).group, g1);
  service.organize(OWNER, 'beta', { groupId: g1 });
  service.organize(OWNER, 'gamma', { groupId: g1, pinned: true });
  assert.deepEqual([groupOf(service, 'alpha'), groupOf(service, 'gamma')], [g1, g1]);
  assert.equal(service.list().find((entry) => entry.key === 'gamma').org.pinned, 0, 'a pinned pipeline keeps its group');
  service.organize(OWNER, 'alpha', { groupId: g2 });
  assert.deepEqual(service.organize(OWNER, 'alpha', { groupId: null }).group, null);
  assert.equal(groupOf(service, 'alpha'), null);
  refused(() => service.organize(OWNER, 'alpha', { groupId: 'pg_nope' }), PIPELINE_ORG_ERRORS.invalid);
  refused(() => service.organize(OWNER, 'alpha', { groupId: 7 }), PIPELINE_ORG_ERRORS.invalid);

  // Order: the whole list or STALE.
  service.organizeOrder(OWNER, { members: { [g1]: [c, b] } });
  service.organize(OWNER, 'alpha', { groupId: g1 });
  refused(() => service.organizeOrder(OWNER, { members: { [g1]: [c, b] } }), PIPELINE_ORG_ERRORS.stale);
  service.organizeOrder(OWNER, { members: { [g1]: [a, c, b] } });
  const order = service.organizeOrder(OWNER, { groups: [g2, g1] });
  assert.deepEqual(order.groups.map((g) => g.id), [g2, g1]);
  refused(() => service.organizeOrder(OWNER, { groups: [g2] }), PIPELINE_ORG_ERRORS.stale);
  refused(() => service.organizeOrder(OWNER, { members: [] }), PIPELINE_ORG_ERRORS.invalid);
});

test('a group made with members (from a family) takes them in order; an unknown id writes nothing', () => {
  const { service, make, create } = setup();
  const kid = make('kid');
  const top = make('top', ['kid']);
  const old = create('Old');
  service.organize(OWNER, 'kid', { groupId: old });
  const made = service.organizeGroups(OWNER, { create: { name: 'top', members: [top, kid] } });
  assert.deepEqual(made.groups.map((g) => [g.name, g.members]), [['Old', []], ['top', [top, kid]]]);
  refused(() => service.organizeGroups(OWNER, { create: { name: 'More', members: [top, 'ppl_nope'] } }), PIPELINE_ORG_ERRORS.invalid);
  assert.equal(service.organizerOverview().groups.length, 2, 'the refused create left no group');
  assert.equal(groupOf(service, 'top'), made.groupId);
});

test('delete: a group and its sub-groups go; their pipelines stay, in no group; a pipeline delete leaves its group', () => {
  const { db, service, make, create, groups } = setup();
  make('alpha');
  make('beta');
  make('gamma');
  const top = create('Top');
  const sub = create('Sub', top);
  const other = create('Other');
  service.organize(OWNER, 'alpha', { groupId: top });
  service.organize(OWNER, 'beta', { groupId: sub });
  service.organize(OWNER, 'gamma', { groupId: other });
  service.organizeGroups(OWNER, { delete: top });
  assert.deepEqual(groups(), [['Other', null, 0, false]]);
  assert.deepEqual(service.list().map((entry) => entry.key).sort(), ['alpha', 'beta', 'gamma'], 'no pipeline is lost');
  assert.deepEqual([groupOf(service, 'alpha'), groupOf(service, 'beta')], [null, null]);
  refused(() => service.organizeGroups(OWNER, { delete: top }), PIPELINE_ORG_ERRORS.invalid);

  service.remove(OWNER, 'gamma', { version: 1 });
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${PIPELINE_ORG_MEMBERS_TABLE}`).get().n, 0);
});

test('owner only: an agent and a paired relay are refused on every group write; nothing is written', () => {
  const { db, service, make, create } = setup();
  make('alpha');
  const g = create('One');
  const before = JSON.stringify([db.prepare(`SELECT * FROM ${PIPELINE_ORG_GROUPS_TABLE}`).all(), db.prepare(`SELECT * FROM ${PIPELINE_ORG_MEMBERS_TABLE}`).all()]);
  for (const actor of [AGENT, PEER]) {
    refused(() => service.organizeGroups(actor, { create: { name: 'Mine' } }), PIPELINE_ORG_ERRORS.ownerOnly);
    refused(() => service.organizeGroups(actor, { delete: g }), PIPELINE_ORG_ERRORS.ownerOnly);
    refused(() => service.organizeGroups(actor, { rename: { id: g, name: 'Theirs' } }), PIPELINE_ORG_ERRORS.ownerOnly);
    refused(() => service.organize(actor, 'alpha', { groupId: g }), PIPELINE_ORG_ERRORS.ownerOnly);
    refused(() => service.organizeOrder(actor, { groups: [g] }), PIPELINE_ORG_ERRORS.ownerOnly);
  }
  assert.equal(JSON.stringify([db.prepare(`SELECT * FROM ${PIPELINE_ORG_GROUPS_TABLE}`).all(), db.prepare(`SELECT * FROM ${PIPELINE_ORG_MEMBERS_TABLE}`).all()]), before);
});

test('without migration 0089: the overview has no groups, a group write is PIPELINE_ORG_UNAVAILABLE, the rest works', () => {
  const { db, service, make } = setup();
  make('alpha');
  db.exec(`DROP TABLE ${PIPELINE_ORG_GROUPS_TABLE}; DROP TABLE ${PIPELINE_ORG_MEMBERS_TABLE};`);
  const plain = createPipelineService({ db, selfRelayId: 'relay-a', logger: QUIET });
  assert.equal(plain.organizerOverview().groups, undefined);
  assert.deepEqual(plain.list()[0].org, { pinned: null, tags: [] });
  refused(() => plain.organizeGroups(OWNER, { create: { name: 'One' } }), PIPELINE_ORG_ERRORS.unavailable);
  refused(() => plain.organize(OWNER, 'alpha', { groupId: 'pg_x' }), PIPELINE_ORG_ERRORS.unavailable);
  assert.deepEqual(plain.organize(OWNER, 'alpha', { tags: ['ok'] }).tags, ['ok']);
  plain.remove(OWNER, 'alpha', { version: 1 });
  assert.equal(service.list().length, 0);
});
