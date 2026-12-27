// The Codex binary gate: every file of the vendor folder, checked before each
// spawn against an allow-list row, fail closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CODEX_HASH_SETTLED_MS, checkCodexVersion, classifyCodexSpawnError, createCodexHashCache, resolveCodexBinary } from './codex-binary.mjs';
import { sha256File } from '../gemini-plan/agy-binary.mjs';
import { OPENAI_CODEX_CODES } from '../../shared/openai-codex.mjs';

const posixOnly = { skip: process.platform === 'win32' ? 'POSIX permissions' : false };
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const VENDOR = 'node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl';
const FILES = {
  'bin/codex': '#!/bin/sh\necho codex\n',
  'bin/codex-code-mode-host': 'host\n',
  'codex-resources/bwrap': 'bwrap\n',
  'codex-path/rg': 'rg\n',
  'codex-resources/voice/lib/libopus.so.0': 'opus\n',
  'codex-package.json': '{}\n',
};

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oar-codex-binary-'));
}

function makeStore(files = FILES) {
  const store = tempDir();
  const vendor = path.join(store, ...VENDOR.split('/'));
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(vendor, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
    fs.writeFileSync(file, text, { mode: 0o755 });
  }
  const allowList = [{
    version: '0.174.0',
    platform: 'linux-x64',
    triple: 'x86_64-unknown-linux-musl',
    entrypoint: 'bin/codex',
    binarySha256: sha(files['bin/codex']),
    files: Object.fromEntries(Object.entries(files).map(([rel, text]) => [rel, sha(text)])),
  }];
  return { store, vendor, allowList };
}

const linux = (extra = {}) => ({ platform: 'linux', arch: 'x64', hashCache: createCodexHashCache(), ...extra });

test('the pinned tree passes: every file there, each with its hash; the command is its entrypoint', posixOnly, () => {
  const { store, vendor, allowList } = makeStore();
  const result = resolveCodexBinary({ storeDir: store, allowList, ...linux() });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.command, path.join(fs.realpathSync(vendor), 'bin', 'codex'));
  assert.equal(result.pathDir, path.join(fs.realpathSync(vendor), 'codex-path'));
  assert.equal(result.platformKey, 'linux-x64');
  assert.equal(result.entry.version, '0.174.0');
});

test('no store folder, no allow-list row, no platform package: refused before any file is read', posixOnly, () => {
  assert.equal(resolveCodexBinary({ storeDir: null, ...linux() }).code, OPENAI_CODEX_CODES.sdkMissing);
  const { store, allowList } = makeStore();
  for (const host of [{ platform: 'darwin', arch: 'arm64' }, { platform: 'linux', arch: 'arm64' }, { platform: 'linux', arch: 'ia32' }]) {
    assert.equal(resolveCodexBinary({ storeDir: store, allowList, hashCache: createCodexHashCache(), ...host }).code, OPENAI_CODEX_CODES.unsupported, JSON.stringify(host));
  }
  assert.equal(resolveCodexBinary({ storeDir: store, allowList, version: '0.175.0', ...linux() }).code, OPENAI_CODEX_CODES.unsupported);
  const empty = tempDir();
  assert.equal(resolveCodexBinary({ storeDir: empty, allowList, ...linux() }).code, OPENAI_CODEX_CODES.sdkMissing);
});

test('a changed byte in any file, not only the entrypoint, is refused', posixOnly, () => {
  for (const rel of ['bin/codex', 'codex-resources/bwrap', 'codex-path/rg', 'codex-resources/voice/lib/libopus.so.0']) {
    const { store, vendor, allowList } = makeStore();
    fs.appendFileSync(path.join(vendor, ...rel.split('/')), 'x');
    const result = resolveCodexBinary({ storeDir: store, allowList, ...linux() });
    assert.equal(result.code, OPENAI_CODEX_CODES.hash, rel);
    assert.match(result.message, new RegExp(rel.replace(/[.]/g, '\\.')));
  }
});

test('a file missing, a file more, a link or a folder link is refused', posixOnly, () => {
  {
    const { store, vendor, allowList } = makeStore();
    fs.rmSync(path.join(vendor, 'codex-path', 'rg'));
    const result = resolveCodexBinary({ storeDir: store, allowList, ...linux() });
    assert.equal(result.code, OPENAI_CODEX_CODES.hash);
    assert.match(result.message, /missing codex-path\/rg/);
  }
  {
    const { store, vendor, allowList } = makeStore();
    fs.writeFileSync(path.join(vendor, 'codex-resources', 'voice', 'lib', 'libextra.so'), 'x', { mode: 0o755 });
    assert.match(resolveCodexBinary({ storeDir: store, allowList, ...linux() }).message, /not part of it: codex-resources\/voice\/lib\/libextra\.so/);
  }
  {
    const { store, vendor, allowList } = makeStore();
    const outside = path.join(tempDir(), 'rg');
    fs.writeFileSync(outside, FILES['codex-path/rg'], { mode: 0o755 });
    fs.rmSync(path.join(vendor, 'codex-path', 'rg'));
    fs.symlinkSync(outside, path.join(vendor, 'codex-path', 'rg'));
    const result = resolveCodexBinary({ storeDir: store, allowList, ...linux() });
    assert.equal(result.code, OPENAI_CODEX_CODES.hash);
    assert.match(result.message, /is a link/);
  }
  {
    // The vendor folder itself a link to a tree outside the store.
    const { store, vendor, allowList } = makeStore();
    const elsewhere = makeStore();
    fs.rmSync(vendor, { recursive: true });
    fs.symlinkSync(elsewhere.vendor, vendor);
    const result = resolveCodexBinary({ storeDir: store, allowList, ...linux() });
    assert.equal(result.code, OPENAI_CODEX_CODES.hash);
    assert.match(result.message, /outside the Codex install folder/);
  }
});

test('a tree file or folder writable by group or other, or owned by another user, is refused', posixOnly, () => {
  {
    const { store, vendor, allowList } = makeStore();
    fs.chmodSync(path.join(vendor, 'codex-resources', 'voice', 'lib', 'libopus.so.0'), 0o775);
    const result = resolveCodexBinary({ storeDir: store, allowList, ...linux() });
    assert.equal(result.code, OPENAI_CODEX_CODES.writable);
    assert.match(result.message, /libopus\.so\.0 is writable by group or other/);
    assert.match(result.message, /; reinstall the Codex engine in Settings → Providers → OpenAI API$/);
  }
  {
    const { store, vendor, allowList } = makeStore();
    fs.chmodSync(path.join(vendor, 'codex-resources'), 0o777);
    assert.equal(resolveCodexBinary({ storeDir: store, allowList, ...linux() }).code, OPENAI_CODEX_CODES.writable);
  }
  {
    const { store, allowList } = makeStore();
    const uid = process.getuid();
    const result = resolveCodexBinary({ storeDir: store, allowList, ...linux({ userUid: () => uid + 1 }) });
    assert.equal(result.code, OPENAI_CODEX_CODES.writable);
    assert.match(result.message, /owned by another user/);
    assert.doesNotMatch(result.message, /\bagy\b/);
  }
  {
    const { store, vendor, allowList } = makeStore();
    fs.chmodSync(path.join(vendor, 'bin', 'codex'), 0o644);
    assert.equal(resolveCodexBinary({ storeDir: store, allowList, ...linux() }).code, OPENAI_CODEX_CODES.notExecutable);
  }
});

test('the hash cache never hides a change: settled files are read once, a just-changed file every time', posixOnly, () => {
  const { store, vendor, allowList } = makeStore();
  let hashed = 0;
  const counting = (now) => createCodexHashCache({ now, hashFile: (file, opts) => { hashed += 1; return sha256File(file, opts); } });
  // Files changed long before the check: hashed once, then taken from the cache.
  const settled = counting(() => Date.now() + 60_000);
  assert.equal(resolveCodexBinary({ storeDir: store, allowList, ...linux({ hashCache: settled }) }).ok, true);
  const first = hashed;
  assert.equal(first, Object.keys(FILES).length, 'every file hashed once');
  assert.equal(resolveCodexBinary({ storeDir: store, allowList, ...linux({ hashCache: settled }) }).ok, true);
  assert.equal(hashed, first, 'a second check of unchanged files reads none');
  // A change of the same size: a new ctime (or, on a file system with
  // one-second timestamps, the same one) is hashed again either way.
  const rg = path.join(vendor, 'codex-path', 'rg');
  const before = fs.statSync(rg);
  fs.writeFileSync(rg, 'RG\n');
  fs.utimesSync(rg, before.atime, before.mtime);
  const after = fs.statSync(rg);
  const sameStat = after.ctimeMs === before.ctimeMs && after.ino === before.ino && after.size === before.size;
  if (!sameStat) {
    assert.equal(resolveCodexBinary({ storeDir: store, allowList, ...linux({ hashCache: settled }) }).code, OPENAI_CODEX_CODES.hash);
  }
  // Hashed right after a change (real clock): never kept, so a rewrite in
  // the same timestamp tick is caught on the next check.
  const live = counting(() => Date.now());
  fs.writeFileSync(rg, FILES['codex-path/rg']);
  assert.equal(resolveCodexBinary({ storeDir: store, allowList, ...linux({ hashCache: live }) }).ok, true);
  const counted = hashed;
  fs.writeFileSync(rg, 'RG\n');
  assert.equal(resolveCodexBinary({ storeDir: store, allowList, ...linux({ hashCache: live }) }).code, OPENAI_CODEX_CODES.hash);
  assert.ok(hashed > counted, 'the just-changed file was hashed again');
  assert.equal(CODEX_HASH_SETTLED_MS, 2000);
});

test('the hash cache keys on ctime alone too: stats that differ only in ctimeMs hash again', () => {
  let reads = 0;
  const cache = createCodexHashCache({ hashFile: () => { reads += 1; return `digest-${reads}`; }, now: () => 1_000_000 });
  const stat = { dev: 1, ino: 2, size: 3, mtimeMs: 10_000, ctimeMs: 20_000 };
  assert.equal(cache.hash('/f', stat), 'digest-1');
  assert.equal(cache.hash('/f', { ...stat }), 'digest-1', 'the same stat is a hit');
  assert.equal(reads, 1);
  assert.equal(cache.hash('/f', { ...stat, ctimeMs: 20_001 }), 'digest-2', 'a ctime change alone is a miss');
  assert.equal(reads, 2);
  assert.equal(cache.hash('/f', { ...stat, mtimeMs: 10_001, ctimeMs: 20_001 }), 'digest-3', 'an mtime change alone is a miss');
  // Not settled: a stat within CODEX_HASH_SETTLED_MS of now is never kept.
  const fresh = { ...stat, ctimeMs: 1_000_000 - CODEX_HASH_SETTLED_MS + 1 };
  assert.equal(cache.hash('/g', fresh), 'digest-4');
  assert.equal(cache.hash('/g', fresh), 'digest-5');
});

test('the real pinned build, when this host has one installed, passes', { skip: !process.env.OAR_CODEX_STORE_DIR && 'set OAR_CODEX_STORE_DIR to a codex store folder' }, () => {
  const result = resolveCodexBinary({ storeDir: process.env.OAR_CODEX_STORE_DIR });
  assert.equal(result.ok, true, result.message);
});

test('the version after initialize: the userAgent must name the row\'s version', () => {
  const entry = { version: '0.174.0' };
  assert.deepEqual(checkCodexVersion({ userAgent: 'oar/0.174.0 (Debian 12.0.0; x86_64) unknown (oar; 1)' }, entry), { ok: true, version: '0.174.0' });
  for (const userAgent of ['oar/0.175.0 (Linux)', 'oar/0.174.1', '', undefined]) {
    const result = checkCodexVersion({ userAgent }, entry);
    assert.equal(result.code, OPENAI_CODEX_CODES.version, String(userAgent));
  }
  assert.equal(checkCodexVersion({ userAgent: 'oar/0.174.0' }, null).code, OPENAI_CODEX_CODES.version);
  assert.equal(classifyCodexSpawnError({ code: 'ENOENT' }).code, OPENAI_CODEX_CODES.sdkMissing);
  assert.equal(classifyCodexSpawnError({ code: 'EACCES' }).code, OPENAI_CODEX_CODES.notExecutable);
});
