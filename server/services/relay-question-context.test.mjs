import { test } from 'node:test';
import assert from 'node:assert/strict';

import { sanitizeRelayQuestionContext } from './relay-question-context.mjs';

test('the context keeps the fields workers send, trimmed and bounded', () => {
  const context = sanitizeRelayQuestionContext({
    source: '  onUserInputRequest ',
    rationale: 'Copilot requested clarification to continue this turn.',
    queueMessageId: ' q-1 ',
    conversationId: 'conv-1',
    relayMode: 'autopilot',
  });
  assert.deepEqual(context, {
    source: 'onUserInputRequest',
    rationale: 'Copilot requested clarification to continue this turn.',
    queueMessageId: 'q-1',
    conversationId: 'conv-1',
    relayMode: 'autopilot',
  });
});

test('the multi-select flag and the question header survive, so the card can render checkmarks', () => {
  // Live 2026-09-25: the flag was stripped here, and neither Claude's
  // multiSelect cards nor Copilot's "select all that apply" ones ever
  // rendered checkmarks.
  const context = sanitizeRelayQuestionContext({ source: 'AskUserQuestion', multiSelect: true, header: '  Visibility ' });
  assert.equal(context.multiSelect, true);
  assert.equal(context.header, 'Visibility');
  assert.equal('multiSelect' in sanitizeRelayQuestionContext({ source: 's', multiSelect: false }), false);
  assert.equal('multiSelect' in sanitizeRelayQuestionContext({ source: 's', multiSelect: 'true' }), false, 'only a real boolean true');
  assert.equal(sanitizeRelayQuestionContext({ header: 'x'.repeat(500) }).header.length, 120);
});

test('the "Select several" switch hint survives, only as a real boolean true', () => {
  assert.equal(sanitizeRelayQuestionContext({ source: 's', allowMultiSelect: true }).allowMultiSelect, true);
  assert.equal('allowMultiSelect' in sanitizeRelayQuestionContext({ source: 's', allowMultiSelect: 'yes' }), false);
  assert.equal('allowMultiSelect' in sanitizeRelayQuestionContext({ source: 's', allowMultiSelect: false }), false);
});

test('unknown keys are dropped and an empty or invalid context is null', () => {
  assert.deepEqual(sanitizeRelayQuestionContext({ source: 's', requestId: 'r1', html: '<b>' }), { source: 's' });
  assert.equal(sanitizeRelayQuestionContext({}), null);
  assert.equal(sanitizeRelayQuestionContext(null), null);
  assert.equal(sanitizeRelayQuestionContext(['a']), null);
  assert.equal(sanitizeRelayQuestionContext({ source: '   ' }), null);
});

test('an unknown relay mode falls back to the default', () => {
  const normalizeRelayMode = (mode) => (['agent', 'plan'].includes(mode) ? mode : null);
  assert.equal(sanitizeRelayQuestionContext({ relayMode: 'bogus' }, { normalizeRelayMode, defaultRelayMode: 'agent' }).relayMode, 'agent');
  assert.equal(sanitizeRelayQuestionContext({ relayMode: 'plan' }, { normalizeRelayMode }).relayMode, 'plan');
});

test('an approval card\'s variant (a listed one only) and its bounded summary survive', () => {
  const context = sanitizeRelayQuestionContext({ source: 'remote_relay', variant: 'loop_guard', summary: `  Loop guard:\n 30 prompts by 'Lead' ${'x'.repeat(300)}` });
  assert.equal(context.variant, 'loop_guard');
  assert.equal(context.summary.length, 160);
  assert.ok(context.summary.startsWith('Loop guard: 30 prompts by \'Lead\' x'));
  const dropped = sanitizeRelayQuestionContext({ source: 's', variant: 'delete_everything', summary: '   ' });
  assert.equal('variant' in dropped, false);
  assert.equal('summary' in dropped, false);
  assert.equal('variant' in sanitizeRelayQuestionContext({ source: 's', variant: ['write'] }), false);
});

test('a Safety check card keeps its listed kind and its person-only flag, only as sent by the worker', () => {
  const context = sanitizeRelayQuestionContext({ source: 'ClaudeSafetyCheck', kind: 'sensitive-file', personOnly: true });
  assert.equal(context.kind, 'sensitive-file');
  assert.equal(context.personOnly, true);
  assert.equal('kind' in sanitizeRelayQuestionContext({ source: 's', kind: 'something-else' }), false, 'a listed kind only');
  assert.equal('kind' in sanitizeRelayQuestionContext({ source: 's', kind: ' sensitive-file ' }), false);
  assert.equal('personOnly' in sanitizeRelayQuestionContext({ source: 's', personOnly: 'true' }), false, 'only a real boolean true');
  assert.equal('personOnly' in sanitizeRelayQuestionContext({ source: 's', personOnly: false }), false);
});

test('the question text and the stored request of a relay-question body', async () => {
  const { sanitizeRelayQuestionPrompt, sanitizeRelayQuestionRequest } = await import('./relay-question-context.mjs');
  assert.equal(sanitizeRelayQuestionPrompt({ prompt: '  Which one?  ' }), 'Which one?');
  assert.equal(sanitizeRelayQuestionPrompt({ question: 'Q' }), 'Q');
  assert.equal(sanitizeRelayQuestionPrompt({ a: 1, b: 2 }), 'Clarification needed (a, b)');
  assert.equal(sanitizeRelayQuestionPrompt(null), 'Clarification needed');
  assert.equal(sanitizeRelayQuestionRequest({ a: 1 }), '{"a":1}');
  assert.equal(sanitizeRelayQuestionRequest('raw'), 'raw');
  assert.equal(sanitizeRelayQuestionRequest(7), null);
  assert.equal(sanitizeRelayQuestionRequest(null), null);
  const loop = {};
  loop.self = loop;
  assert.equal(sanitizeRelayQuestionRequest(loop), null);
});
