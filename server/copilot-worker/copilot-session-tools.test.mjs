import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { BUILTIN_TOOL_CATEGORIES, BUILTIN_TOOL_NAMES, SESSION_TOOL_KEYS } from '../../shared/session-tools.mjs';
import { PREVIEW_INSTRUCTION_HEADING } from '../../shared/preview-instructions.mjs';
import { copilotToolSelection, guardCopilotPermission } from './copilot-session-tools.mjs';
import { createCopilotPromptContextBuilder } from './copilot-prompt-context.mjs';
import { baseMessage, createFakeCopilotClient, loadFixture, makeApiStub, makeRunner } from './copilot-sdk-test-harness.mjs';
import {
  buildCopilotClientOptions,
  copilotRuntimeEntry,
  copilotSessionOptions,
  getCopilotBaseDirs,
} from '../copilot-sdk-runtime.mjs';

const allOn = () => Object.fromEntries(SESSION_TOOL_KEYS.map((key) => [key, true]));
const approve = async () => ({ kind: 'approve-once' });

// ------------------------------------------------------------ the selection --

test('a map turns into the definitions, the excluded built-ins and the refused names', () => {
  const none = copilotToolSelection(null);
  assert.equal(none.relayTool, true);
  assert.deepEqual(none.excludedTools, []);
  assert.equal(none.refusedNames.size, 0);

  const tools = { ...allOn(), relay_tool: false, 'builtin.shell': false, 'builtin.skills': false };
  const selection = copilotToolSelection(tools);
  assert.equal(selection.relayTool, false);
  assert.deepEqual(selection.excludedTools, [...BUILTIN_TOOL_NAMES.github.shell, 'skill']);
  for (const name of ['powershell', 'read_powershell', 'bash', 'skill', 'relay_tool']) assert.ok(selection.refusedNames.has(name), name);
  assert.deepEqual([...selection.refusedKinds], ['shell']);
});

// ------------------------------------------------------ the permission guard --

test('the permission guard refuses each kind whose category is off, and passes the rest on', async () => {
  const cases = [
    ['builtin.shell', { kind: 'shell', fullCommandText: 'dir' }],
    ['builtin.edit', { kind: 'write', fileName: 'a.txt' }],
    ['builtin.read', { kind: 'read', path: 'a.txt' }],
    ['builtin.web', { kind: 'url', url: 'https://example.com' }],
  ];
  for (const [key, request] of cases) {
    const off = guardCopilotPermission(approve, () => ({ ...allOn(), [key]: false }));
    const decision = await off(request);
    assert.equal(decision.kind, 'reject', key);
    assert.match(decision.feedback, /turned off for this session/, key);
    const on = guardCopilotPermission(approve, () => allOn());
    assert.deepEqual(await on(request), { kind: 'approve-once' }, `${key} on`);
  }
});

test('the permission guard refuses relay_tool and an excluded built-in by name', async () => {
  const guard = guardCopilotPermission(approve, () => ({ ...allOn(), relay_tool: false, 'builtin.subagents': false }));
  assert.equal((await guard({ kind: 'custom-tool', toolName: 'relay_tool' })).kind, 'reject');
  assert.equal((await guard({ kind: 'custom-tool', toolName: 'remote_relay' })).kind, 'reject', 'the old name too');
  assert.equal((await guard({ kind: 'custom-tool', toolName: 'read_agent' })).kind, 'reject');
  assert.deepEqual(await guard({ kind: 'custom-tool', toolName: 'ask_user' }), { kind: 'approve-once' });
  const unset = guardCopilotPermission(approve, () => null);
  assert.deepEqual(await unset({ kind: 'shell', fullCommandText: 'dir' }), { kind: 'approve-once' }, 'no map: every tool on');
});

test('the old relay tool name follows relay_tool: refused while it is off, passed on while it is on', async () => {
  const off = guardCopilotPermission(approve, () => ({ ...allOn(), relay_tool: false }));
  const refused = await off({ kind: 'mcp', toolName: 'remote_relay' });
  assert.equal(refused.kind, 'reject');
  assert.match(refused.feedback, /^remote_relay is turned off for this session/);
  // An MCP server's prefix in front of the old name changes nothing.
  const prefixed = await off({ kind: 'mcp', toolName: 'mcp__oar__remote_relay' });
  assert.equal(prefixed.kind, 'reject');
  assert.match(prefixed.feedback, /^mcp__oar__remote_relay is turned off for this session/);
  for (const tools of [allOn(), null]) {
    const on = guardCopilotPermission(approve, () => tools);
    assert.deepEqual(await on({ kind: 'mcp', toolName: 'remote_relay' }), { kind: 'approve-once' }, JSON.stringify(tools));
    assert.deepEqual(await on({ kind: 'custom-tool', toolName: 'relay_tool' }), { kind: 'approve-once' }, JSON.stringify(tools));
  }
});

// ----------------------------------------------------------- the runner --

function setup({ tools = null, resumeAvailable = false } = {}) {
  const state = { tools };
  const stub = makeApiStub();
  const client = createFakeCopilotClient({
    onSend: (session) => session.replay(loadFixture('happy-turn')),
    resumeAvailable,
  });
  const { runner } = makeRunner({ stub, client, continuationRetryDelayMs: 1, getSessionTools: () => state.tools });
  return { state, client, runner };
}

const definitionNames = (config) => (config.tools?.definitions || []).map((tool) => tool.name);

test('create: relay_tool left out and the built-ins of an off category excluded', async () => {
  const { client, runner } = setup({ tools: { ...allOn(), relay_tool: false, 'builtin.web': false } });
  await runner.handlePendingPayload({ message: baseMessage });
  const [config] = client.createAttempts;
  assert.deepEqual(definitionNames(config), ['ask_user']);
  assert.deepEqual(config.tools.excludedTools, ['web_fetch', 'fetch_copilot_cli_documentation']);
  await runner.dispose();
});

test('resume: the same filter on the resumed session', async () => {
  const { client, runner } = setup({ tools: { ...allOn(), 'builtin.shell': false }, resumeAvailable: true });
  await runner.handlePendingPayload({ message: baseMessage });
  assert.equal(client.createAttempts.length, 0);
  const { config } = client.resumeAttempts[0];
  assert.deepEqual(definitionNames(config), ['ask_user', 'relay_tool']);
  assert.deepEqual(config.tools.excludedTools, BUILTIN_TOOL_NAMES.github.shell);
  await runner.dispose();
});

test('every tool on: no excludedTools at all, both definitions', async () => {
  const { client, runner } = setup({ tools: allOn() });
  await runner.handlePendingPayload({ message: baseMessage });
  const [config] = client.createAttempts;
  assert.deepEqual(definitionNames(config), ['ask_user', 'relay_tool']);
  assert.equal('excludedTools' in config.tools, false);
  await runner.dispose();
});

test('a changed map resumes the session with the new options before the next turn; the same map does not', async () => {
  const { state, client, runner } = setup({ tools: allOn() });
  await runner.handlePendingPayload({ message: baseMessage });
  assert.equal(client.createAttempts.length, 1);
  await runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-2' } });
  assert.equal(client.resumeAttempts.length, 1, 'only the first open tried a resume');

  state.tools = { ...allOn(), relay_tool: false, 'builtin.edit': false };
  await runner.handlePendingPayload({ message: { ...baseMessage, id: 'q-3' } });
  assert.equal(client.resumeAttempts.length, 2);
  const { sessionId, config } = client.resumeAttempts[1];
  assert.equal(sessionId, 'conv-1', 'the same session, so the history stays');
  assert.deepEqual(definitionNames(config), ['ask_user']);
  assert.deepEqual(config.tools.excludedTools, BUILTIN_TOOL_NAMES.github.edit);
  await runner.dispose();
});

test('the session\'s permission handler refuses what the map turns off, in agent mode too', async () => {
  const { state, client, runner } = setup({ tools: { ...allOn(), 'builtin.shell': false } });
  await runner.handlePendingPayload({ message: baseMessage });
  const { onRequest } = client.createAttempts[0].permissions;
  const refused = await onRequest({ kind: 'shell', fullCommandText: 'rm -rf x' });
  assert.equal(refused.kind, 'reject');
  assert.deepEqual(await onRequest({ kind: 'write', fileName: 'a.txt' }), { kind: 'approve-once' });
  state.tools = allOn();
  assert.deepEqual(await onRequest({ kind: 'shell', fullCommandText: 'dir' }), { kind: 'approve-once' }, 'reads the latest map');
  await runner.dispose();
});

// ------------------------------------------------------- the relay guidance --

test('preview off leaves the preview section out of the guidance, and a change sends it again', async () => {
  const guidance = `# Relay Tool Guidance\n\nIntro.\n\n${PREVIEW_INSTRUCTION_HEADING}\n\nPreview text.\n\n## Remote relays\n\nRelay text.`;
  let tools = allOn();
  const build = createCopilotPromptContextBuilder({
    toolInstructions: guidance,
    getPreviewInstructions: () => `${PREVIEW_INSTRUCTION_HEADING}\n\nLive preview block.`,
    getSessionTools: () => tools,
  });
  const first = await build({ relayMode: 'agent' });
  assert.match(first.prefix, /Live preview block/);
  first.commit();
  assert.doesNotMatch((await build({ relayMode: 'agent' })).prefix, /Relay text/, 'same mode, same tools: no guidance');

  tools = { ...allOn(), preview: false };
  const changed = await build({ relayMode: 'agent' });
  assert.match(changed.prefix, /Relay text/, 'a tools change sends the guidance again');
  assert.doesNotMatch(changed.prefix, /Live preview block|Preview text/);
  assert.equal(changed.prefix.includes(PREVIEW_INSTRUCTION_HEADING), false);
});

// ---------------------------------------------- the runtime's real tool names --

// The runtime's built-in tools no category turns off: they start no shell,
// edit, read, fetch, agent or skill of their own.
const COPILOT_STAYS_ON = Object.freeze([
  'ask_user', 'context_board', 'exit_plan_mode', 'generic_tool_search', 'manage_schedule', 'sql', 'task_complete',
  'tool_search_tool', 'update_todo',
]);
// Mapped though the recorded runtime did not list them: the platform's other
// shell, and names other runtime builds use.
const COPILOT_SAFETY_ONLY = Object.freeze(['bash', 'read_bash', 'write_bash', 'stop_bash', 'list_bash', 'write_powershell', 'lsp']);

const FIXTURE = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'copilot-runtime-tools.json'), 'utf8'));

/** Every name of a runtime list: in exactly one category or stays on. */
function assertSorted(names, label) {
  for (const name of names) {
    const homes = BUILTIN_TOOL_CATEGORIES.filter((category) => (BUILTIN_TOOL_NAMES.github[category] || []).includes(name));
    const where = [...homes, ...(COPILOT_STAYS_ON.includes(name) ? ['stays on'] : [])];
    assert.equal(where.length, 1, `${label}: ${name}: ${where.length ? where.join(', ') : 'in no category and not in the stays-on list'}`);
  }
}

test('every built-in tool of the recorded Copilot runtime is in exactly one category or stays on', () => {
  assert.ok(FIXTURE.descriptors.length > 0);
  assertSorted(FIXTURE.descriptors, `runtime ${FIXTURE.version}`);
  for (const name of FIXTURE.offered) assert.ok(FIXTURE.descriptors.includes(name), `${name} offered but not a descriptor`);
  for (const name of COPILOT_STAYS_ON) assert.ok(FIXTURE.descriptors.includes(name), `${name} stays on but the runtime has no such tool`);
});

test('every Copilot name the map holds is a tool of the runtime, or one kept for safety', () => {
  const mapped = BUILTIN_TOOL_CATEGORIES.flatMap((category) => BUILTIN_TOOL_NAMES.github[category] || []);
  for (const name of mapped) {
    assert.ok(FIXTURE.descriptors.includes(name) || COPILOT_SAFETY_ONLY.includes(name), `${name} is not a tool of runtime ${FIXTURE.version}`);
  }
  for (const name of COPILOT_SAFETY_ONLY) assert.ok(mapped.includes(name), `${name} is kept for safety but not mapped`);
  assert.equal(new Set(mapped).size, mapped.length, 'no name in two categories');
});

// Against the real runtime: OAR_COPILOT_RUNTIME_TOOLS=1 starts the newest
// cached Copilot runtime (no login, no model call) in a scratch folder, reads
// its built-in tool descriptors and sorts them like the recorded list above.
test('the newest cached Copilot runtime\'s own tool list is sorted (OAR_COPILOT_RUNTIME_TOOLS=1)', { timeout: 120_000 }, async (t) => {
  if (process.env.OAR_COPILOT_RUNTIME_TOOLS !== '1') return t.skip('set OAR_COPILOT_RUNTIME_TOOLS=1 to start the real runtime');
  const found = [];
  for (const baseDir of getCopilotBaseDirs()) {
    const dir = path.join(baseDir, `${process.platform}-${process.arch}`); // host-platform: this host's cached runtimes are under test
    let versions = [];
    try { versions = fs.readdirSync(dir); } catch { continue; }
    for (const version of versions) {
      if (/^\d+\.\d+\.\d+$/.test(version) && fs.existsSync(path.join(dir, version, 'copilot-sdk', 'index.js'))) found.push(path.join(dir, version));
    }
  }
  const parts = (dir) => path.basename(dir).split('.').map(Number);
  found.sort((a, b) => parts(b)[0] - parts(a)[0] || parts(b)[1] - parts(a)[1] || parts(b)[2] - parts(a)[2]);
  if (!found.length) return t.skip('no Copilot runtime cached');
  const versionDir = found[0];
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-copilot-tools-'));
  const sdk = await import(pathToFileURL(path.join(versionDir, 'copilot-sdk', 'index.js')).href);
  const client = new sdk.CopilotClient(buildCopilotClientOptions(sdk, {
    runtimeEntry: copilotRuntimeEntry(versionDir), cwd: scratch, baseDirectory: scratch, useLoggedInUser: false, version: path.basename(versionDir),
  }));
  try {
    await client.start();
    const session = await client.createSession(copilotSessionOptions({
      sessionId: `oar-tools-check-${process.pid}`,
      workingDirectory: scratch,
      onPermissionRequest: approve,
      // A name the runtime does not have is taken without an error.
      excludedTools: ['skill', 'oar_no_such_tool'],
    }));
    const { tools } = await session.rpc.tools.getBuiltinDescriptors({});
    const names = tools.map((tool) => tool.name).sort();
    t.diagnostic(`Copilot runtime ${path.basename(versionDir)}: ${names.join(', ')}`);
    assertSorted(names, `runtime ${path.basename(versionDir)}`);
    await session.disconnect().catch(() => {});
  } finally {
    await client.stop().catch(() => {});
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

// The worker runs only as a process linked to a relay (main() at import), so
// its wiring is pinned by its text: the launch map from OAR_SESSION_TOOLS,
// the runner reading the live variable, and each delivery's map taken before
// the turn is handed on.
test('the worker hands the runner its tool selection: OAR_SESSION_TOOLS at launch, then each delivery before its turn', () => {
  const source = fs.readFileSync(new URL('./copilot-sdk-session-worker.mjs', import.meta.url), 'utf8');
  assert.match(source, /\n\s+let sessionTools = sessionToolsFromEnv\(process\.env\);\n/);
  assert.match(source, /\n\s+getSessionTools: \(\) => sessionTools,\n/);
  assert.match(source, /onDeliver: async \(pending, reason\) => \{[\s\S]*?\n\s+sessionTools = resolveDeliveredSessionTools\(sessionTools, pending\?\.settings\);\n\s+try \{\n\s+return await turnRunner\.handlePendingPayload\(pending\);/);
  assert.equal(source.match(/sessionTools = /g).length, 2, 'set at launch and on delivery, nowhere else');
});