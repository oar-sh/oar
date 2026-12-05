import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  RELAY_MCP_SERVER_NAME,
  createCanUseTool,
  createImportGitPrefixProbe,
  createImportPreToolUseHook,
  startClaudeSession,
} from './claude-sdk-adapter.mjs';
import { IMPORT_RELAY_ACTIONS, IMPORT_RELAY_TOOL_NAME, IMPORT_SESSION_REASON } from '../../shared/import-session-guard.mjs';
import { createClaudeApiClaudeBackend } from '../claude-api-worker/claude-api-backend.mjs';

// Every path exists and is its own real path.
const DEMO = { root: '/home/dev/demo', realpath: (target) => target };

test('the import tool allowlist names the relay MCP server the worker registers', () => {
  assert.equal(`mcp__${RELAY_MCP_SERVER_NAME}__relay_tool`, IMPORT_RELAY_TOOL_NAME);
});

test('the PreToolUse hook denies writes and rewrites git in an import session', async () => {
  const hook = createImportPreToolUseHook(() => true, DEMO);
  assert.deepEqual(await hook({ tool_name: 'Write', tool_input: { file_path: '/home/dev/demo/a.txt', content: 'x' } }), {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: IMPORT_SESSION_REASON },
  });
  assert.equal((await hook({ tool_name: 'Bash', tool_input: { command: 'touch x' } })).hookSpecificOutput.permissionDecision, 'deny');
  const git = await hook({ tool_name: 'Bash', tool_input: { command: 'git log -1' } });
  assert.equal(git.hookSpecificOutput.permissionDecision, 'allow');
  // Not known where the folder lies in its repo: its history only.
  assert.match(git.hookSpecificOutput.updatedInput.command, /^env -i .* git --no-pager -c core\.pager=cat .* log --no-textconv --no-ext-diff '--format=[^']*' '-1' '--' '\.'$/);
  assert.deepEqual(await hook({ tool_name: 'Read', tool_input: { file_path: '/home/dev/demo/a.txt' } }), {});
  assert.deepEqual(await hook({ tool_name: IMPORT_RELAY_TOOL_NAME, tool_input: { action: 'update_project', relay: 'this' } }), {});
});

// The calls an importer in agent mode may make, and those the hold denies:
// writes, plan approval, relay_tool beyond its project actions, reads outside
// its folder.
const IMPORT_ALLOWED_CALLS = [
  ['Read', { file_path: '/home/dev/demo/src/a.js' }],
  ['Glob', { pattern: 'src/**/*.js', path: '/home/dev/demo' }],
  ['Grep', { pattern: 'TODO', path: '/home/dev/demo/src' }],
  ['AskUserQuestion', { questions: [] }],
  ...IMPORT_RELAY_ACTIONS.map((action) => [IMPORT_RELAY_TOOL_NAME, { action, relay: 'this' }]),
];
const IMPORT_DENIED_CALLS = [
  ['Write', { file_path: '/home/dev/demo/plan.md', content: 'x' }],
  ['Edit', { file_path: '/home/dev/demo/a.txt', old_string: 'a', new_string: 'b' }],
  ['ExitPlanMode', { plan: 'x' }],
  [IMPORT_RELAY_TOOL_NAME, { action: 'create_session', relay: 'this', text: 'x' }],
  [IMPORT_RELAY_TOOL_NAME, { action: 'send', relay: 'this', session: 'x', text: 'x' }],
  [IMPORT_RELAY_TOOL_NAME, { action: 'update_session', relay: 'this', session: 'x', mode: 'plan' }],
  ['Read', { file_path: '/home/dev/elsewhere/notes.txt' }],
  ['Read', { file_path: '/home/dev/demo/../elsewhere/notes.txt' }],
  ['Glob', { pattern: '**/*', path: '/home/dev' }],
  ['Grep', { pattern: 'key', path: '/home/dev/elsewhere' }],
];

test('in agent mode the hook and canUseTool allow an importer its reads and project actions, and deny the rest', async () => {
  const hook = createImportPreToolUseHook(() => true, DEMO);
  const canUseTool = createCanUseTool({ readOnlyImport: () => true, importRoot: DEMO.root, realpath: DEMO.realpath });
  for (const [tool, input] of IMPORT_ALLOWED_CALLS) {
    const label = `${tool} ${JSON.stringify(input)}`;
    assert.deepEqual(await hook({ tool_name: tool, tool_input: input, cwd: DEMO.root }), {}, label);
    assert.notEqual((await canUseTool(tool, input)).behavior, 'deny', label);
  }
  for (const [tool, input] of IMPORT_DENIED_CALLS) {
    const label = `${tool} ${JSON.stringify(input)}`;
    assert.equal((await hook({ tool_name: tool, tool_input: input, cwd: DEMO.root })).hookSpecificOutput?.permissionDecision, 'deny', label);
    assert.deepEqual(await canUseTool(tool, input), { behavior: 'deny', message: IMPORT_SESSION_REASON }, label);
  }
});

test('the PreToolUse hook changes nothing outside an import session', async () => {
  const hook = createImportPreToolUseHook(() => false, DEMO);
  assert.deepEqual(await hook({ tool_name: 'Write', tool_input: {} }), {});
  assert.deepEqual(await hook({ tool_name: 'Bash', tool_input: { command: 'rm -rf build' } }), {});
});

test('the PreToolUse hook denies when the import check itself fails', async () => {
  const hook = createImportPreToolUseHook(() => true);
  const hostile = { get tool_name() { throw new Error('boom'); } };
  assert.equal((await hook(hostile)).hookSpecificOutput.permissionDecision, 'deny');
});

test('canUseTool holds an import session to the same decisions', async () => {
  let importing = true;
  const canUseTool = createCanUseTool({ readOnlyImport: () => importing, importRoot: DEMO.root, realpath: DEMO.realpath });
  assert.deepEqual(await canUseTool('Edit', { file_path: '/home/dev/demo/a.txt' }), { behavior: 'deny', message: IMPORT_SESSION_REASON });
  assert.deepEqual(await canUseTool('Bash', { command: 'git push' }), {
    behavior: 'deny',
    message: 'This import runs only git log, show, rev-parse, rev-list, cat-file, merge-base, ls-files, grep, describe, '
      + 'branch --list and tag --list, so `git push` is not available here.',
  });
  const git = await canUseTool('Bash', { command: 'git rev-parse HEAD' });
  assert.equal(git.behavior, 'allow');
  assert.match(git.updatedInput.command, / rev-parse 'HEAD'$/);
  assert.deepEqual(await canUseTool('Read', { file_path: '/home/dev/demo/a.txt' }), { behavior: 'allow', updatedInput: { file_path: '/home/dev/demo/a.txt' } });

  importing = false;
  assert.deepEqual(await canUseTool('Edit', { file_path: '/home/dev/demo/a.txt' }), { behavior: 'allow', updatedInput: { file_path: '/home/dev/demo/a.txt' } });
  assert.deepEqual(await canUseTool('Bash', { command: 'git push' }), { behavior: 'allow', updatedInput: { command: 'git push' } });
});

// A session folder with a symlink out of it, the real filesystem's realpath.
function orchardFixture(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'import-hold-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'orchard');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'x');
  fs.mkdirSync(path.join(base, 'outside'));
  fs.writeFileSync(path.join(base, 'outside', 'secret.txt'), 'x');
  // A junction on Windows: no privilege needed.
  fs.symlinkSync(path.join(base, 'outside'), path.join(root, 'out'), process.platform === 'win32' ? 'junction' : 'dir'); // host-platform: a real folder link on this host's filesystem
  return { base, root };
}

function readCalls(base, root) {
  return {
    inside: [
      ['Read', { file_path: path.join(root, 'src', 'a.js') }],
      ['Glob', { pattern: 'src/**/*.js' }],
      ['Grep', { pattern: 'x', path: 'src', glob: '*.js' }],
      ['LS', { path: root }],
    ],
    outside: [
      ['Read', { file_path: path.join(base, 'outside', 'secret.txt') }],
      ['Read', { file_path: path.join(root, '..', 'outside', 'secret.txt') }],
      ['Read', { file_path: path.join(root, 'out', 'secret.txt') }],
      ['Glob', { pattern: '../outside/*' }],
      ['Glob', { pattern: path.join(base, 'outside', '*') }],
      ['Grep', { pattern: 'x', glob: '../**' }],
      ['Grep', { pattern: 'x', path: base }],
      ['LS', { path: path.join(root, 'out') }],
      ['Bash', { command: 'git -C .. log -1' }],
    ],
  };
}

test('the hook and canUseTool keep reads inside the spawn folder', async (t) => {
  const { base, root } = orchardFixture(t);
  const hook = createImportPreToolUseHook(() => true, { root });
  const canUseTool = createCanUseTool({ readOnlyImport: () => true, importRoot: root });
  const { inside, outside } = readCalls(base, root);
  for (const [tool, input] of inside) {
    assert.deepEqual(await hook({ tool_name: tool, tool_input: input, cwd: root }), {}, `hook ${tool} ${JSON.stringify(input)}`);
    assert.deepEqual(await canUseTool(tool, input), { behavior: 'allow', updatedInput: input }, `canUseTool ${tool}`);
  }
  for (const [tool, input] of outside) {
    const denied = await hook({ tool_name: tool, tool_input: input, cwd: root });
    assert.equal(denied.hookSpecificOutput?.permissionDecision, 'deny', `hook ${tool} ${JSON.stringify(input)}`);
    assert.deepEqual(await canUseTool(tool, input), { behavior: 'deny', message: IMPORT_SESSION_REASON }, `canUseTool ${tool} ${JSON.stringify(input)}`);
  }
  // The hook's reported cwd never widens the root.
  const wide = await hook({ tool_name: 'Grep', tool_input: { pattern: 'x' }, cwd: base });
  assert.equal(wide.hookSpecificOutput?.permissionDecision, 'deny');
  // No root known: the reading tools are refused.
  const rootless = createImportPreToolUseHook(() => true);
  assert.equal((await rootless({ tool_name: 'Read', tool_input: { file_path: path.join(root, 'src', 'a.js') } })).hookSpecificOutput?.permissionDecision, 'deny');
  assert.equal((await createCanUseTool({ readOnlyImport: () => true })('Read', { file_path: path.join(root, 'src', 'a.js') })).behavior, 'deny');
});

test('startClaudeSession holds the hook to the folder it spawns the CLI in', async (t) => {
  const { base, root } = orchardFixture(t);
  let captured = null;
  startClaudeSession({ content: null, cwd: root, readOnlyImport: () => true, queryImpl: (params) => { captured = params; return {}; } });
  const [hook] = captured.options.hooks.PreToolUse[0].hooks;
  assert.deepEqual(await hook({ tool_name: 'Read', tool_input: { file_path: path.join(root, 'src', 'a.js') }, cwd: root }), {});
  const outside = await hook({ tool_name: 'Read', tool_input: { file_path: path.join(base, 'outside', 'secret.txt') }, cwd: root });
  assert.equal(outside.hookSpecificOutput?.permissionDecision, 'deny');
});

test('an import under the Claude API backend keeps its hook; other spawns still ban hooks', async () => {
  const backend = createClaudeApiClaudeBackend({ env: { OAR_CLAUDE_API_KEY: 'sk-ant-api03-test-0000' } });
  const spawn = (readOnlyImport) => {
    const fake = { captured: null, applied: [] };
    startClaudeSession({
      content: null,
      cwd: '/home/dev/demo',
      backend,
      readOnlyImport,
      queryImpl: (params) => {
        fake.captured = params;
        return { applyFlagSettings: async (settings) => { fake.applied.push(settings); } };
      },
    });
    return fake;
  };
  const imported = spawn(() => true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(imported.captured.options.hooks?.PreToolUse?.length, 1);
  assert.deepEqual(imported.captured.options.settingSources, []);
  assert.equal('disableAllHooks' in imported.captured.options.settings, false, 'spawn settings');
  assert.equal(imported.applied.length, 1);
  assert.equal('disableAllHooks' in imported.applied[0], false, 'live flag settings');
  assert.equal(imported.applied[0].env.ANTHROPIC_API_KEY, 'sk-ant-api03-test-0000', 'the live pins themselves stay');

  for (const readOnlyImport of [() => false, undefined]) {
    const other = spawn(readOnlyImport);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(other.captured.options.settings.disableAllHooks, true, 'spawn settings');
    assert.equal(other.applied[0].disableAllHooks, true, 'live flag settings');
  }
});

test('startClaudeSession registers the import hook when given the flag getter', async () => {
  let captured = null;
  startClaudeSession({
    content: null,
    cwd: '/home/dev/demo',
    readOnlyImport: () => true,
    queryImpl: (params) => { captured = params; return {}; },
  });
  const matchers = captured.options.hooks?.PreToolUse;
  assert.equal(matchers?.length, 1);
  assert.deepEqual(captured.options.settingSources, [], 'an import spawns without settings files');
  const [hook] = matchers[0].hooks;
  assert.equal((await hook({ tool_name: 'Write', tool_input: {} })).hookSpecificOutput.permissionDecision, 'deny');

  captured = null;
  startClaudeSession({ content: null, cwd: '/home/dev/demo', readOnlyImport: () => false, queryImpl: (params) => { captured = params; return {}; } });
  assert.equal(captured.options.settingSources, undefined, 'another session loads its settings as before');
  captured = null;
  startClaudeSession({ content: null, cwd: '/home/dev/demo', queryImpl: (params) => { captured = params; return {}; } });
  assert.equal(captured.options.hooks, undefined);
  assert.equal(captured.options.settingSources, undefined);
});

test('where the folder lies in its repo is probed once per folder; a failed probe is retried at most once a minute', async () => {
  const calls = [];
  let clock = 1_000_000;
  const answers = { '/home/dev/demo': ['orchard/'], '/home/dev/top': [''], '/home/dev/flaky': [null, new Error('timeout'), 'rows/'] };
  const probe = createImportGitPrefixProbe({
    now: () => clock,
    probe: async (dir) => {
      calls.push(dir);
      const answer = answers[dir].shift();
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  // A prefix found is kept.
  assert.equal(await probe('/home/dev/demo'), 'orchard/');
  assert.equal(await probe('/home/dev/demo'), 'orchard/');
  assert.equal(await probe('/home/dev/top'), '');
  assert.equal(await probe('/home/dev/top'), '');
  assert.deepEqual(calls, ['/home/dev/demo', '/home/dev/top']);
  // A failure is not: null (a subfolder's rules) until the next probe, a minute on at the soonest.
  calls.length = 0;
  assert.equal(await probe('/home/dev/flaky'), null);
  clock += 59_999;
  assert.equal(await probe('/home/dev/flaky'), null);
  assert.deepEqual(calls, ['/home/dev/flaky']);
  clock += 1;
  assert.equal(await probe('/home/dev/flaky'), null, 'a throwing probe is a failure');
  assert.deepEqual(calls, ['/home/dev/flaky', '/home/dev/flaky']);
  clock += 60_000;
  assert.equal(await probe('/home/dev/flaky'), 'rows/');
  clock += 600_000;
  assert.equal(await probe('/home/dev/flaky'), 'rows/');
  assert.deepEqual(calls, ['/home/dev/flaky', '/home/dev/flaky', '/home/dev/flaky']);
  // No folder: nothing to probe.
  for (const dir of ['', null, undefined, 7]) assert.equal(await probe(dir), null);
  assert.equal(calls.length, 3);
});

test('the hook and canUseTool hand git the folder\'s place in its repo, asked for Bash calls only', async () => {
  for (const [prefix, rewritten] of [['', "'HEAD:./a.js'"], ['orchard/', "'HEAD^{commit}:./a.js'"], [null, "'HEAD^{commit}:./a.js'"]]) {
    const asked = [];
    const gitPrefix = async (dir) => { asked.push(dir); return prefix; };
    const hook = createImportPreToolUseHook(() => true, { ...DEMO, gitPrefix });
    const canUseTool = createCanUseTool({ readOnlyImport: () => true, importRoot: DEMO.root, realpath: DEMO.realpath, gitPrefix });
    const viaHook = await hook({ tool_name: 'Bash', tool_input: { command: 'git show HEAD:a.js' }, cwd: DEMO.root });
    assert.ok(viaHook.hookSpecificOutput.updatedInput.command.endsWith(` show --no-textconv --no-ext-diff ${rewritten}`), String(prefix));
    const viaCanUseTool = await canUseTool('Bash', { command: 'git show HEAD:a.js' });
    assert.ok(viaCanUseTool.updatedInput.command.endsWith(` show --no-textconv --no-ext-diff ${rewritten}`), String(prefix));
    assert.deepEqual(await hook({ tool_name: 'Read', tool_input: { file_path: '/home/dev/demo/a.txt' }, cwd: DEMO.root }), {});
    await canUseTool('Read', { file_path: '/home/dev/demo/a.txt' });
    assert.deepEqual(asked, [DEMO.root, DEMO.root]);
  }
});

test('in a subfolder the hook and canUseTool read the repo\'s refs for each git command, and let a revision name only those', async () => {
  for (const [prefix, refsRead] of [['orchard/', ['refs/heads/main']], [null, ['refs/heads/main']], ['', null]]) {
    const asked = [];
    const gitPrefix = async () => prefix;
    const gitRefs = async (dir) => { asked.push(dir); return refsRead; };
    const hook = createImportPreToolUseHook(() => true, { ...DEMO, gitPrefix, gitRefs });
    const canUseTool = createCanUseTool({ readOnlyImport: () => true, importRoot: DEMO.root, realpath: DEMO.realpath, gitPrefix, gitRefs });
    const viaHook = async (command) => (await hook({ tool_name: 'Bash', tool_input: { command }, cwd: DEMO.root })).hookSpecificOutput;
    const label = String(prefix);
    assert.equal((await viaHook('git log main')).permissionDecision, 'allow', label);
    assert.equal((await canUseTool('Bash', { command: 'git log main' })).behavior, 'allow', label);
    const other = prefix === '' ? 'allow' : 'deny';
    assert.equal((await viaHook('git log other')).permissionDecision, other, label);
    assert.equal((await canUseTool('Bash', { command: 'git log other' })).behavior, other, label);
    if (prefix !== '') assert.match((await viaHook('git log other')).permissionDecisionReason, /only full commit ids, HEAD and branch or tag names/);
    await hook({ tool_name: 'Read', tool_input: { file_path: '/home/dev/demo/a.txt' }, cwd: DEMO.root });
    await canUseTool('Read', { file_path: '/home/dev/demo/a.txt' });
    // Once per git command, never at the repo's top nor for another tool.
    assert.deepEqual(asked, prefix === '' ? [] : [DEMO.root, DEMO.root, DEMO.root, DEMO.root, DEMO.root], label);
  }
  // Refs that cannot be read leave a subfolder only HEAD and full commit ids.
  for (const gitRefs of [async () => null, async () => { throw new Error('no git'); }]) {
    const hook = createImportPreToolUseHook(() => true, { ...DEMO, gitPrefix: async () => 'orchard/', gitRefs });
    const canUseTool = createCanUseTool({ readOnlyImport: () => true, importRoot: DEMO.root, realpath: DEMO.realpath, gitPrefix: async () => 'orchard/', gitRefs });
    assert.equal((await hook({ tool_name: 'Bash', tool_input: { command: 'git log main' }, cwd: DEMO.root })).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal((await canUseTool('Bash', { command: 'git log main' })).behavior, 'deny');
    assert.equal((await hook({ tool_name: 'Bash', tool_input: { command: 'git log HEAD~1' }, cwd: DEMO.root })).hookSpecificOutput.permissionDecision, 'allow');
    assert.equal((await canUseTool('Bash', { command: 'git log HEAD~1' })).behavior, 'allow');
  }
});

test('the probe finds a folder at its repo\'s top, in a subfolder, and outside any repo', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'import-prefix-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'demo');
  fs.mkdirSync(path.join(repo, 'orchard'), { recursive: true });
  fs.mkdirSync(path.join(base, 'loose'));
  execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore', timeout: 20_000, windowsHide: true });
  const probe = createImportGitPrefixProbe();
  assert.equal(await probe(repo), '');
  assert.equal(await probe(path.join(repo, 'orchard')), 'orchard/');
  assert.equal(await probe(path.join(base, 'loose')), null);
  assert.equal(await probe(path.join(base, 'missing')), null);
  // And the hook, with the probe it is built with, peels a revision in the subfolder only.
  const show = async (root) => (await createImportPreToolUseHook(() => true, { root })({ tool_name: 'Bash', tool_input: { command: 'git show HEAD:a.js' }, cwd: root }))
    .hookSpecificOutput.updatedInput.command;
  assert.match(await show(repo), / 'HEAD:\.\/a\.js'$/);
  assert.match(await show(path.join(repo, 'orchard')), / 'HEAD\^\{commit\}:\.\/a\.js'$/);
  assert.match(await show(path.join(base, 'loose')), / 'HEAD\^\{commit\}:\.\/a\.js'$/);
  // And reads the repo's refs: in the subfolder a branch it has may be named, no other.
  const quiet = { cwd: repo, stdio: 'ignore', timeout: 20_000, windowsHide: true };
  execFileSync('git', ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-q', '--allow-empty', '-m', 'rows'], quiet);
  execFileSync('git', ['branch', 'side'], quiet);
  const decide = async (command) => (await createImportPreToolUseHook(() => true, { root: path.join(repo, 'orchard') })({
    tool_name: 'Bash', tool_input: { command }, cwd: path.join(repo, 'orchard'),
  })).hookSpecificOutput.permissionDecision;
  assert.equal(await decide('git log side'), 'allow');
  assert.equal(await decide('git log elsewhere'), 'deny');
});
