import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_THINKING_DISPLAY,
  DEFAULT_THINKING_ENABLED,
  THINKING_DISPLAY_MODES,
  formatThinkingLabel,
  parseThinkingEnabled,
  parseThinkingDisplay,
  resolveDeliveredThinking,
  THINKING_CONTROL_PROVIDERS,
  thinkingControlFor,
  workerHidesThoughts,
  withoutHiddenThoughts,
} from './claude-thinking.mjs';
import * as browserMirror from '../server/public/app/claude-thinking-options.mjs';

test('parseThinkingEnabled: only an explicit off is off; everything else is the relay default (on)', () => {
  assert.equal(DEFAULT_THINKING_ENABLED, true, 'copilot-remote enables thinking by default');
  assert.equal(parseThinkingEnabled(true), true);
  assert.equal(parseThinkingEnabled(1), true);
  assert.equal(parseThinkingEnabled('true'), true);
  assert.equal(parseThinkingEnabled('on'), true);
  assert.equal(parseThinkingEnabled(false), false);
  assert.equal(parseThinkingEnabled(0), false);
  assert.equal(parseThinkingEnabled('false'), false);
  assert.equal(parseThinkingEnabled('off'), false);
  // An unset column / absent field / junk must never silently disable
  // thinking — it reads as the default.
  assert.equal(parseThinkingEnabled(null), true, 'a NULL column means never set, not off');
  assert.equal(parseThinkingEnabled(undefined), true);
  assert.equal(parseThinkingEnabled(''), true);
  assert.equal(parseThinkingEnabled('nonsense'), true);
  assert.equal(parseThinkingEnabled(2), true);
});

test('parseThinkingDisplay defaults to summarized; nothing hides thinking by accident', () => {
  assert.equal(parseThinkingDisplay('summarized'), 'summarized');
  assert.equal(parseThinkingDisplay('omitted'), 'omitted');
  assert.equal(parseThinkingDisplay(' OMITTED '), 'omitted');
  // 'host' was a third state before the relay took a position; it must now
  // read as the default rather than as an unknown that hides thoughts.
  assert.equal(parseThinkingDisplay('host'), 'summarized');
  assert.equal(parseThinkingDisplay(null), DEFAULT_THINKING_DISPLAY);
  assert.equal(parseThinkingDisplay(undefined), DEFAULT_THINKING_DISPLAY);
  assert.equal(parseThinkingDisplay(''), DEFAULT_THINKING_DISPLAY);
  assert.equal(parseThinkingDisplay('junk'), DEFAULT_THINKING_DISPLAY);
  assert.equal(DEFAULT_THINKING_DISPLAY, 'summarized');
});

test('resolveDeliveredThinking: absent keys keep state, present keys replace it', () => {
  const off = { enabled: false, display: 'omitted' };
  // Older relay: no keys at all — keep what the worker had. Critically, an
  // explicit OFF must survive: re-defaulting it to on here would silently
  // re-enable thinking on every delivery from an older relay.
  assert.deepEqual(resolveDeliveredThinking(off, {}), { enabled: false, display: 'omitted' });
  assert.deepEqual(resolveDeliveredThinking(off, null), { enabled: false, display: 'omitted' });
  // Presence, not truthiness: an explicit `false` must not read as "absent".
  assert.deepEqual(
    resolveDeliveredThinking({ enabled: true, display: 'summarized' }, { thinkingEnabled: false }),
    { enabled: false, display: 'summarized' },
  );
  // Each key resolves independently.
  assert.deepEqual(
    resolveDeliveredThinking(off, { thinkingDisplay: 'summarized' }),
    { enabled: false, display: 'summarized' },
  );
  assert.deepEqual(
    resolveDeliveredThinking(off, { thinkingEnabled: true }),
    { enabled: true, display: 'omitted' },
  );
  // A fresh worker with no state resolves to the relay defaults.
  assert.deepEqual(resolveDeliveredThinking(null, null), { enabled: true, display: 'summarized' });
});

test('formatThinkingLabel names every state, and defaults to On + visible', () => {
  assert.equal(formatThinkingLabel({}), 'On · visible');
  assert.equal(formatThinkingLabel({ enabled: true, display: 'summarized' }), 'On · visible');
  assert.equal(formatThinkingLabel({ enabled: false, display: 'omitted' }), 'Off · hidden');
  assert.equal(formatThinkingLabel({ enabled: true, display: 'omitted' }), 'On · hidden');
});

test('the browser mirror stays identical to the shared module', () => {
  assert.deepEqual([...browserMirror.THINKING_DISPLAY_MODES], [...THINKING_DISPLAY_MODES]);
  assert.equal(browserMirror.DEFAULT_THINKING_DISPLAY, DEFAULT_THINKING_DISPLAY);
  const enabledSamples = [true, false, 1, 0, 'true', 'off', 'on', null, undefined, '', 'junk', 2];
  for (const sample of enabledSamples) {
    assert.equal(browserMirror.parseThinkingEnabled(sample), parseThinkingEnabled(sample), `enabled(${String(sample)})`);
  }
  const displaySamples = ['summarized', 'omitted', 'host', ' OMITTED ', null, undefined, '', 'junk'];
  assert.equal(browserMirror.DEFAULT_THINKING_ENABLED, DEFAULT_THINKING_ENABLED);
  for (const sample of displaySamples) {
    assert.equal(browserMirror.parseThinkingDisplay(sample), parseThinkingDisplay(sample), `display(${String(sample)})`);
  }
  for (const enabled of [true, false, null, undefined]) {
    for (const display of THINKING_DISPLAY_MODES) {
      assert.equal(
        browserMirror.formatThinkingLabel({ enabled, display }),
        formatThinkingLabel({ enabled, display }),
      );
    }
  }
});

test('thinking control registry: Claude toggles, Codex and the Gemini kinds hide text only, the browser mirror agrees', () => {
  assert.deepEqual(thinkingControlFor('claude'), { toggle: true });
  assert.deepEqual(thinkingControlFor('claude-api'), { toggle: true });
  for (const kind of ['openai-codex', 'gemini', 'gemini-plan']) assert.deepEqual(thinkingControlFor(kind), { toggle: false }, kind);
  assert.deepEqual(thinkingControlFor(' Gemini '), { toggle: false });
  for (const kind of ['github', 'cursor', 'grok', 'openai-api', 'deepseek', 'claude-cloud', '', null, undefined, 'toString', '__proto__']) {
    assert.equal(thinkingControlFor(kind), null, String(kind));
  }
  assert.deepEqual(browserMirror.THINKING_CONTROL_PROVIDERS, THINKING_CONTROL_PROVIDERS);
  for (const kind of [...Object.keys(THINKING_CONTROL_PROVIDERS), 'grok', '']) {
    assert.deepEqual(browserMirror.thinkingControlFor(kind), thinkingControlFor(kind), kind);
  }
});

test('workerHidesThoughts: only a provider without the toggle, only while Hidden', () => {
  const hidden = { enabled: true, display: 'omitted' };
  for (const kind of ['gemini', 'gemini-plan', 'openai-codex']) assert.equal(workerHidesThoughts(kind, hidden), true, kind);
  assert.equal(workerHidesThoughts('gemini', { display: 'summarized' }), false);
  assert.equal(workerHidesThoughts('gemini', null), false);
  for (const kind of ['claude', 'claude-api', 'deepseek', 'openai', '']) assert.equal(workerHidesThoughts(kind, hidden), false, kind);
});

test('withoutHiddenThoughts: one filter for every SDK frame, main thread and sub-agent alike', () => {
  const hidden = { enabled: true, display: 'omitted' };
  const assistant = { type: 'assistant', parent_tool_use_id: 'toolu-sub', message: { id: 'm1', content: [
    { type: 'thinking', thinking: 'secret' }, { type: 'redacted_thinking', data: 'x' }, { type: 'text', text: 'visible' },
  ] } };
  const kept = withoutHiddenThoughts(assistant, 'gemini', hidden);
  assert.deepEqual(kept.message.content, [{ type: 'text', text: 'visible' }]);
  assert.equal(kept.parent_tool_use_id, 'toolu-sub');
  assert.equal(assistant.message.content.length, 3, 'the original frame is not changed');
  const frame = (event) => ({ type: 'stream_event', parent_tool_use_id: null, event });
  assert.equal(withoutHiddenThoughts(frame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }), 'gemini', hidden), null);
  assert.equal(withoutHiddenThoughts(frame({ type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking' } }), 'gemini', hidden), null);
  assert.equal(withoutHiddenThoughts(frame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 's' } }), 'gemini', hidden), null);
  assert.equal(withoutHiddenThoughts(frame({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 's' } }), 'gemini', hidden), null);
  for (const event of [
    { type: 'content_block_start', index: 1, content_block: { type: 'text' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'hi' } },
    { type: 'content_block_stop', index: 0 },
  ]) {
    const message = frame(event);
    assert.equal(withoutHiddenThoughts(message, 'gemini', hidden), message, event.type);
  }
  // Shown, or a provider with a real toggle: every frame as it came.
  assert.equal(withoutHiddenThoughts(assistant, 'gemini', { display: 'summarized' }), assistant);
  assert.equal(withoutHiddenThoughts(assistant, 'claude', hidden), assistant);
  const result = { type: 'result', subtype: 'success' };
  assert.equal(withoutHiddenThoughts(result, 'gemini', hidden), result);
  assert.equal(withoutHiddenThoughts(null, 'gemini', hidden), null);
});
