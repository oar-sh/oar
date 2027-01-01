import test from 'node:test';
import assert from 'node:assert/strict';
import { PERSON_ONLY_ROUTES, ROUTE_ACCESS, routePolicyFor } from '../../shared/relay-route-policy.mjs';
import Database from 'better-sqlite3';

import { registerSessionsRoutes } from './sessions-routes.mjs';
import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createPlanUsageService } from '../services/plan-usage-service.mjs';
import { createTokenUsageService } from '../services/token-usage-service.mjs';
import { mergeCodexPlanRateLimits } from '../services/plan-usage-codex-plan.mjs';
import { normalizeTurnTokenUsageReport } from '../../shared/turn-token-usage.mjs';
import { captureRoutes, invokeRoute, makeRouteDeps } from './messages-routes-test-harness.mjs';
import { tEn } from '../public/app/i18n-test-helper.mjs';

// GET /api/usage with the Claude account's live usage: read best-effort beside
// the other providers' fetches, never a reason for the modal to fail or wait.

const NOW = '2026-10-02T10:01:00.000Z';

const COPILOT_SUMMARY = {
  plan: 'copilot_pro',
  resetDate: '2026-11-01',
  chat: { unlimited: true },
  premiumInteractions: { remaining: 400, entitlement: 1500 },
};

const ACCOUNT = {
  usage: {
    five_hour: { utilization: 9, resets_at: '2026-10-02T15:00:00Z', limit_dollars: null, used_dollars: null, remaining_dollars: null },
    iguana_necktie: { utilization: 10, resets_at: '2026-11-20T08:00:00Z', limit_dollars: 60, used_dollars: 6, remaining_dollars: 54 },
  },
  prepaid: null,
  offer: null,
  fetchedAt: '2026-10-02T10:00:30.000Z',
  error: null,
};

function createMockApp() {
  const routes = new Map();
  const record = (method) => (routePath, ...handlers) => {
    routes.set(`${method} ${routePath}`, handlers[handlers.length - 1]);
  };
  return { routes, get: record('GET'), post: record('POST'), patch: record('PATCH'), put: record('PUT'), delete: record('DELETE'), use() {} };
}

async function getUsage(app, query = {}) {
  const handler = app.routes.get('GET /api/usage');
  assert.ok(handler, 'GET /api/usage should be registered');
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  await handler({ body: {}, params: {}, query, headers: {} }, res);
  return res;
}

function setup({ cloudEnabled = true, claudeAccountUsageService, cloudRows = [], fetchUsageSummary, fetchCopilotBillingUsage, grokEnabled = false, fetchGrokBillingUsage, deepseekEnabled = false, deepseekBalanceService, deepseekUsageImportService, withTokens = false, copilotEnabled = null, geminiPlanSettingsService = null, getModelBridgeSettings = null, codexPlanAccount = null, codexPlanEnabled = false, openAICodexProvider = null, extraDeps = {} } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  if (copilotEnabled !== null) db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('copilot_enabled', ?, ?)`).run(copilotEnabled, NOW);
  // Only the runtime session rows matter here, so they go in without their conversations.
  db.pragma('foreign_keys = OFF');
  const insert = db.prepare(`
    INSERT INTO runtime_sessions (id, conversation_id, runtime_key, provider_type, claude_cloud_cost_usd, created_at, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const [conversationId, providerType, costUsd] of cloudRows) {
    insert.run(`rs-${conversationId}`, conversationId, `rs-${conversationId}`, providerType, costUsd, NOW, NOW);
  }
  const planUsageService = createPlanUsageService({ db, now: () => new Date(NOW) });
  const tokenUsageService = withTokens ? createTokenUsageService({ db, now: () => Date.parse(NOW), timeZone: 'UTC', logger: { warn() {} } }) : null;
  const app = createMockApp();
  registerSessionsRoutes(app, {
    auth: (_req, _res, next) => next(),
    io: { emit() {} },
    db,
    stmts: { ...createSessionRepository(db), ...createMessageRepository(db) },
    runtimeState: {},
    config: {},
    fetchUsageSummary: fetchUsageSummary || ((callback) => callback(null, COPILOT_SUMMARY)),
    ...(fetchCopilotBillingUsage ? { fetchCopilotBillingUsage } : {}),
    ...(fetchGrokBillingUsage ? { fetchGrokBillingUsage } : {}),
    getGrokProviderSettings: () => ({ enabled: grokEnabled }),
    planUsageService,
    getClaudeProviderSettings: () => ({ enabled: true }),
    claudeCloudSettingsService: { getSettings: () => ({ enabled: cloudEnabled }) },
    ...(claudeAccountUsageService === undefined ? {} : { claudeAccountUsageService }),
    deepseekSettingsService: { getSettings: () => ({ configured: deepseekEnabled, enabled: deepseekEnabled }) },
    ...(deepseekBalanceService === undefined ? {} : { deepseekBalanceService }),
    ...(deepseekUsageImportService === undefined ? {} : { deepseekUsageImportService }),
    ...(tokenUsageService ? { tokenUsageService } : {}),
    ...(geminiPlanSettingsService ? { geminiPlanSettingsService } : {}),
    ...(getModelBridgeSettings ? { getModelBridgeSettings } : {}),
    ...(codexPlanAccount ? { codexPlanAccount } : {}),
    ...(openAICodexProvider ? { openAICodexProvider } : { isCodexPlanEnabled: () => codexPlanEnabled }),
    ...extraDeps,
  });
  return { app, planUsageService, tokenUsageService, db };
}

test('the report carries the live Claude card and the Claude Cloud card after it', async () => {
  const asked = [];
  const { app } = setup({
    cloudRows: [['conv-cloud-1', 'claude-cloud', 0.18], ['conv-cloud-2', 'claude-cloud', 0.07]],
    claudeAccountUsageService: {
      getAccountUsage: async (options) => {
        asked.push(options);
        return ACCOUNT;
      },
    },
  });
  const res = await getUsage(app, { conversationId: 'conv-cloud-1' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(asked, [{ timeoutMs: 3000 }]);
  assert.deepEqual(res.body.providers.map((card) => card.provider), ['github', 'claude', 'claude-cloud', 'cursor']);
  // The legacy top-level fields stay beside the cards.
  assert.equal(res.body.plan, 'copilot_pro');

  const claude = res.body.providers[1];
  assert.equal(claude.source, 'live');
  assert.equal(claude.meters[0].utilization, 9);

  const cloud = res.body.providers[2];
  assert.deepEqual(cloud.meters.map((meter) => meter.id), ['claude-cloud-credit-iguana_necktie', 'claude-cloud-spend']);
  assert.deepEqual(cloud.details[0].rows.map((row) => [row.label, row.value]), [
    [tEn('planUsage.claudeCloud.spend.allConversations'), '$0.25'],
    [tEn('planUsage.claudeCloud.spend.thisConversation'), '$0.18'],
  ]);
});

test('with Claude Cloud off there is no cloud card and the Claude card is the snapshot one', async () => {
  const { app } = setup({
    cloudEnabled: false,
    // What the real service answers while the provider is off.
    claudeAccountUsageService: { getAccountUsage: async () => null },
  });
  const res = await getUsage(app);
  assert.deepEqual(res.body.providers.map((card) => card.provider), ['github', 'claude', 'cursor']);
  assert.equal(res.body.providers[1].status, 'unavailable');
});

test('a failing account read does not fail the modal', async () => {
  for (const getAccountUsage of [
    async () => { throw new Error('boom'); },
    () => { throw new Error('boom, synchronously'); },
  ]) {
    const { app } = setup({ claudeAccountUsageService: { getAccountUsage } });
    const res = await getUsage(app);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.providers.map((card) => card.provider), ['github', 'claude', 'claude-cloud', 'cursor']);
    assert.equal(res.body.providers[1].status, 'unavailable');
    assert.equal(res.body.providers[2].status, 'unavailable');
  }
});

test('without the account service the report is built as before', async () => {
  const { app } = setup({ cloudEnabled: false });
  const res = await getUsage(app);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.providers.map((card) => card.provider), ['github', 'claude', 'cursor']);
});

test('the legacy answer never asks for the account usage', async () => {
  let asked = 0;
  const { app } = setup({ claudeAccountUsageService: { getAccountUsage: async () => { asked += 1; return ACCOUNT; } } });
  const res = await getUsage(app, { legacy: '1' });
  assert.deepEqual(res.body, COPILOT_SUMMARY);
  assert.equal(asked, 0);
});

// ---------------------------------------------------------------------------
// One provider live, the rest from the last live answer

test('every provider is live when nothing is asked for, and the answer says so', async () => {
  const { app } = setup({ claudeAccountUsageService: { getAccountUsage: async () => ACCOUNT } });
  const res = await getUsage(app);
  assert.deepEqual(res.body.live, ['github', 'claude', 'claude-cloud', 'cursor', 'grok', 'deepseek', 'claude-api', 'gemini-plan', 'codex-plan', 'openai-api', 'gemini']);
  assert.equal(typeof res.body.fetchedAt.github, 'string');
  assert.equal(res.body.fetchedAt.claude, ACCOUNT.fetchedAt);
  assert.equal(res.body.providers[0].capturedAt, res.body.fetchedAt.github);
});

test('asked for one provider, the others come from the last live answer without a read', async () => {
  let quotaReads = 0;
  let billingReads = 0;
  let grokReads = 0;
  const accountCalls = [];
  const { app } = setup({
    grokEnabled: true,
    fetchUsageSummary: (callback) => {
      quotaReads += 1;
      callback(null, { ...COPILOT_SUMMARY, premiumInteractions: { remaining: 400 - quotaReads, entitlement: 1500 } });
    },
    fetchCopilotBillingUsage: async () => {
      billingReads += 1;
      return { items: [], timePeriod: null, scope: 'dev-example', error: null };
    },
    fetchGrokBillingUsage: async () => {
      grokReads += 1;
      return null;
    },
    claudeAccountUsageService: {
      getAccountUsage: async (options) => { accountCalls.push(['live', options]); return ACCOUNT; },
      peekAccountUsage: () => { accountCalls.push(['peek']); return { ...ACCOUNT, fetchedAt: '2026-10-02T09:00:00.000Z' }; },
    },
  });

  // First open: Copilot live, Claude from the service's own cache.
  const first = await getUsage(app, { providers: 'github' });
  assert.deepEqual(first.body.live, ['github']);
  // Grok has no earlier answer yet, so it is read once even though not asked for.
  assert.deepEqual([quotaReads, billingReads, grokReads], [1, 1, 1]);
  assert.deepEqual(accountCalls, [['peek']]);
  assert.equal(first.body.providers[0].meters[0].used ?? first.body.providers[0].meters[0].remaining, first.body.providers[0].meters[0].used ?? 399);
  assert.equal(first.body.fetchedAt.claude, '2026-10-02T09:00:00.000Z');
  const copilotAt = first.body.fetchedAt.github;

  // The Claude tab: only the account is read; Copilot is the earlier answer.
  const second = await getUsage(app, { providers: 'claude,claude-cloud' });
  assert.deepEqual(second.body.live, ['claude', 'claude-cloud']);
  assert.deepEqual([quotaReads, billingReads, grokReads], [1, 1, 1]);
  assert.deepEqual(accountCalls.at(-1), ['live', { timeoutMs: 3000 }]);
  assert.equal(second.body.fetchedAt.github, copilotAt);
  assert.equal(second.body.providers[0].capturedAt, copilotAt);
  assert.equal(second.body.fetchedAt.claude, ACCOUNT.fetchedAt);

  // Asked for Grok: read again; Copilot still not.
  const third = await getUsage(app, { providers: 'grok' });
  assert.deepEqual(third.body.live, ['grok']);
  assert.deepEqual([quotaReads, billingReads, grokReads], [1, 1, 2]);

  // Unknown ids are ignored; `all` means everything live.
  const fourth = await getUsage(app, { providers: 'all' });
  assert.equal(fourth.body.live.length, 11);
  assert.deepEqual([quotaReads, billingReads, grokReads], [2, 2, 3]);
});

test('a provider never read live is read on its first request even when not asked for', async () => {
  let quotaReads = 0;
  const { app } = setup({
    fetchUsageSummary: (callback) => { quotaReads += 1; callback(null, COPILOT_SUMMARY); },
    claudeAccountUsageService: { getAccountUsage: async () => ACCOUNT, peekAccountUsage: () => null },
  });
  const res = await getUsage(app, { providers: 'claude' });
  // Nothing cached for Copilot yet: it is read so the card is not empty.
  assert.equal(quotaReads, 1);
  assert.equal(res.body.providers[0].status !== 'unavailable', true);
  await getUsage(app, { providers: 'claude' });
  assert.equal(quotaReads, 1, 'and kept from then on');
});

test('a failed live read does not replace the last good answer', async () => {
  let fail = false;
  const { app } = setup({
    fetchUsageSummary: (callback) => (fail ? callback(new Error('GitHub down')) : callback(null, COPILOT_SUMMARY)),
    claudeAccountUsageService: { getAccountUsage: async () => ACCOUNT, peekAccountUsage: () => ACCOUNT },
  });
  await getUsage(app, { providers: 'github' });
  fail = true;
  const failed = await getUsage(app, { providers: 'github' });
  assert.equal(failed.body.providers[0].status, 'error');
  const cached = await getUsage(app, { providers: 'claude' });
  assert.equal(cached.body.providers[0].status, 'ok', 'the good answer is what the cache serves');
});

// ---------------------------------------------------------------------------
// DeepSeek

const DEEPSEEK_BALANCE = {
  ok: true,
  isAvailable: true,
  balances: [{ currency: 'USD', total: 7.25, granted: 0.25, toppedUp: 7 }],
  fetchedAt: '2026-10-02T10:00:50.000Z',
  cached: false,
};

test('with DeepSeek on, its card carries the balance and the relay\'s spend, read live when asked for', async () => {
  let reads = 0;
  const { app, planUsageService } = setup({
    cloudEnabled: false,
    deepseekEnabled: true,
    deepseekBalanceService: { getBalance: async () => { reads += 1; return DEEPSEEK_BALANCE; } },
  });
  planUsageService.recordDeepSeekUsageReport({
    conversationId: 'conv-ds',
    nativeSessionId: 'native-1',
    at: '2026-10-02T09:00:00.000Z',
    totals: [{ model: 'deepseek-flash', hitTokens: 0, missTokens: 1_000_000, outputTokens: 1_000_000 }],
  });
  const res = await getUsage(app, { providers: 'deepseek' });
  assert.deepEqual(res.body.live, ['deepseek']);
  assert.equal(reads, 1);
  assert.deepEqual(res.body.providers.map((card) => card.provider), ['github', 'claude', 'cursor', 'deepseek']);
  const card = res.body.providers.at(-1);
  assert.equal(card.status, 'ok');
  assert.equal(card.source, 'live');
  assert.equal(res.body.fetchedAt.deepseek, DEEPSEEK_BALANCE.fetchedAt);
  assert.equal(card.notes.find((note) => note.id === 'deepseek-balance-usd').text, 'Balance (USD): $7.25 (topped up $7.00, granted $0.25)');
  // Friday 09:00 UTC is peak: 1M misses and 1M output of flash cost $1.50.
  assert.match(card.notes.find((note) => note.id === 'deepseek-spend').text, /\$1\.50 since 2026-10-02/);
  // Peak or off-peak at the report's time: Friday 10:01 UTC is after the
  // week's last window, so the next switch is Monday's first.
  const { schedule, ...peak } = card.peak;
  assert.deepEqual(peak, {
    at: '2026-10-02T10:01:00.000Z',
    period: 'off-peak',
    nextSwitchAt: '2026-10-05T01:00:00.000Z',
    untilMinutes: 3779,
    until: '2d 14h 59m',
    utcDay: '2026-10-02',
    peakWindowsUtc: [
      { from: '2026-10-02T01:00:00.000Z', to: '2026-10-02T04:00:00.000Z' },
      { from: '2026-10-02T06:00:00.000Z', to: '2026-10-02T10:00:00.000Z' },
    ],
    text: 'DeepSeek is at off-peak prices now; peak starts 2026-10-05T01:00:00.000Z (in 2d 14h 59m). Peak windows today (2026-10-02, UTC): 01:00–04:00 and 06:00–10:00.',
  });
  assert.deepEqual(Object.keys(schedule), ['from', 'to', 'peakAtStart', 'switches']);
  assert.deepEqual([schedule.from, schedule.to, schedule.peakAtStart], ['2026-09-30T10:01:00.000Z', '2026-10-11T10:01:00.000Z', false]);
  assert.equal(schedule.switches.find((at) => at > NOW), '2026-10-05T01:00:00.000Z');

  // Another tab: the balance is the earlier answer, not read again.
  await getUsage(app, { providers: 'github' });
  assert.equal(reads, 1);
});

test('a throwing balance service does not fail the modal; DeepSeek off has no card and reads nothing', async () => {
  const failing = setup({
    cloudEnabled: false,
    deepseekEnabled: true,
    deepseekBalanceService: { getBalance: async () => { throw new Error('boom'); } },
  });
  const res = await getUsage(failing.app);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.providers.at(-1).provider, 'deepseek');
  assert.equal(res.body.providers.at(-1).status, 'unavailable');
  assert.equal(res.body.providers.at(-1).peak.period, 'off-peak');

  let reads = 0;
  const off = setup({ cloudEnabled: false, deepseekBalanceService: { getBalance: async () => { reads += 1; return DEEPSEEK_BALANCE; } } });
  const offRes = await getUsage(off.app);
  assert.equal(offRes.body.providers.some((card) => card.provider === 'deepseek'), false);
  assert.equal(reads, 0);
});

test('an imported DeepSeek export shows on the card; one that cannot be read leaves the estimate', async () => {
  const actuals = {
    keyFp: 'sk-1a2b3…9c0d',
    through: '2026-10-04T00:00:00+01:00',
    rows: [
      { day: '2026-09-30', model: 'deepseek-flash', hitTokens: 0, missTokens: 1000, outputTokens: 100, requestCount: 3, cost: 0.3, currency: 'USD' },
      { day: '2026-10-02', model: 'deepseek-flash', hitTokens: 0, missTokens: 1000, outputTokens: 100, requestCount: 3, cost: 0.2, currency: 'USD' },
      { day: '2026-10-03', model: 'deepseek-flash', hitTokens: 0, missTokens: 1000, outputTokens: 100, requestCount: 3, cost: 0.4, currency: 'USD' },
    ],
  };
  const record = (planUsageService) => {
    planUsageService.recordDeepSeekUsageReport({
      conversationId: 'conv-ds',
      nativeSessionId: 'native-1',
      at: '2026-10-02T09:00:00.000Z',
      totals: [{ model: 'deepseek-flash', hitTokens: 0, missTokens: 1_000_000, outputTokens: 1_000_000 }],
    });
    planUsageService.recordDeepSeekUsageReport({
      conversationId: 'conv-ds',
      nativeSessionId: 'native-1',
      at: '2026-10-03T09:00:00.000Z',
      totals: [{ model: 'deepseek-flash', hitTokens: 0, missTokens: 2_000_000, outputTokens: 2_000_000 }],
    });
  };
  const withExport = setup({
    cloudEnabled: false,
    deepseekEnabled: true,
    deepseekBalanceService: { getBalance: async () => DEEPSEEK_BALANCE },
    deepseekUsageImportService: { readActuals: () => actuals },
  });
  record(withExport.planUsageService);
  const card = (await getUsage(withExport.app, { providers: 'deepseek' })).body.providers.at(-1);
  // The export's $0.40 instead of the estimate's $1.50 on the 3rd; its 30th
  // and the 2nd, the first day of the daily history, are left out, so the
  // 2nd keeps its estimate of $1.50.
  assert.match(card.notes.find((note) => note.id === 'deepseek-spend').text, /actual and estimated: \$1\.90 since 2026-10-02/);
  assert.match(card.notes.find((note) => note.id === 'deepseek-actual').text, /Export days through Oct 2, the day this relay's daily history starts, are left out/);

  const broken = setup({
    cloudEnabled: false,
    deepseekEnabled: true,
    deepseekBalanceService: { getBalance: async () => DEEPSEEK_BALANCE },
    deepseekUsageImportService: { readActuals: () => { throw new Error('boom'); } },
  });
  record(broken.planUsageService);
  const plain = (await getUsage(broken.app, { providers: 'deepseek' })).body.providers.at(-1);
  // The 3rd is a Saturday: off-peak, $0.75.
  assert.match(plain.notes.find((note) => note.id === 'deepseek-spend').text, /\$2\.25 since 2026-10-02/);
  assert.equal(plain.notes.some((note) => note.id === 'deepseek-actual'), false);
});

test('every tab with booked turns gets its Tokens sections; Copilot\'s own key is a group of its own', async () => {
  const { app, tokenUsageService } = setup({ withTokens: true, grokEnabled: true, deepseekEnabled: true });
  let turn = 0;
  const book = (provider, model, fields, billing = '') => {
    turn += 1;
    const { report } = normalizeTurnTokenUsageReport({ conversationId: 'conv-1', turnId: `t-${turn}`, models: [{ model, ...fields }] });
    tokenUsageService.recordTurn({ conversationId: 'conv-1', provider, billing, report });
  };
  const all = { inputTokens: 1_200, outputTokens: 300, cacheWriteTokens: 400, cacheReadTokens: 9_000 };
  book('github', 'gpt-5.5', all);
  book('github', 'gpt-5.5', { inputTokens: 50, outputTokens: 5, cacheReadTokens: 10 }, 'byok-openai');
  book('claude', 'claude-opus-5-5', all);
  book('claude', 'claude-opus-5-5-20260601', { inputTokens: 100, outputTokens: 10, cacheWriteTokens: 0, cacheReadTokens: 0 });
  book('claude-cloud', 'claude-opus-5-5', all);
  book('cursor', 'composer-2', all);
  book('grok', 'grok-5', all);
  book('deepseek', 'deepseek-flash', all);
  const res = await getUsage(app);
  assert.equal(res.statusCode, 200);
  const sectionIds = (provider) => (res.body.providers.find((card) => card.provider === provider)?.details || [])
    .map((section) => section.id)
    .filter((id) => id.includes('-token-usage'));
  assert.deepEqual(sectionIds('github'), ['github-token-usage', 'github-token-usage-by-model', 'github-token-usage-byok-openai', 'github-token-usage-by-model-byok-openai']);
  for (const provider of ['claude', 'claude-cloud', 'cursor', 'grok', 'deepseek']) {
    assert.ok(sectionIds(provider).includes(`${provider}-token-usage`), `${provider}: ${sectionIds(provider).join(', ')}`);
  }
  const byok = res.body.providers.find((card) => card.provider === 'github').details.find((section) => section.id === 'github-token-usage-byok-openai');
  assert.equal(byok.label, 'Tokens — own OpenAI key');
  assert.equal(byok.rows[0].value, 'in 50 · out 5 · cache w — · cache r 10');
  assert.match(byok.note, /OpenAI does not report cache writes/);
  // DeepSeek keeps its own section beside the new ones.
  const deepseek = res.body.providers.find((card) => card.provider === 'deepseek');
  assert.ok(deepseek.details.length >= 2);
  // Models are named as the tab names them elsewhere; an id without a label stays as it is.
  const byModelLabels = (provider) => res.body.providers.find((card) => card.provider === provider)
    .details.find((section) => section.id === `${provider}-token-usage-by-model`).rows.map((row) => row.label);
  assert.deepEqual(byModelLabels('deepseek'), ['DeepSeek Flash']);
  assert.deepEqual(byModelLabels('claude'), ['Claude Opus 5.5']);
  assert.deepEqual(byModelLabels('cursor'), ['composer-2']);
  // A dated and an undated id with one name are one row, the ids in its title; the sections open.
  const claudeByModel = res.body.providers.find((card) => card.provider === 'claude').details.find((section) => section.id === 'claude-token-usage-by-model');
  assert.deepEqual(claudeByModel.rows, [{
    label: 'Claude Opus 5.5',
    value: 'in 1.3k · out 310 · cache w 400 · cache r 9k',
    hint: 'today 11k · all time 11k',
    title: 'Model ids: claude-opus-5-5, claude-opus-5-5-20260601',
  }]);
  assert.equal(claudeByModel.open, true);
});

test('without the token booking no tab gets Tokens sections', async () => {
  const { app } = setup();
  const res = await getUsage(app);
  assert.equal(res.body.providers.some((card) => (card.details || []).some((section) => section.id.includes('-token-usage'))), false);
});

// ---------------------------------------------------------------------------
// The Copilot switch

test('Copilot off and only Claude on: no Copilot card, and neither its quota nor its billing is read', async () => {
  let quotaReads = 0;
  let billingReads = 0;
  const { app } = setup({
    cloudEnabled: false,
    copilotEnabled: 'false',
    fetchUsageSummary: (callback) => { quotaReads += 1; callback(null, COPILOT_SUMMARY); },
    fetchCopilotBillingUsage: async () => { billingReads += 1; return { items: [] }; },
  });
  const res = await getUsage(app);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.providers.map((card) => card.provider), ['claude', 'cursor']);
  assert.equal(res.body.plan, undefined, 'no legacy Copilot fields');
  assert.equal(quotaReads, 0);
  assert.equal(billingReads, 0);
});

test('Copilot off: the legacy answer is refused without a read', async () => {
  let quotaReads = 0;
  const { app } = setup({ copilotEnabled: 'false', fetchUsageSummary: (callback) => { quotaReads += 1; callback(null, COPILOT_SUMMARY); } });
  const res = await getUsage(app, { legacy: '1' });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'COPILOT_NOT_ENABLED');
  assert.equal(quotaReads, 0);
});

test('Copilot on: its card is there as before', async () => {
  const { app } = setup({ cloudEnabled: false, copilotEnabled: 'true' });
  const res = await getUsage(app);
  assert.deepEqual(res.body.providers.map((card) => card.provider), ['github', 'claude', 'cursor']);
});

// Gemini (Google AI plan): ACP tokens and context, the last quota check, and
// no agy run from any card read (only POST /api/gemini-plan/usage/check runs one).
test('the Gemini plan card: the context of the open chat, the last check, the Tokens and charts; a read never checks the quota', async () => {
  let checks = 0;
  let lastReads = 0;
  const geminiPlanSettingsService = {
    readSettings: () => ({ enabled: true }),
    checkQuota: async () => { checks += 1; return { ok: true, buckets: [] }; },
    lastQuota: () => {
      lastReads += 1;
      return { ok: true, checkedAt: '2026-10-02T09:30:00.000Z', note: '', buckets: [{ id: 'gemini-weekly', name: 'Gemini weekly', remainingFraction: 0.5, resetAt: '2026-10-08T00:00:00.000Z' }] };
    },
  };
  const { app, tokenUsageService, db } = setup({ withTokens: true, cloudEnabled: false, cloudRows: [['conv-g', 'gemini-plan', null]], geminiPlanSettingsService });
  const { report } = normalizeTurnTokenUsageReport({ conversationId: 'conv-g', turnId: 't-g', models: [{ model: 'gemini-helium', inputTokens: 900, outputTokens: 100 }] });
  tokenUsageService.recordTurn({ conversationId: 'conv-g', provider: 'gemini-plan', billing: '', report });
  db.prepare(`UPDATE runtime_sessions SET context_usage_json = ? WHERE conversation_id = 'conv-g'`)
    .run(JSON.stringify({ model: 'gemini-helium', contextUsage: { totalTokens: 1200, maxTokens: 1048576 } }));
  for (const query of [{ conversationId: 'conv-g' }, { conversationId: 'conv-g', providers: 'gemini-plan' }, { providers: 'claude' }]) {
    const res = await getUsage(app, query);
    const card = res.body.providers.find((entry) => entry.provider === 'gemini-plan');
    assert.ok(card, JSON.stringify(query));
    const fill = card.notes.find((note) => note.id === 'gemini-plan-context');
    if (query.conversationId) assert.equal(fill.value, '1.2k of 1M (0.1 %)');
    else assert.equal(fill, undefined, 'no chat, no context row');
    assert.deepEqual(card.meters, []);
    assert.equal(card.actions[0].id, 'gemini-plan-quota-check');
    assert.equal(card.notes.find((note) => note.id === 'gemini-plan-quota-gemini-weekly').value, '50 % left');
    assert.ok(card.charts.length > 0, 'the token charts by day');
    assert.ok(card.details.length > 0, 'the Tokens sections');
    assert.equal(typeof res.body.fetchedAt['gemini-plan'], 'string');
  }
  assert.equal(checks, 0, 'no agy usage from a card read');
  assert.equal(lastReads, 3);
});

test('the Gemini plan card is not there while the provider is off and has no turns', async () => {
  const { app } = setup({ cloudEnabled: false, geminiPlanSettingsService: { readSettings: () => ({ enabled: false }), lastQuota: () => null, checkQuota: async () => { throw new Error('no'); } } });
  const res = await getUsage(app);
  assert.equal(res.body.providers.some((card) => card.provider === 'gemini-plan'), false);
});

test('Check Usage from an OpenAI API (Codex engine) chat: providers=openai-codex reads the openai-api card live', async () => {
  const { app } = setup({ getModelBridgeSettings: (kind) => (kind === 'openai-api' ? { enabled: true, configured: true } : null) });
  const res = await getUsage(app, { providers: 'openai-codex' });
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.live.includes('openai-api'), String(res.body.live));
  assert.equal(res.body.live.includes('openai-codex'), false);
  assert.ok(res.body.providers.some((card) => card.provider === 'openai-api'), 'the openai-api card is in the answer');
});

// ---------------------------------------------------------------------------
// Codex (ChatGPT plan): the 5-hour and weekly limits

// The card reads the wall clock: a reset in the past would show the window empty.
const CODEX_RESET = Math.floor(Date.now() / 1000) + 3600;
const codexLimits = (usedPercent) => ({
  rateLimits: { limitId: 'codex', primary: { usedPercent, windowDurationMins: 300, resetsAt: CODEX_RESET }, secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: CODEX_RESET + 86400 }, planType: 'plus', credits: null, rateLimitReachedType: null },
});

test('the Codex card: off with nothing stored there is none; on, the first open reads the limits once through the account host', async () => {
  const off = setup({ cloudEnabled: false });
  assert.equal((await getUsage(off.app)).body.providers.some((card) => card.provider === 'codex-plan'), false);

  let reads = 0;
  const codexPlanAccount = { status: async () => ({ state: 'signed_in' }), readRateLimits: async () => { reads += 1; return codexLimits(42); } };
  const { app, planUsageService } = setup({ cloudEnabled: false, codexPlanAccount, codexPlanEnabled: true });
  const res = await getUsage(app, { providers: 'codex-plan' });
  assert.deepEqual(res.body.live, ['codex-plan']);
  assert.equal(typeof res.body.fetchedAt['codex-plan'], 'string');
  const card = res.body.providers.find((entry) => entry.provider === 'codex-plan');
  assert.equal(card.label, 'Codex · Plus');
  assert.deepEqual(card.meters.map((meter) => [meter.label, meter.used, meter.remaining]), [[tEn('planUsage.codexPlan.window.fiveHour'), 42, 58], [tEn('planUsage.codexPlan.window.weekly'), 10, 90]]);
  assert.equal(card.actions[0].id, 'codex-plan-limits-check');
  assert.equal(reads, 1);
  assert.equal(planUsageService.readSnapshot('codex-plan').source, 'live');
  // Another provider's refresh reads no limits; the stored card still comes.
  const other = await getUsage(app, { providers: 'claude' });
  assert.equal(reads, 1);
  assert.equal(other.body.providers.find((entry) => entry.provider === 'codex-plan').meters[0].used, 42);
  // Not read in this answer: stamped with the stored reading's time, not now.
  assert.equal(other.body.fetchedAt['codex-plan'], res.body.fetchedAt['codex-plan']);
  assert.equal(other.body.fetchedAt['codex-plan'], other.body.providers.find((entry) => entry.provider === 'codex-plan').capturedAt);
});

test('a Codex card without limits has no read time: a failed first check, and a forgotten reading', async () => {
  const codexPlanAccount = { status: async () => ({ state: 'signed_in' }), readRateLimits: async () => { throw new Error('timeout'); } };
  const { app, planUsageService } = setup({ cloudEnabled: false, codexPlanAccount, codexPlanEnabled: true });
  const failed = await getUsage(app, { providers: 'codex-plan' });
  assert.equal(failed.body.providers.find((entry) => entry.provider === 'codex-plan').meters.length, 0);
  assert.equal(failed.body.fetchedAt['codex-plan'], null);
  // What a sign-out leaves: the row saved now, with no reading in it.
  planUsageService.saveSnapshot('codex-plan', { version: 1, limits: {}, readAt: null, readSource: null, lastCheck: null, accountPlanType: null, accountKey: null }, { source: 'live' });
  const forgotten = await getUsage(app, { cached: '1' });
  assert.equal(forgotten.body.providers.find((entry) => entry.provider === 'codex-plan').meters.length, 0);
  assert.equal(forgotten.body.fetchedAt['codex-plan'], null);
});

test('a live Codex answer that holds an old reading (its check failed over stored limits) carries the reading\'s time', async () => {
  const readAt = new Date(Date.now() - 60 * 60_000).toISOString();
  const codexPlanAccount = { status: async () => ({ state: 'signed_in' }), readRateLimits: async () => { throw new Error('timeout'); } };
  const { app, planUsageService } = setup({ cloudEnabled: false, codexPlanAccount, codexPlanEnabled: true });
  const old = mergeCodexPlanRateLimits(null, codexLimits(42), { at: readAt });
  planUsageService.saveSnapshot('codex-plan', old, { source: 'worker', capturedAt: readAt });
  const res = await getUsage(app, { providers: 'codex-plan' });
  assert.deepEqual(res.body.live, ['codex-plan']);
  assert.equal(res.body.providers.find((entry) => entry.provider === 'codex-plan').meters[0].used, 42);
  assert.equal(res.body.fetchedAt['codex-plan'], readAt);
});

test('without an account answer the Claude card carries its stored snapshot\'s time, the Claude Cloud card no read time', async () => {
  const { app, planUsageService } = setup({ claudeAccountUsageService: { getAccountUsage: async () => null, peekAccountUsage: () => null } });
  planUsageService.saveSnapshot('claude', { subscriptionType: 'max', windows: [] }, { source: 'worker', capturedAt: '2026-10-02T09:40:00.000Z' });
  planUsageService.saveSnapshot('claude-cloud', { session: { totalCostUsd: 0.2, modelUsage: [] } }, { source: 'worker', capturedAt: '2026-10-02T09:45:00.000Z' });
  for (const query of [{ providers: 'claude' }, { cached: '1' }]) {
    const res = await getUsage(app, query);
    const claude = res.body.providers.find((entry) => entry.provider === 'claude');
    assert.equal(claude.capturedAt, '2026-10-02T09:40:00.000Z', 'claude card time');
    assert.equal(res.body.fetchedAt.claude, '2026-10-02T09:40:00.000Z', 'claude read time');
    // The cloud snapshot holds no credit: a fresh one must not keep the
    // account from being read when the Claude Cloud tab is shown.
    const cloud = res.body.providers.find((entry) => entry.provider === 'claude-cloud');
    assert.equal(cloud.capturedAt, '2026-10-02T09:45:00.000Z', 'claude-cloud card time');
    assert.equal(cloud.status, 'partial');
    assert.equal(res.body.fetchedAt['claude-cloud'], null, 'claude-cloud read time');
  }
});

test('with an account answer the Claude Cloud card carries the account read time', async () => {
  const account = { usage: { five_hour: { utilization: 10, resets_at: '2026-10-02T12:00:00.000Z' } }, fetchedAt: '2026-10-02T09:50:00.000Z' };
  const { app, planUsageService } = setup({ claudeAccountUsageService: { getAccountUsage: async () => account, peekAccountUsage: () => account } });
  planUsageService.saveSnapshot('claude-cloud', { session: { totalCostUsd: 0.2, modelUsage: [] } }, { source: 'worker', capturedAt: '2026-10-02T09:45:00.000Z' });
  const res = await getUsage(app, { cached: '1' });
  assert.equal(res.body.fetchedAt['claude-cloud'], '2026-10-02T09:50:00.000Z');
});

test('Check now on the Codex card reads once; signed out, the card is hidden', async () => {
  let state = 'signed_in';
  let used = 5;
  const codexPlanAccount = { status: async () => ({ state }), readRateLimits: async () => codexLimits(used) };
  const { app } = setup({ cloudEnabled: false, codexPlanAccount, codexPlanEnabled: true });
  const check = app.routes.get('POST /api/codex-plan/usage/check');
  assert.ok(check, 'the check route is registered');
  const call = async () => {
    const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(payload) { this.body = payload; return this; } };
    await check({ body: {}, params: {}, query: {}, headers: {} }, res);
    return res;
  };
  used = 64;
  const ok = await call();
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.ok, true);
  assert.equal((await getUsage(app, { providers: 'codex-plan' })).body.providers.find((entry) => entry.provider === 'codex-plan').meters[0].used, 64);
  state = 'signed_out';
  const out = await call();
  assert.equal(out.statusCode, 502);
  assert.equal(out.body.check.code, 'signed_out');
  assert.equal((await getUsage(app, { providers: 'codex-plan' })).body.providers.some((entry) => entry.provider === 'codex-plan'), false);
});

test('the Codex card on the account host openAICodexProvider.account() holds: its answers, its plan name, hidden while signed out', async () => {
  let onDisk = true;
  let reads = 0;
  let starts = 0;
  const host = {
    signedInOnDisk: () => onDisk,
    status: async () => { starts += 1; return { state: 'signed_in', email: 'user@example.com', planType: 'pro', plan: 'Pro' }; },
    readRateLimits: async () => { reads += 1; return { ok: true, ...codexLimits(21), rateLimitsByLimitId: null }; },
  };
  const { app } = setup({ cloudEnabled: false, openAICodexProvider: { account: () => host } });
  const card = (await getUsage(app, { providers: 'codex-plan' })).body.providers.find((entry) => entry.provider === 'codex-plan');
  assert.equal(card.label, 'Codex · Pro');
  assert.deepEqual(card.meters.map((meter) => [meter.label, meter.remaining]), [[tEn('planUsage.codexPlan.window.fiveHour'), 79], [tEn('planUsage.codexPlan.window.weekly'), 90]]);
  assert.ok(!JSON.stringify(card).includes('user@example.com'), 'the card names no account');
  assert.equal(reads, 1);
  // Signed out on disk: no Codex start, no card.
  onDisk = false;
  const before = starts;
  const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(payload) { this.body = payload; return this; } };
  await app.routes.get('POST /api/codex-plan/usage/check')({ body: {}, params: {}, query: {}, headers: {} }, res);
  assert.equal(res.body.check.code, 'signed_out');
  assert.equal(starts, before);
  assert.equal((await getUsage(app, { providers: 'codex-plan' })).body.providers.some((entry) => entry.provider === 'codex-plan'), false);
});

test('Check now on the Codex card is the person\'s only: an agent credential and a paired relay are refused', () => {
  const key = 'POST /api/codex-plan/usage/check';
  assert.ok(PERSON_ONLY_ROUTES.includes(key));
  const policy = routePolicyFor('POST', '/api/codex-plan/usage/check');
  assert.equal(policy.agent, ROUTE_ACCESS.deny);
  assert.equal(policy.peer, ROUTE_ACCESS.deny);
});

test('L-1 the stored Codex limits go with the sign-in: a sign-out or another account clears them, and the new account is read', async () => {
  let email = 'first@example.com';
  let reads = 0;
  let used = 30;
  let credits = { hasCredits: true, unlimited: false, balance: '12' };
  const host = {
    signedInOnDisk: () => true,
    status: async () => ({ state: 'signed_in', email, planType: 'plus', plan: 'Plus' }),
    readRateLimits: async () => { reads += 1; const answer = codexLimits(used); answer.rateLimits.credits = credits; answer.rateLimits.rateLimitReachedType = reads === 1 ? 'primary' : null; return { ok: true, ...answer, rateLimitsByLimitId: null }; },
  };
  const listeners = [];
  const provider = { account: () => host, onAccountEvent: (fn) => { listeners.push(fn); return () => {}; } };
  const { app, planUsageService } = setup({ cloudEnabled: false, openAICodexProvider: provider });
  const codexCard = async () => (await getUsage(app, { providers: 'codex-plan' })).body.providers.find((entry) => entry.provider === 'codex-plan');
  const first = await codexCard();
  assert.equal(first.meters[0].used, 30);
  assert.ok(first.notes.some((n) => n.id === 'codex-plan-credits'));
  // The card and Settings → Codex (its chats stop at a sign-out) listen.
  assert.equal(listeners.length, 2, 'the card listens to the account host');
  const tell = (event) => { for (const listener of listeners) listener(event); };

  tell({ type: 'signed_out', reason: 'sign_out' });
  assert.deepEqual(planUsageService.readSnapshot('codex-plan').payload.limits, {});
  used = 4;
  credits = null;
  const after = await codexCard();
  assert.equal(after.meters[0].used, 4, 'the next open reads the account signed in now');
  assert.ok(!after.notes.some((n) => n.id === 'codex-plan-credits' || n.id === 'codex-plan-limit-reached'));
  assert.equal(reads, 2);

  email = 'second@example.com';
  tell({ type: 'changed' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(planUsageService.readSnapshot('codex-plan').payload.limits, {}, 'another account: the old limits are gone');
  assert.ok(!JSON.stringify(planUsageService.readSnapshot('codex-plan')).includes('example.com'), 'the row keeps no address');
});

test('L-2 the usage surfaces carry fixed texts only: no path, token or raw host text from the account host', async () => {
  const raw = "Codex's plan home holds a config of its own: /home/dev/.oar/codex-plan/config.toml (token sk-test-0000000000000000)";
  let mode = 'status';
  const host = {
    signedInOnDisk: () => true,
    status: async () => (mode === 'status' ? { state: 'error', code: 'openai-codex.foreign_config', message: raw } : { state: 'signed_in' }),
    readRateLimits: async () => (mode === 'refusal' ? { ok: false, code: 'codex-plan.host_failed', message: raw } : (() => { throw new Error(raw); })()),
  };
  const { app, planUsageService } = setup({ cloudEnabled: false, openAICodexProvider: { account: () => host } });
  const check = app.routes.get('POST /api/codex-plan/usage/check');
  for (const next of ['status', 'refusal', 'throw']) {
    mode = next;
    const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(payload) { this.body = payload; return this; } };
    await check({ body: {}, params: {}, query: {}, headers: {} }, res);
    const usage = await getUsage(app, { providers: 'codex-plan' });
    const text = JSON.stringify([res.body, usage.body, planUsageService.readSnapshot('codex-plan')]);
    for (const bit of ['/home/dev', 'config.toml', 'sk-test', 'plan home']) assert.equal(text.includes(bit), false, next + ': ' + bit);
    assert.equal(res.body.check.code, 'failed', next);
  }
});

test('the Codex card follows codex-plan\'s switch: signed in but switched off, no read and no card', async () => {
  let on = false;
  let reads = 0;
  const host = {
    signedInOnDisk: () => true,
    status: async () => ({ state: 'signed_in', planType: 'plus', plan: 'Plus' }),
    readRateLimits: async () => { reads += 1; return { ok: true, ...codexLimits(30), rateLimitsByLimitId: null }; },
  };
  const { app } = setup({ cloudEnabled: false, openAICodexProvider: { account: () => host, plan: { isEnabled: () => on } } });
  const hasCard = async () => (await getUsage(app, { providers: 'codex-plan' })).body.providers.some((entry) => entry.provider === 'codex-plan');
  assert.equal(await hasCard(), false);
  assert.equal(reads, 0);
  on = true;
  assert.equal(await hasCard(), true);
  assert.equal(reads, 1);
});

test('Check Usage from another provider\'s chat still holds the OpenAI API card once its key is set', async () => {
  const { app } = setup({ getModelBridgeSettings: (kind) => (kind === 'openai-api' ? { enabled: false, configured: true } : null) });
  for (const query of [{ providers: 'claude' }, { providers: 'github' }, {}]) {
    const res = await getUsage(app, query);
    assert.equal(res.statusCode, 200);
    const card = res.body.providers.find((entry) => entry.provider === 'openai-api');
    assert.ok(card, `the openai-api card is in the answer for ${JSON.stringify(query)}`);
    assert.equal(card.label, 'OpenAI API');
    assert.equal(typeof res.body.fetchedAt['openai-api'], 'string');
  }
  // No key, nothing switched on, no turns: no card, from any chat.
  const { app: bare } = setup({ getModelBridgeSettings: () => ({ enabled: false, configured: false }) });
  assert.equal((await getUsage(bare, { providers: 'claude' })).body.providers.some((card) => card.provider === 'openai-api'), false);
});

// The worker route and the card share one Codex plan usage per store: its
// account host (the sign-out drop) and the account key a check named.
function codexWorkerRoute(planUsageService, openAICodexProvider) {
  const routes = captureRoutes(makeRouteDeps({
    planUsageService,
    openAICodexProvider,
    stmts: { getRuntimeSessionByConversation: { get: (id) => (id === 'conv-codex' ? { id: 'rs-9', provider_type: 'codex-plan', provider_model: 'gpt-6.2-sol' } : null) } },
  }));
  return (rateLimits) => invokeRoute(routes, 'POST', '/api/codex-plan-rate-limits', { body: { conversationId: 'conv-codex', rateLimits } });
}
const codexWorkerLimits = (usedPercent) => ({ limitId: 'codex', primary: { usedPercent, windowDurationMins: 300, resetsAt: 1780000000 }, secondary: null, planType: 'plus', credits: null, rateLimitReachedType: null });

test('the Codex worker route drops limits that arrive while the relay is signed out of Codex', async () => {
  let onDisk = false;
  const host = {
    signedInOnDisk: () => onDisk,
    status: async () => ({ state: 'signed_in', email: 'user@example.com' }),
    readRateLimits: async () => ({ ok: true, ...codexLimits(10), rateLimitsByLimitId: null }),
  };
  const provider = { account: () => host, onAccountEvent: () => () => {} };
  const { planUsageService } = setup({ cloudEnabled: false, openAICodexProvider: provider });
  const post = codexWorkerRoute(planUsageService, provider);
  const dropped = await post(codexWorkerLimits(40));
  assert.equal(dropped.status, 200);
  assert.equal(dropped.body.stored, false);
  assert.equal(planUsageService.readSnapshot('codex-plan'), null, 'nothing stored while signed out');
  onDisk = true;
  const kept = await post(codexWorkerLimits(40));
  assert.equal(kept.status, 200);
  assert.equal(planUsageService.readSnapshot('codex-plan').payload.limits.codex.windows['300'].usedPercent, 40);
});

test('after a check names the account, a worker update through the route carries its key', async () => {
  let readOk = false;
  const host = {
    signedInOnDisk: () => true,
    status: async () => ({ state: 'signed_in', email: 'user@example.com', planType: 'plus' }),
    readRateLimits: async () => (readOk ? { ok: true, ...codexLimits(15), rateLimitsByLimitId: null } : { ok: false, code: 'codex-plan.host_failed' }),
  };
  const provider = { account: () => host, onAccountEvent: () => () => {} };
  const { app, planUsageService } = setup({ cloudEnabled: false, openAICodexProvider: provider });
  const check = app.routes.get('POST /api/codex-plan/usage/check');
  const post = codexWorkerRoute(planUsageService, provider);
  const res = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(payload) { this.body = payload; return this; } });
  // The read fails, but the status named the account.
  const failed = res();
  await check({ body: {}, params: {}, query: {}, headers: {} }, failed);
  assert.equal(failed.body.check.ok, false);
  assert.equal((await post(codexWorkerLimits(20))).status, 200);
  const stamped = planUsageService.readSnapshot('codex-plan').payload.accountKey;
  assert.match(String(stamped), /^[0-9a-f]{16}$/, 'the worker row carries the checked account\'s key');
  readOk = true;
  await check({ body: {}, params: {}, query: {}, headers: {} }, res());
  assert.equal(planUsageService.readSnapshot('codex-plan').payload.accountKey, stamped, 'the same key a whole read stores');
});

// ---------------------------------------------------------------------------
// ?cached=1: what the relay holds, no provider read

/** A relay with every provider on and a spy on each provider reader. */
function setupWithReaderSpies() {
  const reads = { copilotQuota: 0, copilotBilling: 0, grokBilling: 0, cursorDashboard: 0, deepseekBalance: 0, claudeAccount: 0, codexLimits: 0 };
  let peeks = 0;
  const { app } = setup({
    grokEnabled: true,
    deepseekEnabled: true,
    codexPlanEnabled: true,
    fetchUsageSummary: (callback) => { reads.copilotQuota += 1; callback(null, COPILOT_SUMMARY); },
    fetchCopilotBillingUsage: async () => { reads.copilotBilling += 1; return { items: [], timePeriod: null, scope: 'dev-example', error: null }; },
    fetchGrokBillingUsage: async () => { reads.grokBilling += 1; return null; },
    claudeAccountUsageService: {
      getAccountUsage: async () => { reads.claudeAccount += 1; return ACCOUNT; },
      peekAccountUsage: () => { peeks += 1; return reads.claudeAccount > 0 ? ACCOUNT : null; },
    },
    deepseekBalanceService: { getBalance: async () => { reads.deepseekBalance += 1; return DEEPSEEK_BALANCE; } },
    codexPlanAccount: { status: async () => ({ state: 'signed_in' }), readRateLimits: async () => { reads.codexLimits += 1; return codexLimits(42); } },
    extraDeps: {
      getCursorProviderSettings: () => ({ configured: true, enabled: true, model: 'composer-2', models: ['composer-2'] }),
      fetchCursorDashboardUsage: async () => { reads.cursorDashboard += 1; return null; },
      usageRelayId: () => 'relay-a',
    },
  });
  return { app, reads, peeks: () => peeks };
}

const NO_READS = { copilotQuota: 0, copilotBilling: 0, grokBilling: 0, cursorDashboard: 0, deepseekBalance: 0, claudeAccount: 0, codexLimits: 0 };

test('cached=1 with an empty relay cache reads no provider: the cards come back "not read yet"', async () => {
  const { app, reads, peeks } = setupWithReaderSpies();
  const res = await getUsage(app, { cached: '1' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(reads, NO_READS);
  assert.deepEqual(res.body.live, []);
  assert.equal(res.body.relayId, 'relay-a');
  // The cards there are, each without a read time.
  const ids = res.body.providers.map((card) => card.provider);
  for (const id of ['github', 'claude', 'cursor', 'grok', 'deepseek', 'codex-plan']) {
    assert.ok(ids.includes(id), `${id} card`);
    assert.equal(res.body.fetchedAt[id], null, `${id} read time`);
  }
  const github = res.body.providers.find((card) => card.provider === 'github');
  assert.equal(github.status, 'error');
  assert.equal(github.message, tEn('planUsage.copilot.notReadYet'));
  // The Claude account came from the service's own kept answer (a peek, not a read).
  assert.equal(peeks(), 1);
  // Asked again: still nothing read, and nothing was put into the cache by the first call.
  const again = await getUsage(app, { cached: '1' });
  assert.deepEqual(reads, NO_READS);
  assert.equal(again.body.fetchedAt.github, null);
});

test('cached=1 with a filled relay cache reads no provider and answers the kept cards with their read times', async () => {
  const { app, reads } = setupWithReaderSpies();
  // Fill the relay's cache: every provider read live once.
  const filled = await getUsage(app);
  assert.equal(filled.statusCode, 200);
  assert.deepEqual(reads, { copilotQuota: 1, copilotBilling: 1, grokBilling: 1, cursorDashboard: 1, deepseekBalance: 1, claudeAccount: 1, codexLimits: 1 });
  const before = { ...reads };

  const res = await getUsage(app, { cached: '1' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(reads, before);
  assert.deepEqual(res.body.live, []);
  // The kept readings, at the times they were read.
  for (const id of ['github', 'cursor', 'grok']) assert.equal(res.body.fetchedAt[id], filled.body.fetchedAt[id], `${id} read time`);
  assert.equal(typeof res.body.fetchedAt.github, 'string');
  assert.equal(res.body.fetchedAt.claude, ACCOUNT.fetchedAt);
  assert.equal(res.body.fetchedAt.deepseek, DEEPSEEK_BALANCE.fetchedAt);
  const github = res.body.providers.find((card) => card.provider === 'github');
  assert.equal(github.status, filled.body.providers.find((card) => card.provider === 'github').status);
  assert.equal(github.status, 'ok');
  assert.equal(res.body.providers.find((card) => card.provider === 'codex-plan').meters[0].used, 42);
});

test('cached=1 with an empty relay cache: the Cursor, Grok and DeepSeek cards carry their stored snapshot\'s time', async () => {
  const { app, planUsageService } = setup({
    cloudEnabled: false,
    grokEnabled: true,
    deepseekEnabled: true,
    fetchGrokBillingUsage: async () => { throw new Error('not read'); },
    deepseekBalanceService: { getBalance: async () => { throw new Error('not read'); } },
    extraDeps: {
      getCursorProviderSettings: () => ({ configured: true, enabled: true, model: 'composer-2', models: ['composer-2'] }),
      fetchCursorDashboardUsage: async () => { throw new Error('not read'); },
    },
  });
  planUsageService.recordCursorUsageReport({ agentId: 'a1', agentCreated: true, model: 'composer-2.5', rawCostCents: 100, capturedAt: '2026-10-02T09:20:00.000Z' }, { resetDay: 1 });
  planUsageService.saveSnapshot('grok', { totalCostUsd: 0.1, modelUsage: [] }, { source: 'worker', capturedAt: '2026-10-02T09:30:00.000Z' });
  planUsageService.recordDeepSeekUsageReport({
    conversationId: 'conv-ds',
    nativeSessionId: 'native-1',
    at: '2026-10-02T09:00:00.000Z',
    totals: [{ model: 'deepseek-flash', hitTokens: 0, missTokens: 1000, outputTokens: 1000 }],
  });
  const res = await getUsage(app, { cached: '1' });
  assert.deepEqual(res.body.live, []);
  for (const id of ['cursor', 'grok', 'deepseek']) {
    const card = res.body.providers.find((entry) => entry.provider === id);
    assert.ok(card.capturedAt, `${id} card time`);
    assert.notEqual(card.source, 'live', `${id}: no live figure`);
    assert.equal(res.body.fetchedAt[id], card.capturedAt, `${id} read time`);
  }
  assert.equal(res.body.fetchedAt.cursor, '2026-10-02T09:20:00.000Z');
  assert.equal(res.body.fetchedAt.grok, '2026-10-02T09:30:00.000Z');
});

test('providers=X with cached=1 reads X alone, also on a relay that has read nothing yet', async () => {
  const { app, reads } = setupWithReaderSpies();
  const res = await getUsage(app, { providers: 'deepseek', cached: '1' });
  assert.deepEqual(reads, { ...NO_READS, deepseekBalance: 1 });
  assert.deepEqual(res.body.live, ['deepseek']);
  assert.equal(res.body.fetchedAt.deepseek, DEEPSEEK_BALANCE.fetchedAt);
  assert.equal(res.body.fetchedAt.github, null);
  // Without the flag the same call fills the cards the relay has no answer for (as before).
  const { app: plain, reads: plainReads } = setupWithReaderSpies();
  await getUsage(plain, { providers: 'deepseek' });
  assert.deepEqual(plainReads, { ...NO_READS, copilotQuota: 1, copilotBilling: 1, grokBilling: 1, cursorDashboard: 1, deepseekBalance: 1 });
});

test('the answer names its relay: the id, or an empty one on a relay that has none', async () => {
  const { app } = setup({});
  assert.equal((await getUsage(app, { cached: '1' })).body.relayId, '');
  const broken = setup({ extraDeps: { usageRelayId: () => { throw new Error('no registry'); } } });
  assert.equal((await getUsage(broken.app, { cached: '1' })).body.relayId, '');
});

test('the cards are built in the locale the page asks in: a supported one as matched, anything else English', async () => {
  const { app, planUsageService } = setup({ cloudEnabled: false });
  const seen = [];
  const build = planUsageService.buildReport;
  planUsageService.buildReport = (options) => {
    seen.push(options.locale);
    return build(options);
  };
  for (const locale of ['de', 'de-AT', 'zh-Hant-HK', 'ja', 'xx-YY', '<b>', '', undefined]) {
    await getUsage(app, { cached: '1', ...(locale === undefined ? {} : { locale }) });
  }
  assert.deepEqual(seen, ['de', 'de', 'zh-TW', 'ja', 'en', 'en', 'en', 'en']);
});
