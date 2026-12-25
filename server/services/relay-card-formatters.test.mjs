// The question and board card formatters with their real code and fake deps:
// the route tests inject fakes for the formatters themselves, so what the
// formatters do with their deps is checked here.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createRelayCardFormatters } from './relay-card-formatters.mjs';

const KNOWN_MODES = new Set(['plan', 'ask', 'agent', 'autopilot']);

function fakeDeps(overrides = {}) {
  return {
    stmts: { getConvAnyStatus: { get: () => ({ plan_only: 0 }) } },
    normalizeRelayMode: (mode) => {
      const value = String(mode || '').trim().toLowerCase();
      return KNOWN_MODES.has(value) ? value : null;
    },
    defaultRelayMode: 'agent',
    sanitizeRelayQuestionContext: (raw) => (raw ? { sanitized: true, kept: raw.keep ?? null } : null),
    ...overrides,
  };
}

const questionRow = (overrides = {}) => ({
  id: 'q1',
  queue_id: 7,
  conversation_id: 'conv-1',
  message_id: 'm1',
  relay_mode: 'ask',
  prompt: 'Which one?',
  choices: JSON.stringify(['A', 'B']),
  request: null,
  status: 'pending',
  created_at: '2026-01-01T00:00:00.000Z',
  expires_at: '2026-01-02T00:00:00.000Z',
  ...overrides,
});

const boardRow = (overrides = {}) => ({
  id: 'b1',
  queue_id: 8,
  conversation_id: 'conv-1',
  message_id: 'm2',
  board_type: 'generic',
  relay_mode: 'agent',
  title: 'Card',
  body: 'Body',
  actions_json: JSON.stringify([{ id: 'go', label: 'Go', mode: 'autopilot' }]),
  status: 'pending',
  created_at: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

test('a question envelope\'s context goes through the sanitizer', () => {
  const seen = [];
  const deps = fakeDeps({
    sanitizeRelayQuestionContext: (raw) => {
      seen.push(raw);
      return { sanitized: true, kept: raw.keep };
    },
  });
  const { formatQuestionRow } = createRelayCardFormatters(deps);
  const row = questionRow({
    request: JSON.stringify({ request: { kind: 'pick' }, context: { keep: 'this', secret: 'drop me' }, allowFreeform: false }),
  });
  const card = formatQuestionRow(row);
  assert.deepEqual(seen, [{ keep: 'this', secret: 'drop me' }]);
  assert.deepEqual(card.context, { sanitized: true, kept: 'this' });
  assert.deepEqual(card.request, { kind: 'pick' });
  assert.equal(card.allowFreeform, false);
  assert.deepEqual(card.choices, ['A', 'B']);
});

test('a request without envelope fields has no context and is not sanitized', () => {
  let calls = 0;
  const { formatQuestionRow } = createRelayCardFormatters(fakeDeps({
    sanitizeRelayQuestionContext: () => { calls += 1; return { sanitized: true }; },
  }));
  const card = formatQuestionRow(questionRow({ request: JSON.stringify({ kind: 'plain' }) }));
  assert.equal(calls, 0);
  assert.equal(card.context, null);
  assert.deepEqual(card.request, { kind: 'plain' });
  assert.equal(card.allowFreeform, false, 'choices given, no freeform');
});

test('a question and a board card with no known mode take the default relay mode', () => {
  const { formatQuestionRow, formatRelayBoardRow } = createRelayCardFormatters(fakeDeps({ defaultRelayMode: 'autopilot' }));
  assert.equal(formatQuestionRow(questionRow({ relay_mode: null })).mode, 'autopilot');
  assert.equal(formatQuestionRow(questionRow({ relay_mode: 'nonsense' })).mode, 'autopilot');
  assert.equal(formatQuestionRow(questionRow({ relay_mode: 'ask' })).mode, 'ask');
  assert.equal(formatRelayBoardRow(boardRow({ relay_mode: '' })).mode, 'autopilot');
  assert.equal(formatRelayBoardRow(boardRow({ relay_mode: 'plan' })).mode, 'plan');
});

test('the deps are read at each call, not when the formatters are made', () => {
  const deps = fakeDeps({ defaultRelayMode: 'agent' });
  const { formatQuestionRow, formatRelayBoardRow } = createRelayCardFormatters(deps);
  const envelope = JSON.stringify({ request: null, context: { keep: 'x' } });
  assert.equal(formatQuestionRow(questionRow({ relay_mode: null })).mode, 'agent');

  deps.defaultRelayMode = 'ask';
  deps.normalizeRelayMode = () => null;
  deps.sanitizeRelayQuestionContext = () => ({ swapped: true });
  deps.stmts = { getConvAnyStatus: { get: () => ({ plan_only: 1 }) } };

  const question = formatQuestionRow(questionRow({ relay_mode: 'agent', request: envelope }));
  assert.equal(question.mode, 'ask');
  assert.deepEqual(question.context, { swapped: true });
  const board = formatRelayBoardRow(boardRow({ relay_mode: 'agent' }));
  assert.equal(board.mode, 'ask');
  assert.equal(board.planOnly, true);
});

test('a board card: its actions, and "Approve plan" recommended on a plan-only session', () => {
  const lookups = [];
  const deps = fakeDeps({
    stmts: { getConvAnyStatus: { get: (id) => { lookups.push(id); return { plan_only: 1 }; } } },
  });
  const { formatRelayBoardRow } = createRelayCardFormatters(deps);
  const generic = formatRelayBoardRow(boardRow());
  assert.deepEqual(lookups, ['conv-1']);
  assert.deepEqual(generic.actions, [{ id: 'go', label: 'Go', mode: 'autopilot', prompt: null }]);
  assert.equal(generic.recommendedAction, null);
  assert.equal(generic.planOnly, true);

  const plan = formatRelayBoardRow(boardRow({ board_type: 'plan_ready', actions_json: null }));
  assert.equal(plan.recommendedAction, 'approve_only');
  assert.ok(plan.actions.some((action) => action.id === 'approve_only'), JSON.stringify(plan.actions));

  deps.stmts = { getConvAnyStatus: { get: () => ({ plan_only: 0 }) } };
  const notPlanOnly = formatRelayBoardRow(boardRow({ board_type: 'plan_ready', recommended_action: 'autopilot' }));
  assert.equal(notPlanOnly.recommendedAction, 'autopilot');
  assert.equal(notPlanOnly.planOnly, false);
});
