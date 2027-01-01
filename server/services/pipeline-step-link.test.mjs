import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PROJECTS_WITH_STEP_LINKS,
  STEP_LINK_ACTION,
  STEP_LINK_REFUSED,
  applySentStepLink,
  createStepDispatchLinks,
  peerEntryOf,
  stepLinkAtBootstrap,
  stepLinkAtSend,
  stepLinkRefFields,
  stepLinkSendable,
} from './pipeline-step-link.mjs';
import { remoteRelayActionPermission } from '../../shared/remote-relay-contract.mjs';
import Database from 'better-sqlite3';
import { applySchema } from '../db-schema.mjs';
import { SETTLED_PROJECT_REF_FIELD, readProjectRef } from './session-project-ref.mjs';
import { stepTurnLinks } from './step-turn-links.mjs';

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

// -- the link follows the step: a prompt's send carries it ---------------------

const SENT = (link = LINK, step = { pipelineId: 'pl_1', runId: 'run_1', stepId: 'stp_1', ...stepLinkRefFields(LINK) }) => ({ conversationId: 'conv-b', text: 'go', stepLink: { ref: link, step } });
// The session's row here, as a bootstrap of relay A's pipeline pl_1 stored it.
const MADE = { id: 'conv-b', pipeline_ref_json: JSON.stringify(REF), origin_json: JSON.stringify({ kind: 'agent', relayId: HOME, relayName: 'relay A', conversationId: 'conv-a', entryId: 'rr_a', epoch: 0, verified: true }) };
const atSend = (values = {}) => stepLinkAtSend({ body: SENT(), peer: true, callerRelayId: HOME, entry: entry(), conversation: MADE, ...values });

test('a prompt\'s step link from the relay that runs the pipeline is taken, as its own project and slice', () => {
  assert.deepEqual(atSend(), { step: true, take: true, link: LINK });
  // A pairing that shares no projects here: the prompt goes in, the session's link stays as it is.
  for (const values of [{ entry: entry({ permission: 'read' }) }, { entry: entry({ identityHold: true }) }, { entry: entry({ permission: 'prompt' }) }, { entry: null }]) {
    assert.deepEqual(atSend(values), { step: true, take: false }, JSON.stringify(values));
  }
  assert.deepEqual(atSend({ body: SENT({ ...LINK, unverified: true }) }), { step: true, take: false }, 'an unchecked link is not set');
});

test('a prompt\'s step link is set only on a session the caller\'s own pipeline made here; any other session keeps its link', () => {
  const origin = JSON.parse(MADE.origin_json);
  const other = (values) => ({ ...MADE, ...values });
  const sessions = [
    ['the peer\'s own session', other({ pipeline_ref_json: null, origin_json: null })],
    ['no session (a new one)', null],
    ['a step session of another pipeline', other({ pipeline_ref_json: JSON.stringify({ ...REF, pipelineId: 'pl_2' }) })],
    ['a step session another pairing made', other({ origin_json: JSON.stringify({ ...origin, entryId: 'rr_c', relayId: 'relay-c' }) })],
    ['a step session of this relay\'s own pipeline', other({ origin_json: null })],
    ['an origin that is not verified', other({ origin_json: JSON.stringify({ ...origin, verified: false }) })],
    ['another entry of the same relay id', other({ origin_json: JSON.stringify({ ...origin, entryId: 'rr_old' }) })],
  ];
  for (const [what, conversation] of sessions) assert.deepEqual(atSend({ conversation }), { step: true, take: false }, what);
  assert.deepEqual(atSend({ body: SENT(LINK, { runId: 'run_1', stepId: 'stp_1', ...stepLinkRefFields(LINK) }) }), { step: true, take: false }, 'a step that names no pipeline');
  assert.deepEqual(atSend({ body: SENT(LINK, { pipelineId: 'pl_2', runId: 'run_1', stepId: 'stp_1', ...stepLinkRefFields(LINK) }) }), { step: true, take: false }, 'a step of another pipeline');
  // A refusal still comes first: a forged link is refused whatever the session.
  assert.equal(atSend({ conversation: null, body: SENT({ ...LINK, projectId: 'prj_other' }) }).refusal?.status, 403);
});

test('a prompt\'s step link to another project, slice or home, or one that is no link, is refused and nothing is sent', () => {
  const refused = (values, what) => {
    const out = atSend(values);
    assert.equal(out.refusal?.status, 403, what);
    assert.equal(out.refusal.body.code, STEP_LINK_REFUSED, what);
    assert.match(out.refusal.body.error, /Nothing was sent\.$/, what);
    assert.equal(out.link, undefined, what);
  };
  refused({ body: SENT({ ...LINK, projectId: 'prj_other' }) }, 'another project than the step');
  refused({ body: SENT({ ...LINK, sliceId: 'slc_other' }) }, 'another slice than the step');
  refused({ body: SENT({ ...LINK, homeRelayId: 'relay-b' }) }, 'a project of this relay');
  refused({ callerRelayId: 'relay-c' }, 'a home that is not the caller');
  refused({ callerRelayId: '' }, 'a caller with no relay id');
  for (const stepLink of [{}, 'link', { ref: LINK }, { ref: LINK, step: { runId: 'run_1' } }, { step: { runId: 'run_1', stepId: 'stp_1', ...stepLinkRefFields(LINK) } }]) {
    refused({ body: { conversationId: 'conv-b', stepLink } }, JSON.stringify(stepLink));
  }
});

test('a step link from anyone but a paired relay is ignored, and a prompt without one has none', () => {
  assert.deepEqual(atSend({ peer: false }), { step: false });
  assert.deepEqual(atSend({ body: { conversationId: 'conv-b', text: 'go' } }), { step: false });
  assert.deepEqual(atSend({ body: { conversationId: 'conv-b', stepLink: null } }), { step: false });
});

function linkDb() {
  const db = new Database(':memory:');
  applySchema(db);
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-b', 'B', 'x', 'x')`).run();
  return db;
}

test('a taken step link is set on the session and kept for its prompt\'s turn; the same link leaves the ref as it is', () => {
  const db = linkDb();
  const linkOf = () => readProjectRef(db.prepare('SELECT project_ref_json FROM conversations WHERE id = ?').get('conv-b').project_ref_json);
  let clock = Date.parse('2026-12-18T08:00:00.000Z');
  assert.equal(applySentStepLink({ db, now: () => clock }, 'conv-b', 'msg-1', LINK), true);
  assert.deepEqual(linkOf(), { ...LINK, setAt: '2026-12-18T08:00:00.000Z' });
  clock += 60_000;
  assert.equal(applySentStepLink({ db, now: () => clock }, 'conv-b', 'msg-2', LINK), true);
  assert.equal(linkOf().setAt, '2026-12-18T08:00:00.000Z', 'unchanged');
  const next = { ...LINK, sliceId: 'slc_test' };
  assert.equal(applySentStepLink({ db, now: () => clock }, 'conv-b', 'msg-3', next), true);
  assert.equal(linkOf().sliceId, 'slc_test');
  // Each prompt's turn keeps its own link; none for another session or a session that is not there.
  assert.equal(stepTurnLinks(db).of('conv-b', 'msg-1').sliceId, 'slc_build');
  assert.equal(stepTurnLinks(db).of('conv-b', 'msg-3').sliceId, 'slc_test');
  assert.equal(stepTurnLinks(db).of('conv-x', 'msg-1'), null);
  assert.equal(applySentStepLink({ db }, 'conv-gone', 'msg-4', LINK), false);
  assert.equal(stepTurnLinks(db).of('conv-gone', 'msg-4'), null);
  assert.equal(applySentStepLink({ db }, 'conv-b', 'msg-5', null), false);
});

test('the home\'s side: a prompt to a paired relay carries the step\'s link; the maintainer, a relay that shares none, or no step carries none', () => {
  const db = linkDb();
  const ctx = { pipeline: { id: 'pl_1', key: 'chain' }, step: { id: 'stp_1', segment: 'build' }, run: { id: 'run_1', pipelineId: 'pl_1' } };
  let role = 'default';
  const links = createStepDispatchLinks({ db, stepLink: () => LINK, inboundEnabled: () => true, roleOf: () => role });
  assert.deepEqual(links.sendFields(ctx, paired()), { stepLink: { ref: LINK, step: { pipelineId: 'pl_1', runId: 'run_1', stepId: 'stp_1', ...stepLinkRefFields(LINK) } } });
  assert.deepEqual(links.sendFields(ctx, paired({ projectsLevel: PROJECTS_WITH_STEP_LINKS - 1 })), {});
  assert.deepEqual(links.sendFields(ctx, { local: true }), {}, 'a session here is relinked instead');
  assert.deepEqual(links.sendFields({ pipeline: { key: 'chain' } }, paired()), {}, 'a maintainer\'s case');
  role = 'maintainer';
  assert.deepEqual(links.sendFields(ctx, paired()), {});
  const milestoneOnly = createStepDispatchLinks({ db, stepLink: () => ({ homeRelayId: HOME, projectId: 'prj_alpha', sliceId: null }), inboundEnabled: () => true, roleOf: () => 'default' });
  assert.deepEqual(milestoneOnly.sendFields(ctx, paired()), {}, 'a link with no slice');
  // noteTurn keeps the session's link as the prompt is queued, and nothing for a session with none.
  db.prepare(`UPDATE conversations SET project_ref_json = ? WHERE id = 'conv-b'`).run(JSON.stringify(LINK));
  links.noteTurn('conv-b', 'msg-1');
  links.noteTurn('conv-none', 'msg-2');
  assert.equal(stepTurnLinks(db).of('conv-b', 'msg-1').sliceId, 'slc_build');
  assert.equal(stepTurnLinks(db).of('conv-none', 'msg-2'), null);
});
