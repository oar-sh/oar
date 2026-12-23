import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  bashDeleteOperands,
  claudeSafeFoldersSettingsFields,
  parseSafeFoldersUpdate,
  powerShellDeleteOperands,
  readSafeFoldersSetting,
  resolveDeliveredSafeFolders,
  safeFolderForDelete,
  safeFolderRefusal,
  SAFE_FOLDERS_MAX,
} from './claude-safe-folders.mjs';

// A fake POSIX filesystem: `links` maps a path to what it points at; every
// path below `/` exists unless it is in `missing` (or below one of them).
function fakeRealpath({ links = {}, missing = [] } = {}, paths = path.posix) {
  return (target) => {
    let current = paths.resolve(target);
    for (let hops = 0; hops < 10; hops += 1) {
      const hit = Object.keys(links).find((from) => current === from || current.startsWith(`${from}${paths.sep}`));
      if (!hit) break;
      current = paths.join(links[hit], current.slice(hit.length));
    }
    if (missing.some((gone) => current === gone || current.startsWith(`${gone}${paths.sep}`))) {
      const error = new Error(`ENOENT: ${target}`);
      error.code = 'ENOENT';
      throw error;
    }
    return current;
  };
}

const POSIX = {
  folders: [{ path: '/home/dev/work', label: 'Work' }],
  homeDirs: ['/home/dev'],
  dataDir: '/home/dev/.oar/data',
  configDir: '/home/dev/.oar/config',
  platform: 'linux',
};
const posix = (extra = {}) => ({ ...POSIX, realpath: fakeRealpath(extra.fs), ...extra });
const bash = (command, context = posix()) => safeFolderForDelete('Bash', { command }, context);

test('a plain rm of absolute paths below a safe folder is allowed', () => {
  for (const command of [
    'rm -rf /home/dev/work/build',
    'rm -r -f /home/dev/work/build /home/dev/work/dist',
    'rm --recursive --force -- /home/dev/work/build',
    'rmdir /home/dev/work/empty',
    '/bin/rm -fv /home/dev/work/a.log',
    'rm -d "/home/dev/work/with space"',
    "rm -rf '/home/dev/work/literal*star'",
    'rm -rf /home/dev/work/not-there-yet/child',
  ]) {
    assert.deepEqual(bash(command), { path: '/home/dev/work', label: 'Work' }, command);
  }
});

test('Bash: anything but one plain rm or rmdir keeps the card', () => {
  for (const command of [
    'rm -rf /home/dev/work/a; rm -rf /home/dev/work/b',
    'rm -rf /home/dev/work/a && echo done',
    'rm -rf /home/dev/work/a | tee',
    'rm -rf /home/dev/work/a > /tmp/log',
    'rm -rf $(echo /home/dev/work/a)',
    'rm -rf $HOME/work/a',
    'rm -rf /home/dev/work/*',
    'rm -rf /home/dev/work/{a,b}',
    'rm -rf ~/work/a',
    'rm -rf /home/dev/work/a\nrm -rf /etc',
    'rm --no-preserve-root -rf /home/dev/work/a',
    'rm -rfi /home/dev/work/a',
    'rm --rec /home/dev/work/a',
    'rmdir -p /home/dev/work/a/b',
    'sudo rm -rf /home/dev/work/a',
    'FOO=1 rm -rf /home/dev/work/a',
    'git clean -fdx /home/dev/work/a',
    'cmd /c rd /s /q C:\\work\\a',
    'find /home/dev/work -delete',
    'rm -rf',
    'rm -rf --',
  ]) {
    assert.equal(bash(command), null, command);
  }
});

test('Bash: a relative operand keeps the card (no cwd is known)', () => {
  for (const command of ['rm -rf build', 'rm -rf ./build', 'rm -rf .', 'rm -rf -- -', 'rm -rf /home/dev/work/a build']) {
    assert.equal(bash(command), null, command);
  }
  // Even when this process's own cwd lies inside the safe folder.
  const here = posix({ folders: [{ path: path.posix.dirname(process.cwd()), label: '' }] });
  assert.equal(bash(`rm -rf ${path.posix.basename(process.cwd())}/build`, here), null);
  assert.equal(bash('rm -rf build', here), null);
});

test('the safe folder itself, `.`/`..` segments and `.git` segments keep the card', () => {
  for (const command of [
    'rm -rf /home/dev/work',
    'rm -rf /home/dev/work/',
    'rm -rf /home/dev/work/.',
    'rm -rf /home/dev/work/a/..',
    'rm -rf /home/dev/work/../other',
    'rm -rf /home/dev/work/repo/.git',
    'rm -rf /home/dev/work/repo/.git/hooks',
    'rm -rf /home/dev/work/repo/.GIT',
  ]) {
    assert.equal(bash(command), null, command);
  }
});

test('a symlink out of the safe folder keeps the card; one inside it does not', () => {
  const context = posix({ fs: { links: { '/home/dev/work/escape': '/etc', '/home/dev/work/inner': '/home/dev/work/real', '/home/dev/work/togit': '/home/dev/work/repo/.git' } } });
  assert.equal(bash('rm -rf /home/dev/work/escape', context), null);
  assert.equal(bash('rm -rf /home/dev/work/escape/passwd', context), null);
  assert.equal(bash('rm -rf /home/dev/work/togit', context), null);
  assert.deepEqual(bash('rm -rf /home/dev/work/inner/x', context), { path: '/home/dev/work', label: 'Work' });
  // A link from outside into the folder: rm would remove the link, outside.
  const into = posix({ fs: { links: { '/tmp/into': '/home/dev/work/x' } } });
  assert.equal(bash('rm -f /tmp/into', into), null);
});

test('a safe folder reached through a symlink counts by its real path', () => {
  const context = posix({ folders: [{ path: '/home/dev/wt', label: '' }], fs: { links: { '/home/dev/wt': '/srv/wt' } } });
  assert.deepEqual(bash('rm -rf /home/dev/wt/lane', context), { path: '/home/dev/wt', label: '' });
  assert.deepEqual(bash('rm -rf /srv/wt/lane', context), { path: '/home/dev/wt', label: '' });
});

test('home, the data and config folders and what holds them keep the card, also through symlinks', () => {
  const tree = posix({ folders: [{ path: '/srv/trees', label: '' }] });
  assert.deepEqual(bash('rm -rf /srv/trees/x', tree), { path: '/srv/trees', label: '' });
  // Home, the data folder or the config folder linked into the safe folder:
  // the folder then holds them and allows nothing.
  for (const links of [{ '/home/dev': '/srv/trees/dev' }, { '/home/dev/.oar/data': '/srv/trees/data' }, { '/home/dev/.oar/config': '/srv/trees/cfg' }]) {
    const linked = posix({ folders: [{ path: '/srv/trees', label: '' }], fs: { links } });
    assert.equal(bash('rm -rf /srv/trees/x', linked), null, JSON.stringify(links));
    assert.equal(bash(`rm -rf ${Object.values(links)[0]}`, linked), null, JSON.stringify(links));
  }
  // A root is never strictly below a safe folder.
  assert.equal(bash('rm -rf /', posix({ folders: [{ path: '/srv/trees', label: '' }] })), null);
});

test('a safe folder that does not resolve, or was removed, allows nothing', () => {
  assert.equal(bash('rm -rf /home/dev/work/a', posix({ fs: { missing: ['/home/dev/work'] } })), null);
  assert.equal(bash('rm -rf /home/dev/work/a', posix({ folders: [] })), null);
  // A stored folder that holds home counts for nothing at check time.
  assert.equal(bash('rm -rf /home/dev/x', posix({ folders: [{ path: '/home', label: '' }] })), null);
  assert.equal(safeFolderForDelete('Bash', { command: 'rm -rf /home/dev/work/a' }, { ...POSIX }), null, 'no realpath');
});

test('only Bash and PowerShell are covered', () => {
  for (const tool of ['Write', 'Edit', 'Read', 'mcp__relay__relay_tool']) {
    assert.equal(safeFolderForDelete(tool, { command: 'rm -rf /home/dev/work/a', file_path: '/home/dev/work/a' }, posix()), null, tool);
  }
});

// ─── Windows ────────────────────────────────────────────────────────────────

const WIN = {
  folders: [{ path: 'C:\\Work\\Trees', label: 'Trees' }],
  homeDirs: ['C:\\Users\\dev'],
  dataDir: 'C:\\Users\\dev\\.oar\\data',
  configDir: 'C:\\Users\\dev\\.oar\\config',
  platform: 'win32',
};
// realpath on Windows answers the folder's own case.
function winRealpath(links = {}) {
  return (target) => {
    let resolved = path.win32.resolve(target);
    for (const [from, to] of Object.entries(links)) {
      if (resolved.toLowerCase() === from.toLowerCase() || resolved.toLowerCase().startsWith(`${from.toLowerCase()}\\`)) {
        resolved = to + resolved.slice(from.length);
      }
    }
    return resolved.replace(/^c:\\work\\trees/i, 'C:\\Work\\Trees');
  };
}
const win = (extra = {}) => ({ ...WIN, realpath: winRealpath(extra.links), ...extra });
const ps = (command, context = win()) => safeFolderForDelete('PowerShell', { command }, context);

test('Windows: drive letter and folder case do not matter', () => {
  assert.deepEqual(ps('Remove-Item -Recurse -Force -Path C:\\Work\\Trees\\lane'), { path: 'C:\\Work\\Trees', label: 'Trees' });
  assert.deepEqual(ps('remove-item -path c:\\work\\trees\\lane -recurse'), { path: 'C:\\Work\\Trees', label: 'Trees' });
  assert.deepEqual(ps('rm -LiteralPath "C:/WORK/TREES/lane [1]" -Force'), { path: 'C:\\Work\\Trees', label: 'Trees' });
  assert.deepEqual(safeFolderForDelete('Bash', { command: 'rm -rf C:/work/trees/lane' }, win()), { path: 'C:\\Work\\Trees', label: 'Trees' });
  assert.equal(ps('Remove-Item -Path c:\\WORK\\trees'), null, 'the folder itself, in another case');
  // The same where realpath keeps the case as written (a path not there yet).
  const asWritten = { ...WIN, realpath: (target) => path.win32.resolve(target) };
  assert.equal(ps('Remove-Item -Path c:\\WORK\\TREES', asWritten), null, 'the folder itself, as written');
  assert.deepEqual(ps('Remove-Item -Path c:\\WORK\\TREES\\lane', asWritten), { path: 'C:\\Work\\Trees', label: 'Trees' });
  assert.equal(ps('Remove-Item -Path C:\\Work\\Trees\\repo\\.Git'), null, '.git in another case');
  assert.equal(ps('Remove-Item -Path C:\\Work\\Trees\\repo\\.git.'), null, '.git with the dot Windows drops');
});

test('Windows: UNC, device, root-relative and drive-relative paths keep the card', () => {
  for (const target of ['\\\\server\\share\\Work\\Trees\\a', '\\\\?\\C:\\Work\\Trees\\a', '\\\\.\\C:\\Work\\Trees\\a', '//server/share/a', '\\Work\\Trees\\a', 'C:Work\\Trees\\a', 'C:\\Work\\Trees\\a:stream']) {
    assert.equal(ps(`Remove-Item -Path '${target}'`), null, target);
  }
  // A junction out of the folder.
  assert.equal(ps('Remove-Item -Path C:\\Work\\Trees\\out -Recurse', win({ links: { 'C:\\Work\\Trees\\out': 'C:\\Windows' } })), null);
  // A safe folder that resolves to a network share (a mapped drive) allows nothing.
  assert.equal(ps('Remove-Item -Path C:\\Work\\Trees\\a', win({ links: { 'C:\\Work\\Trees': '\\\\server\\share\\trees' } })), null);
  // A path that resolves to a network share.
  assert.equal(ps('Remove-Item -Path C:\\Work\\Trees\\net', win({ links: { 'C:\\Work\\Trees\\net': '\\\\server\\share' } })), null);
});

test('PowerShell: a positional path counts as -Path, before, between or after the switches', () => {
  const TREES = { path: 'C:\\Work\\Trees', label: 'Trees' };
  for (const command of [
    'Remove-Item C:\\Work\\Trees\\a',
    'Remove-Item -Recurse -Force C:\\Work\\Trees\\a',
    'Remove-Item -Recurse C:\\Work\\Trees\\a -Force',
    'Remove-Item C:\\Work\\Trees\\a -Recurse -Force',
    "Remove-Item -Recurse -Force 'C:\\Work\\Trees\\a b'",
    'Remove-Item -Recurse "C:\\Work\\Trees\\a" -Force',
    "Remove-Item 'C:\\Work\\Trees\\a' -Recurse",
  ]) {
    assert.deepEqual(ps(command), TREES, command);
  }
  assert.deepEqual(powerShellDeleteOperands('Remove-Item -Force /home/dev/work/a -Recurse', { platform: 'linux' }), ['/home/dev/work/a']);
  for (const command of [
    'Remove-Item C:\\Work\\Trees\\a -Path C:\\Work\\Trees\\b',
    'Remove-Item -LiteralPath C:\\Work\\Trees\\a C:\\Work\\Trees\\b',
    'Remove-Item C:\\Work\\Trees\\a C:\\Work\\Trees\\b',
    'Remove-Item -Recurse C:\\Work\\Trees\\a -Force C:\\Work\\Trees\\b',
    'Remove-Item -Recurse C:\\Work\\Trees\\*',
    'Remove-Item C:\\Work\\Trees\\a? -Force',
    "Remove-Item 'C:\\Work\\Trees\\[ab]'",
    'Remove-Item -Recurse C:\\Work\\Other\\a',
    'Remove-Item -Recurse C:\\Work\\Trees',
    'Remove-Item -Recurse Work\\Trees\\a',
    "Remove-Item C:\\Work\\Trees\\a '-Recurse'",
    "Remove-Item '-Recurse' C:\\Work\\Trees\\a",
    "Remove-Item \"-Force\"",
    "Remove-Item -Path '-x'",
  ]) {
    assert.equal(ps(command), null, command);
  }
});

test('PowerShell: anything but one Remove-Item with one path keeps the card', () => {
  for (const command of [
    'Remove-Item -Path C:\\Work\\Trees\\a; Remove-Item -Path C:\\Work\\Trees\\b',
    'Remove-Item -Path C:\\Work\\Trees\\a | Out-Null',
    'Remove-Item -Path $env:TEMP\\a',
    'Remove-Item -Path C:\\Work\\Trees\\`a',
    'Remove-Item -Path @(C:\\Work\\Trees\\a)',
    '& Remove-Item -Path C:\\Work\\Trees\\a',
    'Remove-Item -Path C:\\Work\\Trees\\* -Recurse',
    'Remove-Item -Path C:\\Work\\Trees\\a? -Recurse',
    'Remove-Item -Path C:\\Work\\Trees\\[ab]',
    'Remove-Item -LiteralPath C:\\Work\\Trees\\*',
    'Remove-Item -Path C:\\Work\\Trees\\a,C:\\Windows',
    'Remove-Item -Path C:\\Work\\Trees\\a -Path C:\\Work\\Trees\\b',
    'Remove-Item -Rec -Path C:\\Work\\Trees\\a',
    'Remove-Item -Pa C:\\Work\\Trees\\a',
    'Remove-Item -LP C:\\Work\\Trees\\a',
    'Remove-Item -Path:C:\\Work\\Trees\\a',
    'Remove-Item -Path C:\\Work\\Trees\\a -Exclude x',
    'Remove-Item -Path C:\\Work\\Trees\\a -Recurse:$false',
    'Remove-Item -Path {C:\\Work\\Trees\\a}',
    'Remove-Item –Path C:\\Work\\Trees\\a',
    "Remove-Item -Path 'C:\\Work\\Trees\\a''b'",
    "Remove-Item -Path C:\\Work\\Trees\\'a'",
    'Remove-Item -Path',
    'Remove-Item -Recurse',
    'cmd /c rd /s /q C:\\Work\\Trees\\a',
    'Get-ChildItem C:\\Work\\Trees | Remove-Item',
    'Remove-Item -Path C:\\Work\\Trees\\a # comment',
    'Remove-Item\t-Path C:\\Work\\Trees\\a',
  ]) {
    assert.equal(ps(command), null, command);
  }
  assert.equal(powerShellDeleteOperands('rm -Path /home/dev/work/a', { platform: 'linux' }), null, 'rm is no alias off Windows');
  assert.deepEqual(powerShellDeleteOperands('Remove-Item -Path /home/dev/work/a', { platform: 'linux' }), ['/home/dev/work/a']);
});

// ─── The setting ────────────────────────────────────────────────────────────

test('saving: a root, home, what holds home and the data or config folder are refused', () => {
  const context = { platform: 'linux', homeDirs: ['/home/dev'], dataDir: '/home/dev/.oar/data', configDir: '/home/dev/.oar/config', realpath: fakeRealpath() };
  for (const folder of ['/', '/home', '/home/dev', '/home/dev/.oar', '/home/dev/.oar/data', '/home/dev/.oar/data/x', '/home/dev/.oar/config', 'work', '~/work', '/home/dev/work/../x', '/home/dev/repo/.git']) {
    const parsed = parseSafeFoldersUpdate([{ path: folder }], context);
    assert.equal(parsed.ok, false, folder);
  }
  assert.match(safeFolderRefusal('/home', context), /home folder/);
  assert.match(safeFolderRefusal('/', context), /root/);
  // A folder that is home only through a symlink is refused too.
  const linked = { ...context, realpath: fakeRealpath({ links: { '/srv/me': '/home/dev' } }) };
  assert.equal(parseSafeFoldersUpdate([{ path: '/srv/me' }], linked).ok, false);
  // So is one that holds home or the data folder as they resolve.
  assert.equal(parseSafeFoldersUpdate([{ path: '/srv' }], { ...context, realpath: fakeRealpath({ links: { '/home/dev': '/srv/dev' } }) }).ok, false);
  assert.equal(parseSafeFoldersUpdate([{ path: '/srv' }], { ...context, realpath: fakeRealpath({ links: { '/home/dev/.oar/data': '/srv/data' } }) }).ok, false);
  const ok = parseSafeFoldersUpdate([{ path: '/home/dev/work/', label: ' Work ' }, '/home/dev/work', '/srv/trees'], context);
  assert.deepEqual(ok, { ok: true, folders: [{ path: '/home/dev/work', label: 'Work' }, { path: '/srv/trees', label: '' }] });
  assert.deepEqual(parseSafeFoldersUpdate([], context), { ok: true, folders: [] });
  assert.equal(parseSafeFoldersUpdate('/srv', context).ok, false);
  assert.equal(parseSafeFoldersUpdate(Array.from({ length: SAFE_FOLDERS_MAX + 1 }, (_, i) => `/srv/${i}`), context).ok, false);
  assert.equal(parseSafeFoldersUpdate([{ path: '/srv/x', label: 'x'.repeat(61) }], context).ok, false);
});

test('saving on Windows: drive roots, UNC paths and home in any case are refused', () => {
  const context = { platform: 'win32', homeDirs: ['C:\\Users\\dev'], dataDir: '', configDir: '', realpath: (p) => path.win32.resolve(p) };
  for (const folder of ['C:\\', 'd:/', 'c:\\users', 'C:\\USERS\\DEV', '\\\\server\\share\\x', '\\\\?\\C:\\x', '\\Work', 'C:Work']) {
    assert.equal(parseSafeFoldersUpdate([{ path: folder }], context).ok, false, folder);
  }
  assert.deepEqual(parseSafeFoldersUpdate(['c:\\work\\trees\\'], context), { ok: true, folders: [{ path: 'c:\\work\\trees', label: '' }] });
});

test('the stored list, the settings fields and the delivery read back only well-formed entries', () => {
  assert.deepEqual(readSafeFoldersSetting([{ path: '/srv/a', label: 'A' }, { path: '' }, 'x', null, { path: '/srv/b' }]), [
    { path: '/srv/a', label: 'A' },
    { path: '/srv/b', label: '' },
  ]);
  assert.deepEqual(readSafeFoldersSetting('nope'), []);
  assert.deepEqual(claudeSafeFoldersSettingsFields({}), { safeFolders: [], safeFoldersMax: SAFE_FOLDERS_MAX });
  const last = { folders: [{ path: '/srv/a', label: '' }], homeDir: '/home/dev', dataDir: '/d', configDir: '/c' };
  assert.equal(resolveDeliveredSafeFolders(last, {}), last, 'an older relay sends none: kept');
  assert.equal(resolveDeliveredSafeFolders(last, null), last);
  assert.deepEqual(resolveDeliveredSafeFolders(last, { claudeSafeFolders: { folders: [] } }).folders, [], 'removed');
});

test('bashDeleteOperands reads the operands after flags and --', () => {
  assert.deepEqual(bashDeleteOperands('rm -rf -- /a -b'), ['/a', '-b']);
  assert.equal(bashDeleteOperands('rm -rf'), null);
});

test('on the real filesystem a symlink out of the safe folder keeps the card', { skip: process.platform === 'win32' }, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'safe-folders-')));
  try {
    const safe = path.join(root, 'safe');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(path.join(safe, 'build'), { recursive: true });
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(safe, 'escape'));
    const context = { folders: [{ path: safe, label: '' }], homeDirs: ['/nonexistent-home'], dataDir: '', configDir: '', platform: 'linux', realpath: (p) => fs.realpathSync.native(p) };
    assert.deepEqual(bash(`rm -rf ${safe}/build`, context), { path: safe, label: '' });
    assert.equal(bash(`rm -rf ${safe}/escape/`, context), null);
    assert.equal(bash(`rm -rf ${safe}/escape/file`, context), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
