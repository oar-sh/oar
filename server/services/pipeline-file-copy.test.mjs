import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createPipelineFiles, pipelineRunDir } from './pipeline-files.mjs';
import {
  PIPELINE_FILE_COPY_CODES,
  createPipelineFileCopy,
  pipelineCopyWaitText,
  pipelinePeerRunDir,
} from './pipeline-file-copy.mjs';
import { REMOTE_RELAY_PIPELINE_FILE_PATHS } from '../../shared/remote-relay-contract.mjs';

// A file where a pipeline step runs (S6.2): two relays in one process, A
// (the run's home) and B (a paired relay), each with its own registry and
// data directory; the client hands A's calls to B's peer side and back, as
// the peer routes would, with the caller the pairing names.

const RUN = 'run_one';
const STEP = 'stp_one';
const QUIET = { warn() {} };
const sha = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

function png(width, height, extra = 0) {
  const head = Buffer.alloc(33 + extra);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head;
}

/** What the remote relay client throws for a refusal (httpError). */
function httpError({ status, body }) {
  return Object.assign(new Error(body?.error || `HTTP ${status}`), { status, detail: body?.code, remoteBody: body });
}

function relay(t, root, id, options = {}) {
  const dataDir = path.join(root, id, 'data');
  const cwd = path.join(root, id, 'work');
  for (const dir of [cwd, pipelineRunDir(dataDir, RUN)]) fs.mkdirSync(dir, { recursive: true });
  const db = new Database(':memory:');
  applySchema(db);
  let serial = 0;
  const files = createPipelineFiles({
    db, dataDir, selfRelayId: id, now: () => '2026-12-18T08:00:00.000Z',
    randomId: () => `pf_${id.slice(-1)}${String(serial += 1).padStart(2, '0')}`, logger: QUIET,
  });
  t.after(() => files.close());
  return { id, db, dataDir, cwd, files, options };
}

function setup(t, { aOptions = {}, bOptions = {}, wire = {} } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pfc-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = relay(t, root, 'relay-a');
  const b = relay(t, root, 'relay-b');
  const calls = [];
  const sides = {};
  // A client of `from`: requests go to the other side's peer answers.
  const clientOf = (from) => ({
    async request(entry, method, route, { body, query, raw } = {}) {
      const to = sides[entry.relayId];
      calls.push({ from, to: entry.relayId, method, route, args: body || query, raw: !!raw });
      if (wire.before) await wire.before({ from, method, route, args: body || query });
      if (method === 'POST' && route === REMOTE_RELAY_PIPELINE_FILE_PATHS.stat) {
        const result = await to.copy.peerStat({ caller: from, ...body });
        if (result.status !== 200) throw httpError(result);
        return result.body;
      }
      if (method === 'GET' && route === REMOTE_RELAY_PIPELINE_FILE_PATHS.content) {
        assert.equal(raw, true, 'the content is read raw');
        const result = await to.copy.peerOpen({ caller: from, ...query });
        if (!result.stream) throw httpError(result);
        return { status: 200, body: wire.body ? wire.body(result.stream) : result.stream };
      }
      throw new Error(`unexpected ${method} ${route}`);
    },
  });
  const registryOf = (...ids) => ({ get: (id) => (ids.includes(id) ? { id: `entry-${id}`, relayId: id, name: id } : null), list: () => [] });
  let copies = 0;
  for (const [side, other, options] of [[a, b, aOptions], [b, a, bOptions]]) {
    side.copy = createPipelineFileCopy({
      files: side.files,
      dataDir: side.dataDir,
      client: clientOf(side.id),
      registry: registryOf(other.id),
      now: () => '2026-12-18T08:01:00.000Z',
      randomId: (prefix) => `${prefix}_${side.id.slice(-1)}${String(copies += 1).padStart(2, '0')}`,
      logger: QUIET,
      ...options,
    });
    sides[side.id] = side;
  }
  const write = (dir, name, content) => {
    const at = path.join(dir, name);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, content);
    return at;
  };
  const rows = (side, table = 'pipeline_files') => side.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row) => ({ ...row }));
  return { root, a, b, calls, write, rows };
}

/** Registers a file of `side` for the run as a step result would, and waits for its hash. */
async function register(side, at, { port = 'picture', type = 'image', step = STEP } = {}) {
  const { outputs, problems } = side.files.beforeResult({ runId: RUN, stepId: step, cwd: side.cwd, ports: [{ name: port, type }], outputs: { [port]: { relay: 'this', path: at } } });
  assert.deepEqual(problems, []);
  await side.files.whenReady(outputs[port].fileId);
  return outputs[port].fileId;
}

test('pipelineCopyWaitText and pipelinePeerRunDir', () => {
  assert.equal(pipelineCopyWaitText(1, 0), 'copying 1 file, 0 MB');
  assert.equal(pipelineCopyWaitText(3, 12_540_000), 'copying 3 files, 12.5 MB');
  const home = pipelinePeerRunDir(path.join('/', 'data'), 'relay-a', RUN);
  assert.equal(home, path.join('/', 'data', 'pipelines', 'peer-runs', sha('relay-a').slice(0, 16), RUN));
  assert.throws(() => pipelinePeerRunDir('/data', 'relay-a', '../x'), /not a run id/);
  assert.throws(() => pipelinePeerRunDir('/data', '', RUN), /needs the data directory/);
});

test('a file of this relay: its registered path once hashed; wait:false answers hashing; another run is unknown', async (t) => {
  const h = setup(t);
  const content = png(64, 32, 2000);
  const at = h.write(h.a.cwd, 'board.png', content);
  const { outputs } = h.a.files.beforeResult({ runId: RUN, stepId: STEP, cwd: h.a.cwd, ports: [{ name: 'picture', type: 'image' }], outputs: { picture: { relay: 'this', path: at } } });
  const ref = outputs.picture;
  const early = await h.a.copy.localPathFor(ref, { runId: RUN, wait: false });
  assert.deepEqual(early, { ok: false, code: 'hashing', message: PIPELINE_FILE_COPY_CODES.hashing });
  assert.deepEqual(await h.a.copy.localPathFor(ref, { runId: RUN }), {
    ok: true, path: at, fileId: ref.fileId, bytes: content.length, sha256: sha(content), mime: 'image/png', width: 64, height: 32, copied: false,
  });
  assert.equal((await h.a.copy.localPathFor(ref, { runId: 'run_two' })).code, 'unknown');
  assert.equal((await h.a.copy.localPathFor({ relay: 'this', fileId: 'pf_nope' }, { runId: RUN })).code, 'unknown');
  fs.appendFileSync(at, 'x');
  assert.equal((await h.a.copy.localPathFor(ref, { runId: RUN })).code, 'gone');
  assert.deepEqual(h.calls, [], 'nothing went to another relay');
});

test('the home relay copies a file of a paired relay into the run, registers it ready, and uses the copy again', async (t) => {
  const progress = [];
  const h = setup(t);
  // B ran a step of A's run in its working directory, and lets A read it.
  h.b.copy = createPipelineFileCopy({ files: h.b.files, dataDir: h.b.dataDir, ticketCwds: ({ caller, runId }) => (caller === 'relay-a' && runId === RUN ? [h.b.cwd] : []), logger: QUIET });
  const content = Buffer.concat([png(800, 600), crypto.randomBytes(300_000)]);
  const at = h.write(h.b.cwd, 'out/render one.png', content);
  const ref = { relay: 'relay-b', path: at };
  const got = await h.a.copy.localPathFor(ref, { runId: RUN, stepId: STEP, onProgress: (p) => progress.push(p) });
  const target = path.join(pipelineRunDir(h.a.dataDir, RUN), 'in', `${sha(content).slice(0, 16)}-render_one.png`);
  assert.deepEqual(got, { ok: true, path: target, fileId: 'pf_a02', bytes: content.length, sha256: sha(content), mime: 'image/png', width: 800, height: 600, copied: true });
  assert.deepEqual(fs.readFileSync(target), content);
  assert.equal(fs.existsSync(`${target}.part`), false);
  assert.ok(progress.length >= 1 && progress[0].total === content.length);
  assert.deepEqual(h.calls.map((call) => [call.method, call.route, call.raw]), [
    ['POST', REMOTE_RELAY_PIPELINE_FILE_PATHS.stat, false],
    ['GET', REMOTE_RELAY_PIPELINE_FILE_PATHS.content, true],
  ]);
  assert.deepEqual(h.calls[1].args, { run: RUN, path: at, sha256: sha(content) });
  const [copy] = h.rows(h.a, 'pipeline_file_copies');
  assert.equal(copy.state, 'done');
  assert.equal(copy.source_relay, 'relay-b');
  assert.equal(copy.local_path, target);
  assert.equal(copy.sha256, sha(content));
  const [row] = h.rows(h.a);
  assert.deepEqual({ id: row.id, run: row.run_id, relay: row.relay, path: row.path, kind: row.kind, state: row.state, sha256: row.sha256, port: row.port },
    { id: 'pf_a02', run: RUN, relay: '', path: target, kind: 'image', state: 'ready', sha256: sha(content), port: `copy:${copy.id}:${sha(content).slice(0, 16)}` });
  assert.deepEqual(h.a.files.fileForUse('pf_a02').ok, true);

  // Asked again (another step): the size and hash are asked, the bytes are not fetched again.
  const again = await h.a.copy.localPathFor(ref, { runId: RUN, stepId: STEP });
  assert.deepEqual(again, got);
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[2].route, REMOTE_RELAY_PIPELINE_FILE_PATHS.stat);
  assert.equal(h.rows(h.a).length, 1);
  assert.equal(h.rows(h.a, 'pipeline_file_copies').length, 1);
});

test('two steps that need the same file at once share one copy', async (t) => {
  const h = setup(t);
  const content = crypto.randomBytes(50_000);
  const at = h.write(h.b.cwd, 'data.bin', content);
  h.b.copy = createPipelineFileCopy({ files: h.b.files, dataDir: h.b.dataDir, ticketCwds: () => [h.b.cwd], logger: QUIET });
  const ref = { relay: 'relay-b', path: at };
  const [one, two] = await Promise.all([h.a.copy.localPathFor(ref, { runId: RUN }), h.a.copy.localPathFor(ref, { runId: RUN })]);
  assert.deepEqual(one, two);
  assert.equal(one.ok, true);
  assert.equal(h.calls.filter((call) => call.route === REMOTE_RELAY_PIPELINE_FILE_PATHS.content).length, 1);
});

test('two copies of the same bytes and name under different keys write their own .part, and both end well', async (t) => {
  const parts = [];
  // Both content requests are in before either body flows: the copies overlap.
  let arrived = 0;
  let release;
  const both = new Promise((resolve) => { release = resolve; });
  const before = async ({ route }) => {
    if (route !== REMOTE_RELAY_PIPELINE_FILE_PATHS.content) return;
    if ((arrived += 1) === 2) release();
    await both;
  };
  const h = setup(t, { wire: { before }, aOptions: { openWrite: (filePath) => { parts.push(filePath); return fs.createWriteStream(filePath); } } });
  const content = crypto.randomBytes(200_000);
  const one = h.write(h.b.cwd, 'x/pic.bin', content);
  const two = h.write(h.b.cwd, 'y/pic.bin', content);
  h.b.copy = createPipelineFileCopy({ files: h.b.files, dataDir: h.b.dataDir, ticketCwds: () => [h.b.cwd], logger: QUIET });
  const [a, b] = await Promise.all([
    h.a.copy.localPathFor({ relay: 'relay-b', path: one }, { runId: RUN }),
    h.a.copy.localPathFor({ relay: 'relay-b', path: two }, { runId: RUN }),
  ]);
  assert.equal(a.ok && b.ok, true, JSON.stringify([a, b]));
  assert.equal(a.path, b.path, 'the same target');
  assert.equal(parts.length, 2);
  assert.notEqual(parts[0], parts[1], 'each copy its own .part');
  assert.deepEqual(fs.readFileSync(a.path), content);
  assert.deepEqual(fs.readdirSync(path.dirname(a.path)), [path.basename(a.path)], 'no .part left');
});

test('a rename refused while the other copy\'s target is right: the copy ends well, and its own .part is removed', async (t) => {
  const h = setup(t);
  h.b.copy = createPipelineFileCopy({ files: h.b.files, dataDir: h.b.dataDir, ticketCwds: () => [h.b.cwd], logger: QUIET });
  const content = crypto.randomBytes(100_000);
  const at = h.write(h.b.cwd, 'pic.bin', content);
  // The other copy wrote the target first, and holds it open: the rename is refused.
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (!String(from).endsWith('.part')) return rename(from, to);
    fs.copyFileSync(from, to);
    throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
  });
  const got = await h.a.copy.localPathFor({ relay: 'relay-b', path: at }, { runId: RUN });
  assert.equal(got.ok, true, JSON.stringify(got));
  assert.deepEqual(fs.readFileSync(got.path), content);
  assert.deepEqual(fs.readdirSync(path.dirname(got.path)), [path.basename(got.path)], 'no .part left');
});

test('a write that fails (a full disk) fails the copy: unwritable, the .part removed, the relay still copies', async (t) => {
  let opened = 0;
  // The first chunk lands in the .part file, the second fails as a full disk does.
  const fullDisk = (filePath) => {
    opened += 1;
    if (opened > 1) return fs.createWriteStream(filePath);
    fs.writeFileSync(filePath, '');
    let chunks = 0;
    return new Writable({
      write(chunk, _encoding, done) {
        chunks += 1;
        if (chunks > 1) return done(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }));
        fs.appendFileSync(filePath, chunk);
        return done();
      },
    });
  };
  const h = setup(t, { aOptions: { openWrite: fullDisk } });
  h.b.copy = createPipelineFileCopy({ files: h.b.files, dataDir: h.b.dataDir, ticketCwds: () => [h.b.cwd], logger: QUIET });
  const content = crypto.randomBytes(300_000);
  const at = h.write(h.b.cwd, 'data.bin', content);
  const got = await h.a.copy.localPathFor({ relay: 'relay-b', path: at }, { runId: RUN });
  assert.deepEqual(got, { ok: false, code: 'unwritable', message: PIPELINE_FILE_COPY_CODES.unwritable });
  const inDir = path.join(pipelineRunDir(h.a.dataDir, RUN), 'in');
  assert.deepEqual(fs.readdirSync(inDir), [], 'the partial file is removed');
  const [copy] = h.rows(h.a, 'pipeline_file_copies');
  assert.deepEqual([copy.state, copy.error], ['failed', 'unwritable']);
  // Still up: the next copy goes through.
  const again = await h.a.copy.localPathFor({ relay: 'relay-b', path: at }, { runId: RUN });
  assert.equal(again.ok, true);
  assert.deepEqual(fs.readFileSync(again.path), content);
});

test('a body that stops arriving fails the copy after the idle limit: stalled, the read stopped, the .part removed', { timeout: 10_000 }, async (t) => {
  let source = null;
  // One chunk, then nothing: the peer stalls with the headers sent.
  const stall = (stream) => {
    stream.destroy();
    source = new Readable({ read() {} });
    source.push(Buffer.alloc(1000, 1));
    return source;
  };
  const h = setup(t, { wire: { body: stall }, aOptions: { limits: { idleMs: 50 } } });
  h.b.copy = createPipelineFileCopy({ files: h.b.files, dataDir: h.b.dataDir, ticketCwds: () => [h.b.cwd], logger: QUIET });
  const at = h.write(h.b.cwd, 'data.bin', crypto.randomBytes(5000));
  const got = await h.a.copy.localPathFor({ relay: 'relay-b', path: at }, { runId: RUN });
  assert.deepEqual(got, { ok: false, code: 'stalled', message: PIPELINE_FILE_COPY_CODES.stalled });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(source.destroyed, true, 'the stalled read is given up');
  assert.deepEqual(fs.readdirSync(path.join(pipelineRunDir(h.a.dataDir, RUN), 'in')), []);
  const [copy] = h.rows(h.a, 'pipeline_file_copies');
  assert.deepEqual([copy.state, copy.error], ['failed', 'stalled']);
});

test('bytes that do not match the sha256 drop the copy: changed, no .part, the copy failed', async (t) => {
  const tamper = (stream) => Readable.from((async function* () {
    for await (const chunk of stream) {
      const copy = Buffer.from(chunk);
      copy[0] ^= 0xff;
      yield copy;
    }
  })());
  const h = setup(t, { wire: { body: tamper } });
  const content = crypto.randomBytes(4096);
  const at = h.write(h.b.cwd, 'data.bin', content);
  h.b.copy = createPipelineFileCopy({ files: h.b.files, dataDir: h.b.dataDir, ticketCwds: () => [h.b.cwd], logger: QUIET });
  const got = await h.a.copy.localPathFor({ relay: 'relay-b', path: at }, { runId: RUN });
  assert.deepEqual(got, { ok: false, code: 'changed', message: PIPELINE_FILE_COPY_CODES.changed });
  const inDir = path.join(pipelineRunDir(h.a.dataDir, RUN), 'in');
  assert.deepEqual(fs.readdirSync(inDir), []);
  const [copy] = h.rows(h.a, 'pipeline_file_copies');
  assert.deepEqual([copy.state, copy.error], ['failed', 'changed']);
  assert.deepEqual(h.rows(h.a), [], 'nothing registered');
});

test('more bytes than the stat named stop the copy: changed', async (t) => {
  const longer = (stream) => Readable.from((async function* () {
    for await (const chunk of stream) yield chunk;
    yield Buffer.from('more');
  })());
  const h = setup(t, { wire: { body: longer } });
  const at = h.write(h.b.cwd, 'data.bin', crypto.randomBytes(1000));
  h.b.copy = createPipelineFileCopy({ files: h.b.files, dataDir: h.b.dataDir, ticketCwds: () => [h.b.cwd], logger: QUIET });
  assert.equal((await h.a.copy.localPathFor({ relay: 'relay-b', path: at }, { runId: RUN })).code, 'changed');
});

test('a file that changes between stat and content: the peer answers 409 changed', async (t) => {
  let at = '';
  const h = setup(t, {
    wire: {
      before: ({ route }) => {
        if (route === REMOTE_RELAY_PIPELINE_FILE_PATHS.content) fs.writeFileSync(at, crypto.randomBytes(2001));
      },
    },
  });
  at = h.write(h.b.cwd, 'data.bin', crypto.randomBytes(2000));
  h.b.copy = createPipelineFileCopy({ files: h.b.files, dataDir: h.b.dataDir, ticketCwds: () => [h.b.cwd], logger: QUIET });
  assert.equal((await h.a.copy.localPathFor({ relay: 'relay-b', path: at }, { runId: RUN })).code, 'changed');
});

test('refusals: an unpaired relay, a file too large, a folder, outside what the peer keeps for the run, a peer that cannot be reached', async (t) => {
  const h = setup(t, { aOptions: { limits: { bytesMax: 100 } } });
  h.b.copy = createPipelineFileCopy({ files: h.b.files, dataDir: h.b.dataDir, ticketCwds: ({ caller }) => (caller === 'relay-a' ? [h.b.cwd] : []), logger: QUIET });
  const big = h.write(h.b.cwd, 'big.bin', Buffer.alloc(101));
  const small = h.write(h.b.cwd, 'small.bin', Buffer.alloc(10));
  fs.mkdirSync(path.join(h.b.cwd, 'folder'));
  const outside = h.write(path.join(h.root, 'relay-b'), 'secret.txt', 'no');
  const code = async (ref) => (await h.a.copy.localPathFor(ref, { runId: RUN })).code;
  assert.equal(await code({ relay: 'relay-c', path: small }), 'relay_unknown');
  assert.equal(await code({ relay: 'relay-b', path: big }), 'too_large');
  assert.equal(await code({ relay: 'relay-b', path: path.join(h.b.cwd, 'folder') }), 'folder');
  // The paired relay refuses what it does not serve for the run (a run input there is a known limit): its own code, not 'gone'.
  assert.equal(await code({ relay: 'relay-b', path: outside }), 'paired_not_served');
  assert.equal(await code({ relay: 'relay-b', path: path.join(h.b.cwd, 'missing.bin') }), 'paired_not_served');
  assert.equal((await h.a.copy.localPathFor({ relay: 'relay-b', path: small }, { runId: RUN })).ok, true, 'a small file is copied');
  assert.equal(await code({ relay: 'relay-b' }), 'unknown');
  assert.equal(await code('not a ref'), 'unknown');
  const offline = createPipelineFileCopy({
    files: h.a.files, dataDir: h.a.dataDir, registry: { get: () => ({ relayId: 'relay-b' }) }, logger: QUIET,
    client: { async request() { throw Object.assign(new Error('offline'), { code: 'REMOTE_RELAY_OFFLINE' }); } },
  });
  assert.equal((await offline.localPathFor({ relay: 'relay-b', path: small }, { runId: RUN })).code, 'relay_unreachable');
  const forbidden = createPipelineFileCopy({
    files: h.a.files, dataDir: h.a.dataDir, registry: { get: () => ({ relayId: 'relay-b' }) }, logger: QUIET,
    client: { async request() { throw httpError({ status: 403, body: { code: 'REMOTE_RELAY_FORBIDDEN' } }); } },
  });
  assert.equal((await forbidden.localPathFor({ relay: 'relay-b', path: small }, { runId: RUN })).code, 'relay_forbidden');
});

test('a relay that runs a step of another relay\'s run fetches a registered file by its id into peer-runs, and registers nothing', async (t) => {
  const touches = [];
  const h = setup(t, { aOptions: { runTouches: ({ runId, relayId }) => { touches.push([runId, relayId]); return runId === RUN && relayId === 'relay-b'; } } });
  const content = png(128, 128, 4000);
  const fileId = await register(h.a, h.write(h.a.cwd, 'board.png', content));
  const got = await h.b.copy.localPathFor({ relay: 'relay-a', fileId }, { runId: RUN, stepId: STEP, home: 'relay-a' });
  const target = path.join(pipelinePeerRunDir(h.b.dataDir, 'relay-a', RUN), 'in', `${sha(content).slice(0, 16)}-file`);
  assert.deepEqual(got, { ok: true, path: target, fileId, bytes: content.length, sha256: sha(content), mime: 'image/png', width: 128, height: 128, copied: true });
  assert.deepEqual(h.calls.map((call) => call.args), [{ run: RUN, fileId }, { run: RUN, fileId, sha256: sha(content) }]);
  assert.deepEqual(touches[0], [RUN, 'relay-b']);
  assert.deepEqual(h.rows(h.b), [], 'the home relay holds the registry');
  assert.equal(h.rows(h.b, 'pipeline_file_copies')[0].file_id, fileId);

  // Its own output there, named by path: read where it lies, inside peer-runs.
  const own = h.write(path.join(pipelinePeerRunDir(h.b.dataDir, 'relay-a', RUN), 'out'), 'note.txt', 'hello');
  const mine = await h.b.copy.localPathFor({ relay: 'relay-b', path: own }, { runId: RUN, home: 'relay-a' });
  assert.deepEqual([mine.ok, mine.path, mine.sha256, mine.copied], [true, own, sha(Buffer.from('hello')), false]);
  const stray = h.write(h.b.cwd, 'stray.txt', 'x');
  assert.equal((await h.b.copy.localPathFor({ relay: 'relay-b', path: stray }, { runId: RUN, home: 'relay-a' })).code, 'unknown');
});

test('the peer side: a registered file only for a relay that works on the run, only of that run; one 404 for every not-found case', async (t) => {
  let touching = true;
  const h = setup(t, { aOptions: { runTouches: () => touching } });
  const content = png(10, 10, 100);
  const fileId = await register(h.a, h.write(h.a.cwd, 'x.png', content));
  const ok = await h.a.copy.peerStat({ caller: 'relay-b', run: RUN, fileId });
  assert.deepEqual(ok, { status: 200, body: { ok: true, bytes: content.length, sha256: sha(content), mime: 'image/png', width: 10, height: 10, mtimeMs: h.rows(h.a)[0].mtime_ms } });
  const notFound = { status: 404, body: { ok: false, code: 'not_found', error: 'No such file for this run' } };
  assert.deepEqual(await h.a.copy.peerStat({ caller: 'relay-b', run: 'run_two', fileId }), notFound);
  assert.deepEqual(await h.a.copy.peerStat({ caller: 'relay-b', run: RUN, fileId: 'pf_nope' }), notFound);
  assert.deepEqual(await h.a.copy.peerStat({ caller: '', run: RUN, fileId }), notFound);
  assert.deepEqual(await h.a.copy.peerStat({ caller: 'relay-b', run: '../x', fileId }), notFound);
  // A path of the registry's file is not readable by path: only inside what A keeps for B's runs.
  assert.deepEqual(await h.a.copy.peerStat({ caller: 'relay-b', run: RUN, path: h.rows(h.a)[0].path }), notFound);
  touching = false;
  assert.deepEqual(await h.a.copy.peerStat({ caller: 'relay-b', run: RUN, fileId }), notFound);
  touching = true;

  const open = await h.a.copy.peerOpen({ caller: 'relay-b', run: RUN, fileId, sha256: sha(content) });
  assert.equal(open.status, 200);
  assert.equal(open.bytes, content.length);
  assert.equal(open.mime, 'image/png');
  const chunks = [];
  for await (const chunk of open.stream) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), content);
  const wrongSha = await h.a.copy.peerOpen({ caller: 'relay-b', run: RUN, fileId, sha256: 'a'.repeat(64) });
  assert.deepEqual([wrongSha.status, wrongSha.body.code], [409, 'changed']);
  fs.appendFileSync(h.rows(h.a)[0].path, 'more');
  assert.deepEqual(await h.a.copy.peerOpen({ caller: 'relay-b', run: RUN, fileId, sha256: sha(content) }), notFound);
});

test('the peer side by path: inside the caller\'s peer-runs directory and its steps\' working directories only; a folder is 409', async (t) => {
  const h = setup(t);
  const ticketCwd = path.join(h.root, 'relay-a', 'ticket');
  h.a.copy = createPipelineFileCopy({ files: h.a.files, dataDir: h.a.dataDir, ticketCwds: ({ caller, runId }) => (caller === 'relay-b' && runId === RUN ? [ticketCwd] : []), logger: QUIET });
  const kept = h.write(path.join(pipelinePeerRunDir(h.a.dataDir, 'relay-b', RUN), 'out'), 'a.txt', 'kept');
  const worked = h.write(ticketCwd, 'b.txt', 'worked');
  const otherCaller = h.write(path.join(pipelinePeerRunDir(h.a.dataDir, 'relay-c', RUN), 'out'), 'c.txt', 'not yours');
  const stat = (caller, filePath, run = RUN) => h.a.copy.peerStat({ caller, run, path: filePath });
  assert.equal((await stat('relay-b', kept)).body.sha256, sha(Buffer.from('kept')));
  assert.equal((await stat('relay-b', worked)).body.sha256, sha(Buffer.from('worked')));
  assert.equal((await stat('relay-b', 'out/a.txt')).body.sha256, sha(Buffer.from('kept')), 'a relative path is read from the peer-runs directory');
  assert.equal((await stat('relay-b', otherCaller)).status, 404);
  assert.equal((await stat('relay-c', worked)).status, 404);
  assert.equal((await stat('relay-b', worked, 'run_two')).status, 404);
  assert.equal((await stat('relay-b', path.join(ticketCwd, '..', 'ticket', '..', 'data'))).status, 404);
  assert.deepEqual((await stat('relay-b', ticketCwd)).body.code, 'folder');
  assert.equal((await stat('relay-b', ticketCwd)).status, 409);
  let linked = false;
  try {
    fs.symlinkSync(worked, path.join(ticketCwd, 'link.txt'), 'file');
    linked = true;
  } catch {}
  if (linked) assert.equal((await stat('relay-b', path.join(ticketCwd, 'link.txt'))).status, 404, 'a symlink is never followed');
});

test('attachableImages: PNG, JPEG and WebP within the limits, at most max; the rest refused with its port and item', async (t) => {
  const h = setup(t);
  const ok1 = await register(h.a, h.write(h.a.cwd, 'one.png', png(640, 480, 10)), { port: 'one' });
  const wide = await register(h.a, h.write(h.a.cwd, 'wide.png', png(16385, 10, 10)), { port: 'wide' });
  const many = await register(h.a, h.write(h.a.cwd, 'many.png', png(9000, 9000, 10)), { port: 'many' });
  const notImage = await register(h.a, h.write(h.a.cwd, 'note.txt', 'just text'), { port: 'note', type: 'file' });
  const ok2 = await register(h.a, h.write(h.a.cwd, 'two.png', png(20, 20, 10)), { port: 'two' });
  const ports = [
    { name: 'shots', type: 'list', items: { type: 'image' } },
    { name: 'single', type: 'image' },
    { name: 'text', type: 'text' },
  ];
  const ref = (fileId) => ({ relay: 'this', fileId });
  const result = await h.a.copy.attachableImages({
    runId: RUN, stepId: STEP, ports, max: 2,
    inputs: { shots: [ref(ok1), ref(wide), ref(many), ref(notImage), ref('pf_nope')], single: ref(ok2), text: 'hi' },
  });
  assert.deepEqual(result.images.map((image) => [image.port, image.idx, image.fileId, image.mime, image.width, image.height]), [
    ['shots', 0, ok1, 'image/png', 640, 480],
    ['single', 0, ok2, 'image/png', 20, 20],
  ]);
  assert.deepEqual(result.refused.map((item) => [item.port, item.idx, item.code]), [
    ['shots', 1, 'image_too_large'],
    ['shots', 2, 'image_too_large'],
    ['shots', 3, 'not_image'],
    ['shots', 4, 'unknown'],
  ]);
  assert.match(result.refused[0].message, /^shots item 2 is larger than an image a model may take$/);
  const capped = await h.a.copy.attachableImages({ runId: RUN, ports: [{ name: 'shots', type: 'list', items: { type: 'image' } }], inputs: { shots: [ref(ok1), ref(ok2)] }, max: 1 });
  assert.deepEqual(capped.images.map((image) => image.fileId), [ok1]);
  assert.deepEqual(capped.refused.map((item) => [item.code, item.message]), [['too_many', 'shots item 2 is past the 1 images a step may take']]);
  assert.deepEqual(await h.a.copy.attachableImages({ runId: RUN, ports: null, inputs: null }), { images: [], refused: [] });
});

// ─── Run inputs (item 13) and the call tree (item 14) ───────────────────────

const addRun = (side, id, root = null, seq = 1) => side.db.prepare("INSERT INTO pipeline_runs (id, pipeline_id, seq, rev, parent_run_id, root_run_id, created_at, updated_at) VALUES (?, 'pl_x', ?, 1, ?, ?, 'now', 'now')").run(id, seq, root, root);

test('a run input no step handed on is registered for the step that reads it, inside the step\'s working directory or the run directory', async (t) => {
  const h = setup(t);
  const roots = [h.a.cwd, pipelineRunDir(h.a.dataDir, RUN)];
  const content = png(32, 16, 500);
  const at = h.write(h.a.cwd, 'board.png', content);
  const got = await h.a.copy.localPathFor({ relay: 'this', path: at }, { runId: RUN, stepId: STEP, roots, input: { port: 'board', idx: 0 } });
  assert.deepEqual(got, { ok: true, path: at, fileId: 'pf_a01', bytes: content.length, sha256: sha(content), mime: 'image/png', width: 32, height: 16, copied: false });
  assert.deepEqual(h.rows(h.a).map((row) => [row.run_id, row.step_id, row.port, row.state]), [[RUN, STEP, 'input:board', 'ready']]);
  // Without roots (no step to read it for) a path no step handed on stays unknown.
  const plain = h.write(h.a.cwd, 'plain.txt', 'x');
  assert.equal((await h.a.copy.localPathFor({ relay: 'this', path: plain }, { runId: RUN })).code, 'unknown');
  assert.deepEqual(h.calls, [], 'nothing went to another relay');
});

test('a run input outside, missing, behind a link or not local is refused with its own code, naming the input and where it may lie', async (t) => {
  const h = setup(t);
  const roots = [h.a.cwd, pipelineRunDir(h.a.dataDir, RUN)];
  const outside = h.write(path.join(h.root, 'relay-a'), 'secret.txt', 'no');
  const read = (filePath, input = { port: 'f', idx: 0 }) => h.a.copy.localPathFor({ relay: 'this', path: filePath }, { runId: RUN, stepId: STEP, roots, input });
  const refused = await read(outside);
  assert.deepEqual(refused, {
    ok: false, code: 'outside', input: true,
    message: `input f: ${outside} ${PIPELINE_FILE_COPY_CODES.outside} (it may lie in: ${roots.join(', ')})`,
  });
  assert.equal((await read(path.join(h.a.cwd, 'none.txt'))).code, 'missing');
  assert.equal((await read(h.a.cwd)).code, 'folder');
  assert.equal((await read('\\\\host\\share\\a.png')).code, 'not_local');
  assert.equal((await read('C:a.png')).code, 'not_local');
  const item = await read(outside, { port: 'shots', idx: 2, list: true });
  assert.ok(item.message.startsWith(`input shots item 3: ${outside} `), item.message);
  fs.mkdirSync(path.join(h.root, 'relay-a', 'away'));
  h.write(path.join(h.root, 'relay-a', 'away'), 'a.txt', 'away');
  let linked = path.join(h.a.cwd, 'away');
  try {
    fs.symlinkSync(path.join(h.root, 'relay-a', 'away'), linked, 'junction');
  } catch (error) {
    if (error?.code !== 'EPERM') throw error;
    linked = null;
  }
  if (linked) assert.equal((await read(path.join(linked, 'a.txt'))).code, 'symlink');
  assert.deepEqual(h.rows(h.a), [], 'nothing refused is registered');
  for (const code of ['outside', 'not_local', 'symlink', 'missing', 'unreadable', 'paired_not_served']) assert.equal(typeof PIPELINE_FILE_COPY_CODES[code], 'string', code);
});

test('the call tree: a parent\'s file is read in a child run and a child\'s in its parent; a run of another tree is refused', async (t) => {
  const h = setup(t, { aOptions: { runTouches: () => true } });
  addRun(h.a, RUN, null, 1);
  addRun(h.a, 'run_kid', RUN, 2);
  addRun(h.a, 'run_else', null, 3);
  const parentFile = await register(h.a, h.write(h.a.cwd, 'parent.png', png(8, 8)));
  const childAt = h.write(h.a.cwd, 'child.png', png(4, 4));
  const { outputs } = h.a.files.beforeResult({ runId: 'run_kid', stepId: 'stp_kid', cwd: h.a.cwd, ports: [{ name: 'picture', type: 'image' }], outputs: { picture: { relay: 'this', path: childAt } } });
  await h.a.files.whenReady(outputs.picture.fileId);
  const read = async (ref, runId) => (await h.a.copy.localPathFor(ref, { runId })).code || 'ok';
  // Parent → child, by id and by path.
  assert.equal(await read({ relay: 'this', fileId: parentFile }, 'run_kid'), 'ok');
  assert.equal(await read({ relay: 'this', path: path.join(h.a.cwd, 'parent.png') }, 'run_kid'), 'ok');
  // Child → parent, by id and by path.
  assert.equal(await read({ relay: 'this', fileId: outputs.picture.fileId }, RUN), 'ok');
  assert.equal(await read({ relay: 'this', path: childAt }, RUN), 'ok');
  // Another tree: refused, by id and by path.
  assert.equal(await read({ relay: 'this', fileId: parentFile }, 'run_else'), 'unknown');
  assert.equal(await read({ relay: 'this', path: childAt }, 'run_else'), 'unknown');
  // A paired relay running a step of the child run copies the parent's file by its id; for another tree, 404.
  assert.equal((await h.a.copy.peerStat({ caller: 'relay-b', run: 'run_kid', fileId: parentFile })).status, 200);
  assert.equal((await h.a.copy.peerStat({ caller: 'relay-b', run: RUN, fileId: outputs.picture.fileId })).status, 200);
  assert.equal((await h.a.copy.peerStat({ caller: 'relay-b', run: 'run_else', fileId: parentFile })).status, 404);
  assert.equal((await h.a.copy.peerOpen({ caller: 'relay-b', run: 'run_else', fileId: parentFile, sha256: 'x' })).status, 404);
});

test('a paired relay\'s script with no working directory of its own: only the files it named are read back by path, by their real path, no link on the way', async (t) => {
  const h = setup(t);
  // B ran a step of A's run in its workspace root itself: no working directory to read in, only the file it named.
  const named = h.write(h.b.cwd, 'out/named.bin', crypto.randomBytes(500));
  const sibling = h.write(h.b.cwd, 'out/sibling.bin', crypto.randomBytes(500));
  const through = path.join(h.b.cwd, 'via');
  fs.symlinkSync(path.join(h.b.cwd, 'out'), through, 'junction');
  const linked = path.join(through, 'named.bin');
  h.b.copy = createPipelineFileCopy({ files: h.b.files, dataDir: h.b.dataDir, ticketFiles: ({ caller, runId }) => (caller === 'relay-a' && runId === RUN ? [named, sibling.replace('sibling', 'gone'), linked] : []), logger: QUIET });
  const stat = async (filePath, caller = 'relay-a', run = RUN) => (await h.b.copy.peerStat({ caller, run, path: filePath })).status;
  assert.equal(await stat(named), 200);
  assert.equal((await h.a.copy.localPathFor({ relay: 'relay-b', path: named }, { runId: RUN })).ok, true, 'the named file is copied');
  // Not named, named but missing, named through a link, another relay, another run: not served.
  assert.equal(await stat(sibling), 404);
  assert.equal(await stat(sibling.replace('sibling', 'gone')), 404);
  assert.equal(await stat(linked), 404);
  assert.equal(await stat(named, 'relay-c'), 404);
  assert.equal(await stat(named, 'relay-a', 'run_other'), 404);
  assert.equal((await h.a.copy.localPathFor({ relay: 'relay-b', path: sibling }, { runId: RUN })).code, 'paired_not_served');
});
