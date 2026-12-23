import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import {
  HASH_PARALLEL,
  PIPELINE_FILE_GONE,
  PIPELINE_FILE_REFUSALS,
  SNIFF_BYTES,
  createPipelineFiles,
  fileRefFromRow,
  inspectFile,
  pipelineRunDir,
} from './pipeline-files.mjs';

// The file registry of pipeline runs on a real directory and an
// in-memory database: what beforeResult reads and writes, the hash queue,
// consumers, the boot re-hash and the event loop while hashing.

const RUN = 'run_one';
const STEP = 'stp_one';
const QUIET = { warn() {} };

/** The first bytes of a PNG of width x height (signature and IHDR); enough for the sniff. */
function png(width, height, extra = 0) {
  const head = Buffer.alloc(33 + extra);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head;
}
const sha = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

function setup(t, options = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pf-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'work');
  const dataDir = path.join(root, 'data');
  const elsewhere = path.join(root, 'elsewhere');
  for (const dir of [cwd, elsewhere, pipelineRunDir(dataDir, RUN)]) fs.mkdirSync(dir, { recursive: true });
  const db = new Database(':memory:');
  applySchema(db);
  let serial = 0;
  const files = createPipelineFiles({
    db,
    dataDir,
    selfRelayId: 'relay-a',
    now: () => '2026-12-18T08:00:00.000Z',
    randomId: () => `pf_${String(serial += 1).padStart(3, '0')}`,
    logger: QUIET,
    ...options,
  });
  t.after(() => files.close());
  const write = (dir, name, content) => {
    const at = path.join(dir, name);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, content);
    return at;
  };
  const rows = () => db.prepare('SELECT * FROM pipeline_files ORDER BY rowid').all().map((row) => ({ ...row }));
  return { root, cwd, dataDir, elsewhere, db, files, write, rows };
}

const IMAGE_PORT = { name: 'picture', type: 'image' };

test('pipelineRunDir: <data>/pipelines/runs/<run>; a run id with a separator or dots is refused', () => {
  assert.equal(pipelineRunDir(path.join('/', 'data'), 'run_A-1'), path.join('/', 'data', 'pipelines', 'runs', 'run_A-1'));
  for (const bad of ['', '..', 'a/b', 'a\\b', 'run.one', null]) assert.throws(() => pipelineRunDir('/data', bad), /not a run id/);
  assert.throws(() => pipelineRunDir('', 'run_one'), /needs the data directory/);
});

test('inspectFile: an image in the working directory, by absolute and by relative path', (t) => {
  const h = setup(t);
  const at = h.write(h.cwd, 'out/board.png', png(640, 480, 100));
  const expected = { ok: true, path: at, bytes: 133, mtimeMs: Math.trunc(fs.statSync(at).mtimeMs), mime: 'image/png', width: 640, height: 480, seconds: null };
  assert.deepEqual(inspectFile(at, { roots: [h.cwd] }), expected);
  assert.deepEqual(inspectFile(path.join('out', 'board.png'), { roots: [h.cwd] }), expected);
  const text = h.write(h.cwd, 'notes.txt', 'hello');
  assert.deepEqual(inspectFile(text, { roots: [h.cwd] }), { ok: true, path: text, bytes: 5, mtimeMs: Math.trunc(fs.statSync(text).mtimeMs), mime: 'text/plain', width: null, height: null, seconds: null });
  const blob = h.write(h.cwd, 'blob.bin', Buffer.from([0x00, 0x13, 0xfe, 0x80]));
  assert.equal(inspectFile(blob, { roots: [h.cwd] }).mime, null, 'bytes no sniffer knows have no media type');
});

test('inspectFile refuses: outside the roots, missing, relative without a root, a folder as a file, a file as a folder', (t) => {
  const h = setup(t);
  const outside = h.write(h.elsewhere, 'a.png', png(1, 1));
  const inside = h.write(h.cwd, 'a.png', png(1, 1));
  assert.deepEqual(inspectFile(outside, { roots: [h.cwd] }), { ok: false, code: 'outside' });
  assert.deepEqual(inspectFile(path.join(h.cwd, '..', 'elsewhere', 'a.png'), { roots: [h.cwd] }), { ok: false, code: 'outside' });
  assert.deepEqual(inspectFile(path.join(h.cwd, 'none.png'), { roots: [h.cwd] }), { ok: false, code: 'missing' });
  assert.deepEqual(inspectFile('a.png', { roots: [] }), { ok: false, code: 'relative' });
  assert.deepEqual(inspectFile('', { roots: [h.cwd] }), { ok: false, code: 'relative' });
  assert.deepEqual(inspectFile(h.cwd, { roots: [h.cwd] }), { ok: false, code: 'notFile' });
  assert.deepEqual(inspectFile(inside, { roots: [h.cwd], folder: true }), { ok: false, code: 'notFolder' });
  // A root that does not exist holds nothing.
  assert.deepEqual(inspectFile(inside, { roots: [path.join(h.root, 'nowhere')] }), { ok: false, code: 'outside' });
});

test('inspectFile refuses network, device and drive-relative paths by their text, with no file system call', (t) => {
  const h = setup(t);
  const calls = [];
  const names = ['lstatSync', 'statSync', 'openSync', 'readSync', 'readdirSync', 'existsSync', 'accessSync', 'readFileSync'];
  const saved = Object.fromEntries(names.map((name) => [name, fs[name]]));
  const savedNative = fs.realpathSync.native;
  const restore = () => {
    Object.assign(fs, saved);
    fs.realpathSync.native = savedNative;
  };
  t.after(restore);
  for (const name of names) fs[name] = (...args) => { calls.push([name, String(args[0])]); return saved[name](...args); };
  fs.realpathSync.native = (...args) => { calls.push(['realpathSync.native', String(args[0])]); return savedNative(...args); };
  const refused = [
    '\\\\host\\share\\board.png', '//host/share/board.png', '\\\\?\\C:\\work\\board.png', '\\\\.\\pipe\\board',
    '\\\\?\\UNC\\host\\share\\board.png', 'C:board.png', 'C:', `${h.cwd}\0.png`,
  ];
  const answers = refused.map((filePath) => inspectFile(filePath, { roots: [h.cwd] }));
  // A UNC root holds nothing, and is not looked at either.
  const underUnc = inspectFile('board.png', { roots: ['\\\\host\\share\\work'] });
  restore();
  assert.deepEqual(answers, refused.map(() => ({ ok: false, code: 'notLocal' })));
  assert.equal(underUnc.ok, false);
  assert.deepEqual(calls, [], 'no file system call for any of them');
  assert.equal(PIPELINE_FILE_REFUSALS.notLocal, 'is a network, device or drive-relative path; only local paths are read');
});

test('inspectInput: a run input\'s folder in the run directory goes on at its real path; a network, device or drive-relative one is refused by its text with no file system call, one outside the roots on its name', (t) => {
  const h = setup(t);
  const runDir = pipelineRunDir(h.dataDir, RUN);
  const refs = path.join(runDir, 'refs');
  h.write(refs, 'a.md', 'a');
  h.write(refs, 'b.PNG', png(1, 1));
  const roots = [h.cwd, runDir];
  assert.deepEqual(h.files.inspectInput(refs, roots, { folder: true }), { ok: true, path: refs, files: 2, extensions: ['md', 'png'], mtimeMs: Math.trunc(fs.statSync(refs).mtimeMs) });
  assert.deepEqual(h.files.inspectInput(h.elsewhere, roots, { folder: true }), { ok: false, code: 'outside' });
  assert.deepEqual(h.files.inspectInput(path.join(refs, 'a.md'), roots, { folder: true }), { ok: false, code: 'notFolder' });

  const calls = [];
  const names = ['lstatSync', 'statSync', 'openSync', 'readSync', 'readdirSync', 'existsSync', 'accessSync', 'readFileSync'];
  const saved = Object.fromEntries(names.map((name) => [name, fs[name]]));
  const savedNative = fs.realpathSync.native;
  const restore = () => {
    Object.assign(fs, saved);
    fs.realpathSync.native = savedNative;
  };
  t.after(restore);
  for (const name of names) fs[name] = (...args) => { calls.push([name, String(args[0])]); return saved[name](...args); };
  fs.realpathSync.native = (...args) => { calls.push(['realpathSync.native', String(args[0])]); return savedNative(...args); };
  const refused = ['\\\\host\\share\\refs', '//host/share/refs', '\\\\?\\C:\\work\\refs', '\\\\.\\pipe\\refs', 'C:refs', 'C:', `${refs}\0`];
  const answers = refused.map((folderPath) => h.files.inspectInput(folderPath, roots, { folder: true }));
  restore();
  assert.deepEqual(calls, [], 'no file system call for a folder\'s network, device or drive-relative path');
  assert.deepEqual(answers, refused.map(() => ({ ok: false, code: 'notLocal' })));
});

test('inspectFile refuses a symbolic link, also one that points inside the root', (t) => {
  const h = setup(t);
  const target = h.write(h.cwd, 'real.png', png(2, 2));
  const outside = h.write(h.elsewhere, 'secret.txt', 'secret');
  try {
    fs.symlinkSync(target, path.join(h.cwd, 'link.png'));
    fs.symlinkSync(outside, path.join(h.cwd, 'out-link.txt'));
  } catch (error) {
    if (error?.code === 'EPERM') return t.skip('symbolic links need a privilege on this system');
    throw error;
  }
  assert.deepEqual(inspectFile(path.join(h.cwd, 'link.png'), { roots: [h.cwd] }), { ok: false, code: 'symlink' });
  assert.deepEqual(inspectFile(path.join(h.cwd, 'out-link.txt'), { roots: [h.cwd] }), { ok: false, code: 'symlink' });
});

test('inspectFile on a folder: its files (not those of subfolders) and their extensions', (t) => {
  const h = setup(t);
  const dir = path.join(h.cwd, 'frames');
  h.write(dir, 'a.PNG', png(1, 1));
  h.write(dir, 'b.png', png(1, 1));
  h.write(dir, 'c.webp', 'x');
  h.write(dir, 'README', 'x');
  h.write(path.join(dir, 'deeper'), 'd.jpg', 'x');
  const seen = inspectFile(dir, { roots: [h.cwd], folder: true });
  assert.deepEqual({ ...seen, mtimeMs: typeof seen.mtimeMs }, { ok: true, path: dir, files: 4, extensions: ['png', 'webp'], mtimeMs: 'number' });
});

test('beforeResult fills a local image ref, registers it hashing, and the hash comes after', async (t) => {
  const h = setup(t);
  const content = png(320, 200, 5000);
  const at = h.write(h.cwd, 'board.png', content);
  const { outputs, problems } = h.files.beforeResult({
    runId: RUN,
    stepId: STEP,
    cwd: h.cwd,
    ports: [IMAGE_PORT, { name: 'note', type: 'text' }],
    outputs: { picture: { relay: 'this', path: at, sha256: 'f'.repeat(64), mime: 'text/plain' }, note: 'done' },
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(outputs, {
    picture: { relay: 'this', path: at, fileId: 'pf_001', bytes: content.length, mime: 'image/png', width: 320, height: 200 },
    note: 'done',
  });
  const [row] = h.rows();
  assert.deepEqual(row, {
    id: 'pf_001', run_id: RUN, step_id: STEP, port: 'picture', idx: 0, relay: '', path: at, kind: 'image',
    bytes: content.length, sha256: null, mime: 'image/png', width: 320, height: 200, seconds: null, files: null,
    mtime_ms: Math.trunc(fs.statSync(at).mtimeMs), state: 'hashing', error: null,
    created_at: '2026-12-18T08:00:00.000Z', updated_at: '2026-12-18T08:00:00.000Z',
  });
  assert.deepEqual(h.files.fileForUse('pf_001'), { ok: false, code: 'hashing', row });
  const ready = await h.files.whenReady('pf_001');
  assert.equal(ready.state, 'ready');
  assert.equal(ready.sha256, sha(content));
  assert.deepEqual(h.files.fileForUse('pf_001'), { ok: true, row: ready });
});

test('beforeResult: the relay names this relay as "self", "this", its id or nothing; other relays\' refs and non-file ports stay as they are', (t) => {
  const h = setup(t);
  const at = h.write(h.cwd, 'a.png', png(1, 1));
  for (const relay of ['self', 'this', 'relay-a', '']) assert.equal(h.files.isLocal(relay), true, relay);
  const remote = { relay: 'relay-b', path: '/home/dev/out/a.png' };
  const { outputs, problems } = h.files.beforeResult({
    runId: RUN,
    stepId: STEP,
    cwd: h.cwd,
    ports: [IMAGE_PORT, { name: 'other', type: 'image' }, { name: 'data', type: 'json' }],
    outputs: { picture: { relay: 'relay-a', path: at }, other: remote, data: { path: at } },
  });
  assert.deepEqual(problems, []);
  assert.equal(outputs.picture.fileId, 'pf_001');
  assert.equal(outputs.other, remote);
  assert.deepEqual(outputs.data, { path: at });
  assert.deepEqual(h.rows().map((row) => row.port), ['picture']);
});

test('beforeResult on a list of images and a folder: one row per item; a folder is ready at once', async (t) => {
  const h = setup(t);
  const a = h.write(h.cwd, 'a.png', png(1, 2));
  const b = h.write(pipelineRunDir(h.dataDir, RUN), 'b.png', png(3, 4));
  const dir = path.join(h.cwd, 'frames');
  h.write(dir, 'x.png', png(1, 1));
  const { outputs, problems } = h.files.beforeResult({
    runId: RUN,
    stepId: STEP,
    cwd: h.cwd,
    ports: [{ name: 'pictures', type: 'list', items: 'image' }, { name: 'frames', type: 'folder' }],
    outputs: { pictures: [{ relay: 'this', path: a }, { relay: 'this', path: b }], frames: { relay: 'this', path: dir } },
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(outputs.pictures.map((ref) => [ref.fileId, ref.width, ref.height]), [['pf_001', 1, 2], ['pf_002', 3, 4]]);
  assert.deepEqual(outputs.frames, { relay: 'this', path: dir, fileId: 'pf_003', files: 1, extensions: ['png'] });
  assert.deepEqual(h.rows().map((row) => [row.port, row.idx, row.kind, row.state, row.files]), [
    ['pictures', 0, 'image', 'hashing', null],
    ['pictures', 1, 'image', 'hashing', null],
    ['frames', 0, 'folder', 'ready', 1],
  ]);
  await Promise.all(['pf_001', 'pf_002'].map((id) => h.files.whenReady(id)));
  assert.deepEqual(h.rows().map((row) => row.state), ['ready', 'ready', 'ready']);
});

test('beforeResult refuses a ref outside the roots, missing or a link: named problems, nothing registered, the outputs as they were', (t) => {
  const h = setup(t);
  const good = h.write(h.cwd, 'good.png', png(1, 1));
  const outside = h.write(h.elsewhere, 'a.png', png(1, 1));
  const given = {
    picture: { relay: 'this', path: good },
    pictures: [{ relay: 'this', path: good }, { relay: 'this', path: outside }, { relay: 'this', path: path.join(h.cwd, 'none.png') }],
  };
  const { outputs, problems } = h.files.beforeResult({
    runId: RUN,
    stepId: STEP,
    cwd: h.cwd,
    ports: [IMAGE_PORT, { name: 'pictures', type: 'list', items: { type: 'image' } }],
    outputs: given,
  });
  assert.deepEqual(problems, [
    { code: 'file_refused', port: 'pictures', idx: 1, message: `pictures item 2: ${outside} ${PIPELINE_FILE_REFUSALS.outside}` },
    { code: 'file_refused', port: 'pictures', idx: 2, message: `pictures item 3: ${path.join(h.cwd, 'none.png')} ${PIPELINE_FILE_REFUSALS.missing}` },
  ]);
  assert.equal(problems[0].message, `pictures item 2: ${outside} lies outside the step's working directory and the run's directory`);
  assert.equal(outputs, given);
  assert.deepEqual(h.rows(), []);
});

test('a step that hands on a result again replaces its rows by step, port and position', async (t) => {
  const h = setup(t);
  const first = h.write(h.cwd, 'first.png', png(1, 1));
  const second = h.write(h.cwd, 'second.png', png(2, 2));
  const hand = (at) => h.files.beforeResult({ runId: RUN, stepId: STEP, cwd: h.cwd, ports: [IMAGE_PORT], outputs: { picture: { relay: 'this', path: at } } });
  hand(first);
  hand(second);
  assert.deepEqual(h.rows().map((row) => [row.id, row.path]), [['pf_002', second]]);
  assert.equal((await h.files.whenReady('pf_001')), null);
  assert.equal((await h.files.whenReady('pf_002')).state, 'ready');
});

test('the hash queue reads at most HASH_PARALLEL files at a time, and all of them', async (t) => {
  const h = setup(t, { hashChunk: 1024 });
  const original = fs.createReadStream;
  let open = 0;
  let most = 0;
  fs.createReadStream = function counted(...args) {
    const stream = original.apply(this, args);
    open += 1;
    most = Math.max(most, open);
    stream.once('close', () => { open -= 1; });
    return stream;
  };
  t.after(() => { fs.createReadStream = original; });
  const ports = [];
  const outputs = {};
  for (let index = 0; index < 5; index += 1) {
    const name = `p${index}`;
    ports.push({ name, type: 'file' });
    outputs[name] = { relay: 'this', path: h.write(h.cwd, `${name}.bin`, crypto.randomBytes(64 * 1024)) };
  }
  h.files.beforeResult({ runId: RUN, stepId: STEP, cwd: h.cwd, ports, outputs });
  const done = await Promise.all(h.rows().map((row) => h.files.whenReady(row.id)));
  assert.equal(HASH_PARALLEL, 2);
  assert.equal(most, 2);
  assert.deepEqual(done.map((row) => row.state), ['ready', 'ready', 'ready', 'ready', 'ready']);
  assert.deepEqual(done.map((row) => row.sha256), Object.values(outputs).map((ref) => sha(fs.readFileSync(ref.path))));
});

test('a file changed or removed before its hash is read turns gone, with why', async (t) => {
  const h = setup(t, { hashParallel: 1 });
  const ports = [{ name: 'a', type: 'file' }, { name: 'b', type: 'file' }, { name: 'c', type: 'file' }];
  const a = h.write(h.cwd, 'a.bin', 'aaaa');
  const b = h.write(h.cwd, 'b.bin', 'bbbb');
  const c = h.write(h.cwd, 'c.bin', 'cccc');
  h.files.beforeResult({ runId: RUN, stepId: STEP, cwd: h.cwd, ports, outputs: { a: { relay: 'this', path: a }, b: { relay: 'this', path: b }, c: { relay: 'this', path: c } } });
  // a is being read; b and c wait in the queue.
  fs.writeFileSync(b, 'bbbb and more');
  fs.rmSync(c);
  const rows = await Promise.all(['pf_001', 'pf_002', 'pf_003'].map((id) => h.files.whenReady(id)));
  assert.deepEqual(rows.map((row) => [row.state, row.error, row.sha256 === null]), [
    ['ready', null, false],
    ['gone', PIPELINE_FILE_GONE.changed, true],
    ['gone', PIPELINE_FILE_GONE.removed, true],
  ]);
  assert.equal(PIPELINE_FILE_GONE.changed, 'changed after it was handed on');
  assert.deepEqual(h.files.fileForUse('pf_002'), { ok: false, code: 'gone', error: PIPELINE_FILE_GONE.changed, row: rows[1] });
});

test('fileForUse: unknown; a ready file changed since turns gone there', async (t) => {
  const h = setup(t);
  assert.deepEqual(h.files.fileForUse('pf_none'), { ok: false, code: 'unknown', row: null });
  const at = h.write(h.cwd, 'a.png', png(1, 1));
  h.files.beforeResult({ runId: RUN, stepId: STEP, cwd: h.cwd, ports: [IMAGE_PORT], outputs: { picture: { relay: 'this', path: at } } });
  await h.files.whenReady('pf_001');
  assert.equal(h.files.fileForUse('pf_001').ok, true);
  fs.appendFileSync(at, 'more');
  const answer = h.files.fileForUse('pf_001');
  assert.deepEqual([answer.ok, answer.code, answer.error, answer.row.state], [false, 'gone', PIPELINE_FILE_GONE.changed, 'gone']);
  assert.equal(h.rows()[0].state, 'gone');
});

test('resume at boot hashes again what the last process left in hashing', async (t) => {
  const h = setup(t);
  const content = Buffer.from('left over');
  const kept = h.write(h.cwd, 'kept.bin', content);
  const changed = h.write(h.cwd, 'changed.bin', 'old');
  const insert = h.db.prepare(`INSERT INTO pipeline_files (id, run_id, step_id, port, idx, relay, path, kind, bytes, mtime_ms, created_at, updated_at)
    VALUES (?, ?, ?, ?, 0, '', ?, 'file', ?, ?, 'x', 'x')`);
  insert.run('pf_kept', RUN, STEP, 'kept', kept, content.length, Math.trunc(fs.statSync(kept).mtimeMs));
  insert.run('pf_changed', RUN, STEP, 'changed', changed, 99, Math.trunc(fs.statSync(changed).mtimeMs));
  assert.equal(h.files.resume(), 2);
  const [a, b] = await Promise.all([h.files.whenReady('pf_kept'), h.files.whenReady('pf_changed')]);
  assert.deepEqual([a.state, a.sha256], ['ready', sha(content)]);
  assert.deepEqual([b.state, b.error], ['gone', PIPELINE_FILE_GONE.changed]);
  assert.equal(h.files.resume(), 0);
});

test('close: a waiting consumer gets the row still hashing; a later registry hashes it at resume', async (t) => {
  const h = setup(t, { hashParallel: 1, hashChunk: 1024 });
  const ports = [{ name: 'a', type: 'file' }, { name: 'b', type: 'file' }];
  const a = h.write(h.cwd, 'a.bin', crypto.randomBytes(256 * 1024));
  const b = h.write(h.cwd, 'b.bin', crypto.randomBytes(1024));
  h.files.beforeResult({ runId: RUN, stepId: STEP, cwd: h.cwd, ports, outputs: { a: { relay: 'this', path: a }, b: { relay: 'this', path: b } } });
  const waiting = h.files.whenReady('pf_002');
  h.files.close();
  assert.equal((await waiting).state, 'hashing');
  const again = createPipelineFiles({ db: h.db, dataDir: h.dataDir, logger: QUIET });
  t.after(() => again.close());
  assert.equal(again.resume(), 2);
  const rows = await Promise.all(['pf_001', 'pf_002'].map((id) => again.whenReady(id)));
  assert.deepEqual(rows.map((row) => row.sha256), [sha(fs.readFileSync(a)), sha(fs.readFileSync(b))]);
});

test('the event loop is not held: beforeResult reads at most SNIFF_BYTES at once, and hashing yields between reads', async (t) => {
  const h = setup(t, { hashChunk: 16 * 1024 });
  const big = h.write(h.cwd, 'big.bin', crypto.randomBytes(1024 * 1024));
  const reads = [];
  const readSync = fs.readSync;
  const readFileSync = fs.readFileSync;
  fs.readSync = function counted(fd, buffer, offset, length, position) {
    reads.push(length);
    return readSync.call(this, fd, buffer, offset, length, position);
  };
  fs.readFileSync = () => assert.fail('beforeResult must not read a whole file');
  try {
    h.files.beforeResult({ runId: RUN, stepId: STEP, cwd: h.cwd, ports: [{ name: 'blob', type: 'file' }], outputs: { blob: { relay: 'this', path: big } } });
  } finally {
    fs.readSync = readSync;
    fs.readFileSync = readFileSync;
  }
  assert.deepEqual(reads, [SNIFF_BYTES]);
  assert.equal(SNIFF_BYTES, 64 * 1024);
  // Turns of the event loop while the 64 reads of the hash run: counted, not timed.
  let turns = 0;
  let hashing = true;
  const spin = () => {
    if (!hashing) return;
    turns += 1;
    setImmediate(spin);
  };
  setImmediate(spin);
  const row = await h.files.whenReady('pf_001');
  hashing = false;
  assert.equal(row.state, 'ready');
  assert.ok(turns >= 8, `the loop turned ${turns} times while hashing`);
});

// ─── Run inputs (item 13) and the call tree (item 14) ───────────────────────

/** A run row: a top run (root null) or a child run of `root`. */
const addRun = (h, id, root = null, seq = 1) => h.db.prepare("INSERT INTO pipeline_runs (id, pipeline_id, seq, rev, parent_run_id, root_run_id, created_at, updated_at) VALUES (?, 'pl_x', ?, 1, ?, ?, 'now', 'now')").run(id, seq, root, root);

/** A directory link that needs no privilege (a junction on Windows), or null where none can be made. */
function dirLink(target, at) {
  try {
    fs.symlinkSync(target, at, 'junction');
    return at;
  } catch (error) {
    if (error?.code === 'EPERM') return null;
    throw error;
  }
}

test('registerInput: a run input in the working directory or the run directory is registered for the step that reads it, hashed, and kept while unchanged', async (t) => {
  const h = setup(t);
  const runDir = pipelineRunDir(h.dataDir, RUN);
  const content = png(16, 8, 40);
  const at = h.write(h.cwd, 'in/board.png', content);
  const made = h.files.registerInput({ runId: RUN, stepId: STEP, name: 'board', path: at, roots: [h.cwd, runDir] });
  assert.deepEqual(made, { ok: true, id: 'pf_001' });
  const row = await h.files.whenReady('pf_001');
  assert.deepEqual(
    [row.run_id, row.step_id, row.port, row.idx, row.relay, row.path, row.kind, row.bytes, row.sha256, row.mime, row.width, row.height, row.state],
    [RUN, STEP, 'input:board', 0, '', at, 'image', content.length, sha(content), 'image/png', 16, 8, 'ready'],
  );
  // Again, unchanged: the same row. Relative to the working directory: the same file.
  assert.deepEqual(h.files.registerInput({ runId: RUN, stepId: STEP, name: 'board', path: path.join('in', 'board.png'), roots: [h.cwd, runDir] }), { ok: true, id: 'pf_001' });
  // In the run's directory, as a list item: a plain file.
  const note = h.write(runDir, 'note.txt', 'hello');
  assert.deepEqual(h.files.registerInput({ runId: RUN, stepId: STEP, name: 'notes', idx: 1, path: note, roots: [h.cwd, runDir] }), { ok: true, id: 'pf_002' });
  const second = await h.files.whenReady('pf_002');
  assert.deepEqual([second.port, second.idx, second.kind, second.sha256], ['input:notes', 1, 'file', sha(Buffer.from('hello'))]);
  // Changed since: a new row in its place.
  fs.appendFileSync(at, 'more');
  assert.deepEqual(h.files.registerInput({ runId: RUN, stepId: STEP, name: 'board', path: at, roots: [h.cwd, runDir] }), { ok: true, id: 'pf_003' });
  assert.deepEqual(h.rows().map((entry) => entry.id), ['pf_002', 'pf_003']);
});

test('registerInput refuses: outside the roots, missing, a folder, network, device and drive-relative paths, a link on the way', (t) => {
  const h = setup(t);
  const roots = [h.cwd, pipelineRunDir(h.dataDir, RUN)];
  const register = (filePath) => h.files.registerInput({ runId: RUN, stepId: STEP, name: 'f', path: filePath, roots });
  const outside = h.write(h.elsewhere, 'secret.png', png(1, 1));
  assert.deepEqual(register(outside), { ok: false, code: 'outside' });
  assert.deepEqual(register(path.join(h.cwd, '..', 'elsewhere', 'secret.png')), { ok: false, code: 'outside' });
  assert.deepEqual(register(path.join(h.cwd, 'none.png')), { ok: false, code: 'missing' });
  assert.deepEqual(register(h.cwd), { ok: false, code: 'notFile' });
  for (const bad of ['\\\\host\\share\\a.png', '\\\\?\\C:\\work\\a.png', '\\\\.\\pipe\\a', 'C:a.png']) assert.deepEqual(register(bad), { ok: false, code: 'notLocal' }, bad);
  // A link on the way: a linked folder in the working directory, to a folder outside or inside it.
  h.write(path.join(h.cwd, 'real'), 'inner.png', png(1, 1));
  const out = dirLink(h.elsewhere, path.join(h.cwd, 'linked-out'));
  const inside = dirLink(path.join(h.cwd, 'real'), path.join(h.cwd, 'linked-in'));
  if (!out || !inside) return t.skip('directory links need a privilege on this system');
  assert.deepEqual(register(path.join(out, 'secret.png')), { ok: false, code: 'symlink' });
  assert.deepEqual(register(path.join(inside, 'inner.png')), { ok: false, code: 'symlink' });
  assert.deepEqual(register(path.join('linked-in', 'inner.png')), { ok: false, code: 'symlink' });
  assert.deepEqual(h.rows(), [], 'nothing refused is registered');
});

test('registerInput reads through a linked root: the root itself may be a link, a link below it may not', (t) => {
  const h = setup(t);
  const real = path.join(h.root, 'real-work');
  h.write(path.join(real, 'sub'), 'a.png', png(1, 1));
  const linkedRoot = dirLink(real, path.join(h.root, 'linked-work'));
  if (!linkedRoot) return t.skip('directory links need a privilege on this system');
  assert.deepEqual(h.files.registerInput({ runId: RUN, stepId: STEP, name: 'f', path: path.join(linkedRoot, 'sub', 'a.png'), roots: [linkedRoot] }), { ok: true, id: 'pf_001' });
  assert.equal(h.rows()[0].path, path.join(real, 'sub', 'a.png'), 'the real path is kept');
});

test('rootOf and sameRoot: a run with no root is its own; a child names its root; runs of another tree differ', (t) => {
  const h = setup(t);
  addRun(h, 'run_top', null, 1);
  addRun(h, 'run_child', 'run_top', 2);
  addRun(h, 'run_grand', 'run_top', 3);
  addRun(h, 'run_other', null, 4);
  assert.equal(h.files.rootOf('run_top'), 'run_top');
  assert.equal(h.files.rootOf('run_grand'), 'run_top');
  assert.equal(h.files.rootOf('run_norow'), 'run_norow');
  assert.equal(h.files.rootOf(''), '');
  assert.equal(h.files.sameRoot('run_top', 'run_child'), true);
  assert.equal(h.files.sameRoot('run_grand', 'run_child'), true);
  assert.equal(h.files.sameRoot('run_child', 'run_other'), false);
  assert.equal(h.files.sameRoot('run_norow', 'run_top'), false);
  assert.equal(h.files.sameRoot('', ''), false);
});

test('beforeResult hands on a ref a run of the same call tree registered as it is; one of another tree is looked at again', async (t) => {
  const h = setup(t);
  addRun(h, 'run_top', null, 1);
  addRun(h, 'run_child', 'run_top', 2);
  addRun(h, 'run_other', null, 3);
  const at = h.write(h.cwd, 'made.png', png(4, 4));
  const { outputs } = h.files.beforeResult({ runId: 'run_child', stepId: 'stp_child', cwd: h.cwd, ports: [IMAGE_PORT], outputs: { picture: { relay: 'this', path: at } } });
  await h.files.whenReady(outputs.picture.fileId);
  // The parent's join hands the child's file on: kept as the child registered it.
  const parent = h.files.beforeResult({ runId: 'run_top', stepId: 'stp_join', cwd: h.elsewhere, ports: [IMAGE_PORT], outputs: { picture: outputs.picture } });
  assert.deepEqual([parent.problems, parent.outputs.picture.fileId], [[], outputs.picture.fileId]);
  // Another tree's step names it: looked at in its own working directory, where it is not.
  const other = h.files.beforeResult({ runId: 'run_other', stepId: 'stp_other', cwd: h.elsewhere, ports: [IMAGE_PORT], outputs: { picture: outputs.picture } });
  assert.deepEqual(other.problems.map((problem) => problem.code), ['file_refused']);
  assert.equal(h.rows().length, 1);
});

test('fileRefFromRow: the row\'s values only; a claim the row has none of is dropped, a folder\'s claimed extensions too; a claimed length alone stays', () => {
  const ref = { relay: 'this', path: '/claimed/a.png', fileId: 'pf_claimed', bytes: 10, mime: 'image/gif', width: 1, height: 1, files: 3, sha256: 'f'.repeat(64), seconds: 4, extensions: ['png'] };
  const row = { id: 'pf_001', path: '/real/a.png', bytes: null, mime: null, width: null, height: null, files: null, sha256: null, seconds: null };
  assert.deepEqual(fileRefFromRow(ref, row), { relay: 'this', path: '/real/a.png', fileId: 'pf_001', seconds: 4 });
  const measured = { ...row, bytes: 5000, mime: 'image/png', width: 64, height: 32, sha256: 'a'.repeat(64), seconds: 2 };
  assert.deepEqual(fileRefFromRow(ref, measured), { relay: 'this', path: '/real/a.png', fileId: 'pf_001', bytes: 5000, mime: 'image/png', width: 64, height: 32, sha256: 'a'.repeat(64), seconds: 2 });
});

test('checkFileRef: a forged size, type or dimensions do not pass a port\'s limits; the registry row\'s values are checked and handed on', async (t) => {
  const h = setup(t);
  addRun(h, RUN);
  const content = png(64, 32, 5000);
  const at = h.write(h.cwd, 'big.png', content);
  const made = h.files.beforeResult({ runId: RUN, stepId: STEP, cwd: h.cwd, ports: [IMAGE_PORT], outputs: { picture: { relay: 'this', path: at } } });
  const { fileId } = made.outputs.picture;
  await h.files.whenReady(fileId);
  const forged = { relay: 'this', path: at, fileId, bytes: 10, mime: 'image/png', width: 8, height: 8 };
  const check = (constraints) => h.files.checkFileRef(forged, { name: 'picture', type: 'image', constraints }, { runId: RUN, at: 'input picture' });
  const refused = (constraints, message) => assert.deepEqual(check(constraints).problems, [{ code: 'port_value', message: `input picture: ${message}` }], message);
  refused({ maxBytes: 100 }, `is ${content.length} bytes, above the 100 allowed`);
  refused({ maxWidth: 32 }, 'its width is 64, above the 32 allowed');
  refused({ maxHeight: 16 }, 'its height is 32, above the 16 allowed');
  refused({ mime: 'image/jpeg' }, 'is image/png; allowed: image/jpeg');
  assert.deepEqual(check({ maxBytes: content.length, maxWidth: 64, maxHeight: 32, mime: 'image/png' }), {
    ref: { relay: 'this', path: at, fileId, bytes: content.length, mime: 'image/png', width: 64, height: 32, sha256: sha(content) },
    problems: [],
  });
});

test('checkFileRef: file_unknown for no fileId, an id with no row, a row of another call tree or at another path', async (t) => {
  const h = setup(t);
  addRun(h, 'run_top', null, 1);
  addRun(h, 'run_child', 'run_top', 2);
  addRun(h, 'run_other', null, 3);
  const at = h.write(h.cwd, 'a.png', png(4, 4));
  const { outputs } = h.files.beforeResult({ runId: 'run_child', stepId: 'stp_child', cwd: h.cwd, ports: [IMAGE_PORT], outputs: { picture: { relay: 'this', path: at } } });
  await h.files.whenReady(outputs.picture.fileId);
  const check = (ref, runId) => h.files.checkFileRef(ref, IMAGE_PORT, { runId, at: 'input picture' });
  assert.deepEqual(check(outputs.picture, 'run_top').problems, [], 'the same call tree, the same path');
  const unknown = (ref, runId) => assert.deepEqual(check(ref, runId), { ref, problems: [{ code: 'file_unknown', message: `input picture: ${ref.path} is not a file this run's tree registered` }] });
  unknown({ relay: 'this', path: at, bytes: 1 }, 'run_top');
  unknown({ ...outputs.picture, fileId: 'pf_none' }, 'run_top');
  unknown(outputs.picture, 'run_other');
  unknown({ ...outputs.picture, path: path.join(h.cwd, 'b.png') }, 'run_top');
});

test('checkFileRef fails closed: a limit on a value the row has none of is file_unmeasured, whatever the ref claims', async (t) => {
  const h = setup(t);
  addRun(h, RUN);
  const at = h.write(h.cwd, 'note.png', Buffer.from([0x00, 0x6e, 0x6f, 0xfe, 0x80]));
  const { outputs } = h.files.beforeResult({ runId: RUN, stepId: STEP, cwd: h.cwd, ports: [{ name: 'doc', type: 'file' }], outputs: { doc: { relay: 'this', path: at } } });
  const [row] = h.rows();
  assert.deepEqual([row.mime, row.width, row.height], [null, null, null]);
  const ref = { ...outputs.doc, mime: 'image/png', width: 10, height: 10 };
  const check = (constraints, options = {}) => h.files.checkFileRef(ref, { name: 'doc', type: 'file', constraints }, { runId: RUN, ...options });
  const unmeasured = (constraints, words, options) => {
    const checked = check(constraints, options);
    assert.deepEqual(checked.problems, [{ code: 'file_unmeasured', message: `its ${words} not known to this relay` }], words);
    assert.deepEqual([checked.ref.mime, checked.ref.width, checked.ref.height], [undefined, undefined, undefined], 'no claim goes on');
  };
  unmeasured({ maxWidth: 32 }, 'width is');
  unmeasured({ minHeight: 1 }, 'height is');
  unmeasured({ mime: 'image/png' }, 'media type is');
  unmeasured({ mime: 'image/*', minWidth: 1, maxWidth: 32, maxHeight: 32 }, 'media type and width and height are');
  // A row being written with no size: the size limit fails closed too.
  unmeasured({ maxBytes: 100 }, 'size is', { row: { ...row, bytes: null } });
  assert.deepEqual(check({ maxBytes: 100 }).problems, [], 'the row\'s own size fits');
});

test('checkFileRef: a claimed length is the one claim taken; it passes maxSeconds only while the row\'s own size fits the port', async (t) => {
  const h = setup(t);
  addRun(h, RUN);
  const content = Buffer.alloc(4000, 1);
  const at = h.write(h.cwd, 'clip.wav', content);
  const port = (constraints) => ({ name: 'clip', type: 'audio', constraints });
  const { outputs } = h.files.beforeResult({ runId: RUN, stepId: STEP, cwd: h.cwd, ports: [port({})], outputs: { clip: { relay: 'this', path: at } } });
  const ref = { ...outputs.clip, seconds: 3, bytes: 10 };
  const check = (constraints) => h.files.checkFileRef(ref, port(constraints), { runId: RUN });
  const fits = check({ maxSeconds: 5, maxBytes: 4000 });
  assert.deepEqual([fits.problems, fits.ref.seconds, fits.ref.bytes], [[], 3, 4000]);
  assert.deepEqual(check({ maxSeconds: 5, maxBytes: 100 }).problems, [{ code: 'port_value', message: 'is 4000 bytes, above the 100 allowed' }]);
  assert.deepEqual(check({ maxSeconds: 2 }).problems, [{ code: 'port_value', message: 'is 3 s long, above the 2 allowed' }]);
});

test('checkFileRef: the media type comes from the bytes alone; an mp4 is video, an mp3 or ogg is audio by its bytes, and unknown bytes stay unmeasured whatever the name', async (t) => {
  const h = setup(t);
  addRun(h, RUN);
  // An mp4 starts with its ftyp box: size, "ftyp", the major brand, a version and the compatible brands.
  const ftyp = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom', 'latin1'), Buffer.from([0, 0, 2, 0]), Buffer.from('isomiso2mp41', 'latin1'), Buffer.alloc(200, 7)]);
  // An mp3 with its ID3 tag and a first frame header; an ogg page; bytes no sniffer knows under an audio name.
  const mp3 = Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.from([3, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(200, 0)]);
  const ogg = Buffer.concat([Buffer.from('OggS', 'latin1'), Buffer.from([0, 2]), Buffer.alloc(200, 0)]);
  const blob = Buffer.concat([Buffer.from([0x00, 0x13, 0xfe, 0x80]), Buffer.alloc(200, 0)]);
  const files = { 'clip.mp4': ['video', ftyp], 'song.mp3': ['audio', mp3], 'song.ogg': ['audio', ogg], 'song.flac': ['audio', blob] };
  // One port per file: a step's rows are replaced by step, port and position.
  const ports = Object.entries(files).map(([name, [type]]) => ({ name: name.replace('.', '_'), type }));
  const outputs = Object.fromEntries(Object.entries(files).map(([name, [, content]]) => [name.replace('.', '_'), { relay: 'this', path: h.write(h.cwd, name, content) }]));
  const made = h.files.beforeResult({ runId: RUN, stepId: STEP, cwd: h.cwd, ports, outputs });
  const check = (name, type, constraints) => h.files.checkFileRef(made.outputs[name.replace('.', '_')], { name: 'media', type, constraints }, { runId: RUN, at: 'input media' });
  // (a) The ftyp header makes it video/mp4: a video limit passes, an audio limit does not.
  for (const mime of ['video/*', 'video/mp4']) assert.deepEqual(check('clip.mp4', 'video', { mime }).problems, [], `clip.mp4 passes ${mime}`);
  assert.deepEqual(check('clip.mp4', 'audio', { mime: 'audio/*' }).problems, [{ code: 'port_value', message: 'input media: is video/mp4; allowed: audio/*' }], 'clip.mp4 is refused at audio/*');
  // (b) The bytes make them audio: their own type passes, another is refused.
  for (const mime of ['audio/*', 'audio/mpeg']) assert.deepEqual(check('song.mp3', 'audio', { mime }).problems, [], `song.mp3 passes ${mime}`);
  assert.deepEqual(check('song.mp3', 'audio', { mime: 'audio/ogg' }).problems, [{ code: 'port_value', message: 'input media: is audio/mpeg; allowed: audio/ogg' }]);
  for (const mime of ['audio/*', 'audio/ogg']) assert.deepEqual(check('song.ogg', 'audio', { mime }).problems, [], `song.ogg passes ${mime}`);
  // (c) No signature the relay knows: the name gives no media type, so a media type limit fails closed.
  for (const mime of ['audio/*', 'audio/flac']) {
    assert.deepEqual(check('song.flac', 'audio', { mime }).problems, [{ code: 'file_unmeasured', message: 'input media: its media type is not known to this relay' }], `song.flac at ${mime}: the media type is not taken from the extension`);
  }
  // (d) Without a media type limit every one passes, its size checked on the row.
  for (const name of ['song.mp3', 'song.ogg', 'song.flac']) {
    assert.deepEqual(check(name, 'audio', {}).problems, [], `${name} passes a port without a media type limit`);
    assert.deepEqual(check(name, 'audio', { maxBytes: files[name][1].length }).problems, [], `${name} passes its own size`);
  }
});

test('checkFileRef: a length the relay measured wins over the claim, and maxSeconds is checked against it', async (t) => {
  const h = setup(t);
  addRun(h, RUN);
  // A WAV of 2 s: 8 kHz, mono, 16 bit.
  const data = Buffer.alloc(32000);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1'); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8, 'latin1');
  head.write('fmt ', 12, 'latin1'); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(8000, 24); head.writeUInt32LE(16000, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36, 'latin1'); head.writeUInt32LE(data.length, 40);
  const at = h.write(h.cwd, 'line.wav', Buffer.concat([head, data]));
  const port = (constraints) => ({ name: 'clip', type: 'audio', constraints });
  const { outputs } = h.files.beforeResult({ runId: RUN, stepId: STEP, cwd: h.cwd, ports: [port({})], outputs: { clip: { relay: 'this', path: at } } });
  const [row] = h.rows();
  assert.deepEqual([row.mime, row.seconds], ['audio/wav', 2]);
  const ref = { ...outputs.clip, seconds: 1 };
  const check = (constraints) => h.files.checkFileRef(ref, port(constraints), { runId: RUN });
  assert.deepEqual(check({ maxSeconds: 3, mime: 'audio/wav' }).problems, []);
  assert.equal(check({ maxSeconds: 3 }).ref.seconds, 2, 'the measured length, not the claim');
  assert.deepEqual(check({ maxSeconds: 1.5 }).problems, [{ code: 'port_value', message: 'is 2 s long, above the 1.5 allowed' }]);
});
