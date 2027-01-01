import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CODEX_PLAN_CHECK_FAILED,
  CODEX_PLAN_LIMITS_CHECK_ACTION,
  CODEX_PLAN_MAX_LIMITS,
  CODEX_PLAN_MAX_WINDOWS,
  CODEX_PLAN_NOT_READ,
  CODEX_PLAN_NOT_SIGNED_IN,
  codexPlanAccountOf,
  CODEX_PLAN_PROVIDER_ID,
  CODEX_PLAN_RATE_LIMITS_ROUTE,
  CODEX_PLAN_SHARED_NOTE,
  CODEX_PLAN_USAGE_URL,
  buildCodexPlanCard,
  codexPlanLimitReset,
  codexPreferredLimit,
  codexWindowLabel,
  createCodexPlanUsage,
  isCodexSignedOutError,
  mergeCodexPlanRateLimits,
} from './plan-usage-codex-plan.mjs';
import { OPENAI_CODEX_ROUTES } from '../openai-codex-worker/codex-turn-runner.mjs';
import { tEn } from '../public/app/i18n-test-helper.mjs';

const FIVE_HOUR = tEn('planUsage.codexPlan.window.fiveHour');
const WEEKLY = tEn('planUsage.codexPlan.window.weekly');
const credits = (count) => tEn('planUsage.codexPlan.credits.balance', { count });
const usageSource = (plan) => tEn('planUsage.codexPlan.usageSource', { plan });

const NOW = Date.parse('2026-06-01T12:00:00.000Z');
const IN_ONE_HOUR = Math.floor(NOW / 1000) + 3600;
const IN_THREE_DAYS = Math.floor(NOW / 1000) + 3 * 86400;

function snapshot({ limitId = 'codex', primary = null, secondary = null, planType = null, rateLimitReachedType = null } = {}) {
  return { limitId, primary, secondary, planType, credits: null, rateLimitReachedType };
}

function storedRow(payload, capturedAt = new Date(NOW).toISOString()) {
  return { payload, source: payload?.readSource || 'worker', capturedAt, error: null };
}

function memoryService() {
  const rows = new Map();
  return {
    rows,
    saveSnapshot(provider, payload, { source, error = null, capturedAt }) { rows.set(provider, { payload, source, error, capturedAt }); },
    readSnapshot(provider) { return rows.get(provider) || null; },
  };
}

test('the worker route constant is the one the runner posts to', () => {
  assert.equal(OPENAI_CODEX_ROUTES.rateLimits, CODEX_PLAN_RATE_LIMITS_ROUTE);
  assert.equal(CODEX_PLAN_PROVIDER_ID, 'codex-plan');
});

test('window labels go by length, unknown lengths by their size', () => {
  assert.equal(codexWindowLabel(300), FIVE_HOUR);
  assert.equal(codexWindowLabel(10080), WEEKLY);
  assert.equal(codexWindowLabel(2880), tEn('planUsage.codexPlan.window.days', { count: 2 }));
  assert.equal(codexWindowLabel(120), tEn('planUsage.codexPlan.window.hours', { count: 2 }));
  assert.equal(codexWindowLabel(90), tEn('planUsage.codexPlan.window.minutes', { count: 90 }));
  assert.equal(codexWindowLabel(null), tEn('planUsage.codexPlan.window.limit'));
});

test('windows map by duration, not by slot position', () => {
  const merged = mergeCodexPlanRateLimits(null, {
    rateLimits: snapshot({
      primary: { usedPercent: 70, windowDurationMins: 10080, resetsAt: IN_THREE_DAYS },
      secondary: { usedPercent: 20, windowDurationMins: 300, resetsAt: IN_ONE_HOUR },
    }),
  }, { at: new Date(NOW).toISOString() });
  const card = buildCodexPlanCard({ enabled: true, snapshot: storedRow(merged), nowMs: NOW });
  assert.deepEqual(card.meters.map((m) => [m.id, m.label, m.used, m.remaining]), [
    ['codex-plan-window-300', FIVE_HOUR, 20, 80],
    ['codex-plan-window-10080', WEEKLY, 70, 30],
  ]);
  assert.equal(card.meters[0].resetAt, new Date(IN_ONE_HOUR * 1000).toISOString());
  assert.equal(card.meters[0].unit, 'percent');
});

test('an unknown window length is listed by its length after the known ones', () => {
  const merged = mergeCodexPlanRateLimits(null, {
    rateLimits: snapshot({ primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: IN_ONE_HOUR }, secondary: { usedPercent: 9, windowDurationMins: 43200, resetsAt: IN_THREE_DAYS } }),
  });
  const card = buildCodexPlanCard({ enabled: true, snapshot: storedRow(merged), nowMs: NOW });
  assert.deepEqual(card.meters.map((m) => m.label), [FIVE_HOUR, tEn('planUsage.codexPlan.window.days', { count: 30 })]);
});

test('sparse updates: a null field keeps the stored value', () => {
  const first = mergeCodexPlanRateLimits(null, {
    rateLimits: snapshot({ planType: 'plus', primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: IN_ONE_HOUR }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: IN_THREE_DAYS } }),
  });
  const second = mergeCodexPlanRateLimits(first, {
    rateLimits: snapshot({ planType: null, primary: { usedPercent: 15, windowDurationMins: null, resetsAt: null }, secondary: null }),
  });
  const limit = codexPreferredLimit(second);
  assert.equal(limit.planType, 'plus');
  assert.deepEqual(limit.windows['300'], { usedPercent: 15, windowDurationMins: 300, resetsAt: IN_ONE_HOUR });
  assert.deepEqual(limit.windows['10080'], { usedPercent: 40, windowDurationMins: 10080, resetsAt: IN_THREE_DAYS });
  assert.equal(mergeCodexPlanRateLimits(first, {}), null);
});

test('rateLimitsByLimitId.codex wins over another limit', () => {
  const merged = mergeCodexPlanRateLimits(null, {
    rateLimits: snapshot({ limitId: 'other', primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }),
    rateLimitsByLimitId: {
      other: snapshot({ limitId: 'other', primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }),
      codex: snapshot({ primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }),
    },
  });
  assert.equal(codexPreferredLimit(merged).windows['300'].usedPercent, 12);
  const card = buildCodexPlanCard({ enabled: true, snapshot: storedRow(merged), nowMs: NOW });
  assert.equal(card.meters[0].used, 12);
});

test('no data: the card says the limits are not read yet and offers Check now', () => {
  const card = buildCodexPlanCard({ enabled: true, snapshot: null, nowMs: NOW });
  assert.equal(card.provider, 'codex-plan');
  assert.equal(card.status, 'unavailable');
  assert.equal(card.message, CODEX_PLAN_NOT_READ);
  assert.deepEqual(card.meters, []);
  assert.equal(card.actions[0].id, CODEX_PLAN_LIMITS_CHECK_ACTION);
  assert.equal(card.actions[0].label, tEn('planUsage.codexPlan.check.now'));
  assert.equal(buildCodexPlanCard({ enabled: false, snapshot: null, nowMs: NOW }), null);
  assert.equal(buildCodexPlanCard({ enabled: true, checking: true, nowMs: NOW }).actions[0].label, tEn('planUsage.codexPlan.check.checking'));
  assert.deepEqual(buildCodexPlanCard({ enabled: true, canCheck: false, nowMs: NOW }).actions, []);
});

test('not signed in: the card is hidden; signed in again since, it shows with Check now', () => {
  const payload = { version: 1, limits: {}, readAt: null, readSource: null, lastCheck: { ok: false, at: new Date(NOW).toISOString(), code: 'signed_out', message: CODEX_PLAN_NOT_SIGNED_IN } };
  assert.equal(buildCodexPlanCard({ enabled: true, snapshot: storedRow(payload), nowMs: NOW }), null);
  assert.equal(buildCodexPlanCard({ enabled: true, snapshot: null, signedIn: false, nowMs: NOW }), null);
  const again = buildCodexPlanCard({ enabled: true, snapshot: storedRow(payload), signedIn: true, nowMs: NOW });
  assert.equal(again.message, CODEX_PLAN_NOT_READ);
  assert.equal(again.actions[0].id, CODEX_PLAN_LIMITS_CHECK_ACTION);
});

test('stale: a reading older than 5 minutes is marked and noted; a lapsed window shows 0 %', () => {
  const at = new Date(NOW - 6 * 60_000).toISOString();
  const merged = mergeCodexPlanRateLimits(null, {
    rateLimits: snapshot({ planType: 'pro', rateLimitReachedType: 'primary', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.floor(NOW / 1000) - 60 }, secondary: { usedPercent: 50, windowDurationMins: 10080, resetsAt: IN_THREE_DAYS } }),
  }, { at });
  const card = buildCodexPlanCard({ enabled: true, snapshot: storedRow(merged, at), nowMs: NOW });
  assert.equal(card.stale, true);
  assert.ok(card.notes.some((n) => n.id === 'codex-plan-stale'));
  assert.ok(!card.notes.some((n) => n.id === 'codex-plan-limit-reached'));
  assert.equal(card.label, 'Codex · Pro');
  assert.equal(card.meters[0].used, 0);
  assert.equal(card.meters[0].resetAt, null);
  assert.equal(card.meters[1].used, 50);
  assert.equal(JSON.stringify(card).includes('@'), false);
});

test('signed-out errors are recognised', () => {
  assert.equal(isCodexSignedOutError({ code: 'signed_out' }), true);
  assert.equal(isCodexSignedOutError(new Error('401 Unauthorized')), true);
  assert.equal(isCodexSignedOutError(new Error('socket hang up')), false);
});

test('recordUpdate merges a worker update into the stored row', () => {
  const service = memoryService();
  const usage = createCodexPlanUsage({ planUsageService: service, now: () => NOW });
  usage.recordUpdate({ rateLimits: snapshot({ primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) });
  usage.recordUpdate({ rateLimits: snapshot({ primary: null, secondary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: IN_THREE_DAYS } }) });
  const row = service.readSnapshot('codex-plan');
  assert.equal(row.source, 'worker');
  assert.deepEqual(Object.keys(codexPreferredLimit(row.payload).windows).sort(), ['10080', '300']);
  assert.equal(usage.recordUpdate({}), null);
});

test('check reads through the account seam; signed out and failures are stored', async () => {
  const service = memoryService();
  let calls = 0;
  const account = {
    async status() { return { state: 'signed_in' }; },
    async readRateLimits() { calls += 1; return { rateLimits: snapshot({ planType: 'plus', primary: { usedPercent: 33, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }; },
  };
  const usage = createCodexPlanUsage({ planUsageService: service, account, now: () => NOW });
  const [a, b] = await Promise.all([usage.check(), usage.check()]);
  assert.equal(calls, 1);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(service.readSnapshot('codex-plan').source, 'live');
  assert.equal(usage.buildCard({ enabled: true }).meters[0].used, 33);

  const signedOut = createCodexPlanUsage({ planUsageService: service, account: { status: async () => ({ state: 'signed_out' }), readRateLimits: async () => assert.fail('not called') }, now: () => NOW });
  assert.equal((await signedOut.check()).code, 'signed_out');
  assert.equal(signedOut.buildCard({ enabled: true }), null);

  const failing = createCodexPlanUsage({ planUsageService: service, account: { readRateLimits: async () => { throw new Error('app-server gone'); } }, now: () => NOW });
  const failed = await failing.check();
  assert.equal(failed.code, 'failed');
  const card = failing.buildCard({ enabled: true });
  assert.equal(card.meters[0].used, 33);
  assert.ok(card.notes.some((n) => n.id === 'codex-plan-check-error' && n.text.includes(CODEX_PLAN_CHECK_FAILED) && !n.text.includes('app-server gone')));

  const none = createCodexPlanUsage({ planUsageService: memoryService(), now: () => NOW });
  assert.equal((await none.check()).code, 'unavailable');
});

test('refreshIfDue reads on the first open, then not again within a minute or while fresh', async () => {
  const service = memoryService();
  let clock = NOW;
  let calls = 0;
  const account = { async readRateLimits() { calls += 1; return { rateLimits: snapshot({ primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }; } };
  const usage = createCodexPlanUsage({ planUsageService: service, account, now: () => clock });
  assert.equal(await usage.refreshIfDue({ enabled: true }), true);
  assert.equal(calls, 1);
  clock += 30_000;
  assert.equal(await usage.refreshIfDue({ enabled: true }), false);
  clock += 60_000;
  assert.equal(await usage.refreshIfDue({ enabled: true }), false);
  clock += 5 * 60_000;
  assert.equal(await usage.refreshIfDue({ enabled: true }), true);
  assert.equal(calls, 2);
  const off = createCodexPlanUsage({ planUsageService: memoryService(), account, now: () => clock });
  assert.equal(await off.refreshIfDue({ enabled: false }), false);
});

test('refreshIfDue waits at most the timeout for a slow read', async () => {
  let release;
  const account = { readRateLimits: () => new Promise((resolve) => { release = resolve; }) };
  const usage = createCodexPlanUsage({ planUsageService: memoryService(), account, now: () => NOW, timeoutMs: 5 });
  // The wait's timer is unref'd and the read never settles by itself: without
  // a ref'd handle Node ends the event loop before the timeout fires.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    assert.equal(await usage.refreshIfDue({ enabled: true }), true);
    assert.equal(usage.checking(), true);
    assert.equal(usage.buildCard({ enabled: true }).actions[0].label, tEn('planUsage.codexPlan.check.checking'));
    release({ rateLimits: snapshot({ primary: { usedPercent: 2, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) });
    await usage.check();
  } finally {
    clearInterval(keepAlive);
  }
});

test('the card follows the locale: en and no locale give the same text, a locale without a catalog falls back to English', async () => {
  const payload = mergeCodexPlanRateLimits(null, { rateLimits: { ...snapshot({ planType: 'plus', rateLimitReachedType: 'primary', primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: IN_ONE_HOUR }, secondary: { usedPercent: 40, windowDurationMins: 2880, resetsAt: IN_THREE_DAYS } }), credits: { hasCredits: true, unlimited: false, balance: '3' } } });
  payload.lastCheck = { ok: false, at: new Date(NOW).toISOString(), code: 'empty', message: 'x' };
  const build = (extra) => buildCodexPlanCard({ enabled: false, snapshot: storedRow(payload), nowMs: NOW, ...extra });
  const plain = build({});
  assert.deepEqual(build({ locale: 'en' }), plain);
  assert.deepEqual(build({ locale: 'pt' }), plain);
  assert.ok(plain.notes.some((note) => note.text === tEn('planUsage.codexPlan.lastCheck.text', { reason: tEn('planUsage.codexPlan.check.empty') })));
  assert.equal(plain.message, tEn('planUsage.codexPlan.switchedOff', { provider: 'Codex' }));

  const service = memoryService();
  service.saveSnapshot('codex-plan', payload, { source: 'worker', capturedAt: new Date(NOW).toISOString() });
  const usage = createCodexPlanUsage({ planUsageService: service, account: null, now: () => NOW });
  assert.deepEqual(usage.buildCard({ enabled: true, locale: 'pt' }), usage.buildCard({ enabled: true }));
});

test('relay_tool usage lists the Codex meters and names no account', async () => {
  const { usageCard } = await import('./remote-relay-info.mjs');
  const merged = mergeCodexPlanRateLimits(null, {
    rateLimits: snapshot({ planType: 'plus', primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: IN_ONE_HOUR }, secondary: { usedPercent: 70, windowDurationMins: 10080, resetsAt: IN_THREE_DAYS } }),
  });
  const card = usageCard(buildCodexPlanCard({ enabled: true, snapshot: storedRow(merged), nowMs: NOW }));
  assert.equal(card.provider, 'codex-plan');
  assert.equal(card.plan, 'Plus');
  assert.deepEqual(card.meters.map((meter) => meter.label), [FIVE_HOUR, WEEKLY]);
  assert.equal(JSON.stringify(card).includes('@'), false);
});

test('OpenAI wording: source line, both limits as meters with what is left, the shared note and Manage usage', () => {
  const payload = mergeCodexPlanRateLimits(null, {
    rateLimits: snapshot({
      planType: 'plus',
      primary: { usedPercent: 7, windowDurationMins: 300, resetsAt: IN_ONE_HOUR },
      secondary: { usedPercent: 2, windowDurationMins: 10080, resetsAt: IN_THREE_DAYS },
    }),
  }, { at: new Date(NOW).toISOString() });
  const card = buildCodexPlanCard({ enabled: true, snapshot: storedRow(payload), nowMs: NOW });
  assert.equal(card.notes[0].text, usageSource('Plus'));
  assert.deepEqual(card.meters.map((m) => [m.label, m.remaining, m.unit]), [[FIVE_HOUR, 93, 'percent'], [WEEKLY, 98, 'percent']]);
  assert.ok(card.notes.some((note) => note.id === 'codex-plan-shared' && note.text === CODEX_PLAN_SHARED_NOTE));
  assert.equal(CODEX_PLAN_SHARED_NOTE, tEn('planUsage.codexPlan.sharedNote'));
  assert.deepEqual(card.links, [{ label: tEn('planUsage.codexPlan.manageUsageLink'), url: CODEX_PLAN_USAGE_URL }]);
  assert.equal(CODEX_PLAN_USAGE_URL, 'https://chatgpt.com/settings/usage');
  assert.ok(!card.notes.some((note) => note.id === 'codex-plan-credits'), 'no credits row when the limits carry none');
  // A plan named "unknown" gives no source line; two-word plans read as words.
  const unknown = mergeCodexPlanRateLimits(null, { rateLimits: snapshot({ planType: 'unknown', primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) });
  assert.ok(!buildCodexPlanCard({ enabled: true, snapshot: storedRow(unknown), nowMs: NOW }).notes.some((note) => note.id === 'codex-plan-source'));
  const edu = mergeCodexPlanRateLimits(null, { rateLimits: snapshot({ planType: 'edu_plus', primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) });
  assert.equal(buildCodexPlanCard({ enabled: true, snapshot: storedRow(edu), nowMs: NOW }).notes[0].text, usageSource('Edu Plus'));
  // The one formatter: a raw usage-based id reads as its plan.
  const ent = mergeCodexPlanRateLimits(null, { rateLimits: snapshot({ planType: 'enterprise_cbp_usage_based', primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) });
  assert.equal(buildCodexPlanCard({ enabled: true, snapshot: storedRow(ent), nowMs: NOW }).notes[0].text, usageSource('Enterprise'));
});

test('Credits only when the limits carry credits; a sparse update keeps them', () => {
  const withCredits = (credits) => ({ rateLimits: { ...snapshot({ planType: 'plus', primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }), credits } });
  const credit = (payload) => buildCodexPlanCard({ enabled: true, snapshot: storedRow(payload), nowMs: NOW }).notes.find((note) => note.id === 'codex-plan-credits');
  const valueOf = (credits) => credit(mergeCodexPlanRateLimits(null, withCredits(credits)))?.value;
  // No balance named: no credits row (not "0 credits").
  assert.equal(valueOf({ hasCredits: false, unlimited: false, balance: null }), undefined);
  assert.equal(valueOf({ hasCredits: true, unlimited: false, balance: null }), undefined);
  const five = mergeCodexPlanRateLimits(null, withCredits({ hasCredits: true, unlimited: false, balance: '5' }));
  assert.deepEqual([credit(five).label, credit(five).value], [tEn('planUsage.codexPlan.credits.label'), credits(5)]);
  assert.equal(valueOf({ hasCredits: true, unlimited: false, balance: '12.5' }), credits(12.5));
  assert.equal(valueOf({ hasCredits: true, unlimited: false, balance: '1' }), credits(1));
  assert.equal(valueOf({ hasCredits: true, unlimited: false, balance: '0' }), credits(0));
  // The plural follows the number shown.
  assert.equal(valueOf({ hasCredits: true, unlimited: false, balance: '0.999' }), credits(1));
  assert.equal(valueOf({ hasCredits: true, unlimited: false, balance: '1.004' }), credits(1));
  assert.equal(valueOf({ hasCredits: true, unlimited: true, balance: null }), tEn('planUsage.codexPlan.credits.unlimited'));
  const kept = mergeCodexPlanRateLimits(five, withCredits(null));
  assert.equal(credit(kept).value, credits(5));
});

test('the source line names the plan account/read gives over the one in the limits', async () => {
  const service = memoryService();
  const account = {
    async status() { return { state: 'signed_in', account: { type: 'chatgpt', planType: 'pro' } }; },
    async readRateLimits() { return { rateLimits: snapshot({ planType: 'plus', primary: { usedPercent: 3, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }; },
  };
  const usage = createCodexPlanUsage({ planUsageService: service, account, now: () => NOW });
  await usage.check();
  assert.equal(usage.buildCard({ enabled: true }).notes[0].text, usageSource('Pro'));
  // A worker update afterwards keeps the account's plan.
  usage.recordUpdate({ rateLimits: snapshot({ primary: { usedPercent: 4, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) });
  assert.equal(usage.buildCard({ enabled: true }).notes[0].text, usageSource('Pro'));
});

test('codex-account.mjs answers: a refusal object, not a throw; signed out on disk starts no Codex; messages are scrubbed', async () => {
  const service = memoryService();
  let onDisk = true;
  let answer = { ok: false, code: 'codex-plan.host_failed', message: 'Codex failed near eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl and https://auth.example.com/x' };
  const account = {
    signedInOnDisk: () => onDisk,
    status: async () => ({ state: 'signed_in', planType: 'plus', plan: 'Plus' }),
    readRateLimits: async () => answer,
  };
  const usage = createCodexPlanUsage({ planUsageService: service, account, now: () => NOW });
  const failed = await usage.check();
  assert.equal(failed.code, 'failed');
  assert.ok(!failed.message.includes('eyJzdWIi') && !failed.message.includes('auth.example.com'), failed.message);
  answer = { ok: false, code: 'codex-plan.refresh_failed', message: 'Sign in to Codex again.' };
  assert.equal((await usage.check()).code, 'signed_out');
  answer = { ok: true, rateLimits: snapshot({ planType: 'plus', primary: { usedPercent: 8, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }), rateLimitsByLimitId: null };
  assert.equal((await usage.check()).ok, true);
  assert.equal(usage.buildCard({ enabled: true }).label, 'Codex · Plus');
  onDisk = false;
  account.status = async () => assert.fail('no Codex start while signed out on disk');
  assert.equal((await usage.check()).code, 'signed_out');
  assert.equal(await usage.refreshIfDue({ enabled: true }), false);
  assert.equal(usage.buildCard({ enabled: true }), null);
});

test('codexPlanAccountOf: null without a host; otherwise each call asks the host the provider holds now', async () => {
  assert.equal(codexPlanAccountOf(() => null), null);
  assert.equal(codexPlanAccountOf(() => { throw new Error('no data dir'); }), null);
  const calls = [];
  const host = { signedInOnDisk: () => true, status: async () => { calls.push('status'); return { state: 'signed_in' }; }, readRateLimits: async () => { calls.push('limits'); return { ok: true }; } };
  const seam = codexPlanAccountOf(() => host);
  assert.equal(seam.signedInOnDisk(), true);
  await seam.status();
  await seam.readRateLimits();
  assert.deepEqual(calls, ['status', 'limits']);
});

// Fix round (checker findings): one test per finding.

test('P2-1 limit reached: a full read replaces it, an explicit null clears it, a missing field keeps it', () => {
  const at = new Date(NOW).toISOString();
  const reached = mergeCodexPlanRateLimits(null, { rateLimits: snapshot({ rateLimitReachedType: 'primary', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }, { at });
  assert.equal(codexPreferredLimit(reached).rateLimitReachedType, 'primary');
  const sparse = { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } };
  assert.equal(codexPreferredLimit(mergeCodexPlanRateLimits(reached, { rateLimits: sparse }, { at })).rateLimitReachedType, 'primary');
  const cleared = mergeCodexPlanRateLimits(reached, { rateLimits: snapshot({ rateLimitReachedType: null, primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }, { at });
  assert.equal(codexPreferredLimit(cleared).rateLimitReachedType, null);
  const live = mergeCodexPlanRateLimits(reached, { rateLimits: sparse }, { at, source: 'live' });
  assert.equal(codexPreferredLimit(live).rateLimitReachedType, null);
  const card = buildCodexPlanCard({ enabled: true, snapshot: storedRow(cleared), nowMs: NOW });
  assert.ok(!card.notes.some((n) => n.id === 'codex-plan-limit-reached'));
});

test('P2-2 an update without limitId goes to the limit the card shows', () => {
  const at = new Date(NOW).toISOString();
  const first = mergeCodexPlanRateLimits(null, { rateLimitsByLimitId: { codex: snapshot({ primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) } }, { at });
  const later = new Date(NOW + 60_000).toISOString();
  const second = mergeCodexPlanRateLimits(first, { rateLimits: snapshot({ limitId: null, primary: { usedPercent: 55, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }, { at: later });
  assert.deepEqual(Object.keys(second.limits), ['codex']);
  const card = buildCodexPlanCard({ enabled: true, snapshot: storedRow(second), nowMs: NOW + 60_000 });
  assert.equal(card.meters[0].used, 55);
  assert.equal(second.readAt, later);
});

test('P2-3 after a signed_out check, a fresh worker update or a sign-in on disk brings the card back', async () => {
  const service = memoryService();
  let onDisk = null;
  const account = {
    signedInOnDisk: () => onDisk,
    status: async () => ({ state: 'signed_out' }),
    readRateLimits: async () => ({ rateLimits: snapshot({ primary: { usedPercent: 3, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }),
  };
  let clock = NOW;
  const usage = createCodexPlanUsage({ planUsageService: service, account: { status: account.status, readRateLimits: account.readRateLimits }, now: () => clock });
  assert.equal((await usage.check()).code, 'signed_out');
  assert.equal(usage.buildCard({ enabled: true }), null);
  usage.recordUpdate({ rateLimits: snapshot({ primary: { usedPercent: 21, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) });
  assert.equal(service.readSnapshot('codex-plan').payload.lastCheck, null);
  const card = usage.buildCard({ enabled: true });
  assert.equal(card.meters[0].used, 21);
  assert.equal(card.actions[0].id, CODEX_PLAN_LIMITS_CHECK_ACTION);

  const disk = createCodexPlanUsage({ planUsageService: memoryService(), account, now: () => clock });
  onDisk = true;
  assert.equal((await disk.check()).code, 'signed_out');
  account.status = async () => ({ state: 'signed_in' });
  clock += 2 * 60_000;
  assert.equal(await disk.refreshIfDue({ enabled: true }), true);
  assert.equal(disk.buildCard({ enabled: true }).meters[0].used, 3);
});

test('P2-4 a resetsAt outside the Date range is dropped on intake and never breaks the card', () => {
  const at = new Date(NOW).toISOString();
  const merged = mergeCodexPlanRateLimits(null, { rateLimits: snapshot({ primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1e300 }, secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: -1e17 } }) }, { at });
  const limit = codexPreferredLimit(merged);
  assert.equal(limit.windows['300'].resetsAt, null);
  assert.equal(limit.windows['10080'].resetsAt, null);
  const card = buildCodexPlanCard({ enabled: true, snapshot: storedRow(merged), nowMs: NOW });
  assert.deepEqual(card.meters.map((m) => m.used), [10, 20]);
  const old = { version: 1, limits: { codex: { limitId: 'codex', windows: { 300: { usedPercent: 5, windowDurationMins: 300, resetsAt: 9e15 } }, slots: {} } }, readAt: at, readSource: 'worker', lastCheck: null };
  const oldCard = buildCodexPlanCard({ enabled: true, snapshot: storedRow(old), nowMs: NOW });
  assert.equal(oldCard.meters[0].resetAt, null);
});

test('P2-5 a raw account-host message never reaches the card or the check answer', async () => {
  const raw = 'spawn /home/dev/.codex/bin/codex failed: token sk-test-0000000000000000 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl';
  const answers = [
    async () => { throw new Error(raw); },
    async () => ({ ok: false, code: 'codex-plan.host_failed', message: raw }),
  ];
  for (const readRateLimits of answers) {
    const service = memoryService();
    const usage = createCodexPlanUsage({ planUsageService: service, account: { status: async () => ({ state: 'signed_in' }), readRateLimits }, now: () => NOW });
    const failed = await usage.check();
    assert.equal(failed.code, 'failed');
    assert.equal(failed.message, CODEX_PLAN_CHECK_FAILED);
    const text = JSON.stringify([failed, service.readSnapshot('codex-plan'), usage.buildCard({ enabled: true })]);
    for (const bit of ['/home/dev', 'sk-test', 'eyJzdWIi', 'spawn']) assert.equal(text.includes(bit), false, bit);
  }
  const statusError = createCodexPlanUsage({ planUsageService: memoryService(), account: { status: async () => ({ state: 'error', message: raw }), readRateLimits: async () => assert.fail('not read') }, now: () => NOW });
  assert.equal((await statusError.check()).message, CODEX_PLAN_CHECK_FAILED);
  const stored = { version: 1, limits: {}, readAt: null, readSource: null, lastCheck: { ok: false, at: new Date(NOW).toISOString(), code: 'failed', message: raw } };
  const card = buildCodexPlanCard({ enabled: true, snapshot: storedRow(stored), nowMs: NOW });
  assert.equal(JSON.stringify(card).includes('/home/dev'), false);
  assert.ok(card.notes.some((n) => n.id === 'codex-plan-check-error' && n.text.includes(CODEX_PLAN_CHECK_FAILED)));
});

test('P3 worker bodies: strings and counts are bounded, objects are never coerced', () => {
  const at = new Date(NOW).toISOString();
  const hostile = { toString: null, valueOf: null };
  assert.doesNotThrow(() => mergeCodexPlanRateLimits(null, { rateLimits: { limitId: hostile, planType: hostile, rateLimitReachedType: hostile, credits: { balance: hostile }, primary: { usedPercent: hostile, windowDurationMins: 300, resetsAt: hostile } } }, { at }));
  const odd = mergeCodexPlanRateLimits(null, { rateLimits: { limitId: 'codex', planType: hostile, rateLimitReachedType: hostile, primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } } }, { at });
  assert.equal(codexPreferredLimit(odd).planType, null);
  assert.equal(codexPreferredLimit(odd).rateLimitReachedType, null);
  assert.doesNotThrow(() => isCodexSignedOutError({ code: hostile, message: hostile }));
  const long = 'x'.repeat(5000);
  const bounded = mergeCodexPlanRateLimits(null, { rateLimits: snapshot({ planType: long, rateLimitReachedType: long, primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }, { at });
  assert.ok(codexPreferredLimit(bounded).planType.length <= 64);
  assert.ok(codexPreferredLimit(bounded).rateLimitReachedType.length <= 64);
  const many = {};
  for (let i = 0; i < 100; i += 1) many['limit' + i] = snapshot({ limitId: 'limit' + i, primary: { usedPercent: 1, windowDurationMins: 1 + i, resetsAt: IN_ONE_HOUR } });
  let payload = mergeCodexPlanRateLimits(null, { rateLimitsByLimitId: many }, { at });
  assert.ok(Object.keys(payload.limits).length <= CODEX_PLAN_MAX_LIMITS);
  for (let i = 0; i < 100; i += 1) payload = mergeCodexPlanRateLimits(payload, { rateLimits: snapshot({ primary: { usedPercent: 1, windowDurationMins: 1000 + i, resetsAt: IN_ONE_HOUR } }) }, { at });
  for (const limit of Object.values(payload.limits)) assert.ok(Object.keys(limit.windows).length <= CODEX_PLAN_MAX_WINDOWS);
});

test('L-1 forget() empties the row; another account at a check drops the old figures', async () => {
  const service = memoryService();
  let email = 'first@example.com';
  let answer = { rateLimits: { limitId: 'codex', planType: 'plus', credits: { hasCredits: true, unlimited: false, balance: '5' }, rateLimitReachedType: 'primary', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: IN_ONE_HOUR }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: IN_THREE_DAYS } } };
  const account = { signedInOnDisk: () => true, status: async () => ({ state: 'signed_in', email }), readRateLimits: async () => answer };
  const usage = createCodexPlanUsage({ planUsageService: service, account, now: () => NOW });
  await usage.check();
  assert.ok(usage.buildCard({ enabled: true }).notes.some((n) => n.id === 'codex-plan-limit-reached'));
  email = 'second@example.com';
  answer = { rateLimits: { limitId: 'codex', planType: 'plus', credits: null, rateLimitReachedType: null, primary: { usedPercent: 2, windowDurationMins: 300, resetsAt: IN_ONE_HOUR }, secondary: null } };
  await usage.check();
  const card = usage.buildCard({ enabled: true });
  assert.deepEqual(card.meters.map((m) => m.used), [2]);
  assert.ok(!card.notes.some((n) => n.id === 'codex-plan-credits' || n.id === 'codex-plan-limit-reached'));
  assert.ok(!JSON.stringify(service.readSnapshot('codex-plan')).includes('example.com'));
  assert.equal(await usage.accountChanged(), false);
  email = 'third@example.com';
  assert.equal(await usage.accountChanged(), true);
  assert.deepEqual(service.readSnapshot('codex-plan').payload.limits, {});
  usage.recordUpdate({ rateLimits: snapshot({ primary: { usedPercent: 9, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) });
  assert.equal(usage.forget(), true);
  assert.deepEqual(service.readSnapshot('codex-plan').payload.limits, {});
  assert.equal(usage.buildCard({ enabled: true }).message, CODEX_PLAN_NOT_READ);
});

test('L-3 a fresh worker update clears any failed check note', async () => {
  const service = memoryService();
  const usage = createCodexPlanUsage({ planUsageService: service, account: { readRateLimits: async () => { throw new Error('gone'); } }, now: () => NOW });
  usage.recordUpdate({ rateLimits: snapshot({ primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) });
  assert.equal((await usage.check()).code, 'failed');
  assert.ok(usage.buildCard({ enabled: true }).notes.some((n) => n.id === 'codex-plan-check-error'));
  usage.recordUpdate({ rateLimits: snapshot({ primary: { usedPercent: 11, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) });
  assert.ok(!usage.buildCard({ enabled: true }).notes.some((n) => n.id === 'codex-plan-check-error'));
});

// Follow-up round: one test per finding, and the surviving mutants.

const at = () => new Date(NOW).toISOString();
const quietLogger = () => { const lines = []; return { lines, warn: (...args) => lines.push(args.join(' ')), info: () => {}, error: (...args) => lines.push(args.join(' ')) }; };

test('a. a worker update after sign-out is dropped; the next sign-in does not see it', () => {
  const service = memoryService();
  let onDisk = false;
  const usage = createCodexPlanUsage({ planUsageService: service, account: { signedInOnDisk: () => onDisk, readRateLimits: async () => ({}) }, now: () => NOW });
  assert.equal(usage.recordUpdate({ rateLimits: snapshot({ primary: { usedPercent: 33, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }), null);
  assert.equal(service.readSnapshot('codex-plan'), null);
  onDisk = true;
  assert.equal(usage.buildCard({ enabled: true }).message, CODEX_PLAN_NOT_READ);
  assert.ok(usage.recordUpdate({ rateLimits: snapshot({ primary: { usedPercent: 34, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }));
  assert.equal(usage.buildCard({ enabled: true }).meters[0].used, 34);
});

test('b. worker-only rows take the account key once known; a keyless row is dropped on an account change', async () => {
  const service = memoryService();
  let email = 'first@example.com';
  const account = { signedInOnDisk: () => true, status: async () => ({ state: 'signed_in', email }), readRateLimits: async () => ({ rateLimits: snapshot({ primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }) };
  const usage = createCodexPlanUsage({ planUsageService: service, account, now: () => NOW });
  // Before any check the key is unknown: the row names no account.
  usage.recordUpdate({ rateLimits: snapshot({ primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) });
  assert.equal(service.readSnapshot('codex-plan').payload.accountKey, null);
  // Another account signs in without a sign-out: the keyless figures cannot be the new account's.
  email = 'second@example.com';
  assert.equal(await usage.accountChanged(), true);
  assert.deepEqual(service.readSnapshot('codex-plan').payload.limits, {});
  // From now the key is known, so a worker-only row carries it, and a later change drops it.
  usage.recordUpdate({ rateLimits: snapshot({ primary: { usedPercent: 21, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) });
  const key = service.readSnapshot('codex-plan').payload.accountKey;
  assert.match(String(key), /^[0-9a-f]{16}$/);
  assert.equal(await usage.accountChanged(), false);
  email = 'third@example.com';
  assert.equal(await usage.accountChanged(), true);
  assert.deepEqual(service.readSnapshot('codex-plan').payload.limits, {});
  // forget() also drops the key a check named: a later worker row names no account.
  const fresh = createCodexPlanUsage({ planUsageService: memoryService(), account, now: () => NOW });
  await fresh.check();
  fresh.forget();
  const row = fresh.recordUpdate({ rateLimits: snapshot({ primary: { usedPercent: 7, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) });
  assert.equal(row.accountKey, null, 'forget() also forgets whose the figures were');
});

test('a failed limits read is logged by its code only: no body, no account data', async () => {
  const raw = 'spawn /home/dev/.codex/bin/codex failed for user@example.com';
  const cases = [
    [async () => ({ ok: false, code: 'codex-plan.host_failed', message: raw, email: 'user@example.com' }), 'codex-plan.host_failed'],
    [async () => { const error = new Error(raw); error.code = 'ECONNRESET'; throw error; }, 'ECONNRESET'],
    [async () => { throw new Error(raw); }, 'no code'],
    [async () => ({ ok: false, code: raw }), 'no code'],
  ];
  for (const [readRateLimits, code] of cases) {
    const logger = quietLogger();
    const usage = createCodexPlanUsage({ planUsageService: memoryService(), account: { status: async () => ({ state: 'signed_in', email: 'user@example.com' }), readRateLimits }, now: () => NOW, logger });
    await usage.check();
    assert.deepEqual(logger.lines, ['[codex-plan] limits read failed: ' + code]);
  }
  const logger = quietLogger();
  const statusError = createCodexPlanUsage({ planUsageService: memoryService(), account: { status: async () => ({ state: 'error', message: raw }), readRateLimits: async () => assert.fail('not read') }, now: () => NOW, logger });
  await statusError.check();
  assert.deepEqual(logger.lines, ['[codex-plan] limits read failed: status error']);
  const ok = quietLogger();
  const good = createCodexPlanUsage({ planUsageService: memoryService(), account: { status: async () => ({ state: 'signed_in' }), readRateLimits: async () => ({ rateLimits: snapshot({ primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }) }, now: () => NOW, logger: ok });
  await good.check();
  assert.deepEqual(ok.lines, []);
});

test('the window cap: one limit keeps at most the cap of lengths, and a known length still updates when full', () => {
  let payload = null;
  for (let i = 0; i < CODEX_PLAN_MAX_WINDOWS + 3; i += 1) {
    payload = mergeCodexPlanRateLimits(payload, { rateLimits: snapshot({ primary: { usedPercent: i, windowDurationMins: 100 + i, resetsAt: IN_ONE_HOUR } }) }, { at: at() });
  }
  const windows = codexPreferredLimit(payload).windows;
  assert.equal(Object.keys(windows).length, CODEX_PLAN_MAX_WINDOWS);
  assert.equal(windows['100'].usedPercent, 0);
  assert.equal(windows[String(100 + CODEX_PLAN_MAX_WINDOWS)], undefined);
  payload = mergeCodexPlanRateLimits(payload, { rateLimits: snapshot({ primary: { usedPercent: 77, windowDurationMins: 100, resetsAt: IN_ONE_HOUR } }) }, { at: at() });
  assert.equal(codexPreferredLimit(payload).windows['100'].usedPercent, 77);
  assert.equal(Object.keys(codexPreferredLimit(payload).windows).length, CODEX_PLAN_MAX_WINDOWS);
});

test('the used share is clamped to 0..100 on the card', () => {
  const merged = mergeCodexPlanRateLimits(null, { rateLimits: snapshot({ primary: { usedPercent: 150, windowDurationMins: 300, resetsAt: IN_ONE_HOUR }, secondary: { usedPercent: -20, windowDurationMins: 10080, resetsAt: IN_THREE_DAYS } }) }, { at: at() });
  const card = buildCodexPlanCard({ enabled: true, snapshot: storedRow(merged), nowMs: NOW });
  assert.deepEqual(card.meters.map((m) => [m.used, m.remaining]), [[100, 0], [0, 100]]);
});

test('refreshIfDue: signed out on disk never reads, even with an old reading and no recent attempt', async () => {
  const service = memoryService();
  let reads = 0;
  const old = mergeCodexPlanRateLimits(null, { rateLimits: snapshot({ primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }, { at: new Date(NOW - 60 * 60_000).toISOString() });
  service.saveSnapshot('codex-plan', old, { source: 'worker', capturedAt: old.readAt });
  let onDisk = false;
  const usage = createCodexPlanUsage({ planUsageService: service, account: { signedInOnDisk: () => onDisk, status: async () => ({ state: 'signed_in' }), readRateLimits: async () => { reads += 1; return { rateLimits: snapshot({ primary: { usedPercent: 6, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }; } }, now: () => NOW });
  assert.equal(await usage.refreshIfDue({ enabled: true }), false);
  assert.equal(reads, 0);
  onDisk = true;
  assert.equal(await usage.refreshIfDue({ enabled: true }), true);
  assert.equal(reads, 1);
});

test('refreshIfDue: a stored signed_out check while switched off and not known signed in reads nothing; switched on it reads', async () => {
  const service = memoryService();
  let reads = 0;
  const row = mergeCodexPlanRateLimits(null, { rateLimits: snapshot({ primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }, { at: new Date(NOW - 60 * 60_000).toISOString() });
  row.lastCheck = { ok: false, at: row.readAt, code: 'signed_out', message: 'x' };
  service.saveSnapshot('codex-plan', row, { source: 'live', capturedAt: row.readAt });
  const usage = createCodexPlanUsage({ planUsageService: service, account: { status: async () => ({ state: 'signed_in' }), readRateLimits: async () => { reads += 1; return { rateLimits: snapshot({ primary: { usedPercent: 6, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }; } }, now: () => NOW });
  assert.equal(await usage.refreshIfDue({ enabled: false }), false);
  assert.equal(reads, 0);
  assert.equal(await usage.refreshIfDue({ enabled: true }), true);
  assert.equal(reads, 1);
});

test('a check names the account even when its read fails: the same account is no change, and worker rows carry its key', async () => {
  const service = memoryService();
  const logger = quietLogger();
  const account = { signedInOnDisk: () => true, status: async () => ({ state: 'signed_in', email: 'user@example.com' }), readRateLimits: async () => ({ ok: false, code: 'codex-plan.host_failed' }) };
  const usage = createCodexPlanUsage({ planUsageService: service, account, now: () => NOW, logger });
  usage.recordUpdate({ rateLimits: snapshot({ primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) });
  assert.equal(service.readSnapshot('codex-plan').payload.accountKey, null);
  assert.equal((await usage.check()).ok, false);
  assert.equal(await usage.accountChanged(), false, 'the account the check named is the one signed in');
  assert.equal(service.readSnapshot('codex-plan').payload.limits.codex.windows['300'].usedPercent, 12, 'the figures stay');
  usage.recordUpdate({ rateLimits: snapshot({ primary: { usedPercent: 13, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) });
  assert.match(String(service.readSnapshot('codex-plan').payload.accountKey), /^[0-9a-f]{16}$/);
});

test('refreshIfDue tries at most once a minute while the reading stays old', async () => {
  const service = memoryService();
  const old = mergeCodexPlanRateLimits(null, { rateLimits: snapshot({ primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }, { at: new Date(NOW - 60 * 60_000).toISOString() });
  service.saveSnapshot('codex-plan', old, { source: 'worker', capturedAt: old.readAt });
  let clock = NOW;
  let reads = 0;
  const account = { signedInOnDisk: () => true, readRateLimits: async () => { reads += 1; return { ok: false, code: 'codex-plan.host_failed' }; } };
  const usage = createCodexPlanUsage({ planUsageService: service, account, now: () => clock, logger: quietLogger() });
  await usage.refreshIfDue({ enabled: true });
  assert.equal(reads, 1);
  clock += 30_000;
  assert.equal(await usage.refreshIfDue({ enabled: true }), false);
  assert.equal(reads, 1, 'no second try within the minute');
  clock += 31_000;
  await usage.refreshIfDue({ enabled: true });
  assert.equal(reads, 2, 'a minute on it tries again');
});

test('a failed check over stored limits: the live answer holds the old reading, its time is the reading\'s, not the check\'s', async () => {
  const service = memoryService();
  const readAt = new Date(NOW - 60 * 60_000).toISOString();
  const old = mergeCodexPlanRateLimits(null, { rateLimits: snapshot({ primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: IN_ONE_HOUR } }) }, { at: readAt });
  service.saveSnapshot('codex-plan', old, { source: 'worker', capturedAt: old.readAt });
  const account = { signedInOnDisk: () => true, readRateLimits: async () => ({ ok: false, code: 'codex-plan.host_failed' }) };
  const usage = createCodexPlanUsage({ planUsageService: service, account, now: () => NOW, logger: quietLogger() });
  await usage.refreshIfDue({ enabled: true });
  assert.equal(service.readSnapshot('codex-plan').payload.lastCheck.ok, false, 'the check failed');
  const card = usage.buildCard({ enabled: true, hasTurns: false });
  assert.equal(card.meters[0].used, 5, 'the stored limits stay');
  assert.equal(card.capturedAt, readAt);
});

test('codexPlanLimitReset names the used-up window with a reset ahead, the latest when several are', () => {
  const nowMs = Date.parse('2026-10-02T10:00:00.000Z');
  const at = (iso) => Date.parse(iso) / 1000;
  const reading = (primary, secondary) => mergeCodexPlanRateLimits(null, { rateLimits: { limitId: 'codex', primary, secondary } });
  const fiveHour = { usedPercent: 100, windowDurationMins: 300, resetsAt: at('2026-10-02T12:00:00.000Z') };
  const weekly = { usedPercent: 40, windowDurationMins: 10080, resetsAt: at('2026-10-06T10:00:00.000Z') };
  assert.deepEqual(codexPlanLimitReset(reading(fiveHour, weekly), nowMs), { resetAt: '2026-10-02T12:00:00.000Z', label: FIVE_HOUR });
  assert.deepEqual(codexPlanLimitReset(reading(fiveHour, { ...weekly, usedPercent: 100 }), nowMs), { resetAt: '2026-10-06T10:00:00.000Z', label: WEEKLY });
  // Nothing used up, a reset already past, no reading: none.
  assert.equal(codexPlanLimitReset(reading({ ...fiveHour, usedPercent: 99 }, weekly), nowMs), null);
  assert.equal(codexPlanLimitReset(reading({ ...fiveHour, resetsAt: at('2026-10-02T09:00:00.000Z') }, weekly), nowMs), null);
  assert.equal(codexPlanLimitReset(null, nowMs), null);
});
