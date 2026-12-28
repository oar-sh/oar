import test from 'node:test';
import assert from 'node:assert/strict';

import { GIT_REQUIRED, PLAN_GIT_FORMS_INSTRUCTION, commandWords, isPlanReadOnlyCommand, planCommandRefusal, planWordsAllowed, shellWords } from './codex-plan-commands.mjs';

// Every form Codex may send a line in: bare, and under its bash wrapper in
// single and double quotes (where the line allows each).
function forms(inner) {
  const out = [inner, `/bin/bash -lc '${inner.replaceAll("'", `'"'"'`)}'`];
  if (!/["$`\\]/.test(inner)) out.push(`/bin/bash -lc "${inner}"`);
  return out;
}
const read = (command, inner) => ({ command, commandActions: [{ type: 'read', command: inner, name: 'f', path: 'f' }] });
const accepted = (inner) => forms(inner).filter((command) => isPlanReadOnlyCommand(read(command, inner)));

test('the bypasses the checker found on the real binary are declined, in every quoting form', () => {
  for (const inner of [
    // git grep runs a pager program on the hits
    "git grep --no-index '--open-files=sh' PWNED", 'git grep --open-files-in-pager=sh x', 'git grep -Osh PWNED', 'git grep -O x',
    // sed writes: in place (any spelling), the w command, a script file
    'sed -n 1p --in f', 'sed -n 1p --in-pl f', 'sed -n 1p --in-place f', 'sed -ni 1p f', "sed -n 1p -'i' f", 'sed -n -i 1p f',
    "sed -n 1p -e 'w out' f", 'sed -n -e 1p f', 'sed -n --expression=1p f', 'sed -n 1p -f s.txt f', 'sed -n -s 1p f', "sed -n '1w out' f",
    "sed -n '/a/w out' f", "sed -n '1p;w out' f", 'sed 1p f',
    // tree writes its listing
    'tree -ao out .', 'tree -o out', 'tree -fo x', 'tree -R .', 'tree -H . -o x',
    // tree has no getopt: a valued letter takes the next word and the cluster goes on (CHK-CODEX G1)
    'tree -Lo 1 x .', 'tree -Po x y .', 'tree -Io x y .', 'tree -dLo 1 x .', 'tree -L1 .', 'tree -da .', 'tree -- -o x',
    // find deletes, runs, writes
    "find . -name x -'delete'", 'find . -delete', 'find . -"exec" rm', 'find . -exec rm x +', 'find . -execdir rm {} +', 'find . -ok rm {} +',
    'find . -okdir rm {} +', 'find . -fprint x', 'find . -fprint0 x', 'find . -fprintf x %p', 'find . -fls x', 'find . -name x stray',
    // rg runs a preprocessor, or decompressors
    "rg -'-pre'=sh x", 'rg --pre=sh x', 'rg --pr=sh x', 'rg --pre-glob x y', 'rg -z x', 'rg --search-zip x', 'rg -iz x',
    // git: options before the subcommand, output files, external diff
    'git --config-env=core.fsmonitor=VAR status', 'git -c core.pager=x log', 'git -C .. status', 'git --git-dir=x log',
    'git diff --output=x', 'git diff --outp=x', 'git log --ou=x', 'git show --output-in=x', 'git diff --ext-diff', 'git diff --ext',
    'git diff --textconv', 'git log -c', 'git commit -m x', 'git branch -D x', 'git config core.pager sh', 'git status -uno',
    // prefixes and clusters of refused flags
    // an abbreviation of a listed long option is not that option
    'ls --al', 'git log --one', 'grep --ignore x f', 'rg --hid x',
    'tail -f log', 'tail -qf x', 'tail --follow=name x', 'tail --fol x', 'ls --hyperlink=always', 'cat -nz f',
    // not readers, or not bare
    'touch x', 'sort -o x y', 'env cat x', 'FOO=1 cat x', '/tmp/cat x', './cat x', 'python3 -c 1', 'printf -v x y',
    // shell syntax and expansion
    'cat x # y', 'sed -n 1p *', 'rg x *', 'cat ~/x', 'cat x; rm y', 'cat $HOME', 'ls\nrm x',
  ]) {
    assert.deepEqual(accepted(inner), [], inner);
  }
});

// CHK-CODEX G1: per program with short flags, a valued letter mid-cluster
// (or with an attached value) is declined; at the end of a cluster of listed
// letters, with its value the next word, it passes (tree: one flag per word).
const VALUED_CLUSTERS = [
  // [program words, valued letter mid-cluster (declined), valued letter last (accepted)]
  ['head', 'head -nq 5 f', 'head -qn 5 f'],
  ['tail', 'tail -cq 5 f', 'tail -qc 5 f'],
  ['nl', 'nl -bn a f', 'nl -b a f'],
  ['stat', 'stat -cL %n f', 'stat -Lc %n f'],
  ['du', 'du -ds 1 .', 'du -sd 1 .'],
  ['basename', 'basename -sa .x f.x', 'basename -as .x f.x'],
  ['grep', 'grep -Ar 3 x .', 'grep -rA 3 x .'],
  ['egrep', 'egrep -er x .', 'egrep -re x .'],
  ['fgrep', 'fgrep -fi p f', 'fgrep -if p f'],
  ['rg', 'rg -gi x y', 'rg -ig x y'],
  ['git log', 'git log --no-ext-diff --no-textconv -np 3', 'git log --no-ext-diff --no-textconv -pn 3'],
  ['git diff', 'git diff --no-ext-diff --no-textconv -Uw 3', 'git diff --no-ext-diff --no-textconv -wU 3'],
  ['git show', 'git show --no-ext-diff --no-textconv -np 3', 'git show --no-ext-diff --no-textconv -pn 3'],
  ['git blame', 'git blame --no-textconv -Ls 1,5 f', 'git blame --no-textconv -sL 1,5 f'],
  ['git grep', 'git grep -An 3 x', 'git grep -nA 3 x'],
];

test('clusters: a valued letter only last, its value the next word; never attached; tree takes one flag per word', () => {
  for (const [program, mid, last] of VALUED_CLUSTERS) {
    assert.deepEqual(accepted(mid), [], `${program}: ${mid}`);
    assert.ok(accepted(last).length >= 2, `${program}: ${last}`);
  }
  for (const attached of ['grep -A3 x f', 'head -n5 f', 'git log -n3', 'git diff -U3', 'rg -gx y', 'tree -L2 .']) {
    assert.deepEqual(accepted(attached), [], attached);
  }
  for (const declined of ['tree -Lo 1 x .', 'tree -Po x y .', 'tree -Io x y .', 'tree -dLo 1 x .', 'tree -dL 2 .', 'tree -ad .']) {
    assert.deepEqual(accepted(declined), [], declined);
  }
  assert.ok(accepted('tree -d -a -L 2 .').length >= 2);
});

test('plain reads pass: listed flags, clusters of listed letters, quoted operands, values of valued flags', () => {
  for (const inner of [
    'ls', 'ls -la src', 'ls -1A', 'cat README.md', "cat 'a b'", 'head -n 20 a.txt', 'head -5 f', 'tail -n 5 f', 'wc -l a b', 'pwd',
    'rg -n foo src', "rg -n --glob '*.md' foo", 'rg --files', 'grep -rn foo .', 'grep -rn -e foo .', 'grep -A 3 x f', "find . -name '*.js' -type f",
    'find src -maxdepth 2 -name x -print', 'find . -mtime -1', 'sed -n 1,40p a.txt', "sed -n '/start/p' f", 'sed -n 1p -- -f',
    'git status', 'git status --porcelain=v2', 'git log --no-ext-diff --no-textconv --oneline -5', 'git log --no-textconv --no-ext-diff -n 3',
    'git diff --no-ext-diff --no-textconv HEAD~1', 'git diff --no-ext-diff --no-textconv --stat', 'git show --no-ext-diff --no-textconv --stat HEAD',
    'git grep -n foo', 'git blame --no-textconv -L 1,5 f', 'git rev-parse --short HEAD', 'tree -L 2', 'tree -d -L 2 -P x .', 'du -sh .', 'stat f', 'echo hi', "printf '%s' x",
    'cat /etc/hostname', 'cat ../x',
  ]) {
    assert.ok(accepted(inner).length >= 2, inner);
  }
});

test('git diff, log and show need --no-ext-diff and --no-textconv, git blame --no-textconv; the reason names the form', () => {
  for (const sub of ['diff', 'log', 'show']) {
    for (const words of [[], ['--no-ext-diff'], ['--no-textconv'], ['--', '--no-ext-diff', '--no-textconv']]) {
      const inner = ['git', sub, ...words].join(' ');
      assert.deepEqual(accepted(inner), [], inner);
      assert.match(planCommandRefusal(read(inner, inner)), new RegExp(`^plan mode: write git ${sub} --no-ext-diff --no-textconv`), inner);
    }
    assert.ok(accepted(`git ${sub} --no-ext-diff --no-textconv`).length >= 2, sub);
    assert.ok(accepted(`git ${sub} --no-textconv --no-ext-diff HEAD`).length >= 2, sub);
  }
  assert.deepEqual(accepted('git blame f'), []);
  assert.match(planCommandRefusal(read('git blame f', 'git blame f')), /^plan mode: write git blame --no-textconv/);
  assert.ok(accepted('git blame --no-textconv f').length >= 2);
  assert.deepEqual(GIT_REQUIRED, { diff: ['--no-ext-diff', '--no-textconv'], log: ['--no-ext-diff', '--no-textconv'], show: ['--no-ext-diff', '--no-textconv'], blame: ['--no-textconv'] });
  // Codex is told the forms up front (the thread's developer instructions), and they pass.
  assert.equal(PLAN_GIT_FORMS_INSTRUCTION, 'In plan mode OAR runs git only in these forms: git diff/log/show --no-ext-diff --no-textconv, git blame --no-textconv; any other form of these commands is declined.');
  for (const inner of ['git diff --no-ext-diff --no-textconv', 'git log --no-ext-diff --no-textconv', 'git show --no-ext-diff --no-textconv', 'git blame --no-textconv f']) {
    assert.ok(accepted(inner).length >= 2, inner);
  }
  // Options before the subcommand stay refused.
  for (const inner of ['git -c core.fsmonitor=x status', 'git -c diff.external=x diff --no-ext-diff --no-textconv', 'git --no-pager log --no-ext-diff --no-textconv']) {
    assert.deepEqual(accepted(inner), [], inner);
  }
  // Other refusals keep their reason.
  assert.equal(planCommandRefusal(read('touch x', 'touch x')), 'plan mode: read-only commands only');
  assert.equal(planCommandRefusal(read('ls', 'ls')), '');
});

test('shell words: quote removal over the whole word, and no word at all for shell syntax', () => {
  assert.deepEqual(shellWords("sed -n 1p -'i' f"), ['sed', '-n', '1p', '-i', 'f']);
  assert.deepEqual(shellWords(`a"b"'c' "" d`), ['abc', '', 'd']);
  assert.deepEqual(shellWords('git diff HEAD~1'), ['git', 'diff', 'HEAD~1']);
  for (const line of ['a | b', 'a > b', 'a $(b)', 'a `b`', "a 'b", 'a "$b"', 'a "\\b"', 'a *', 'a ~/x', 'a --x=~/y', 'a # b', 'a\\ b']) {
    assert.equal(shellWords(line), null, line);
  }
  assert.deepEqual(commandWords("/bin/bash -lc 'ls -la'"), ['ls', '-la']);
  assert.deepEqual(commandWords(['bash', '-c', 'ls']), ['ls']);
  assert.equal(commandWords("/bin/bash -x -lc 'ls'"), null);
  // Clusters are checked letter by letter: one refused letter refuses the word.
  assert.equal(planWordsAllowed(['ls', '-la']), true);
  assert.equal(planWordsAllowed(['tree', '-ao', 'x']), false);
  assert.equal(planWordsAllowed(['grep', '-rnA', '3', 'x']), true);
});

test('the command must be the one Codex parsed, one read/list/search action, no extra permissions', () => {
  assert.equal(isPlanReadOnlyCommand(read("/bin/bash -lc 'ls -la'", 'ls -la')), true);
  assert.equal(isPlanReadOnlyCommand(read("/bin/bash -lc 'ls -la'", 'ls')), false, 'other words than the parse');
  assert.equal(isPlanReadOnlyCommand({ ...read('ls', 'ls'), commandActions: [{ type: 'unknown', command: 'ls' }] }), false);
  assert.equal(isPlanReadOnlyCommand({ ...read('ls', 'ls'), commandActions: [{ type: 'read', command: 'ls' }, { type: 'read', command: 'ls' }] }), false);
  assert.equal(isPlanReadOnlyCommand({ ...read('ls', 'ls'), additionalPermissions: { network: true } }), false);
  assert.equal(isPlanReadOnlyCommand({ ...read('ls', 'ls'), networkApprovalContext: { host: 'example.com' } }), false);
  assert.equal(isPlanReadOnlyCommand(read('powershell.exe -Command ls', 'ls')), false);
});
