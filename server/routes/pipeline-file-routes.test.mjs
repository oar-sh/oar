import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import Database from 'better-sqlite3';

import { REMOTE_RELAY_ERROR_CODES as CODES } from '../../shared/remote-relay-contract.mjs';
import { applySchema } from '../db-schema.mjs';
import { createPipelineFiles, pipelineRunDir } from '../services/pipeline-files.mjs';
import { agentPrincipal, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { PIPELINE_FILE_CODES, PIPELINE_FILE_ROUTE_PATH, registerPipelineFileRoutes } from './pipeline-file-routes.mjs';

// GET /api/pipelines/runs/:runId/files/:fileId over the real registry, a
// real directory and an in-memory database: who may read, the refusals with
// their exact bodies, and the streamed file.

const RUN = 'run_one';

/** A response double that collects what is piped into it. */
function response() {
  const chunks = [];
  const res = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(Buffer.from(chunk));
      done();
    },
  });
  Object.assign(res, {
    statusCode: 200,
    headers: {},
    payload: null,
    set(name, value) {
      const fields = typeof name === 'string' ? { [name]: value } : name;
      // As node's setHeader: a value with a line break throws.
      for (const field of Object.values(fields)) {
        if (/[\r\n]/.test(String(field))) throw Object.assign(new TypeError('Invalid character in header content'), { code: 'ERR_INVALID_CHAR' });
      }
      if (res.setThrows) {
        res.setThrows = false;
        throw new TypeError('set failed');
      }
      Object.assign(res.headers, fields);
      return res;
    },
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.payload = payload;
      res.end();
      return res;
    },
  });
  const done = new Promise((resolve) => res.on('finish', resolve));
  return { res, done, body: () => Buffer.concat(chunks) };
}

function setup(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pfr-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'work');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(pipelineRunDir(dataDir, RUN), { recursive: true });
  const db = new Database(':memory:');
  applySchema(db);
  let serial = 0;
  const files = createPipelineFiles({ db, dataDir, randomId: () => `pf_${String(serial += 1).padStart(3, '0')}`, logger: { warn() {} } });
  t.after(() => files.close());
  const routes = new Map();
  const app = { get: (route, ...handlers) => routes.set(`GET ${route}`, handlers.at(-1)) };
  registerPipelineFileRoutes(app, { auth: (_req, _res, next) => next(), files: () => files, logger: { warn() {} } });
  async function get(runId, fileId, principal, { setThrows = false } = {}) {
    const handler = routes.get(`GET ${PIPELINE_FILE_ROUTE_PATH}`);
    const { res, done, body } = response();
    res.setThrows = setThrows;
    handler(withPrincipal({ headers: {}, params: { runId, fileId }, query: {}, body: {} }, principal), res);
    await done;
    return { status: res.statusCode, headers: res.headers, json: res.payload, body: body() };
  }
  function hand(name, content, { port = 'picture', type = 'image', stepId = 'stp_one', runId = RUN } = {}) {
    const at = path.join(cwd, name);
    fs.writeFileSync(at, content);
    const { outputs, problems } = files.beforeResult({ runId, stepId, cwd, ports: [{ name: port, type }], outputs: { [port]: { relay: 'this', path: at } } });
    assert.deepEqual(problems, []);
    return { at, id: outputs[port].fileId };
  }
  return { cwd, db, files, routes, get, hand };
}

const pngHead = () => {
  const head = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(4, 16);
  head.writeUInt32BE(3, 20);
  return head;
};

test('the one route is registered under its path', (t) => {
  const { routes } = setup(t);
  assert.deepEqual([...routes.keys()], ['GET /api/pipelines/runs/:runId/files/:fileId']);
});

test('a ready file is streamed with its sniffed type, size, sha256 as ETag, never cached', async (t) => {
  const h = setup(t);
  const content = Buffer.concat([pngHead(), crypto.randomBytes(200 * 1024)]);
  const { id } = h.hand('board;1 ü.png', content);
  await h.files.whenReady(id);
  const got = await h.get(RUN, id);
  assert.equal(got.status, 200);
  assert.deepEqual(got.headers, {
    'Content-Type': 'image/png',
    'Content-Length': String(content.length),
    'Content-Disposition': 'inline; filename="board_1 _.png"',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ETag: `"${crypto.createHash('sha256').update(content).digest('hex')}"`,
  });
  assert.ok(got.body.equals(content));
});

test('an svg and an html file a peer named image/png go out as octet-stream attachments, never inline', async (t) => {
  const h = setup(t);
  const svg = h.hand('pic.png', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', { type: 'file' });
  const html = h.hand('page.png', '<!doctype html><script>alert(1)</script>', { port: 'second', type: 'file' });
  const crlf = h.hand('split.png', '<html><script>alert(2)</script>', { port: 'third', type: 'file' });
  await Promise.all([svg, html, crlf].map(({ id }) => h.files.whenReady(id)));
  // What a copy from a paired relay records: the type that relay named.
  const label = h.db.prepare('UPDATE pipeline_files SET mime = ?, kind = \'image\' WHERE id = ?');
  label.run('image/png', svg.id);
  label.run('image/png', html.id);
  label.run('image/png\r\nSet-Cookie: x=1', crlf.id);
  for (const { id } of [svg, html, crlf]) {
    const got = await h.get(RUN, id);
    assert.equal(got.status, 200);
    assert.equal(got.headers['Content-Type'], 'application/octet-stream');
    assert.match(got.headers['Content-Disposition'], /^attachment; /);
    assert.equal(got.headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(Object.values(got.headers).some((value) => /png|Set-Cookie/i.test(String(value)) && !/filename=/.test(String(value))), false, 'the recorded type is never sent');
  }
});

test('a header that cannot be set closes the opened file and answers gone', async (t) => {
  const h = setup(t);
  const { id } = h.hand('a.png', pngHead());
  await h.files.whenReady(id);
  const opened = [];
  const closed = [];
  const { openSync, closeSync } = fs;
  fs.openSync = (...args) => { const fd = openSync(...args); opened.push(fd); return fd; };
  fs.closeSync = (fd) => { closed.push(fd); return closeSync(fd); };
  t.after(() => Object.assign(fs, { openSync, closeSync }));
  const got = await h.get(RUN, id, undefined, { setThrows: true });
  Object.assign(fs, { openSync, closeSync });
  assert.equal(got.status, 410);
  assert.equal(opened.length, 1);
  assert.deepEqual(closed, opened, 'the handle is closed on the throw');
});

test('an agent, a paired relay and an untagged request are refused with 403', async (t) => {
  const h = setup(t);
  const { id } = h.hand('a.png', pngHead());
  await h.files.whenReady(id);
  for (const principal of [agentPrincipal('conv-1'), peerPrincipal({ id: 'r-b', relayId: 'relay-b', name: 'b' }), null]) {
    const got = await h.get(RUN, id, principal);
    assert.equal(got.status, 403);
    assert.deepEqual(got.json, { ok: false, error: 'Pipeline files are shown to this relay\'s user here.', code: CODES.forbidden });
    assert.equal(got.body.length, 0);
  }
});

test('no such file, and another run\'s file, are both 404; that file\'s state is not told', async (t) => {
  const h = setup(t);
  const { id } = h.hand('a.png', pngHead());
  const unknown = { ok: false, error: 'This run has no such file.', code: CODES.notFound };
  assert.deepEqual((await h.get(RUN, 'pf_none')).json, unknown);
  // Still hashing, and of run_one: asked under another run it is 404, not 409.
  const other = await h.get('run_two', id);
  assert.deepEqual([other.status, other.json], [404, unknown]);
  await h.files.whenReady(id);
  assert.deepEqual([(await h.get('run_two', id)).status], [404]);
});

test('a file still being hashed is 409 PIPELINE_FILE_HASHING', async (t) => {
  const h = setup(t);
  const { id } = h.hand('big.bin', crypto.randomBytes(512 * 1024), { port: 'blob', type: 'file' });
  const got = await h.get(RUN, id);
  assert.deepEqual([got.status, got.json], [409, { ok: false, error: 'The file is still being checked; try again shortly.', code: PIPELINE_FILE_CODES.hashing }]);
  assert.equal(PIPELINE_FILE_CODES.hashing, 'PIPELINE_FILE_HASHING');
  await h.files.whenReady(id);
});

test('a file changed or removed after it was handed on is 410 PIPELINE_FILE_GONE, and stays gone', async (t) => {
  const h = setup(t);
  const gone = { ok: false, error: 'The file changed or was removed after the step handed it on.', code: 'PIPELINE_FILE_GONE' };
  const a = h.hand('a.png', pngHead());
  const b = h.hand('b.png', pngHead(), { port: 'second' });
  await Promise.all([h.files.whenReady(a.id), h.files.whenReady(b.id)]);
  fs.appendFileSync(a.at, 'more');
  fs.rmSync(b.at);
  for (const id of [a.id, b.id]) {
    const got = await h.get(RUN, id);
    assert.deepEqual([got.status, got.json, got.body.length], [410, gone, 0]);
  }
  assert.deepEqual(h.db.prepare('SELECT state FROM pipeline_files ORDER BY rowid').all().map((row) => row.state), ['gone', 'gone']);
  // Written back as it was: still gone (the registry does not take it back).
  fs.writeFileSync(a.at, pngHead());
  assert.equal((await h.get(RUN, a.id)).status, 410);
});

test('a folder is 400 PIPELINE_FILE_FOLDER', async (t) => {
  const h = setup(t);
  const dir = path.join(h.cwd, 'frames');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'x.png'), pngHead());
  const { outputs } = h.files.beforeResult({ runId: RUN, stepId: 'stp_one', cwd: h.cwd, ports: [{ name: 'frames', type: 'folder' }], outputs: { frames: { relay: 'this', path: dir } } });
  const got = await h.get(RUN, outputs.frames.fileId);
  assert.deepEqual([got.status, got.json], [400, { ok: false, error: 'A folder is not shown as a file.', code: PIPELINE_FILE_CODES.folder }]);
});

test('the call tree: a file of a parent run is served under a child run and a child\'s under its parent; another tree is 404', async (t) => {
  const h = setup(t);
  const addRun = (id, root, seq) => h.db.prepare("INSERT INTO pipeline_runs (id, pipeline_id, seq, rev, parent_run_id, root_run_id, created_at, updated_at) VALUES (?, 'pl_x', ?, 1, ?, ?, 'now', 'now')").run(id, seq, root, root);
  addRun(RUN, null, 1);
  addRun('run_kid', RUN, 2);
  addRun('run_else', null, 3);
  const parent = h.hand('parent.png', pngHead());
  const child = h.hand('child.png', pngHead(), { runId: 'run_kid', stepId: 'stp_kid' });
  await Promise.all([h.files.whenReady(parent.id), h.files.whenReady(child.id)]);
  assert.equal((await h.get('run_kid', parent.id)).status, 200);
  assert.equal((await h.get(RUN, child.id)).status, 200);
  const other = await h.get('run_else', parent.id);
  assert.deepEqual([other.status, other.json], [404, { ok: false, error: 'This run has no such file.', code: CODES.notFound }]);
  assert.equal((await h.get('run_else', child.id)).status, 404);
});
