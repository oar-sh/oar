import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PROJECTS_WITH_STEP_LINKS,
  STEP_LINK_ACTION,
  STEP_LINK_REFUSED,
  peerEntryOf,
  stepLinkAtBootstrap,
  stepLinkRefFields,
  stepLinkSendable,
} from './pipeline-step-link.mjs';
import { remoteRelayActionPermission } from '../../shared/remote-relay-contract.mjs';
import { SETTLED_PROJECT_REF_FIELD } from './session-project-ref.mjs';

// A step's project link between two paired relays: relay A ("relay-a") runs
// the pipeline and keeps the project, relay B runs the step. Ids are invented.

const HOME = 'relay-a';
const LINK = { homeRelayId: HOME, projectId: 'prj_alpha', sliceId: 'slc_build' };
const REF = { pipelineId: 'pl_1', pipelineKey: 'chain', runId: 'run_1', seq: 1, stepId: 'stp_1', segment: 'build' };
const paired = (values = {}) => ({ id: 'rr_b', relayId: 'relay-b', name: 'relay B', permission: 'full', projectsLevel: PROJECTS_WITH_STEP_LINKS, ...values });
const entry = (values = {}) => ({ id: 'rr_a', relayId: HOME, name: 'relay A', permission: 'full', ...values });
const body = (link = LINK, ref = { ...REF, ...stepLinkRefFields(LINK) }) => ({ pipeline_ref: ref, [SETTLED_PROJECT_REF_FIELD]: link });
const ON = { inboundEnabled: true };
const atBootstrap = (values = {}) => stepLinkAtBootstrap({ body: body(), peer: true, callerRelayId: HOME, entry: entry(), pipelineRef: REF, ...values });

test('the permission a link needs is the one a paired relay\'s update_slice needs', () => {
  assert.equal(STEP_LINK_ACTION, 'update_slice');
  assert.equal(remoteRelayActionPermission(STEP_LINK_ACTION), 'prompt');
});

test('sending: a step on this relay always takes its link; a paired relay only one that shares projects and is new enough', () => {
  assert.equal(stepLinkSendable({ local: true }), true);
  assert.equal(stepLinkSendable(null), true, 'no relay named: this relay');
  assert.equal(stepLinkSendable(paired(), ON), true);
  assert.equal(stepLinkSendable(paired({ permission: 'prompt' }), ON), true, 'update_slice needs "prompt"');
  // The pairing's permission, its hold, and this relay's own switch.
  assert.equal(stepLinkSendable(paired({ permission: 'read' }), ON), false);
  assert.equal(stepLinkSendable(paired({ identityHold: true }), ON), false);
  assert.equal(stepLinkSendable(paired(), { inboundEnabled: false }), false);
  assert.equal(stepLinkSendable(paired(), { inboundEnabled: undefined }), false, 'a switch that is not known is off');
  assert.equal(stepLinkSendable(paired()), false);
  // The tracker level is what the relay can take, not what it may.
  assert.equal(stepLinkSendable(paired({ projectsLevel: PROJECTS_WITH_STEP_LINKS - 1 }), ON), false);
  assert.equal(stepLinkSendable(paired({ projectsLevel: undefined }), ON), false);
  assert.equal(stepLinkSendable(paired({ projectsLevel: PROJECTS_WITH_STEP_LINKS + 1 }), ON), true);
});

test('the step\'s ref carries the link\'s project and slice, or neither', () => {
  assert.deepEqual(stepLinkRefFields(LINK), { projectId: 'prj_alpha', sliceId: 'slc_build' });
  assert.deepEqual(stepLinkRefFields(null), {});
  assert.deepEqual(stepLinkRefFields({ projectId: 'prj_alpha' }), {});
  assert.deepEqual(stepLinkRefFields({ projectId: 'prj_alpha', sliceId: 'x'.repeat(201) }), {});
});

test('accepting: the run\'s own link from the relay that runs it is taken', () => {
  assert.deepEqual(atBootstrap(), { step: true, take: true });
});

test('accepting: a link that names another project is refused', () => {
  const answer = atBootstrap({ body: body({ ...LINK, projectId: 'prj_other' }) });
  assert.equal(answer.refusal.status, 403);
  assert.equal(answer.refusal.body.code, STEP_LINK_REFUSED);
  assert.match(answer.refusal.body.error, /another project than its run\. No conversation was created\./);
  // A step ref that names no project at all vouches for none.
  assert.equal(atBootstrap({ body: body(LINK, REF) }).refusal.body.code, STEP_LINK_REFUSED);
});

test('accepting: a link that names another slice is refused', () => {
  const answer = atBootstrap({ body: body({ ...LINK, sliceId: 'slc_other' }) });
  assert.equal(answer.refusal.status, 403);
  assert.equal(answer.refusal.body.code, STEP_LINK_REFUSED);
  assert.match(answer.refusal.body.error, /another slice than its run/);
  assert.equal(atBootstrap({ body: body({ ...LINK, sliceId: null }) }).refusal.body.code, STEP_LINK_REFUSED, 'the project alone is not the step\'s link');
});

test('accepting: a link whose home is not the calling relay is refused', () => {
  for (const values of [{ body: body({ ...LINK, homeRelayId: 'relay-c' }) }, { callerRelayId: 'relay-c' }, { callerRelayId: '' }, { callerRelayId: false }]) {
    const answer = atBootstrap(values);
    assert.equal(answer.refusal?.status, 403, JSON.stringify(values));
    assert.equal(answer.refusal.body.code, STEP_LINK_REFUSED);
    assert.match(answer.refusal.body.error, /names another relay/);
  }
  assert.equal(atBootstrap({ body: { ...body(), [SETTLED_PROJECT_REF_FIELD]: 'not a link' } }).refusal.body.code, STEP_LINK_REFUSED);
});

test('accepting: a pairing that shares no projects here gets its session without the link, never a refusal', () => {
  for (const [what, values] of [
    ['permission read', { entry: entry({ permission: 'read' }) }],
    ['identity hold', { entry: entry({ identityHold: true }) }],
    ['no entry', { entry: null }],
    ['the step ref was not taken', { pipelineRef: null }],
    ['an unchecked link', { body: body({ ...LINK, unverified: true }) }],
  ]) {
    assert.deepEqual(atBootstrap(values), { step: true, take: false }, what);
  }
});

test('accepting: what is no step\'s link is left to the bootstrap\'s own rules', () => {
  assert.deepEqual(atBootstrap({ peer: false }), { step: false });
  assert.deepEqual(atBootstrap({ body: { pipeline_ref: REF } }), { step: false }, 'a step without a link');
  assert.deepEqual(atBootstrap({ body: { [SETTLED_PROJECT_REF_FIELD]: LINK } }), { step: false }, 'a link without a step');
  assert.deepEqual(atBootstrap({ body: null }), { step: false });
});

test('peerEntryOf reads the calling pairing\'s entry, and only for a peer\'s request', () => {
  const kept = entry();
  const inbound = { getRelay: (id) => (id === 'rr_a' ? kept : null) };
  assert.equal(peerEntryOf({ peer: true, origin: { entryId: 'rr_a' } }, inbound), kept);
  assert.equal(peerEntryOf({ peer: true, origin: { entryId: 'rr_x' } }, inbound), null);
  assert.equal(peerEntryOf({ peer: false, origin: { entryId: 'rr_a' } }, inbound), null);
  assert.equal(peerEntryOf({ peer: true, origin: { entryId: 'rr_a' } }, { getRelay() { throw new Error('gone'); } }), null);
});
