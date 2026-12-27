import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  agyPinnedDir,
  agyPrivateHome,
  agyProbeDir,
  ensureAgyPrivateHome,
  ensureAgyProbeDir,
  isAgyPrivatePath,
  agyUsageHome,
  ensureAgyUsageHome,
  windowsOwnerOnlyAclArgs,
  requireWindowsSystemTool,
  resolvedWindowsSystemRoot,
} from './agy-paths.mjs';
import { defaultWindowsUserSid, parseIcaclsSave, sddlGrantsUntrustedWrite } from './agy-binary.mjs';

const tempDirs = [];
after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-agy-paths-'));
  tempDirs.push(dir);
  return dir;
}

test('the private home, probe and pinned dirs sit under <dataDir>/gemini-plan', () => {
  const data = path.resolve('/srv/oar/data');
  assert.equal(agyPrivateHome(data), path.join(data, 'gemini-plan', 'home'));
  assert.equal(agyProbeDir(data), path.join(data, 'gemini-plan', 'probe'));
  assert.equal(agyPinnedDir(data, '9.9.9', 'linux_x64'), path.join(data, 'gemini-plan', 'bin', '9.9.9-linux_x64'));
  assert.throws(() => agyPinnedDir(data, '../x', 'linux_x64'), /bad pinned/);
  assert.throws(() => agyPrivateHome('relative'), /absolute/);
  assert.throws(() => agyPrivateHome(''), /absolute/);
});

test('isAgyPrivatePath matches the home and what is inside it only', () => {
  const data = path.resolve('/srv/oar/data');
  assert.equal(isAgyPrivatePath(agyPrivateHome(data)), true);
  assert.equal(isAgyPrivatePath(path.join(agyPrivateHome(data), 'x', 'y')), true);
  assert.equal(isAgyPrivatePath(agyProbeDir(data)), false);
  assert.equal(isAgyPrivatePath(path.join(data, 'gemini-plan')), false);
  assert.equal(isAgyPrivatePath(path.resolve('/home/dev/gemini-plan-notes/home')), false);
  // The quota check's HOME is a door into the home: private too.
  assert.equal(isAgyPrivatePath(agyUsageHome(data)), true);
  assert.equal(isAgyPrivatePath(path.join(agyUsageHome(data), '.gemini')), true);
});

test('the usage home is 0700 with .gemini linked to the private home; a stale link or folder is replaced, never followed', { skip: process.platform === 'win32' }, () => {
  const data = tempDir();
  const home = ensureAgyPrivateHome(data);
  const usageHome = ensureAgyUsageHome(data, home);
  assert.equal(usageHome, path.join(data, 'gemini-plan', 'usage-home'));
  assert.equal(fs.statSync(usageHome).mode & 0o777, 0o700);
  const link = path.join(usageHome, '.gemini');
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(fs.realpathSync(link), fs.realpathSync(home));
  // Again: left as it is.
  const before = fs.lstatSync(link).ino;
  ensureAgyUsageHome(data, home);
  assert.equal(fs.lstatSync(link).ino, before);
  assert.deepEqual(fs.readdirSync(home), [], 'nothing is written into the private home');
  // A link to somewhere else: replaced; the place it pointed at is untouched.
  const elsewhere = tempDir();
  fs.writeFileSync(path.join(elsewhere, 'keep.txt'), 'x');
  fs.rmSync(link);
  fs.symlinkSync(elsewhere, link, 'dir');
  ensureAgyUsageHome(data, home);
  assert.equal(fs.realpathSync(link), fs.realpathSync(home));
  assert.deepEqual(fs.readdirSync(elsewhere), ['keep.txt']);
  // A folder an older usage run made there: replaced by the link.
  fs.rmSync(link);
  fs.mkdirSync(path.join(link, 'antigravity-cli'), { recursive: true });
  ensureAgyUsageHome(data, home);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
});

test('on Windows the usage home link is a junction, with the profile folders', () => {
  const calls = [];
  const fake = {
    mkdirSync: (dir) => calls.push(['mkdir', dir]),
    chmodSync: () => calls.push(['chmod']),
    lstatSync: () => { throw Object.assign(new Error('none'), { code: 'ENOENT' }); },
    readlinkSync: () => '',
    rmSync: () => calls.push(['rm']),
    symlinkSync: (target, link, type) => calls.push(['link', target, link, type]),
  };
  const data = path.resolve('/srv/oar/data');
  const acl = [];
  const usageHome = ensureAgyUsageHome(data, path.join(data, 'gemini-plan', 'home'), { fsImpl: fake, platform: 'win32', env: { USERNAME: 'dev' }, runAcl: (args) => acl.push(args) });
  // Owner-only like the private home: agy usage writes its profile folders under it.
  assert.deepEqual(acl, [windowsOwnerOnlyAclArgs(usageHome, 'dev')]);
  assert.deepEqual(calls.at(-1), ['link', path.join(data, 'gemini-plan', 'home'), path.join(usageHome, '.gemini'), 'junction']);
  assert.ok(calls.some((call) => call[0] === 'mkdir' && call[1] === path.join(usageHome, 'AppData', 'Roaming')));
  assert.equal(calls.some((call) => call[0] === 'chmod' || call[0] === 'rm'), false);
  assert.throws(() => ensureAgyUsageHome(data, path.join(data, 'gemini-plan', 'home'), { fsImpl: fake, platform: 'win32', env: {}, runAcl: () => {} }), /USERNAME/);
});

test('the private home is created 0700 and an existing looser one is tightened', { skip: process.platform === 'win32' }, () => {
  const data = tempDir();
  const home = ensureAgyPrivateHome(data);
  assert.equal(fs.statSync(home).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(home), []);
  fs.chmodSync(home, 0o755);
  ensureAgyPrivateHome(data);
  assert.equal(fs.statSync(home).mode & 0o777, 0o700);
  assert.equal(fs.statSync(ensureAgyProbeDir(data)).isDirectory(), true);
});

test('on Windows the home gets an ACL for the relay user only', () => {
  const data = tempDir();
  const calls = [];
  const home = ensureAgyPrivateHome(data, { platform: 'win32', env: { USERNAME: 'dev' }, runAcl: (args) => calls.push(args) });
  assert.deepEqual(calls, [windowsOwnerOnlyAclArgs(home, 'dev')]);
  assert.deepEqual(windowsOwnerOnlyAclArgs('C:\\h', 'dev'), ['C:\\h', '/inheritance:r', '/grant:r', 'dev:(OI)(CI)F']);
  assert.throws(() => ensureAgyPrivateHome(tempDir(), { platform: 'win32', env: {}, runAcl: () => {} }), /USERNAME/);
});

test('the Windows system root is taken only as a drive path; UNC and drive-less paths fall back to C:\\Windows', () => {
  for (const root of ['C:\\Windows', 'D:\\WINNT', 'z:\\w']) {
    assert.equal(resolvedWindowsSystemRoot({ SystemRoot: root }), root, root);
  }
  assert.equal(resolvedWindowsSystemRoot({ windir: 'E:\\Win' }), 'E:\\Win');
  for (const root of ['\\\\host\\share\\Windows', '\\\\?\\C:\\Windows', '\\\\.\\C:\\Windows', '\\Windows', '/Windows', 'C:/Windows', 'C:', 'C:Windows', 'relative', ' C:\\Windows', '1:\\Windows']) {
    assert.equal(resolvedWindowsSystemRoot({ SystemRoot: root }), 'C:\\Windows', root);
    assert.equal(requireWindowsSystemTool('icacls', { env: { SystemRoot: root }, existsImpl: () => true }), 'C:\\Windows\\System32\\icacls.exe', root); // platform-agnostic: a string check
  }
  // A UNC SystemRoot never wins over the fallback, windir neither.
  assert.equal(resolvedWindowsSystemRoot({ SystemRoot: '\\\\host\\share', windir: 'D:\\Windows' }), 'C:\\Windows');
});

test('Windows system tools run by their System32 path, never by bare name', () => {
  const there = () => true;
  assert.equal(requireWindowsSystemTool('icacls', { env: { SystemRoot: 'C:\\Windows' }, existsImpl: there }), 'C:\\Windows\\System32\\icacls.exe'); // platform-agnostic: a string check
  assert.equal(requireWindowsSystemTool('whoami', { env: { SYSTEMROOT: 'E:\\Win' }, existsImpl: there }), 'E:\\Win\\System32\\whoami.exe'); // platform-agnostic: a string check
  for (const env of [{}, { SystemRoot: 'relative' }, { SystemRoot: '' }, { SystemRoot: 'C:' }, { SystemRoot: 'C:Windows' }]) {
    assert.equal(requireWindowsSystemTool('attrib', { env, existsImpl: there }), 'C:\\Windows\\System32\\attrib.exe', JSON.stringify(env)); // platform-agnostic: a string check
  }
  assert.equal(requireWindowsSystemTool('powershell', { env: { SystemRoot: 'C:\\Windows' }, existsImpl: there }), // platform-agnostic: a string check
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'); // platform-agnostic: a string check
  // Not where Windows keeps it: refused, never the bare name.
  assert.throws(() => requireWindowsSystemTool('icacls', { env: { SystemRoot: 'C:\\Windows' }, existsImpl: () => false }), /not found/); // platform-agnostic: a string check
  const dir = path.dirname(fileURLToPath(import.meta.url));
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.mjs') && !n.endsWith('.test.mjs'))) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.doesNotMatch(text, /spawn(?:Sync)?\(\s*['"](?:icacls|attrib|whoami|powershell)(?:\.exe)?['"]/i, `${name} spawns a system tool by bare name`);
    assert.doesNotMatch(text, /function windowsSystemTool\b/, `${name} keeps its own system tool lookup`);
  }
});

test('real Windows private home: the ACL the gate reads as owner-only', { skip: process.platform !== 'win32' }, () => {
  // host-platform: real icacls exists only on Windows
  const data = tempDir();
  const home = ensureAgyPrivateHome(data);
  const sddl = readAclForTest(home);
  assert.match(sddl, /^D:PAI?/, 'inheritance removed');
  assert.equal(sddlGrantsUntrustedWrite(sddl, { userSid: defaultWindowsUserSid() }), false, sddl);
  assert.deepEqual(fs.readdirSync(home).sort(), ['AppData']);
});

function readAclForTest(target) {
  const out = path.join(tempDir(), 'acl.txt');
  const result = spawnSync(requireWindowsSystemTool('icacls'), [target, '/save', out], { windowsHide: true, encoding: 'utf8', shell: false });
  assert.equal(result.status, 0, result.stdout);
  return parseIcaclsSave(fs.readFileSync(out));
}

// Source shape: only agy-paths.mjs (mkdir of OAR's own dirs) and
// agy-binary.mjs (the binary and its pinned copy) import fs; no other module
// joins a path into the private home; no module names agy's own state files.
test('source shape: fs only where the plan allows it, no path into the agy home elsewhere', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const sources = fs.readdirSync(dir).filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs'));
  assert.ok(sources.length >= 8);
  const FS_ALLOWED = new Set(['agy-paths.mjs', 'agy-binary.mjs']);
  for (const name of sources) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    const importsFs = /from\s+['"](?:node:)?fs(?:\/promises)?['"]|require\(\s*['"](?:node:)?fs/.test(text);
    assert.equal(importsFs, FS_ALLOWED.has(name), `${name} fs import`);
    if (name !== 'agy-paths.mjs') {
      assert.doesNotMatch(text, /AGY_HOME_DIR_NAME|['"]home['"]\s*\)/, `${name} joins into the agy home`);
    }
    // The one exception: agy-paths.mjs names the usage home's `.gemini` link
    // (to the private home, never a file in it), on exactly this line.
    const LINK_LINE = "const AGY_DEFAULT_GEMINI_DIR = '.gemini';";
    const checked = name === 'agy-paths.mjs' ? text.split(LINK_LINE).join('') : text;
    if (name === 'agy-paths.mjs') assert.equal(text.split(LINK_LINE).length, 2, 'the link line appears once');
    assert.doesNotMatch(checked, /oauth_creds|credentials\.json|token\.json|\.gemini['"/\\]/i, `${name} names an agy state file`);
  }
});

test('a link planted as the usage home is removed, never followed: what it points at survives', { skip: process.platform === 'win32' }, () => {
  const data = tempDir();
  const home = ensureAgyPrivateHome(data);
  const elsewhere = path.join(tempDir(), 'someone-else');
  fs.mkdirSync(path.join(elsewhere, '.gemini'), { recursive: true });
  fs.writeFileSync(path.join(elsewhere, '.gemini', 'keep.txt'), 'keep');
  fs.chmodSync(elsewhere, 0o755);
  const usageHome = agyUsageHome(data);
  fs.symlinkSync(elsewhere, usageHome, 'dir');
  ensureAgyUsageHome(data, home);
  assert.equal(fs.lstatSync(usageHome).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(usageHome).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(elsewhere, '.gemini', 'keep.txt'), 'utf8'), 'keep');
  assert.equal(fs.lstatSync(path.join(elsewhere, '.gemini')).isDirectory(), true);
  assert.equal(fs.statSync(elsewhere).mode & 0o777, 0o755);
  assert.equal(path.resolve(usageHome, fs.readlinkSync(path.join(usageHome, '.gemini'))), path.resolve(home));
  // A file in its place is replaced by the folder too.
  fs.rmSync(usageHome, { recursive: true, force: true });
  fs.writeFileSync(usageHome, 'x');
  ensureAgyUsageHome(data, home);
  assert.equal(fs.lstatSync(usageHome).isDirectory(), true);
});
