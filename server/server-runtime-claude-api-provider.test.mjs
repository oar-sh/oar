'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { bindingKeepsProviderModel, resolveBindingProviderType } from '../shared/provider-routing.mjs';

// server-runtime.mjs boots a live server on import, so these tests read the
// source as text, like the other provider suites.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const runtimeSource = fs.readFileSync(path.join(__dirname, 'server-runtime.mjs'), 'utf8').replace(/\r\n/g, '\n');
// The launch environment is built in its own module.
const launchEnvSource = fs.readFileSync(path.join(__dirname, 'services', 'session-worker-launch-env.mjs'), 'utf8').replace(/\r\n/g, '\n');
// The worker socket's delivery is built in its own module.
const deliveryModuleSource = fs.readFileSync(path.join(__dirname, 'services', 'worker-socket-delivery.mjs'), 'utf8').replace(/\r\n/g, '\n');
// The claim checks and the fenced rows' handlers are built in their own module.
const claimChecksSource = fs.readFileSync(path.join(__dirname, 'services', 'worker-claim-checks.mjs'), 'utf8').replace(/\r\n/g, '\n');

function claimChecksSlice(startMarker, endMarker) {
  const start = claimChecksSource.indexOf(startMarker);
  assert.notEqual(start, -1, `expected worker-claim-checks.mjs to contain ${startMarker}`);
  const end = claimChecksSource.indexOf(endMarker, start);
  assert.notEqual(end, -1, `expected ${endMarker} after ${startMarker}`);
  return claimChecksSource.slice(start, end);
}
// The billing swap and its worker replacement are built in their own module.
const replacementWiringSource = fs.readFileSync(path.join(__dirname, 'services', 'worker-replacement-wiring.mjs'), 'utf8').replace(/\r\n/g, '\n');

function replacementWiringSlice(startMarker, endMarker) {
  const start = replacementWiringSource.indexOf(startMarker);
  assert.notEqual(start, -1, `expected worker-replacement-wiring.mjs to contain ${startMarker}`);
  const end = replacementWiringSource.indexOf(endMarker, start);
  assert.notEqual(end, -1, `expected ${endMarker} after ${startMarker}`);
  return replacementWiringSource.slice(start, end);
}

function deliveryFunctionSource() {
  const start = deliveryModuleSource.indexOf('async function requestSessionWorkerSocketDelivery(');
  assert.notEqual(start, -1, 'expected worker-socket-delivery.mjs to contain requestSessionWorkerSocketDelivery');
  const end = deliveryModuleSource.indexOf('\n  async function recoverUndeliveredSessionWorkerMessage(', start);
  assert.notEqual(end, -1, 'expected recoverUndeliveredSessionWorkerMessage after it');
  return deliveryModuleSource.slice(start, end);
}

// The primer is built in services/pending-worker-priming.mjs, which the
// runtime makes once.
const primingSource = fs.readFileSync(path.join(__dirname, 'services', 'pending-worker-priming.mjs'), 'utf8').replace(/\r\n/g, '\n');

function primingSlice(start, end) {
  const from = primingSource.indexOf(start);
  assert.notEqual(from, -1, `missing ${start} in pending-worker-priming.mjs`);
  const to = primingSource.indexOf(end, from);
  assert.notEqual(to, -1, `missing ${end} after ${start}`);
  return primingSource.slice(from, to);
}

function sliceBetween(startMarker, endMarker) {
  const start = runtimeSource.indexOf(startMarker);
  assert.notEqual(start, -1, `expected server-runtime.mjs to contain ${startMarker}`);
  const end = runtimeSource.indexOf(endMarker, start);
  assert.notEqual(end, -1, `expected ${endMarker} after ${startMarker}`);
  return runtimeSource.slice(start, end);
}

test('the Claude API settings service is built on the settings table over the Claude settings', () => {
  const serviceSource = sliceBetween('const claudeApiSettingsService = createClaudeApiSettingsService({', '\n});');
  assert.match(serviceSource, /readSetting: readAppSettingValue,/);
  assert.match(serviceSource, /listProviderCandidates: \(\) => stmts\.listRuntimeSessionProviderCandidates\?\.all\?\.\(\) \|\| \[\]/);
  assert.match(serviceSource, /getClaudeProviderSettings: \(\) => getClaudeProviderSettings\(\),/);
  const depsSource = sliceBetween('const sharedRouteDeps = {', '\n};');
  assert.match(depsSource, /\n  getClaudeApiProviderSettings,\n/);
  // Wrapped: a save that leaves Claude API enabled installs the Claude SDK.
  assert.match(depsSource, /\n  claudeApiSettingsService: withAgentSdkUpdate\(claudeApiSettingsService, [^\n]*\),\n/);
});

test('a Claude API conversation launches the Claude API worker with the saved key, never Claude or Copilot', () => {
  const from = launchEnvSource.indexOf('function buildSessionWorkerLaunchEnvForSession(');
  assert.notEqual(from, -1);
  const to = launchEnvSource.indexOf('\nfunction buildSessionWorkerLaunchEnvWithAgentToken(', from);
  assert.notEqual(to, -1, 'missing function buildSessionWorkerLaunchEnvWithAgentToken(');
  const launchSource = launchEnvSource.slice(from, to);
  // Every launch clears the Claude API variables first, so no other kind
  // inherits the key.
  assert.match(launchSource, /const cleared = applyImageWorkerEnvironment\(applyCodexPlanProviderEnvironment\(applyOpenAICodexProviderEnvironment\(applyGeminiPlanProviderEnvironment\(applyModelBridgeProviderEnvironment\(applyClaudeApiProviderEnvironment\(/);
  const branch = launchSource.indexOf("if (providerType === 'claude-api') {");
  const copilotFallThrough = launchSource.indexOf('const sdkPath = resolveCopilotSdkLaunchPath({ config, env: sessionWorkerLaunchEnv });');
  assert.notEqual(branch, -1);
  assert.ok(branch < copilotFallThrough, 'the claude-api branch must come before the Copilot fall-through');
  const branchSource = launchSource.slice(branch, launchSource.indexOf('\n  }\n', branch));
  assert.doesNotMatch(branchSource, /claude-api-worker-not-available/);
  assert.match(branchSource, /const claudeApiSettings = getClaudeApiProviderSettings\(\);/);
  assert.match(branchSource, /return applyClaudeApiProviderEnvironment\(cleared, \{/);
  assert.match(branchSource, /enabled: true,/);
  // The chat's model; no settings model stands in.
  assert.match(branchSource, /runtimeSession\?\.provider_model \|\| runtimeSession\?\.model \|\| ''/);
  assert.doesNotMatch(branchSource, /claudeApiSettings\.model/);
  assert.match(branchSource, /apiKey: claudeApiSettings\.apiKey,/);
  // The host's Claude Code state: no config dir of its own.
  assert.doesNotMatch(branchSource, /configDir|CLAUDE_CONFIG_DIR/);
});

test('a Claude API delivery carries Claude\'s attribution and background command limit', () => {
  const deliverySource = deliveryFunctionSource();
  assert.match(deliverySource, /const localClaude = deliveredProvider === 'claude' \|\| deliveredProvider === 'claude-api';/);
  assert.match(deliverySource, /if \(!localClaude && deliveredProvider !== 'claude-cloud'\) return \{\};/);
  assert.match(deliverySource, /relayFolderFallback: localClaude,/);
  assert.match(deliverySource, /\.\.\.\(localClaude\s*\?\s*\{ claudeBackgroundCommandLimitMs:/);
  // The compaction window is read for every provider; only DeepSeek has a
  // default of its own.
  assert.match(deliverySource, /autoCompactWindow: parseAutoCompactWindow\(conv\?\.auto_compact_window\)/);
});

test('runtime binding knows claude-api, never folded into claude', () => {
  const bindingSource = sliceBetween('function ensureRuntimeSessionBinding(', '\nfunction bootstrapRuntimeSessionBindings(');
  // The runtime asks shared/provider-routing.mjs, which binds claude-api as
  // itself and keeps its model.
  assert.match(bindingSource, /resolveBindingProviderType\(normalizedRequestedProviderType,/);
  assert.match(bindingSource, /bindingKeepsProviderModel\(resolvedProviderType\)/);
  assert.equal(resolveBindingProviderType('claude-api', { openAIEnabled: true }), 'claude-api');
  assert.equal(bindingKeepsProviderModel('claude-api'), true);
});

test('the billing switch: the delivery fences by the worker\'s kind and fails a Claude API row closed when the key is unusable', () => {
  const delivery = deliveryFunctionSource();
  assert.match(delivery, /workerKind: workerKind \|\| sessionWorkerRegistry\?\.getWorker\?\.\(requesterSessionId\)\?\.kind \|\| null,/);
  assert.match(delivery, /claudeApiClaimCheck: deps\.claudeApiClaimCheck,/);
  assert.match(delivery, /onBillingFence: deps\.handleClaudeBillingFence,/);
  // The runtime hands the check, the fence and the swap in, read at each call.
  const wiring = sliceBetween('} = createWorkerSocketDelivery({', '\n});');
  assert.match(wiring, /\n  get claudeApiClaimCheck\(\) \{ return claudeApiClaimCheck; \},\n/);
  assert.match(wiring, /\n  get handleClaudeBillingFence\(\) \{ return handleClaudeBillingFence; \},\n/);
  assert.match(wiring, /\n  get claudeBillingSwapService\(\) \{ return claudeBillingSwapService; \},\n/);
  // The stated kind is registered with the worker on its first delivery request.
  assert.match(delivery, /const statedKind = normalizeWorkerKind\(workerKind\);/);
  assert.match(delivery, /\.\.\.\(statedKind \? \{ kind: statedKind \} : \{\}\),/);
  assert.match(delivery, /else if \(statedKind && existingWorker\.kind !== statedKind\)/);
  // The first delivery after a swap says so to the new worker.
  assert.match(delivery, /deps\.claudeBillingSwapService\.takeSwapNote\(out\.ownerSessionId\)/);
  const check = claimChecksSlice('function claudeApiClaimCheck() {', '\n  }');
  assert.match(check, /settings\?\.configured !== true/);
  assert.match(check, /settings\?\.enabled !== true/);
  // Switched off (a key saved): its note says to switch it on, not to set it up.
  assert.match(check, /error: 'Claude API is switched off, so this turn did not run\.', switchedOff: true \}/);
  // The cap: one seam for the claim and the switch, failing closed.
  assert.match(check, /cap = getClaudeApiCapState\(\) \|\| null; \} catch \{ cap = \{ reached: true \}; \}/);
  assert.match(check, /code: 'CLAUDE_API_CAP_REACHED'/);
  // The real cap (services/plan-usage-claude-api.mjs), and the routes ask
  // the same seam: an agent's send and a new Claude API chat.
  assert.match(sliceBetween('function getClaudeApiCapState() {', '\n}'), /return claudeApiPlanUsage\.getCapState\(\);/);
  assert.match(runtimeSource, /const claudeApiPlanUsage = createClaudeApiPlanUsage\(\{\n  usageService: claudeApiUsageService,\n  getSettings: \(\) => getClaudeApiProviderSettings\(\),\n\}\);/);
  assert.match(runtimeSource, /\n  claudeApiPlanUsage,\n  getClaudeApiCapState,\n/);
  // A flip of the cap re-announces the open Claude chats' billing states.
  const watch = sliceBetween('const claudeApiCapWatch = createClaudeApiCapWatch({', '\n});');
  assert.match(watch, /getCapState: \(\) => getClaudeApiCapState\(\),/);
  assert.match(watch, /io\.emit\('conversation_billing', \{ conversationId: id, billing \}\)/);
  // Its clock is a runtime timer, cleared with the others at shutdown.
  assert.match(runtimeSource, /claudeApiCapWatch\.check\('boot'\);\nruntimeTimers\.claudeApiCapClock = setInterval\(\(\) => claudeApiCapWatch\.check\('clock'\), 5 \* 60 \* 1000\);/);
  assert.match(sliceBetween('const runtimeTimers = {', '\n};'), /claudeApiCapClock: null,/);
  // Deleted chats are not announced.
  assert.match(sliceBetween('const listOpenClaudeChats = db.prepare(`', '`);'), /COALESCE\(c\.status, ''\) != 'deleted'/);
  assert.match(runtimeSource, /\n  checkClaudeApiCap: \(reason\) => claudeApiCapWatch\.check\(reason\),\n  claudeApiStopLedger,\n/);
  // The cap clearing ends every chat's stop-note episode.
  assert.match(runtimeSource, /const claudeApiStopLedger = createClaudeApiStopNoteLedger\(\);/);
  assert.match(watch, /if \(!reached\) claudeApiStopLedger\.clearAll\(\);/);
  const switchService = sliceBetween('const claudeBillingSwitchService = createClaudeBillingSwitchService({', '\n});');
  assert.match(switchService, /getClaudeApiCapState: \(\) => getClaudeApiCapState\(\),/);
  const fence = claimChecksSlice('function handleClaudeBillingFence(fence) {', '\n  }\n');
  assert.match(fence, /fence\?\.reason === 'claude-api-unavailable'/);
  assert.match(fence, /failRecoveredRowTerminally\(row, 'claude-api-unavailable'/);
  assert.match(fence, /claudeApiRemedyText\(\{ code, switchedOff: fence\.refusal\?\.switchedOff === true \}\)/);
  assert.match(fence, /claudeBillingSwapService\.request\(fence\)/);
});

test('the billing swap stops the old worker with launches blocked, then launches without reusing a process', () => {
  // The stop and the launch are services/worker-replacement.mjs's (the order,
  // the killed marker on a failed stop and the no-reuse launch are tested
  // there); the runtime builds the swap's instance on the runtime's own
  // registry, supervisor and process tools, its warnings tagged BILLING SWAP.
  const swap = replacementWiringSlice('const claudeBillingSwapService = createClaudeBillingSwapService({', '\n  });');
  assert.match(swap, /stopWorker: billingSwapWorkerReplacement\.stopWorker,/);
  assert.match(swap, /launchWorker: billingSwapWorkerReplacement\.launchWorker,/);
  assert.match(replacementWiringSource, /const billingSwapWorkerReplacement = createRuntimeWorkerReplacement\('BILLING SWAP'\);/);
  const factory = replacementWiringSlice('function createRuntimeWorkerReplacement(tag) {', '\n  }\n');
  assert.match(factory, /registry: sessionWorkerRegistry,/);
  assert.match(factory, /supervisor: sessionWorkerSupervisor,/);
  assert.match(factory, /processInspector: sessionWorkerProcessInspector,/);
  assert.match(factory, /stopSessionWorkerProcesses,/);
  assert.match(factory, /killTmuxSession,/);
  assert.match(factory, /logPrefix: \(\) => `\$\{runtimeLogPrefix\(\)\}\$\{tag\} `,/);
  // The relay's own record of a claimed turn comes before the snapshot.
  assert.match(swap, /hasRunningTurn: \(sid\) => \(stmts\.listProcessingRowsForOwner\?\.all\?\.\(sid\) \|\| \[\]\)\.length > 0,/);
});

// A compacted Claude chat keeps its billing: services/conversation-compaction-service.test.mjs.
test('the key removal counts live workers on the key', () => {
  const settings = sliceBetween('const claudeApiSettingsService = createClaudeApiSettingsService({', '\n});');
  assert.match(settings, /countLiveKeyWorkers: \(\) => \(sessionWorkerRegistry\?\.listWorkers\?\.\(\) \|\| \[\]\)\.filter\(\(worker\) => worker\?\.kind === 'claude-api'\)\.length,/);
  // The worker socket service is built in services/worker-socket-wiring.mjs.
  const socketWiringSource = fs.readFileSync(path.join(__dirname, 'services', 'worker-socket-wiring.mjs'), 'utf8').replace(/\r\n/g, '\n');
  const socketsFrom = socketWiringSource.indexOf('const sessionWorkerWebSocketService = createSessionWorkerWebSocketService({');
  assert.notEqual(socketsFrom, -1, 'expected worker-socket-wiring.mjs to build the worker socket service');
  const sockets = socketWiringSource.slice(socketsFrom, socketWiringSource.indexOf('\n  });', socketsFrom));
  assert.match(sockets, /onWorkerKind: \(sessionId, kind\) => \{/);
});

test('the primer launches no Claude API worker while Claude API cannot run a turn; its rows fail closed', () => {
  // The primer's loop is services/queue-waker.mjs (its test covers a throw
  // costing only that session its launch); the runtime hands it the check.
  const wiring = primingSlice('const pendingWorkerPrimer = createPendingWorkerPrimer({', '\n  });');
  // Claude API first; a Copilot chat while Copilot is off is the other case.
  assert.match(wiring, /failRowsWithoutLaunch: \(sid\) => failClaudeApiRowsWithoutLaunch\(sid\) \|\| failCopilotRowsWithoutLaunch\(sid\),/);
  const primerSource = fs.readFileSync(path.join(__dirname, 'services', 'queue-waker.mjs'), 'utf8');
  const loop = primerSource.slice(primerSource.indexOf('export function createPendingWorkerPrimer('), primerSource.indexOf('export function createQueueWaker('));
  assert.ok(loop.indexOf('failRowsWithoutLaunch(sdkSessionId)') < loop.indexOf('ensureWorker(sdkSessionId)'), 'checked before the launch');
  assert.match(loop, /try \{\n[^]*?if \(failRowsWithoutLaunch\(sdkSessionId\)\) continue;\n {6}\} catch \(error\) \{\n[^]*?continue;\n {6}\}/);
  const skip = claimChecksSlice('function failClaudeApiRowsWithoutLaunch(sdkSessionId) {', '\n  }');
  assert.match(skip, /normalizeClaudeBilling\(runtime\?\.provider_type\) !== 'claude-api'/);
  // A check that throws fails this session's key rows closed.
  assert.match(skip, /try \{\n      refusal = claudeApiClaimCheck\(\);\n    \} catch \(error\) \{/);
  assert.match(skip, /code: 'CLAUDE_API_NOT_CONFIGURED',/);
  assert.match(skip, /handleClaudeBillingFence\(\{ reason: 'claude-api-unavailable', messageId: row\.id, refusal \}\)/);
  // The unarchive's wake asks the same check before its launch
  // (conversation-lifecycle-routes.mjs, through the shared route deps).
  assert.match(sliceBetween('const sharedRouteDeps = {', '\n};'), /\n  failClaudeApiRowsWithoutLaunch,\n/);
});
