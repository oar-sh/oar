import test from 'node:test';
import assert from 'node:assert/strict';

import { GEMINI_PLAN_PICKER_EFFORTS, geminiPlanListed, geminiPlanPickerEfforts, geminiPlanPickerModels, splitGeminiPlanPickerId } from './gemini-plan-picker.mjs';
import { GEMINI_PLAN_EFFORTS, splitGeminiPlanModelId } from '../../gemini-plan-worker/gemini-plan-models.mjs';
import { newChatProviderOptions } from './new-chat-providers.mjs';
import { pickerEffortChoices, pickerModelChoices, pickerModelIds, pipelineProviderFor } from './provider-model-picker.mjs';
import { resolveProviderReadiness } from './provider-readiness.mjs';
import { relayErrorCtaActions } from './relay-error-ctas.mjs';

const SETTINGS = {
  enabled: true,
  agy: { state: 'ok' },
  login: { state: 'signed_in' },
  models: [
    { modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' },
    { modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' },
    { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
    { modelId: 'gemini-flat', name: 'Gemini Flat' },
  ],
};

test('the page copy of the split matches the worker\'s', () => {
  assert.deepEqual([...GEMINI_PLAN_PICKER_EFFORTS], [...GEMINI_PLAN_EFFORTS]);
  for (const id of ['gemini-helium-high', 'gemini-4-hydrogen-xhigh', 'gemini-flat', 'Gemini-X-LOW', '', 'a-medium-b']) {
    assert.deepEqual(splitGeminiPlanPickerId(id), splitGeminiPlanModelId(id), id);
  }
});

test('New Chat lists it only while on and agy is verified; the models are bases with their efforts', () => {
  const values = (settings) => newChatProviderOptions({ copilot: { enabled: false }, geminiPlan: settings }).map((option) => option.value);
  assert.deepEqual(values(SETTINGS), ['gemini-plan']);
  for (const state of ['missing', 'unsupported', 'hash', 'writable', 'not_executable']) {
    assert.deepEqual(values({ ...SETTINGS, agy: { state } }), [], state);
  }
  assert.deepEqual(values({ ...SETTINGS, enabled: false }), []);
  assert.deepEqual(values(null), []);
  assert.equal(geminiPlanListed({ ...SETTINGS, login: { state: 'signed_out' } }), true, 'signed out still listed: the chat says Sign in');

  const source = { catalog: { models: ['gpt-5'] }, settings: { geminiPlan: SETTINGS } };
  assert.deepEqual(pickerModelIds(source, 'gemini-plan'), ['gemini-helium', 'gemini-4-hydrogen', 'gemini-flat']);
  assert.deepEqual(pickerModelChoices(source, 'gemini-plan'), geminiPlanPickerModels(SETTINGS));
  assert.deepEqual(geminiPlanPickerModels(SETTINGS)[0], { value: 'gemini-helium', label: 'Gemini Helium' });
  assert.deepEqual(pickerEffortChoices(source, 'gemini-plan', 'gemini-helium'), ['low', 'high']);
  assert.deepEqual(geminiPlanPickerEfforts(SETTINGS, 'gemini-flat'), []);
  assert.equal(pipelineProviderFor('gemini-plan'), 'gemini-plan');
});

test('readiness: on, agy verified and signed in', () => {
  const base = { copilot: { enabled: false }, openai: {}, claude: {}, cursor: {}, grok: {}, catalog: {} };
  assert.ok(resolveProviderReadiness({ ...base, geminiPlan: SETTINGS }).ready.includes('gemini-plan'));
  assert.equal(resolveProviderReadiness({ ...base, geminiPlan: { ...SETTINGS, login: { state: 'signed_out' } } }).ready.includes('gemini-plan'), false);
  assert.equal(resolveProviderReadiness({ ...base, geminiPlan: { ...SETTINGS, agy: { state: 'missing' } } }).ready.includes('gemini-plan'), false);
});

test('a gemini-plan failure note offers the Gemini settings', () => {
  for (const code of ['gemini-plan-agy-missing', 'gemini-plan-authentication-required', 'gemini-plan-agy-hash', 'gemini-plan-not-configured',
    'gemini-plan-cpu-unsupported', 'gemini-plan-model-needs-telemetry']) {
    assert.deepEqual(relayErrorCtaActions(`The turn failed. Error code: relay.${code}.`).map((cta) => cta.action), ['open-gemini-plan-settings'], code);
  }
  assert.deepEqual(relayErrorCtaActions('Error code: relay.gemini-plan-turn-error.'), []);
});
