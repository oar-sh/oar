import test from 'node:test';
import assert from 'node:assert/strict';

import { MCP_AUDIT_MAX, createMcpHealth } from './health.mjs';

test('three unreachable failures within 60 s open the breaker for 30 s', () => {
  let at = 1_000_000;
  const health = createMcpHealth({ now: () => at });
  health.fail('docs', 'down', 'refused');
  at += 10_000;
  health.fail('docs', 'timeout', 'slow');
  assert.equal(health.breakerOpenFor('docs'), 0);
  at += 10_000;
  health.fail('docs', 'down', 'refused');
  assert.equal(health.breakerOpenFor('docs'), 30_000);
  at += 29_000;
  assert.equal(health.breakerOpenFor('docs'), 1_000);
  at += 1_000;
  assert.equal(health.breakerOpenFor('docs'), 0);
  assert.equal(health.view('docs').state, 'down');
});

test('failures spread over more than 60 s, or of another kind, do not open it', () => {
  let at = 0;
  const health = createMcpHealth({ now: () => at });
  for (const step of [0, 40_000, 40_000]) {
    at += step;
    health.fail('docs', 'down', 'x');
  }
  assert.equal(health.breakerOpenFor('docs'), 0);
  for (let index = 0; index < 5; index += 1) health.fail('other', 'auth', 'refused');
  assert.equal(health.breakerOpenFor('other'), 0);
  assert.equal(health.view('other').state, 'auth');
});

test('an answer resets the count; the view and the audit ring', () => {
  let at = 0;
  const health = createMcpHealth({ now: () => at });
  health.fail('docs', 'down', 'x');
  health.fail('docs', 'down', 'x');
  health.ok('docs', { latencyMs: 12 });
  health.fail('docs', 'down', 'x');
  assert.equal(health.breakerOpenFor('docs'), 0);
  assert.equal(health.view('nothing').state, 'unknown');
  for (let index = 0; index < MCP_AUDIT_MAX + 5; index += 1) health.record('docs', { tool: `t${index}`, conversationId: 'c1', durationMs: 1, outcome: 'ok', bytes: 3 });
  const calls = health.calls('docs');
  assert.equal(calls.length, MCP_AUDIT_MAX);
  assert.equal(calls[0].tool, 't5');
  assert.deepEqual(Object.keys(calls[0]).sort(), ['at', 'bytes', 'conversationId', 'durationMs', 'outcome', 'tool']);
  health.forget('docs');
  assert.equal(health.view('docs').state, 'unknown');
  assert.equal(health.view('docs').lastError, null);
});
