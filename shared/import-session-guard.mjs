// What an import session may run: it reads a project's code and writes its
// draft through relay_tool, nothing else. The relay marks such a session on
// every delivered message (`readOnlyImport`); the workers hold its tool calls
// to the decisions below. Pure functions, no I/O: the caller hands in the
// session's folder and the realpath function that resolves symlinks.

import path from 'node:path';

export const IMPORT_SESSION_REASON = 'this is a read-only import session';

// The relay's own MCP server is registered as `relay`
// (server/claude-worker/claude-sdk-adapter.mjs, RELAY_MCP_SERVER_NAME).
export const IMPORT_RELAY_TOOL_NAME = 'mcp__relay__relay_tool';

// The relay_tool actions an import session may call: list_relays, the
// project reads and its draft writes. The relay refuses every other one
// itself (server/services/project-import.mjs, importRelayRefusal); the
// workers deny them before the call.
export const IMPORT_RELAY_ACTIONS = Object.freeze(['list_relays', 'list_projects', 'read_project', 'next_slice', 'update_project', 'update_slice']);

const ALLOWED_TOOLS = new Set(['TodoWrite', 'ToolSearch', 'AskUserQuestion']);

// The reading tools and the input key of the path each one reads. Read needs
// it; the others default to the CLI's working directory.
const PATH_TOOLS = new Map([['Read', 'file_path'], ['LS', 'path'], ['Glob', 'path'], ['Grep', 'path']]);

const deny = () => ({ allow: false, reason: IMPORT_SESSION_REASON });
const refuse = (reason = IMPORT_SESSION_REASON) => ({ ok: false, reason });

// Why a subfolder import refuses what it does, in the words of the command.
const FOLDER_ONLY = 'This import reads only its folder, so';
const folderOnly = (what, more = '') => `${FOLDER_ONLY} ${what} is not available here${more ? `; ${more}` : ''}.`;

// A `..` path segment, with either separator.
const DOT_DOT_SEGMENT = /(^|[\\/])\.\.([\\/]|$)/;
// The same in a git argument, where `:` also starts a path (`HEAD:../x`,
// `:0:../x`); a range (`main..HEAD`) is no segment.
const GIT_DOT_DOT_SEGMENT = /(^|[\\/:])\.\.([\\/:]|$)/;

// The real path of `target`: realpath of its nearest existing ancestor, with
// the rest (which does not exist, so holds no symlink) joined back on. Null
// when not even the filesystem root resolves, or a path fails for any other
// reason than not being there (a loop, no access). `paths` is the path
// module of the platform the paths are of (path.win32 in a test of Windows).
export function realPathOf(target, realpath, paths = path) {
  const tail = [];
  let head = target;
  for (;;) {
    try {
      return paths.join(realpath(head), ...tail);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return null;
      const parent = paths.dirname(head);
      if (parent === head) return null;
      tail.unshift(paths.basename(head));
      head = parent;
    }
  }
}

export function isInside(child, parent, paths = path) {
  const relative = paths.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative));
}

/**
 * Where an import session may read: `root` (the folder the CLI was spawned
 * in) and below, after symlinks; relative paths resolve against `cwd` (the
 * CLI's working directory, `root` when not given). Null when there is no
 * root or it does not resolve: then nothing path-shaped is allowed.
 */
function importScope({ root = '', cwd = '', realpath = null } = {}) {
  if (typeof root !== 'string' || !root.trim() || typeof realpath !== 'function') return null;
  let realRoot;
  try {
    realRoot = realpath(path.resolve(root));
  } catch {
    return null;
  }
  const base = typeof cwd === 'string' && cwd.trim() ? path.resolve(root, cwd) : path.resolve(root);
  return { root: realRoot, base, realpath };
}

// A path a tool or git is given: inside the scope's root once resolved. No
// `~` (the CLI expands it to the home folder), no `..` (resolved lexically
// here but through symlinks by the system), no NUL.
function pathInScope(scope, value, base = scope?.base) {
  if (!scope || typeof value !== 'string' || !value || value.startsWith('~') || value.includes('\0')) return false;
  if (DOT_DOT_SEGMENT.test(value)) return false;
  const real = realPathOf(path.resolve(base, value), scope.realpath);
  return real !== null && isInside(real, scope.root);
}

// A Glob pattern or a Grep `glob`: relative to the searched folder, so no
// alternative of it absolute, home-relative or drive-lettered, and no `..`
// segment (brace alternatives count as segments).
function patternInScope(pattern) {
  if (typeof pattern !== 'string') return false;
  if (/(^|[{,])\s*(~|[\\/]|[A-Za-z]:)/.test(pattern)) return false;
  return !/(^|[\\/{,])\.\.([\\/},]|$)/.test(pattern);
}

function readToolInScope(name, input, scope) {
  if (!scope) return false;
  const given = input?.[PATH_TOOLS.get(name)];
  const target = name === 'Read' || (given !== undefined && given !== null && given !== '') ? given : scope.base;
  if (!pathInScope(scope, target)) return false;
  if (name === 'Glob' && !patternInScope(input?.pattern)) return false;
  if (name === 'Grep' && input?.glob !== undefined && input?.glob !== null && !patternInScope(input.glob)) return false;
  return true;
}

/** Whether a conversation's project_ref_json marks an import session. */
export function isImportSessionProjectRef(value) {
  if (!value) return false;
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Boolean(parsed) && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.importer === true;
  } catch {
    return false;
  }
}

// The environment every git call of an import session runs with: only the
// variables below, as they are spelled (Windows spells some in mixed case),
// and no lazy fetch. Where to find programs, the home and config folders (so
// the user's own git config still applies), the locale, the temp folder and
// what Windows needs to start a program. Every other variable is dropped:
// GIT_DIR, GIT_INDEX_FILE, GIT_CONFIG_*, GIT_TRACE*, GIT_EXTERNAL_DIFF, PAGER
// and whatever else the agent's environment holds.
const GIT_ENV_KEYS = Object.freeze([
  'PATH', 'Path', 'HOME', 'XDG_CONFIG_HOME', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'TZ', 'TMPDIR',
  'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'PATHEXT', 'COMSPEC', 'ComSpec',
]);
const GIT_ENV_SET = Object.freeze({ GIT_NO_LAZY_FETCH: '1' });

/** The environment an import session's git runs with, taken from `env`. */
export function importGitEnv(env = {}) {
  const kept = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (typeof value === 'string' && GIT_ENV_KEYS.includes(key)) kept[key] = value;
  }
  return { ...kept, ...GIT_ENV_SET };
}

// The same in front of a shell command: `env -i` starts from nothing, and a
// variable that is not set stays unset.
const GIT_ENV_PREFIX = [
  'env', '-i',
  ...GIT_ENV_KEYS.map((key) => `\${${key}+"${key}=$${key}"}`),
  ...Object.entries(GIT_ENV_SET).map(([key, value]) => `${key}=${value}`),
];

// The config every git call of an import session runs with: no pager, no
// fsmonitor, no external diff, no hooks, no signature program, no merge
// driver, and diffs of the current folder only.
export const IMPORT_GIT_CONFIG_OVERRIDES = Object.freeze([
  '--no-pager',
  '-c', 'core.pager=cat',
  '-c', 'core.fsmonitor=false',
  '-c', 'diff.external=',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'log.showSignature=false',
  '-c', 'gpg.program=false',
  '-c', 'gpg.openpgp.program=false',
  '-c', 'gpg.ssh.program=false',
  '-c', 'gpg.x509.program=false',
  // `-m` and `--diff-merges=on` take their format from here; remerge would run the repo's merge driver.
  '-c', 'log.diffMerges=first-parent',
  // log and show diff only what lies under git's working directory, with
  // paths relative to it (--no-relative and --relative=<dir> are refused).
  '-c', 'diff.relative=true',
  // log of one file follows it only when asked (--follow, refused in a subfolder).
  '-c', 'log.follow=false',
  // Hashes long enough to name a commit back.
  '-c', 'core.abbrev=12',
  // A branch or tag whose name looks like a hash is read as that ref, with
  // no word on the objects the hash could name.
  '-c', 'core.warnAmbiguousRefs=false',
  // No transport at all: an older git's lazy fetch in a partial clone could
  // run the repo's upload-pack command even with GIT_NO_LAZY_FETCH. A
  // protocol's own setting wins over protocol.allow, so each one is set too.
  '-c', 'protocol.allow=never',
  '-c', 'protocol.file.allow=never',
  '-c', 'protocol.git.allow=never',
  '-c', 'protocol.ext.allow=never',
  '-c', 'protocol.ssh.allow=never',
  '-c', 'protocol.http.allow=never',
  '-c', 'protocol.https.allow=never',
]);

const SUBCOMMANDS = new Set([
  'log', 'show', 'rev-parse', 'rev-list', 'cat-file', 'merge-base', 'ls-files', 'grep', 'describe', 'branch', 'tag',
]);

// Long options refused for every sub-command, with any abbreviation of them
// (git's option parser takes a unique prefix) and any `=value` form.
const REFUSED_LONG = [
  'output', 'exec', 'exec-path', 'ext-diff', 'textconv', 'git-dir', 'work-tree', 'config-env',
  'show-signature', 'paginate', 'namespace', 'super-prefix', 'open-files-in-pager', 'remerge-diff',
  'pathspec-from-file', 'pathspec-file-nul',
];
// --diff-merges takes these formats only: remerge (r) runs the repo's merge driver.
const DIFF_MERGES = new Set([
  'off', 'none', 'on', 'first-parent', '1', 'separate', 'm', 'combined', 'c', 'dense-combined', 'cc',
]);
// Per sub-command: more long options refused the same way, and short option
// letters refused anywhere in a short-option cluster. Those that read a file
// named on the command line (grep -f prints a bad pattern line in full;
// ls-files -X and log/show -O read it silently), read the working tree
// (grep --no-index and --untracked, ls-files -o, -k, -d, --eol and its
// eolinfo format walk or stat the disk, links included), name the whole
// repo's files (--objects), read a file by a path git does not check here
// (log/show -L) or undo the folder's limits (--no-relative, rev-parse
// --prefix, --resolve-git-dir, which also tells whether a path exists).
const DIFF_REFUSED_LONG = ['no-relative', 'objects', 'objects-edge', 'objects-edge-aggressive'];
const SUB_REFUSED_LONG = {
  'ls-files': ['modified', 'exclude-from', 'exclude-per-directory', 'others', 'killed', 'deleted', 'eol'],
  describe: ['dirty', 'broken'],
  grep: ['file', 'no-index', 'untracked', 'no-cached'],
  log: DIFF_REFUSED_LONG,
  show: DIFF_REFUSED_LONG,
  'rev-list': DIFF_REFUSED_LONG,
  'rev-parse': ['resolve-git-dir', 'prefix'],
};
// Long options that would count as an abbreviation of a refused one but are
// their own option, spelled out: ls-files --exclude=<pattern> (not
// --exclude-from), --text (not --textconv).
const SUB_ALLOWED_LONG = {
  'ls-files': ['exclude'],
  grep: ['text'],
  log: ['text'],
  show: ['text'],
};
const SUB_REFUSED_SHORT = {
  grep: new Set(['O', 'f']),
  'ls-files': new Set(['m', 'X', 'o', 'k', 'd']),
  log: new Set(['O', 'L']),
  show: new Set(['O', 'L']),
};
// What gets `--no-textconv` (and `--no-ext-diff`, where git takes it) right
// after the sub-command. git grep has no --no-ext-diff: it never runs one.
// grep searches the index (`--cached`, which --no-cached would undo): a
// tracked folder swapped for a link out of the folder is not followed. It
// searches revisions instead only when they are named for certain
// (grepWords): git then reads no working tree at all.
const SUB_PREFIX_ARGS = {
  log: ['--no-textconv', '--no-ext-diff'],
  show: ['--no-textconv', '--no-ext-diff'],
  grep: ['--no-textconv'],
};

// Revision options of log, show and rev-list that take the next word as
// their value (git spells them out in full; it takes no abbreviation).
const REVISION_VALUE_OPTIONS = new Set([
  '-n', '--max-count', '--skip', '--max-age', '--min-age', '--since', '--after', '--until', '--before',
  '--author', '--committer', '--grep', '-S', '-G',
]);
// Where a revision only names a commit when the folder is not the repo's top:
// `git show <tree>` would list the top folder, `git cat-file -p <blob>` print
// a file from anywhere in the repo.
const PEELED_SUBS = new Set(['show', 'cat-file', 'describe']);

// git grep's options: those that take no value, and those that take the next
// word as one (or the rest of a short cluster). Any other option, an
// abbreviation included, leaves the command's words unknown.
const GREP_FLAGS_SHORT = new Set([...'viwaIrEGFPnhHlLzocpWq0123456789']);
const GREP_VALUE_SHORT = new Set(['A', 'B', 'C', 'm', 'e']);
const GREP_FLAGS_LONG = new Set([
  'cached', 'no-textconv', 'exclude-standard', 'recurse-submodules', 'invert-match', 'ignore-case', 'word-regexp',
  'text', 'recursive', 'extended-regexp', 'basic-regexp', 'fixed-strings', 'perl-regexp', 'line-number', 'column',
  'full-name', 'files-with-matches', 'name-only', 'files-without-match', 'null', 'only-matching', 'count', 'color',
  'no-color', 'break', 'heading', 'show-function', 'function-context', 'and', 'or', 'not', 'quiet', 'all-match',
]);
const GREP_VALUE_LONG = new Set(['max-depth', 'context', 'before-context', 'after-context', 'threads', 'max-count']);

/**
 * The words of a git grep command line: `{ known: true, patterns, rest }` when
 * every option before the first other word is known (git stops reading
 * options there), with the indexes of the pattern words (the `-e` values, or
 * else that first word) and where the revisions and paths start; else
 * `{ known: false }`.
 */
function grepWords(args) {
  const patterns = new Set();
  let explicit = false;
  let at = 0;
  for (; at < args.length; at += 1) {
    const word = args[at];
    // `--` ends the options: after `-e` patterns, paths follow it.
    if (word === '--') {
      if (!explicit) return { known: false };
      break;
    }
    if (!word.startsWith('-') || word === '-') break;
    if (word.startsWith('--')) {
      const name = longOptionName(word);
      if (GREP_VALUE_LONG.has(name)) {
        if (!word.includes('=')) at += 1;
        continue;
      }
      if (GREP_FLAGS_LONG.has(name) && (!word.includes('=') || name === 'color')) continue;
      return { known: false };
    }
    for (let letter = 1; letter < word.length; letter += 1) {
      const option = word[letter];
      if (GREP_VALUE_SHORT.has(option)) {
        const attached = letter + 1 < word.length;
        if (option === 'e') {
          explicit = true;
          if (!attached) patterns.add(at + 1);
        }
        if (!attached) at += 1;
        break;
      }
      if (!GREP_FLAGS_SHORT.has(option)) return { known: false };
    }
  }
  if (at > args.length) return { known: false };
  if (!explicit) {
    if (at >= args.length) return { known: false };
    patterns.add(at);
    at += 1;
  }
  return { known: true, patterns, rest: at };
}

// Never allowed anywhere in the command line, quoted or not.
const SHELL_META = /[;&|`$<>()\\!\n\r]/;
// Never allowed outside quotes (globbing, expansion, comments); `~` only at
// the start of a word, so `HEAD~1` stays a plain word.
const UNQUOTED_META = new Set(['*', '?', '[', ']', '{', '}', '#']);

/**
 * Split a command line into words: plain words, single- or double-quoted
 * plain text, no nesting. Null when the line has anything a shell would do
 * more with than split it.
 */
export function splitPlainCommand(command) {
  const text = String(command ?? '');
  if (!text.trim() || SHELL_META.test(text)) return null;
  // Control characters other than the space separator.
  if (/[\u0000-\u001f\u007f]/.test(text)) return null;
  const words = [];
  let word = null;
  let quote = '';
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = '';
      else if (ch === '"' || ch === "'") return null;
      else word += ch;
      continue;
    }
    if (ch === ' ') {
      if (word !== null) words.push(word);
      word = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      word = word ?? '';
      continue;
    }
    if (UNQUOTED_META.has(ch) || (ch === '~' && word === null)) return null;
    word = (word ?? '') + ch;
  }
  if (quote) return null;
  if (word !== null) words.push(word);
  return words;
}

// Why a line splitPlainCommand refuses is refused, when a shell character is
// the cause: one that would start or join another command, one no word may
// hold even in quotes (`!`, `\`, or any of them quoted), one that needs quotes,
// or a `~` the shell would make the home folder.
function shellRefusal(command) {
  const text = String(command ?? '');
  const at = text.search(SHELL_META);
  if (at < 0) {
    const unquoted = text.replace(/'[^']*'|"[^"]*"/g, '');
    const bare = [...unquoted].find((ch) => UNQUOTED_META.has(ch));
    if (bare) return `This import passes each word to git as it is, so \`${bare}\` needs quotes here.`;
    return /(^| )~/.test(unquoted) ? folderOnly('the home folder (`~`)') : undefined;
  }
  const found = text[at];
  const named = { '\n': 'a line break', '\r': 'a line break', '`': 'a backquote' }[found] || `\`${found}\``;
  const quoted = (text.slice(0, at).match(/'[^']*'|"[^"]*"|['"]/g) || []).some((part) => part.length === 1);
  if (quoted || found === '!' || found === '\\') return `This import passes each word to git as it is, so no word may hold ${named}, not even in quotes.`;
  return `This import runs one git command at a time, so ${named} is not available here.`;
}

// The git commands an import runs, for a refusal of any other command.
const GIT_READS = [...SUBCOMMANDS].map((sub) => (sub === 'branch' || sub === 'tag' ? `${sub} --list` : sub));
const notARead = (what) => `This import runs only git ${GIT_READS.slice(0, -1).join(', ')} and ${GIT_READS.at(-1)}, so \`${what}\` is not available here.`;

function shellQuote(word) {
  return `'${String(word).replace(/'/g, `'\\''`)}'`;
}

function longOptionName(word) {
  if (!word.startsWith('--') || word === '--') return '';
  return word.slice(2).split('=')[0];
}

// A long option that is, or abbreviates, one of `names` (git takes a unique
// prefix of any length: `git ls-files --o` is --others).
function matchesRefusedLong(name, names) {
  if (!name) return false;
  return names.some((refused) => refused.startsWith(name));
}

function isShortCluster(word) {
  return word.length > 1 && word.startsWith('-') && !word.startsWith('--');
}

const LIST_ARG_FLAGS = new Set(['--contains', '--merged', '--no-merged', '--no-contains']);
const BRANCH_FLAGS = new Set(['--list', '-l', '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', ...LIST_ARG_FLAGS]);
const TAG_FLAGS = new Set(['--list', '-l', ...LIST_ARG_FLAGS]);

// branch and tag list only: their list flags, the commit after one that takes
// it, and patterns only after --list. The commits named, or null when refused.
function checkListOnly(args, flags) {
  let listed = false;
  const commits = [];
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index];
    const [flag, value] = word.startsWith('--') ? [word.split('=')[0], word.includes('=') ? word.slice(word.indexOf('=') + 1) : null] : [word, null];
    if (flags.has(flag)) {
      if (value !== null && !LIST_ARG_FLAGS.has(flag)) return null;
      if (value !== null && value.startsWith('-')) return null;
      if (flag === '--list' || flag === '-l') listed = true;
      if (value !== null) commits.push(value);
      if (LIST_ARG_FLAGS.has(flag) && value === null && index + 1 < args.length && !args[index + 1].startsWith('-')) {
        index += 1;
        commits.push(args[index]);
      }
      continue;
    }
    if (word.startsWith('-')) return null;
    if (!listed) return null;
  }
  return commits;
}

const CAT_FILE_FLAGS = new Set(['-t', '-s', '-e', '-p']);

/**
 * Check one Bash command of an import session: exactly one read-only git
 * command. Returns `{ ok: true, command }` with the command rebuilt to run
 * with the repo's config closed off and `argv`, the same command's words
 * after `git` (to run without a shell), or `{ ok: false, reason }`.
 *
 * `where` is importToolDecision's, plus `gitPrefix`: where the session's
 * folder lies in its repo (`git rev-parse --show-prefix`). Only `''`, the
 * folder is the repo's top, lets a revision name a tree or a file object;
 * anything else (a subfolder, or not known) holds show, cat-file, describe
 * and a grep over revisions to commits, and shows only the history of the
 * commits that change the folder (folderHistory); there a revision names
 * only a full commit id, HEAD, or one of `gitRefs` (the repo's refs, from
 * `git for-each-ref --format=%(refname)` read for this command) that is a
 * branch, tag or remote branch (folderRevisionRefusal). Either way every path git
 * is given, a revision's included, must lie inside the folder, and a
 * revision's path is read from git's working directory, not from the repo's top.
 */
export function checkImportGitCommand(command, where = {}) {
  const words = splitPlainCommand(command);
  if (!words) return refuse(shellRefusal(command));
  if (words[0] !== 'git') return refuse(notARead(words[0]));
  const scope = importScope(where);
  // git runs in the CLI's working directory: it must lie inside the folder.
  if (scope && !pathInScope(scope, scope.base)) return refuse();
  const globals = [];
  let base = scope?.base;
  let index = 1;
  while (index < words.length && words[index].startsWith('-')) {
    const word = words[index];
    if (word === '--no-pager') {
      index += 1;
      continue;
    }
    if (word !== '-C') return refuse();
    const dir = words[index + 1];
    if (dir === undefined || dir === '' || dir.startsWith('-')) return refuse();
    // Each -C is relative to the one before.
    if (!scope || !pathInScope(scope, dir, base)) return refuse();
    base = path.resolve(base, dir);
    globals.push('-C', dir);
    index += 2;
  }
  const sub = words[index];
  if (sub === 'diff') return refuse(folderOnly('git diff', 'diffs come from git log -p and git show'));
  if (!SUBCOMMANDS.has(sub)) return refuse(sub && !sub.startsWith('-') ? notARead(`git ${sub}`) : undefined);
  const args = words.slice(index + 1);
  const refusedLong = [...REFUSED_LONG, ...(SUB_REFUSED_LONG[sub] || [])];
  const allowedLong = SUB_ALLOWED_LONG[sub] || [];
  const refusedShort = SUB_REFUSED_SHORT[sub] || null;
  for (const [at, word] of args.entries()) {
    if (word === '-c') return refuse();
    // No path climbing out of the folder: not as a pathspec (`../x`) nor in a
    // revision's path (`HEAD:../x`, `:../x`), which resolve against the CLI's folder.
    if (GIT_DOT_DOT_SEGMENT.test(word)) return refuse(folderOnly(`a path out of it (\`${word}\`)`));
    const name = longOptionName(word);
    if (!allowedLong.includes(name) && matchesRefusedLong(name, refusedLong)) return refuse();
    // --relative=<dir> would diff another folder than git's working directory.
    if (matchesRefusedLong(name, ['relative']) && word.includes('=')) return refuse();
    if (matchesRefusedLong(name, ['diff-merges'])) {
      const format = word.includes('=') ? word.slice(word.indexOf('=') + 1) : args[at + 1];
      if (!DIFF_MERGES.has(format)) return refuse();
    }
    const letters = refusedShort && isShortCluster(word) ? [...word.slice(1)].filter((letter) => refusedShort.has(letter)) : [];
    if (letters.includes('L')) return refuse(folderOnly('`-L`', 'git log -p -- <file> shows how a file changed'));
    if (letters.length) return refuse();
    if (sub === 'ls-files' && /eolinfo/i.test(word)) return refuse();
  }
  if (sub === 'cat-file') {
    if (args.length !== 2 || !CAT_FILE_FLAGS.has(args[0]) || !args[1] || args[1].startsWith('-')) return refuse();
  }
  const strict = where?.gitPrefix !== '';
  const refs = strict && Array.isArray(where?.gitRefs) ? new Set(where.gitRefs) : null;
  if (sub === 'branch' || sub === 'tag') {
    const commits = checkListOnly(args, sub === 'branch' ? BRANCH_FLAGS : TAG_FLAGS);
    if (!commits) return refuse();
    // A commit only: no file or folder in it.
    const why = strict && commits.map((commit) => (revisionPathSplit(commit) >= 0 ? folderOnly(`\`${commit}\``, namesTaken(refs))
      : folderRevisionRefusal(commit, refs))).find(Boolean);
    if (why) return refuse(why);
  }
  const { roles, peel, revisionsOnly, unknown } = wordRoles(sub, args);
  const inScope = (value) => pathInScope(scope, value, base);
  let checkedArgs = [];
  for (const [at, word] of args.entries()) {
    const role = roles[at];
    if (role === 'option' || role === 'pattern' || role === 'list') {
      checkedArgs.push(word);
      continue;
    }
    // Every path-shaped word needs the folder to check it against.
    if (!scope) return refuse();
    let checked = word;
    if (role === 'path') {
      const target = pathspecTarget(word);
      if (target === null) return refuse();
      if (!inScope(target)) return refuse(folderOnly(`a path out of it (\`${word}\`)`));
    }
    if (role === 'rev') {
      const why = strict && folderRevisionRefusal(word, refs);
      if (why) return refuse(why);
      checked = revisionWord(word, { peel: strict && peel, strict }, inScope);
      if (checked === null) return refuse(strict ? folderOnly(`a path out of it (\`${word}\`)`) : undefined);
    }
    // As a file name too: git takes a word that names no revision for one.
    if (!inScope(checked)) return refuse(folderOnly(`a path out of it (\`${word}\`)`));
    checkedArgs.push(checked);
  }
  if (strict) {
    checkedArgs = folderHistory(sub, args, roles, checkedArgs, unknown);
    if (typeof checkedArgs === 'string') return refuse(checkedArgs);
  }
  const forced = [...(SUB_PREFIX_ARGS[sub] || []), ...(sub === 'grep' && !revisionsOnly ? ['--cached'] : [])];
  const rebuilt = [
    ...GIT_ENV_PREFIX,
    'git',
    ...IMPORT_GIT_CONFIG_OVERRIDES,
    ...globals.map((word, at) => (at % 2 ? shellQuote(word) : word)),
    sub,
    ...forced,
    ...checkedArgs.map(shellQuote),
  ];
  return { ok: true, command: rebuilt.join(' '), argv: [...IMPORT_GIT_CONFIG_OVERRIDES, ...globals, sub, ...forced, ...checkedArgs] };
}

// Pathspec magic that reaches the repo's top (`:/x`, `:!/x`, `:(top)x`) and
// the long form altogether; as a revision, `:/text` searches every commit.
function topPathspecMagic(word) {
  if (!word.startsWith(':')) return false;
  return word.startsWith(':(') || /^:[!^]*\//.test(word);
}

// The path a pathspec names, as git reads it, or null when refused. A word
// starting with `:` carries magic (`::/abs` is an absolute path after an
// empty magic): only an exclusion, `:^` or `:!` directly before a relative
// path, passes.
function pathspecTarget(word) {
  if (!word.startsWith(':')) return word;
  if (!/^:[!^][^:!^/\\(]/.test(word)) return null;
  const target = word.slice(2);
  return /^[A-Za-z]:/.test(target) ? null : target;
}

// Where git splits `<rev>:<path>`: at the first `:` outside `{…}`
// (`HEAD@{10:00}:x`); -1 when there is none.
function revisionPathSplit(word) {
  let depth = 0;
  for (let at = 0; at < word.length; at += 1) {
    if (word[at] === '{') depth += 1;
    else if (word[at] === '}' && depth) depth -= 1;
    else if (word[at] === ':' && !depth) return at;
  }
  return -1;
}

/**
 * A word git may read as a revision, as it is passed on: a path in it
 * (`<rev>:<path>`, `:<path>`, `:<n>:<path>`) gets `./`, so git reads it from
 * its working directory rather than the repo's top, and must lie inside the
 * folder; `strict` names the commit of `<rev>:` (`<rev>^{commit}:`) and
 * `peel` that of a plain revision. Null when the word is refused: top magic,
 * a path that is absolute or drive-lettered, or a word that is no revision
 * (a space in its revision, or before its path).
 */
function revisionWord(word, { peel, strict }, inScope) {
  if (topPathspecMagic(word)) return null;
  const split = revisionPathSplit(word);
  if (split < 0) return peel ? `${word}^{commit}` : word;
  const stage = /^:[0-3]:/.exec(word);
  const head = stage ? stage[0] : word.slice(0, split + 1);
  const rest = word.slice(head.length);
  if (/\s/.test(head.replace(/\{[^}]*\}/g, '')) || /^\s/.test(rest)) return null;
  // Absolute, drive-lettered, or magic should git fall back to a pathspec (`::/abs`).
  if (/^([\\/:!^(]|[A-Za-z]:)/.test(rest)) return null;
  const relative = rest.startsWith('./') ? rest : `./${rest}`;
  if (!inScope(relative)) return null;
  if (head === ':' || stage || !strict) return `${head}${relative}`;
  return `${head.slice(0, -1)}^{commit}:${relative}`;
}

// The revision options of log, show and rev-list whose value is the next
// word; describe's take any unique prefix (parse-options).
const DESCRIBE_VALUE_LONG = ['match', 'exclude', 'candidates'];
const REVISION_SUBS = new Set(['log', 'show', 'rev-list']);

function takesNextWord(sub, word) {
  if (word.includes('=') || !word.startsWith('-')) return false;
  if (REVISION_SUBS.has(sub)) return REVISION_VALUE_OPTIONS.has(word) || matchesRefusedLong(longOptionName(word), ['diff-merges']);
  if (sub === 'describe') return matchesRefusedLong(longOptionName(word), DESCRIBE_VALUE_LONG);
  return false;
}

/**
 * What each word of a sub-command's arguments is: `option` (an option or a
 * value git takes for a number), `value` (another option's value: checked as
 * a path, nothing more), `rev` (a revision, or a path git may take it for),
 * `path` (a pathspec), `pattern` (a grep pattern) or `list` (branch and tag).
 * `peel`: a plain revision should name a commit when the folder is no repo
 * top. `revisionsOnly`: a grep that names its revisions for certain (then it
 * reads no index nor working tree, and gets no `--cached`).
 */
function wordRoles(sub, args) {
  if (sub === 'branch' || sub === 'tag') return { roles: args.map(() => 'list'), peel: false, revisionsOnly: false };
  const roles = [];
  const paths = (from) => {
    for (let at = from; at < args.length; at += 1) roles[at] = 'path';
  };
  if (sub === 'grep') {
    const parsed = grepWords(args);
    if (!parsed.known) {
      const dashdash = args.indexOf('--');
      for (const [at, word] of args.entries()) roles[at] = word.startsWith('-') ? 'option' : 'rev';
      if (dashdash >= 0) paths(dashdash + 1);
      return { roles, peel: false, revisionsOnly: false, unknown: true };
    }
    const dashdash = args.indexOf('--', parsed.rest);
    const end = dashdash >= 0 ? dashdash : args.length;
    for (let at = 0; at < args.length; at += 1) {
      if (parsed.patterns.has(at)) roles[at] = 'pattern';
      else if (at < parsed.rest || at === dashdash) roles[at] = 'option';
      else roles[at] = at < end ? 'rev' : 'path';
    }
    const revisionsOnly = dashdash > parsed.rest;
    return { roles, peel: revisionsOnly, revisionsOnly };
  }
  const pathsOnly = sub === 'ls-files';
  for (let at = 0; at < args.length; at += 1) {
    const word = args[at];
    if (word === '--') {
      roles[at] = 'option';
      paths(at + 1);
      break;
    }
    if (!word.startsWith('-')) {
      roles[at] = pathsOnly ? 'path' : 'rev';
      continue;
    }
    roles[at] = 'option';
    if (takesNextWord(sub, word) && at + 1 < args.length) {
      roles[at + 1] = 'value';
      at += 1;
    }
  }
  return { roles, peel: PEELED_SUBS.has(sub), revisionsOnly: false };
}

// When the folder is a subfolder of its repo (or that is not known), git
// shows only the commits that change the folder: their messages, authors and
// diffs, nothing of a commit that changes other folders only. Only the
// options below pass, exactly as spelled (`--name=value` for those listed
// with a value); everything else is refused. None of them shows a commit
// that does not change the folder (--no-walk, --boundary, -g, --sparse,
// --simplify-by-decoration, --full-history, and the merges -m, -c, --cc and
// --diff-merges show against each parent), a parent's hash (--parents,
// --header, the built-in formats but oneline), notes, the whole repo's tree,
// a commit by its message, or a renamed file's path outside the folder
// (--follow). A format takes only the placeholders in FORMAT_PLACEHOLDERS.
const DIFF_FLAGS = [
  '-p', '-u', '--patch', '-s', '--no-patch', '--stat', '--shortstat', '--numstat', '--name-only', '--name-status',
  '--summary', '--raw', '--compact-summary', '--oneline', '--abbrev-commit', '--no-abbrev-commit', '--decorate',
  '--no-decorate', '--source', '--color', '--no-color', '-w', '--ignore-all-space', '-b', '--ignore-space-change',
  '--ignore-blank-lines', '-a', '--text', '-M', '--find-renames', '-C', '--find-copies', '--find-copies-harder',
  '--no-renames', '-z', '--full-index', '--minimal', '--patience', '--histogram', '--word-diff',
  '--use-mailmap', '--no-use-mailmap', '--mailmap', '--no-mailmap', '--diff-merges=off', '--no-diff-merges', '--',
];
const DIFF_VALUED = [
  '--format', '--pretty', '--date', '--decorate', '--abbrev', '--diff-filter', '--unified', '--stat', '--color',
  '--find-renames', '--find-copies', '--word-diff',
];
const WALK_FLAGS = [
  '--all', '--branches', '--tags', '--remotes', '--reverse', '--date-order', '--topo-order', '--author-date-order',
  '--first-parent', '--no-merges', '--merges', '--dense', '--not', '--graph', '-i',
  '--regexp-ignore-case', '-E', '--extended-regexp', '-F', '--fixed-strings', '--basic-regexp', '--all-match',
  '--invert-grep', '--pickaxe-regex', '--count', '--timestamp',
  ...[...REVISION_VALUE_OPTIONS],
];
const WALK_VALUED = [
  '--max-count', '--skip', '--since', '--after', '--until', '--before', '--max-age', '--min-age', '--author',
  '--committer', '--grep', '--branches', '--tags', '--remotes', '--glob', '--exclude', '--min-parents', '--max-parents',
];
const option = (flags, valued, short = null) => ({ flags: new Set(flags), valued: new Set(valued), short });
const HISTORY_OPTIONS = option([...DIFF_FLAGS, ...WALK_FLAGS], [...DIFF_VALUED, ...WALK_VALUED], /^-(\d+|n\d+|U\d+|[MC]\d+%?|[SG].+)$/);
const FOLDER_OPTIONS = {
  log: HISTORY_OPTIONS,
  'rev-list': HISTORY_OPTIONS,
  show: option(DIFF_FLAGS, DIFF_VALUED, /^-(U\d+|[MC]\d+%?)$/),
  'rev-parse': option([
    '--verify', '-q', '--quiet', '--short', '--abbrev-ref', '--symbolic-full-name', '--symbolic',
    '--is-inside-work-tree', '--is-inside-git-dir', '--is-bare-repository', '--is-shallow-repository', '--',
  ], ['--short', '--abbrev-ref']),
  'ls-files': option([
    '--cached', '-s', '--stage', '-u', '--unmerged', '-z', '-t', '-v', '-f', '--full-name', '--error-unmatch',
    '--exclude-standard', '-i', '--ignored', '--deduplicate', '--abbrev', '-x', '--exclude', '--',
  ], ['--exclude', '--abbrev', '--format']),
  'merge-base': option(['--is-ancestor'], []),
};
// The one built-in format without a parent's hash, notes or a tree: the
// others name them, and an alias from the repo's config could stand for anything.
const FORMAT_PRESETS = new Set(['oneline']);
// What a format string may print: the commit's hash, its message, its author
// and author dates, the branch and tag names on it, a new line and `%`. No
// modifier (`%+x`, `%-x`, `% x`), width, colour or other placeholder.
const FORMAT_PLACEHOLDERS = new Set([
  'H', 'h', 's', 'f', 'b', 'B', 'an', 'aN', 'ae', 'aE', 'al', 'aL', 'ad', 'aD', 'ar', 'at', 'ai', 'aI', 'as', 'ah', 'd', 'D', 'n', '%',
]);
const FORMAT_TAKES = 'a format takes %H, %h, %s, %f, %b, %B, %an, %aN, %ae, %aE, %al, %aL, %ad, %aD, %ar, %at, %ai, %aI, %as, %ah, '
  + '%d, %D, %n and %%, with nothing between the % and its letters';
// What log and show print when no format is asked for: the medium format,
// without its Merge: line and notes.
const FOLDER_DEFAULT_FORMAT = '--format=commit %H%nAuthor: %aN <%aE>%nDate:   %ad%n%n%w(0,4,4)%B';
// rev-parse names refs and full ids only: no walk to an ancestor (`HEAD~3`),
// no reflog, no range's merge base.
const FOLDER_REV_NAME = /^(?!.*\.\.)[\w/.-]+(\^\{commit\})?$/;
// Where log and rev-list walk from every ref: never the stash, whose message
// names the commit it was made on.
const EVERY_REF = /^--(all|branches|remotes)(=|$)|^--glob=/;
// What a revision is built from in a subfolder: a full commit id, HEAD, or
// a branch, tag or remote branch the repo has, each followed only by `~N`,
// `^N` or `^{commit}`; one range (`A..B`, `A...B`, an empty end is HEAD) or
// a leading `^`. git reads anything else as a short or describe hash
// (`x-g0dc6`), a reflog entry, a message search or the index, any of which
// names a commit outside the folder, or lists the ones a short hash could be.
const FULL_ID = /^([0-9a-f]{40}|[0-9a-f]{64})$/i;
const REVISION_END = /^([^~^]+)((?:~\d*|\^\d*|\^\{commit\})*)$/;
// The refs git tries for a name, in its order; the first it has wins.
const REF_RULES = ['%s', 'refs/%s', 'refs/tags/%s', 'refs/heads/%s', 'refs/remotes/%s', 'refs/remotes/%s/HEAD'];
const NAMED_REF = /^refs\/(heads|tags|remotes)\//;
// What a revision may name, by whether the repo's refs are known.
const namesTaken = (refs) => (refs ? 'only full commit ids, HEAD and branch or tag names can be named here, with files after --'
  : 'only a full commit id or HEAD can be named here (with ~N, ^N or a range), with files after --');

// Whether git takes `name` for a branch, tag or remote branch of `refs` (the
// repo's, from for-each-ref). A name in capitals only (`ORIG_HEAD`) may be a
// file in the git folder first, which no list shows: it takes its `refs/` form.
function namesRef(name, refs) {
  if (!refs || (/^[A-Z_]+$/.test(name) && name !== 'HEAD')) return false;
  const ref = REF_RULES.map((rule) => rule.replace('%s', name)).find((candidate) => refs.has(candidate));
  return Boolean(ref && NAMED_REF.test(ref));
}

// Why a revision is refused in a subfolder, or null. `refs`: a Set of the
// repo's refs, or null when not known (then only HEAD and full ids pass).
function folderRevisionRefusal(word, refs) {
  const split = revisionPathSplit(word);
  const revision = split < 0 ? word : word.slice(0, split);
  const ends = revision.split(/\.\.\.?/);
  const refused = folderOnly(`\`${word}\``, namesTaken(refs));
  if (ends.length === 1) ends[0] = revision.replace(/^\^/, '');
  if (ends.length > 2 || ends.every((end) => end === '')) return refused;
  for (const end of ends) {
    if (end === '') continue;
    const base = REVISION_END.exec(end)?.[1];
    if (['stash', 'refs/stash'].includes(base?.toLowerCase())) return folderOnly('the stash');
    if (!base || !(base === 'HEAD' || FULL_ID.test(base) || namesRef(base, refs))) return refused;
  }
  return null;
}

function formatRefusal(value) {
  const body = value.replace(/^t?format:/, '');
  if (body === value && !value.includes('%')) {
    return FORMAT_PRESETS.has(value) ? null : folderOnly(`the format \`${value}\``, 'of the named formats only oneline is');
  }
  for (let at = body.indexOf('%'); at >= 0; at = body.indexOf('%', at)) {
    const code = body.slice(at + 1, body[at + 1] === 'a' ? at + 3 : at + 2);
    if (!FORMAT_PLACEHOLDERS.has(code)) return folderOnly(`\`${body.slice(at, at + 3)}\` in a format`, FORMAT_TAKES);
    at += 1 + code.length;
  }
  return null;
}

function folderOptionRefusal(word, options) {
  if (options.flags.has(word) || options.short?.test(word)) return null;
  const eq = word.indexOf('=');
  const name = eq < 0 ? word : word.slice(0, eq);
  if (eq < 0 || !options.valued.has(name)) return folderOnly(`\`${word}\``);
  return name === '--format' || name === '--pretty' ? formatRefusal(word.slice(eq + 1)) : null;
}

/**
 * The checked words of a command in a subfolder import, held to the
 * folder's history, or why it is refused. log, rev-list and show get a
 * pathspec (`-- .` unless one names a path), so git shows only commits that
 * change the folder; show takes each commit alone (`<rev>^{commit}^!`) for
 * that. describe and `branch -v` print what no pathspec limits: refused.
 */
function folderHistory(sub, args, roles, checked, unknown) {
  if (sub === 'describe') return folderOnly('git describe');
  if (sub === 'grep' && unknown) {
    return `${FOLDER_ONLY} git grep needs each of its options spelled out in full, with its value, and -- after the commits it searches.`;
  }
  if (sub === 'branch') {
    const verbose = args.find((word) => ['-v', '-vv', '--verbose'].includes(word));
    return verbose ? folderOnly(`\`git branch ${verbose}\``) : checked;
  }
  const options = FOLDER_OPTIONS[sub];
  const given = args.filter((word, at) => roles[at] === 'option');
  const why = options && given.map((word) => folderOptionRefusal(word, options)).find(Boolean);
  if (why) return why;
  const revs = roles.flatMap((role, at) => (role === 'rev' ? [at] : []));
  if (sub === 'rev-parse') {
    const walk = revs.find((at) => !FOLDER_REV_NAME.test(args[at]));
    return walk === undefined ? checked : folderOnly(`\`${args[walk]}\``, 'git rev-parse takes a branch, a tag or a full commit id');
  }
  if (sub === 'merge-base') {
    return args.length === 3 && args[0] === '--is-ancestor' ? checked : `${FOLDER_ONLY} git merge-base takes only --is-ancestor and two commits here.`;
  }
  // A commit's type or presence only; its content (or size) for a file or folder in it.
  if (sub === 'cat-file') {
    return ['-t', '-e'].includes(args[0]) || revisionPathSplit(args[1]) >= 0 ? checked
      : `${FOLDER_ONLY} git cat-file shows a commit's type (-t) or presence (-e) here, or a file or folder in it (HEAD:src/app.js).`;
  }
  if (!REVISION_SUBS.has(sub)) return checked;
  const dashdash = roles.findIndex((role, at) => role === 'option' && args[at] === '--');
  let words = [...checked];
  if (sub === 'show') {
    // A file or folder in a commit (`HEAD:./x`) is read as it is, but not next to a commit.
    const reads = revs.filter((at) => revisionPathSplit(checked[at]) >= 0);
    if (reads.length) {
      return reads.length === revs.length && dashdash < 0 ? checked
        : `${FOLDER_ONLY} git show takes a file or folder in a commit (HEAD:src/app.js) alone here, without a commit or -- beside it.`;
    }
    words = words.map((word, at) => (roles[at] === 'rev' && !word.includes('..') && !word.startsWith('^') ? `${word}^!` : word));
    if (!revs.length) words.splice(dashdash < 0 ? words.length : dashdash, 0, 'HEAD^{commit}^!');
  } else {
    // Before each walk from every ref (git takes an exclusion for the next one only).
    words = words.flatMap((word, at) => (roles[at] === 'option' && EVERY_REF.test(word) ? ['--exclude=refs/stash', word] : [word]));
  }
  if (sub !== 'rev-list' && !given.some((word) => /^--(format|pretty)=|^--oneline$/.test(word))) {
    words.unshift(FOLDER_DEFAULT_FORMAT);
  }
  if (dashdash < 0) return [...words, '--', '.'];
  // Only exclusions (`:^x`) would leave git the whole repo minus them.
  const paths = words.slice(words.length - (args.length - dashdash) + 1);
  return paths.some((word) => !word.startsWith(':')) ? words : [...words, '.'];
}

/**
 * A Claude-family tool call in an import session: `{ allow: true }`,
 * `{ allow: true, updatedInput }` (Bash, rewritten), or `{ allow: false, reason }`.
 * `where`: `root`, the folder the CLI was spawned in; `cwd`, the CLI's
 * working directory if it reports one; `realpath`, a sync realpath;
 * `gitPrefix`, where `root` lies in its git repo, and `gitRefs`, its refs
 * (checkImportGitCommand). Read, LS, Glob and Grep reach only into `root`; without one they are denied.
 */
export function importToolDecision(toolName, input, where = {}) {
  const name = String(toolName || '').trim();
  if (ALLOWED_TOOLS.has(name)) return { allow: true };
  if (name === IMPORT_RELAY_TOOL_NAME) return IMPORT_RELAY_ACTIONS.includes(String(input?.action || '').trim()) ? { allow: true } : deny();
  if (PATH_TOOLS.has(name)) return readToolInScope(name, input, importScope(where)) ? { allow: true } : deny();
  if (name === 'Bash') {
    const checked = checkImportGitCommand(input?.command, where);
    if (!checked.ok) return { allow: false, reason: checked.reason };
    return { allow: true, updatedInput: { ...(input || {}), command: checked.command } };
  }
  return deny();
}

/**
 * The Copilot runtime's permission decision in an import session: reads
 * inside the session's folder are approved, everything else (the shell
 * included: the runtime classifies shell commands itself, and they cannot be
 * rewritten here) is rejected. A read request names `path` and, on newer
 * runtimes, the runtime's own `resolvedPath`: each one given must lie inside
 * `where.root`; one with no path is rejected.
 */
export function importCopilotPermissionDecision(request, where = {}) {
  const reject = { kind: 'reject', feedback: IMPORT_SESSION_REASON };
  const kind = String(request?.kind || '').trim().toLowerCase();
  if (kind !== 'read') return reject;
  const scope = importScope(where);
  const paths = [request.path, request.resolvedPath].filter((value) => value !== undefined && value !== null);
  if (typeof request.path !== 'string' || !paths.every((value) => pathInScope(scope, value))) return reject;
  return { kind: 'approve-once' };
}
