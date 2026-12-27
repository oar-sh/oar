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
// The settings, balance and usage import services and the attribution are
// built once in services/deepseek-provider.mjs.
const deepseekSource = fs.readFileSync(path.join(__dirname, 'services', 'deepseek-provider.mjs'), 'utf8').replace(/\r\n/g, '\n');
// The launch environment is built in its own module.
const launchEnvModuleSource = fs.readFileSync(path.join(__dirname, 'services', 'session-worker-launch-env.mjs'), 'utf8').replace(/\r\n/g, '\n');

function sliceBetween(startMarker, endMarker) {
  const start = runtimeSource.indexOf(startMarker);
  assert.notEqual(start, -1, `expected server-runtime.mjs to contain ${startMarker}`);
  const end = runtimeSource.indexOf(endMarker, start);
  assert.notEqual(end, -1, `expected ${endMarker} after ${startMarker}`);
  return runtimeSource.slice(start, end);
}

test('the DeepSeek settings service is built on the settings table and handed to the routes', () => {
  assert.match(deepseekSource, /\n  const deepseekSettingsService = createDeepSeekSettingsService\(\{/);
  assert.match(deepseekSource, /listProviderCandidates: \(\) => stmts\.listRuntimeSessionProviderCandidates\?\.all\?\.\(\) \|\| \[\]/);
  // The runtime builds it once, with its statements and settings reader.
  assert.equal(runtimeSource.split('createDeepSeekProvider(').length - 1, 1);
  assert.match(runtimeSource, /\nconst \{ deepseekSettingsService, getDeepSeekProviderSettings, deepseekBalanceService, deepseekUsageImportService, deepseekAttributionForConversation \} = createDeepSeekProvider\(\{ readAppSettingValue, stmts, db, workerPostRedaction, modelRefreshLedger, workspaceRootAttributionMode, currentWorkspaceRootPath: \(\) => currentWorkspaceRootPath\(\) \}\);\n/);
  const depsSource = sliceBetween('const sharedRouteDeps = {', '\n};');
  assert.match(depsSource, /\n  getDeepSeekProviderSettings,\n/);
  // Wrapped: a save that leaves DeepSeek enabled installs the Claude SDK.
  assert.match(depsSource, /\n  deepseekSettingsService: withAgentSdkUpdate\(deepseekSettingsService, [^\n]*\),\n/);
});

test('a DeepSeek conversation gets its own worker and never falls through to a Copilot launch', () => {
  const from = launchEnvModuleSource.indexOf('function buildSessionWorkerLaunchEnvForSession(');
  assert.notEqual(from, -1);
  const to = launchEnvModuleSource.indexOf('\nfunction buildSessionWorkerLaunchEnvWithAgentToken(', from);
  assert.notEqual(to, -1, 'missing function buildSessionWorkerLaunchEnvWithAgentToken(');
  const launchSource = launchEnvModuleSource.slice(from, to);
  // Cleared for every other launch, whatever its provider.
  assert.match(launchSource, /const cleared = [^;]*applyDeepSeekProviderEnvironment\(/);
  const deepseekBranch = launchSource.indexOf("if (providerType === 'deepseek') {");
  const copilotFallThrough = launchSource.indexOf('const sdkPath = resolveCopilotSdkLaunchPath({ config, env: sessionWorkerLaunchEnv });');
  assert.notEqual(deepseekBranch, -1);
  assert.ok(deepseekBranch < copilotFallThrough, 'the deepseek branch must come before the Copilot fall-through');
  const branch = launchSource.slice(deepseekBranch, copilotFallThrough);
  assert.match(branch, /return applyDeepSeekProviderEnvironment\(cleared, \{/);
  assert.match(branch, /apiKey: deepseekSettings\.apiKey,/);
  assert.match(branch, /configDir: deepseekClaudeConfigDir,/);
  assert.match(runtimeSource, /const DEEPSEEK_CLAUDE_CONFIG_DIR = path\.join\(DATA_DIR, 'deepseek-claude'\);/);
  // The runtime hands that folder to the launch environment.
  const launchEnvCall = sliceBetween('const { buildSessionWorkerLaunchEnvWithAgentToken } = createSessionWorkerLaunchEnv({', '\n});');
  assert.match(launchEnvCall, /\n  deepseekClaudeConfigDir: DEEPSEEK_CLAUDE_CONFIG_DIR,\n/);
});

test('a DeepSeek delivery carries DeepSeek attribution, the Claude command limit and a 400K window by default', () => {
  // The socket delivery is built in services/worker-socket-delivery.mjs, with
  // the attribution the runtime hands it.
  const deliveryModule = fs.readFileSync(path.join(__dirname, 'services', 'worker-socket-delivery.mjs'), 'utf8').replace(/\r\n/g, '\n');
  const from = deliveryModule.indexOf('// Piggybacked settings so workers pick up slider changes');
  assert.notEqual(from, -1, 'expected worker-socket-delivery.mjs to carry the settings');
  const deliverySource = deliveryModule.slice(from, deliveryModule.indexOf('\n      routing: {', from));
  assert.match(sliceBetween('} = createWorkerSocketDelivery({', '\n});'), /\n  deepseekAttributionForConversation,\n/);
  assert.match(deliverySource, /\?\? \(deliveredProvider === 'deepseek' \? DEEPSEEK_DEFAULT_AUTO_COMPACT_WINDOW : null\)/);
  assert.match(deliverySource, /attribution: deepseekAttributionForConversation\(conv, out\.providerModel \|\| out\.model\)/);
  const attributionStart = deepseekSource.indexOf('  function deepseekAttributionForConversation(');
  assert.notEqual(attributionStart, -1);
  const attributionSource = deepseekSource.slice(attributionStart, deepseekSource.indexOf('\n  }\n', attributionStart));
  // A folder set to vanilla gets OAR's trailer: Claude Code's would credit Claude.
  assert.match(attributionSource, /mode: resolved === 'vanilla' \? 'oar' : resolved/);
  assert.match(attributionSource, /modelLabel: deepseekModelLabel\(modelId\)/);
});

test('runtime binding knows deepseek', () => {
  const bindingSource = sliceBetween('function ensureRuntimeSessionBinding(', '\nfunction bootstrapRuntimeSessionBindings(');
  // The runtime asks shared/provider-routing.mjs: deepseek binds as itself, with its model.
  assert.match(bindingSource, /resolveBindingProviderType\(normalizedRequestedProviderType,/);
  assert.match(bindingSource, /bindingKeepsProviderModel\(resolvedProviderType\)/);
  assert.equal(resolveBindingProviderType('deepseek', { openAIEnabled: true }), 'deepseek');
  assert.equal(bindingKeepsProviderModel('deepseek'), true);
});

test('the DeepSeek session-root resolver is built over the DeepSeek config dir with no home', () => {
  assert.match(
    runtimeSource,
    /const deepseekSessionRootResolver = createClaudeSessionRootResolver\(\{\n  fs,\n  path,\n  env: \{ CLAUDE_CONFIG_DIR: DEEPSEEK_CLAUDE_CONFIG_DIR \},\n  homedir: \(\) => '',\n\}\);/,
  );
  const depsSource = sliceBetween('const sharedRouteDeps = {', '\n};');
  assert.match(depsSource, /resolveDeepSeekSessionRoot: deepseekSessionRootResolver\.resolveClaudeSessionRoot,/);
});
