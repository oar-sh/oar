import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

import {
  makeRouteDeps as baseRouteDeps,
  captureRoutes,
  invokeRoute,
} from './messages-routes-test-harness.mjs';
import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { createTokenUsageService } from '../services/token-usage-service.mjs';
import { normalizeTurnTokenUsageReport } from '../../shared/turn-token-usage.mjs';
import { CLI_AGENT_PRINCIPAL, agentPrincipal, peerPrincipal } from '../services/relay-principal-test-harness.mjs';
import { CODEX_BILLING_CODES, codexBillingSwitchOf } from '../services/codex-billing-switch-service.mjs';
import {
  codexBillingMaySwitch,
  codexBillingSendRefusal,
  ensureCodexBillingSwitch,
  handleCodexBillingSwitch,
  isCodexBillingChat,
} from '../services/codex-billing-switch-wiring.mjs';
import { tagPrincipal } from '../services/relay-principal.mjs';

// A Codex chat's billing switch on POST /api/conversation/:id/billing, against
// the REAL routes, the REAL schema and the real switch service as the routes
// build it. The worker's stop, launch and resume are stand-ins.

const CONV = 'conv-codex-billing-1';
const OTHER = 'conv-codex-billing-2';
const PLAN = 'codex-plan';
const KEY = 'openai-codex';
const MODEL = 'gpt-6.2-sol';
const THREAD = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0005';
const NOW = '2026-11-02T10:00:00.000Z';
const FAKE_KEY = 'made-up-placeholder-not-a-key';

function boot({
  provider = PLAN,
  model = MODEL,
  thread = THREAD,
  planReady = { enabled: true },
  keySettings = {},
  capUsd = null,
  worker = null,
  resume = 'ok',
  copy = null,
  withProvider = true,
} = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  for (const id of [CONV, OTHER]) {
    db.prepare(`
      INSERT INTO conversations (id, title, sdk_session_id, status, created_at, updated_at)
      VALUES (?, 'Billing', ?, 'active', ?, ?)
    `).run(id, id, NOW, NOW);
    db.prepare(`
      INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, strategy, runtime_key, model, provider_type, provider_model, grok_native_session_id, status, created_at, last_used_at)
      VALUES (?, ?, ?, 'isolated', ?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(`rs-${id}`, id, id, `key-${id}`, model, provider, model, thread || null, NOW, NOW);
  }
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db), ...createQuestionRepository(db) };
  const emitted = [];
  const calls = [];
  const copies = [];
  const state = { resume, hold: null };
  const tokenUsageService = createTokenUsageService({ db, now: () => Date.parse(NOW), timeZone: 'UTC', logger: { warn() {} } });
  const openAISettings = { configured: true, enabled: true, codexEnabled: true, apiKey: FAKE_KEY, models: [MODEL], monthlyCapUsd: capUsd, ...keySettings };
  const openAICodexProvider = withProvider ? {
    plan: { bootstrapSettings: () => ({ models: [MODEL], availableModels: [MODEL], ...planReady }), effortsForModel: () => ['none'], defaultEffort: () => 'none' },
    selection: () => ({ enabled: true, availableModels: [MODEL, 'gpt-6.2-luna'], enabledModels: [MODEL] }),
    copyThreadRollout: (args) => {
      if (copy) return copy(args);
      const record = { ...args, removed: false };
      copies.push(record);
      return { copied: true, remove: () => { record.removed = true; return true; } };
    },
  } : null;
  const deps = baseRouteDeps({
    db,
    stmts,
    io: {
      emit: (event, payload) => emitted.push({ event, payload }),
      volatile: { emit: (event, payload) => emitted.push({ event, payload, volatile: true }) },
    },
    uuidv4: () => crypto.randomUUID(),
    ts: () => new Date().toISOString(),
    MAX_UPLOAD_ATTACHMENTS: 4,
    ensureSessionId: () => 'client-1',
    DEFAULT_RELAY_MODE: 'agent',
    configuredConversationSessionMode: 'isolated',
    collectReferenceAttachmentsFromText: () => ({ attachments: [], skipped: 0 }),
    attachmentSummary: () => '',
    linkUploadReferences: () => {},
    maybeApplyWorkspaceRootFromMessage: () => ({ attempted: false, changed: false }),
    ensureRuntimeSessionBinding: (conversationId) => stmts.getRuntimeSessionByConversation.get(conversationId) || null,
    resolveRequestedReasoningEffort: (_model, effort) => ({ ok: true, effort: effort || null, supported: ['none'] }),
    workspaceRootPayload: () => ({}),
    queueCounts: () => ({ pendingCount: 0, processingCount: 0 }),
    emitToClientsExceptSessionId: (event, payload) => emitted.push({ event, payload }),
    runtimeState: {},
    relayActivityForResponse: () => [],
    relayActivityForQueueMessage: () => [],
    relayThoughtsForResponse: () => [],
    relayThoughtsForQueueMessage: () => [],
    sanitizeActivityText: (value) => String(value || ''),
    hydrateAttachment: (attachment) => attachment,
    parseAttachments: () => [],
    inFlightStateForConversation: () => null,
    remoteRelayInbound: { inboundEnabled: () => true },
    tokenUsageService,
    getModelBridgeSettings: (kind) => (kind === 'openai-api' ? openAISettings : null),
    openAICodexProvider,
    sessionWorkerRegistry: { getWorker: () => (state.hold ? { steering: { releasable: false, releaseHold: state.hold } } : worker) },
    // The worker's stop and launch without processes.
    workerReplacement: {
      stopWorker: async (sid) => { calls.push(`stop ${sid}`); return { ok: true }; },
      launchWorker: async (sid) => {
        const kind = stmts.getRuntimeSessionByConversation.get(sid).provider_type;
        calls.push(`launch ${sid} as ${kind}`);
        const service = codexBillingSwitchOf(stmts);
        const wanted = service.resumeCheckFor(sid);
        if (!wanted) return { ok: true };
        if (typeof state.duringSwitch === 'function') await state.duringSwitch();
        service.settleResumeCheck(sid, { ok: state.resume === 'ok', threadId: wanted.threadId, code: 'openai-codex.thread' });
        return { ok: true };
      },
    },
    resumeTimeoutMs: 2000,
  });
  const routes = captureRoutes(deps);
  const billing = (body, { id = CONV, principal } = {}) => invokeRoute(routes, 'POST', '/api/conversation/:id/billing', { body, params: { id }, principal });
  const send = (extra = {}, options = {}) => invokeRoute(routes, 'POST', '/api/message', {
    body: { clientId: 'client-1', conversationId: CONV, text: `hello ${crypto.randomUUID()}`, model: MODEL, relayMode: 'agent', ...extra },
    ...options,
  });
  const runtime = (id = CONV) => db.prepare(`SELECT * FROM runtime_sessions WHERE conversation_id = ?`).get(id);
  const queueRows = () => db.prepare(`SELECT id, provider, status FROM queue ORDER BY timestamp, rowid`).all();
  const spend = (costUsd) => tokenUsageService.recordTurn({
    conversationId: OTHER,
    provider: KEY,
    report: normalizeTurnTokenUsageReport({ conversationId: OTHER, turnId: `t-${crypto.randomUUID()}`, runId: 'r', models: [{ model: MODEL, inputTokens: 10, outputTokens: 1, costUsd, costSource: 'oar-bridge-table', costUnknown: false }] }).report,
  });
  return { db, stmts, deps, routes, emitted, calls, copies, state, billing, send, runtime, queueRows, spend };
}

test('the routes build the switch once and keep it for the relay', () => {
  const app = boot();
  const service = codexBillingSwitchOf(app.stmts);
  assert.ok(service, 'registered when the message routes are');
  assert.equal(ensureCodexBillingSwitch(app.deps), service);
  assert.equal(ensureCodexBillingSwitch({ stmts: app.stmts }), service);
  assert.equal(ensureCodexBillingSwitch({}), null, 'nothing to build from');
  assert.equal(isCodexBillingChat(app.stmts, CONV), true);
  assert.equal(isCodexBillingChat(app.stmts, 'conv-none'), false);
  assert.equal(codexBillingSendRefusal(app.stmts, CONV), null);
});

test('plan → key and key → plan on the route: the provider moves, the queued rows with it, the state is answered', async () => {
  for (const [from, to] of [[PLAN, KEY], [KEY, PLAN]]) {
    const app = boot({ provider: from });
    // Two rows wait: one as a send leaves it (no stamp: it runs on the chat's
    // billing), one that carries the old billing's stamp.
    assert.equal((await app.send()).status, 200);
    assert.equal((await app.send()).status, 200);
    app.stmts.setQueueProvider.run(from, app.queueRows()[1].id);
    assert.deepEqual(app.queueRows().map((row) => row.provider), [null, from]);
    const { status, body } = await app.billing({ to });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(Object.keys(body).sort(), ['billing', 'changed', 'conversationId', 'ok', 'provider', 'released']);
    assert.equal(body.ok, true);
    assert.equal(body.changed, true);
    assert.equal(body.provider, to);
    assert.equal(body.conversationId, CONV);
    assert.equal(body.billing.provider, to);
    assert.deepEqual(body.billing.ready, { [PLAN]: true, [KEY]: true });
    assert.equal(body.billing.pending, null);
    assert.equal(body.billing.switchable.to, from);
    assert.equal(body.billing.switchable.allowed, true);
    assert.equal(app.runtime().provider_type, to);
    assert.equal(app.runtime().billing_switched_by, 'user');
    assert.equal(app.runtime().grok_native_session_id, THREAD);
    assert.deepEqual(app.queueRows().map((row) => row.provider), [to, to]);
    assert.deepEqual(app.copies.map(({ conversationId, threadId, from: a, to: b, removed }) => [conversationId, threadId, a, b, removed]), [[CONV, THREAD, from, to, false]]);
    assert.deepEqual(app.calls, [`stop ${CONV}`, `launch ${CONV} as ${to}`]);
    assert.ok(app.emitted.some((entry) => entry.event === 'conversation_billing' && entry.payload.conversationId === CONV && entry.payload.billing.provider === to));
    // The other chat is untouched.
    assert.equal(app.runtime(OTHER).provider_type, from);
    // The next send is the new billing's; `provider` works as `to`; the same billing again changes nothing.
    assert.equal((await app.send()).status, 200);
    assert.equal(app.queueRows().at(-1).provider, null, 'no stamp: the row runs on the chat\'s billing');
    assert.equal(app.runtime().provider_type, to);
    const again = await app.billing({ provider: to });
    assert.equal(again.status, 200);
    assert.equal(again.body.changed, false);
    assert.equal(app.calls.length, 2);
  }
});

test('only the owner switches: an agent token gets 403 CODEX_BILLING_OWNER_ONLY for its own session, and is refused for any other', async () => {
  const app = boot();
  // The session's own token: admitted to its session by the route's general check, then refused by the switch's own rule.
  const own = await app.billing({ to: KEY }, { principal: agentPrincipal(CONV) });
  assert.equal(own.status, 403);
  assert.equal(own.body.code, CODEX_BILLING_CODES.ownerOnly);
  assert.equal(own.body.code, 'CODEX_BILLING_OWNER_ONLY');
  assert.match(own.body.error, /Only the relay's owner/);
  // The same with `by` and a message, as the tool's send would post it.
  const withMessage = await app.billing({ to: KEY, by: 'agent', message: { clientId: 'agent-1', text: 'go on', model: MODEL } }, { principal: agentPrincipal(CONV) });
  assert.equal(withMessage.status, 403);
  assert.equal(withMessage.body.code, 'CODEX_BILLING_OWNER_ONLY');
  // Another session's token and the cli token: refused, by whichever check comes first.
  for (const principal of [agentPrincipal(OTHER), CLI_AGENT_PRINCIPAL, agentPrincipal('conv-unknown')]) {
    const answer = await app.billing({ to: KEY }, { principal });
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
  }
  // A paired relay and a request without any sign-in: not the owner either.
  assert.equal((await app.billing({ to: KEY }, { principal: peerPrincipal({ id: 'peer-1', relayId: 'relay-a', name: 'relay A', url: 'https://relay-a.example.com' }) })).body.code, 'CODEX_BILLING_OWNER_ONLY');
  assert.equal((await app.billing({ to: KEY }, { principal: null })).body.code, 'CODEX_BILLING_OWNER_ONLY');
  assert.equal(app.runtime().provider_type, PLAN);
  assert.deepEqual(app.calls, []);
  assert.deepEqual(app.copies, []);
  assert.deepEqual(app.queueRows(), []);
  // The rule itself.
  assert.equal(codexBillingMaySwitch(tagPrincipal({}, { kind: 'owner' })), true);
  assert.equal(codexBillingMaySwitch(tagPrincipal({}, { kind: 'browser' })), true);
  assert.equal(codexBillingMaySwitch(tagPrincipal({}, agentPrincipal(CONV))), false);
  assert.equal(codexBillingMaySwitch({}), false);
});

test('a switch takes no message and needs one of the two billings', async () => {
  const app = boot();
  const withMessage = await app.billing({ to: KEY, message: { text: 'x' } });
  assert.equal(withMessage.status, 400);
  assert.equal(withMessage.body.code, CODEX_BILLING_CODES.invalid);
  assert.match(withMessage.body.error, /Switch first, then send/);
  for (const to of ['', 'claude', 'claude-api', 'openai-api', 'openai']) {
    const answer = await app.billing({ to });
    assert.equal(answer.status, 400, to);
    assert.equal(answer.body.code, CODEX_BILLING_CODES.invalid);
  }
  assert.equal(app.runtime().provider_type, PLAN);
  assert.deepEqual(app.queueRows(), []);
});

test('each refusal on the route: its own code and what to do, the chat as it was', async () => {
  const cases = [
    { name: 'a turn runs', options: { worker: { status: 'processing' } }, to: KEY, code: 'CODEX_BILLING_TURN_RUNNING', text: /stop it first/ },
    { name: 'a steer is held', options: { worker: { steering: { releasable: false, releaseHold: 'turn' } } }, to: KEY, code: 'CODEX_BILLING_TURN_RUNNING', text: /A turn runs/ },
    { name: 'a background command runs', options: { worker: { steering: { releasable: false, releaseHold: 'background', backgroundTaskCount: 1 } } }, to: KEY, code: 'CODEX_BILLING_BACKGROUND_RUNNING', text: /background command/ },
    { name: 'not signed in', options: { provider: KEY, planReady: { enabled: false, code: 'codex-plan.signed_out', refusal: 'Sign in to Codex in Settings → Providers → Codex.' } }, to: PLAN, code: 'CODEX_BILLING_PLAN_NOT_READY', text: /Sign in to Codex/, reasonCode: 'codex-plan.signed_out' },
    { name: 'no key', options: { keySettings: { configured: false } }, to: KEY, code: 'CODEX_BILLING_KEY_NOT_READY', text: /Set the API key/, reasonCode: 'openai-codex.key_missing' },
    { name: 'the key switched off', options: { keySettings: { enabled: false, codexEnabled: false } }, to: KEY, code: 'CODEX_BILLING_KEY_NOT_READY', text: /switched off/ },
    { name: 'a model the key has not', options: { model: 'gpt-plan-only' }, to: KEY, code: 'CODEX_BILLING_MODEL_UNAVAILABLE', text: /gpt-plan-only is not among the models of the API key/, model: 'gpt-plan-only' },
  ];
  for (const { name, options, to, code, text, reasonCode, model } of cases) {
    const app = boot(options);
    const from = app.runtime().provider_type;
    const { status, body } = await app.billing({ to });
    assert.equal(status, 409, name);
    assert.equal(body.ok, false, name);
    assert.equal(body.code, code, name);
    assert.match(body.error, text, name);
    assert.equal(body.conversationId, CONV);
    if (reasonCode) assert.equal(body.reasonCode, reasonCode, name);
    if (model) assert.equal(body.model, model, name);
    assert.equal(app.runtime().provider_type, from, name);
    assert.equal(app.runtime().billing_switched_at, null, name);
    assert.deepEqual(app.calls, [], name);
    assert.deepEqual(app.copies, [], name);
  }
});

test('an archived chat is refused with its own code', async () => {
  const app = boot();
  app.db.prepare(`UPDATE conversations SET archived = 1 WHERE id = ?`).run(CONV);
  const { status, body } = await app.billing({ to: KEY });
  assert.equal(status, 409);
  assert.equal(body.code, 'CODEX_BILLING_ARCHIVED');
  assert.match(body.error, /Restore it/);
  assert.equal(app.runtime().provider_type, PLAN);
});

test('the spend cap counts only on the way to the key', async () => {
  const toKey = boot({ capUsd: 5 });
  toKey.spend(5.5);
  const refused = await toKey.billing({ to: KEY });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'CODEX_BILLING_CAP_REACHED');
  assert.match(refused.body.error, /Raise the cap there, or stay on the ChatGPT plan/);
  assert.equal(toKey.runtime().provider_type, PLAN);
  // Away from the key at the same cap: through.
  const toPlan = boot({ provider: KEY, capUsd: 5 });
  toPlan.spend(5.5);
  assert.equal((await toPlan.billing({ to: PLAN })).status, 200);
  assert.equal(toPlan.runtime().provider_type, PLAN);
  // Below the cap: through.
  const below = boot({ capUsd: 5 });
  below.spend(1);
  assert.equal((await below.billing({ to: KEY })).status, 200);
});

test('a step that fails leaves the chat on its old billing: the copy, the resume', async () => {
  const noCopy = boot({ copy: () => { throw Object.assign(new Error('no rollout /home/dev/secret'), { code: 'CODEX_ROLLOUT_MISSING' }); } });
  const first = await noCopy.billing({ to: KEY });
  assert.equal(first.status, 409);
  assert.equal(first.body.code, 'CODEX_BILLING_COPY_FAILED');
  assert.equal(first.body.reasonCode, 'CODEX_ROLLOUT_MISSING');
  assert.equal(JSON.stringify(first.body).includes('/home/dev/secret'), false);
  assert.equal(noCopy.runtime().provider_type, PLAN);
  assert.deepEqual(noCopy.calls, [], 'the worker is not stopped for a copy that failed');

  for (const [from, to] of [[PLAN, KEY], [KEY, PLAN]]) {
    const app = boot({ provider: from, resume: 'failed' });
    await app.send();
    await app.send();
    app.stmts.setQueueProvider.run(from, app.queueRows()[1].id);
    const { status, body } = await app.billing({ to });
    assert.equal(status, 502);
    assert.equal(body.code, 'CODEX_BILLING_RESUME_FAILED');
    assert.equal(body.reasonCode, 'openai-codex.thread');
    assert.match(body.error, /It stays on the/);
    assert.equal(app.runtime().provider_type, from);
    assert.equal(app.runtime().billing_switched_at, null);
    assert.deepEqual(app.queueRows().map((row) => row.provider), [null, from], 'each row has the stamp it had');
    assert.deepEqual(app.copies.map((copy) => copy.removed), [true]);
    assert.deepEqual(app.calls, [`stop ${CONV}`, `launch ${CONV} as ${to}`, `stop ${CONV}`, `launch ${CONV} as ${from}`]);
    assert.equal(app.emitted.some((entry) => entry.event === 'conversation_billing'), false, 'no page hears of a switch that did not hold');
    // Usable as before: a send is queued on the old billing, and the switch can be tried again.
    assert.equal((await app.send()).status, 200);
    assert.equal(app.queueRows().at(-1).provider, null);
    assert.equal(app.runtime().provider_type, from);
    app.state.resume = 'ok';
    assert.equal((await app.billing({ to })).status, 200);
    assert.equal(app.runtime().provider_type, to);
  }
});

test('while the switch is on its way: a send is refused and nothing is queued, a second switch is refused, the state says so', async () => {
  const app = boot();
  const seen = {};
  app.state.duringSwitch = async () => {
    seen.send = await app.send();
    seen.second = await app.billing({ to: PLAN });
    seen.refusal = codexBillingSendRefusal(app.stmts, CONV);
    seen.state = codexBillingSwitchOf(app.stmts).billingState(CONV);
    seen.other = await app.send({ conversationId: OTHER });
  };
  const { status } = await app.billing({ to: KEY });
  assert.equal(status, 200);
  assert.equal(seen.send.status, 409);
  assert.equal(seen.send.body.code, 'CODEX_BILLING_SWITCHING');
  assert.match(seen.send.body.error, /Send again when it is done/);
  assert.deepEqual(seen.refusal, { ok: false, code: 'CODEX_BILLING_SWITCHING', error: 'This chat\'s billing is switching. Send again when it is done.', conversationId: CONV });
  assert.equal(seen.second.status, 409);
  assert.equal(seen.second.body.code, 'CODEX_BILLING_SWITCHING');
  assert.deepEqual(seen.state.pending, { to: KEY, swapping: true });
  assert.equal(seen.other.status, 200, 'another chat sends as ever');
  assert.equal(app.queueRows().length, 1, 'only the other chat\'s row');
  // Done: sends go through again.
  assert.equal((await app.send()).status, 200);
  assert.equal(codexBillingSendRefusal(app.stmts, CONV), null);
});

test('a chat that is no Codex one keeps the other switch\'s answer; an unknown one is not found', async () => {
  const app = boot({ provider: 'deepseek', model: 'deepseek-flash' });
  const answer = await app.billing({ to: KEY });
  assert.equal(answer.status, 501, 'no Claude switch on this relay, and the chat is not Codex\'s');
  assert.equal(answer.body.code, 'CLAUDE_BILLING_UNAVAILABLE');
  assert.equal(app.runtime().provider_type, 'deepseek');
});

test('the handler without a service: 501, after the owner check', async () => {
  const answer = { status: 200, body: null };
  const res = { status(code) { answer.status = code; return res; }, json(body) { answer.body = body; return res; } };
  await handleCodexBillingSwitch(tagPrincipal({ body: { to: KEY } }, { kind: 'owner' }), res, { service: null, conversationId: CONV });
  assert.equal(answer.status, 501);
  assert.equal(answer.body.code, 'CODEX_BILLING_UNAVAILABLE');
  await handleCodexBillingSwitch(tagPrincipal({ body: { to: KEY } }, agentPrincipal(CONV)), res, { service: null, conversationId: CONV });
  assert.equal(answer.status, 403);
});

test('nothing of the key travels in an answer or an event', async () => {
  const app = boot();
  const ok = await app.billing({ to: KEY });
  const back = await app.billing({ to: PLAN });
  const said = JSON.stringify({ ok, back, emitted: app.emitted });
  assert.equal(said.includes(FAKE_KEY), false);
});
