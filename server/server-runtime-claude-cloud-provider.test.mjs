import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { bindingKeepsProviderModel, resolveBindingProviderType } from '../shared/provider-routing.mjs';
import {
  applyClaudeCloudProviderEnvironment,
  applyClaudeProviderEnvironment,
  applyCopilotSdkProviderEnvironment,
  applyCursorProviderEnvironment,
  applyGrokProviderEnvironment,
  applyOpenAIProviderEnvironment,
  resolveWorkerKind,
} from './services/session-worker-launch-service.mjs';

// server-runtime.mjs boots a live server on import, so these tests inspect the
// source as text instead of importing it (as the other provider suites do).
const sourcePath = fileURLToPath(new URL('./server-runtime.mjs', import.meta.url));
const source = fs.readFileSync(sourcePath, 'utf8').replace(/\r\n/g, '\n');
// The cloud credentials, client and services are built in their own module.
const cloudProviderPath = fileURLToPath(new URL('./services/claude-cloud-provider.mjs', import.meta.url));
const cloudProviderSource = fs.readFileSync(cloudProviderPath, 'utf8').replace(/\r\n/g, '\n');
// The launch environment is built in its own module.
const launchEnvModulePath = fileURLToPath(new URL('./services/session-worker-launch-env.mjs', import.meta.url));
const launchEnvModuleSource = fs.readFileSync(launchEnvModulePath, 'utf8').replace(/\r\n/g, '\n');

function sliceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `expected server-runtime.mjs to contain ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `expected ${endMarker} after ${startMarker}`);
  return source.slice(start, end);
}

const launchEnvStart = launchEnvModuleSource.indexOf('function buildSessionWorkerLaunchEnvForSession(deps, targetSessionId) {');
assert.notEqual(launchEnvStart, -1, 'expected session-worker-launch-env.mjs to contain buildSessionWorkerLaunchEnvForSession');
const launchEnvSource = launchEnvModuleSource.slice(launchEnvStart, launchEnvModuleSource.indexOf('\nfunction ', launchEnvStart));

test('a claude-cloud session gets its own launch branch, ahead of the Copilot fall-through', () => {
  const cloudBranch = launchEnvSource.indexOf(`if (providerType === 'claude-cloud') {`);
  const claudeBranch = launchEnvSource.indexOf(`if (providerType === 'claude') {`);
  const copilotFallThrough = launchEnvSource.indexOf('const sdkPath = resolveCopilotSdkLaunchPath({ config, env: sessionWorkerLaunchEnv });');
  assert.notEqual(cloudBranch, -1);
  assert.notEqual(claudeBranch, -1);
  assert.notEqual(copilotFallThrough, -1);
  assert.ok(cloudBranch < copilotFallThrough, 'the cloud branch returns before the Copilot path');
  const branch = launchEnvSource.slice(cloudBranch, claudeBranch > cloudBranch ? claudeBranch : copilotFallThrough);
  assert.match(branch, /return applyClaudeCloudProviderEnvironment\(cleared, \{\s*enabled: true,\s*model: cloudModel,\s*\}\);/);
  // The Claude branch is still the Claude provider's own, on the chat's model.
  assert.match(launchEnvSource, /if \(providerType === 'claude'\) \{\s*const claudeModel = String\(runtimeSession\?\.provider_model \|\| runtimeSession\?\.model \|\| ''\)\.trim\(\);\s*return applyClaudeProviderEnvironment\(/);
});

test('the cloud launch environment is the kind and the model: no login, no key', () => {
  const cloudBranch = launchEnvSource.slice(
    launchEnvSource.indexOf(`if (providerType === 'claude-cloud') {`),
    launchEnvSource.indexOf(`if (providerType === 'claude') {`),
  );
  assert.doesNotMatch(cloudBranch, /token|apiKey|credential|getAccessToken/i);
  // And nothing in the runtime asks the credentials module for the token:
  // only the cloud client does, inside shared/claude-cloud.
  assert.doesNotMatch(source, /getAccessToken/);
  assert.doesNotMatch(source, /CLAUDE_CODE_OAUTH_TOKEN/);
  // Nor the launch environment's module, which holds the cloud branch.
  assert.match(launchEnvModuleSource, /return applyClaudeCloudProviderEnvironment\(cleared, \{/);
  assert.doesNotMatch(launchEnvModuleSource, /getAccessToken/);
  assert.doesNotMatch(launchEnvModuleSource, /CLAUDE_CODE_OAUTH_TOKEN/);
  // Nor the module that builds the client.
  assert.match(cloudProviderSource, /const claudeCloudClient = createClaudeCloudClient\(/);
  assert.doesNotMatch(cloudProviderSource, /getAccessToken/);
  assert.doesNotMatch(cloudProviderSource, /CLAUDE_CODE_OAUTH_TOKEN/);
});

test('the clear chain the runtime runs removes a stale cloud kind before binding another provider', () => {
  assert.match(
    launchEnvSource,
    /const cleared = applyImageWorkerEnvironment\(applyCodexPlanProviderEnvironment\(applyOpenAICodexProviderEnvironment\(applyGeminiPlanProviderEnvironment\(applyModelBridgeProviderEnvironment\(applyClaudeApiProviderEnvironment\(applyDeepSeekProviderEnvironment\(applyClaudeCloudProviderEnvironment\(applyCopilotSdkProviderEnvironment\(applyGrokProviderEnvironment\(applyCursorProviderEnvironment\(applyClaudeProviderEnvironment\(applyOpenAIProviderEnvironment\(sessionWorkerLaunchEnv\)\)\)\)\)\)\)\)\)\)\)\)\);/,
  );
  // The same chain, run for real: a base environment that names the cloud
  // worker must not leak it into a GitHub session's launch.
  const cleared = applyClaudeCloudProviderEnvironment(applyCopilotSdkProviderEnvironment(applyGrokProviderEnvironment(
    applyCursorProviderEnvironment(applyClaudeProviderEnvironment(applyOpenAIProviderEnvironment({
      COPILOT_WEB_RELAY_WORKER_KIND: 'claude-cloud',
      CLAUDE_CLOUD_RELAY_MODEL: 'claude-sonnet-5-5',
    }))),
  )));
  assert.equal(resolveWorkerKind(cleared), '');
  assert.deepEqual(cleared, {});
});

test('runtime session binding honors an explicit claude-cloud provider type', () => {
  const bindingSource = sliceBetween(
    'function ensureRuntimeSessionBinding(',
    '\nfunction bootstrapRuntimeSessionBindings(',
  );
  assert.match(bindingSource, /bindingKeepsProviderModel\(resolvedProviderType\)/);
  // The runtime asks shared/provider-routing.mjs, evaluated for real here: the
  // explicit type wins over the configured default, and `claude` stays `claude`.
  assert.match(bindingSource, /const resolvedProviderType = resolveBindingProviderType\(normalizedRequestedProviderType, \{ openAIEnabled: openAISettings\?\.enabled === true \}\);/);
  const resolve = (type, settings) => resolveBindingProviderType(type, { openAIEnabled: settings?.enabled === true });
  assert.equal(resolve('claude-cloud', { enabled: true }), 'claude-cloud');
  // The model-bridge kinds bind as themselves, never as `openai`.
  assert.equal(resolve('openai-api', { enabled: true }), 'openai-api');
  assert.equal(resolve('gemini', { enabled: true }), 'gemini');
  // So does gemini-plan (agy on the Google AI plan): a test that fails if the
  // binding chain drops it.
  assert.equal(resolve('gemini-plan', { enabled: true }), 'gemini-plan');
  assert.equal(resolve('gemini-plan', { enabled: false }), 'gemini-plan');
  // And openai-codex (Codex, "OpenAI"): never folded into `openai` or Copilot.
  assert.equal(resolve('openai-codex', { enabled: true }), 'openai-codex');
  assert.equal(resolve('openai-codex', { enabled: false }), 'openai-codex');
  assert.equal(resolve('claude', { enabled: true }), 'claude');
  assert.equal(resolve('', { enabled: false }), 'github');
  assert.equal(resolve('', { enabled: true }), 'openai');
  assert.equal(resolve('unknown-provider', null), 'github');
  // The chat's model is kept for every named provider, Codex included.
  assert.equal(bindingKeepsProviderModel('claude-cloud'), true);
  assert.equal(bindingKeepsProviderModel('openai-codex'), true);
  assert.equal(bindingKeepsProviderModel('github'), false);
});

test('unstarted conversations are never rebound to or from the cloud by a provider toggle', () => {
  // A cloud conversation carries a repository: flipping another provider's
  // switch must leave it alone. No provider toggle rebinds any chat (the
  // empty-chat rebind is gone).
  const rebindSource = fs.readFileSync(fileURLToPath(new URL('./services/provider-rebind.mjs', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
  assert.match(rebindSource, /async function rebindUnstartedOpenAIConversationModel\(/, 'the one rebind left changes a model, not a provider');
  assert.match(source, /= createProviderRebind\(\{/);
  assert.doesNotMatch(source, /reconcileUnstartedConversationProviders|managedProvider = \[/);
  assert.doesNotMatch(rebindSource, /reconcileUnstartedConversationProviders|managedProvider = \[/);
});

test('the cloud services are built once and handed to the routes', () => {
  // The runtime builds the cloud provider once, in services/claude-cloud-provider.mjs.
  assert.equal(source.match(/createClaudeCloudProvider\(/g).length, 1);
  assert.equal(source.match(/createClaudeCloudClient\(|createClaudeCloudCredentials\(/g), null);
  assert.match(cloudProviderSource, /const claudeCloudCredentials = createClaudeCloudCredentials\(/);
  // The base URL comes from the one loopback-only resolver, never from the
  // environment variable read in place.
  assert.match(
    cloudProviderSource,
    /const claudeCloudClient = createClaudeCloudClient\(\{\s*credentials: claudeCloudCredentials,\s*baseUrl: resolveClaudeCloudBaseUrl\(process\.env\),\s*\}\);/,
  );
  assert.doesNotMatch(source, /process\.env\.OAR_CLAUDE_CLOUD_API_BASE_URL|env\??\.OAR_CLAUDE_CLOUD_API_BASE_URL/);
  assert.doesNotMatch(cloudProviderSource, /process\.env\.OAR_CLAUDE_CLOUD_API_BASE_URL|env\??\.OAR_CLAUDE_CLOUD_API_BASE_URL/);
  assert.equal(cloudProviderSource.match(/createClaudeCloudClient\(/g).length, 1);
  assert.equal(cloudProviderSource.match(/createClaudeCloudCredentials\(/g).length, 1);
  const depsSource = sliceBetween(
    'const sharedRouteDeps = {',
    '\nregisterMessagesRoutes(app, sharedRouteDeps);',
  );
  assert.match(depsSource, /\n  getClaudeCloudProviderSettings,\n  claudeCloudSettingsService,\n  claudeCloudSessionService,\n/);
  assert.match(depsSource, /\n  gitRemoteService,\n/);
  // The client itself is not a route dependency: no route can reach the login.
  // The nudge route gets the reader's `describe` only.
  assert.doesNotMatch(depsSource.replace(/claudeCloudLoginStatus: \{ describe: \(\) => claudeCloudCredentials\.describe\(\) \},/, ''), /claudeCloudClient|claudeCloudCredentials/);
  assert.match(depsSource, /claudeCloudLoginStatus: \{ describe: \(\) => claudeCloudCredentials\.describe\(\) \},/);
  assert.match(source, /\nregisterClaudeCloudRoutes\(app, sharedRouteDeps\);\n/);
});

test('the worker dequeue is given the cloud settings for the delivery field', () => {
  // The socket delivery is built in services/worker-socket-delivery.mjs, with
  // the settings reader the runtime hands it.
  const deliverySource = fs.readFileSync(fileURLToPath(new URL('./services/worker-socket-delivery.mjs', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
  const from = deliverySource.indexOf('    const out = buildDequeuedRelayMessage({');
  assert.notEqual(from, -1, 'expected worker-socket-delivery.mjs to build the dequeued message');
  const dequeueSource = deliverySource.slice(from, deliverySource.indexOf('\n    });', from));
  assert.match(dequeueSource, /getClaudeCloudProviderSettings,/);
  assert.match(sliceBetween('} = createWorkerSocketDelivery({', '\n});'), /\n  getClaudeCloudProviderSettings,\n/);
});
