import test from 'node:test';
import assert from 'node:assert/strict';

import { createWorkerClaimChecks } from './worker-claim-checks.mjs';

// The checks over fakes.
function harness({ settings = { configured: true, enabled: true }, cap = { reached: false }, copilotOn = true, providerType = 'claude-api', rows = [] } = {}) {
  const failed = [];
  const swaps = [];
  const deps = {
    stmts: {
      getRuntimeSessionBySdkSessionId: { get: () => ({ provider_type: providerType }) },
      getRuntimeSessionByConversation: { get: () => null },
      listPendingClaudeApiRowsForSession: { all: () => rows },
      listPendingRowsForSession: { all: () => rows },
      findQById: { get: (id) => rows.find((row) => row.id === id) || null },
    },
    runtimeLogPrefix: () => '',
    getClaudeApiProviderSettings: () => settings,
    getClaudeApiCapState: () => {
      if (cap instanceof Error) throw cap;
      return cap;
    },
    isCopilotEnabled: () => copilotOn,
    failRecoveredRowTerminally: (row, reason, failure) => failed.push({ id: row.id, reason, failure }),
    claudeBillingSwapService: { request: (fence) => { swaps.push(fence); return { state: 'waiting' }; } },
  };
  return { checks: createWorkerClaimChecks(deps), failed, swaps };
}

function quietly(fn) {
  const warn = console.warn;
  console.warn = () => {};
  try { return fn(); } finally { console.warn = warn; }
}

test('hands back the checks and the fenced rows\' handlers', () => {
  assert.deepEqual(Object.keys(harness().checks).sort(), [
    'claudeApiClaimCheck',
    'copilotClaimCheck',
    'failClaudeApiRowsWithoutLaunch',
    'failCopilotRowsWithoutLaunch',
    'failFencedRow',
    'handleClaudeBillingFence',
    'handleCopilotFence',
  ]);
});

test('the Claude API check: no key, switched off, the cap, and a cap that cannot be read', () => {
  assert.equal(harness().checks.claudeApiClaimCheck(), null);
  assert.equal(harness({ settings: { configured: false } }).checks.claudeApiClaimCheck().code, 'CLAUDE_API_NOT_CONFIGURED');
  assert.equal(harness({ settings: { configured: true, enabled: false } }).checks.claudeApiClaimCheck().switchedOff, true);
  assert.equal(harness({ cap: { reached: true } }).checks.claudeApiClaimCheck().code, 'CLAUDE_API_CAP_REACHED');
  assert.equal(harness({ cap: new Error('totals unreadable') }).checks.claudeApiClaimCheck().code, 'CLAUDE_API_CAP_REACHED');
});

test('a Claude API session that cannot run a turn has its pending rows failed instead of a launch', () => {
  const rows = [{ id: 'q-1', status: 'pending' }];
  const { checks, failed } = harness({ settings: { configured: false }, rows });
  assert.equal(quietly(() => checks.failClaudeApiRowsWithoutLaunch('session-1')), true);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason, 'claude-api-unavailable');
  assert.match(failed[0].failure.failureText, /Error code: relay\.claude-api-not-configured\.$/);
  assert.equal(harness({ providerType: 'claude', settings: { configured: false }, rows }).checks.failClaudeApiRowsWithoutLaunch('session-1'), false);
});

test('Copilot off: the claim refuses, and a Copilot session\'s pending rows fail instead of a launch', () => {
  assert.equal(harness().checks.copilotClaimCheck(), null);
  assert.ok(harness({ copilotOn: false }).checks.copilotClaimCheck());
  const rows = [{ id: 'q-1', status: 'pending' }, { id: 'q-2', status: 'processing' }];
  const { checks, failed } = harness({ copilotOn: false, providerType: 'github', rows });
  assert.equal(quietly(() => checks.failCopilotRowsWithoutLaunch('session-1')), true);
  assert.deepEqual(failed.map((row) => [row.id, row.reason]), [['q-1', 'copilot-switched-off']], 'only a row still pending fails');
  assert.equal(harness({ copilotOn: false, providerType: 'openai', rows }).checks.failCopilotRowsWithoutLaunch('session-1'), false);
});

test('a billing fence goes to the swap service', () => {
  const { checks, swaps, failed } = harness();
  checks.handleClaudeBillingFence({ reason: 'billing', messageId: 'q-1', rowBilling: 'claude-api' });
  assert.equal(swaps.length, 1);
  assert.equal(failed.length, 0);
});
