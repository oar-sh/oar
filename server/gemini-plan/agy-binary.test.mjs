import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { AGY_ALLOW_LIST, AGY_CPU_FLAGS, AGY_INSTALL, GEMINI_PLAN_CODES, agyRequiredCpuFlags, supportedAgyVersions } from '../../shared/gemini-plan.mjs';
import {
  AGY_CPU_UNSUPPORTED_MESSAGE,
  agyHashGuidance,
  checkAgentInfo,
  checkAgyCpu,
  classifyAgyExit,
  agyOwnerTrusted,
  checkAgyPermissions,
  classifySpawnError,
  createAgyHashCache,
  defaultAgyInstallPath,
  defaultWindowsUserSid,
  ensureAgyPinnedCopy,
  locateAgy,
  parseWindowsOwners,
  parseIcaclsSave,
  resolveAgyBinary,
  sddlOwner,
  sddlGrantsUntrustedWrite,
  verifyAgyFile,
  windowsOwnerCommand,
  windowsOwnerEnv,
} from './agy-binary.mjs';
import { agyPlatformKey } from '../../shared/gemini-plan.mjs';

const posix = process.platform !== 'win32'; // host-platform: these tests make real files and modes
const windows = process.platform === 'win32'; // host-platform: real icacls, attrib and whoami exist only on Windows
const ACL_FIXTURE = JSON.parse(fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'tests', 'fixtures', 'icacls-agy-acls.json'), 'utf8'));
const tempDirs = [];
after(() => {
  for (const dir of tempDirs) {
    if (windows) {
      // The pinned copy and the ACL cases lock files and folders; as their owner the test may reset them.
      spawnSync('icacls', [dir, '/reset', '/T', '/C', '/Q'], { windowsHide: true });
      spawnSync('attrib', ['-R', path.join(dir, '*'), '/S', '/D'], { windowsHide: true });
    }
    try { fs.chmodSync(dir, 0o700); } catch {}
    for (const sub of fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }) : []) {
      try { fs.chmodSync(path.join(dir, String(sub)), 0o700); } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function icacls(...args) {
  const result = spawnSync('icacls', args, { windowsHide: true, encoding: 'utf8' });
  assert.equal(result.status, 0, `icacls ${args.join(' ')}: ${result.stdout}${result.stderr}`);
}

/**
 * A temp dir. On Windows it gets an owner-only ACL (the relay user, by SID),
 * as under the user's profile: a temp dir on a data drive inherits write
 * rights for Users from the drive root, which the gate rightly refuses.
 */
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-agy-bin-'));
  tempDirs.push(dir);
  if (windows) icacls(dir, '/inheritance:r', '/grant:r', `*${defaultWindowsUserSid()}:(OI)(CI)(F)`);
  return dir;
}

const KEY = agyPlatformKey(process.platform, process.arch); // host-platform: the fake list names this host's row

/** A fake agy file and an allow-list that names its hash for this platform. */
function fakeAgy({ content = 'fake agy build 9.9.9\n', mode = 0o755, version = '9.9.9' } = {}) {
  const dir = tempDir();
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { mode: 0o755 });
  fs.chmodSync(bin, 0o755);
  const file = path.join(bin, posix ? 'agy' : 'agy.exe');
  fs.writeFileSync(file, content);
  fs.chmodSync(file, mode);
  const sha = crypto.createHash('sha256').update(content).digest('hex');
  const allowList = [{ version, platform: KEY, archiveSha256: null, binarySha256: sha }];
  return { dir, bin, file, sha, allowList };
}

test('locate: a set path is used alone; a missing set path never falls back', () => {
  const { file } = fakeAgy();
  const found = locateAgy({ settingPath: file, env: { PATH: '' }, homedir: '/nonexistent' });
  assert.equal(found.found, true);
  assert.equal(found.source, 'setting');
  assert.equal(found.realPath, fs.realpathSync(file));
  const missing = locateAgy({ settingPath: path.join(path.dirname(file), 'gone'), env: { PATH: path.dirname(file) }, homedir: '/nonexistent' });
  assert.equal(missing.found, false);
  assert.equal(missing.source, 'setting');
  assert.equal(locateAgy({ settingPath: 'relative/agy', env: { PATH: '' } }).found, false);
});

test('locate: the official install location first, then PATH; links resolve to the real file', { skip: !posix }, () => {
  const { dir, file } = fakeAgy();
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
  fs.symlinkSync(file, path.join(home, '.local', 'bin', 'agy'));
  const installed = locateAgy({ env: { PATH: '' }, homedir: home, platform: 'linux' });
  assert.equal(installed.source, 'install');
  assert.equal(installed.realPath, fs.realpathSync(file));
  const onPath = locateAgy({ env: { PATH: `relative:${path.dirname(file)}` }, homedir: path.join(dir, 'nobody'), platform: 'linux' });
  assert.equal(onPath.source, 'path');
  assert.deepEqual(locateAgy({ env: { PATH: '' }, homedir: path.join(dir, 'nobody'), platform: 'linux' }), { found: false, path: '', source: 'none' });
});

test('real Windows locate: LOCALAPPDATA\\agy\\bin\\agy.exe first, then PATH (Path, ; separated), only agy.exe', { skip: !windows }, () => {
  const { dir, file } = fakeAgy();
  const local = path.join(dir, 'Local');
  fs.mkdirSync(path.join(local, 'agy', 'bin'), { recursive: true });
  const installed = path.join(local, 'agy', 'bin', 'agy.exe');
  fs.copyFileSync(file, installed);
  const both = locateAgy({ env: { LOCALAPPDATA: local, Path: `relative;${path.dirname(file)}` } });
  assert.equal(both.source, 'install');
  assert.equal(both.realPath, fs.realpathSync(installed));
  fs.rmSync(installed);
  const onPath = locateAgy({ env: { LOCALAPPDATA: local, Path: `relative;${path.dirname(file)}` } });
  assert.equal(onPath.source, 'path');
  assert.equal(onPath.realPath, fs.realpathSync(file));
  // No shim: an agy.cmd or agy on PATH is not agy.
  const shims = path.join(dir, 'shims');
  fs.mkdirSync(shims);
  fs.writeFileSync(path.join(shims, 'agy.cmd'), '@echo off');
  fs.writeFileSync(path.join(shims, 'agy'), 'x');
  assert.deepEqual(locateAgy({ env: { LOCALAPPDATA: local, Path: shims } }), { found: false, path: '', source: 'none' });
});

test('the Windows install location is under LOCALAPPDATA', () => {
  assert.equal(defaultAgyInstallPath({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' } }),
    'C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe');
  assert.equal(defaultAgyInstallPath({ platform: 'win32', env: {} }), '');
  assert.equal(defaultAgyInstallPath({ platform: 'linux', homedir: '/home/dev' }), '/home/dev/.local/bin/agy');
});

test('verify: the allow-listed hash passes', { skip: !KEY }, () => {
  const { file, allowList } = fakeAgy();
  const result = verifyAgyFile(fs.realpathSync(file), { allowList, hashCache: createAgyHashCache() });
  assert.equal(result.ok, true);
  assert.equal(result.entry.version, '9.9.9');
});

test('verify: an unknown hash is agy_hash; the real list refuses a fake build', { skip: !KEY }, () => {
  const { file } = fakeAgy();
  const result = verifyAgyFile(file, { hashCache: createAgyHashCache() });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'gemini-plan.agy_hash');
  assert.ok(result.message.includes(`supported: ${supportedAgyVersions().join(', ')}`), result.message);
  // What to do: each version's official release page and Google's installer.
  assert.ok(result.message.endsWith(agyHashGuidance(process.platform)), result.message); // host-platform: verifyAgyFile checked the host's own file
});

test('the agy_hash guidance names every allowed version, its release page on Google\'s GitHub, and the install command', () => {
  for (const platform of ['linux', 'darwin', 'win32']) {
    const text = agyHashGuidance(platform);
    for (const version of supportedAgyVersions()) {
      assert.ok(text.includes(`${version}: https://github.com/google-antigravity/antigravity-cli/releases/tag/${version}`), `${platform} ${version}`);
    }
    assert.ok(text.endsWith(platform === 'win32' ? AGY_INSTALL.commands.windows : AGY_INSTALL.commands.posix), platform);
    // Only Google's own hosts.
    const hosts = [...text.matchAll(/https:\/\/[^\s,)]+/g)].map((m) => new URL(m[0]));
    assert.ok(hosts.length >= supportedAgyVersions().length + 1);
    for (const url of hosts) {
      assert.ok(url.host === 'antigravity.google' || (url.host === 'github.com' && url.pathname.startsWith('/google-antigravity/')), url.href);
    }
  }
});

test('verify: a platform with no binary hash fails closed before hashing', () => {
  const { file, sha } = fakeAgy();
  let hashed = 0;
  const hashCache = createAgyHashCache({ hashFile: () => { hashed += 1; return sha; } });
  const allowList = [{ version: '9.9.9', platform: KEY, archiveSha256: null, binarySha256: null }];
  const result = verifyAgyFile(file, { allowList, hashCache });
  assert.equal(result.code, 'gemini-plan.agy_hash');
  assert.equal(hashed, 0);
});

test('an update under us changes the hash and the next check refuses', { skip: !KEY }, () => {
  const { file, allowList } = fakeAgy();
  const hashCache = createAgyHashCache();
  assert.equal(verifyAgyFile(file, { allowList, hashCache }).ok, true);
  fs.writeFileSync(file, 'fake agy build 1.6.9\n');
  const later = new Date(Date.now() + 5_000);
  fs.utimesSync(file, later, later);
  assert.equal(verifyAgyFile(file, { allowList, hashCache }).code, 'gemini-plan.agy_hash');
});

test('the hash cache re-hashes when dev, ino, size, mtime or ctime change, not otherwise', () => {
  let calls = 0;
  const cache = createAgyHashCache({ hashFile: () => { calls += 1; return `h${calls}`; } });
  const stat = { dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5 };
  assert.equal(cache.hash('/x', stat), 'h1');
  assert.equal(cache.hash('/x', { ...stat }), 'h1');
  for (const change of [{ dev: 9 }, { ino: 9 }, { size: 9 }, { mtimeMs: 9 }, { ctimeMs: 9 }]) cache.hash('/x', { ...stat, ...change });
  assert.equal(calls, 6);
  // Each field alone, from the same cached state.
  for (const change of [{ dev: 8 }, { ino: 8 }, { size: 8 }, { mtimeMs: 8 }, { ctimeMs: 8 }]) {
    const one = createAgyHashCache({ hashFile: () => { calls += 1; return 'x'; } });
    one.hash('/y', stat);
    const before = calls;
    one.hash('/y', { ...stat, ...change });
    assert.equal(calls, before + 1, JSON.stringify(change));
  }
});

test('a group- or other-writable file or folder is agy_writable', { skip: !posix }, () => {
  for (const [what, set] of [['file', (f) => fs.chmodSync(f.file, 0o775)], ['other', (f) => fs.chmodSync(f.file, 0o757)],
    ['dir', (f) => fs.chmodSync(f.bin, 0o775)]]) {
    const fake = fakeAgy();
    set(fake);
    const result = verifyAgyFile(fake.file, { allowList: fake.allowList, hashCache: createAgyHashCache() });
    assert.equal(result.code, 'gemini-plan.agy_writable', what);
  }
});

test('POSIX owner: agy and its folder must belong to the relay user or root', () => {
  const me = 1000;
  const fakeFs = (fileUid, dirUid, { fileMode = 0o755, dirMode = 0o755 } = {}) => ({
    statSync: (target) => (target === '/opt/agy/bin/agy'
      ? { uid: fileUid, mode: fileMode, isFile: () => true }
      : { uid: dirUid, mode: dirMode, isFile: () => false }),
    accessSync: () => {},
  });
  const check = (fsImpl, userUid = me) => checkAgyPermissions('/opt/agy/bin/agy', { platform: 'linux', fsImpl, userUid });
  assert.equal(check(fakeFs(me, me)), null);
  assert.equal(check(fakeFs(0, 0)), null);
  assert.equal(check(fakeFs(me, 0)), null);
  assert.equal(check(fakeFs(0, me)), null);
  const file = check(fakeFs(1001, me));
  assert.equal(file.code, 'gemini-plan.agy_writable');
  assert.match(file.message, /owned by another user \(uid 1001\)/);
  assert.equal(file.path, '/opt/agy/bin/agy');
  const dir = check(fakeFs(me, 1001));
  assert.equal(dir.code, 'gemini-plan.agy_writable');
  assert.equal(dir.path, '/opt/agy/bin');
  // Another owner is refused even when nobody else may write.
  assert.equal(check(fakeFs(1001, me, { fileMode: 0o500 })).code, 'gemini-plan.agy_writable');
  // The group/other checks still apply to an own file.
  assert.match(check(fakeFs(me, me, { fileMode: 0o775 })).message, /writable by group or other/);
  // An unreadable uid fails closed.
  for (const bad of [null, Number.NaN, 1.5, -1, 'dev', () => { throw new Error('no getuid'); }]) {
    assert.match(check(fakeFs(me, me), bad).message, /uid could not be read/, String(bad));
  }
});

test('a file without execute permission is agy_not_executable', { skip: !posix }, () => {
  const fake = fakeAgy({ mode: 0o644 });
  assert.equal(checkAgyPermissions(fake.file).code, 'gemini-plan.agy_not_executable');
  const dir = tempDir();
  assert.equal(checkAgyPermissions(dir).code, 'gemini-plan.agy_not_executable');
  assert.equal(checkAgyPermissions(path.join(dir, 'none')).code, 'gemini-plan.agy_missing');
});

test('Windows ACLs: every recorded icacls case is decided from its SDDL alone', () => {
  const { userSid, cases } = ACL_FIXTURE;
  assert.ok(cases.length >= 14);
  assert.ok(cases.some((c) => c.writable) && cases.some((c) => !c.writable));
  for (const c of cases) {
    assert.equal(sddlGrantsUntrustedWrite(c.sddl, { userSid }), c.writable, c.name);
    // SIDs compare without regard to case.
    assert.equal(sddlGrantsUntrustedWrite(c.sddl, { userSid: userSid.toLowerCase() }), c.writable, `${c.name} (sid case)`);
    // The display is not SDDL: fed to the parser, it is refused, never read as names.
    assert.equal(sddlGrantsUntrustedWrite(c.display.join('\n'), { userSid }), true, `${c.name} (display)`);
  }
  // Without the relay user's SID, its own full-control entry is someone else's write.
  const ownerOnly = cases.find((c) => c.name.startsWith('owner-only folder'));
  assert.equal(sddlGrantsUntrustedWrite(ownerOnly.sddl, { userSid: 'S-1-5-21-9-9-9-1001' }), true);
  assert.equal(sddlGrantsUntrustedWrite(ownerOnly.sddl), true);
});

test('Windows ACLs: rights in letters or hex, entry types, and anything unparsed fail closed', () => {
  const me = 'S-1-5-21-1000000001-1000000002-1000000003-1001';
  const decide = (sddl) => sddlGrantsUntrustedWrite(sddl, { userSid: me });
  // Read and execute for the broad groups, in both spellings, is fine.
  assert.equal(decide('D:PAI(A;;FRFX;;;WD)(A;;0x1200a9;;;BU)(A;;GRGX;;;AU)'), false);
  // Every single write-type right for a broad group refuses.
  for (const rights of ['FA', 'FW', 'GA', 'GW', 'WD', 'WO', 'SD', 'DC', 'LC', 'RP', 'DT', 'CR', '0x2', '0x4', '0x10', '0x40',
    '0x100', '0x10000', '0x40000', '0x80000', '0x2000000', '0x10000000', '0x40000000']) {
    for (const sid of ['WD', 'BU', 'AU', 'S-1-1-0', 'S-1-5-32-545', 'S-1-5-11', 'IU', 'S-1-5-21-2000000001-2000000002-2000000003-1003']) {
      assert.equal(decide(`D:PAI(A;;FA;;;${me})(A;;${rights};;;${sid})`), true, `${rights} for ${sid}`);
    }
  }
  // Trusted writers: the relay user, SYSTEM, Administrators, TrustedInstaller, CREATOR OWNER.
  assert.equal(decide(`D:PAI(A;;FA;;;${me})(A;;FA;;;SY)(A;;FA;;;S-1-5-18)(A;;FA;;;BA)(A;;FA;;;S-1-5-32-544)`
    + '(A;OICIIO;FA;;;CO)(A;;FA;;;S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464)'), false);
  // Inherit-only and object/callback allow entries still count.
  assert.equal(decide('D:PAI(A;OICIIO;0x1301bf;;;BU)'), true);
  assert.equal(decide('D:PAI(OA;;FA;;;BU)'), true);
  assert.equal(decide('D:PAI(XA;;FA;;;BU)'), true);
  // A deny never makes an allow safe, and is not a grant itself.
  assert.equal(decide('D:PAI(D;;FA;;;BU)(A;;FA;;;BU)'), true);
  assert.equal(decide('D:PAI(D;;FA;;;WD)'), false);
  // Owner and group parts before the DACL, a SACL after it.
  assert.equal(decide(`O:BAG:DUD:PAI(A;;FA;;;${me})S:AI(AU;FA;FA;;;WD)`), false);
  assert.equal(decide('O:BAG:DUD:PAI(A;;FA;;;BU)S:AI(AU;FA;FA;;;WD)'), true);
  // An empty DACL grants nothing; a null DACL grants everything.
  assert.equal(decide('D:P'), false);
  assert.equal(decide('D:NO_ACCESS_CONTROL'), true);
  // Unparsed: no DACL, a cut entry, unknown rights, an unknown entry type, too few fields.
  for (const bad of ['', 'Everyone:(F)', `D:PAI(A;;FA;;;${me})(A;;FA;;;BU`, 'D:PAI(A;;ZZ;;;WD)', 'D:PAI(A;;F;;;WD)',
    'D:PAI(Q;;FR;;;WD)', 'D:PAI(A;;FR;;WD)', 'D:PAI(A;;0xZZ;;;WD)']) {
    assert.equal(decide(bad), true, JSON.stringify(bad));
  }
});

test('icacls /save files are read as UTF-16, with or without a BOM, first line the name', () => {
  const sddl = 'D:PAI(A;;0x1200a9;;;S-1-5-21-1000000001-1000000002-1000000003-1001)';
  assert.equal(parseIcaclsSave(Buffer.from(`agy.exe\r\n${sddl}\r\n`, 'utf16le')), sddl);
  assert.equal(parseIcaclsSave(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`agy.exe\r\n${sddl}\r\n`, 'utf16le')])), sddl);
  // A file named like a DACL is still the name line.
  assert.equal(parseIcaclsSave(Buffer.from(`D:x\r\n${sddl}\r\n`, 'utf16le')), sddl);
  assert.throws(() => parseIcaclsSave(Buffer.from('agy.exe\r\n', 'utf16le')), /no DACL/);
});

test('checkAgyPermissions on Windows refuses a writable file or folder, and an unreadable ACL or SID', () => {
  const fake = fakeAgy();
  const me = ACL_FIXTURE.userSid;
  const byName = (prefix) => ACL_FIXTURE.cases.find((c) => c.name.startsWith(prefix)).sddl;
  const ownerOnly = byName('owner-only folder');
  const opts = (fileAcl, dirAcl = ownerOnly, userSid = me) => ({
    platform: 'win32', userSid, readAcl: (target) => (target === fake.file ? fileAcl : dirAcl), readOwners: () => [me, me],
  });
  assert.equal(checkAgyPermissions(fake.file, opts(byName('owner-only file'))), null);
  assert.equal(checkAgyPermissions(fake.file, opts(byName('pinned copy'))), null);
  assert.equal(checkAgyPermissions(fake.file, opts(byName('read-only file'), byName('read-only folder'))), null);
  const writableFile = checkAgyPermissions(fake.file, opts(byName('file inheriting Users')));
  assert.equal(writableFile.code, 'gemini-plan.agy_writable');
  assert.equal(writableFile.path, fake.file);
  const writableDir = checkAgyPermissions(fake.file, opts(byName('owner-only file'), byName('folder with Users:(AD)')));
  assert.equal(writableDir.code, 'gemini-plan.agy_writable');
  assert.equal(writableDir.path, fake.bin);
  assert.equal(checkAgyPermissions(fake.file, { platform: 'win32', userSid: me, readOwners: () => [me, me], readAcl: () => { throw new Error('no'); } }).code,
    'gemini-plan.agy_writable');
  assert.equal(checkAgyPermissions(fake.file, opts(ownerOnly, ownerOnly, () => { throw new Error('no whoami'); })).code,
    'gemini-plan.agy_writable');
  assert.equal(checkAgyPermissions(fake.file, opts(ownerOnly, ownerOnly, 'dev')).code, 'gemini-plan.agy_writable');
});

test('Windows owner: only the relay user, SYSTEM, Administrators or TrustedInstaller may own agy and its folder', () => {
  const fake = fakeAgy();
  const me = 'S-1-5-21-1000000001-1000000002-1000000003-1001';
  const other = 'S-1-5-21-1000000001-1000000002-1000000003-1002';
  const ownerOnly = ACL_FIXTURE.cases.find((c) => c.name.startsWith('owner-only folder')).sddl.replace(new RegExp(ACL_FIXTURE.userSid, 'g'), me);
  const check = (owners) => checkAgyPermissions(fake.file, { platform: 'win32', userSid: me, readAcl: () => ownerOnly, readOwners: () => owners });
  for (const owner of [me, me.toLowerCase(), 'SY', 'S-1-5-18', 'BA', 'S-1-5-32-544',
    'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464']) {
    assert.equal(check([owner, owner]), null, owner);
  }
  for (const [owners, at] of [
    [[other, me], fake.file], [[me, other], fake.bin], [['CO', me], fake.file], [['S-1-3-0', me], fake.file],
    [['BU', me], fake.file], [['WD', me], fake.file], [['AU', me], fake.file], [['', me], fake.file],
  ]) {
    const refused = check(owners);
    assert.equal(refused?.code, 'gemini-plan.agy_writable', JSON.stringify(owners));
    assert.equal(refused.path, at, JSON.stringify(owners));
  }
  for (const owners of [[me], [], null, 'S-1-5-18']) assert.equal(check(owners)?.code, 'gemini-plan.agy_writable', JSON.stringify(owners));
  assert.equal(checkAgyPermissions(fake.file, { platform: 'win32', userSid: me, readAcl: () => ownerOnly, readOwners: () => { throw new Error('no powershell'); } }).code,
    'gemini-plan.agy_writable');
});

test('Windows owner parsing: Get-Acl SDDL lines by SID or alias, anything else refused', () => {
  const me = 'S-1-5-21-1000000001-1000000002-1000000003-1001';
  assert.equal(sddlOwner(`O:${me}G:${me}D:PAI(A;;FA;;;${me})`), me);
  assert.equal(sddlOwner('O:BAG:SYD:PAI(A;;FA;;;SY)'), 'BA');
  assert.equal(sddlOwner('o:syg:syd:(a;;fa;;;sy)'), 'SY');
  assert.equal(sddlOwner('O:S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464G:SY'), 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464');
  for (const bad of ['', 'D:PAI(A;;FA;;;SY)', 'G:SYD:(A;;FA;;;SY)', 'O:EXAMPLE\\devG:SY', 'O:S-1G:SY', 'O:BAXG:SY', 'Besitzer: EXAMPLE\\dev']) {
    assert.equal(sddlOwner(bad), '', bad);
  }
  const out = `O:${me}G:${me}D:PAI(A;;FA;;;${me})\r\nO:BAG:SYD:PAI(A;;FA;;;BA)\r\n`;
  assert.deepEqual(parseWindowsOwners(out, 2), [me, 'BA']);
  assert.throws(() => parseWindowsOwners(`O:${me}G:SY\r\n`, 2), /every path/);
  assert.throws(() => parseWindowsOwners('Get-Acl : Zugriff verweigert\r\nD:PAI\r\n', 2), /without an owner/);
  assert.equal(agyOwnerTrusted('CO', { userSid: me }), false);
  assert.equal(agyOwnerTrusted(me.toLowerCase(), { userSid: me }), true);
  assert.equal(agyOwnerTrusted('', { userSid: '' }), false);
});

test('Windows owner read: PowerShell by its System32 path, no shell, the paths in the environment only', () => {
  const targets = ['C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe', 'C:\\Users\\dev\\AppData\\Local\\agy\\bin']; // platform-agnostic: a string check
  const call = windowsOwnerCommand(targets, { env: { SystemRoot: 'C:\\Windows', Path: 'C:\\Windows\\system32' }, existsImpl: () => true }); // platform-agnostic: a string check
  assert.equal(call.command, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'); // platform-agnostic: a string check
  assert.deepEqual(call.args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']);
  assert.equal(call.args.length, 5);
  assert.match(call.args[4], /Get-Acl -LiteralPath \$p\)\.Sddl/);
  for (const target of targets) assert.equal(call.args[4].includes(target), false);
  assert.equal(call.options.shell, false);
  assert.equal(call.options.env.OAR_AGY_OWNER_PATHS, targets.join('\n'));
  assert.throws(() => windowsOwnerCommand(targets, { env: { SystemRoot: 'C:\\Windows' }, existsImpl: () => false }), /not found/); // platform-agnostic: a string check
});

test('Windows owner read: the child env is exactly the system root, Windows PowerShell modules and the paths', () => {
  const targets = ['D:\\Win\\agy\\agy.exe', 'D:\\Win\\agy']; // platform-agnostic: a string check
  const call = windowsOwnerCommand(targets, { env: { SystemRoot: 'D:\\Win' }, existsImpl: () => true }); // platform-agnostic: a string check
  assert.equal(call.command, 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'); // platform-agnostic: a string check
  assert.deepEqual(call.args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']);
  assert.deepEqual(call.options.env, {
    SystemRoot: 'D:\\Win', // platform-agnostic: a string check
    windir: 'D:\\Win', // platform-agnostic: a string check
    PSModulePath: 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\Modules', // platform-agnostic: a string check
    OAR_AGY_OWNER_PATHS: targets.join('\n'),
  });
  assert.deepEqual(windowsOwnerEnv(targets, { SystemRoot: 'Windows' }).PSModulePath, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules'); // platform-agnostic: a string check
});

test('Windows owner read: no parent variable reaches the PowerShell child', () => {
  const parent = {
    SystemRoot: 'C:\\Windows', // platform-agnostic: a string check
    PSModulePath: 'C:\\Users\\dev\\Documents\\PowerShell\\Modules;C:\\Program Files\\PowerShell\\7\\Modules', // platform-agnostic: a string check
    OAR_AGENT_TOKEN: 'fake-token-not-real',
    COPILOT_WEB_RELAY_SECRET: 'fake-secret-not-real',
    COPILOT_WEB_RELAY_TOKEN: 'fake-secret-not-real-2',
    OAR_SESSION_TOKEN: 'fake-token-not-real-2',
    OPENAI_API_KEY: 'fake-key-not-real-openai',
    GEMINI_API_KEY: 'fake-key-not-real-gemini',
    GOOGLE_API_KEY: 'fake-key-not-real-google',
    ANTHROPIC_API_KEY: 'fake-key-not-real-anthropic',
    TEMP: 'C:\\Users\\dev\\AppData\\Local\\Temp', // platform-agnostic: a string check
    Path: 'C:\\Users\\dev\\bin', // platform-agnostic: a string check
    USERPROFILE: 'C:\\Users\\dev', // platform-agnostic: a string check
  };
  const { env } = windowsOwnerCommand(['C:\\a\\agy.exe', 'C:\\a'], { env: parent, existsImpl: () => true }).options; // platform-agnostic: a string check
  assert.deepEqual(Object.keys(env).sort(), ['OAR_AGY_OWNER_PATHS', 'PSModulePath', 'SystemRoot', 'windir']);
  assert.equal(env.PSModulePath, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules'); // platform-agnostic: a string check
  const values = Object.values(env).join('\n');
  assert.doesNotMatch(values, /fake-|PowerShell\\7|Documents|Users\\dev/);
});

test('Windows owner read: Get-Acl is called by its module-qualified name only', () => {
  const script = windowsOwnerCommand(['C:\\a\\agy.exe', 'C:\\a'], { env: { SystemRoot: 'C:\\Windows' }, existsImpl: () => true }).args[4]; // platform-agnostic: a string check
  assert.match(script, /\(Microsoft\.PowerShell\.Security\\Get-Acl -LiteralPath \$p\)\.Sddl/);
  assert.equal(script.match(/Get-Acl/g).length, 1);
});

test('real Windows ACLs: owner-only and read-only pass, every write for others is agy_writable', { skip: !windows }, () => {
  const me = defaultWindowsUserSid();
  assert.match(me, /^S-1-5-21-/);
  const root = tempDir();
  const make = (name, dirGrants = [], fileGrants = [], { readOnly = false, deny = [] } = {}) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    const file = path.join(dir, 'agy.exe');
    fs.writeFileSync(file, 'x');
    icacls(dir, '/inheritance:r', '/grant:r', `*${me}:(OI)(CI)(F)`, ...dirGrants.flatMap((g) => ['/grant', g]));
    icacls(file, '/reset');
    for (const g of fileGrants) icacls(file, '/grant', g);
    for (const g of deny) icacls(file, '/deny', g);
    if (readOnly) spawnSync('attrib', ['+R', file], { windowsHide: true });
    return file;
  };
  // Grants by SID: the same on every system language.
  const cases = [
    ['owner-only', make('owner-only', ['*S-1-5-18:(OI)(CI)(F)', '*S-1-5-32-544:(OI)(CI)(F)']), null],
    ['read-only', make('read-only', ['*S-1-5-32-545:(OI)(CI)(RX)', '*S-1-1-0:(OI)(CI)(R)'], [], { readOnly: true }), null],
    ['deny write', make('deny', [], [], { deny: ['*S-1-5-32-545:(W)'] }), null],
    ['users write', make('users-write', [], ['*S-1-5-32-545:(W)']), 'file'],
    ['everyone modify', make('everyone-modify', [], ['*S-1-1-0:(M)']), 'file'],
    ['authenticated users full folder', make('authusers', ['*S-1-5-11:(F)']), 'dir'],
    ['inherited write', make('inherited', ['*S-1-5-32-545:(OI)(CI)(M)']), 'file'],
    ['users add subfolder', make('append', ['*S-1-5-32-545:(AD)']), 'dir'],
    ['users add file', make('addfile', ['*S-1-5-32-545:(WD)']), 'dir'],
    ['users delete child', make('delchild', ['*S-1-5-32-545:(DC)']), 'dir'],
    ['users write dac', make('writedac', [], ['*S-1-5-32-545:(WDAC)']), 'file'],
  ];
  for (const [name, file, writableAt] of cases) {
    const result = checkAgyPermissions(file);
    if (!writableAt) {
      assert.equal(result, null, name);
    } else {
      assert.equal(result?.code, 'gemini-plan.agy_writable', name);
      assert.equal(result.path, writableAt === 'file' ? file : path.dirname(file), name);
    }
  }
});

test('resolve: missing agy names the install, an ok one runs the install path unless the copy is on', { skip: !KEY }, () => {
  const missing = resolveAgyBinary({ env: { PATH: '' }, homedir: path.join(tempDir(), 'none') });
  assert.equal(missing.code, 'gemini-plan.agy_missing');
  assert.match(missing.message, /Google's installer/);
  const { file, allowList } = fakeAgy();
  const ok = resolveAgyBinary({ settingPath: file, allowList, hashCache: createAgyHashCache() });
  assert.equal(ok.ok, true);
  assert.equal(ok.command, fs.realpathSync(file));
  assert.equal(ok.pinned, false);
  assert.equal(ok.source, 'setting');
});

test('the pinned copy is read-only, hashed again, reused, and repaired when tampered', { skip: !posix || !KEY }, () => {
  const { file, allowList } = fakeAgy();
  const dataDir = tempDir();
  const hashCache = createAgyHashCache();
  const result = resolveAgyBinary({ settingPath: file, allowList, hashCache, pinCopy: true, dataDir });
  assert.equal(result.ok, true);
  assert.equal(result.pinned, true);
  assert.equal(result.command, path.join(dataDir, 'gemini-plan', 'bin', `9.9.9-${KEY}`, 'agy'));
  assert.equal(fs.statSync(result.command).mode & 0o777, 0o555);
  assert.equal(fs.statSync(path.dirname(result.command)).mode & 0o777, 0o555);
  assert.equal(resolveAgyBinary({ settingPath: file, allowList, hashCache, pinCopy: true, dataDir }).command, result.command);
  // Tampered copy: replaced from the verified install.
  fs.chmodSync(path.dirname(result.command), 0o755);
  fs.chmodSync(result.command, 0o755);
  fs.writeFileSync(result.command, 'evil');
  const repaired = resolveAgyBinary({ settingPath: file, allowList, hashCache, pinCopy: true, dataDir });
  assert.equal(repaired.ok, true);
  assert.equal(fs.readFileSync(repaired.command, 'utf8'), fs.readFileSync(file, 'utf8'));
});

test('a copy that comes out different from the verified file is refused', { skip: !KEY }, () => {
  const { file, allowList, sha } = fakeAgy();
  const badFs = { ...fs, copyFileSync: (from, to) => fs.writeFileSync(to, 'tampered in between') };
  assert.throws(() => ensureAgyPinnedCopy({ path: file, entry: allowList[0], platformKey: KEY }, tempDir(), {
    fsImpl: badFs, hashCache: createAgyHashCache(),
  }), /does not match its hash/);
  assert.match(sha, /^[0-9a-f]{64}$/);
});

test('a pinned copy that does not verify refuses the launch', { skip: !KEY }, () => {
  const { file, allowList } = fakeAgy();
  const result = resolveAgyBinary({
    settingPath: file, allowList, hashCache: createAgyHashCache(), pinCopy: true, dataDir: tempDir(),
    pinnedCopy: () => { throw new Error('the pinned copy does not match its hash'); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'gemini-plan.agy_not_executable');
});

test('ensureAgyPinnedCopy on Windows marks the copy read-only for the relay user, and replaces a writable one', () => {
  const { file, sha } = fakeAgy();
  const dataDir = tempDir();
  const me = ACL_FIXTURE.userSid;
  const pinnedAcl = ACL_FIXTURE.cases.find((c) => c.name.startsWith('pinned copy')).sddl;
  const writableAcl = ACL_FIXTURE.cases.find((c) => c.name.startsWith('file inheriting Users')).sddl;
  const verified = { path: file, entry: { version: '9.9.9', binarySha256: sha }, platformKey: 'windows_x64' };
  let acl = pinnedAcl;
  const calls = [];
  const opts = () => ({
    platform: 'win32', userSid: me, hashCache: createAgyHashCache(), readAcl: () => acl, readOwners: () => [me, me],
    markReadOnlyWindows: (t, principal) => calls.push(['lock', t, principal]),
    unlockWindows: (t, principal) => calls.push(['unlock', t, principal]),
  });
  const target = ensureAgyPinnedCopy(verified, dataDir, opts());
  assert.equal(path.basename(target), 'agy.exe');
  assert.deepEqual(calls, [['unlock', target, `*${me}`], ['lock', target, `*${me}`]]);
  // Intact and owner-only: reused, nothing written.
  calls.length = 0;
  assert.equal(ensureAgyPinnedCopy(verified, dataDir, opts()), target);
  assert.deepEqual(calls, []);
  // The right hash under a writable ACL is not intact: replaced, and refused when it stays writable.
  acl = writableAcl;
  assert.throws(() => ensureAgyPinnedCopy(verified, dataDir, opts()), /does not match its hash or is writable/);
  assert.deepEqual(calls.map((c) => c[0]), ['unlock', 'lock']);
  // No SID: refused before anything is written.
  assert.throws(() => ensureAgyPinnedCopy(verified, tempDir(), { ...opts(), userSid: () => { throw new Error('no whoami'); } }), /no whoami/);
  assert.throws(() => ensureAgyPinnedCopy(verified, tempDir(), { ...opts(), userSid: 'dev' }), /no user SID/);
});

/** The DACL of `target` as SDDL, read the way the gate reads it (icacls /save). */
function savedDacl(target) {
  const out = path.join(tempDir(), 'acl.txt');
  icacls(target, '/save', out);
  return parseIcaclsSave(fs.readFileSync(out));
}

/**
 * Whether this process gets past a folder's DACL. An elevated process whose
 * backup and restore privileges are turned on (a shell can start its children
 * so) is let through any DACL by an open with backup intent, which Node asks
 * for on every open: there the ACL is all a test can check, not the refusal.
 */
function passesDacls() {
  const dir = path.join(tempDir(), 'read-only');
  fs.mkdirSync(dir);
  icacls(dir, '/inheritance:r', '/grant:r', `*${defaultWindowsUserSid()}:(RX)`);
  try {
    fs.writeFileSync(path.join(dir, 'probe'), 'x');
    return true;
  } catch {
    return false;
  }
}

test('real Windows pinned copy: read-only, accepted by the gate, reused, and repaired when tampered', { skip: !windows || !KEY }, (t) => {
  const { file, allowList } = fakeAgy();
  const dataDir = tempDir();
  const hashCache = createAgyHashCache();
  const result = resolveAgyBinary({ settingPath: file, allowList, hashCache, pinCopy: true, dataDir });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.command, path.join(dataDir, 'gemini-plan', 'bin', `9.9.9-${KEY}`, 'agy.exe'));
  assert.equal(checkAgyPermissions(result.command), null);
  // The read-only attribute is set; file and folder grant the relay user read and execute alone, nothing inherited.
  const attrib = spawnSync('attrib', [result.command], { windowsHide: true, encoding: 'utf8' }).stdout;
  assert.match(attrib.slice(0, attrib.indexOf(result.command)), /\bR\b/, attrib);
  const readExecuteOnly = `D:PAI(A;;0x1200a9;;;${defaultWindowsUserSid()})`;
  assert.equal(savedDacl(result.command), readExecuteOnly);
  assert.equal(savedDacl(path.dirname(result.command)), readExecuteOnly);
  assert.throws(() => fs.writeFileSync(result.command, 'evil'), /EPERM|EACCES/);
  // So the relay user can neither delete the copy nor put a file beside it.
  if (passesDacls()) {
    t.diagnostic('this process gets past DACLs (backup and restore privileges on): delete and plant are checked by the ACL above only');
  } else {
    assert.throws(() => fs.rmSync(result.command), /EPERM|EACCES/);
    assert.throws(() => fs.writeFileSync(path.join(path.dirname(result.command), 'planted.dll'), 'x'), /EPERM|EACCES/);
  }
  assert.equal(verifyAgyFile(result.command, { allowList, hashCache }).ok, true);
  assert.equal(resolveAgyBinary({ settingPath: file, allowList, hashCache, pinCopy: true, dataDir }).command, result.command);
  // Tampered by its owner (who may always rewrite the ACL): replaced from the verified install.
  icacls(path.dirname(result.command), '/grant:r', `*${defaultWindowsUserSid()}:(OI)(CI)(F)`);
  icacls(result.command, '/grant:r', `*${defaultWindowsUserSid()}:(F)`);
  spawnSync('attrib', ['-R', result.command], { windowsHide: true });
  fs.writeFileSync(result.command, 'evil');
  const repaired = resolveAgyBinary({ settingPath: file, allowList, hashCache, pinCopy: true, dataDir });
  assert.equal(repaired.ok, true, repaired.message);
  assert.equal(fs.readFileSync(repaired.command, 'utf8'), fs.readFileSync(file, 'utf8'));
  assert.equal(checkAgyPermissions(repaired.command), null);
  // Loosened but untouched (right hash, Users may write): also replaced and locked again.
  icacls(repaired.command, '/grant', '*S-1-5-32-545:(M)');
  assert.equal(checkAgyPermissions(repaired.command).code, 'gemini-plan.agy_writable');
  const relocked = resolveAgyBinary({ settingPath: file, allowList, hashCache, pinCopy: true, dataDir });
  assert.equal(relocked.ok, true, relocked.message);
  assert.equal(checkAgyPermissions(relocked.command), null);
});

test('initialize must name the row\'s version and protocol 1', () => {
  const entry = { version: '9.9.9' };
  assert.deepEqual(checkAgentInfo({ protocolVersion: 1, agentInfo: { version: '9.9.9' } }, entry), { ok: true, version: '9.9.9' });
  const newer = checkAgentInfo({ protocolVersion: 1, agentInfo: { version: '1.6.3' } }, entry);
  assert.equal(newer.code, 'gemini-plan.agy_unsupported');
  assert.equal(newer.found, '1.6.3');
  assert.equal(newer.message, `agy 1.6.3 is not supported by OAR (supported: ${supportedAgyVersions().join(', ')})`);
  assert.equal(checkAgentInfo({ protocolVersion: 2, agentInfo: { version: '9.9.9' } }, entry).ok, false);
  assert.equal(checkAgentInfo({ protocolVersion: 1 }, entry).ok, false);
  assert.equal(checkAgentInfo({ protocolVersion: 1, agentInfo: { version: '9.9.9' } }, null).ok, false);
});

test('a start that dies of SIGILL, or agy\'s missing-CPU-feature line, is cpu_unsupported', () => {
  const line = 'FATAL ERROR: This binary was compiled with pclmul enabled, but this feature is not available on this processor (go/sigill-fail-fast).';
  for (const exit of [{ signal: 'SIGILL' }, { code: 132 }, { code: 2, stderr: line }, { code: null, signal: null, stderr: `x\n${line}\n` },
    { stderr: 'compiled with avx2 enabled, but this feature is not available on this processor' }]) {
    assert.deepEqual(classifyAgyExit(exit), { ok: false, code: GEMINI_PLAN_CODES.cpuUnsupported, message: AGY_CPU_UNSUPPORTED_MESSAGE }, JSON.stringify(exit));
  }
  assert.equal(GEMINI_PLAN_CODES.cpuUnsupported, 'gemini-plan.cpu_unsupported');
  assert.match(AGY_CPU_UNSUPPORTED_MESSAGE, /PCLMUL/);
  for (const exit of [{}, undefined, { code: 0 }, { code: 1, stderr: 'boom' }, { signal: 'SIGTERM' }, { signal: 'SIGKILL' }, { code: 137 }]) {
    assert.equal(classifyAgyExit(exit), null, JSON.stringify(exit));
  }
});

// Fake /proc/cpuinfo texts: a Nehalem-like CPU without pclmulqdq, and one with it.
const CPUINFO_OLD = 'processor\t: 0\nmodel name\t: Fake CPU 920\nflags\t\t: fpu vme mmx sse sse2 pni ssse3 cx16 sse4_1 sse4_2 popcnt\n\nprocessor\t: 1\nflags\t\t: fpu vme mmx sse sse2 pni ssse3 cx16 sse4_1 sse4_2 popcnt\n';
const CPUINFO_NEW = 'processor\t: 0\nmodel name\t: Fake CPU 7000\nflags\t\t: fpu mmx sse sse2 pni pclmulqdq ssse3 cx16 sse4_2 popcnt avx avx2 aes\n';
const ROW_164 = AGY_ALLOW_LIST.find((entry) => entry.version === '1.6.4' && entry.platform === 'linux_x64');

test('before the spawn on Linux: a CPU without the build\'s flags is cpu_unsupported, read from cpuinfo', () => {
  assert.deepEqual(agyRequiredCpuFlags(ROW_164), ['cx16', 'mmx', 'pclmulqdq', 'popcnt', 'sse', 'sse2', 'pni', 'ssse3']);
  assert.ok(Object.isFrozen(AGY_CPU_FLAGS));
  const refused = checkAgyCpu(ROW_164, { platform: 'linux', readCpuinfo: () => CPUINFO_OLD });
  assert.equal(refused.code, GEMINI_PLAN_CODES.cpuUnsupported);
  assert.deepEqual(refused.missing, ['pclmulqdq']);
  assert.match(refused.message, /PCLMUL.*missing: pclmulqdq/);
  assert.equal(checkAgyCpu(ROW_164, { platform: 'linux', readCpuinfo: () => CPUINFO_NEW }), null);
  // A flag is matched as a whole word, not inside another name.
  assert.equal(checkAgyCpu(ROW_164, { platform: 'linux', readCpuinfo: () => 'flags : xpclmulqdqx mmx sse sse2 pni ssse3 cx16 popcnt\n' }).code, GEMINI_PLAN_CODES.cpuUnsupported);
  // Every needed flag counts, not pclmulqdq alone; AVX is not one of them.
  assert.deepEqual(checkAgyCpu(ROW_164, { platform: 'linux', readCpuinfo: () => 'flags : mmx sse sse2 pclmulqdq\n' }).missing, ['cx16', 'popcnt', 'pni', 'ssse3']);
  assert.equal(checkAgyCpu(ROW_164, { platform: 'linux', readCpuinfo: () => 'flags : cx16 mmx pclmulqdq popcnt sse sse2 pni ssse3\n' }), null);
  // No flags line, an unreadable file, another platform, or a build with no known needs: left to the SIGILL mapping.
  for (const readCpuinfo of [() => '', () => 'processor : 0\n', () => { throw new Error('no proc'); }]) {
    let result;
    assert.doesNotThrow(() => { result = checkAgyCpu(ROW_164, { platform: 'linux', readCpuinfo: () => { try { return readCpuinfo(); } catch { return ''; } } }); });
    assert.equal(result, null);
  }
  let read = 0;
  assert.equal(checkAgyCpu(ROW_164, { platform: 'darwin', readCpuinfo: () => { read += 1; return CPUINFO_OLD; } }), null);
  assert.equal(checkAgyCpu({ version: '9.9.9', platform: 'linux_x64' }, { platform: 'linux', readCpuinfo: () => { read += 1; return CPUINFO_OLD; } }), null);
  assert.equal(read, 0, 'cpuinfo is read only when a Linux build needs flags');
});

test('verify refuses an allow-listed build on a CPU without its flags, before any spawn', { skip: !KEY }, () => {
  const { file, sha } = fakeAgy();
  const allowList = [{ ...ROW_164, platform: KEY, binarySha256: sha }];
  const old = verifyAgyFile(fs.realpathSync(file), { allowList, hashCache: createAgyHashCache(), readCpuinfo: () => CPUINFO_OLD });
  const fresh = verifyAgyFile(fs.realpathSync(file), { allowList, hashCache: createAgyHashCache(), readCpuinfo: () => CPUINFO_NEW });
  // The flags are known for linux_x64 only; elsewhere the SIGILL mapping answers.
  if (KEY === 'linux_x64') {
    assert.equal(old.code, GEMINI_PLAN_CODES.cpuUnsupported);
    assert.equal(old.path, fs.realpathSync(file));
    const resolved = resolveAgyBinary({ settingPath: file, allowList, hashCache: createAgyHashCache(), readCpuinfo: () => CPUINFO_OLD });
    assert.equal(resolved.code, GEMINI_PLAN_CODES.cpuUnsupported);
  } else {
    assert.equal(old.ok, true);
  }
  assert.equal(fresh.ok, true);
});

test('spawn errors map to stable codes', () => {
  assert.equal(classifySpawnError({ code: 'ENOENT' }).code, 'gemini-plan.agy_missing');
  for (const code of ['EACCES', 'ENOEXEC', 'EPERM']) assert.equal(classifySpawnError({ code }).code, 'gemini-plan.agy_not_executable');
  assert.equal(classifySpawnError(new Error('x')).code, 'gemini-plan.agy_not_executable');
});
