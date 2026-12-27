import test from 'node:test';
import assert from 'node:assert/strict';

import { CODEX_COST_SOURCE, buildCodexContextUsage, codexCallCost, createCodexUsageLedger } from './codex-usage.mjs';
import { CODEX_PLAN_TURN_CODES, CODEX_TURN_CODES, classifyCodexFailure, codexErrorInfoOf, codexTerminalError } from './codex-errors.mjs';
import { TURN_TOKEN_COST_SOURCES, normalizeTurnTokenEntries } from '../../shared/turn-token-usage.mjs';
import { OPENAI_CODEX_CODES } from '../../shared/openai-codex.mjs';

const AT = '2026-12-26T12:00:00.000Z';

test('a tap call is priced on its own with the OpenAI table: fresh input = input − cached, the long-context tier per call', () => {
  const usage = { inputTokens: 100_000, cachedInputTokens: 40_000, outputTokens: 2_000, reasoningTokens: 500 };
  const priced = codexCallCost({ model: 'gpt-6.2-sol', usage, at: AT });
  assert.equal(priced.inputTokens, 60_000);
  assert.equal(priced.cacheReadTokens, 40_000);
  // 2 / 0.1 / 10 USD per million.
  assert.equal(Number(priced.costUsd.toFixed(6)), Number(((60_000 * 2 + 40_000 * 0.1 + 2_000 * 10) / 1e6).toFixed(6)));
  const long = codexCallCost({ model: 'gpt-6.2-sol', usage: { inputTokens: 300_000, cachedInputTokens: 0, outputTokens: 0 }, at: AT });
  assert.equal(Number(long.costUsd.toFixed(6)), Number(((300_000 * 4) / 1e6).toFixed(6)), 'above 272K the doubled input price');
  assert.equal(codexCallCost({ model: 'gpt-6.2-sol-2026-11-30', usage, at: AT }).model, 'gpt-6.2-sol', 'a dated snapshot prices as its base');
  // A model the table does not know is costUnknown, never the asked model's rate.
  const unknown = codexCallCost({ model: 'unknown-x', fallbackModel: 'gpt-6.2-sol', usage, at: AT });
  assert.deepEqual([unknown.model, unknown.costUsd], ['unknown-x', null]);
  const unknownSnapshot = codexCallCost({ model: 'unknown-x-2026-11-30', fallbackModel: 'gpt-6.2-sol', usage, at: AT });
  assert.deepEqual([unknownSnapshot.model, unknownSnapshot.costUsd], ['unknown-x-2026-11-30', null]);
  assert.equal(codexCallCost({ model: '', fallbackModel: 'gpt-6.2-sol', usage, at: AT }).model, 'gpt-6.2-sol', 'a call that named no model');
  assert.equal(codexCallCost({ model: 'unknown-x', usage, at: AT }).costUsd, null);
  assert.equal(codexCallCost({ model: 'gpt-6.2-sol', usage: { inputTokens: 10, cachedInputTokens: 50 }, at: AT }).inputTokens, 0, 'cached never above input');
});

test('the ledger sums calls per model (sub-agents included) until a booking takes them; the entries are valid bookings', () => {
  const ledger = createCodexUsageLedger({ now: () => new Date(AT) });
  ledger.record({ model: 'gpt-6.2-sol', usage: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 50, reasoningTokens: 10 } });
  ledger.record({ model: 'gpt-6.2-sol', usage: { inputTokens: 500, cachedInputTokens: 0, outputTokens: 20 } });
  ledger.record({ model: 'mystery', usage: { inputTokens: 5, outputTokens: 1 } });
  const taken = ledger.take();
  assert.equal(ledger.size(), 0);
  assert.deepEqual(taken.map((entry) => entry.model), ['gpt-6.2-sol', 'mystery']);
  assert.deepEqual({ ...taken[0], costUsd: undefined }, {
    model: 'gpt-6.2-sol', inputTokens: 1300, outputTokens: 70, cacheReadTokens: 200, cacheWriteTokens: 0, reasoningTokens: 10, costUsd: undefined, costSource: CODEX_COST_SOURCE,
  });
  assert.ok(taken[0].costUsd > 0);
  assert.equal(taken[1].costUsd, null);
  assert.equal(taken[1].costUnknown, true);
  assert.ok(TURN_TOKEN_COST_SOURCES.includes(CODEX_COST_SOURCE));
  const normalized = normalizeTurnTokenEntries(taken);
  assert.equal(normalized[0].costSource, CODEX_COST_SOURCE);
  assert.deepEqual(ledger.take(), []);
  const built = buildCodexContextUsage({ fill: { used: 136_000, size: 272_000 }, model: 'gpt-6.2-sol' });
  assert.equal(built.contextUsage.percentage, 50);
  assert.deepEqual(built.modelUsage, { 'gpt-6.2-sol': { contextWindow: 272_000 } });
  assert.equal(buildCodexContextUsage({ fill: null }), null);
});

test('Codex\'s failures → the OpenAI codes the page has buttons for, and Codex\'s own', () => {
  assert.deepEqual(codexErrorInfoOf({ httpConnectionFailed: { httpStatusCode: 502 } }), { kind: 'httpConnectionFailed', status: 502 });
  assert.equal(classifyCodexFailure({ codexErrorInfo: 'unauthorized', message: 'bad key' }).code, 'openai-api-key');
  assert.equal(classifyCodexFailure({ codexErrorInfo: 'unauthorized' }).isAuth, true);
  for (const info of ['usageLimitExceeded', 'apiKeySpendLimitExceeded', 'projectSpendLimitExceeded', 'organizationSpendLimitExceeded']) {
    assert.equal(classifyCodexFailure({ codexErrorInfo: info }).code, 'openai-quota', info);
  }
  assert.equal(classifyCodexFailure({ codexErrorInfo: 'rateLimitExceeded' }).code, 'openai-rate-limit');
  assert.equal(classifyCodexFailure({ codexErrorInfo: 'contextWindowExceeded' }).code, CODEX_TURN_CODES.contextWindow);
  assert.equal(classifyCodexFailure({ codexErrorInfo: 'modelNotFound' }).code, CODEX_TURN_CODES.modelUnavailable);
  assert.equal(classifyCodexFailure({ codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 401 } } }).code, 'openai-api-key');
  assert.equal(classifyCodexFailure({ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: null } } }).code, CODEX_TURN_CODES.network);
  assert.equal(classifyCodexFailure({ codexErrorInfo: 'other', tap: { status: 429, type: 'insufficient_quota' } }).code, 'openai-quota');
  assert.equal(classifyCodexFailure({ codexErrorInfo: 'other', tap: { status: 429, code: 'oar_spend_cap' } }).code, CODEX_TURN_CODES.spendCap);
  // The shapes the real 0.174.0 binary ends a turn with, against a fake upstream (Q5).
  assert.equal(classifyCodexFailure({ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } }, message: 'unexpected status 401 Unauthorized: Incorrect API key provided, url: http://127.0.0.1:1/v1/responses' }).code, 'openai-api-key');
  assert.equal(classifyCodexFailure({ codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } }, message: 'exceeded retry limit, last status: 429 Too Many Requests' }).code, 'openai-rate-limit');
  assert.equal(classifyCodexFailure({ codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: null } }, message: 'exceeded retry limit' }).code, CODEX_TURN_CODES.network);
  assert.equal(classifyCodexFailure({ codexErrorInfo: 'usageLimitExceeded', message: 'Quota exceeded. Check your plan and billing details.' }).code, 'openai-quota');
  assert.equal(classifyCodexFailure({ codexErrorInfo: 'internalServerError', message: 'We are currently experiencing high demand' }).code, CODEX_TURN_CODES.upstream);
  assert.equal(classifyCodexFailure({ message: 'Codex turn exceeded 60 s' }).isStalled, true);
  assert.equal(classifyCodexFailure({ code: OPENAI_CODEX_CODES.hash, message: 'hash' }).code, OPENAI_CODEX_CODES.hash);
  assert.equal(classifyCodexFailure({ message: 'something else' }).code, CODEX_TURN_CODES.turnError);
  const terminal = codexTerminalError(classifyCodexFailure({ codexErrorInfo: 'rateLimitExceeded', message: 'slow down' }), { id: 'm1' });
  assert.equal(terminal.kind, 'openai-codex-turn-failed');
  assert.equal(terminal.stableCode, 'openai-rate-limit');
  assert.equal(terminal.queueMessageId, 'm1');
  assert.ok(terminal.guidance);
});

test('a codex-plan chat\'s failures: a 401 is the sign-in ended, quota and usage limits are the plan\'s; never the key\'s or billing\'s text', () => {
  const plan = (failure) => classifyCodexFailure({ ...failure, plan: true });
  const noKeyText = (classified, label) => {
    assert.doesNotMatch(`${classified.message} ${classified.guidance || ''}`.replace(classified.message, ''), /API key|billing|spend cap|Providers → OpenAI API/i, label);
  };
  for (const failure of [
    { codexErrorInfo: 'unauthorized', message: 'unexpected status 401 Unauthorized' },
    { codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 401 } } },
    { codexErrorInfo: 'other', message: 'unexpected status 401 Unauthorized: Incorrect API key provided' },
  ]) {
    const classified = plan(failure);
    assert.equal(classified.code, CODEX_PLAN_TURN_CODES.signedOut, JSON.stringify(failure));
    assert.equal(classified.signedOut, true);
    assert.match(classified.guidance, /sign in to Codex again in Settings → Providers → Codex/);
    noKeyText(classified, '401');
  }
  for (const info of ['usageLimitExceeded', 'apiKeySpendLimitExceeded', 'sessionBudgetExceeded']) {
    const classified = plan({ codexErrorInfo: info, message: 'You have hit your usage limit.' });
    assert.equal(classified.code, CODEX_PLAN_TURN_CODES.usageLimit, info);
    assert.match(classified.guidance, /ChatGPT plan's Codex usage limit/);
    noKeyText(classified, info);
  }
  const quota = plan({ codexErrorInfo: 'other', tap: null, message: 'insufficient_quota: Quota exceeded. Check your plan and billing details.' });
  assert.equal(quota.code, CODEX_PLAN_TURN_CODES.usageLimit, 'OpenAI quota words in a plan chat');
  const limited = plan({ codexErrorInfo: 'rateLimitExceeded' });
  assert.equal(limited.code, CODEX_PLAN_TURN_CODES.rateLimit);
  noKeyText(limited, 'rate limit');
  assert.match(plan({ codexErrorInfo: 'modelNotFound' }).guidance, /ChatGPT plan does not offer this model/);
  assert.equal(plan({ codexErrorInfo: 'contextWindowExceeded' }).code, CODEX_TURN_CODES.contextWindow, 'the rest as for a key chat');
  // A key chat keeps OpenAI's codes.
  assert.equal(classifyCodexFailure({ codexErrorInfo: 'unauthorized' }).code, 'openai-api-key');
  assert.equal(classifyCodexFailure({ codexErrorInfo: 'usageLimitExceeded' }).code, 'openai-quota');
});
