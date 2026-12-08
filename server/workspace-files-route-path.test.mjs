// The workspace file, directory, drive and tree helpers and the workspace file
// watcher reach the routes only through the runtime's deps objects, and the
// route tests pass fakes for them. This test starts the real runtime
// (tests/helpers/runtime-boot.mjs, a scratch state root with its own HOME and
// temp folders, no agent CLI), points its workspace root at a folder it fills,
// and calls through the routes that use them: the root switch and its entry
// list, a file, its preview, the tree and a folder listing, the drive (or
// Linux root) listing and a file read by absolute path, and a file that
// appears after its path was read as missing, which only the watcher makes
// visible before the metadata cache runs out. A helper that loses its wiring
// in the runtime fails here, not in a route test.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { bootRuntime } from '../tests/helpers/runtime-boot.mjs';

const IS_WIN = process.platform === 'win32'; // host-platform: the real runtime lists this host's drives or Linux root and its absolute paths
// The runtime keeps a file's metadata for 2 s (WORKSPACE_META_CACHE_TTL_MS).
const META_CACHE_TTL_MS = 2_000;
const PREVIEW_LIMIT = 512 * 1024;

const FILES = {
  'README.md': '# Route path\n\nA workspace file.\n',
  Dockerfile: 'FROM scratch\n',
  'alpha.txt': 'alpha\n',
  'big.txt': 'a'.repeat(PREVIEW_LIMIT + 100),
  'blob.zzq': Buffer.from([0, 1, 2, 3, 0, 0, 7, 8]),
  'paper.pdf': '%PDF-1.4\n%fake\n',
  'song.mp3': Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]),
  '.hidden.txt': 'hidden\n',
  'docs/guide.md': '# Guide\n',
  'Zeta/z.txt': 'z\n',
  'node_modules/pkg/index.js': 'module.exports = 1;\n',
};
const VISIBLE_DIRS = ['docs', 'Zeta'];
const VISIBLE_FILES = ['alpha.txt', 'big.txt', 'blob.zzq', 'Dockerfile', 'paper.pdf', 'README.md', 'song.mp3'];

const toDriveWeb = (absolute) => absolute.replace(/\\/g, '/').replace(/^([a-z]):/, (m, d) => `${d.toUpperCase()}:`);

describe('workspace files, folders, drives and the file watcher through the real runtime routes', () => {
  let handle;
  let ws;
  const seen = {};

  before(async () => {
    handle = await bootRuntime();
    const auth = { Authorization: `Bearer ${handle.token}` };
    const get = async (route) => {
      const res = await fetch(`${handle.baseUrl}${route}`, { headers: auth });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { body = text; }
      return { status: res.status, body, type: res.headers.get('content-type') };
    };

    ws = path.join(handle.stateRoot, 'route-path-ws');
    for (const [relative, content] of Object.entries(FILES)) {
      const target = path.join(ws, ...relative.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }

    const switched = await fetch(`${handle.baseUrl}/api/workspace-root`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rootPath: ws }),
    });
    seen.switch = { status: switched.status, body: await switched.json() };
    // The watcher proof below adds files, so the root's entries are read now.
    seen.entriesAtSwitch = fs.readdirSync(ws);

    seen.file = await get('/api/files/README.md');
    seen.nested = await get('/api/files/docs/guide.md');
    seen.fileOutside = await get('/api/files/..%2Foutside.txt');
    seen.fileMissing = await get('/api/files/missing.txt');
    seen.fileDir = await get('/api/files/docs');

    seen.preview = {};
    for (const name of ['README.md', 'Dockerfile', 'song.mp3', 'paper.pdf', 'blob.zzq', 'big.txt']) {
      seen.preview[name] = await get(`/api/files-preview/${encodeURIComponent(name)}`);
    }

    seen.tree = await get('/api/repo/tree');
    seen.treeAll = await get('/api/repo/tree?includeHidden=1&includeHeavy=1');
    seen.list = await get('/api/repo/list?path=docs');
    seen.listOutside = await get(`/api/repo/list?path=${encodeURIComponent('../')}`);
    seen.listMissing = await get('/api/repo/list?path=missing');
    seen.listFile = await get('/api/repo/list?path=README.md');

    seen.roots = await get('/api/drives/roots');
    const absoluteDir = IS_WIN ? toDriveWeb(ws) : ws;
    const absoluteFile = IS_WIN ? `${absoluteDir}/README.md` : path.posix.join(ws, 'README.md');
    seen.absoluteDir = absoluteDir;
    seen.absoluteFile = absoluteFile;
    seen.driveList = await get(`/api/drives/list?path=${encodeURIComponent(absoluteDir)}`);
    seen.driveListHidden = await get(`/api/drives/list?path=${encodeURIComponent(absoluteDir)}&includeHidden=1`);
    seen.driveFile = await get(`/api/drives/file?path=${encodeURIComponent(absoluteFile)}`);
    seen.drivePreview = await get(`/api/drives/files-preview?path=${encodeURIComponent(absoluteFile)}`);

    // A path read as missing is cached as missing; the file written right
    // after is served before the cache entry would run out only if the
    // watcher dropped it. A slow host can miss the window, so up to three tries.
    seen.watch = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const name = `late-${attempt}.txt`;
      const startedAt = Date.now();
      const first = await get(`/api/files/${name}`);
      fs.writeFileSync(path.join(ws, name), 'late\n');
      let servedAfterMs = null;
      while (Date.now() - startedAt < META_CACHE_TTL_MS + 1_000) {
        const next = await get(`/api/files/${name}`);
        if (next.status === 200) { servedAfterMs = Date.now() - startedAt; break; }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      seen.watch.push({ firstStatus: first.status, servedAfterMs });
      if (first.status === 404 && servedAfterMs !== null && servedAfterMs < META_CACHE_TTL_MS) break;
    }
  });

  after(async () => {
    if (!handle) return;
    try { await handle.shutdown(); } finally { handle.cleanup(); }
  });

  const why = () => handle?.output?.() || '';
  const names = (children) => (children || []).map((child) => child.name);

  it('switches the workspace root, lists its entries and watches the new root', () => {
    assert.equal(seen.switch.status, 200, JSON.stringify(seen.switch.body));
    assert.equal(seen.switch.body.changed, true);
    assert.equal(seen.switch.body.workspaceRootPath, ws);
    assert.deepEqual([...seen.switch.body.workspaceRootEntries].sort(), [...seen.entriesAtSwitch].sort());
    assert.ok(why().includes(`Workspace file watcher enabled at: ${ws}`), why());
  });

  it('serves a workspace file by its workspace path and refuses paths out of the root', () => {
    assert.equal(seen.file.status, 200);
    assert.equal(seen.file.body, FILES['README.md']);
    assert.equal(seen.nested.status, 200);
    assert.equal(seen.nested.body, FILES['docs/guide.md']);
    assert.equal(seen.fileOutside.status, 400);
    assert.equal(seen.fileMissing.status, 404);
    assert.equal(seen.fileDir.status, 400);
  });

  it('previews each kind of file with its type, language and limits', () => {
    const p = (name) => seen.preview[name].body;
    for (const name of Object.keys(seen.preview)) assert.equal(seen.preview[name].status, 200, `${name}: ${JSON.stringify(p(name))}`);
    assert.equal(p('README.md').kind, 'markdown');
    assert.match(p('README.md').contentType, /^text\/markdown/);
    assert.equal(p('README.md').content, FILES['README.md']);
    assert.equal(p('Dockerfile').kind, 'code');
    assert.equal(p('Dockerfile').language, 'plaintext');
    assert.equal(p('song.mp3').kind, 'audio');
    assert.equal(p('song.mp3').contentType, 'audio/mpeg');
    assert.equal(p('paper.pdf').kind, 'pdf');
    assert.equal(p('blob.zzq').kind, 'binary');
    assert.equal(p('blob.zzq').contentType, 'application/octet-stream');
    // .txt has a preview language (plaintext), so it previews as code.
    assert.equal(p('big.txt').kind, 'code');
    assert.equal(p('big.txt').language, 'plaintext');
    assert.equal(p('big.txt').truncated, true);
    assert.equal(p('big.txt').previewBytes, PREVIEW_LIMIT);
    assert.equal(p('big.txt').size, FILES['big.txt'].length);
  });

  it('lists the tree root: folders first, by name, hidden and heavy entries only on request', () => {
    assert.equal(seen.tree.status, 200, JSON.stringify(seen.tree.body));
    const { root, rootPath, rootName } = seen.tree.body;
    assert.equal(rootPath, ws);
    assert.equal(rootName, path.basename(ws));
    assert.equal(root.name, path.basename(ws));
    assert.deepEqual(names(root.children), [...VISIBLE_DIRS, ...VISIBLE_FILES]);
    const docs = root.children.find((child) => child.name === 'docs');
    assert.deepEqual({ type: docs.type, lazy: docs.lazy, childrenLoaded: docs.childrenLoaded }, { type: 'dir', lazy: true, childrenLoaded: false });
    const readme = root.children.find((child) => child.name === 'README.md');
    assert.equal(readme.path, 'README.md');
    assert.equal(readme.ext, '.md');
    assert.equal(readme.size, Buffer.byteLength(FILES['README.md']));
    assert.equal(readme.previewKind, 'markdown');
    assert.match(readme.contentType, /^text\/markdown/);
    const all = names(seen.treeAll.body.root.children);
    assert.ok(all.includes('.hidden.txt') && all.includes('node_modules'), JSON.stringify(all));
  });

  it('lists a folder by its workspace path and refuses what is not one', () => {
    assert.equal(seen.list.status, 200, JSON.stringify(seen.list.body));
    assert.equal(seen.list.body.node.path, 'docs');
    assert.deepEqual(seen.list.body.node.children.map((child) => child.path), ['docs/guide.md']);
    assert.equal(seen.listOutside.status, 400);
    assert.equal(seen.listMissing.status, 404);
    assert.equal(seen.listFile.status, 400);
  });

  it('lists the browsable roots and a folder by its absolute path', () => {
    assert.equal(seen.roots.status, 200, JSON.stringify(seen.roots.body));
    const rootPaths = seen.roots.body.root.children.map((child) => child.path);
    if (IS_WIN) assert.ok(rootPaths.includes(seen.absoluteDir.slice(0, 2)), JSON.stringify(rootPaths));
    else assert.ok(rootPaths.some((entry) => ws.startsWith(`${entry}/`)), JSON.stringify(rootPaths));

    assert.equal(seen.driveList.status, 200, JSON.stringify(seen.driveList.body));
    const { node } = seen.driveList.body;
    assert.equal(node.path, seen.absoluteDir);
    const listed = names(node.children);
    for (const name of [...VISIBLE_DIRS, ...VISIBLE_FILES]) assert.ok(listed.includes(name), `${name} in ${JSON.stringify(listed)}`);
    const firstFile = node.children.findIndex((child) => child.type === 'file');
    assert.ok(node.children.slice(firstFile).every((child) => child.type === 'file'), 'folders come first');
    const readme = node.children.find((child) => child.name === 'README.md');
    assert.equal(readme.path, seen.absoluteFile);
    assert.equal(readme.previewKind, 'markdown');
    assert.equal(readme.size, Buffer.byteLength(FILES['README.md']));
    const docs = node.children.find((child) => child.name === 'docs');
    assert.equal(docs.lazy, true);
    if (!IS_WIN) assert.ok(!listed.includes('.hidden.txt'), JSON.stringify(listed));
    assert.ok(names(seen.driveListHidden.body.node.children).includes('.hidden.txt'));

    assert.equal(seen.driveFile.status, 200);
    assert.equal(seen.driveFile.body, FILES['README.md']);
    assert.equal(seen.drivePreview.status, 200, JSON.stringify(seen.drivePreview.body));
    assert.equal(seen.drivePreview.body.kind, 'markdown');
  });

  it('serves a file that appeared after its path was read as missing before the metadata cache runs out', () => {
    const proof = seen.watch.find((entry) => entry.firstStatus === 404 && entry.servedAfterMs !== null && entry.servedAfterMs < META_CACHE_TTL_MS);
    assert.ok(proof, JSON.stringify(seen.watch));
  });
});
