import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createTokenUsageService } from '../services/token-usage-service.mjs';
import { captureRoutes, invokeRoute, makeRouteDeps } from './messages-routes-test-harness.mjs';
import { normalizeTurnTokenUsageReport } from '../../shared/turn-token-usage.mjs';
import { ROUTE_ACCESS, routePolicyFor } from '../../shared/relay-route-policy.mjs';

const ROUTE = '/api/turn-token-usage';

function setup({ conversations = {}, workers = {}, extraDeps = {} } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const tokenUsageService = createTokenUsageService({ db, now: () => Date.parse('2026-11-02T10:00:00.000Z'), timeZone: 'UTC', logger: { warn() {} } });
  const chats = {
    'conv-cursor': 'cursor',
    'conv-grok': 'grok',
    'conv-copilot': 'github',
    'conv-byok': 'openai',
    'conv-claude': 'claude',
    'conv-cloud': 'claude-cloud',
    'conv-ds': 'deepseek',
    'conv-image': 'openai-image',
    ...conversations,
  };
  const deleted = new Set();
  // Chats whose runtime binding is gone for a moment (a cache rebuild).
  const unbound = new Set();
  const deps = makeRouteDeps({
    tokenUsageService,
    ts: () => 'T',
    stmts: {
      getConv: { get: (id) => (chats[id] && !deleted.has(id) ? { id, status: 'active' } : null) },
      getRuntimeSessionByConversation: { get: (id) => (chats[id] && !unbound.has(id) ? { id: `rs-${id}`, provider_type: chats[id] } : null) },
    },
    sessionWorkerRegistry: { getWorker: (sid) => (workers[sid] ? { kind: workers[sid] } : null) },
    ...extraDeps,
  });
  const routes = captureRoutes(deps);
  const post = (body, headers = {}) => invokeRoute(routes, 'POST', ROUTE, { body, headers });
  const days = () => db.prepare(`SELECT * FROM token_usage_days ORDER BY provider, billing, model`).all().map((row) => ({ ...row }));
  const turns = () => db.prepare(`SELECT * FROM turn_token_usage ORDER BY turn_id, run_id, model`).all().map((row) => ({ ...row }));
  return { db, post, days, turns, deleted, unbound, tokenUsageService, chats, routes };
}

const models = [{ model: 'composer-2', inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 }];

test('books a turn once, however often it is posted', async () => {
  const { post, days } = setup();
  const body = { conversationId: 'conv-cursor', turnId: 'q-1', runId: 'r-1', models };
  const first = await post(body);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { ok: true, provider: 'cursor', billing: '', models: ['composer-2'] });
  await post(body);
  const [row] = days();
  assert.equal(row.input_tokens, 100);
  assert.equal(row.cache_write_tokens, null);
  assert.equal(row.turn_count, 1);
});

test('refuses a malformed report', async () => {
  const { post } = setup();
  assert.equal((await post({ turnId: 'q-1', models })).status, 400);
  assert.equal((await post({ conversationId: 'conv-cursor', models })).body.error, 'Missing turnId');
  assert.equal((await post({ conversationId: 'conv-cursor', turnId: 'q', models: [] })).body.error, 'Missing models');
  assert.equal((await post({ conversationId: 'conv-cursor', turnId: 'q', provider: 'openai', models })).body.error, 'Unknown provider');
});

test('a deleted or unknown chat takes no report', async () => {
  const { post, deleted, turns } = setup();
  assert.equal((await post({ conversationId: 'conv-nope', turnId: 'q-1', models })).status, 404);
  deleted.add('conv-cursor');
  const late = await post({ conversationId: 'conv-cursor', turnId: 'q-1', models });
  assert.equal(late.status, 404);
  assert.equal(turns().length, 0);
});

test('a chat without its runtime binding still books, as the stated provider', async () => {
  const { post, unbound, days } = setup();
  unbound.add('conv-cursor');
  const stated = await post({ conversationId: 'conv-cursor', turnId: 'q-1', provider: 'cursor', models });
  assert.equal(stated.status, 200);
  assert.equal(days()[0].provider, 'cursor');
  const unstated = await post({ conversationId: 'conv-cursor', turnId: 'q-2', models });
  assert.equal(unstated.status, 409);
});

test('a chat without token usage is refused', async () => {
  const { post } = setup();
  assert.equal((await post({ conversationId: 'conv-image', turnId: 'q-1', models })).status, 409);
});

test('the provider is the chat\'s, whatever the body says', async () => {
  const { post, days } = setup();
  const { body } = await post({ conversationId: 'conv-grok', turnId: 'q-1', provider: 'cursor', models: [{ model: 'grok-5', inputTokens: 1 }] });
  assert.equal(body.provider, 'grok');
  assert.equal(days()[0].provider, 'grok');
});

test('a Claude chat books as the posting worker\'s registered kind', async () => {
  const { post, days } = setup({ workers: { 'sid-api': 'claude-api' } });
  const api = await post(
    { conversationId: 'conv-claude', turnId: 'q-1', runId: 'r', provider: 'claude', models: [{ model: 'claude-opus-5-5', inputTokens: 5 }] },
    { 'x-relay-session-id': 'sid-api' },
  );
  assert.equal(api.body.provider, 'claude-api');
  // Without a registered worker the chat's billing wins over the report's.
  const stated = await post({ conversationId: 'conv-claude', turnId: 'q-2', runId: 'r', provider: 'claude-api', models: [{ model: 'claude-opus-5-5', inputTokens: 1 }] });
  assert.equal(stated.body.provider, 'claude');
  assert.deepEqual(days().map((row) => [row.provider, row.input_tokens]), [['claude', 1], ['claude-api', 5]]);
});

test('a binding exists and the report claims another provider: booked under the binding\'s', async () => {
  const { post, days, turns } = setup();
  for (const [conversationId, claimed, model] of [
    ['conv-cursor', 'grok', 'composer-2'],
    ['conv-ds', 'claude-api', 'deepseek-flash'],
    ['conv-copilot', 'claude-cloud', 'gpt-5.5'],
  ]) {
    const { status, body } = await post({ conversationId, turnId: `q-${conversationId}`, provider: claimed, models: [{ model, inputTokens: 1 }] });
    assert.equal(status, 200);
    assert.notEqual(body.provider, claimed);
  }
  assert.deepEqual(days().map((row) => row.provider), ['cursor', 'deepseek', 'github']);
  assert.deepEqual(turns().map((row) => row.provider).sort(), ['cursor', 'deepseek', 'github']);
});

test('Copilot: own-key reports are their own group; an OpenAI chat always is', async () => {
  const { post, days } = setup();
  await post({ conversationId: 'conv-copilot', turnId: 'q-1', models: [{ model: 'gpt-5.5', inputTokens: 3 }] });
  await post({ conversationId: 'conv-copilot', turnId: 'q-2', billing: 'byok-anthropic', models: [{ model: 'claude-sonnet-5-5', inputTokens: 4 }] });
  const byok = await post({ conversationId: 'conv-byok', turnId: 'q-3', models: [{ model: 'gpt-5.5', inputTokens: 9 }] });
  assert.deepEqual(byok.body, { ok: true, provider: 'github', billing: 'byok-openai', models: ['gpt-5.5'] });
  assert.deepEqual(days().map((row) => [row.provider, row.billing, row.model]), [
    ['github', '', 'gpt-5.5'],
    ['github', 'byok-anthropic', 'claude-sonnet-5-5'],
    ['github', 'byok-openai', 'gpt-5.5'],
  ]);
  assert.equal((await post({ conversationId: 'conv-copilot', turnId: 'q-4', billing: 'free', models })).status, 400);
});

test('Claude cloud posts session totals; others may not', async () => {
  const { post, turns } = setup();
  const totals = (turnId, inputTokens) => ({ conversationId: 'conv-cloud', turnId, nativeSessionId: 'cse-1', sessionTotals: [{ model: 'claude-opus-5-5', inputTokens }] });
  await post(totals('q-1', 100));
  await post(totals('q-2', 130));
  await post(totals('q-2', 130));
  assert.deepEqual(turns().map((row) => [row.turn_id, row.input_tokens]), [['q-1', 100], ['q-2', 30]]);
  const wrong = await post({ conversationId: 'conv-cursor', turnId: 'q-1', nativeSessionId: 'x', sessionTotals: models });
  assert.equal(wrong.status, 400);
});

test('both kinds of report file the turn under the session\'s project and slice', async () => {
  const { db, post } = setup();
  const ref = (sliceId) => JSON.stringify({ homeRelayId: 'relay-fixture-home', projectId: 'prj_walnut', sliceId, setAt: '2026-11-02T09:00:00.000Z' });
  const session = db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at, project_ref_json) VALUES (?, ?, 'T', 'T', ?)`);
  session.run('conv-cursor', 'cursor', ref('slc_parser'));
  session.run('conv-cloud', 'cloud', ref('slc_docs'));
  await post({ conversationId: 'conv-cursor', turnId: 'q-1', runId: 'r-1', models });
  await post({ conversationId: 'conv-cloud', turnId: 'q-2', nativeSessionId: 'cse-1', sessionTotals: [{ model: 'claude-opus-5-5', inputTokens: 70 }] });
  assert.deepEqual(db.prepare('SELECT turn_id, project_id, slice_id, provider, input_tokens FROM project_usage_turns ORDER BY turn_id').all().map((row) => Object.values(row)), [
    ['q-1', 'prj_walnut', 'slc_parser', 'cursor', 100],
    ['q-2', 'prj_walnut', 'slc_docs', 'claude-cloud', 70],
  ]);
});

test('without the service the route says so', async () => {
  const routes = captureRoutes(makeRouteDeps({ tokenUsageService: null }));
  const { status } = await invokeRoute(routes, 'POST', ROUTE, { body: { conversationId: 'c', turnId: 't', models } });
  assert.equal(status, 501);
});

test('spend cap route: the key\'s cap and the month over both OpenAI paths; 400 for a kind not on a bridge key; 503 when it cannot say', async () => {
  const CAP_ROUTE = '/api/turn-token-usage/spend-cap';
  const capRows = new Map([['openai-api', { enabled: true, monthlyCapUsd: 5 }]]);
  const capDeps = (overrides = {}) => {
    const db = new Database(':memory:');
    applySchema(db);
    const service = createTokenUsageService({ db, now: () => Date.parse('2026-11-02T10:00:00.000Z'), timeZone: 'UTC', logger: { warn() {} } });
    const deps = makeRouteDeps({ tokenUsageService: service, ts: () => 'T', getModelBridgeSettings: (kind) => capRows.get(kind) || null, ...overrides });
    return { service, routes: captureRoutes(deps) };
  };
  const { service, routes } = capDeps();
  for (const [provider, costUsd] of [['openai-codex', 3], ['openai-api', 2.5], ['cursor', 40]]) {
    service.recordTurn({ conversationId: `conv-${provider}`, provider, report: normalizeTurnTokenUsageReport({ conversationId: 'c', turnId: `t-${provider}`, runId: 'r', models: [{ model: 'm-1', inputTokens: 10, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0, costUsd, costSource: 'oar-bridge-table', costUnknown: false }] }).report });
  }
  const ask = (kind, r = routes) => invokeRoute(r, 'GET', CAP_ROUTE, { query: { kind } });
  assert.deepEqual((await ask('openai-codex')).body, { kind: 'openai-api', capUsd: 5, spentUsd: 5.5, month: '2026-11', reached: true });
  assert.deepEqual((await ask('openai-api')).body, (await ask('openai-codex')).body);
  for (const kind of ['', 'cursor', 'claude', 'openai']) assert.equal((await ask(kind)).status, 400, kind);
  capRows.set('openai-api', { enabled: true, monthlyCapUsd: null });
  assert.deepEqual((await ask('openai-codex')).body, { kind: 'openai-api', capUsd: null, spentUsd: null, month: null, reached: false });
  capRows.set('openai-api', { enabled: true, monthlyCapUsd: Number.NaN });
  assert.equal((await ask('openai-codex')).status, 503);
  capRows.set('openai-api', { enabled: true, monthlyCapUsd: 5 });
  assert.equal((await ask('openai-codex', capDeps({ tokenUsageService: null }).routes)).status, 503);
  const broken = capDeps({ getModelBridgeSettings: () => { throw new Error('db gone'); } });
  assert.equal((await ask('openai-codex', broken.routes)).status, 503);
});

test('spend cap policy: a worker agent token may read the cap state, no peer may; setting the cap stays with the person', () => {
  const read = routePolicyFor('GET', '/api/turn-token-usage/spend-cap');
  assert.equal(read.listed, true);
  assert.equal(read.agent, ROUTE_ACCESS.allow);
  assert.equal(read.peer, ROUTE_ACCESS.deny);
  assert.equal(routePolicyFor('POST', '/api/turn-token-usage/spend-cap').listed, false);
  assert.equal(routePolicyFor('POST', '/api/settings/openai-api').agent, ROUTE_ACCESS.deny);
});

test('a Codex chat books each turn under the billing of the worker that ran it: the plan before a switch, the key after it', async () => {
  const CAP_ROUTE = '/api/turn-token-usage/spend-cap';
  const { post, days, turns, chats, routes } = setup({
    conversations: { 'conv-codex': 'codex-plan' },
    workers: { 'sid-plan': 'codex-plan', 'sid-key': 'openai-codex' },
    extraDeps: { getModelBridgeSettings: (kind) => (kind === 'openai-api' ? { enabled: true, monthlyCapUsd: 5 } : null) },
  });
  const cap = async () => (await invokeRoute(routes, 'GET', CAP_ROUTE, { query: { kind: 'openai-codex' } })).body;
  // As the two modes' workers report: the plan without a cost, the key with one.
  const planModels = [{ model: 'gpt-6.2-sol', inputTokens: 1000, outputTokens: 100, costUsd: null, costSource: 'subscription' }];
  const keyModels = [{ model: 'gpt-6.2-sol', inputTokens: 2000, outputTokens: 200, costUsd: 1.25, costSource: 'oar-bridge-table', costUnknown: false }];

  // The turn before the switch, on the plan.
  const before = await post({ conversationId: 'conv-codex', turnId: 'q-before', runId: 'r', provider: 'codex-plan', models: planModels }, { 'x-relay-session-id': 'sid-plan' });
  assert.deepEqual(before.body, { ok: true, provider: 'codex-plan', billing: '', models: ['gpt-6.2-sol'] });
  assert.equal((await cap()).spentUsd, 0, 'a plan turn costs nothing and counts nothing against the cap');

  // The switch: the chat is the key's now, and the key's worker reports the next turn.
  chats['conv-codex'] = 'openai-codex';
  const after = await post({ conversationId: 'conv-codex', turnId: 'q-after', runId: 'r', provider: 'openai-codex', models: keyModels }, { 'x-relay-session-id': 'sid-key' });
  assert.deepEqual(after.body, { ok: true, provider: 'openai-codex', billing: '', models: ['gpt-6.2-sol'] });

  const byTurn = Object.fromEntries(turns().map((row) => [row.turn_id, row]));
  assert.equal(byTurn['q-before'].provider, 'codex-plan', 'the turn before the switch stays under the plan');
  assert.equal(byTurn['q-before'].cost_usd, null);
  assert.equal(byTurn['q-after'].provider, 'openai-codex', 'the turn after it is the key\'s');
  assert.equal(byTurn['q-after'].cost_usd, 1.25);
  assert.deepEqual(days().map((row) => [row.provider, row.input_tokens, row.cost_usd, row.turn_count]), [['codex-plan', 1000, null, 1], ['openai-codex', 2000, 1.25, 1]]);
  assert.deepEqual(await cap(), { kind: 'openai-api', capUsd: 5, spentUsd: 1.25, month: '2026-11', reached: false });

  // A late report of the plan's worker, after the switch: still the plan's, whatever the chat is now.
  const late = await post({ conversationId: 'conv-codex', turnId: 'q-late', runId: 'r', provider: 'codex-plan', models: planModels }, { 'x-relay-session-id': 'sid-plan' });
  assert.equal(late.body.provider, 'codex-plan');
  assert.equal((await cap()).spentUsd, 1.25);
  // A body that names the other billing does not move the booking: the worker's registered kind does.
  const lying = await post({ conversationId: 'conv-codex', turnId: 'q-lying', runId: 'r', provider: 'codex-plan', models: keyModels }, { 'x-relay-session-id': 'sid-key' });
  assert.equal(lying.body.provider, 'openai-codex');
  // No registered worker (it is gone): the chat's billing of now.
  const gone = await post({ conversationId: 'conv-codex', turnId: 'q-gone', runId: 'r', provider: 'codex-plan', models: keyModels });
  assert.equal(gone.body.provider, 'openai-codex');
  // And back: the next turn on the plan again.
  chats['conv-codex'] = 'codex-plan';
  const back = await post({ conversationId: 'conv-codex', turnId: 'q-back', runId: 'r', models: planModels }, { 'x-relay-session-id': 'sid-plan' });
  assert.equal(back.body.provider, 'codex-plan');
  // A worker of another family registered under the session id never names a Codex chat's billing.
  const other = setup({ conversations: { 'conv-codex': 'codex-plan' }, workers: { 'sid-x': 'claude-api' } });
  assert.equal((await other.post({ conversationId: 'conv-codex', turnId: 'q-1', runId: 'r', models: planModels }, { 'x-relay-session-id': 'sid-x' })).body.provider, 'codex-plan');
});
