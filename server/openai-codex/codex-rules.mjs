// OAR's execpolicy rules file in a Codex home (plan §3.12.1, option B):
// `<CODEX_HOME>/rules/oar.rules`, written before each start of Codex, next to
// config.toml (codex-launch.mjs, codex-account.mjs), never in the user's own
// ~/.codex. It only ever says "ask OAR": one `prompt` rule per program, no
// `allow` and no `forbidden`. Under approvalPolicy `on-request`, Codex asks
// OAR (item/commandExecution/requestApproval) about every command whose
// program a rule names; OAR's policy (codex-approvals.mjs) answers, and a
// command it accepts still runs in the turn's sandbox. The file is the same
// in every mode: in ask, agent and autopilot OAR accepts each request once.
//
// The programs: the plan allow-list's (codex-plan-commands.mjs), the shells,
// the wrappers and interpreters below, and git's `git-<subcommand>` programs. There is no catch-all rule
// (measured: an empty pattern does not parse), so a program none names runs
// without asking OAR, inside the sandbox only.
//
// No host_executable() entries (measured on 0.174.0 and 0.180.0 with
// `codex execpolicy check --resolve-host-executables`): without one, any
// absolute path whose basename a rule names matches that rule; one for a
// name limits the match to the paths it lists, so it would only let more
// paths run unasked.
//
// Any other *.rules file in the folder is removed: OAR alone decides what
// Codex asks about in a home it owns. The writer only takes such a home: a
// chat's `<dataDir>/openai-codex/home/<id>` or the plan home
// `<dataDir>/openai-codex/plan` (codex-paths.mjs, made from the data dir,
// never from CODEX_HOME). Any other folder, the user's ~/.codex or a
// CODEX_HOME they set, is refused before anything in it is read or removed.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { PLAN_GIT_SUBCOMMANDS, PLAN_PROGRAM_NAMES, PLAN_SHELL_NAMES } from '../openai-codex-worker/codex-plan-commands.mjs';
import { CODEX_HOME_DIR_NAME, CODEX_PLAN_DIR_NAME, OPENAI_CODEX_DIR_NAME } from './codex-paths.mjs';

/** Whether `dir` is exactly an OAR-made Codex home: `…/openai-codex/plan` or `…/openai-codex/home/<id>`. */
export function isOarCodexHome(dir) {
  const parts = path.resolve(String(dir || '')).split(/[\\/]+/).filter(Boolean);
  const [a, b, c] = parts.slice(-3);
  if (b === OPENAI_CODEX_DIR_NAME && c === CODEX_PLAN_DIR_NAME) return true;
  return a === OPENAI_CODEX_DIR_NAME && b === CODEX_HOME_DIR_NAME && Boolean(c) && c !== '.' && c !== '..';
}

export const CODEX_RULES_DIR = 'rules';
export const CODEX_RULES_FILE = 'oar.rules';

export const CODEX_PROMPT_WRAPPERS = Object.freeze([
  'env', 'xargs', 'nice', 'nohup', 'timeout', 'sudo',
  'python', 'python3', 'node', 'perl', 'ruby',
  'make', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'deno', 'go', 'cargo',
]);

// git's subcommands also exist as programs of their own (`git-diff` and the
// like in git's exec path, /usr/lib/git-core on Debian): a rule for each
// named here, like the subcommands on the plan list, so `…/git-core/git-diff`
// asks OAR as `git diff` does. Plan declines every one (no `git-*` program
// is on its list); the other modes accept each once.
export const CODEX_GIT_DASH_SUBCOMMANDS = Object.freeze([
  'annotate', 'cat-file', 'diff-files', 'diff-index', 'diff-tree', 'difftool', 'format-patch', 'range-diff', 'whatchanged', 'shortlog',
  'archive', 'add', 'am', 'apply', 'checkout', 'cherry-pick', 'clean', 'clone', 'commit', 'config', 'fetch', 'filter-branch', 'gc',
  'merge', 'mergetool', 'pull', 'push', 'rebase', 'reset', 'restore', 'rm', 'mv', 'stash', 'submodule', 'switch', 'worktree',
]);

const PROGRAM_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/** The `git-<name>` programs the rules file prompts for. */
export function codexGitDashPrograms() {
  return [...new Set([...PLAN_GIT_SUBCOMMANDS, ...CODEX_GIT_DASH_SUBCOMMANDS])].map((name) => `git-${name}`);
}

/** Every program the rules file prompts for, sorted, each once. */
export function codexPromptPrograms() {
  return [...new Set([...PLAN_PROGRAM_NAMES, ...PLAN_SHELL_NAMES, ...CODEX_PROMPT_WRAPPERS, ...codexGitDashPrograms()])].sort();
}

/** The text of oar.rules: one prompt rule per program. */
export function codexRulesText(programs = codexPromptPrograms()) {
  const lines = ['# Written by OAR before each start of this Codex; changes are overwritten.', '# Every rule asks OAR. OAR writes no allow and no forbidden rule.'];
  for (const program of programs) {
    if (!PROGRAM_NAME.test(program)) throw new Error(`codex rules: bad program name ${JSON.stringify(program)}`);
    lines.push(`prefix_rule(pattern=[${JSON.stringify(program)}], decision="prompt")`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Writes `<codexHome>/rules/oar.rules` (folder 0700, file 0600, through a
 * temporary file and a rename) and removes every other *.rules file there.
 * Returns the file's path.
 */
export function writeCodexRules(codexHome, { fsImpl = fs, text = codexRulesText() } = {}) {
  const home = String(codexHome || '');
  if (!home || !path.isAbsolute(home)) throw new Error('codex rules: CODEX_HOME must be an absolute path');
  if (!isOarCodexHome(home)) throw new Error('codex rules: not a Codex home OAR made; nothing written or removed');
  const dir = path.join(home, CODEX_RULES_DIR);
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fsImpl.chmodSync(dir, 0o700); } catch {}
  for (const name of fsImpl.readdirSync(dir)) {
    if (name !== CODEX_RULES_FILE && name.endsWith('.rules')) fsImpl.rmSync(path.join(dir, name), { force: true, recursive: true });
  }
  const target = path.join(dir, CODEX_RULES_FILE);
  const temp = path.join(dir, `.${CODEX_RULES_FILE}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fsImpl.writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
  try {
    fsImpl.renameSync(temp, target);
  } catch (error) {
    try { fsImpl.rmSync(temp, { force: true }); } catch {}
    throw error;
  }
  try { fsImpl.chmodSync(target, 0o600); } catch {}
  return target;
}
