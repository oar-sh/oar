import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

import { makeRouteDeps, captureRoutes, invokeRoute } from './messages-routes-test-harness.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { createRemoteRelayRepository } from '../repositories/remote-relay-repository.mjs';
import { applySchema } from '../db-schema.mjs';
import { readProjectRef } from '../services/session-project-ref.mjs';
import { STEP_LINK_REFUSED } from '../services/pipeline-step-link.mjs';
import { stepTurnLinks } from '../services/step-turn-links.mjs';
import { OWNER_PRINCIPAL, peerPrincipal } from '../services/relay-principal-test-harness.mjs';

// POST /api/message with a pipeline step's project link (body `stepLink`),
// against the REAL route and the REAL SQLite schema: a paired relay's step
// prompt moves the link of a session its own pipeline made here, and nothing
// else. Names, hosts and ids are invented.

const MODEL = 'claude-sonnet-5';
const NOW = '2026-01-01T00:00:00.000Z';
const STEP_SESSION = 'conv-step-1';
const OTHER_SESSION = 'conv-other-1';

// The paired relay that runs the pipeline, as this relay lists it (a full pairing).
const HOME = { id: 'rr_home', relayId: 'relay-id-home', name: 'relay A', url: 'https://relay-a.example.test', epoch: 0, permission: 'full' };
const AS_HOME = peerPrincipal(HOME);
// Another full pairing of this relay.
const OTHER = { id: 'rr_other', relayId: 'relay-id-other', name: 'relay C', url: 'https://relay-c.example.test', epoch: 0, permission: 'full' };
const AS_OTHER = peerPrincipal(OTHER);

const BUILD = { homeRelayId: HOME.relayId, projectId: 'prj_alpha', sliceId: 'slc_build' };
const TEST = { homeRelayId: HOME.relayId, projectId: 'prj_alpha', sliceId: 'slc_test' };
const stepOf = (link, values = {}) => ({ pipelineId: 'pl_chain', runId: 'run_2', stepId: 'stp_2', projectId: link.projectId, sliceId: link.sliceId, ...values });
const stepLink = (link, values = {}) => ({ ref: link, step: stepOf(link, values) });

// A session HOME's pipeline made here (the bootstrap stores its pipeline ref and the verified origin).
function seedSession(db, id, { pipelineId = 'pl_chain', origin = HOME, link = BUILD } = {}) {
  db.prepare(`
    INSERT INTO conversations (id, title, sdk_session_id, status, created_at, updated_at, preferred_relay_mode, preferred_model, pipeline_ref_json, origin_json, project_ref_json)
    VALUES (?, ?, ?, 'active', ?, ?, 'agent', ?, ?, ?, ?)
  `).run(
    id, 'Step session', id, NOW, NOW, MODEL,
    pipelineId ? JSON.stringify({ pipelineId, pipelineKey: 'chain', runId: 'run_1', seq: 1, stepId: 'stp_1', segment: 'build' }) : null,
    origin ? JSON.stringify({ kind: 'agent', relayId: origin.relayId, relayName: origin.name, conversationId: 'conv-home-1', entryId: origin.id, epoch: 0, verified: true, hops: 1 }) : null,
    link ? JSON.stringify(link) : null,
  );
  db.prepare(`
    INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, strategy, runtime_key, model, provider_type, provider_model, status, created_at, last_used_at)
    VALUES (?, ?, ?, 'isolated', ?, ?, 'claude', ?, 'active', ?, ?)
  `).run(`rs-${id}`, id, id, `runtime-key-${id}`, MODEL, MODEL, NOW, NOW);
}

function boot() {
  const db = new Database(':memory:');
  applySchema(db);
  seedSession(db, STEP_SESSION);
  // A session of this relay's own, which no pipeline made.
  seedSession(db, OTHER_SESSION, { pipelineId: null, origin: null, link: { homeRelayId: 'relay-id-self', projectId: 'prj_own', sliceId: 'slc_own' } });
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db), ...createQuestionRepository(db) };
  const repository = createRemoteRelayRepository(db);
  const entries = [HOME, OTHER];
  const remoteRelayInbound = {
    repository,
    listRelays: () => [],
    selfNames: () => ['relay B'],
    inboundEnabled: () => true,
    getRelay: (entryId) => entries.find((entry) => entry.id === entryId) || null,
    recordUnlock: (conversationId, relayId, messageId) => repository.recordUnlock(conversationId, relayId, messageId),
    describeRelay: () => null,
  };
  const deps = makeRouteDeps({
    db,
    stmts,
    io: { emit: () => {}, volatile: { emit: () => {} } },
    uuidv4: () => crypto.randomUUID(),
    ts: () => new Date().toISOString(),
    MAX_UPLOAD_ATTACHMENTS: 4,
    MAX_REQUEUE_RETRIES: 5,
    ensureSessionId: () => 'client-step-1',
    DEFAULT_RELAY_MODE: 'agent',
    configuredConversationSessionMode: 'isolated',
    collectReferenceAttachmentsFromText: () => ({ attachments: [], skipped: 0 }),
    attachmentSummary: () => '',
    parseAttachments: (raw) => {
      try {
        return JSON.parse(raw || '[]') || [];
      } catch {
        return [];
      }
    },
    hydrateAttachment: (value) => value,
    linkUploadReferences: () => {},
    maybeApplyWorkspaceRootFromMessage: () => ({ attempted: false, changed: false }),
    ensureRuntimeSessionBinding: (conversationId) => stmts.getRuntimeSessionByConversation.get(conversationId) || null,
    getOrCreateConversation: (id, firstLine) => {
      stmts.insertConv.run(id, String(firstLine || 'Untitled').slice(0, 80), NOW, NOW);
      return stmts.getConv.get(id);
    },
    getClaudeProviderSettings: () => ({ enabled: true, model: MODEL, models: [MODEL] }),
    resolveRequestedModel: (model) => ({ ok: true, model: String(model || MODEL), available: [MODEL] }),
    resolveRequestedReasoningEffort: (_model, effort) => ({ ok: true, effort: effort || null, supported: ['none'] }),
    workspaceRootPayload: () => ({}),
    queueCounts: () => ({ pendingCount: 0, processingCount: 0 }),
    emitToClientsExceptSessionId: () => {},
    sanitizeActivityText: (value) => String(value || '').trim().slice(0, 4000),
    relayActivityForResponse: (responseId) => stmts.listActivityByResponse.all(responseId),
    addMsIso: (ms) => new Date(Date.now() + Math.max(0, Number(ms) || 0)).toISOString(),
    computeRetryDelayMs: () => 0,
    runtimeState: {},
    remoteRelayInbound,
  });
  const routes = captureRoutes(deps);
  const send = (conversationId, messageId, extra = {}, principal = AS_HOME) => invokeRoute(routes, 'POST', '/api/message', {
    body: {
      clientId: 'client-step-1',
      conversationId,
      text: 'work on build',
      messageId,
      model: MODEL,
      relayMode: 'agent',
      ...(principal?.kind === 'peer' ? { origin: { relayId: HOME.relayId, relayName: HOME.name, conversationId: 'conv-home-1', hops: 1 } } : {}),
      ...extra,
    },
    principal,
  });
  const linkOf = (conversationId) => readProjectRef(db.prepare('SELECT project_ref_json FROM conversations WHERE id = ?').get(conversationId)?.project_ref_json);
  const stored = (messageId) => ({
    message: db.prepare('SELECT COUNT(*) AS n FROM messages WHERE id = ?').get(messageId).n,
    queue: db.prepare('SELECT COUNT(*) AS n FROM queue WHERE id = ?').get(messageId).n,
  });
  return { db, send, linkOf, stored };
}

const sameLink = (actual, expected) => assert.deepEqual(
  actual && { homeRelayId: actual.homeRelayId, projectId: actual.projectId, sliceId: actual.sliceId },
  expected,
);

test('the relay that runs the pipeline moves its step session\'s link to the step it sends, and that turn books under it', async () => {
  const fx = boot();
  const answer = await fx.send(STEP_SESSION, 'msg-test-1', { stepLink: stepLink(TEST) });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(fx.stored('msg-test-1'), { message: 1, queue: 1 });
  sameLink(fx.linkOf(STEP_SESSION), TEST);
  sameLink(stepTurnLinks(fx.db).of(STEP_SESSION, 'msg-test-1'), TEST);
});

test('a step link naming another project, slice or home is refused before anything is queued, and the session keeps its link', async () => {
  const fx = boot();
  const forged = [
    ['another project', stepLink(TEST, { projectId: 'prj_other' }), /another project than its run/],
    ['another slice', stepLink(TEST, { sliceId: 'slc_other' }), /another slice than its run/],
    ['a home that is not the caller', { ref: { ...TEST, homeRelayId: OTHER.relayId }, step: stepOf(TEST) }, /names another relay/],
    ['no link', { step: stepOf(TEST) }, /is not a link/],
    ['no step', { ref: TEST }, /is not a link/],
  ];
  for (const [what, link, message] of forged) {
    const messageId = `msg-${what.replace(/\W+/g, '-')}`;
    const answer = await fx.send(STEP_SESSION, messageId, { stepLink: link });
    assert.equal(answer.status, 403, `${what}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.code, STEP_LINK_REFUSED, what);
    assert.match(answer.body.error, message, what);
    assert.match(answer.body.error, /Nothing was sent\./, what);
    assert.deepEqual(fx.stored(messageId), { message: 0, queue: 0 }, what);
  }
  sameLink(fx.linkOf(STEP_SESSION), BUILD);
});

test('a step link on a session the caller\'s pipeline did not make here is not taken: the prompt goes in, the session keeps its link', async () => {
  const fx = boot();
  // This relay's own session: no pipeline made it.
  const own = await fx.send(OTHER_SESSION, 'msg-own-1', { stepLink: stepLink(TEST) });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.deepEqual(fx.stored('msg-own-1'), { message: 1, queue: 1 });
  sameLink(fx.linkOf(OTHER_SESSION), { homeRelayId: 'relay-id-self', projectId: 'prj_own', sliceId: 'slc_own' });
  assert.equal(stepTurnLinks(fx.db).of(OTHER_SESSION, 'msg-own-1'), null);
  // The step session, from a step of another pipeline of the same relay.
  const other = await fx.send(STEP_SESSION, 'msg-other-pipeline', { stepLink: stepLink(TEST, { pipelineId: 'pl_other' }) });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  sameLink(fx.linkOf(STEP_SESSION), BUILD);
  // Another pairing naming its own project: the session HOME's pipeline made is not its.
  const foreign = { homeRelayId: OTHER.relayId, projectId: 'prj_alpha', sliceId: 'slc_test' };
  const third = await fx.send(STEP_SESSION, 'msg-other-relay', { stepLink: { ref: foreign, step: stepOf(foreign) } }, AS_OTHER);
  assert.equal(third.status, 200, JSON.stringify(third.body));
  sameLink(fx.linkOf(STEP_SESSION), BUILD);
});

test('a step link in the owner\'s own prompt is no link: the prompt goes in, the session keeps its link', async () => {
  const fx = boot();
  const answer = await fx.send(STEP_SESSION, 'msg-owner-1', { stepLink: stepLink(TEST, { sliceId: 'slc_other' }) }, OWNER_PRINCIPAL);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(fx.stored('msg-owner-1'), { message: 1, queue: 1 });
  sameLink(fx.linkOf(STEP_SESSION), BUILD);
});
