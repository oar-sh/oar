import test from 'node:test';
import assert from 'node:assert/strict';
import { tEn } from './i18n-test-helper.mjs';

import {
  isReasoningOffUnsupported,
  MINIMAL_EFFORT_LABEL,
  MINIMAL_EFFORT_OPTION_TITLE,
  reasoningEffortOptionLabel,
  reasoningEffortOptionTitle,
  ULTRACODE_EFFORT_LABEL,
  ULTRACODE_EFFORT_OPTION_TITLE,
} from './reasoning-effort-labels.mjs';

test('minimal is a labelled rung with a tooltip, styled like its neighbours', () => {
  assert.equal(reasoningEffortOptionLabel('minimal'), MINIMAL_EFFORT_LABEL);
  assert.equal(reasoningEffortOptionLabel('MINIMAL'), MINIMAL_EFFORT_LABEL);
  assert.equal(MINIMAL_EFFORT_LABEL, tEn('settingsPickers.effort.minimal'), 'lowercase like low/medium/high');
  assert.equal(reasoningEffortOptionTitle('minimal'), MINIMAL_EFFORT_OPTION_TITLE);
  assert.equal(reasoningEffortOptionLabel('minimal', { reasoningOffUnsupported: true }), MINIMAL_EFFORT_LABEL, 'only none is renamed by the off-unsupported rule');
});

const catalog = {
  reasoningOffUnsupportedByProvider: {
    cursor: { 'grok-4.5': true, 'composer-2.5': false },
  },
};

test('only models that cannot express reasoning-off are flagged', () => {
  assert.equal(isReasoningOffUnsupported(catalog, 'cursor', 'Grok-4.5'), true);
  assert.equal(isReasoningOffUnsupported(catalog, 'cursor', 'composer-2.5'), false);
  assert.equal(isReasoningOffUnsupported(catalog, 'claude', 'grok-4.5'), false);
  assert.equal(isReasoningOffUnsupported(null, 'cursor', 'grok-4.5'), false);
});

test('"none" is labelled as the provider default only where it means that', () => {
  assert.equal(reasoningEffortOptionLabel('none', { reasoningOffUnsupported: true }), tEn('settingsPickers.effort.providerDefault'));
  assert.equal(reasoningEffortOptionLabel('none', { reasoningOffUnsupported: false }), tEn('settingsPickers.effort.none'));
  assert.equal(reasoningEffortOptionLabel('high', { reasoningOffUnsupported: true }), tEn('settingsPickers.effort.high'));
  assert.equal(reasoningEffortOptionLabel(''), '');
});

test('ultracode gets a display name and a tooltip; plain tiers get neither', () => {
  assert.equal(reasoningEffortOptionLabel('ultracode'), ULTRACODE_EFFORT_LABEL);
  assert.equal(reasoningEffortOptionLabel('ULTRACODE'), ULTRACODE_EFFORT_LABEL);
  assert.equal(reasoningEffortOptionTitle('ultracode'), ULTRACODE_EFFORT_OPTION_TITLE);
  assert.equal(reasoningEffortOptionTitle('xhigh'), '');
  assert.equal(reasoningEffortOptionTitle(''), '');
});
