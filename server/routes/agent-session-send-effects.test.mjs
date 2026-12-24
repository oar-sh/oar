import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

import { makeRouteDeps, captureRoutes, invokeRoute } from './messages-routes-test-harness.mjs';
import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { CLI_AGENT_PRINCIPAL, agentPrincipal } from '../services/relay-principal-test-harness.mjs';
import { setAgentSessionRefusalLogger } from '../services/agent-session-reach.mjs';
import { writeConversationTools } from '../services/session-tools-service.mjs';
import { parseCdCommandTarget } from '../workspace-root.mjs';
import { AUTH_ERROR_CODES } from '../../shared/relay-route-policy.mjs';

// What a send changes besides the message: a "cd …" text moves the session's
// folder, and a send from a page that showed the other billing keeps its
// text in the session's draft. An agent token's own send does either only in
// its own session or one it started (agent-session-reach.mjs); the person's
// send does both anywhere. The cd wiring mirrors server-runtime.mjs.
// An agent token's own send is refused before either by default
// (agent-direct-send.test.mjs); here the three rules that would let it through
// are on, and the agent's session has relay_tool off, so these checks are reached.
// Titles, ids and folders are fictional.

const MODEL = 'claude-sonnet-5-5';
const NOW = '2026-12-01T09:00:00.000Z';
const WHEEL = 'conv-wheel';
const SLIP = 'conv-slip';
const KILN = 'conv-kiln';
const START = '/srv/studio';
const MOVED = '/srv/glaze-room';
const OPEN_RULES = Object.freeze({ whileRelayToolOff: true, cliToken: true, ownSession: true });
const LOCAL_ORIGIN = (conversationId) => JSON.stringify({ relayId: 'relay-id-self', relayName: 'studio', conversationId, hops: 0, local: true });

function boot({ references = [] } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  // The agent's own chat, one it started here, and one it has nothing to do with.
  for (const [id, origin] of [[WHEEL, null], [SLIP, LOCAL_ORIGIN(WHEEL)], [KILN, null]]) {
    db.prepare(`
      INSERT INTO conversations (id, title, sdk_session_id, status, archived, origin_json, created_at, updated_at, configured_workspace_root_path)
      VALUES (?, ?, ?, 'active', 0, ?, ?, ?, ?)
    `).run(id, `Chat ${id}`, `sdk-${id}`, origin, NOW, NOW, START);
    db.prepare(`
      INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, strategy, runtime_key, model, provider_type, provider_model, status, created_at, last_used_at)
      VALUES (?, ?, ?, 'isolated', ?, ?, 'claude', ?, 'active', ?, ?)
    `).run(`rs-${id}`, id, `sdk-${id}`, `key-${id}`, MODEL, MODEL, NOW, NOW);
  }
  writeConversationTools(db, WHEEL, { relay_tool: false });
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db), ...createQuestionRepository(db) };
  const emitted = [];
  const emit = (event, payload) => emitted.push({ event, payload });
  const claudeSettings = { enabled: true, model: MODEL, models: [MODEL], availableModels: [MODEL], effortsByModel: {} };
  const deps = makeRouteDeps({
    db,
    stmts,
    io: { emit, volatile: { emit } },
    uuidv4: () => crypto.randomUUID(),
    ts: () => new Date().toISOString(),
    MAX_UPLOAD_ATTACHMENTS: 4,
    ensureSessionId: () => 'client-1',
    DEFAULT_RELAY_MODE: 'agent',
    configuredConversationSessionMode: 'isolated',
    collectReferenceAttachmentsFromText: () => ({ attachments: references, skipped: 0 }),
    attachmentSummary: () => '',
    linkUploadReferences: () => {},
    maybeApplyWorkspaceRootFromMessage: (text, base) => {
      const target = parseCdCommandTarget(text);
      if (!target) return { attempted: false, changed: false };
      return { attempted: true, changed: target !== (base || START), target, resolvedPath: target, rootPath: target, rootName: 'glaze-room', error: null };
    },
    updateConversationConfiguredWorkspaceRoot: ({ conversationId, rootPath }) => {
      stmts.updateConvConfiguredWorkspaceRoot.run(rootPath, new Date().toISOString(), conversationId);
      return { ok: true, state: { configuredWorkspaceRootPath: rootPath } };
    },
    ensureRuntimeSessionBinding: (conversationId) => stmts.getRuntimeSessionByConversation.get(conversationId) || null,
    getClaudeProviderSettings: () => claudeSettings,
    getClaudeApiProviderSettings: () => claudeSettings,
    resolveRequestedReasoningEffort: (_model, effort) => ({ ok: true, effort: effort || null, supported: ['none'] }),
    workspaceRootPayload: () => ({}),
    queueCounts: () => ({ pendingCount: 0, processingCount: 0 }),
    emitToClientsExceptSessionId: emit,
    claudeCloudSessionService: { unarchiveSessionInBackground: () => false },
    sendWorkerControl: () => true,
    runtimeState: {},
    remoteRelayInbound: { inboundEnabled: () => true },
    agentDirectSendRules: OPEN_RULES,
  });
  const routes = captureRoutes(deps);
  const send = (conversationId, body, principal) => invokeRoute(routes, 'POST', '/api/message', {
    principal,
    // As Express sets them: the refusal's log line names the route.
    prepare: (req) => Object.assign(req, { method: 'POST', route: { path: '/api/message' } }),
    body: { clientId: 'client-1', conversationId, model: MODEL, relayMode: 'agent', ...body },
  });
  const row = (id) => db.prepare('SELECT configured_workspace_root_path AS folder, draft_text AS draft FROM conversations WHERE id = ?').get(id);
  const messages = (id) => db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?').get(id).n;
  return { emitted, send, row, messages };
}

function captureRefusalLines() {
  const lines = [];
  const before = setAgentSessionRefusalLogger({ warn: (line) => lines.push(line) });
  return { lines, restore: () => setAgentSessionRefusalLogger(before) };
}

for (const [who, principal, label] of [
  ['the agent of another session', agentPrincipal(WHEEL), 'agent:conv-whe'],
  ['the cli token', CLI_AGENT_PRINCIPAL, 'agent:cli'],
]) {
  test(`a "cd" sent by ${who} to a session that is not its own: 403, the folder stays, nothing is stored, one log line`, async () => {
    const fx = boot();
    const log = captureRefusalLines();
    try {
      const answer = await fx.send(KILN, { text: `cd ${MOVED}` }, principal);
      assert.equal(answer.status, 403, JSON.stringify(answer.body));
      assert.equal(answer.body.code, AUTH_ERROR_CODES.relayToolRequired);
      assert.match(answer.body.error, /update_session/);
      assert.equal(fx.row(KILN).folder, START);
      assert.equal(fx.messages(KILN), 0);
      assert.equal(fx.emitted.length, 0);
      assert.equal(log.lines.length, 1);
      assert.match(log.lines[0], /^\[auth\] agent session write refused: POST \/api\/message \(/);
      assert.ok(log.lines[0].includes(label), log.lines[0]);
      // Once a minute per route, as the policy refusals.
      await fx.send(KILN, { text: `cd ${MOVED}` }, principal);
      assert.equal(log.lines.length, 1);
    } finally {
      log.restore();
    }
  });
}

for (const [who, id, principal] of [
  ['an agent in its own session', WHEEL, agentPrincipal(WHEEL)],
  ['an agent in a session it started', SLIP, agentPrincipal(WHEEL)],
  ['the person', KILN, undefined],
]) {
  test(`a "cd" sent by ${who} moves the folder`, async () => {
    const fx = boot();
    const answer = await fx.send(id, { text: `cd ${MOVED}` }, principal);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(fx.row(id).folder, MOVED);
  });
}

test('a send of another session\'s agent from the other billing: 409, and that session\'s draft is not touched', async () => {
  const fx = boot();
  const answer = await fx.send(KILN, { text: 'Trim the foot ring', billing: 'claude-api' }, agentPrincipal(WHEEL));
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.code, 'CLAUDE_BILLING_CHANGED');
  assert.equal(answer.body.keptInDraft, false);
  assert.equal(fx.row(KILN).draft, null);
  assert.equal(fx.emitted.filter((entry) => entry.event === 'conversation_draft_updated').length, 0);
  assert.equal(fx.messages(KILN), 0);
});

for (const [who, id, principal] of [
  ['an agent in its own session', WHEEL, agentPrincipal(WHEEL)],
  ['an agent in a session it started', SLIP, agentPrincipal(WHEEL)],
  ['the person', KILN, undefined],
]) {
  test(`a send by ${who} from the other billing keeps its text in the draft`, async () => {
    const fx = boot();
    const answer = await fx.send(id, { text: 'Trim the foot ring', billing: 'claude-api' }, principal);
    assert.equal(answer.status, 409, JSON.stringify(answer.body));
    assert.equal(answer.body.keptInDraft, true);
    assert.equal(fx.row(id).draft, 'Trim the foot ring');
  });
}

test('a send of attachments alone from the other billing: 409, and it says nothing was kept', async () => {
  const fx = boot({ references: [{ id: 'up-vase', name: 'vase.png', type: 'image/png', sha256: 'b'.repeat(64) }] });
  const answer = await fx.send(KILN, { text: '', billing: 'claude-api' }, undefined);
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  assert.equal(answer.body.code, 'CLAUDE_BILLING_CHANGED');
  assert.equal(answer.body.keptInDraft, false);
  assert.equal(fx.row(KILN).draft, null);
  assert.equal(fx.emitted.filter((entry) => entry.event === 'conversation_draft_updated').length, 0);
});
