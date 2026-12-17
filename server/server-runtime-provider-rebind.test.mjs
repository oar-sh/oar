import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const sourcePath = fileURLToPath(new URL('./server-runtime.mjs', import.meta.url));
const source = fs.readFileSync(sourcePath, 'utf8');
// The rebind and its worker stop are their own module's.
const rebindPath = fileURLToPath(new URL('./services/provider-rebind.mjs', import.meta.url));
const rebindSource = fs.readFileSync(rebindPath, 'utf8');

test('inactive provider rebind clears the temporary worker kill marker', () => {
  const start = rebindSource.indexOf('async function stopSessionWorkerForProviderRebind(');
  // The stop helper now ends where the OpenAI model rebind (its one caller) begins.
  const end = rebindSource.indexOf('\nasync function rebindUnstartedOpenAIConversationModel(', start);
  assert.ok(start >= 0 && end > start, 'both anchors are in provider-rebind.mjs');
  const stopWorkerSource = rebindSource.slice(start, end);
  const inactiveBranch = /if \(!hadActiveWorker\) \{([\s\S]*?)\n  \}/.exec(stopWorkerSource)?.[1] || '';

  assert.match(
    inactiveBranch,
    /clearRestartSchedule\?\.\(sessionId,\s*\{\s*resetKilledMarker:\s*true\s*\}\)/,
    'an inactive session must not remain blocked as session-killed after provider rebinding',
  );
});

test('no settings change moves a chat to another provider: the empty-chat rebind is gone', () => {
  assert.doesNotMatch(source, /reconcileUnstartedConversationProviders|provider_rebind_failed/);
  // Nor in the module that holds the one rebind left (anchored below).
  assert.doesNotMatch(rebindSource, /reconcileUnstartedConversationProviders|provider_rebind_failed/);
  const routes = fs.readFileSync(fileURLToPath(new URL('./routes/settings-routes.mjs', import.meta.url)), 'utf8');
  assert.doesNotMatch(routes, /reconcileUnstartedConversationProviders|updateRuntimeSessionProvider/);
  // The OpenAI settings live in their own module: no rebind there either.
  const openai = fs.readFileSync(fileURLToPath(new URL('./services/openai-provider-settings.mjs', import.meta.url)), 'utf8');
  assert.match(openai, /function setOpenAIProviderSettings\(/);
  assert.doesNotMatch(openai, /reconcileUnstartedConversationProviders|provider_rebind_failed/);
  // Nor in the Claude settings module.
  const claude = fs.readFileSync(fileURLToPath(new URL('./services/claude-provider-settings.mjs', import.meta.url)), 'utf8');
  assert.match(claude, /function setClaudeProviderSettings\(/);
  assert.doesNotMatch(claude, /reconcileUnstartedConversationProviders|provider_rebind_failed/);
  // Nor in the Cursor settings module.
  const cursor = fs.readFileSync(fileURLToPath(new URL('./services/cursor-provider-settings.mjs', import.meta.url)), 'utf8');
  assert.match(cursor, /function setCursorProviderSettings\(/);
  assert.doesNotMatch(cursor, /reconcileUnstartedConversationProviders|provider_rebind_failed/);
  // Nor in the Grok settings module.
  const grok = fs.readFileSync(fileURLToPath(new URL('./services/grok-provider-settings.mjs', import.meta.url)), 'utf8');
  assert.match(grok, /function setGrokProviderSettings\(/);
  assert.doesNotMatch(grok, /reconcileUnstartedConversationProviders|provider_rebind_failed/);
  // Changing an empty OpenAI chat's model keeps its provider, and stays:
  // built once by the runtime, which hands it to the routes.
  assert.match(rebindSource, /async function rebindUnstartedOpenAIConversationModel\(/);
  assert.match(source, /\nconst \{ rebindUnstartedOpenAIConversationModel \} = createProviderRebind\(\{ stmts, sessionWorkerRegistry, sessionWorkerSupervisor, sessionWorkerProcessInspector, isProcessAlive \}\);\n/);
  assert.match(source, /\n  rebindUnstartedOpenAIConversationModel,\n/);
});
