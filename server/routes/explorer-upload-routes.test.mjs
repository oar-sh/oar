// POST /api/repo/upload and /api/drives/upload over real HTTP: the body
// streams into a temp file and is renamed into place; an existing file needs
// overwrite, a folder is never replaced; the cap, a cut-off upload and bad
// names or paths leave nothing behind. The relay's JSON parser is mounted in
// front, as in the relay, and never reads an upload.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import express from 'express';

import { registerMessagesRoutes } from './messages-routes.mjs';
import { MAX_EXPLORER_UPLOAD_BYTES } from './file-routes.mjs';
import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';
import {
  driveRootFromAbsolutePath,
  normalizeDriveAbsolutePath,
  normalizeLinuxAbsolutePath,
  toDriveWebPath,
} from '../services/drives-path-helpers.mjs';
import { isRealPathWithinRoot } from '../services/workspace-symlink-guard.mjs';

const IS_WINDOWS = process.platform === 'win32'; // host-platform: the real drive-path helpers of the host OS are under test
const CAP = 4096;

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

const workspaceRoot = makeTempDir('explorer-upload-ws-');

function normalizeWorkspaceRelativePath(rawPath) {
  const value = String(rawPath || '').trim();
  if (!value) return '';
  const parts = value.replace(/\\/g, '/').replace(/^\/+/, '').split('/').filter(Boolean);
  if (!parts.length || parts.some((part) => part === '.' || part === '..')) return '';
  return parts.join(path.sep);
}

function resolveWorkspaceFilePath(rawPath) {
  const normalized = normalizeWorkspaceRelativePath(rawPath);
  if (!normalized) return null;
  const absolutePath = path.resolve(workspaceRoot, normalized);
  const relativeToRoot = path.relative(workspaceRoot, absolutePath);
  if (!relativeToRoot || relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot)) return null;
  if (!isRealPathWithinRoot(absolutePath, workspaceRoot)) return null;
  return absolutePath;
}

let server;
let base;

before(async () => {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  registerMessagesRoutes(app, {
    auth: (_req, _res, next) => next(),
    db: { prepare: () => ({ run() {}, get: () => null, all: () => [] }) },
    MAX_UPLOAD_BYTES: 1024 * 1024,
    maxExplorerUploadBytes: CAP,
    parseBooleanQueryFlag: (value, fallback) => fallback,
    normalizeLinuxAbsolutePath,
    normalizeDriveAbsolutePath,
    driveRootFromAbsolutePath,
    toDriveWebPath,
    fetchBrowsableDrives: (cb) => cb(null, [{ rootAbsolute: driveRootFromAbsolutePath(os.tmpdir()) }]),
    normalizeWorkspaceRelativePath,
    resolveWorkspaceFilePath,
  });
  server = http.createServer(app);
  const port = await listenOnFetchablePort(server, '127.0.0.1');
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function upload(route, query, body, { contentType = 'application/octet-stream' } = {}) {
  const response = await fetch(`${base}${route}?${new URLSearchParams(query)}`, {
    method: 'POST',
    headers: { 'Content-Type': contentType },
    body,
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

const leftovers = (dir) => fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));

test('the relay cap is 512 MB', () => {
  assert.equal(MAX_EXPLORER_UPLOAD_BYTES, 512 * 1024 * 1024);
});

test('repo upload writes a new file into the folder and answers its path', async () => {
  fs.mkdirSync(path.join(workspaceRoot, 'docs'));
  const answer = await upload('/api/repo/upload', { path: 'docs', name: 'notes.txt' }, 'hello');
  assert.deepEqual(answer, { status: 200, body: { ok: true, path: 'docs/notes.txt', size: 5 } });
  assert.equal(fs.readFileSync(path.join(workspaceRoot, 'docs', 'notes.txt'), 'utf8'), 'hello');
  // Into the root, and a 0-byte file.
  assert.equal((await upload('/api/repo/upload', { path: '', name: 'empty.bin' }, new Uint8Array(0))).status, 200);
  assert.equal(fs.statSync(path.join(workspaceRoot, 'empty.bin')).size, 0);
  assert.deepEqual(leftovers(path.join(workspaceRoot, 'docs')), []);
});

test('an existing file answers 409 exists without overwrite and is replaced with it', async () => {
  const file = path.join(workspaceRoot, 'docs', 'keep.txt');
  fs.writeFileSync(file, 'original');
  const refused = await upload('/api/repo/upload', { path: 'docs', name: 'keep.txt' }, 'new bytes');
  assert.equal(refused.status, 409);
  assert.equal(refused.body.exists, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  const replaced = await upload('/api/repo/upload', { path: 'docs', name: 'keep.txt', overwrite: '1' }, 'new bytes');
  assert.equal(replaced.status, 200);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new bytes');
  assert.deepEqual(leftovers(path.join(workspaceRoot, 'docs')), []);
});

test('a folder of that name is never replaced, overwrite or not', async () => {
  fs.mkdirSync(path.join(workspaceRoot, 'docs', 'sub'));
  for (const overwrite of ['0', '1']) {
    const answer = await upload('/api/repo/upload', { path: 'docs', name: 'sub', overwrite }, 'x');
    assert.equal(answer.status, 409, overwrite);
    assert.equal(answer.body.directory, true);
    assert.equal(answer.body.exists, undefined);
  }
  assert.ok(fs.statSync(path.join(workspaceRoot, 'docs', 'sub')).isDirectory());
});

test('bad names, paths that leave the workspace and a missing folder are refused', async () => {
  for (const name of ['', '..', 'a/b', 'a\\b']) {
    assert.equal((await upload('/api/repo/upload', { path: 'docs', name }, 'x')).status, 400, `name ${JSON.stringify(name)}`);
  }
  for (const folder of ['..', 'docs/../..', '../outside']) {
    assert.equal((await upload('/api/repo/upload', { path: folder, name: 'escape.txt' }, 'x')).status, 400, folder);
  }
  assert.equal(fs.existsSync(path.join(workspaceRoot, '..', 'escape.txt')), false);
  assert.equal((await upload('/api/repo/upload', { path: 'missing', name: 'a.txt' }, 'x')).status, 404);
  assert.equal(fs.existsSync(path.join(workspaceRoot, 'missing')), false);
});

test('a JSON body is not an upload: 415, nothing written', async () => {
  const answer = await upload('/api/repo/upload', { path: 'docs', name: 'parsed.json' }, '{"a":1}', { contentType: 'application/json' });
  assert.equal(answer.status, 415);
  assert.equal(fs.existsSync(path.join(workspaceRoot, 'docs', 'parsed.json')), false);
});

test('past the cap: 413 for a declared length and for a stream without one, nothing left', async () => {
  const dir = path.join(workspaceRoot, 'docs');
  const declared = await upload('/api/repo/upload', { path: 'docs', name: 'big.bin' }, new Uint8Array(CAP + 1));
  assert.equal(declared.status, 413);
  // Chunked: the cap is found while the bytes stream in.
  const status = await new Promise((resolve, reject) => {
    const req = http.request(`${base}/api/repo/upload?${new URLSearchParams({ path: 'docs', name: 'big.bin' })}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked' },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    for (let i = 0; i < 4; i += 1) req.write(Buffer.alloc(CAP / 2, 1));
    req.end();
  });
  assert.equal(status, 413);
  // At exactly the cap it is taken.
  assert.equal((await upload('/api/repo/upload', { path: 'docs', name: 'full.bin' }, new Uint8Array(CAP))).status, 200);
  assert.equal(fs.existsSync(path.join(dir, 'big.bin')), false);
  await waitFor(() => leftovers(dir).length === 0);
  assert.deepEqual(leftovers(dir), []);
});

async function waitFor(check, ms = 2000) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
}

test('an upload cut off halfway leaves neither the file nor a temp file', async () => {
  const dir = makeTempDir('explorer-upload-abort-');
  fs.mkdirSync(path.join(workspaceRoot, 'cut'));
  const cutDir = path.join(workspaceRoot, 'cut');
  for (const [route, folder] of [['/api/repo/upload', 'cut'], ['/api/drives/upload', dir]]) {
    const target = route === '/api/repo/upload' ? cutDir : dir;
    await new Promise((resolve) => {
      const req = http.request(`${base}${route}?${new URLSearchParams({ path: folder, name: 'half.bin' })}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(CAP) },
      });
      req.on('error', () => resolve());
      req.write(Buffer.alloc(CAP / 4, 2));
      // Let the relay start the temp file, then drop the connection.
      setTimeout(() => { req.destroy(); resolve(); }, 150);
    });
    await waitFor(() => fs.readdirSync(target).length === 0);
    assert.deepEqual(fs.readdirSync(target), [], route);
  }
});

test('drives upload writes under a browsable root, refuses a relative path, never replaces a folder', async () => {
  const dir = makeTempDir('explorer-upload-drive-');
  const webPath = IS_WINDOWS ? toDriveWebPath(dir) : dir;
  const answer = await upload('/api/drives/upload', { path: webPath, name: 'pic.png' }, Buffer.from([1, 2, 3]));
  assert.equal(answer.status, 200);
  assert.equal(answer.body.path, IS_WINDOWS ? toDriveWebPath(path.join(dir, 'pic.png')) : path.join(dir, 'pic.png'));
  assert.deepEqual([...fs.readFileSync(path.join(dir, 'pic.png'))], [1, 2, 3]);
  assert.equal((await upload('/api/drives/upload', { path: webPath, name: 'pic.png' }, 'x')).body.exists, true);
  assert.equal((await upload('/api/drives/upload', { path: webPath, name: 'pic.png', overwrite: 'true' }, 'xy')).status, 200);
  assert.equal(fs.readFileSync(path.join(dir, 'pic.png'), 'utf8'), 'xy');
  fs.mkdirSync(path.join(dir, 'folder'));
  assert.equal((await upload('/api/drives/upload', { path: webPath, name: 'folder', overwrite: '1' }, 'x')).body.directory, true);
  assert.equal((await upload('/api/drives/upload', { path: 'relative/dir', name: 'x.txt' }, 'x')).status, 400);
  assert.equal((await upload('/api/drives/upload', { path: webPath, name: '..' }, 'x')).status, 400);
  assert.deepEqual(leftovers(dir), []);
});
