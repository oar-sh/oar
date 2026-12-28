/**
 * The commands a plan turn may run (plan §3.1, 6b condition 4): OAR's own
 * reading of each command Codex asks for, default-deny.
 *
 * In plan mode with Codex's sandbox proven (approvalPolicy `on-request`,
 * read-only sandbox, OAR's rules file in the chat's CODEX_HOME,
 * codex-rules.mjs), Codex asks OAR about every command whose program the
 * rules file names: every program below, git's `git-<name>` programs, the
 * shells and a list of wrappers and interpreters. Without a proven sandbox
 * (win32, a self-test that failed or has not run) a plan turn is `untrusted`
 * and OAR declines every command (codex-approvals.mjs). A command OAR accepts then
 * runs inside Codex's read-only, no-network sandbox as well. This list must
 * still hold on its own: the sandbox is never the only boundary for a
 * command OAR accepts. A program no rule names runs without asking OAR, and
 * only inside the sandbox (the self-test at worker start, checkCodexSandbox
 * in codex-launch.mjs, fails closed).
 *
 * A command passes only when every one of these holds:
 * - Codex's parse names exactly one action, and it is a read, list or search.
 * - The line is one simple command, under its `bash -lc` wrapper if it has
 *   one. Shell words are read with quote removal over the whole word, so
 *   `-'i'` is `-i`. No operator, redirection, substitution, expansion, glob,
 *   escape or comment.
 * - Its words are the words of Codex's own parse of the action.
 * - The program is a bare name (no path) on the reader list below.
 * - Every word that starts with `-` is on that program's flag list. Short-flag
 *   clusters are split letter by letter: each letter a listed flag, one that
 *   takes a value only as the last letter (its value the next word, never
 *   attached). tree has no getopt: one flag per word. A long option must
 *   match a listed name exactly, so prefixes are refused. Anything else is
 *   refused.
 * - sed takes only `-n`, exactly one print-only script, and file operands.
 * - git: the subcommand comes first (no options before it); its own flags
 *   are listed per subcommand. diff, log and show must carry --no-ext-diff
 *   and --no-textconv, blame --no-textconv (GIT_REQUIRED), so no program a
 *   repository's config names (external diff, textconv) runs. fsmonitor,
 *   diff.external and log.showSignature are off and the pager is cat in
 *   every command's env (codex-config.mjs), and a
 *   repository with git filters gets object reads only (codex-plan-git-probe.mjs).
 * - find: only listed tests and actions (no -exec, -execdir, -ok, -okdir,
 *   -delete or -fprint*).
 */

const READ_ACTIONS = Object.freeze(['read', 'listFiles', 'search']);
const SHELL_NAMES = Object.freeze(['bash', 'sh', 'zsh', 'dash']);
const SHELLS = new Set([...SHELL_NAMES, ...['/bin', '/usr/bin'].flatMap((dir) => SHELL_NAMES.map((name) => `${dir}/${name}`))]);
const SHELL_FLAGS = new Set(['-c', '-lc']);
// Unquoted characters that make a line more than one simple command, or that
// the shell would expand.
// A `~` expands at a word's start and after `=` or `:` (bash), not inside
// (`HEAD~1`).
const UNQUOTED_SPECIAL = new Set([';', '&', '|', '<', '>', '(', ')', '`', '$', '\\', '{', '}', '!', '*', '?', '[', ']', '#', '\n', '\r']);
const QUOTED_SPECIAL = /[$`\\\n\r!]/;

/**
 * Shell words with quote removal, or null for a line that is more than plain
 * words (an operator, an expansion, an escape, an open quote).
 */
export function shellWords(line) {
  const text = String(line ?? '');
  const words = [];
  let word = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === ' ' || char === '\t') {
      if (word !== null) words.push(word);
      word = null;
      continue;
    }
    if (char === "'" || char === '"') {
      const close = text.indexOf(char, index + 1);
      if (close < 0) return null;
      const quoted = text.slice(index + 1, close);
      if (char === '"' ? QUOTED_SPECIAL.test(quoted) : /[\n\r]/.test(quoted)) return null;
      word = (word ?? '') + quoted;
      index = close;
      continue;
    }
    if (UNQUOTED_SPECIAL.has(char) || char.charCodeAt(0) < 0x20) return null;
    if (char === '~' && (word === null || /[=:]$/.test(word))) return null;
    word = (word ?? '') + char;
  }
  if (word !== null) words.push(word);
  return words;
}

// ---- flag specs ---------------------------------------------------------
// short: boolean short flags; valued: short flags with a value (attached, or
// the next word); long: boolean long options; longValued: long options with
// a value (`=v` or the next word); longOptional: long options with an
// optional `=v`; numeric: `-5` style counts; separate: a program without a
// getopt parser, whose short flags pass only one per word (`-d -L 2`), no
// cluster, no attached value and no `--`.

function spec({ short = '', valued = '', long = [], longValued = [], longOptional = [], numeric = false, separate = false } = {}) {
  return { short: new Set(short), valued: new Set(valued), long: new Set(long), longValued: new Set(longValued), longOptional: new Set(longOptional), numeric, separate };
}

const GREP = spec({
  short: 'ivwxclLnhHoqsrREFGPaIz',
  valued: 'emABCf',
  long: ['--ignore-case', '--invert-match', '--word-regexp', '--line-regexp', '--count', '--files-with-matches', '--files-without-match',
    '--line-number', '--no-filename', '--with-filename', '--only-matching', '--quiet', '--silent', '--recursive', '--dereference-recursive',
    '--extended-regexp', '--fixed-strings', '--perl-regexp', '--basic-regexp', '--text', '--null', '--no-messages'],
  longValued: ['--include', '--exclude', '--exclude-dir', '--max-count', '--context', '--after-context', '--before-context', '--regexp'],
  longOptional: ['--color', '--colour'],
});
const HEAD = spec({ short: 'qvz', valued: 'nc', long: ['--quiet', '--silent', '--verbose'], longValued: ['--lines', '--bytes'], numeric: true });

const PROGRAMS = Object.freeze({
  cat: spec({ short: 'nbsAETvetu' }),
  head: HEAD,
  // No -f/-F/--follow: a reader that never ends.
  tail: HEAD,
  ls: spec({ short: 'aAlhRtrSdFi1pnsGXUvcgo', long: ['--all', '--almost-all', '--human-readable', '--group-directories-first'], longOptional: ['--color'] }),
  pwd: spec({ short: 'LP' }),
  wc: spec({ short: 'lwcmL', long: ['--lines', '--words', '--bytes', '--chars', '--max-line-length'] }),
  nl: spec({ valued: 'bnwsiv' }),
  stat: spec({ short: 'Lt', valued: 'c', longValued: ['--format'] }),
  // No -o (writes its listing to a file), -R (writes 00Tree.html), -H (HTML).
  // tree has no getopt: each valued letter of a cluster takes the next word
  // and the cluster goes on, so `-Lo 1 x` is `-L 1 -o x`. One flag per word.
  tree: spec({ short: 'adflsChpugDFiQNA', valued: 'LIP', long: ['--noreport', '--dirsfirst', '--gitignore'], separate: true }),
  du: spec({ short: 'shacxLbk', valued: 'd', longValued: ['--max-depth'] }),
  df: spec({ short: 'hTiklPa' }),
  which: spec({ short: 'a' }),
  realpath: spec({ short: 'emsqLPz' }),
  readlink: spec({ short: 'femnqsvz' }),
  basename: spec({ short: 'az', valued: 's' }),
  dirname: spec({ short: 'z' }),
  echo: spec({ short: 'neE' }),
  printf: spec(),
  grep: GREP,
  egrep: GREP,
  fgrep: GREP,
  // No --pre/--pre-glob (runs a program per file), no -z/--search-zip.
  rg: spec({
    short: 'iSsvwxclnNHIuUFoqLa0.',
    valued: 'egtTmABCMj',
    long: ['--hidden', '--no-ignore', '--files', '--files-with-matches', '--files-without-match', '--count', '--line-number', '--no-line-number',
      '--no-heading', '--heading', '--fixed-strings', '--ignore-case', '--smart-case', '--case-sensitive', '--word-regexp', '--invert-match',
      '--follow', '--json', '--vimgrep', '--only-matching', '--no-messages', '--multiline', '--text', '--unrestricted'],
    longValued: ['--glob', '--iglob', '--type', '--type-not', '--max-count', '--max-depth', '--context', '--after-context', '--before-context', '--regexp', '--threads'],
    longOptional: ['--color'],
  }),
});

const GIT_LOG_LONG = ['--oneline', '--stat', '--graph', '--decorate', '--no-decorate', '--all', '--patch', '--no-patch', '--name-only', '--name-status',
  '--reverse', '--no-merges', '--merges', '--first-parent', '--abbrev-commit', '--shortstat', '--numstat', '--summary', '--follow', '--no-color',
  '--branches', '--tags', '--remotes', '--source', '--topo-order', '--date-order', '--no-ext-diff', '--no-textconv'];
const GIT_LOG_VALUED = ['--format', '--pretty', '--since', '--until', '--after', '--before', '--author', '--committer', '--grep', '--max-count', '--date', '--skip', '--abbrev'];
const GIT_DIFF_LONG = ['--stat', '--cached', '--staged', '--name-only', '--name-status', '--numstat', '--shortstat', '--summary', '--no-color',
  '--ignore-space-change', '--ignore-all-space', '--patience', '--histogram', '--minimal', '--check', '--no-ext-diff', '--no-textconv', '--no-index', '--patch'];
const GIT_DIFF_VALUED = ['--unified', '--diff-filter'];
const GIT_DIFF_OPTIONAL = ['--color', '--word-diff', '--relative', '--dirstat'];

const GIT = Object.freeze({
  status: spec({ short: 'sbvz', long: ['--short', '--branch', '--long', '--verbose'], longOptional: ['--porcelain', '--untracked-files', '--ignored'] }),
  log: spec({ short: 'p', valued: 'nSG', long: GIT_LOG_LONG, longValued: GIT_LOG_VALUED, longOptional: ['--color'], numeric: true }),
  diff: spec({ short: 'wbRpuz', valued: 'U', long: GIT_DIFF_LONG, longValued: GIT_DIFF_VALUED, longOptional: GIT_DIFF_OPTIONAL }),
  show: spec({ short: 'wbRpusz', valued: 'nSGU', long: [...GIT_LOG_LONG, ...GIT_DIFF_LONG], longValued: [...GIT_LOG_VALUED, ...GIT_DIFF_VALUED], longOptional: GIT_DIFF_OPTIONAL, numeric: true }),
  'rev-parse': spec({ short: 'q', long: ['--abbrev-ref', '--show-toplevel', '--git-dir', '--is-inside-work-tree', '--verify', '--symbolic-full-name',
    '--show-prefix', '--show-cdup', '--absolute-git-dir', '--git-common-dir', '--is-bare-repository'], longOptional: ['--short'] }),
  'ls-files': spec({ short: 'cdmoksuz', long: ['--others', '--cached', '--modified', '--deleted', '--stage', '--exclude-standard', '--full-name', '--directory', '--error-unmatch'] }),
  blame: spec({ short: 'wslefMCn', valued: 'L', long: ['--porcelain', '--line-porcelain', '--show-email', '--no-textconv'] }),
  // No -O/--open-files-in-pager (runs a program on the hits).
  grep: spec({ short: 'nilLcwvEFPhHIzo', valued: 'eABCm', long: ['--cached', '--no-index', '--untracked', '--full-name', '--heading', '--break',
    '--ignore-case', '--line-number', '--count', '--files-with-matches', '--name-only', '--word-regexp', '--invert-match', '--extended-regexp',
    '--fixed-strings', '--perl-regexp', '--all-match'], longValued: ['--max-depth'] }),
  describe: spec({ long: ['--tags', '--always', '--long', '--all', '--contains', '--exact-match'], longValued: ['--abbrev', '--match', '--exclude', '--candidates'] }),
  shortlog: spec({ short: 'sne', long: ['--summary', '--numbered', '--email'] }),
});

// Words a git subcommand must carry in plan mode, before any `--`: no external
// diff and no textconv driver a repository's config names.
export const GIT_REQUIRED = Object.freeze({
  diff: Object.freeze(['--no-ext-diff', '--no-textconv']),
  log: Object.freeze(['--no-ext-diff', '--no-textconv']),
  show: Object.freeze(['--no-ext-diff', '--no-textconv']),
  blame: Object.freeze(['--no-textconv']),
});

/**
 * The line Codex gets in its thread's developer instructions, so a plan turn
 * asks for the forms the list allows (built from GIT_REQUIRED).
 */
export const PLAN_GIT_FORMS_INSTRUCTION = `In plan mode OAR runs git only in these forms: ${
  [['diff', 'log', 'show'], ['blame']].map((names) => `git ${names.join('/')} ${GIT_REQUIRED[names[0]].join(' ')}`).join(', ')
}; any other form of these commands is declined.`;

/** The programs a plan turn may run, by bare name (the rules file prompts for each). */
export const PLAN_PROGRAM_NAMES = Object.freeze([...Object.keys(PROGRAMS), 'git', 'find', 'sed']);
/** git's subcommands on the list (the rules file also prompts for their `git-<name>` programs). */
export const PLAN_GIT_SUBCOMMANDS = Object.freeze(Object.keys(GIT));
/** The shells whose `-c`/`-lc` wrapper OAR reads through, by bare name. */
export const PLAN_SHELL_NAMES = SHELL_NAMES;

const FIND_OPTIONS = new Set(['-L', '-H', '-P']);
const FIND_BOOL = new Set(['-print', '-print0', '-ls', '-empty', '-readable', '-writable', '-executable', '-prune', '-not', '-o', '-a', '-and', '-or',
  '-true', '-false', '-depth', '-xdev', '-mount', '-noleaf', '-quit']);
const FIND_VALUED = new Set(['-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename', '-regex', '-iregex', '-regextype', '-type', '-xtype',
  '-maxdepth', '-mindepth', '-size', '-mtime', '-mmin', '-atime', '-amin', '-ctime', '-cmin', '-newer', '-perm', '-user', '-group', '-links',
  '-uid', '-gid', '-inum', '-samefile']);

// A sed script that only prints: `Np`, `N,Mp`, `N,$p`, `$p`, `/re/p`.
const SED_PRINT_SCRIPT = /^(?:\d+(?:,(?:\d+|\$))?p|\$p|\/[^/]*\/p)$/;

/** The operands of `args` under `flags`, or null when a word is not allowed. */
export function operandsUnder(flags, args) {
  const operands = [];
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index];
    if (word === '--') {
      if (flags.separate) return null;
      operands.push(...args.slice(index + 1));
      return operands;
    }
    if (word === '-' || !word.startsWith('-')) { operands.push(word); continue; }
    if (word.startsWith('--')) {
      const eq = word.indexOf('=');
      const name = eq < 0 ? word : word.slice(0, eq);
      if (flags.long.has(name) && eq < 0) continue;
      if (flags.longOptional.has(name)) continue;
      if (flags.longValued.has(name)) {
        if (eq >= 0) continue;
        const value = args[index + 1];
        if (value === undefined || value.startsWith('-')) return null;
        index += 1;
        continue;
      }
      return null;
    }
    if (flags.numeric && /^-\d+$/.test(word)) continue;
    if (flags.separate && word.length !== 2) return null;
    // A short-flag cluster, letter by letter. Every letter is a listed flag;
    // one that takes a value only as the last letter, its value the next
    // word. No attached value (`-A3`): what follows a valued letter is read
    // differently by programs without getopt (tree), so it is refused.
    for (let at = 1; at < word.length; at += 1) {
      const letter = word[at];
      if (flags.short.has(letter)) continue;
      if (flags.valued.has(letter) && at === word.length - 1) {
        const value = args[index + 1];
        if (value === undefined || value.startsWith('-')) return null;
        index += 1;
        break;
      }
      return null;
    }
  }
  return operands;
}

function findAllowed(args) {
  let index = 0;
  while (index < args.length && FIND_OPTIONS.has(args[index])) index += 1;
  while (index < args.length && !args[index].startsWith('-')) index += 1; // the starting points
  for (; index < args.length; index += 1) {
    const word = args[index];
    if (FIND_BOOL.has(word)) continue;
    if (FIND_VALUED.has(word)) {
      if (index + 1 >= args.length) return false;
      index += 1;
      continue;
    }
    return false;
  }
  return true;
}

function sedAllowed(args) {
  const flags = spec({ short: 'n', long: ['--quiet', '--silent'] });
  const operands = operandsUnder(flags, args);
  if (!operands || !operands.length) return false;
  if (!args.some((word) => /^-n+$/.test(word) || word === '--quiet' || word === '--silent')) return false;
  const [script, ...files] = operands;
  if (!SED_PRINT_SCRIPT.test(script)) return false;
  // A file operand that looks like an option would be one to sed.
  const afterEnd = args.includes('--') ? args.slice(args.indexOf('--') + 1) : [];
  return files.every((file) => !file.startsWith('-') || afterEnd.includes(file));
}

const READ_ONLY_REASON = 'plan mode: read-only commands only';

/** Why a git command is refused, or '' when it passes. */
function gitRefusal(args) {
  const [sub, ...rest] = args;
  if (!Object.hasOwn(GIT, sub)) return READ_ONLY_REASON;
  if (operandsUnder(GIT[sub], rest) === null) return READ_ONLY_REASON;
  const required = GIT_REQUIRED[sub] || [];
  const end = rest.indexOf('--');
  const flags = end < 0 ? rest : rest.slice(0, end);
  if (required.some((word) => !flags.includes(word))) return `plan mode: write git ${sub} ${required.join(' ')} …`;
  return '';
}

/** Why `words` (program first) is refused, or '' for a reader with allowed flags only. */
export function planWordsRefusal(words) {
  const [program, ...args] = words;
  if (!program || program.includes('/')) return READ_ONLY_REASON;
  if (program === 'git') return gitRefusal(args);
  if (program === 'find') return findAllowed(args) ? '' : READ_ONLY_REASON;
  if (program === 'sed') return sedAllowed(args) ? '' : READ_ONLY_REASON;
  if (!Object.hasOwn(PROGRAMS, program)) return READ_ONLY_REASON;
  return operandsUnder(PROGRAMS[program], args) !== null ? '' : READ_ONLY_REASON;
}

/** Whether `words` (program first) is a reader with allowed flags only. */
export function planWordsAllowed(words) {
  return !planWordsRefusal(words);
}

/** The words Codex runs, without a `bash -lc '…'` wrapper; null when not plain words. */
export function commandWords(command) {
  const outer = Array.isArray(command) ? command.map(String) : shellWords(String(command ?? '').trim());
  if (!outer || !outer.length) return null;
  if (SHELLS.has(outer[0])) {
    if (outer.length !== 3 || !SHELL_FLAGS.has(outer[1])) return null;
    return shellWords(outer[2]);
  }
  return outer;
}

/**
 * Whether a command request is plainly read-only by OAR's own reading (see
 * the head of this file). Anything else is no.
 */
export function isPlanReadOnlyCommand(params = {}) {
  return !planCommandRefusal(params);
}

/** Why a command request is refused in plan mode by OAR's own reading, or '' when it passes. */
export function planCommandRefusal(params = {}) {
  const actions = Array.isArray(params?.commandActions) ? params.commandActions : [];
  if (actions.length !== 1) return READ_ONLY_REASON;
  if (!READ_ACTIONS.includes(String(actions[0]?.type || ''))) return READ_ONLY_REASON;
  if (params?.additionalPermissions || params?.networkApprovalContext) return READ_ONLY_REASON;
  const words = commandWords(params?.command);
  if (!words || !words.length) return READ_ONLY_REASON;
  const actionCommand = String(actions[0]?.command || '').trim();
  if (actionCommand) {
    const parsed = shellWords(actionCommand);
    if (!parsed || parsed.length !== words.length || parsed.some((word, index) => word !== words[index])) return READ_ONLY_REASON;
  }
  return planWordsRefusal(words);
}
