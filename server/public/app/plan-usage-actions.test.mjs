import test from 'node:test';
import assert from 'node:assert/strict';

import { tEn } from './i18n-test-helper.mjs';

import { CODEX_PLAN_LIMITS_CHECK_ACTION, CODEX_PLAN_LIMITS_CHECK_URL, GEMINI_PLAN_QUOTA_CHECK_ACTION, GEMINI_PLAN_QUOTA_CHECK_URL, runUsageCardAction } from './plan-usage-actions.mjs';
import { CODEX_PLAN_LIMITS_CHECK_ACTION as CODEX_PLAN_SERVER_ACTION, CODEX_PLAN_LIMITS_CHECK_ROUTE } from '../../services/plan-usage-codex-plan.mjs';

// "Check quota now": exactly one relay POST per click, then one card read;
// no POST for any other click, nor for a click while a check runs.

function fakeButton(action = GEMINI_PLAN_QUOTA_CHECK_ACTION) {
  const attrs = new Map();
  return {
    dataset: { usageAction: action, provider: 'gemini-plan' },
    disabled: false,
    textContent: tEn('usage.action.checkQuota'),
    isConnected: true,
    setAttribute: (name, value) => attrs.set(name, value),
    removeAttribute: (name) => attrs.delete(name),
    attrs,
    closest(selector) { return selector === '[data-usage-action]' ? this : null; },
  };
}

function harness() {
  const posts = [];
  const refreshes = [];
  let release;
  const post = (url) => { posts.push(url); return new Promise((resolve) => { release = resolve; }); };
  const refresh = async (provider) => { refreshes.push(provider); };
  const body = { contains: () => true };
  return { posts, refreshes, post, refresh, body, release: () => release({ ok: true }) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('one click: one POST to the check route, then one read of the Gemini card', async () => {
  const h = harness();
  const button = fakeButton();
  assert.equal(runUsageCardAction({ target: button }, h.body, h.refresh, { post: h.post }), true);
  assert.deepEqual(h.posts, [GEMINI_PLAN_QUOTA_CHECK_URL]);
  assert.equal(GEMINI_PLAN_QUOTA_CHECK_URL, '/api/gemini-plan/usage/check');
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, tEn('usage.action.checkingQuota'));
  assert.deepEqual(h.refreshes, [], 'the card is read after the answer');
  h.release();
  await settle();
  assert.deepEqual(h.refreshes, ['gemini-plan']);
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, tEn('usage.action.checkQuota'));
  assert.deepEqual(h.posts, [GEMINI_PLAN_QUOTA_CHECK_URL]);
});

test('clicks while a check runs post nothing more; the next click after it posts once again', async () => {
  const h = harness();
  const button = fakeButton();
  runUsageCardAction({ target: button }, h.body, h.refresh, { post: h.post });
  const other = fakeButton();
  runUsageCardAction({ target: other }, h.body, h.refresh, { post: h.post });
  runUsageCardAction({ target: button }, h.body, h.refresh, { post: h.post });
  assert.equal(h.posts.length, 1);
  h.release();
  await settle();
  runUsageCardAction({ target: button }, h.body, h.refresh, { post: h.post });
  assert.equal(h.posts.length, 2);
  h.release();
  await settle();
  assert.deepEqual(h.refreshes, ['gemini-plan', 'gemini-plan']);
});

test('no POST for a click elsewhere, outside the body, on a disabled button or on an unknown action', () => {
  const h = harness();
  assert.equal(runUsageCardAction({ target: { closest: () => null } }, h.body, h.refresh, { post: h.post }), false);
  assert.equal(runUsageCardAction({ target: fakeButton() }, { contains: () => false }, h.refresh, { post: h.post }), false);
  const disabled = fakeButton();
  disabled.disabled = true;
  assert.equal(runUsageCardAction({ target: disabled }, h.body, h.refresh, { post: h.post }), true);
  assert.equal(runUsageCardAction({ target: fakeButton('something-else') }, h.body, h.refresh, { post: h.post }), true);
  assert.equal(runUsageCardAction(null, h.body, h.refresh, { post: h.post }), false);
  assert.deepEqual(h.posts, []);
  assert.deepEqual(h.refreshes, []);
});

test('a failed POST still reads the card (the relay keeps the failure row)', async () => {
  const refreshes = [];
  runUsageCardAction({ target: fakeButton() }, { contains: () => true }, async (p) => { refreshes.push(p); }, { post: async () => { throw new Error('offline'); } });
  await settle();
  await settle();
  assert.deepEqual(refreshes, ['gemini-plan']);
});

test('Check now on the Codex card: one POST to its check route, then one read of the Codex card', async () => {
  const h = harness();
  const button = fakeButton(CODEX_PLAN_LIMITS_CHECK_ACTION);
  button.dataset.provider = 'codex-plan';
  button.textContent = tEn('usage.action.checkNow');
  assert.equal(runUsageCardAction({ target: button }, h.body, h.refresh, { post: h.post }), true);
  assert.deepEqual(h.posts, [CODEX_PLAN_LIMITS_CHECK_URL]);
  assert.equal(CODEX_PLAN_LIMITS_CHECK_URL, CODEX_PLAN_LIMITS_CHECK_ROUTE);
  assert.equal(CODEX_PLAN_LIMITS_CHECK_ACTION, CODEX_PLAN_SERVER_ACTION);
  assert.equal(button.textContent, tEn('common.status.checking'));
  h.release();
  await settle();
  assert.deepEqual(h.refreshes, ['codex-plan']);
  assert.equal(button.textContent, tEn('usage.action.checkNow'));
});
