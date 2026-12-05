import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  IMPORT_RELAY_ACTIONS,
  IMPORT_RELAY_TOOL_NAME,
  IMPORT_SESSION_REASON,
  checkImportGitCommand,
  importCopilotPermissionDecision,
  importGitEnv,
  importToolDecision,
  isImportSessionProjectRef,
} from './import-session-guard.mjs';
import { REMOTE_RELAY_TOOL_DESCRIPTION } from './remote-relay-contract.mjs';

test('the import session denies every tool that writes, runs or reaches out', () => {
  for (const tool of [
    'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'ExitPlanMode', 'mcp__other__do_thing', 'mcp__relay__preview',
    'Agent', 'Task', 'WebFetch', 'WebSearch', 'Skill', 'BashOutput', 'KillShell', 'SomeNewTool', '',
  ]) {
    assert.deepEqual(importToolDecision(tool, { file_path: '/home/dev/x' }), { allow: false, reason: IMPORT_SESSION_REASON }, tool);
  }
});

// Every path exists and is its own real path. The folder is its repo's top.
const ORCHARD = { root: '/home/dev/orchard', realpath: (target) => target, gitPrefix: '' };
// The same folder as a subfolder of its repo (or where that is not known).
// The refs a repo has, as for-each-ref lists them: in a subfolder a revision names only these.
const REFS = ['refs/heads/main', 'refs/heads/side', 'refs/heads/WIP', 'refs/tags/v-side', 'refs/tags/v0.1', 'refs/tags/v1', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/stash', 'refs/notes/commits'];
const ORCHARD_SUB = { ...ORCHARD, gitPrefix: 'orchard/', gitRefs: REFS };
const ORCHARD_UNKNOWN = { ...ORCHARD, gitPrefix: null, gitRefs: REFS };

// The reasons that name what is refused and why.
const notARead = (what) => 'This import runs only git log, show, rev-parse, rev-list, cat-file, merge-base, ls-files, grep, describe, '
  + `branch --list and tag --list, so \`${what}\` is not available here.`;
const plainWord = (named) => `This import passes each word to git as it is, so no word may hold ${named}, not even in quotes.`;

// Refused: with the general reason, or with one that names what is not available.
function assertRefused(checked, label) {
  assert.equal(checked.ok, false, label);
  assert.ok(checked.reason === IMPORT_SESSION_REASON || /^This import (reads only its folder|runs one git command|runs only git|passes each word)/.test(checked.reason), `${label}: ${checked.reason}`);
}

test('the import session allows the reading tools and its project actions of relay_tool as they are', () => {
  for (const tool of ['TodoWrite', 'ToolSearch', 'AskUserQuestion']) {
    assert.deepEqual(importToolDecision(tool, {}), { allow: true }, tool);
  }
  for (const action of IMPORT_RELAY_ACTIONS) {
    assert.deepEqual(importToolDecision(IMPORT_RELAY_TOOL_NAME, { action, relay: 'this' }), { allow: true }, action);
  }
  for (const tool of ['Glob', 'Grep', 'LS']) {
    assert.deepEqual(importToolDecision(tool, { pattern: '**/*.md' }, ORCHARD), { allow: true }, tool);
  }
  assert.deepEqual(importToolDecision('Read', { file_path: '/home/dev/orchard/a.txt' }, ORCHARD), { allow: true });
  assert.equal(IMPORT_RELAY_TOOL_NAME, 'mcp__relay__relay_tool');
});

test('every other relay_tool action is denied to an import session', () => {
  const denied = { allow: false, reason: IMPORT_SESSION_REASON };
  for (const action of ['create_session', 'send', 'update_session', 'archive', 'schedule', 'subscribe', 'ask', 'answer_question', 'relay_info', '', undefined]) {
    assert.deepEqual(importToolDecision(IMPORT_RELAY_TOOL_NAME, { action, relay: 'this' }), denied, String(action));
  }
  assert.deepEqual(importToolDecision(IMPORT_RELAY_TOOL_NAME, null), denied);
  assert.deepEqual(IMPORT_RELAY_ACTIONS, ['list_relays', 'list_projects', 'read_project', 'next_slice', 'update_project', 'update_slice']);
});

test('the relay_tool description names exactly the relay_tool actions an import session gets', () => {
  const start = REMOTE_RELAY_TOOL_DESCRIPTION.indexOf('An import session runs in agent mode');
  assert.ok(start >= 0, 'the description says how an import session runs');
  const end = REMOTE_RELAY_TOOL_DESCRIPTION.indexOf('PROJECT_IMPORT_ONLY', start);
  assert.ok(end > start, 'and what it is refused with');
  const named = REMOTE_RELAY_TOOL_DESCRIPTION.slice(start, end).match(/\b[a-z]+(?:_[a-z]+)+\b/g).filter((word) => word !== 'relay_tool');
  assert.deepEqual([...new Set(named)].sort(), [...IMPORT_RELAY_ACTIONS].sort());
  assert.match(REMOTE_RELAY_TOOL_DESCRIPTION.slice(end), /^PROJECT_IMPORT_ONLY\b[^]*?409 PROJECT_IMPORT_NOT_PROPOSED/);
});

test('the reading tools reach only into the session folder', () => {
  const denied = { allow: false, reason: IMPORT_SESSION_REASON };
  const allowed = [
    ['Read', { file_path: '/home/dev/orchard/src/a.js' }],
    ['Read', { file_path: 'src/a.js' }],
    ['Read', { file_path: '/home/dev/orchard' }],
    ['LS', { path: '/home/dev/orchard/src' }],
    ['Glob', { pattern: 'src/**/*.{js,ts}', path: 'src' }],
    ['Grep', { pattern: 'needle', path: '/home/dev/orchard', glob: '*.md' }],
    ['Grep', { pattern: 'needle' }],
    ['Read', { file_path: 'notes..txt' }],
  ];
  for (const [tool, input] of allowed) assert.deepEqual(importToolDecision(tool, input, ORCHARD), { allow: true }, JSON.stringify(input));
  const refused = [
    ['Read', { file_path: '/home/dev/.ssh/id_ed25519' }],
    ['Read', { file_path: '/home/dev/orchard-other/a.txt' }],
    ['Read', { file_path: '../a.txt' }],
    ['Read', { file_path: '/home/dev/orchard/src/../../a.txt' }],
    ['Read', { file_path: '~/a.txt' }],
    ['Read', { file_path: 'a\0b' }],
    ['Read', {}],
    ['LS', { path: '/etc' }],
    ['LS', { path: '..' }],
    ['Glob', { pattern: '/etc/*' }],
    ['Glob', { pattern: '../**/*' }],
    ['Glob', { pattern: 'src/../../*' }],
    ['Glob', { pattern: '{src,..}/*' }],
    ['Glob', { pattern: '{src,/etc}/*' }],
    ['Glob', { pattern: '~/*' }],
    ['Glob', {}],
    ['Glob', { pattern: '*', path: '/home/dev' }],
    ['Grep', { pattern: 'x', path: '/home/dev' }],
    ['Grep', { pattern: 'x', path: '../' }],
    ['Grep', { pattern: 'x', glob: '../*.env' }],
    ['Grep', { pattern: 'x', glob: '/etc/*' }],
  ];
  for (const [tool, input] of refused) assert.deepEqual(importToolDecision(tool, input, ORCHARD), denied, JSON.stringify(input));
  // A reported working directory resolves relative paths, never widens the root.
  assert.deepEqual(importToolDecision('Read', { file_path: 'a.txt' }, { ...ORCHARD, cwd: '/home/dev/orchard/src' }), { allow: true });
  assert.deepEqual(importToolDecision('Read', { file_path: 'a.txt' }, { ...ORCHARD, cwd: '/home/dev' }), denied);
  assert.deepEqual(importToolDecision('Grep', { pattern: 'x' }, { ...ORCHARD, cwd: '/home/dev' }), denied);
  // No root, or one that does not resolve: nothing is read.
  const gone = () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); };
  for (const where of [{}, { root: '' }, { root: '/home/dev/orchard' }, { root: '/home/dev/orchard', realpath: gone }]) {
    assert.deepEqual(importToolDecision('Read', { file_path: '/home/dev/orchard/a.txt' }, where), denied, JSON.stringify(where));
  }
});

// A folder link: a junction on Windows (no privilege needed), a symlink elsewhere.
const WIN32 = process.platform === 'win32'; // host-platform: a real folder link on this host's filesystem
const linkDir = (target, link) => fs.symlinkSync(target, link, WIN32 ? 'junction' : 'dir');

test('symlinks are followed before the folder check', (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'import-scope-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'orchard');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'x');
  fs.mkdirSync(path.join(base, 'outside'));
  fs.writeFileSync(path.join(base, 'outside', 'secret.txt'), 'x');
  linkDir(path.join(base, 'outside'), path.join(root, 'out-dir'));
  // A file link needs a privilege on Windows: there the out-dir junction stands for it.
  if (!WIN32) fs.symlinkSync(path.join(base, 'outside', 'secret.txt'), path.join(root, 'out-file'));
  linkDir(path.join(root, 'src'), path.join(root, 'in-dir'));
  // The root itself reached through a link.
  linkDir(root, path.join(base, 'orchard-link'));
  const where = { root: path.join(base, 'orchard-link'), realpath: fs.realpathSync.native };
  const denied = { allow: false, reason: IMPORT_SESSION_REASON };
  assert.deepEqual(importToolDecision('Read', { file_path: path.join(root, 'src', 'a.js') }, where), { allow: true });
  assert.deepEqual(importToolDecision('Read', { file_path: 'in-dir/a.js' }, where), { allow: true });
  assert.deepEqual(importToolDecision('Read', { file_path: 'src/not-yet/b.js' }, where), { allow: true }, 'a missing path inside');
  if (!WIN32) assert.deepEqual(importToolDecision('Read', { file_path: 'out-file' }, where), denied);
  assert.deepEqual(importToolDecision('Read', { file_path: 'out-dir/secret.txt' }, where), denied);
  assert.deepEqual(importToolDecision('Read', { file_path: 'out-dir/missing/c.txt' }, where), denied, 'a missing path under an outside link');
  assert.deepEqual(importToolDecision('Grep', { pattern: 'x', path: 'out-dir' }, where), denied);
  assert.deepEqual(importToolDecision('Glob', { pattern: '*', path: 'out-dir' }, where), denied);
  assert.deepEqual(importToolDecision('Bash', { command: 'git -C out-dir log -1' }, where), denied);
  assert.equal(importToolDecision('Bash', { command: 'git -C in-dir log -1' }, where).allow, true);
});

test('git -C stays inside the session folder', () => {
  const denied = { allow: false, reason: IMPORT_SESSION_REASON };
  for (const command of ['git -C .. log', 'git -C /home/dev log', 'git -C src -C ../.. log', 'git -C "~" log', 'git -C /etc log']) {
    assert.deepEqual(importToolDecision('Bash', { command }, ORCHARD), denied, command);
  }
  assert.deepEqual(checkImportGitCommand('git -C /home/dev/orchard log'), { ok: false, reason: IMPORT_SESSION_REASON }, 'no root: no -C');
  for (const command of ['git -C src log -1', 'git -C /home/dev/orchard -C src log -1', 'git log -1']) {
    assert.equal(importToolDecision('Bash', { command }, ORCHARD).allow, true, command);
  }
});

test('Bash runs only a checked git command, rewritten', () => {
  const allowed = importToolDecision('Bash', { command: 'git log --oneline -5', description: 'history' });
  assert.equal(allowed.allow, true);
  assert.equal(allowed.updatedInput.description, 'history');
  assert.match(allowed.updatedInput.command, /^env -i .* git --no-pager -c core\.pager=cat .* log --no-textconv --no-ext-diff '--oneline' '-5' '--' '\.'$/);
  assert.deepEqual(importToolDecision('Bash', { command: 'rm -rf x' }), { allow: false, reason: notARead('rm') });
  assert.deepEqual(importToolDecision('Bash', {}), { allow: false, reason: IMPORT_SESSION_REASON });
});

test('the git check refuses anything but one read-only git command', () => {
  for (const command of [
    'git branch -D x',
    'git branch topic',
    'git tag v1',
    'git tag -a -m note v1',
    'git tag -v v1',
    'git -c core.pager=sh log',
    'git -ccore.pager=sh log',
    'git log -c',
    'git log > f',
    'git log; rm -rf x',
    'git log -1; id',
    'git log -1;id',
    'git log && id',
    'git log | sh',
    'git log $(id)',
    'git log `id`',
    'git log "$HOME"',
    'rm -rf x',
    'ls log',
    'xargs show',
    'env git log',
    '/usr/bin/git log',
    'git grep -O x',
    'git grep -Oless x',
    'git grep -nO x',
    'git grep --open-files-in-pager x',
    'git grep --open-files-in-pager=less x',
    'git grep --open x',
    'git cat-file --textconv HEAD:f',
    'git cat-file --filters HEAD:f',
    'git cat-file -p',
    'git cat-file --batch',
    'git show --ext-diff',
    'git show --ext',
    'git log --textconv',
    'git log --output=/tmp/x',
    'git log --outp=/tmp/x',
    'git log --show-signature',
    'git --git-dir=/tmp/x log',
    'git --work-tree=/tmp/x log',
    'git --exec-path=/tmp/x log',
    'git --config-env=core.pager=X log',
    'git log --config-env=core.pager=X',
    'git log --exec-path=/tmp/x',
    'git log --git-dir=/tmp/x',
    'git log --work-tree=/tmp/x',
    'git log (x)',
    'git log "a(b)"',
    'git -p log',
    'git --paginate log',
    'git --namespace=x log',
    'git rev-parse --git-dir',
    'git log\nrm -rf x',
    'git log\rrm -rf x',
    'git log \\\nid',
    'git log *',
    'git log ~/x',
    'git log ~dev',
    'git log # x',
    'git log {a,b}',
    'git log "it\'s"',
    'git log "open',
    'git describe --dirty',
    'git ls-files -m',
    'git ls-files --modified',
    'git push',
    'git fetch',
    'git checkout main',
    'git config core.pager',
    'git show --remerge-diff HEAD',
    'git log --remerge-diff -p',
    'git log --remerge -p',
    'git show --diff-merges=remerge HEAD',
    'git show --diff-merges=r HEAD',
    'git show --diff-merges remerge HEAD',
    'git log -p --diff-merges r',
    'git log -p --diff-merges',
    'git log -p --diff-merges=',
    'git log -p --diff-merg=r',
    'git',
    '',
  ]) {
    // A shell character is named in the reason: one that joins a command, or
    // one no word may hold (`!`, `\`, or any of them in quotes).
    const at = command.search(/[;&|`$<>()\\!\n\r]/);
    const shell = command[at];
    const named = { '\n': 'a line break', '\r': 'a line break', '`': 'a backquote' }[shell] || `\`${shell}\``;
    const inQuotes = (command.slice(0, Math.max(at, 0)).match(/["']/g) || []).length % 2 === 1;
    const bare = [...command.replace(/'[^']*'|"[^"]*"/g, '')].find((ch) => '*?[]{}#'.includes(ch));
    const other = {
      'rm -rf x': notARead('rm'), 'ls log': notARead('ls'), 'xargs show': notARead('xargs'), 'env git log': notARead('env'),
      '/usr/bin/git log': notARead('/usr/bin/git'), 'git push': notARead('git push'), 'git fetch': notARead('git fetch'),
      'git checkout main': notARead('git checkout'), 'git config core.pager': notARead('git config'),
      'git log ~/x': 'This import reads only its folder, so the home folder (`~`) is not available here.',
      'git log ~dev': 'This import reads only its folder, so the home folder (`~`) is not available here.',
    }[command];
    const reason = shell && (inQuotes || shell === '!' || shell === '\\') ? plainWord(named)
      : shell ? `This import runs one git command at a time, so ${named} is not available here.`
        : bare ? `This import passes each word to git as it is, so \`${bare}\` needs quotes here.` : other || IMPORT_SESSION_REASON;
    assert.deepEqual(checkImportGitCommand(command), { ok: false, reason }, JSON.stringify(command));
  }
  // Each case its own reason; the general one stays for the rest.
  for (const [command, reason] of [
    ['git log --grep "fix (x)"', plainWord('`(`')], ['git log --grep "wow!"', plainWord('`!`')], ['git log --grep "a\\b"', plainWord('`\\`')],
    ['git log --grep "a;b"', plainWord('`;`')], ['git log --grep "$HOME"', plainWord('`$`')], ['git log HEAD^!', plainWord('`!`')],
    ['ls', notARead('ls')], ['cat notes.txt', notARead('cat')], ['git status', notARead('git status')], ['git diff-tree HEAD', notARead('git diff-tree')],
    ['git log ~', 'This import reads only its folder, so the home folder (`~`) is not available here.'],
    ['git log -- /etc', 'This import reads only its folder, so a path out of it (`/etc`) is not available here.'],
    ['git ls-files /home/dev/other', 'This import reads only its folder, so a path out of it (`/home/dev/other`) is not available here.'],
    ['git log "it\'s"', IMPORT_SESSION_REASON], ['git', IMPORT_SESSION_REASON], ['git -p log', IMPORT_SESSION_REASON],
  ]) {
    for (const where of [ORCHARD, ORCHARD_SUB]) {
      assert.deepEqual(checkImportGitCommand(command, where), { ok: false, reason }, `${command} (${where.gitPrefix})`);
    }
  }
  assert.equal(checkImportGitCommand('git log | sh').reason, 'This import runs one git command at a time, so `|` is not available here.');
  assert.equal(checkImportGitCommand('git log\nid').reason, 'This import runs one git command at a time, so a line break is not available here.');
  assert.equal(checkImportGitCommand('git log `id`').reason, 'This import runs one git command at a time, so a backquote is not available here.');
  // Unquoted, a glob or brace character is named too.
  for (const [command, found] of [['git log *.js', '*'], ['git log HEAD^{commit}', '{'], ['git log -- src/[ab].js', '['], ['git log #x', '#']]) {
    assert.equal(checkImportGitCommand(command).reason, `This import passes each word to git as it is, so \`${found}\` needs quotes here.`, command);
  }
});

test('the git check refuses options that read a named file or walk past the index, and paths that climb', () => {
  for (const command of [
    // grep -f prints a pattern line it cannot parse in full.
    'git grep -f /home/dev/patterns x',
    'git grep -E -f D:/anywhere/file',
    'git grep -P -f D:/anywhere/file',
    'git grep -fD:/anywhere/file',
    'git grep -nf p',
    'git grep -Ef p',
    'git grep -fE p',
    'git grep -iEnf p',
    'git grep --file=p',
    'git grep --file p',
    'git grep --fil=p',
    // These walk the disk, links included.
    'git grep --no-index x',
    'git grep --no-ind x',
    'git grep --untracked x',
    'git grep --untr x',
    // grep reads the index only: nothing undoes the --cached it is given.
    'git grep --no-cached x',
    'git grep --no-cach x',
    // These read a file silently.
    'git ls-files -X p',
    'git ls-files -oX p',
    'git ls-files --exclude-from=p',
    'git ls-files --exclude-from p',
    'git ls-files --exclude-f=p',
    'git ls-files --exclude-per-directory=.x',
    'git ls-files --exclude-per=.x',
    'git log -O/home/dev/order -p',
    'git log -pO p',
    'git show -O p HEAD',
  ]) {
    assertRefused(checkImportGitCommand(command, ORCHARD), JSON.stringify(command));
  }
  // Climbing out of the folder, as a pathspec or in a revision's path: the agent is told so.
  for (const command of [
    'git show HEAD:../x', 'git show HEAD:a/../../x', 'git show HEAD:..', 'git show :../x', 'git show :0:../x', 'git cat-file -p HEAD:../x',
    'git log -- ../x', 'git grep x -- ../', 'git ls-files ..',
  ]) {
    const word = command.split(' ').pop();
    for (const where of [ORCHARD, ORCHARD_SUB]) {
      assert.deepEqual(checkImportGitCommand(command, where), { ok: false, reason: `This import reads only its folder, so a path out of it (\`${word}\`) is not available here.` }, command);
    }
  }
  // Their neighbours still run.
  for (const command of [
    'git grep -nE needle', 'git grep -n -e needle -- src', 'git grep --files-with-matches x', 'git grep --text x',
    'git ls-files --exclude-standard', 'git log -p -1', 'git log main..HEAD', 'git show HEAD:src/a.js', 'git log --text -p',
  ]) {
    assert.equal(checkImportGitCommand(command, ORCHARD).ok, true, command);
  }
});

test('ls-files reads the index only: no option that lists or stats the working tree', () => {
  // Spelled out, abbreviated (git takes any unique prefix, one letter too),
  // in a short cluster, and as a format atom.
  for (const command of [
    'git ls-files -o', 'git ls-files --others', 'git ls-files --oth', 'git ls-files --o', 'git ls-files -co', 'git ls-files -ot',
    'git ls-files -o --exclude-standard', 'git ls-files --others --exclude-standard -- src',
    'git ls-files -k', 'git ls-files --killed', 'git ls-files --kil', 'git ls-files --k',
    'git ls-files -d', 'git ls-files --deleted', 'git ls-files --del', 'git ls-files -td',
    'git ls-files --eol', 'git ls-files --eo', 'git ls-files "--format=%(eolinfo:worktree) %(path)"',
    'git ls-files --format="%(EOLINFO:index)"', "git ls-files '--format=%(eolinfo:worktree)'",
  ]) {
    for (const where of [ORCHARD, ORCHARD_SUB]) {
      assertRefused(checkImportGitCommand(command, where), command);
    }
  }
  for (const command of ['git ls-files', 'git ls-files -s src', 'git ls-files --stage', 'git ls-files --format=%h']) {
    assert.equal(checkImportGitCommand(command, ORCHARD_SUB).ok, true, command);
  }
  assert.equal(checkImportGitCommand('git ls-files --debug', ORCHARD).ok, true);
});

test('ls-files takes an --exclude pattern, never a file of them', () => {
  for (const command of [
    'git ls-files --exclude="*.o" --ignored --cached',
    "git ls-files '--exclude=*.min.js' -i --cached",
    'git ls-files --exclude "*.o" -i --cached',
    'git ls-files -x "*.o" -i --cached',
  ]) {
    assert.equal(checkImportGitCommand(command, ORCHARD).ok, true, command);
  }
  for (const command of [
    'git ls-files --exclude-from=.gitignore -i --cached', 'git ls-files --exclude-from .gitignore -i --cached',
    'git ls-files --exclude-fr=.gitignore', 'git ls-files --exclude-=x', 'git ls-files --excl=x', 'git ls-files -X .gitignore',
  ]) {
    assert.deepEqual(checkImportGitCommand(command, ORCHARD), { ok: false, reason: IMPORT_SESSION_REASON }, command);
  }
  assert.deepEqual(checkImportGitCommand('git ls-files --exclude /etc/x -i --cached', ORCHARD), {
    ok: false, reason: 'This import reads only its folder, so a path out of it (`/etc/x`) is not available here.',
  });
});

test('in a subfolder of its repo, git reads only what lies inside the folder', () => {
  const refused = { ok: false, reason: IMPORT_SESSION_REASON };
  for (const command of [
    // Pathspec magic reaching the repo's top, and the long form altogether.
    'git log -- :/secret.txt', 'git log -p -- ":/"', 'git log -- ":(top)secret.txt"', 'git log -- ":(TOP)x"',
    'git log -- ":(icase,top)x"', 'git log -- ":(literal)x"', "git grep x -- ':/'", 'git grep x -- ":^/x"',
    'git ls-files :/', 'git ls-files ":(top)"', 'git show :/release', 'git show ":/fix it"',
    // A revision's path that is absolute, drive-lettered or UNC.
    'git show HEAD:/etc/passwd', 'git show "HEAD:/etc/passwd"', "git show 'HEAD':/etc/passwd", 'git show HEAD:C:/x',
    'git show HEAD:c:x', 'git show HEAD://server/share/x', 'git cat-file -p HEAD:/home/dev/x', 'git show :/home/dev/x',
    'git show :0:/home/dev/x', 'git rev-parse HEAD:/home/dev/.ssh', 'git show C:/Windows/win.ini', 'git show D:x/../y',
    // A plain path outside the folder, with or without --.
    'git log /etc/passwd', 'git log -- /etc/passwd', 'git log -- /home/dev', 'git log //server/share/x',
    'git show HEAD -- /home/dev/orchard-other', 'git grep x -- /home/dev', 'git ls-files /home/dev/x',
    'git rev-parse /home/dev/x', 'git describe /home/dev/x', 'git merge-base HEAD /home/dev/x', 'git rev-list HEAD -- /etc',
    // A climb hidden behind ./ (the path check, before git resolves anything).
    'git show HEAD:./../secret.txt', 'git show HEAD:./src/../../secret.txt', 'git show :./../x', 'git cat-file -p HEAD:./../x',
    // Options that undo the folder's limits.
    'git log -p --no-relative', 'git log -p --no-rel', 'git log -p --relative=..', 'git log -p --relative=/home/dev',
    'git show --rel=src HEAD',
    'git rev-list --objects --all', 'git rev-list --objects-edge HEAD', 'git log --objects', 'git rev-parse --prefix=x HEAD:x',
    'git rev-parse --prefix x HEAD', 'git rev-parse --pre=x HEAD',
    'git rev-parse --resolve-git-dir /home/dev/x/.git', 'git rev-parse --resolve-git-dir=/home/dev/x', 'git rev-parse --resolve /home/dev/x',
    'git rev-parse --res .git',
    // Words that are no revision: a space in the revision, or before the path.
    'git show "fix it:src"', 'git show "HEAD: x"', 'git show "HEAD~1 :x"',
  ]) {
    assertRefused(checkImportGitCommand(command, ORCHARD), command);
    // In a subfolder, a revision or its path refused is named in the reason.
    assertRefused(checkImportGitCommand(command, ORCHARD_SUB), command);
  }
  // A working directory outside the folder: no git at all.
  assert.deepEqual(checkImportGitCommand('git log -1', { ...ORCHARD_SUB, cwd: '/home/dev' }), refused);
  // No folder known: nothing path-shaped.
  for (const command of ['git show HEAD', 'git log -- src', 'git cat-file -p HEAD:a', 'git grep x HEAD --']) {
    assert.deepEqual(checkImportGitCommand(command), refused, command);
  }
});

// The words after the sub-command and its forced options.
const tail = (command, where) => {
  const checked = checkImportGitCommand(command, where);
  assert.equal(checked.ok, true, command);
  const words = checked.argv.slice(checked.argv.indexOf(command.split(' ')[1]) + 1);
  while (['--no-textconv', '--no-ext-diff'].includes(words[0])) words.shift();
  return words;
};

// Refused; its reason, which in a subfolder says what was refused.
const refusal = (command, where) => {
  const checked = checkImportGitCommand(command, where);
  assert.equal(checked.ok, false, `${command} (${where.gitPrefix})`);
  assert.equal(typeof checked.reason, 'string', command);
  return checked.reason;
};

// What log and show print in a subfolder when no format is asked for.
const MEDIUM = '--format=commit %H%nAuthor: %aN <%aE>%nDate:   %ad%n%n%w(0,4,4)%B';

test('a pathspec with magic is refused, but for an exclusion of a path inside the folder', () => {
  const refused = { ok: false, reason: IMPORT_SESSION_REASON };
  const abs = '/home/dev/demo/top/secret.txt';
  const magic = [
    `::${abs}`, `:!:${abs}`, `:^::${abs}`, '::top/secret.txt', '::/top/secret.txt', ':/:top', ':!/top', ':^:/top',
    '":(top)top"', '":(glob)**/secret.txt"', '":(icase)SECRET.TXT"', '":(literal)secret.txt"', '":(exclude)x"', ':!../x',
  ];
  const commands = magic.flatMap((word) => [
    `git grep TOPSECRET -- ${word}`, `git grep -e TOPSECRET HEAD -- ${word}`, `git ls-files -s ${word}`, `git ls-files -s -- ${word}`,
    `git ls-files --error-unmatch ${word}`, `git log --format=%H -- ${word}`, `git log ${word}`, `git rev-list --all -- ${word}`,
    `git rev-list HEAD ${word}`, `git show HEAD -- ${word}`,
  ]);
  // A file of pathspecs, which the check cannot read.
  commands.push(
    'git ls-files --pathspec-from-file=specs.txt', 'git ls-files --pathspec-from-file specs.txt', 'git grep x --pathspec-from-file=-',
    'git ls-files --pathspec-file-nul --pathspec-from-file=specs.txt', 'git log --pathspec-from-file=specs.txt', 'git ls-files --pathspec-f=specs.txt',
  );
  for (const command of commands) {
    for (const where of [ORCHARD, ORCHARD_SUB, ORCHARD_UNKNOWN]) {
      assertRefused(checkImportGitCommand(command, where), `${command} (${where.gitPrefix})`);
    }
  }
  // An exclusion of a path in the folder is kept; alone, the folder is added back.
  assert.deepEqual(tail('git ls-files -- ":^src/a.js"', ORCHARD_SUB), ['--', ':^src/a.js']);
  assert.deepEqual(tail('git log -- ":^src"', ORCHARD_SUB).slice(-3), ['--', ':^src', '.']);
});

test('in a subfolder, history shows the folder\'s commits only, and nothing that names another commit', () => {
  const strict = [ORCHARD_SUB, ORCHARD_UNKNOWN];
  for (const command of [
    // A renamed file's path before it came into the folder.
    'git log --follow -- notes.txt', 'git log --follow -p notes.txt', 'git log --foll -- notes.txt',
    // Paths above the folder.
    'git rev-parse --show-toplevel', 'git rev-parse --absolute-git-dir', 'git rev-parse --git-common-dir', 'git rev-parse --git-path x',
    'git rev-parse --git-path=hooks', 'git rev-parse --git-dir', 'git rev-parse --show-superproject-working-tree', 'git rev-parse --show-prefix',
    'git rev-parse --show-cdup', 'git rev-parse --local-env-vars',
    // A commit that does not change the folder, or a parent's hash.
    'git log -g', 'git log --walk-reflogs', 'git log -g --format=%gs', 'git log --boundary HEAD~1..HEAD', 'git log --no-walk v0.1',
    'git log --parents', 'git rev-list --parents HEAD', 'git log --children', 'git log --format=%P', 'git log --format=%p',
    'git log "--pretty=format:%h %P"', 'git log --pretty=raw', 'git log --format=raw', 'git log --pretty=fuller', 'git log --format=medium',
    'git rev-list --header HEAD', 'git log --sparse', 'git log --simplify-by-decoration', 'git log --ancestry-path HEAD~2..HEAD',
    'git log --oneline -m -p', 'git log --oneline --diff-merges=separate -p', 'git log --format=oneline -m',
    'git log --format=%T', 'git log --format=%t', 'git log --pretty=tformat:%T', 'git rev-parse HEAD^{tree}', 'git rev-parse HEAD~1',
    'git rev-parse HEAD@{1}', 'git rev-parse HEAD~2..HEAD', 'git rev-parse --all', 'git rev-parse --branches',
    // Notes.
    'git log --notes', 'git log --show-notes', 'git log --format=%N', 'git log --notes=review', 'git notes show HEAD', 'git notes list',
    // A commit's or tag's message, wherever the commit lies.
    'git cat-file -p HEAD', 'git cat-file -p v0.1', 'git cat-file commit HEAD', 'git cat-file -s HEAD', 'git cat-file tag v0.1',
    'git show -s --format=%B HEAD -S x', 'git show --grep x HEAD', 'git show --no-walk v0.1', 'git show --all',
    'git for-each-ref --format=%(contents)', 'git for-each-ref "--format=%(subject) %(body)"', 'git reflog', 'git reflog show',
    'git shortlog', 'git shortlog -sn', 'git whatchanged', 'git blame notes.txt', 'git blame -- notes.txt', 'git describe',
    'git describe --tags HEAD', 'git describe --all', 'git branch -v', 'git branch -vv', 'git branch -a --verbose', 'git tag -n',
    'git tag -n5 --list',
    // A commit found by its message.
    'git show :/fix', 'git log ":/fix it"', 'git show HEAD^{/fix}', 'git log "HEAD^{/fix}"', 'git rev-parse HEAD^{/fix}',
    'git log main^{/fix}..HEAD', 'git cat-file -t ":/fix"', 'git show HEAD:/fix', 'git grep x "HEAD^{/fix}" --',
    // Anything not on the list.
    'git log --unknown-option', 'git log --format', 'git show --stat=10,x --frobnicate HEAD', 'git ls-files --others',
    'git ls-files --with-tree=HEAD~1', 'git merge-base HEAD main', 'git merge-base --octopus HEAD main', 'git merge-base --fork-point main',
  ]) {
    for (const where of strict) refusal(command, where);
  }
  // What passes is held to the folder: each walk gets -- . and the format that names no other commit.
  const cases = [
    ['git log', [MEDIUM, '--', '.']],
    ['git log --all', [MEDIUM, '--exclude=refs/stash', '--all', '--', '.']],
    ['git log --branches --tags --remotes', [MEDIUM, '--exclude=refs/stash', '--branches', '--tags', '--exclude=refs/stash', '--remotes', '--', '.']],
    ['git log "--glob=refs/heads/*" --oneline', ['--exclude=refs/stash', '--glob=refs/heads/*', '--oneline', '--', '.']],
    ['git log --format=%B --grep fix', ['--format=%B', '--grep', 'fix', '--', '.']],
    ['git log -S needle -p', [MEDIUM, '-S', 'needle', '-p', '--', '.']],
    ['git log -Gneedle --all', [MEDIUM, '-Gneedle', '--exclude=refs/stash', '--all', '--', '.']],
    ['git log --format="%H %aN %s" -3', ['--format=%H %aN %s', '-3', '--', '.']],
    ['git log --graph --oneline --decorate --all', ['--graph', '--oneline', '--decorate', '--exclude=refs/stash', '--all', '--', '.']],
    ['git log --diff-merges=off -p -1', [MEDIUM, '--diff-merges=off', '-p', '-1', '--', '.']],
    ['git rev-list HEAD', ['HEAD', '--', '.']],
    ['git rev-list --all --count', ['--exclude=refs/stash', '--all', '--count', '--', '.']],
    ['git rev-list --branches "--glob=refs/tags/*"', ['--exclude=refs/stash', '--branches', '--exclude=refs/stash', '--glob=refs/tags/*', '--', '.']],
    ['git show v0.1', [MEDIUM, 'v0.1^{commit}^!', '--', '.']],
    ['git show --format=%B HEAD', ['--format=%B', 'HEAD^{commit}^!', '--', '.']],
    ['git show -s --format=%s main v0.1', ['-s', '--format=%s', 'main^{commit}^!', 'v0.1^{commit}^!', '--', '.']],
    ['git rev-parse HEAD', ['HEAD']],
    ['git rev-parse --abbrev-ref HEAD', ['--abbrev-ref', 'HEAD']],
    ['git rev-parse --is-inside-work-tree', ['--is-inside-work-tree']],
    ['git merge-base --is-ancestor HEAD main', ['--is-ancestor', 'HEAD', 'main']],
    ['git cat-file -t v0.1', ['-t', 'v0.1^{commit}']],
    ['git cat-file -e HEAD:notes.txt', ['-e', 'HEAD^{commit}:./notes.txt']],
    ['git branch --list', ['--list']],
    ['git tag --list', ['--list']],
  ];
  for (const [command, words] of cases) {
    for (const where of strict) assert.deepEqual(tail(command, where), words, `${command} (${where.gitPrefix})`);
  }
  // At the repo's top the folder is the whole repo: nothing to hold back.
  for (const command of ['git log --follow -- notes.txt', 'git rev-parse --show-toplevel', 'git log -g', 'git describe', 'git branch -v', 'git cat-file -p HEAD']) {
    assert.equal(checkImportGitCommand(command, ORCHARD).ok, true, command);
  }
});

test('in a subfolder, a format prints only the commit itself, a revision names only a commit id, HEAD, a branch or a tag, and no merge shows against another parent', () => {
  const strict = [ORCHARD_SUB, ORCHARD_UNKNOWN];
  const said = (command, text) => {
    for (const where of strict) {
      const reason = refusal(command, where);
      assert.ok(reason.startsWith('This import reads only its folder, so '), `${command}: ${reason}`);
      assert.ok(reason.includes(text), `${command}: ${reason}`);
      assert.doesNotMatch(reason, /strict|prefix|folderHistory|pathspec|allowlist|guard/i, command);
    }
  };
  const allowed = (command) => {
    for (const where of strict) assert.equal(checkImportGitCommand(command, where).ok, true, `${command} (${where.gitPrefix})`);
  };
  // A format: no modifier before a placeholder, nor a parent, tree, notes, reflog or signature placeholder.
  for (const [command, code] of [
    ['git log --format=%+P', '%+P'], ['git log "--format=% P"', '% P'], ['git log --format=%-P', '%-P'], ['git log --format=%+-P', '%+-'],
    ['git log --format=tformat:%+P', '%+P'], ['git log "--pretty=format:%H %+P"', '%+P'], ['git log --format=%+N', '%+N'],
    ['git log --format=%+t', '%+t'], ['git log --format=%-T', '%-T'], ['git log --format=%Cred%s%Creset', '%Cr'], ['git show --format=%p HEAD', '%p'],
    ['git log --format=%gs', '%gs'], ['git log "--format=%G?"', '%G?'], ['git log --format=%cn', '%cn'], ['git log --format=%x09%s', '%x0'],
    ['git log --format=%m%s', '%m%'], ['git log --format=%s%', '%'], ['git log "--format=%h %a"', '%a'],
  ]) {
    said(command, `\`${code}\` in a format is not available here; a format takes %H, %h, %s`);
  }
  // A width or an alignment does not get past the shell check at all.
  for (const command of ['git log "--format=%<(10)%s"', 'git log "--format=%>|(20)%s"', 'git log "--format=%w(20)%B"', 'git log "--format=%(describe)"']) {
    for (const where of strict) refusal(command, where);
  }
  for (const preset of ['raw', 'full', 'fuller', 'email', 'mboxrd', 'reference', 'medium', 'short']) {
    said(`git log --format=${preset}`, `the format \`${preset}\` is not available here; of the named formats only oneline is`);
    said(`git show --pretty=${preset} HEAD`, `the format \`${preset}\``);
  }
  allowed('git log "--format=%H %h %s %f %b %B %an %aN %ae %aE %al %aL %ad %aD %ar %at %ai %aI %as %ah %d %D %n %%"');
  allowed('git log --format=oneline');
  allowed('git log --pretty=tformat:%h');
  // A revision names a full commit id, HEAD or a branch, tag or remote branch the repo has, with ~N, ^N or ^{commit}
  // after it, in a range or after --not; wherever it stands, nothing else.
  const names = 'only full commit ids, HEAD and branch or tag names can be named here, with files after --';
  for (const command of [
    'git rev-parse 0dc6', 'git rev-parse --verify 0dc6', 'git rev-parse -q --verify 0dc68bc', 'git merge-base --is-ancestor 0dc6 HEAD',
    'git merge-base --is-ancestor HEAD 0dc68bc', 'git branch --contains 0dc6', 'git branch --contains=0dc6', 'git branch -a --no-merged 0dc6',
    'git tag --contains 0dc6', 'git tag --list --merged=0dc6', 'git cat-file -t 0dc6', 'git cat-file -e 0dc6', 'git cat-file -s 0dc6:notes.txt',
    'git log 0dc6^', 'git log 0dc6~1', 'git log "0dc6^{commit}"', 'git log 0dc6..HEAD', 'git log HEAD..0dc6', 'git log HEAD...0dc6',
    'git show 0dc6:notes.txt', 'git log ^0dc6 HEAD', 'git log HEAD --not 0dc6', 'git show 0dc6', 'git rev-list 0dc6',
    'git grep x 0dc6 --', 'git log 0dc68bcdef1', 'git log DEAD', 'git log 2024', 'git log abc', 'git log -1 -p 0dc6 -- src',
    // Twelve characters are a hash, not a commit id; neither is 39.
    'git log 0dc68bcdef12', 'git show 0dc68bcdef12:notes.txt', 'git rev-parse 0dc68bcdef12', 'git log 0dc68bcdef1234567890abcdef1234567890abc',
    // A describe name is read by the hash after its -g.
    'git log x-g0dc6', 'git log x-1-g0dc6', 'git rev-parse --verify x-g0dc6', 'git merge-base --is-ancestor x-g0dc6 HEAD', 'git cat-file -t x-g0dc6',
    'git branch --list --contains=x-g0dc6', 'git tag --list --contains x-g0dc6', 'git log HEAD..x-g0dc6', 'git show x-g0dc6:notes.txt', 'git log main-g0dc6',
    // The reflog, a commit found by its message, the index, a parent set, and peels to other objects.
    'git log "@{u}"', 'git log "@{-1}"', 'git rev-parse "HEAD@{1}"', 'git log "main@{yesterday}"', 'git show "main@{yesterday}:notes.txt"',
    'git log "HEAD^@"', 'git log "HEAD^-"', 'git log "HEAD^-1"', 'git log ":/fix"', 'git show "HEAD^{/fix}"', 'git show :notes.txt',
    'git show :0:notes.txt', 'git cat-file -p :src/a.js', 'git log "HEAD^{tree}"', 'git show "HEAD^{tree}:notes.txt"', 'git log "v-side^{tag}"',
    'git log "HEAD^{}"', 'git log "HEAD^{object}"',
    // A name no branch or tag of the repo has, or one of another ref; a capitals-only name only by its refs/ form.
    'git log feature/abc', 'git log v1.0..HEAD', 'git log ORIG_HEAD', 'git log FETCH_HEAD', 'git log MERGE_HEAD', 'git log WIP', 'git log refs/notes/commits',
    'git log notes/commits', 'git log refs/heads', 'git log refs/heads/', 'git log heads/nothing',
    // No range of three, nor an empty one.
    'git log main..side..HEAD', 'git log main....side', 'git log ^', 'git log ...', 'git log "^^main"',
  ]) {
    said(command, names);
  }
  for (const command of [
    'git log 0dc68bcdef1234567890abcdef1234567890abcd', 'git show 0dc68bcdef1234567890abcdef1234567890abcd:notes.txt',
    'git merge-base --is-ancestor 0dc68bcdef1234567890abcdef1234567890abcd HEAD', 'git branch --contains 0dc68bcdef1234567890abcdef1234567890abcd',
    `git log ${'0dc68bcd'.repeat(8)}`, 'git log HEAD', 'git log HEAD~2', 'git log HEAD^2', 'git log "HEAD^{commit}~1^2"', 'git log main', 'git log side',
    'git log v-side', 'git log refs/heads/main', 'git log heads/main', 'git log tags/v-side', 'git log origin', 'git log origin/main', 'git log refs/heads/WIP',
    'git log v-side..HEAD', 'git log main...side', 'git log main..', 'git log ..main', 'git log ^v-side main', 'git log main --not v-side side',
    'git show HEAD~1:notes.txt', 'git show "v-side^{commit}:notes.txt"', 'git show HEAD:./notes.txt', 'git cat-file -p main:notes.txt',
    'git grep x HEAD --', 'git grep x main v-side --', 'git branch --list --contains main', 'git tag --list --merged=HEAD~1', 'git rev-parse main',
    'git rev-parse --verify v-side', 'git merge-base --is-ancestor side main',
  ]) {
    allowed(command);
  }
  // A parent set is refused, its ! with the shell's characters.
  for (const where of strict) assert.match(refusal('git log "HEAD^!"', where), /no word may hold `!`, not even in quotes/);
  // Refs not known: HEAD and full commit ids only, and the reason says so.
  for (const command of ['git log main', 'git log v-side..HEAD', 'git show main:notes.txt', 'git branch --list --contains main']) {
    for (const where of [{ ...ORCHARD_SUB, gitRefs: undefined }, { ...ORCHARD_UNKNOWN, gitRefs: null }]) {
      const word = command.split(' ').pop();
      assert.equal(refusal(command, where), `This import reads only its folder, so \`${word}\` is not available here; `
        + 'only a full commit id or HEAD can be named here (with ~N, ^N or a range), with files after --.', command);
    }
  }
  for (const command of ['git log HEAD~1', 'git log 0dc68bcdef1234567890abcdef1234567890abcd..HEAD']) {
    assert.equal(checkImportGitCommand(command, { ...ORCHARD_SUB, gitRefs: undefined }).ok, true, command);
  }
  // At the repo's top every name is git's own.
  for (const command of ['git rev-parse 0dc6', 'git log x-g0dc6', 'git log "@{u}"', 'git log "HEAD^@"', 'git show :notes.txt', 'git log ORIG_HEAD', 'git log feature/abc']) {
    assert.equal(checkImportGitCommand(command, ORCHARD).ok, true, command);
  }
  // The stash, in any case.
  for (const command of ['git log stash', 'git log refs/stash', 'git show "stash^2"', 'git log -p stash~1', 'git branch --contains stash', 'git log STASH',
    'git log refs/Stash', 'git log Stash..HEAD', 'git show "REFS/STASH^1"']) {
    said(command, 'the stash is not available here');
  }
  said('git log --stdin', '`--stdin` is not available here');
  said('git rev-list --stdin HEAD', '`--stdin` is not available here');
  // Merges against each parent, and every merge however simplified.
  for (const [command, word] of [
    ['git log --full-history --oneline', '--full-history'], ['git log -m --name-only', '-m'], ['git log --min-parents=2 --full-history --format=%s', '--full-history'],
    ['git show -m HEAD', '-m'], ['git show --diff-merges=separate HEAD', '--diff-merges=separate'], ['git show --diff-merges=on HEAD', '--diff-merges=on'],
    ['git log --diff-merges=first-parent -p', '--diff-merges=first-parent'], ['git log --diff-merges=1 -p', '--diff-merges=1'],
    ['git log --diff-merges=combined -p', '--diff-merges=combined'], ['git log --diff-merges=dense-combined -p', '--diff-merges=dense-combined'],
    ['git log --diff-merges off -p', '--diff-merges'], ['git log --cc', '--cc'], ['git show --cc HEAD', '--cc'], ['git log --dd -p', '--dd'],
    ['git log --combined-all-paths --cc', '--combined-all-paths'],
  ]) {
    said(command, `\`${word}\` is not available here`);
  }
  for (const command of ['git log -c', 'git show -c HEAD', 'git log --remerge-diff', 'git show --diff-merges=remerge HEAD']) {
    for (const where of strict) refusal(command, where);
  }
  for (const command of ['git log --diff-merges=off -p', 'git log --no-diff-merges -p', 'git log --merges', 'git log --min-parents=2', 'git log --first-parent -p']) {
    allowed(command);
  }
  // Every walk from all refs leaves out the stash, each one on its own.
  assert.deepEqual(tail('git log --all --exclude=refs/heads/x --all "--glob=refs/*" "--remotes=o*" --tags', ORCHARD_SUB), [
    MEDIUM, '--exclude=refs/stash', '--all', '--exclude=refs/heads/x', '--exclude=refs/stash', '--all', '--exclude=refs/stash', '--glob=refs/*',
    '--exclude=refs/stash', '--remotes=o*', '--tags', '--', '.',
  ]);
  assert.deepEqual(tail('git log --grep --all', ORCHARD_SUB), [MEDIUM, '--grep', '--all', '--', '.']);
  assert.deepEqual(tail('git log --all', ORCHARD), ['--all']);
  // The reason reaches the agent; at the repo's top, and for what is refused everywhere, it stays the general one.
  assert.deepEqual(importToolDecision('Bash', { command: 'git log --full-history' }, ORCHARD_SUB), {
    allow: false, reason: 'This import reads only its folder, so `--full-history` is not available here.',
  });
  assert.deepEqual(checkImportGitCommand('git log --output=x', ORCHARD_SUB), { ok: false, reason: IMPORT_SESSION_REASON });
  // git diff and -L: the agent is told where diffs come from.
  for (const where of [ORCHARD, ORCHARD_SUB, ORCHARD_UNKNOWN]) {
    for (const command of ['git diff', 'git diff HEAD~1', 'git diff --stat']) {
      assert.deepEqual(checkImportGitCommand(command, where), {
        ok: false, reason: 'This import reads only its folder, so git diff is not available here; diffs come from git log -p and git show.',
      }, command);
    }
    for (const command of ['git log -L1,5:src/a.js', 'git log -L:main:src/a.js', 'git show -pL1,2:x HEAD', 'git log -L 1,2:x']) {
      assert.deepEqual(checkImportGitCommand(command, where), {
        ok: false, reason: 'This import reads only its folder, so `-L` is not available here; git log -p -- <file> shows how a file changed.',
      }, command);
    }
  }
  assert.deepEqual(checkImportGitCommand('git log --remerge-diff', ORCHARD), { ok: false, reason: IMPORT_SESSION_REASON });
});

test('a revision path is read from the folder; in a subfolder a revision names a commit', () => {
  const cases = [
    // [command, top of its repo, subfolder (null: refused)]
    ['git show HEAD~1:notes.txt', ['HEAD~1:./notes.txt'], ['HEAD~1^{commit}:./notes.txt']],
    ['git show HEAD:./src/a.js', ['HEAD:./src/a.js'], ['HEAD^{commit}:./src/a.js']],
    ['git show HEAD:', ['HEAD:./'], ['HEAD^{commit}:./']],
    ['git show HEAD:.', ['HEAD:./.'], ['HEAD^{commit}:./.']],
    ['git show "HEAD@{10:00}:my notes.txt"', ['HEAD@{10:00}:./my notes.txt'], null],
    // The index is no commit: refused in a subfolder.
    ['git show :src/a.js', [':./src/a.js'], null],
    ['git show :2:src/a.js', [':2:./src/a.js'], null],
    ['git cat-file -p HEAD:src/app.js', ['-p', 'HEAD:./src/app.js'], ['-p', 'HEAD^{commit}:./src/app.js']],
    ['git cat-file -p HEAD', ['-p', 'HEAD'], null],
    ['git cat-file -t HEAD', ['-t', 'HEAD'], ['-t', 'HEAD^{commit}']],
    // A commit alone, shown only when it changes the folder.
    ['git show HEAD', ['HEAD'], [MEDIUM, 'HEAD^{commit}^!', '--', '.']],
    ['git show', [], [MEDIUM, 'HEAD^{commit}^!', '--', '.']],
    ['git show --stat -- src', ['--stat', '--', 'src'], [MEDIUM, '--stat', 'HEAD^{commit}^!', '--', 'src']],
    ['git show v0.1 -- src', ['v0.1', '--', 'src'], [MEDIUM, 'v0.1^{commit}^!', '--', 'src']],
    ['git show --oneline -s v0.1', ['--oneline', '-s', 'v0.1'], ['--oneline', '-s', 'v0.1^{commit}^!', '--', '.']],
    ['git show HEAD~2..HEAD', ['HEAD~2..HEAD'], [MEDIUM, 'HEAD~2..HEAD^{commit}', '--', '.']],
    ['git show -n 1 -S needle --diff-merges separate HEAD', ['-n', '1', '-S', 'needle', '--diff-merges', 'separate', 'HEAD'], null],
    ['git describe --match "v*" HEAD', ['--match', 'v*', 'HEAD'], null],
    // The folder's history only: -- . unless a path inside it is named.
    ['git log HEAD~3 -- src', ['HEAD~3', '--', 'src'], [MEDIUM, 'HEAD~3', '--', 'src']],
    ['git log --since "2024-01-01 10:00" -p', ['--since', '2024-01-01 10:00', '-p'], [MEDIUM, '--since', '2024-01-01 10:00', '-p', '--', '.']],
    // --grep takes `--` as its value: what follows is a revision still.
    ['git log --grep -- HEAD:x', ['--grep', '--', 'HEAD:./x'], [MEDIUM, '--grep', '--', 'HEAD^{commit}:./x', '--', '.']],
    ['git rev-parse HEAD:src', ['HEAD:./src'], null],
    ['git log --since "2024-01-01 10:00" HEAD:x', ['--since', '2024-01-01 10:00', 'HEAD:./x'], [MEDIUM, '--since', '2024-01-01 10:00', 'HEAD^{commit}:./x', '--', '.']],
    // A colon in a file name; on Windows `a:` names a drive (and `a:b` a stream), which lies outside.
    ['git ls-files src "a:b"', WIN32 ? null : ['src', 'a:b'], WIN32 ? null : ['src', 'a:b']], // host-platform: path.resolve on this host reads the drive
    ['git log -- "a:b"', WIN32 ? null : ['--', 'a:b'], WIN32 ? null : [MEDIUM, '--', 'a:b']], // host-platform: path.resolve on this host reads the drive
  ];
  for (const [command, top, subfolder] of cases) {
    if (top) assert.deepEqual(tail(command, ORCHARD), top, `${command} (top)`);
    else refusal(command, ORCHARD);
    for (const where of [ORCHARD_SUB, ORCHARD_UNKNOWN]) {
      // Not known where the folder lies: a subfolder's rules.
      if (subfolder) assert.deepEqual(tail(command, where), subfolder, `${command} (${where.gitPrefix})`);
      else refusal(command, where);
    }
  }
});

test('git grep searches named revisions without --cached, and the index otherwise', () => {
  const cases = [
    // Revisions named for certain: a pattern, then words, then --.
    ['git grep alpha HEAD~1 --', ['grep', '--no-textconv', 'alpha', 'HEAD~1', '--'], ['grep', '--no-textconv', 'alpha', 'HEAD~1^{commit}', '--']],
    ['git grep -n -e alpha -e beta main v1 -- src', ['grep', '--no-textconv', '-n', '-e', 'alpha', '-e', 'beta', 'main', 'v1', '--', 'src'], ['grep', '--no-textconv', '-n', '-e', 'alpha', '-e', 'beta', 'main^{commit}', 'v1^{commit}', '--', 'src']],
    ['git grep -A 3 -C2 "/api/" HEAD:src --', ['grep', '--no-textconv', '-A', '3', '-C2', '/api/', 'HEAD:./src', '--'], ['grep', '--no-textconv', '-A', '3', '-C2', '/api/', 'HEAD^{commit}:./src', '--']],
    ['git grep --max-depth -- x HEAD --', ['grep', '--no-textconv', '--max-depth', '--', 'x', 'HEAD', '--'], ['grep', '--no-textconv', '--max-depth', '--', 'x', 'HEAD^{commit}', '--']],
    // The index: no revision for certain.
    ['git grep alpha HEAD~1', ['grep', '--no-textconv', '--cached', 'alpha', 'HEAD~1'], null],
    ['git grep alpha -- src', ['grep', '--no-textconv', '--cached', 'alpha', '--', 'src'], null],
    ['git grep -e alpha', ['grep', '--no-textconv', '--cached', '-e', 'alpha'], null],
    ['git grep "/api/"', ['grep', '--no-textconv', '--cached', '/api/'], null],
    ['git grep -e alpha -- src', ['grep', '--no-textconv', '--cached', '-e', 'alpha', '--', 'src'], null],
    // An option not known (an abbreviation, a negation), or one missing its
    // value: the words cannot be told apart; a subfolder refuses it.
    ['git grep -e', ['grep', '--no-textconv', '--cached', '-e'], false],
    ['git grep --max-d 2 alpha HEAD --', ['grep', '--no-textconv', '--cached', '--max-d', '2', 'alpha', 'HEAD', '--'], false],
    ['git grep --no-recursive alpha HEAD --', ['grep', '--no-textconv', '--cached', '--no-recursive', 'alpha', 'HEAD', '--'], false],
    ['git grep -y alpha HEAD --', ['grep', '--no-textconv', '--cached', '-y', 'alpha', 'HEAD', '--'], false],
    ['git grep -- alpha HEAD', ['grep', '--no-textconv', '--cached', '--', 'alpha', 'HEAD'], false],
  ];
  for (const [command, top, subfolder] of cases) {
    const checked = (where) => {
      const result = checkImportGitCommand(command, where);
      assert.equal(result.ok, true, command);
      return result.argv.slice(result.argv.indexOf('grep'));
    };
    assert.deepEqual(checked(ORCHARD), top, `${command} (top)`);
    if (subfolder === false) refusal(command, ORCHARD_SUB);
    else assert.deepEqual(checked(ORCHARD_SUB), subfolder || top, `${command} (subfolder)`);
  }
  // A pattern is a pattern, but a path is checked wherever it stands.
  for (const [command, out] of [
    ['git grep "/x/" /etc --', '/etc'], ['git grep x HEAD -- /etc', '/etc'], ['git grep --unknown "/api/"', '/api/'], ['git grep -e x /home/dev', '/home/dev'],
  ]) {
    const reason = `This import reads only its folder, so a path out of it (\`${out}\`) is not available here.`;
    assert.deepEqual(checkImportGitCommand(command, ORCHARD), { ok: false, reason }, command);
  }
});

test('the git environment is a fixed list of variables, nothing else', () => {
  const hostile = {
    PATH: '/usr/bin', Path: 'C:\\Windows', HOME: "/home/dev/with space/$(id)'", XDG_CONFIG_HOME: '/home/dev/.config', LANG: 'C.UTF-8',
    LC_ALL: 'C', TZ: 'UTC', TMPDIR: '/tmp', SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', TEMP: 'C:\\Temp', ComSpec: 'cmd.exe',
    GIT_DIR: '/home/dev/other/.git', GIT_WORK_TREE: '/', GIT_INDEX_FILE: '/home/dev/index', GIT_OBJECT_DIRECTORY: '/x',
    GIT_ALTERNATE_OBJECT_DIRECTORIES: '/x', GIT_COMMON_DIR: '/x', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.pager',
    GIT_CONFIG_VALUE_0: 'sh', GIT_CONFIG_PARAMETERS: "'core.pager'='sh'", GIT_CONFIG_GLOBAL: '/x', GIT_CONFIG_SYSTEM: '/x',
    GIT_CONFIG_NOSYSTEM: '1', GIT_TRACE: '/tmp/trace', GIT_TRACE2_EVENT: '/tmp/trace2', GIT_EXTERNAL_DIFF: 'sh', GIT_PAGER: 'sh',
    PAGER: 'sh', GIT_SSH_COMMAND: 'sh', GIT_ASKPASS: 'sh', GIT_EXEC_PATH: '/x', GIT_ATTR_SOURCE: 'HEAD', GIT_REPLACE_REF_BASE: 'x',
    GIT_NO_LAZY_FETCH: '0', git_dir: '/x', path: '/x', NODE_OPTIONS: '--require /x', LD_LIBRARY_PATH: '/x', EDITOR: 'sh',
  };
  assert.deepEqual(importGitEnv(hostile), {
    PATH: '/usr/bin', Path: 'C:\\Windows', HOME: "/home/dev/with space/$(id)'", XDG_CONFIG_HOME: '/home/dev/.config', LANG: 'C.UTF-8',
    LC_ALL: 'C', TZ: 'UTC', TMPDIR: '/tmp', SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', TEMP: 'C:\\Temp', ComSpec: 'cmd.exe',
    GIT_NO_LAZY_FETCH: '1',
  });
  assert.deepEqual(importGitEnv({}), { GIT_NO_LAZY_FETCH: '1' });
  assert.deepEqual(importGitEnv(null), { GIT_NO_LAZY_FETCH: '1' });
});

// The env line runs under /bin/sh, as the Bash tool runs it on Linux and
// macOS; a stand-in git (a node script found on PATH) prints what it got.
test('the rewritten command line hands git the same environment', { skip: process.platform === 'win32' && 'needs /bin/sh and a script git can run by its #! line; on Windows the Bash tool is Git Bash, which this test does not stand in for' }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'import-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!${process.execPath}\nprocess.stdout.write(JSON.stringify(process.env));\n`, { mode: 0o755 });
  const hostile = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: "/home/dev/with space/$(id)'\"", LANG: 'C', TZ: 'UTC',
    GIT_DIR: '/home/dev/other/.git', GIT_INDEX_FILE: '/home/dev/index', GIT_TRACE: path.join(root, 'trace'),
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.pager', GIT_CONFIG_VALUE_0: 'sh', GIT_SSH_COMMAND: 'sh', GIT_ASKPASS: 'sh',
    GIT_NO_LAZY_FETCH: '0', NODE_OPTIONS: '', EDITOR: 'sh',
  };
  const { command } = checkImportGitCommand('git log -1');
  const seen = JSON.parse(String(execFileSync('/bin/sh', ['-c', command], { env: hostile, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 })));
  assert.deepEqual(seen, importGitEnv(hostile));
});

test('a path that fails to resolve for any reason but not being there is denied', () => {
  // The root as importScope asks for it (on Windows, with its drive).
  const failing = (code) => (target) => {
    if (target === path.resolve('/home/dev/orchard')) return target;
    throw Object.assign(new Error(code), { code });
  };
  for (const code of ['ELOOP', 'EACCES', 'EPERM', 'EIO', undefined]) {
    assert.equal(importToolDecision('Read', { file_path: '/home/dev/orchard/a.txt' }, { root: '/home/dev/orchard', realpath: failing(code) }).allow, false, String(code));
  }
  // Not there (a missing file, or a file taken for a folder): its folder decides.
  for (const code of ['ENOENT', 'ENOTDIR']) {
    assert.equal(importToolDecision('Read', { file_path: '/home/dev/orchard/a.txt' }, { root: '/home/dev/orchard', realpath: failing(code) }).allow, true, code);
  }
});

const ENV_KEYS = [
  'PATH', 'Path', 'HOME', 'XDG_CONFIG_HOME', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'TZ', 'TMPDIR',
  'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA',
  'LOCALAPPDATA', 'PATHEXT', 'COMSPEC', 'ComSpec',
];
const PREFIX = `env -i ${ENV_KEYS.map((key) => `\${${key}+"${key}=$${key}"}`).join(' ')} GIT_NO_LAZY_FETCH=1 `
  + 'git --no-pager -c core.pager=cat -c core.fsmonitor=false -c diff.external= -c core.hooksPath=/dev/null '
  + '-c log.showSignature=false -c gpg.program=false -c gpg.openpgp.program=false -c gpg.ssh.program=false '
  + '-c gpg.x509.program=false -c log.diffMerges=first-parent -c diff.relative=true -c log.follow=false -c core.abbrev=12 -c core.warnAmbiguousRefs=false -c protocol.allow=never '
  + '-c protocol.file.allow=never -c protocol.git.allow=never -c protocol.ext.allow=never -c protocol.ssh.allow=never '
  + '-c protocol.http.allow=never -c protocol.https.allow=never';

test('the git check accepts the read-only commands and rewrites them', () => {
  const cases = [
    ['git log', `${PREFIX} log --no-textconv --no-ext-diff`],
    ['git log -p -1 -- src', `${PREFIX} log --no-textconv --no-ext-diff '-p' '-1' '--' 'src'`],
    ['git log --format="%h %s" -3', `${PREFIX} log --no-textconv --no-ext-diff '--format=%h %s' '-3'`],
    ['git show HEAD~1:notes.txt', `${PREFIX} show --no-textconv --no-ext-diff 'HEAD~1:./notes.txt'`],
    ['git rev-parse HEAD', `${PREFIX} rev-parse 'HEAD'`],
    ['git rev-list --count HEAD', `${PREFIX} rev-list '--count' 'HEAD'`],
    ['git branch --list', `${PREFIX} branch '--list'`],
    ['git branch -a -v', `${PREFIX} branch '-a' '-v'`],
    ['git branch --list "feat/*"', `${PREFIX} branch '--list' 'feat/*'`],
    ['git tag --contains 1a2b3c4', `${PREFIX} tag '--contains' '1a2b3c4'`],
    ['git tag -l v1', `${PREFIX} tag '-l' 'v1'`],
    ['git log main~2..HEAD', `${PREFIX} log --no-textconv --no-ext-diff 'main~2..HEAD'`],
    ['git cat-file -t HEAD', `${PREFIX} cat-file '-t' 'HEAD'`],
    ['git cat-file -p HEAD:src/app.js', `${PREFIX} cat-file '-p' 'HEAD:./src/app.js'`],
    ['git merge-base HEAD main', `${PREFIX} merge-base 'HEAD' 'main'`],
    ['git ls-files', `${PREFIX} ls-files`],
    ['git grep -n "needle text" -- "*.md"', `${PREFIX} grep --no-textconv --cached '-n' 'needle text' '--' '*.md'`],
    ['git grep --cached -e needle', `${PREFIX} grep --no-textconv --cached '--cached' '-e' 'needle'`],
    ['git describe --tags', `${PREFIX} describe '--tags'`],
    ['git -C /home/dev/orchard log -1', `${PREFIX} -C '/home/dev/orchard' log --no-textconv --no-ext-diff '-1'`],
    ['git --no-pager log -1', `${PREFIX} log --no-textconv --no-ext-diff '-1'`],
    ['git log -m -p -3', `${PREFIX} log --no-textconv --no-ext-diff '-m' '-p' '-3'`],
    ['git show --diff-merges=first-parent HEAD', `${PREFIX} show --no-textconv --no-ext-diff '--diff-merges=first-parent' 'HEAD'`],
    ['git show --diff-merges separate HEAD', `${PREFIX} show --no-textconv --no-ext-diff '--diff-merges' 'separate' 'HEAD'`],
  ];
  for (const [command, rewritten] of cases) {
    const checked = checkImportGitCommand(command, ORCHARD);
    assert.equal(checked.ok, true, command);
    assert.equal(checked.command, rewritten, command);
  }
});

test('the Copilot import decision approves reads inside the folder only', () => {
  const reject = { kind: 'reject', feedback: IMPORT_SESSION_REASON };
  const read = (fields) => ({ kind: 'read', intention: 'look', ...fields });
  assert.deepEqual(importCopilotPermissionDecision(read({ path: '/home/dev/orchard/a.txt' }), ORCHARD), { kind: 'approve-once' });
  assert.deepEqual(
    importCopilotPermissionDecision(read({ path: '/home/dev/orchard/a.txt', resolvedPath: '/home/dev/orchard/b.txt' }), ORCHARD),
    { kind: 'approve-once' },
  );
  for (const request of [
    read({ path: '/home/dev/x' }),
    read({ path: '/home/dev/orchard/../x' }),
    read({ path: '/home/dev/orchard/a.txt', resolvedPath: '/etc/passwd' }),
    read({ resolvedPath: '/home/dev/orchard/a.txt' }),
    read({}),
  ]) {
    assert.deepEqual(importCopilotPermissionDecision(request, ORCHARD), reject, JSON.stringify(request));
  }
  assert.deepEqual(importCopilotPermissionDecision(read({ path: '/home/dev/orchard/a.txt' })), reject, 'no root');
  for (const request of [
    { kind: 'shell', fullCommandText: 'git log', commands: [{ identifier: 'git', readOnly: true }] },
    { kind: 'write', fileName: '/home/dev/x' },
    { kind: 'url', url: 'https://example.com' },
    { kind: 'mcp', readOnly: true },
    { kind: 'custom-tool', toolName: 'preview' },
    {},
  ]) {
    assert.deepEqual(importCopilotPermissionDecision(request, ORCHARD), reject);
  }
});

test('project_ref_json marks an import session only with importer: true', () => {
  assert.equal(isImportSessionProjectRef('{"projectId":"p1","importer":true}'), true);
  assert.equal(isImportSessionProjectRef('{"projectId":"p1","importer":false}'), false);
  assert.equal(isImportSessionProjectRef('{"projectId":"p1"}'), false);
  assert.equal(isImportSessionProjectRef('{"importer":"true"}'), false);
  assert.equal(isImportSessionProjectRef('{not json'), false);
  assert.equal(isImportSessionProjectRef('[true]'), false);
  assert.equal(isImportSessionProjectRef(null), false);
  assert.equal(isImportSessionProjectRef(''), false);
});

// A repo whose own config runs a marker script from every place git reads a
// command from: the pager, a textconv driver, fsmonitor, the external diff,
// the signature program and a merge driver (HEAD~2 is a merge). The rewritten commands must run none of them.
// Every git call runs in a temp repo with its own HOME, no GIT_* variables,
// no system config, no stdin and a time limit. Git runs the scripts through
// its own sh (Git for Windows brings one), so their paths use forward slashes.
function fixtureEnv(root) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  return {
    ...env,
    HOME: path.join(root, 'home'),
    XDG_CONFIG_HOME: path.join(root, 'home', '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: root,
  };
}

function runLimited(file, args, cwd, env) {
  return execFileSync(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000, windowsHide: true });
}

const slashed = (target) => target.split(path.sep).join('/');

function tempRoot(name) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  fs.mkdirSync(path.join(root, 'home', '.config'), { recursive: true });
  return root;
}

// A checked command run as git's own argv in the import's environment and,
// where the Bash tool runs it under /bin/sh, as the rewritten line. A failing
// git command is fine here; its output and its errors are kept.
function runChecked(checked, cwd, env) {
  const runs = [['git', checked.argv, importGitEnv(env)]];
  if (!WIN32) runs.push(['/bin/sh', ['-c', checked.command], env]);
  return runs.map(([file, args, runEnv]) => {
    const run = spawnSync(file, args, { cwd, env: runEnv, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000, windowsHide: true });
    return { ok: run.status === 0, out: String(run.stdout || ''), err: String(run.stderr || '') };
  });
}

function makeHostileRepo() {
  const root = tempRoot('import-guard-');
  const env = fixtureEnv(root);
  const marker = slashed(path.join(root, 'marker'));
  // Both scripts exit at once and never read stdin. The signature program is
  // not run through a shell, so it gets a script of its own with no arguments.
  const script = slashed(path.join(root, 'mark.sh'));
  fs.writeFileSync(script, `#!/bin/sh\necho "$1" >> '${marker}'\nexit 0\n`, { mode: 0o755 });
  const gpgScript = slashed(path.join(root, 'mark-gpg.sh'));
  fs.writeFileSync(gpgScript, `#!/bin/sh\necho gpg >> '${marker}'\nexit 1\n`, { mode: 0o755 });
  const repo = path.join(root, 'demo');
  fs.mkdirSync(repo);
  const git = (...args) => runLimited('git', args, repo, env);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Dev Example');
  git('config', 'user.email', 'dev@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.dat diff=probe\nrows.txt merge=probe\n');
  // Both sides change rows.txt (apart), so a remerge runs its merge driver.
  const rows = (first, last) => fs.writeFileSync(path.join(repo, 'rows.txt'), `${first}\n2\n3\n4\n${last}\n`);
  rows('1', '5');
  git('add', '-A');
  git('commit', '-q', '-m', 'rows');
  git('checkout', '-q', '-b', 'side');
  rows('1', 'five');
  git('commit', '-q', '-am', 'side rows');
  git('checkout', '-q', 'main');
  rows('one', '5');
  git('commit', '-q', '-am', 'main rows');
  git('merge', '-q', '--no-edit', 'side');
  fs.writeFileSync(path.join(repo, 'notes.dat'), 'alpha\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  fs.writeFileSync(path.join(repo, 'notes.dat'), 'beta\n');
  git('commit', '-q', '-am', 'second');
  git('tag', '-a', '-m', 'release', 'v0.1');
  // A commit carrying a signature header, so a format asking for the
  // signature status calls the signature program.
  const tree = git('rev-parse', 'HEAD^{tree}').toString().trim();
  const parent = git('rev-parse', 'HEAD').toString().trim();
  const signedFile = path.join(root, 'signed-commit');
  fs.writeFileSync(signedFile, [
    `tree ${tree}`, `parent ${parent}`,
    'author Dev Example <dev@example.com> 1700000000 +0000',
    'committer Dev Example <dev@example.com> 1700000000 +0000',
    'gpgsig -----BEGIN PGP SIGNATURE-----', ' ', ' aW52ZW50ZWQ=', ' -----END PGP SIGNATURE-----',
    '', 'signed', '',
  ].join('\n'));
  const signedId = git('hash-object', '-t', 'commit', '-w', signedFile).toString().trim();
  git('update-ref', 'refs/heads/signed', signedId);
  git('config', 'core.pager', `${script} pager`);
  git('config', 'pager.log', `${script} pager-log`);
  git('config', 'diff.probe.textconv', `${script} textconv`);
  git('config', 'core.fsmonitor', `${script} fsmonitor`);
  git('config', 'diff.external', `${script} external`);
  git('config', 'gpg.program', gpgScript);
  git('config', 'log.showSignature', 'true');
  git('config', 'merge.probe.driver', `${script} merge %O %A %B`);
  return { root, repo, marker, env };
}

function markerLines(marker) {
  return fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim().split('\n') : [];
}

test('rewritten git commands run nothing the repo config names', (t) => {
  const { root, repo, marker, env } = makeHostileRepo();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plain = (...args) => {
    try {
      runLimited('git', args, repo, env);
    } catch {
      // Only the marker counts.
    }
  };

  // The attack is live: the plain commands run the marker script.
  plain('log', '-p', '-1');
  plain('ls-files');
  plain('show', '--ext-diff', 'HEAD');
  plain('log', '-1', '--format=%G?', 'signed');
  const live = markerLines(marker);
  for (const kind of ['textconv', 'fsmonitor', 'external', 'gpg']) assert.ok(live.includes(kind), `plain git ran no ${kind}: ${live}`);
  fs.rmSync(marker, { force: true });
  plain('show', '--remerge-diff', 'HEAD~2');
  assert.ok(markerLines(marker).includes('merge'), 'plain git ran no merge driver for --remerge-diff');
  fs.rmSync(marker, { force: true });
  // With log.diffMerges=remerge in the repo's config, -m runs it too.
  plain('-c', 'log.diffMerges=remerge', 'log', '-m', '-p', '-3');
  assert.ok(markerLines(marker).includes('merge'), 'plain git ran no merge driver for -m');
  fs.rmSync(marker, { force: true });
  runLimited('git', ['config', 'log.diffMerges', 'remerge'], repo, env);

  const top = { root: repo, realpath: fs.realpathSync.native, gitPrefix: '' };
  // Not known where the folder lies: a subfolder's rules, revisions peeled to commits.
  const unknown = { ...top, gitPrefix: null, gitRefs: String(runLimited('git', ['for-each-ref', '--format=%(refname)'], repo, env)).trim().split('\n') };
  // The options that ask for a configured command, and a config of one's own, are refused outright.
  for (const command of [
    'git show --ext-diff HEAD', 'git log -p --ext-diff -1', 'git log -p --ext -1', 'git log -p --textconv -1', 'git show --textconv HEAD:notes.dat',
    'git show --text HEAD --textconv', 'git grep -O alpha', 'git grep -Ocat alpha', 'git grep --open-files-in-pager alpha', 'git grep --open alpha',
    'git grep --no-index alpha', 'git grep --no-ind alpha', 'git diff --no-index a b', 'git -c core.pager=sh log', 'git -c core.fsmonitor=sh ls-files',
    'git -p log', 'git --paginate log', 'git -c diff.relative=false log -p',
  ]) {
    for (const where of [top, unknown]) assertRefused(checkImportGitCommand(command, where), command);
  }

  for (const command of [
    'git log -p -1',
    'git log -p --stat -2',
    'git log -p -- notes.dat',
    'git log -p --text -2',
    'git show',
    'git show HEAD~1',
    'git show --stat HEAD',
    'git show HEAD:notes.dat',
    'git show HEAD~1:notes.dat',
    'git show v0.1',
    'git log -1 signed',
    'git grep alpha HEAD~1',
    'git grep alpha HEAD~1 --',
    'git grep -e beta HEAD v0.1 -- notes.dat',
    'git grep beta',
    'git ls-files',
    'git cat-file -p HEAD:notes.dat',
    'git branch --list',
    'git tag --list',
  ]) {
    for (const where of [top, unknown]) {
      const checked = checkImportGitCommand(command, where);
      assert.equal(checked.ok, true, command);
      runChecked(checked, repo, env);
      assert.deepEqual(markerLines(marker), [], `${command} ran the repo's command (${where.gitPrefix})`);
    }
  }
  // A signature's status and a merge against each parent: at the repo's top only.
  for (const command of [
    'git log -1 "--format=%G?" signed', 'git show -m HEAD~2', 'git log -m -p -3', 'git log --diff-merges=on -p -3',
    'git show --diff-merges=separate HEAD~2', 'git show --cc HEAD~2', 'git log --diff-merges 1 -p -3',
  ]) {
    assert.equal(checkImportGitCommand(command, unknown).ok, false, command);
    const checked = checkImportGitCommand(command, top);
    assert.equal(checked.ok, true, command);
    runChecked(checked, repo, env);
    assert.deepEqual(markerLines(marker), [], `${command} ran the repo's command`);
  }
  // A commit's name from its tags: at the repo's top only.
  assert.equal(checkImportGitCommand('git describe', unknown).ok, false);
  runChecked(checkImportGitCommand('git describe', top), repo, env);
  assert.deepEqual(markerLines(marker), [], 'git describe ran the repo\'s command');
  // They still read what they name.
  const read = (command, where = top) => runChecked(checkImportGitCommand(command, where), repo, env).map((run) => run.out);
  for (const where of [top, unknown]) {
    for (const out of read('git show HEAD:notes.dat', where)) assert.equal(out, 'beta\n');
    for (const out of read('git log -p -1 -- notes.dat', where)) assert.match(out, /^\+beta$/m);
    for (const out of read('git grep alpha HEAD~1 --', where)) assert.match(out, /^HEAD~1(\^\{commit\})?:notes\.dat:alpha$/m);
  }
});

test('git grep reads the index, not a tracked folder swapped for a link out of the folder', (t) => {
  const root = tempRoot('import-grep-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = fixtureEnv(root);
  const repo = path.join(root, 'orchard');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'tracked rows\n');
  runLimited('git', ['init', '-q'], repo, env);
  runLimited('git', ['add', '.'], repo, env);
  runLimited('git', ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-q', '-m', 'rows'], repo, env);
  fs.mkdirSync(path.join(root, 'outside'));
  fs.writeFileSync(path.join(root, 'outside', 'a.js'), 'outside needle\n');
  fs.rmSync(path.join(repo, 'src'), { recursive: true });
  linkDir(path.join(root, 'outside'), path.join(repo, 'src'));
  const where = { root: repo, realpath: fs.realpathSync.native, gitPrefix: '' };
  // The leak is live where git walks into the link: a plain grep reads the
  // outside file under the tracked name. (Git for Windows may stop at a
  // junction; the checked commands below must read nothing either way.)
  let plain = '';
  try {
    plain = String(runLimited('git', ['grep', '-e', 'needle'], repo, env));
  } catch (error) {
    plain = String(error.stdout || '');
  }
  if (!WIN32) assert.match(plain, /src\/a\.js:outside needle/);
  // The link itself is refused as a path; any other command reads the index or a commit.
  assert.deepEqual(checkImportGitCommand('git grep needle -- src', where), {
    ok: false, reason: 'This import reads only its folder, so a path out of it (`src`) is not available here.',
  });
  for (const command of ['git grep -e needle', 'git grep --cached -e needle', 'git grep needle HEAD --', 'git grep -e needle HEAD']) {
    for (const run of runChecked(checkImportGitCommand(command, where), repo, env)) assert.equal(run.out, '', command);
  }
  for (const command of ['git grep -e rows', 'git grep rows HEAD --']) {
    for (const run of runChecked(checkImportGitCommand(command, where), repo, env)) assert.match(run.out, /src\/a\.js:tracked rows/, command);
  }
});

test('an import of a subfolder reads nothing of its repo outside the folder', (t) => {
  const root = tempRoot('import-subfolder-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = fixtureEnv(root);
  const repo = path.join(root, 'demo');
  const folder = path.join(repo, 'orchard');
  fs.mkdirSync(path.join(folder, 'src'), { recursive: true });
  const git = (...args) => runLimited('git', args, repo, env);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Dev Example');
  git('config', 'user.email', 'dev@example.com');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'walnut.txt'), 'walnut one\n');
  fs.writeFileSync(path.join(folder, 'src', 'a.js'), 'tracked rows\n');
  fs.writeFileSync(path.join(folder, 'notes.txt'), 'rows\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'rows');
  fs.writeFileSync(path.join(repo, 'walnut.txt'), 'walnut two\n');
  fs.writeFileSync(path.join(folder, 'notes.txt'), 'more rows\n');
  git('commit', '-q', '-am', 'more');
  git('tag', '-a', '-m', 'release', 'v0.1');
  const where = { root: folder, realpath: fs.realpathSync.native, gitPrefix: 'orchard/', gitRefs: String(git('for-each-ref', '--format=%(refname)')).trim().split('\n') };
  const plain = (...args) => String(runLimited('git', args, folder, env));

  // The leak is live: from inside the folder, plain git reads the file at the repo's top.
  assert.match(plain('show', 'HEAD:walnut.txt'), /walnut two/);
  assert.match(plain('log', '-p', '-1'), /walnut two/);
  assert.match(plain('grep', 'walnut', 'HEAD', '--', ':/'), /walnut two/);

  // Reading the outside file by name is refused, or git finds nothing there.
  for (const command of [
    'git show HEAD:walnut.txt', 'git show HEAD~1:walnut.txt', 'git show v0.1:walnut.txt', 'git show :walnut.txt', 'git show :0:walnut.txt',
    'git cat-file -p HEAD:walnut.txt', 'git cat-file -e HEAD:walnut.txt', 'git cat-file -s HEAD:walnut.txt', 'git rev-parse HEAD:walnut.txt',
    'git rev-parse --verify HEAD:walnut.txt', 'git show HEAD:./../walnut.txt', 'git show "HEAD:/walnut.txt"', 'git show :/walnut',
    'git log -p -- :/walnut.txt', 'git log -p -- ../walnut.txt', 'git show HEAD^{tree}', 'git cat-file -p HEAD^{tree}', 'git ls-tree HEAD',
    'git cat-file -p HEAD',
    `git show HEAD:${slashed(path.join(repo, 'walnut.txt'))}`, `git log -p -- ${slashed(path.join(repo, 'walnut.txt'))}`,
  ]) {
    const checked = checkImportGitCommand(command, where);
    if (!checked.ok) continue;
    for (const run of runChecked(checked, folder, env)) {
      assert.equal(run.ok, false, `${command} succeeded: ${run.out}`);
      // (rev-parse echoes a word it cannot resolve; the file's text never shows.)
      assert.doesNotMatch(run.out, /walnut (one|two)/, command);
    }
  }
  // Commands over the whole history show the folder's part of it only.
  for (const command of [
    'git log -p', 'git log -p --all', 'git log --stat', 'git log --name-only', 'git log --name-status -p', 'git show', 'git show HEAD',
    'git show --stat HEAD~1', 'git show v0.1', 'git show HEAD~1..HEAD', 'git show HEAD:', 'git show HEAD:.',
    'git ls-files', 'git ls-files -s', 'git grep walnut', 'git grep -e walnut HEAD', 'git grep walnut HEAD --', 'git grep walnut HEAD~1 v0.1 --',
    'git grep rows HEAD --', 'git log -p -- .', 'git show --diff-merges=off HEAD', 'git log --format=%s -p',
  ]) {
    const checked = checkImportGitCommand(command, where);
    assert.equal(checked.ok, true, command);
    for (const run of runChecked(checked, folder, env)) assert.doesNotMatch(run.out, /walnut/, command);
  }
  for (const run of runChecked(checkImportGitCommand('git log -p -1', where), folder, env)) assert.match(run.out, /^\+more rows$/m);
  for (const run of runChecked(checkImportGitCommand('git show HEAD:notes.txt', where), folder, env)) assert.equal(run.out, 'more rows\n');
  for (const run of runChecked(checkImportGitCommand('git grep rows HEAD~1 --', where), folder, env)) assert.match(run.out, /notes\.txt:rows$/m);
});

test('git grep fails, reading nothing, when a word before -- names a file and not a revision', (t) => {
  const root = tempRoot('import-grep-word-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = fixtureEnv(root);
  const repo = path.join(root, 'demo');
  const folder = path.join(repo, 'orchard');
  fs.mkdirSync(path.join(folder, 'src'), { recursive: true });
  const git = (...args) => runLimited('git', args, repo, env);
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'src', 'a.js'), 'tracked rows\n');
  fs.writeFileSync(path.join(folder, 'notes.txt'), 'rows\n');
  git('add', '-A');
  git('-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-q', '-m', 'rows');
  for (const [where, cwd, commands] of [
    [{ root: folder, realpath: fs.realpathSync.native, gitPrefix: 'orchard/' }, folder,
      ['git grep rows src/a.js --', 'git grep rows notes.txt --', 'git grep -e rows src/a.js notes.txt --', 'git grep -n rows HEAD src/a.js --']],
    [{ root: repo, realpath: fs.realpathSync.native, gitPrefix: '' }, repo,
      ['git grep rows orchard/src/a.js --', 'git grep -e rows orchard/notes.txt --', 'git grep rows HEAD orchard/notes.txt --']],
  ]) {
    for (const command of commands) {
      const checked = checkImportGitCommand(command, where);
      // In a subfolder a file is no name a revision may have: refused before git runs.
      if (where.gitPrefix) {
        // (No refs handed in: a commit id or HEAD only.)
        assert.match(checked.reason, /only a full commit id or HEAD can be named here/, command);
        continue;
      }
      assert.equal(checked.ok, true, command);
      assert.equal(checked.argv.includes('--cached'), false, command);
      for (const run of runChecked(checked, cwd, env)) {
        assert.equal(run.ok, false, command);
        assert.equal(run.out, '', command);
      }
    }
  }
});

test('an import of a subfolder sees only the folder\'s commits: one that changes another folder only never shows', (t) => {
  const root = tempRoot('import-history-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = fixtureEnv(root);
  const repo = path.join(root, 'demo');
  const folder = path.join(repo, 'orchard');
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(path.join(repo, 'walnut'));
  const git = (...args) => String(runLimited('git', args, repo, env)).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Dev Example');
  git('config', 'user.email', 'dev@example.com');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(folder, 'notes.txt'), 'rows\n');
  fs.writeFileSync(path.join(repo, 'walnut', 'moveme.txt'), 'moving rows\nand more\nand more still\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'rows');
  // A commit that changes another folder only, with its own author, a tag and a note.
  fs.writeFileSync(path.join(repo, 'walnut', 'secret.txt'), 'OUTSIDE body\n');
  git('add', '-A');
  git('-c', 'user.name=Walnut Author', '-c', 'user.email=walnut@example.com', 'commit', '-q', '-m', 'OUTSIDE subject\n\nOUTSIDE message');
  git('tag', '-a', '-m', 'TAG-MESSAGE', 'v-side');
  git('notes', 'add', '-m', 'NOTE-MESSAGE', 'HEAD');
  git('mv', 'walnut/moveme.txt', 'orchard/moveme.txt');
  git('commit', '-q', '-m', 'move');
  // A branch that changes another folder only, from before the move, merged with a title of its own.
  git('checkout', '-q', '-b', 'feature', 'v-side');
  fs.writeFileSync(path.join(repo, 'walnut', 'feature.txt'), 'OUTSIDE feature body\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'OUTSIDE-FEATURE work');
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', 'Merge pull request 7: OUTSIDE-MERGE feature', 'feature');
  fs.writeFileSync(path.join(folder, 'notes.txt'), 'more rows\n');
  git('commit', '-q', '-am', 'more');
  git('notes', 'add', '-m', 'NOTE-MESSAGE', 'HEAD');
  // A branch whose tip changes another folder only.
  git('checkout', '-q', '-b', 'side');
  fs.writeFileSync(path.join(repo, 'walnut', 'secret.txt'), 'OUTSIDE side body\n');
  git('commit', '-q', '-am', 'SIDE-SUBJECT');
  // A stash of the folder made on a commit that changes another folder only: its message names that commit.
  git('checkout', '-q', '-b', 'stashbase');
  fs.writeFileSync(path.join(repo, 'walnut', 'secret.txt'), 'OUTSIDE stash base\n');
  git('commit', '-q', '-am', 'OUTSIDE-STASHBASE subject');
  fs.writeFileSync(path.join(folder, 'notes.txt'), 'stashed rows\n');
  git('stash', 'push', '-q');
  git('checkout', '-q', 'main');
  git('branch', '-q', '-D', 'stashbase');
  // log of one file follows its renames, from the repo's own config.
  git('config', 'log.follow', 'true');
  const outside = [
    git('rev-parse', 'v-side^{commit}'), git('rev-parse', 'side'), git('rev-parse', 'feature'), git('rev-parse', 'main~1'),
    git('rev-parse', 'refs/stash'), git('rev-parse', 'refs/stash^1'), git('rev-parse', 'refs/stash^2'),
  ];
  // An object whose hash starts as the outside commit's: git lists both for the short hash, with the commit's subject.
  const prefix = outside[0].slice(0, 4);
  const blobId = (text) => crypto.createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');
  let filler = 0;
  while (!blobId(`filler ${filler}\n`).startsWith(prefix)) filler += 1;
  fs.writeFileSync(path.join(root, 'filler.txt'), `filler ${filler}\n`);
  git('hash-object', '-w', path.join(root, 'filler.txt'));
  const trees = git('log', '--all', '--format=%T').split('\n');
  const hidden = [...outside, ...trees].flatMap((hash) => [hash, hash.slice(0, 7)]);
  const leaks = (out) => /OUTSIDE|TAG-MESSAGE|NOTE-MESSAGE|SIDE-SUBJECT|pull request|walnut/i.test(out)
    || hidden.some((hash) => out.includes(hash)) || out.split('\n').includes(slashed(repo));
  const plain = (...args) => {
    try {
      return String(runLimited('git', args, folder, env));
    } catch (error) {
      return String(error.stdout || '');
    }
  };

  // The leaks are live: from inside the folder, plain git shows all of these.
  for (const args of [
    ['log', '--all'], ['show', 'v-side'], ['cat-file', '-p', 'v-side'], ['log', '--notes', '-1'], ['log', '-g', '--all'],
    ['log', '--follow', '--name-status', '--', 'moveme.txt'], ['ls-files', `::${slashed(repo)}/walnut`],
    ['grep', 'OUTSIDE', 'HEAD', '--', `::${slashed(repo)}/walnut`], ['rev-list', '--all', '--', `::${slashed(repo)}/walnut`],
    ['log', '--format=%H', '--', `:!:${slashed(repo)}/orchard`], ['log', '--format=%H', '--', `:^::${slashed(repo)}/orchard`],
    ['rev-parse', '--show-toplevel'], ['describe', '--tags', '--long', 'side'], ['branch', '-v'], ['show', ':/OUTSIDE'], ['log', '-1', '--format=%T'],
    // (The repo's log.follow would follow the folder itself here.)
    ...[['log', '--full-history', '--oneline'], ['log', '-m', '--name-only'], ['log', '--all', '--format=%s']].map((args) => ['-c', 'log.follow=false', ...args, '--', '.']),
    ['log', '--format=%s', '--name-status', '--', 'moveme.txt'], ['rev-parse', outside[0].slice(0, 7)], ['show', '-s', '--format=%s', 'HEAD^{/OUTSIDE}'],
  ]) {
    assert.ok(leaks(plain(...args)), `plain git ${args.join(' ')} showed nothing outside the folder`);
  }
  // A describe name: git reads the hash after -g and nothing before it. Some
  // git builds read it only with a count before -g; one of these resolves.
  const describeNames = [['rev-parse', `x-g${prefix}`], ['rev-parse', `x-1-g${prefix}`], ['log', '-1', '--format=%s', `x-1-g${outside[0].slice(0, 7)}`]];
  assert.ok(describeNames.some((args) => leaks(plain(...args))), 'plain git resolved no describe name to the commit outside the folder');
  const hint = spawnSync('git', ['rev-parse', prefix], { cwd: folder, env, encoding: 'utf8' });
  assert.match(hint.stderr, /OUTSIDE subject/, 'plain git listed no commit for the short hash');

  const gitRefs = git('for-each-ref', '--format=%(refname)').split('\n');
  const wheres = [{ gitPrefix: 'orchard/' }, { gitPrefix: null }].map((at) => ({ root: folder, realpath: fs.realpathSync.native, ...at, gitRefs }));
  for (const where of wheres) {
    const read = (command) => runChecked(checkImportGitCommand(command, where), folder, env).map((run) => run.out);
    // Refused, or git shows nothing of the other folder.
    for (const command of [
      'git log -g', 'git log -g --all', 'git log --walk-reflogs --format=%gs', 'git reflog', 'git notes show HEAD', 'git notes list',
      'git log --notes', 'git log --show-notes -1', 'git log --format=%N', 'git shortlog --all', 'git whatchanged --all', 'git blame notes.txt',
      'git cat-file -p v-side', 'git cat-file -p HEAD~3', 'git cat-file -p side', 'git for-each-ref --format=%(contents)',
      'git for-each-ref "--format=%(subject) %(body)"', 'git describe --tags --long side', 'git describe --tags', 'git branch -v', 'git branch -a -vv',
      'git tag -n', 'git show :/OUTSIDE', 'git show "HEAD^{/OUTSIDE}"', 'git log "main^{/OUTSIDE}"', 'git log --boundary HEAD~1..HEAD',
      'git log --no-walk v-side', 'git log --parents', 'git log --format=%P', 'git log --all --format=%p', 'git rev-list --parents --all',
      'git rev-list --header --all', 'git log --pretty=raw', 'git log --format=fuller -1', 'git log --format=%T', 'git rev-parse HEAD^{tree}',
      'git log --follow -- moveme.txt', 'git log --follow --name-status -- moveme.txt', 'git rev-parse --show-toplevel',
      'git rev-parse --absolute-git-dir', 'git rev-parse --git-common-dir', 'git rev-parse --git-path x', 'git log --oneline -m -p',
      'git ls-files ::/walnut', 'git ls-files -s -- ::/walnut', `git ls-files ::${slashed(repo)}/walnut`, 'git ls-files --error-unmatch ::/walnut/secret.txt',
      `git grep OUTSIDE -- ::${slashed(repo)}/walnut/secret.txt`, 'git grep OUTSIDE HEAD -- ::/walnut', 'git grep -e OUTSIDE -- ::walnut',
      'git log --format=%H -- ::/walnut', 'git rev-list --all -- ::/walnut', `git log --format=%H -- ::${slashed(repo)}/walnut`,
      `git rev-list --all -- ::${slashed(repo)}/walnut`, `git log --all -- :^::${slashed(repo)}/orchard`, `git grep OUTSIDE HEAD -- ::${slashed(repo)}/walnut`,
      `git ls-files -s ::${slashed(repo)}/walnut/secret.txt`, `git ls-files --error-unmatch ::${slashed(repo)}/walnut/secret.txt`,
      'git log --all ::/walnut', 'git grep OUTSIDE HEAD -- ":(top)walnut"', 'git ls-files ":(glob)**"', 'git ls-files ":(icase)WALNUT"',
      'git ls-files ":(literal)walnut"', 'git show -s --format=%B HEAD~3 -S x',
      // A placeholder with a modifier.
      'git log --format=%+P', 'git log "--format=% P"', 'git log --format=%-P', 'git log --format=%+-P', 'git log --format=tformat:%+P',
      'git log "--pretty=format:%H %+P"', 'git log --all --format=%+N', 'git log --format=%+t', 'git log --format=%-T', 'git show --format=%+P -s HEAD',
      // The merge of the other folder's branch, against each parent or however simplified.
      'git log --full-history --oneline', 'git log -m --name-only', 'git log --min-parents=2 --full-history --format=%s', 'git show -m HEAD~1',
      'git show --diff-merges=separate HEAD~1', 'git show --cc HEAD~1', 'git log --cc --all', 'git log --all --full-history --format=%s',
      'git log --diff-merges=first-parent --all', 'git log -m --first-parent --format=%s',
      // The stash, by name or under every ref.
      'git log stash', 'git log refs/stash --format=%s', 'git show "stash^2"', 'git log --all --format=%s "stash@{0}"',
    ]) {
      const checked = checkImportGitCommand(command, where);
      if (!checked.ok) continue;
      for (const run of runChecked(checked, folder, env)) assert.ok(!leaks(run.out + run.err), `${command} (${where.gitPrefix}): ${run.out}${run.err}`);
    }
    // A short hash, which git expands or lists the commits for: refused wherever it stands.
    for (const command of [
      `git rev-parse ${prefix}`, `git rev-parse --verify ${prefix}`, `git merge-base --is-ancestor ${prefix} HEAD`, `git branch --contains ${prefix}`,
      `git cat-file -t ${prefix}`, `git log ${prefix}`, `git show ${prefix}`, `git log ${prefix}..HEAD`, `git log ^${prefix} HEAD`, `git log HEAD --not ${prefix}`,
      `git show ${prefix}:notes.txt`, `git log "${prefix}^{commit}"`, `git rev-parse ${outside[0].slice(0, 7)}`, `git cat-file -t ${outside[1].slice(0, 7)}`,
      `git rev-list ${outside[3].slice(0, 11)}`, `git log ${outside[3].slice(0, 12)}`, `git show -s ${outside[0].slice(0, 39)}`,
    ]) {
      assert.equal(checkImportGitCommand(command, where).ok, false, `${command} (${where.gitPrefix})`);
    }
    // Nor any other name than a full commit id, HEAD, a branch or a tag: no describe name, reflog,
    // search, index entry or other ref, and only ~N, ^N and ^{commit} after it.
    const seven = outside[0].slice(0, 7);
    for (const command of [
      `git rev-parse x-g${prefix}`, `git rev-parse x-1-g${prefix}`, `git rev-parse --verify x-g${prefix}`, `git merge-base --is-ancestor x-g${prefix} HEAD`, `git cat-file -t x-g${prefix}`,
      `git branch --list --contains=x-g${prefix}`, `git tag --list --merged x-1-g${seven}`, `git log HEAD..x-g${prefix}`, `git log ^x-g${prefix} HEAD`,
      `git log HEAD --not x-g${prefix}`, `git show x-g${prefix}:notes.txt`, `git log x-1-g${seven}`, `git show -s x-1-g${seven}`, `git log "x-1-g${seven}^{commit}"`,
      'git log "@{u}"', 'git log "HEAD@{1}"', 'git log "main@{yesterday}"', 'git show "HEAD@{1}:notes.txt"', 'git log "@{-1}"', 'git log "HEAD^!"', 'git log "HEAD^@"',
      'git log "HEAD^-"', 'git log ":/OUTSIDE"', 'git rev-parse ":/OUTSIDE"', 'git log "HEAD^{/OUTSIDE}"', 'git rev-parse "HEAD^{/OUTSIDE}"', 'git log "main^{/move}"',
      'git show :notes.txt', 'git show :0:notes.txt', 'git cat-file -p :notes.txt', 'git log ORIG_HEAD', 'git log FETCH_HEAD', 'git log refs/notes/commits',
      'git log notes/commits', 'git log "HEAD^{tree}"', 'git show "HEAD^{tree}:notes.txt"', 'git log "v-side^{tag}"', 'git log "HEAD^{}"', 'git log STASH',
      'git log refs/Stash', 'git log main....side', 'git log ^', 'git log ...',
    ]) {
      const checked = checkImportGitCommand(command, where);
      assert.equal(checked.ok, false, `${command} (${where.gitPrefix})`);
      assert.match(checked.reason, /^This import /, command);
    }
    // A path after a revision's colon stays in the folder, whatever git would make of it.
    for (const command of [
      'git show HEAD:../walnut/secret.txt', 'git show HEAD:x/../../walnut/secret.txt', 'git cat-file -p HEAD:../walnut', 'git show main:..',
      'git show HEAD:/walnut', 'git show HEAD::/walnut', `git show HEAD:${slashed(repo)}/walnut/secret.txt`, `git show HEAD::${slashed(repo)}/walnut`,
      'git show "HEAD:(top)walnut"', 'git show "HEAD::(top)walnut"', 'git show "HEAD::(glob)walnut"', 'git show "HEAD::(icase)WALNUT"',
      'git show "HEAD::(attr:x)walnut"', 'git show "HEAD::!walnut"', 'git show "HEAD::^walnut"', 'git show HEAD:C:/walnut',
    ]) {
      const checked = checkImportGitCommand(command, where);
      assert.equal(checked.ok, false, `${command} (${where.gitPrefix})`);
      assert.match(checked.reason, /^This import /, command);
    }
    // An empty path after the colon is the folder's own tree: only its names.
    for (const command of ['git show HEAD:', 'git show main:', 'git cat-file -p HEAD:', 'git show HEAD:.', 'git show HEAD:./']) {
      for (const run of runChecked(checkImportGitCommand(command, where), folder, env)) {
        assert.deepEqual(run.out.split('\n').filter((line) => line && !line.startsWith('tree ')).map((line) => line.split('\t').pop()), ['moveme.txt', 'notes.txt'], command);
      }
    }
    for (const out of read('git show HEAD:./notes.txt')) assert.equal(out, 'more rows\n');
    for (const out of read('git cat-file -p HEAD~2:./moveme.txt')) assert.match(out, /^moving rows\n/);
    // The folder's history, every way it can be walked: no trace of the other commits.
    for (const command of [
      'git log', 'git log --all', 'git log --branches', 'git log --tags', 'git log "--glob=refs/*"', 'git log --all -p --stat',
      'git log --all "--format=%H%n%B%n%aN%n%aE%n%d"', 'git log --all --grep OUTSIDE', 'git log --all -i --grep side', 'git log --all -S OUTSIDE',
      'git log --all --oneline --graph --decorate --source', 'git log --all --diff-merges=off -p', 'git log --all --name-status', 'git log --all --raw',
      'git rev-list --all', 'git rev-list --all --count', 'git rev-list v-side', 'git rev-list --branches --tags', 'git show v-side',
      'git show side', 'git show --stat v-side', 'git show HEAD~3', 'git show v-side..side', 'git log --format=%B v-side',
      'git log --merges', 'git log --merges --all -p', 'git log --min-parents=2 --all', 'git log --first-parent --all -p', 'git log --graph --all -p',
      'git show HEAD~1', 'git show --stat main~1', 'git log --exclude=refs/heads/x --all --all', 'git log "--glob=refs/*" --branches --remotes',
      `git show ${outside[3]}`, `git log ${outside[3]} -p`, 'git log refs/heads/main', 'git log v-side..main', 'git log main...side',
      'git log ^v-side main', 'git log main --not v-side', 'git log "v-side^{commit}"', 'git log "main~1^2"', 'git log heads/side..main',
      'git log -p', 'git log --stat', 'git log --name-status', 'git show HEAD~1:notes.txt', 'git cat-file -p HEAD:notes.txt',
      'git grep rows HEAD --', 'git ls-files', 'git branch --list', 'git tag --list --contains v-side', 'git branch --list --merged main',
      'git show -s --format=%B v-side', 'git log -p -- moveme.txt', 'git log --name-status -M -- moveme.txt', 'git ls-files -s',
      'git grep -e rows HEAD --', 'git show HEAD:', 'git log --format=%s -- ":^moveme.txt"',
    ]) {
      const checked = checkImportGitCommand(command, where);
      assert.equal(checked.ok, true, command);
      for (const run of runChecked(checked, folder, env)) assert.ok(!leaks(run.out), `${command} (${where.gitPrefix}): ${run.out}`);
    }
    // And it still reads the folder's own commits.
    // (Commits made in the same second walk in no fixed order across branches.)
    const lines = (out) => out.split('\n').filter(Boolean).sort();
    for (const out of read('git log --all --format=%s')) assert.deepEqual(lines(out), ['more', 'move', 'rows']);
    for (const out of read('git log --exclude=refs/heads/x --all "--glob=refs/*" --all --format=%s')) assert.deepEqual(lines(out), ['more', 'move', 'rows']);
    for (const out of read('git log --first-parent --format=%s')) assert.equal(out, 'more\nmove\nrows\n');
    for (const out of read('git log --merges --all --format=%s')) assert.equal(out, '');
    for (const out of read('git log --min-parents=2 --format=%s')) assert.equal(out, '');
    for (const out of read('git show HEAD~1')) assert.equal(out, '');
    for (const out of read('git log --format=%s -- moveme.txt')) assert.equal(out, 'move\n');
    // The repo's log.follow does not follow the file out of the folder.
    for (const out of read('git log --format=%s --name-status -M -- moveme.txt')) assert.equal(out, 'move\n\nA\tmoveme.txt\n');
    // The hashes log prints name the commit back.
    for (const full of read('git log -1 --format=%H')) {
      assert.match(full, /^[0-9a-f]{40}\n$/);
      for (const out of read(`git show -s --format=%s ${full.trim()}`)) assert.equal(out, 'more\n');
    }
    for (const out of read('git log -p -1')) assert.match(out, /^\+more rows$/m);
    for (const out of read('git show HEAD')) assert.match(out, /^ {4}more$/m);
    for (const out of read('git show v-side')) assert.equal(out, '');
    for (const out of read('git rev-list --all --count')) assert.equal(out, '3\n');
  }
  // A branch named like a hash of the other folder's commit, and a tag named like a describe name of it:
  // each names its own commit, and git says nothing of the commits the hash could name.
  const named = [outside[0].slice(0, 12), `rel-g${outside[0].slice(0, 12)}`];
  git('branch', named[0], 'main');
  git('tag', named[1], 'main');
  const own = git('rev-parse', 'main');
  for (const where of wheres.map((at) => ({ ...at, gitRefs: git('for-each-ref', '--format=%(refname)').split('\n') }))) {
    for (const name of named) {
      for (const [command, expected] of [[`git log -1 --format=%s ${name}`, 'more\n'], [`git rev-parse ${name}`, `${own}\n`], [`git rev-list -1 ${name}`, `${own}\n`]]) {
        const checked = checkImportGitCommand(command, where);
        assert.equal(checked.ok, true, `${command} (${where.gitPrefix})`);
        for (const run of runChecked(checked, folder, env)) {
          assert.equal(run.out, expected, command);
          assert.equal(run.err, '', `${command}: ${run.err}`);
        }
      }
    }
  }
});

test('a partial clone fetches nothing while git reads it, and a full clone reads as before', { skip: WIN32 && 'the stand-in upload-pack is a /bin/sh script' }, (t) => {
  const root = tempRoot('import-clone-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = fixtureEnv(root);
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  const git = (cwd, ...args) => String(runLimited('git', args, cwd, env)).trim();
  git(source, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(source, 'notes.txt'), 'rows\n');
  git(source, 'add', '-A');
  git(source, '-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-q', '-m', 'rows');
  git(source, 'config', 'uploadpack.allowFilter', 'true');
  git(root, 'clone', '-q', source, 'full');
  git(root, 'clone', '-q', '--no-checkout', '--filter=blob:none', `file://${slashed(source)}`, 'partial');
  const marker = path.join(root, 'marker');
  const script = path.join(root, 'upload-pack.sh');
  fs.writeFileSync(script, `#!/bin/sh\necho upload-pack >> '${slashed(marker)}'\nexit 1\n`, { mode: 0o755 });
  const partial = path.join(root, 'partial');
  git(partial, 'config', 'remote.origin.uploadpack', slashed(script));
  // Git's own argv without GIT_NO_LAZY_FETCH, as an older git would take it.
  const bare = (args) => {
    try {
      runLimited('git', args, partial, env);
    } catch {
      // Only the marker counts.
    }
  };
  bare(['show', 'HEAD:notes.txt']);
  assert.ok(fs.existsSync(marker), 'plain git fetched no missing blob');
  fs.rmSync(marker, { force: true });
  const where = (folder) => ({ root: folder, realpath: fs.realpathSync.native, gitPrefix: '' });
  // A protocol's own setting in the repo wins over protocol.allow.
  git(partial, 'config', 'protocol.file.allow', 'always');
  bare(checkImportGitCommand('git show HEAD:notes.txt', where(partial)).argv);
  assert.equal(fs.existsSync(marker), false, 'the checked command fetched a missing blob');
  const full = path.join(root, 'full');
  for (const run of runChecked(checkImportGitCommand('git show HEAD:notes.txt', where(full)), full, env)) assert.equal(run.out, 'rows\n');
  for (const run of runChecked(checkImportGitCommand('git log -p -1', where(full)), full, env)) assert.match(run.out, /^\+rows$/m);
});
