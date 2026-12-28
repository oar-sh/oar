import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CODEX_GIT_DASH_SUBCOMMANDS,
  CODEX_PROMPT_WRAPPERS,
  CODEX_RULES_DIR,
  CODEX_RULES_FILE,
  codexGitDashPrograms,
  codexPromptPrograms,
  codexRulesText,
  isOarCodexHome,
  writeCodexRules,
} from './codex-rules.mjs';
import { resolveCodexLaunch } from './codex-launch.mjs';
import { resolveCodexPlanLaunch } from './codex-account.mjs';
import { codexHomeFor, codexPlanHome } from './codex-paths.mjs';
import { PLAN_GIT_SUBCOMMANDS, PLAN_PROGRAM_NAMES, PLAN_SHELL_NAMES } from '../openai-codex-worker/codex-plan-commands.mjs';
import { findReadyAgentSdkDir } from '../services/agent-sdk-paths.mjs';
import { resolveCodexBinary } from './codex-binary.mjs';
import { OPENAI_CODEX_SDK_ID } from '../../shared/openai-codex.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// A scratch data dir and its OAR-made plan home (the only kind of folder the writer takes).
const scratchData = (name) => fs.mkdtempSync(path.join(HERE, `.codex-rules-${name}-`));
const planHomeOf = (data) => path.join(data, 'openai-codex', 'plan');

const RULE = /^prefix_rule\(pattern=\["([^"]+)"\], decision="prompt"\)$/;
const ruled = (text) => text.split('\n').map((line) => RULE.exec(line)?.[1]).filter(Boolean);

test('every program of the plan allow-list, every shell and every wrapper has a prompt rule', () => {
  const programs = ruled(codexRulesText());
  for (const name of [...PLAN_PROGRAM_NAMES, ...PLAN_SHELL_NAMES, ...CODEX_PROMPT_WRAPPERS]) assert.ok(programs.includes(name), name);
  for (const name of ['cat', 'ls', 'rg', 'grep', 'git', 'find', 'sed', 'tree', 'bash', 'sh', 'zsh', 'dash', 'env', 'xargs', 'python3', 'node', 'sudo']) {
    assert.ok(programs.includes(name), name);
  }
  assert.deepEqual(programs, codexPromptPrograms());
  assert.equal(new Set(programs).size, programs.length, 'each once');
});

test('git\'s dash programs ask like their subcommands: git-<name> for every git subcommand on the plan list and the writing ones', () => {
  const programs = ruled(codexRulesText());
  for (const sub of PLAN_GIT_SUBCOMMANDS) assert.ok(programs.includes(`git-${sub}`), `git-${sub}`);
  for (const name of ['git-diff', 'git-log', 'git-show', 'git-blame', 'git-grep', 'git-status', 'git-cat-file', 'git-diff-tree', 'git-annotate', 'git-commit', 'git-checkout', 'git-config']) {
    assert.ok(programs.includes(name), name);
  }
  assert.deepEqual(codexGitDashPrograms(), [...new Set([...PLAN_GIT_SUBCOMMANDS, ...CODEX_GIT_DASH_SUBCOMMANDS])].map((name) => `git-${name}`));
});

test('the rules only ever ask OAR: no allow, no forbidden, no host_executable gate', () => {
  const text = codexRulesText();
  const rules = text.split('\n').filter((line) => line && !line.startsWith('#'));
  assert.ok(rules.length > 20);
  for (const line of rules) assert.match(line, RULE, line);
  assert.doesNotMatch(text.replace(/^#.*$/gm, ''), /"allow"|"forbidden"|decision="(?!prompt)/);
  // A host_executable entry would limit an absolute path's match to the paths it lists.
  assert.doesNotMatch(text, /host_executable/);
  assert.throws(() => codexRulesText(['git"], decision="allow")#']), /bad program name/);
});

test('written 0600 under CODEX_HOME/rules, rewritten at each start, other rules files removed', () => {
  const data = scratchData('home');
  const home = planHomeOf(data);
  try {
    const target = writeCodexRules(home);
    assert.equal(target, path.join(home, CODEX_RULES_DIR, CODEX_RULES_FILE));
    assert.equal(fs.readFileSync(target, 'utf8'), codexRulesText());
    if (process.platform !== 'win32') { // host-platform: POSIX file modes of the real file system
      assert.equal(fs.statSync(target).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(target)).mode & 0o777, 0o700);
    }
    // Rewritten at the next start: a changed file is OAR's again, a foreign rules file is gone.
    fs.writeFileSync(target, 'prefix_rule(pattern=["bash"], decision="allow")\n');
    fs.writeFileSync(path.join(home, CODEX_RULES_DIR, 'default.rules'), 'prefix_rule(pattern=["git"], decision="allow")\n');
    fs.writeFileSync(path.join(home, CODEX_RULES_DIR, 'notes.txt'), 'kept');
    writeCodexRules(home);
    assert.equal(fs.readFileSync(target, 'utf8'), codexRulesText());
    assert.deepEqual(fs.readdirSync(path.join(home, CODEX_RULES_DIR)).sort(), ['notes.txt', CODEX_RULES_FILE]);
    assert.ok(!fs.readdirSync(path.join(home, CODEX_RULES_DIR)).some((name) => name.endsWith('.tmp')));
  } finally {
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('only an OAR-made Codex home: the user\'s ~/.codex or a CODEX_HOME they set is never touched', () => {
  assert.throws(() => writeCodexRules(''), /absolute/);
  assert.throws(() => writeCodexRules('.codex'), /absolute/);
  const BASE = path.join(HERE, 'fake'); // HERE itself sits in a folder named openai-codex
  const touched = [];
  const fakeFs = Object.fromEntries(['mkdirSync', 'chmodSync', 'readdirSync', 'rmSync', 'writeFileSync', 'renameSync']
    .map((name) => [name, (file) => { touched.push(`${name} ${file}`); return []; }]));
  const userHomes = [
    path.join(os.homedir(), '.codex'), path.join(BASE, 'dev', '.codex'), path.join(BASE, 'codex-home'),
    path.join(BASE, 'openai-codex'), path.join(BASE, 'openai-codex', 'home'), path.join(BASE, 'openai-codex', 'plan', 'x'),
    path.join(BASE, 'openai-codex', 'home', 'c1', 'rules'), path.join(BASE, 'plan'),
  ];
  for (const home of userHomes) {
    assert.equal(isOarCodexHome(home), false, home);
    assert.throws(() => writeCodexRules(home, { fsImpl: fakeFs }), /not a Codex home OAR made/, home);
  }
  assert.deepEqual(touched, [], 'nothing read, written or removed');
  for (const home of [path.join(BASE, 'openai-codex', 'plan'), path.join(BASE, 'openai-codex', 'home', 'c1')]) {
    assert.equal(isOarCodexHome(home), true, home);
    writeCodexRules(home, { fsImpl: fakeFs });
  }
  assert.ok(touched.length && touched.every((line) => line.split(' ')[1].startsWith(path.join(BASE, 'openai-codex'))), touched.join('\n'));
});

test('a user\'s CODEX_HOME with its own rules files: the chat and plan launches leave it as it was', () => {
  const data = scratchData('launch');
  const userHome = path.join(data, 'user', '.codex');
  const userRules = path.join(userHome, CODEX_RULES_DIR);
  fs.mkdirSync(userRules, { recursive: true });
  fs.writeFileSync(path.join(userRules, 'default.rules'), 'prefix_rule(pattern=["git"], decision="allow")\n');
  fs.writeFileSync(path.join(userHome, 'config.toml'), 'model = "user"\n');
  const before = fs.readdirSync(userHome, { recursive: true }).sort();
  const fakeBinary = () => ({ ok: true, command: process.execPath, entry: { version: '0.174.0' }, platformKey: 'linux-x64' });
  // platform-agnostic: linux keeps the launch off the Windows ACL tool; only paths are checked.
  const common = { dataDir: data, storeDir: path.join(data, 'store'), platform: 'linux', resolveBinary: fakeBinary, env: { PATH: process.env.PATH || '', HOME: path.join(data, 'user'), CODEX_HOME: userHome } };
  try {
    const chat = resolveCodexLaunch({ ...common, conversationId: 'c1', tapPort: 4100 });
    const plan = resolveCodexPlanLaunch(common);
    for (const launch of [chat, plan]) {
      assert.equal(launch.ok, true, JSON.stringify(launch));
      assert.ok(isOarCodexHome(launch.codexHome), launch.codexHome);
      assert.equal(launch.rulesPath, path.join(launch.codexHome, CODEX_RULES_DIR, CODEX_RULES_FILE));
      assert.equal(launch.env.CODEX_HOME, launch.codexHome);
    }
    assert.equal(plan.codexHome, codexPlanHome(data));
    assert.equal(chat.codexHome, codexHomeFor(data, 'c1'));
    assert.deepEqual(fs.readdirSync(userHome, { recursive: true }).sort(), before);
    assert.equal(fs.readFileSync(path.join(userRules, 'default.rules'), 'utf8'), 'prefix_rule(pattern=["git"], decision="allow")\n');
  } finally {
    fs.rmSync(data, { recursive: true, force: true });
  }
});

// The pinned binary from the agent-SDK store, when the test SDK folder has it
// (Linux only: the absolute paths below are POSIX ones).
function storeCodex() {
  if (process.platform !== 'linux') return null; // host-platform: the store binary runs on the host
  const storeDir = findReadyAgentSdkDir(OPENAI_CODEX_SDK_ID, { env: process.env });
  const binary = storeDir ? resolveCodexBinary({ storeDir }) : null;
  return binary?.ok ? binary.command : (process.env.OAR_TEST_CODEX_BIN || null);
}

test('real binary at $0: codex execpolicy check gives prompt for git, /usr/bin/git, /opt/x/git, git-core/git-diff, bash -lc, env cat', { skip: !storeCodex() && 'no Codex binary in the store' }, () => {
  const codex = storeCodex();
  const data = scratchData('exec');
  const home = planHomeOf(data);
  try {
    const rules = writeCodexRules(home);
    const env = { PATH: process.env.PATH || '/usr/bin:/bin', CODEX_HOME: home, HOME: home, LANG: 'C.UTF-8' };
    const check = (...command) => JSON.parse(execFileSync(codex, ['execpolicy', 'check', '--rules', rules, '--resolve-host-executables', ...command], { env, encoding: 'utf8', timeout: 30_000 }));
    for (const command of [['git', 'status'], ['/usr/bin/git', 'status'], ['/opt/x/git', 'status'], ['bash', '-lc', 'ls'], ['env', 'cat', 'x'], ['/bin/sh', '-c', 'ls'], ['python3', '-c', '1'],
      ['/usr/lib/git-core/git-diff', 'HEAD'], ['git-log', '-p'], ['/usr/lib/git-core/git-cat-file', '--textconv', 'HEAD:a']]) {
      assert.equal(check(...command).decision, 'prompt', command.join(' '));
    }
  } finally {
    fs.rmSync(data, { recursive: true, force: true });
  }
});
