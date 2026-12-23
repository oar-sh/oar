import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { Readable } from 'node:stream';

import {
  STALE_UPLOAD_TEMP_MS,
  countEntries,
  createDirectory,
  removeEntry,
  renameEntry,
  sweepStaleUploadTemps,
  writeUploadedFile,
} from './explorer-mutations.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-explorer-mutations-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function canSymlink(dir) {
  try {
    fs.symlinkSync(path.join(dir, 'missing'), path.join(dir, 'probe-link'));
    fs.unlinkSync(path.join(dir, 'probe-link'));
    return true;
  } catch {
    return false; // host-platform: symlink creation needs a privilege on some Windows setups
  }
}

test('createDirectory makes the folder, with missing parents, and refuses an existing name', () => {
  const dir = fixture('create');
  assert.deepEqual(createDirectory(path.join(dir, 'new')), { ok: true });
  assert.ok(fs.statSync(path.join(dir, 'new')).isDirectory());

  assert.deepEqual(createDirectory(path.join(dir, 'lazy-root', 'child')), { ok: true });
  assert.ok(fs.statSync(path.join(dir, 'lazy-root', 'child')).isDirectory());

  fs.writeFileSync(path.join(dir, 'taken.txt'), 'x');
  assert.equal(createDirectory(path.join(dir, 'taken.txt')).statusCode, 409);
  assert.equal(createDirectory(path.join(dir, 'new')).statusCode, 409);
});

test('renameEntry renames files and folders inside the parent and refuses a taken name', () => {
  const dir = fixture('rename');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  fs.mkdirSync(path.join(dir, 'folder'));
  fs.writeFileSync(path.join(dir, 'folder', 'inner.txt'), 'i');

  const renamedFile = renameEntry(path.join(dir, 'a.txt'), 'b.txt');
  assert.deepEqual(renamedFile, { ok: true, path: path.join(dir, 'b.txt') });
  assert.equal(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8'), 'a');

  const renamedDir = renameEntry(path.join(dir, 'folder'), 'moved');
  assert.equal(renamedDir.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'moved', 'inner.txt'), 'utf8'), 'i');

  fs.writeFileSync(path.join(dir, 'c.txt'), 'c');
  assert.equal(renameEntry(path.join(dir, 'b.txt'), 'c.txt').statusCode, 409);
  assert.equal(renameEntry(path.join(dir, 'ghost'), 'x').statusCode, 404);
  // Same name: nothing to do, no error.
  assert.equal(renameEntry(path.join(dir, 'b.txt'), 'b.txt').ok, true);
});

test('removeEntry deletes a file and a non-empty folder', () => {
  const dir = fixture('remove');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'f');
  fs.mkdirSync(path.join(dir, 'tree', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tree', 'deep', 'leaf.txt'), 'l');

  assert.deepEqual(removeEntry(path.join(dir, 'f.txt')), { ok: true });
  assert.deepEqual(removeEntry(path.join(dir, 'tree')), { ok: true });
  assert.equal(fs.existsSync(path.join(dir, 'tree')), false);
  assert.equal(removeEntry(path.join(dir, 'tree')).statusCode, 404);
});

test('countEntries reports files and folders below a directory, and the cap', () => {
  const dir = fixture('count');
  fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a', 'one.txt'), '1');
  fs.writeFileSync(path.join(dir, 'a', 'b', 'two.txt'), '2');
  fs.writeFileSync(path.join(dir, 'three.txt'), '3');

  assert.deepEqual(countEntries(dir), { ok: true, kind: 'dir', files: 3, dirs: 2, capped: false });
  assert.deepEqual(countEntries(path.join(dir, 'three.txt')), { ok: true, kind: 'file', files: 0, dirs: 0, capped: false });
  assert.equal(countEntries(path.join(dir, 'nope')).statusCode, 404);

  const capped = countEntries(dir, { cap: 2 });
  assert.equal(capped.capped, true);
  assert.equal(capped.files + capped.dirs, 2);
});

test('symbolic links are refused by rename, delete and count', { skip: !canSymlink(fixture('links')) }, () => {
  const dir = path.join(root, 'links');
  fs.mkdirSync(path.join(dir, 'outside'));
  fs.writeFileSync(path.join(dir, 'outside', 'keep.txt'), 'k');
  fs.symlinkSync(path.join(dir, 'outside'), path.join(dir, 'link'));

  assert.equal(renameEntry(path.join(dir, 'link'), 'other').statusCode, 409);
  assert.equal(removeEntry(path.join(dir, 'link')).statusCode, 409);
  assert.equal(countEntries(path.join(dir, 'link')).statusCode, 409);
  assert.ok(fs.existsSync(path.join(dir, 'outside', 'keep.txt')));

  // A link inside a counted folder is one entry and is not followed.
  assert.deepEqual(countEntries(dir), { ok: true, kind: 'dir', files: 2, dirs: 1, capped: false });
});

const upload = (target, text, options = {}) => writeUploadedFile(Readable.from([Buffer.from(text)]), target, { maxBytes: 1024, ...options });
const coded = (code) => Object.assign(new Error(`${code}: failed, open '/home/dev/fixture-app/.oar-upload-1-x.tmp'`), { code });

test('upload errors the filesystem raises are plain words, without the paths in their messages', async () => {
  const dir = fixture('upload-errors');
  const cases = [['ENOSPC', 'Disk full'], ['EDQUOT', 'Disk full'], ['EROFS', 'Read-only'], ['ENAMETOOLONG', 'Name too long'], ['EIO', 'Failed to save the file']];
  for (const [code, words] of cases) {
    const broken = { ...fs, createWriteStream: () => { throw coded(code); } };
    const result = await upload(path.join(dir, 'a.txt'), 'x', { fs: broken });
    assert.equal(result.error, words, code);
    assert.doesNotMatch(result.error, /oar-upload|fixture-app/, code);
  }
  // The other mutations go through the same mapping.
  const full = { ...fs, lstatSync: fs.lstatSync, mkdirSync: () => { throw coded('ENOSPC'); } };
  assert.deepEqual(createDirectory(path.join(dir, 'new'), { fs: full }), { error: 'Disk full', statusCode: 507 });
  const odd = { ...fs, rmSync: () => { throw coded('EIO'); } };
  fs.writeFileSync(path.join(dir, 'gone.txt'), 'x');
  assert.deepEqual(removeEntry(path.join(dir, 'gone.txt'), { fs: odd }), { error: 'Failed to delete', statusCode: 500 });
});

test('an upload sweeps its folder\'s upload temp files older than an hour, and only those', async () => {
  const dir = fixture('upload-sweep');
  const old = (Date.now() - STALE_UPLOAD_TEMP_MS - 60_000) / 1000;
  const write = (name, mtime = null) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'x');
    if (mtime !== null) fs.utimesSync(file, mtime, mtime);
    return file;
  };
  const stale = write('.oar-upload-1-old.tmp', old);
  const fresh = write('.oar-upload-2-new.tmp');
  const foreign = write('notes.tmp', old);
  const lookalike = write('.oar-upload-3-old.txt', old);
  const nested = fixture('upload-sweep/inner');
  const nestedStale = path.join(nested, '.oar-upload-4-old.tmp');
  fs.writeFileSync(nestedStale, 'x');
  fs.utimesSync(nestedStale, old, old);

  assert.equal((await upload(path.join(dir, 'a.txt'), 'hello')).ok, true);
  assert.equal(fs.existsSync(stale), false);
  for (const kept of [fresh, foreign, lookalike, nestedStale]) assert.equal(fs.existsSync(kept), true, kept);
  assert.equal(sweepStaleUploadTemps(path.join(dir, 'missing')), 0);
});

test('a replaced file\'s mode passes to the new one', { skip: process.platform === 'win32' }, async () => { // host-platform: POSIX mode bits
  const dir = fixture('upload-mode');
  const target = path.join(dir, 'run.sh');
  fs.writeFileSync(target, 'echo old');
  fs.chmodSync(target, 0o750);
  assert.equal((await upload(target, 'echo new', { overwrite: true })).ok, true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'echo new');
  assert.equal(fs.statSync(target).mode & 0o777, 0o750);
});

test('Windows: the rename into place is tried again while the file is held, then reported', async () => {
  const dir = fixture('upload-rename');
  const flaky = (failures, code) => {
    let left = failures;
    const calls = [];
    return {
      calls,
      fs: { ...fs, renameSync: (from, to) => { calls.push(to); if (left > 0) { left -= 1; throw coded(code); } return fs.renameSync(from, to); } },
    };
  };
  const delays = [1, 1, 1];
  const held = flaky(2, 'EBUSY');
  const ok = await upload(path.join(dir, 'a.txt'), 'hello', { fs: held.fs, platform: 'win32', renameRetryDelaysMs: delays });
  assert.equal(ok.ok, true);
  assert.equal(held.calls.length, 3);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'hello');

  const stuck = flaky(10, 'EPERM');
  const denied = await upload(path.join(dir, 'b.txt'), 'hello', { fs: stuck.fs, platform: 'win32', renameRetryDelaysMs: delays });
  assert.deepEqual(denied, { error: 'Permission denied', statusCode: 403 });
  assert.equal(stuck.calls.length, delays.length + 1);
  // No temp file is left behind.
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('.oar-upload-')), []);

  // Elsewhere a refused rename is reported at once.
  const posix = flaky(1, 'EACCES');
  assert.equal((await upload(path.join(dir, 'c.txt'), 'hello', { fs: posix.fs, platform: 'linux', renameRetryDelaysMs: delays })).statusCode, 403);
  assert.equal(posix.calls.length, 1);
});
