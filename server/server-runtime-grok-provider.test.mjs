'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { resolveWorkerKind } from './services/session-worker-launch-service.mjs';
import { createProviderRefreshSecrets } from './services/provider-refresh-secrets.mjs';
import { GROK_API_KEY_SETTING_KEY } from './services/grok-provider-settings.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const runtimeSource = fs.readFileSync(path.join(__dirname, 'server-runtime.mjs'), 'utf8');
// The Grok settings, allowance and model discovery (services/grok-provider-settings.mjs).
const grokPath = path.join(__dirname, 'services', 'grok-provider-settings.mjs');
const grokSource = fs.readFileSync(grokPath, 'utf8');
const refreshSecretsSource = fs.readFileSync(path.join(__dirname, 'services', 'provider-refresh-secrets.mjs'), 'utf8');
const launchSource =fs.readFileSync(path.join(__dirname, 'services', 'session-worker-launch-service.mjs'), 'utf8');
// The launch environment is built in its own module.
const launchEnvSource = fs.readFileSync(path.join(__dirname, 'services', 'session-worker-launch-env.mjs'), 'utf8');
const dbSchemaSource = fs.readFileSync(path.join(__dirname, 'db-schema.mjs'), 'utf8');
const sessionsSource = fs.readFileSync(path.join(__dirname, 'routes', 'sessions-routes.mjs'), 'utf8');
const modelRoutesSource = fs.readFileSync(path.join(__dirname, 'routes', 'model-routes.mjs'), 'utf8');
const settingsSource = fs.readFileSync(path.join(__dirname, 'routes', 'settings-routes.mjs'), 'utf8');
const bootstrapSource = fs.readFileSync(path.join(__dirname, 'routes', 'conversation-bootstrap-routes.mjs'), 'utf8');
const intakeSource = fs.readFileSync(path.join(__dirname, 'routes', 'messages-intake-routes.mjs'), 'utf8');
const workerReportSource = fs.readFileSync(path.join(__dirname, 'routes', 'messages-worker-report-routes.mjs'), 'utf8');
const workerClaimSource = fs.readFileSync(path.join(__dirname, 'routes', 'messages-worker-claim-routes.mjs'), 'utf8');

test('launch service recognizes grok worker kind and script path', () => {
  // The kind list used to be spelled out inside resolveWorkerKind; it is now
  // derived from the descriptor table asserted below, so this checks the
  // BEHAVIOUR rather than a literal that no longer exists.
  assert.equal(resolveWorkerKind({ COPILOT_WEB_RELAY_WORKER_KIND: 'grok' }), 'grok');
  assert.match(launchSource, /export function applyGrokProviderEnvironment/);
  assert.match(launchSource, /grok: Object\.freeze\(\{ resolveScriptPath: resolveGrokWorkerScriptPath/);
  assert.match(launchSource, /GROK_RELAY_MODEL/);
});

test('server-runtime exposes grok settings and launch binding', () => {
  assert.match(grokSource, /function getGrokProviderSettings\(/);
  assert.match(grokSource, /function setGrokProviderSettings\(/);
  assert.match(grokSource, /async function refreshGrokProviderModels\(/);
  // The runtime builds them once and hands them on.
  assert.match(runtimeSource, /\nconst \{ [^\n]*getGrokProviderSettings, setGrokProviderSettings, refreshGrokProviderModels, readGrokApiKey, isGrokModelRefreshSetUp \} = createGrokProviderSettings\(\{ readAppSettingValue, stmts, db, providerModelState, planUsageService, noteSavedSetting: \(key, value\) => workerPostRedaction\.noteSavedSetting\(key, value\), resolveCliBinary: \(name\) => cliInstallService\.resolveCliBinary\(name\) \}\);\n/);
  // A Grok launch carries the saved xAI API key; the relay's own Grok
  // credentials list it first.
  assert.match(launchEnvSource, /return applyGrokProviderEnvironment\(cleared, \{[\s\S]*?\n      apiKey: readGrokApiKey\(\),\n    \}\);/);
  assert.match(runtimeSource, /\nconst \{ buildSessionWorkerLaunchEnvWithAgentToken \} = createSessionWorkerLaunchEnv\(\{\n(?: {2}[^\n]*\n)*? {2}readGrokApiKey,\n/);
  assert.match(runtimeSource, /secretsFor: createProviderRefreshSecrets\(\{ readSetting: readAppSettingValue, readCursorToken: \(\) => readCursorDashboardSessionToken\(\), readGrokCliKey: \(\) => readGrokCliAuthKey\(\)\?\.key, env: process\.env \}\),/);
  assert.match(refreshSecretsSource, /grok: \(\) => \[readSetting\(GROK_API_KEY_SETTING_KEY\), readGrokCliKey\(\)\],/);
  // The saved key, the CLI's key, then XAI_API_KEY from the environment.
  const secretsFor = createProviderRefreshSecrets({
    readSetting: (key) => (key === GROK_API_KEY_SETTING_KEY ? 'fake-saved-xai-for-tests' : 'fake-other-for-tests'),
    readGrokCliKey: () => 'fake-cli-xai-for-tests',
    env: { XAI_API_KEY: 'fake-env-xai-for-tests', OPENAI_API_KEY: 'fake-env-openai-for-tests' },
  });
  assert.deepEqual(secretsFor('grok'), ['fake-saved-xai-for-tests', 'fake-cli-xai-for-tests', 'fake-env-xai-for-tests']);
  assert.match(launchEnvSource, /providerType === 'grok'/);
  assert.match(runtimeSource, /getGrokProviderSettings,/);
  // The schema/migration block (including the grok_native_session_id column)
  // moved verbatim to db-schema.mjs.
  assert.match(dbSchemaSource, /grok_native_session_id/);
  // Switching Grok on or off moves no chat (the empty-chat rebind is gone).
  assert.doesNotMatch(runtimeSource, /managedProvider = \[|reconcileUnstartedConversationProviders/);
  // Nor in the Grok settings module, whose setter is there.
  assert.match(grokSource, /function setGrokProviderSettings\(update = \{\}\) \{/);
  assert.doesNotMatch(grokSource, /managedProvider = \[|reconcileUnstartedConversationProviders/);
});

test('the Grok model discovery imports the adapter from the settings module\'s folder', async () => {
  // The dynamic import is resolved from services/, so it names ../grok-worker/.
  const match = grokSource.match(/await import\('([^']*grok-sdk-adapter\.mjs)'\)/);
  assert.ok(match, 'the discovery imports the Grok adapter');
  assert.equal(match[1], '../grok-worker/grok-sdk-adapter.mjs');
  const adapter = await import(new URL(match[1], pathToFileURL(grokPath)).href);
  assert.equal(typeof adapter.createGrokAgentHandle, 'function');
  assert.equal(typeof adapter.extractGrokModelsFromInitialize, 'function');
});

test('sessions-routes bootstrap and settings accept grok', () => {
  assert.match(sessionsSource, /buildModelCatalogWithGrokProvider/);
  assert.match(settingsSource, /parseGrokSettingsUpdateRequest/);
  assert.match(settingsSource, /\/api\/settings\/grok/);
  assert.match(bootstrapSource, /useGrokProvider/);
  assert.match(bootstrapSource, /GROK_NOT_CONFIGURED/);
  assert.match(bootstrapSource, /normalized === 'grok'/);
  assert.match(modelRoutesSource, /grokModels:/);
});

test('messages-routes dequeue and native session route support grok', () => {
  assert.match(workerClaimSource, /grokNativeSessionId/);
  assert.match(workerReportSource, /\/api\/grok-native-session/);
  assert.match(intakeSource, /runtimeUsesGrok/);
  assert.match(workerReportSource, /updateRuntimeSessionGrokNativeSessionId/);
});

test('grok worker package entrypoints exist', () => {
  const workerDir = path.join(__dirname, 'grok-worker');
  for (const name of [
    'acp-client.mjs',
    'sdk-message-normalizer.mjs',
    'grok-sdk-adapter.mjs',
    'grok-turn-runner.mjs',
    'grok-session-worker.mjs',
  ]) {
    assert.equal(fs.existsSync(path.join(workerDir, name)), true, name);
  }
});
