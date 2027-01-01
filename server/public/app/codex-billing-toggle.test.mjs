import test from 'node:test';
import assert from 'node:assert/strict';

import { tEn } from './i18n-test-helper.mjs';

import {
  CODEX_BILLING_CLOSING_REFUSALS,
  CODEX_BILLING_KEY,
  CODEX_BILLING_PLAN,
  CODEX_BILLING_TOGGLE_OPTIONS,
  codexBillingBusyText,
  codexBillingInFlightText,
  codexBillingLabel,
  codexBillingSwitchedText,
  codexBillingToggleModel,
  normalizeCodexBilling,
} from './codex-billing-toggle.mjs';

const BOTH_READY = { 'codex-plan': true, 'openai-codex': true };

// What the relay's billingState() answers (codex-billing-switch-service.mjs).
function billing(provider, { allowed = true, reason = null, code = null, pending = null, ready = BOTH_READY } = {}) {
  return {
    provider,
    pending,
    switchedAt: null,
    switchedBy: null,
    ready,
    switchable: { to: provider === 'codex-plan' ? 'openai-codex' : 'codex-plan', allowed, code, reason },
  };
}

function side(model, value) {
  return model.options.find((option) => option.value === value);
}

test('the two sides are "ChatGPT plan" and "API key", in that order, each with its cost', () => {
  assert.deepEqual(CODEX_BILLING_TOGGLE_OPTIONS.map((option) => [option.value, option.label]), [
    ['codex-plan', tEn('providers.codexBilling.plan')],
    ['openai-codex', tEn('providers.codexBilling.key')],
  ]);
  assert.equal(CODEX_BILLING_TOGGLE_OPTIONS[0].help, tEn('providers.codexBilling.planHelp'));
  assert.equal(CODEX_BILLING_TOGGLE_OPTIONS[1].help, tEn('providers.codexBilling.keyHelp'));
  assert.equal(CODEX_BILLING_PLAN, 'codex-plan');
  assert.equal(CODEX_BILLING_KEY, 'openai-codex');
});

test('the two billings are known by their ids only', () => {
  assert.equal(normalizeCodexBilling(' Codex-Plan '), 'codex-plan');
  assert.equal(normalizeCodexBilling('openai-codex'), 'openai-codex');
  for (const other of ['openai-api', 'claude', 'claude-api', 'codex', '', null, undefined, 7]) {
    assert.equal(normalizeCodexBilling(other), '', String(other));
  }
  assert.equal(codexBillingLabel('codex-plan'), tEn('providers.codexBilling.plan'));
  assert.equal(codexBillingLabel('openai-codex'), tEn('providers.codexBilling.key'));
  assert.equal(codexBillingLabel('claude-api'), '');
});

test('shown only in a Codex chat whose relay said both sides ready', () => {
  for (const provider of ['codex-plan', 'openai-codex']) {
    const model = codexBillingToggleModel({ providerType: provider, billing: billing(provider) });
    assert.equal(model.visible, true, provider);
    assert.equal(model.current, provider);
    assert.deepEqual(model.options.map((option) => option.label), [tEn('providers.codexBilling.plan'), tEn('providers.codexBilling.key')]);
  }
  const hidden = { visible: false, current: '', options: [], status: '', statusKind: '' };
  // One side not ready, in every way the relay may say it.
  for (const ready of [
    { 'codex-plan': true, 'openai-codex': false },
    { 'codex-plan': false, 'openai-codex': true },
    { 'codex-plan': false, 'openai-codex': false },
    { 'codex-plan': true },
    { 'codex-plan': 'true', 'openai-codex': 1 },
    {},
    null,
    undefined,
    true,
  ]) {
    assert.deepEqual(
      codexBillingToggleModel({ providerType: 'codex-plan', billing: { ...billing('codex-plan'), ready } }),
      hidden,
      JSON.stringify(ready),
    );
  }
  // No billing word from the relay, or a chat of another provider.
  assert.deepEqual(codexBillingToggleModel({ providerType: 'openai-codex', billing: null }), hidden);
  assert.deepEqual(codexBillingToggleModel({ providerType: 'openai-codex', billing: 'openai-codex' }), hidden);
  for (const provider of ['claude', 'claude-api', 'openai-api', 'github', '']) {
    assert.deepEqual(codexBillingToggleModel({ providerType: provider, billing: billing('codex-plan') }), hidden, provider);
  }
  assert.deepEqual(codexBillingToggleModel(), hidden);
});

test('the pressed side is the chat\'s billing; the other is one press away; the status is the pressed side\'s cost', () => {
  const plan = codexBillingToggleModel({ providerType: 'codex-plan', billing: billing('codex-plan') });
  assert.deepEqual(side(plan, 'codex-plan'), {
    value: 'codex-plan', label: tEn('providers.codexBilling.plan'), help: CODEX_BILLING_TOGGLE_OPTIONS[0].help, pressed: true, available: true, reason: '',
  });
  assert.deepEqual(side(plan, 'openai-codex'), {
    value: 'openai-codex', label: tEn('providers.codexBilling.key'), help: CODEX_BILLING_TOGGLE_OPTIONS[1].help, pressed: false, available: true, reason: '',
  });
  assert.equal(plan.status, CODEX_BILLING_TOGGLE_OPTIONS[0].help);
  assert.equal(plan.statusKind, '');

  const key = codexBillingToggleModel({ providerType: 'openai-codex', billing: billing('openai-codex') });
  assert.equal(side(key, 'openai-codex').pressed, true);
  assert.equal(side(key, 'codex-plan').pressed, false);
  assert.equal(side(key, 'codex-plan').available, true);
  assert.equal(key.status, CODEX_BILLING_TOGGLE_OPTIONS[1].help);
});

test('the relay\'s billing word wins over the chat row the page still holds', () => {
  const model = codexBillingToggleModel({ providerType: 'openai-codex', billing: billing('codex-plan') });
  assert.equal(model.current, 'codex-plan');
  assert.equal(side(model, 'codex-plan').pressed, true);
  // A billing word without a provider: the chat row's.
  const bare = codexBillingToggleModel({ providerType: 'openai-codex', billing: { ...billing('openai-codex'), provider: '' } });
  assert.equal(bare.current, 'openai-codex');
});

test('while a turn or a background command runs the other side is closed and says why', () => {
  const model = codexBillingToggleModel({ providerType: 'codex-plan', billing: billing('codex-plan'), busy: true });
  assert.equal(model.visible, true);
  assert.equal(side(model, 'codex-plan').pressed, true);
  assert.equal(side(model, 'codex-plan').available, true, 'the pressed side is never closed');
  assert.equal(side(model, 'openai-codex').available, false);
  assert.equal(side(model, 'openai-codex').reason, codexBillingBusyText());
  assert.equal(model.status, codexBillingBusyText());
  assert.equal(model.statusKind, 'pending');
  assert.equal(codexBillingBusyText(), tEn('providers.codexBilling.busy'));
});

test('a switch on its way closes the other side: this page\'s press, or the relay\'s pending word', () => {
  for (const args of [
    { inFlight: true, billing: billing('openai-codex') },
    { billing: billing('openai-codex', { pending: { to: 'codex-plan' } }) },
    // On its way and busy: the switch is what the status says.
    { inFlight: true, busy: true, billing: billing('openai-codex') },
  ]) {
    const model = codexBillingToggleModel({ providerType: 'openai-codex', ...args });
    assert.equal(side(model, 'codex-plan').available, false);
    assert.equal(side(model, 'codex-plan').reason, tEn('providers.codexBilling.onItsWay'));
    assert.equal(model.status, codexBillingInFlightText());
    assert.equal(model.status, tEn('providers.codexBilling.switching'));
    assert.equal(model.statusKind, 'pending');
  }
});

test('a refusal that names a state closes the other side with the relay\'s reason', () => {
  const reason = 'Not signed in to Codex. Sign in in Settings.';
  const model = codexBillingToggleModel({
    providerType: 'openai-codex',
    billing: billing('openai-codex', { allowed: false, code: 'CODEX_BILLING_MODEL_UNAVAILABLE', reason }),
  });
  assert.equal(side(model, 'codex-plan').available, false);
  assert.equal(side(model, 'codex-plan').reason, reason);
  assert.equal(model.status, CODEX_BILLING_TOGGLE_OPTIONS[1].help, 'the status stays the pressed side\'s cost');
  assert.equal(model.statusKind, '');
  // No reason given: a text of the page's own.
  const bare = codexBillingToggleModel({
    providerType: 'openai-codex',
    billing: billing('openai-codex', { allowed: false, code: 'CODEX_BILLING_ARCHIVED' }),
  });
  assert.equal(side(bare, 'codex-plan').reason, tEn('providers.codexBilling.notAllowed'));
});

test('the spend cap reached shows as a warning on the plan side\'s status', () => {
  const reason = 'The monthly spend cap of the API key is reached.';
  const model = codexBillingToggleModel({
    providerType: 'codex-plan',
    billing: billing('codex-plan', { allowed: false, code: 'CODEX_BILLING_CAP_REACHED', reason }),
  });
  assert.equal(side(model, 'openai-codex').available, false);
  assert.equal(side(model, 'openai-codex').reason, reason);
  assert.equal(model.status, reason);
  assert.equal(model.statusKind, 'warning');
});

test('a refusal for a moment that has passed does not close the side: the page knows whether the chat works', () => {
  for (const code of ['CODEX_BILLING_TURN_RUNNING', 'CODEX_BILLING_BACKGROUND_RUNNING', 'CODEX_BILLING_SWITCHING', 'codex_billing_turn_running']) {
    const model = codexBillingToggleModel({
      providerType: 'codex-plan',
      billing: billing('codex-plan', { allowed: false, code, reason: 'A turn runs in this chat.' }),
    });
    assert.equal(side(model, 'openai-codex').available, true, code);
    assert.equal(side(model, 'openai-codex').reason, '');
    assert.equal(model.statusKind, '');
  }
  // None of them is a refusal that closes a side after a press.
  for (const code of ['CODEX_BILLING_TURN_RUNNING', 'CODEX_BILLING_BACKGROUND_RUNNING', 'CODEX_BILLING_SWITCHING']) {
    assert.equal(CODEX_BILLING_CLOSING_REFUSALS.includes(code), false, code);
  }
  assert.deepEqual([...CODEX_BILLING_CLOSING_REFUSALS].sort(), [
    'CODEX_BILLING_ARCHIVED',
    'CODEX_BILLING_CAP_REACHED',
    'CODEX_BILLING_KEY_NOT_READY',
    'CODEX_BILLING_MODEL_UNAVAILABLE',
    'CODEX_BILLING_PLAN_NOT_READY',
  ]);
});

test('a side the relay names no switch to is closed', () => {
  const model = codexBillingToggleModel({
    providerType: 'codex-plan',
    billing: { ...billing('codex-plan'), switchable: { to: '', allowed: true } },
  });
  assert.equal(side(model, 'openai-codex').available, false);
  assert.equal(side(model, 'openai-codex').reason, tEn('providers.codexBilling.notAllowed'));
});

test('the notice after a switch names the side and its cost', () => {
  assert.equal(
    codexBillingSwitchedText('codex-plan'),
    tEn('providers.codexBilling.switched', { billing: tEn('providers.codexBilling.plan'), help: CODEX_BILLING_TOGGLE_OPTIONS[0].help }),
  );
  assert.equal(
    codexBillingSwitchedText('openai-codex'),
    tEn('providers.codexBilling.switched', { billing: tEn('providers.codexBilling.key'), help: CODEX_BILLING_TOGGLE_OPTIONS[1].help }),
  );
  assert.equal(codexBillingSwitchedText('claude'), '');
});
