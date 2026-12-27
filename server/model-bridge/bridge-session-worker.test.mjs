import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { agentSdkDirEnvName, resolveAgentSdkSource } from '../agent-sdk-loader.mjs';
import { isMainModule } from './bridge-session-worker.mjs';

const WORKER_FILE = fileURLToPath(new URL('./bridge-session-worker.mjs', import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(WORKER_FILE), '..', '..');
const FATAL = 'model-bridge-session-worker fatal:';
// Read before the child moves HOME: the test SDK folder follows it. The
// worker's import graph loads these SDKs; the child is pointed at them by name.
const SDK_ENV = Object.fromEntries(['claude', 'openai']
  .map((id) => [agentSdkDirEnvName(id), resolveAgentSdkSource(id)?.dir || null])
  .filter(([, dir]) => dir));

// No bridge settings at all: main() throws on the missing kind straight away,
// before any bridge, network or CLI.
function bareEnv(home) {
  return { PATH: process.env.PATH || '', HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home, ...SDK_ENV };
}

function runNode(args, home) {
  return spawnSync(process.execPath, args, { env: bareEnv(home), encoding: 'utf8', timeout: 20_000 });
}

function scratchHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-worker-main-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('started by path, the worker enters main() and fails visibly without settings', (t) => {
  const result = runNode([WORKER_FILE], scratchHome(t));
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stderr, /model-bridge-session-worker fatal:.*not a bridge kind: \(none\)/);
});

test('started from a path URL-encoding changes (space, #), the worker still enters main()', (t) => {
  const home = scratchHome(t);
  const dir = path.join(home, 'dir with space #1');
  fs.mkdirSync(dir);
  const link = path.join(dir, 'repo');
  try {
    fs.symlinkSync(REPO_ROOT, link, 'junction');
  } catch (error) {
    t.skip(`no symlink here: ${error.code || error.message}`);
    return;
  }
  // --preserve-symlinks-main keeps the entry's URL on the spaced path, so the
  // guard compares that path with argv[1].
  const entry = path.join(link, 'server', 'model-bridge', 'bridge-session-worker.mjs');
  const result = runNode(['--preserve-symlinks-main', entry], home);
  assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.ok(result.stderr.includes(FATAL), result.stderr);
});

test('started through a symlink to the worker file, the worker still enters main()', (t) => {
  const home = scratchHome(t);
  const link = path.join(home, 'linked-worker.mjs');
  try {
    fs.symlinkSync(WORKER_FILE, link, 'file');
  } catch (error) {
    t.skip(`no symlink here: ${error.code || error.message}`);
    return;
  }
  // Without --preserve-symlinks-main the entry's URL is the real file's,
  // while argv[1] stays the link: only a real-path compare matches them.
  const result = runNode([link], home);
  assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.ok(result.stderr.includes(FATAL), result.stderr);
});

test('imported, the worker does not run main()', (t) => {
  const url = pathToFileURL(WORKER_FILE).href;
  const result = runNode(['--input-type=module', '-e', `await import(${JSON.stringify(url)}); console.log('imported');`], scratchHome(t));
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stdout, /imported/);
  assert.ok(!result.stderr.includes(FATAL), result.stderr);
});

test('isMainModule compares paths, Windows form included', () => {
  const same = (value) => value;
  const win = { pathImpl: path.win32, realpath: same };
  assert.equal(isMainModule('file:///D:/oar/server/model-bridge/bridge-session-worker.mjs',
    'D:\\oar\\server\\model-bridge\\bridge-session-worker.mjs', win), true);
  assert.equal(isMainModule('file:///D:/my%20oar/w%23.mjs', 'D:\\my oar\\w#.mjs', win), true);
  assert.equal(isMainModule('file:///D:/oar/w.mjs', 'D:\\oar\\other.mjs', win), false);
  // Case-blind on Windows: a drive letter or folder in another case is the same file.
  assert.equal(isMainModule('file:///D:/OAR/w.mjs', 'd:\\oar\\w.mjs', win), true);
  const posix = { pathImpl: path.posix, realpath: same };
  assert.equal(isMainModule('file:///home/dev/my%20oar/w.mjs', '/home/dev/my oar/w.mjs', posix), true);
  assert.equal(isMainModule('file:///home/dev/oar/w.mjs', '/home/dev/oar/other.mjs', posix), false);
  assert.equal(isMainModule('file:///home/dev/oar/w.mjs', undefined, posix), false);
  assert.equal(isMainModule('file:///home/dev/oar/w.mjs', '', posix), false);
  // A path that cannot be resolved (realpath throws) is not the main module.
  assert.equal(isMainModule('file:///home/dev/oar/w.mjs', '/home/dev/oar/w.mjs', {
    pathImpl: path.posix,
    realpath: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
  }), false);
});
