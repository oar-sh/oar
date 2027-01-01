import test from 'node:test';
import assert from 'node:assert/strict';
import { tEn } from './i18n-test-helper.mjs';

import {
  composerBillingWord,
  composerSettingsLabelLines,
  composerSettingsLabelParts,
  composerSettingsLabelText,
} from './composer-settings-label.mjs';

const base = {
  model: 'Opus 5.5',
  effort: 'high',
  effortValue: 'high',
  mode: 'Autopilot',
  tier: '200K',
  tierValue: 'default',
};

test('model, effort and mode, in that order; Autopilot reads Auto', () => {
  assert.equal(composerSettingsLabelText(base), 'Opus 5.5 · high · Auto');
});

test('the short mode name follows the select value, not its shown name', () => {
  const short = tEn('composer.mode.autoShort');
  const text = (input) => composerSettingsLabelParts({ ...base, ...input }).find((part) => part.field === 'mode')?.text;
  assert.equal(text({ mode: 'Autopilote', modeValue: 'autopilot' }), short);
  assert.equal(text({ mode: 'Autopilot', modeValue: 'agent' }), 'Autopilot');
  assert.equal(text({ mode: 'Plan', modeValue: 'plan' }), 'Plan'); // i18n-ignore: a mode select's shown name
});

test('the lock goes in front of the model, only when locked', () => {
  assert.equal(composerSettingsLabelText({ ...base, locked: true }), '🔒 Opus 5.5 · high · Auto');
  const parts = composerSettingsLabelParts({ ...base, locked: true });
  assert.deepEqual(parts.map((part) => part.field), ['model', 'effort', 'mode']);
  assert.equal(parts[0].text, 'Opus 5.5', 'the part keeps the bare model text');
  assert.equal(parts[0].locked, true);
});

test('the context window shows only when it is not the default', () => {
  assert.equal(
    composerSettingsLabelText({ ...base, locked: true, tier: '1M', tierValue: 'long_context' }),
    '🔒 Opus 5.5 · high · Auto · 1M',
  );
  assert.equal(composerSettingsLabelText({ ...base, tier: 'auto', tierValue: 'auto' }), 'Opus 5.5 · high · Auto');
  assert.equal(
    composerSettingsLabelText({ ...base, tier: '1024x1024', tierValue: '1024x1024' }),
    'Opus 5.5 · high · Auto · 1024x1024',
  );
});

test('an unavailable effort is left out', () => {
  assert.equal(composerSettingsLabelText({ ...base, effort: 'Unavailable', effortValue: '' }), 'Opus 5.5 · Auto');
  assert.equal(composerSettingsLabelText({ ...base, effort: 'Unavailable' }), 'Opus 5.5 · Auto');
  assert.equal(composerSettingsLabelText({ ...base, effort: '', effortValue: '' }), 'Opus 5.5 · Auto');
  assert.equal(composerSettingsLabelText({ ...base, effort: 'none', effortValue: 'none' }), 'Opus 5.5 · none · Auto');
});

test('a cloud chat shows only the model', () => {
  assert.equal(
    composerSettingsLabelText({ ...base, cloud: true, tier: '1M', tierValue: 'long_context' }),
    'Opus 5.5',
  );
});

test('hidden fields are left out and whitespace is folded', () => {
  assert.equal(
    composerSettingsLabelText({ ...base, model: '  Sonnet\n 5 ', hidden: { mode: true } }),
    'Sonnet 5 · high',
  );
  assert.equal(composerSettingsLabelText({}), '');
});

test('parts name their field for the panel', () => {
  const parts = composerSettingsLabelParts({ ...base, tier: '1M', tierValue: 'long_context' });
  assert.deepEqual(parts.map((part) => [part.field, part.text]), [
    ['model', 'Opus 5.5'],
    ['effort', 'high'],
    ['mode', tEn('composer.mode.autoShort')],
    ['tier', '1M'],
  ]);
  assert.equal(composerSettingsLabelText(parts), 'Opus 5.5 · high · Auto · 1M');
});

test('the billing word follows the toggle: Code for the subscription, API for a key', () => {
  assert.deepEqual(composerBillingWord({ toggleVisible: true, billing: 'claude' }), {
    visible: true, billing: 'claude', text: tEn('composer.billing.code'), title: tEn('composer.billing.codeTitle'),
  });
  assert.deepEqual(composerBillingWord({ toggleVisible: true, billing: 'claude-api' }), {
    visible: true, billing: 'claude-api', text: tEn('composer.billing.api'), title: tEn('composer.billing.apiTitle'),
  });
  // A Codex chat's two sides.
  assert.deepEqual(composerBillingWord({ toggleVisible: true, billing: 'codex-plan' }), {
    visible: true, billing: 'codex-plan', text: tEn('composer.billing.plan'), title: tEn('composer.billing.planTitle'),
  });
  assert.deepEqual(composerBillingWord({ toggleVisible: true, billing: 'openai-codex' }), {
    visible: true, billing: 'openai-codex', text: tEn('composer.billing.api'), title: tEn('composer.billing.apiTitle'),
  });
  assert.equal(composerBillingWord({ toggleVisible: false, billing: 'codex-plan' }).visible, false);
  assert.equal(composerBillingWord({ toggleVisible: false, billing: 'claude' }).visible, false);
  assert.equal(composerBillingWord({ toggleVisible: true, billing: '' }).visible, false);
  assert.equal(composerBillingWord({ toggleVisible: true, billing: 'cursor' }).visible, false);
  assert.equal(composerBillingWord().visible, false);
});

test('the billing word ends the label as a part that opens the Billing field', () => {
  assert.equal(composerSettingsLabelText({ ...base, billing: 'claude' }), 'Opus 5.5 · high · Auto · Code');
  assert.equal(
    composerSettingsLabelText({ ...base, tier: '1M', tierValue: 'long_context', billing: 'claude-api' }),
    'Opus 5.5 · high · Auto · 1M · API',
  );
  const parts = composerSettingsLabelParts({ ...base, billing: 'claude' });
  assert.deepEqual(parts.at(-1), { field: 'billing', text: tEn('composer.billing.code'), billing: 'claude', title: tEn('composer.billing.codeTitle') });
  assert.equal(composerSettingsLabelText({ ...base, billing: '' }), 'Opus 5.5 · high · Auto', 'no billing, no word');
});

test('the two lines: the model on top, the rest below', () => {
  const parts = composerSettingsLabelParts({ ...base, locked: true, billing: 'claude' });
  const lines = composerSettingsLabelLines(parts);
  assert.deepEqual(lines.model.map((part) => part.field), ['model']);
  assert.deepEqual(lines.rest.map((part) => part.field), ['effort', 'mode', 'billing']);
  assert.deepEqual(composerSettingsLabelLines(composerSettingsLabelParts({ ...base, cloud: true })).rest, []);
  assert.deepEqual(composerSettingsLabelLines(), { model: [], rest: [] });
});

test('tools off add "🧰 N off" at the end, with its field and title; none off, none shown', () => {
  assert.equal(composerSettingsLabelText({ ...base, toolsOff: 0 }), 'Opus 5.5 · high · Auto');
  const parts = composerSettingsLabelParts({ ...base, billing: 'claude', toolsOff: 1 });
  assert.deepEqual(parts.map((part) => part.field), ['model', 'effort', 'mode', 'billing', 'tools']);
  assert.deepEqual(parts.at(-1), { field: 'tools', text: `🧰 ${tEn('tasks.tools.composerOff', { count: 1 })}`, title: tEn('tasks.tools.composerOffTitle', { count: 1 }) });
  assert.equal(composerSettingsLabelText({ ...base, cloud: true, toolsOff: 3 }), 'Opus 5.5 · 🧰 3 off');
  for (const toolsOff of [-1, 1.5, '2', null]) {
    assert.equal(composerSettingsLabelParts({ ...base, toolsOff }).some((part) => part.field === 'tools'), false, String(toolsOff));
  }
});
