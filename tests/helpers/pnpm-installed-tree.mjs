// The packages pnpm installed into a checkout's node_modules, read from disk:
// each one's real folder under node_modules/.pnpm/<id>/node_modules/<name>.
// The links between them are junctions or symlinks and are not read.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

/** True when root/node_modules was laid out by pnpm. */
export function isPnpmTree(root) {
  const modules = path.join(root, 'node_modules');
  return fs.existsSync(path.join(modules, '.pnpm')) && fs.existsSync(path.join(modules, '.modules.yaml'));
}

function realDirs(dir) {
  let names;
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return names.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink());
}

/** [{ name, version, dir, manifest }] of every package in the pnpm virtual store. */
export function installedPackages(root) {
  const store = path.join(root, 'node_modules', '.pnpm');
  const out = [];
  for (const slot of realDirs(store)) {
    if (slot.name === 'node_modules') continue;
    const modules = path.join(store, slot.name, 'node_modules');
    for (const entry of realDirs(modules)) {
      const dirs = entry.name.startsWith('@')
        ? realDirs(path.join(modules, entry.name)).map((inner) => path.join(modules, entry.name, inner.name))
        : [path.join(modules, entry.name)];
      for (const dir of dirs) {
        const file = path.join(dir, 'package.json');
        if (!fs.existsSync(file)) continue;
        const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        out.push({ name: manifest.name, version: manifest.version, dir, manifest });
      }
    }
  }
  return out;
}

const INSTALL_HOOKS = ['preinstall', 'install', 'postinstall'];

/** pnpm builds a package with an install hook or a binding.gyp ("gypfile": false does not stop it). */
export function pnpmNeedsBuild({ dir, manifest }) {
  return INSTALL_HOOKS.some((hook) => manifest.scripts?.[hook]) || fs.existsSync(path.join(dir, 'binding.gyp'));
}

/** npm runs an install for a package with an install hook, or a binding.gyp unless "gypfile": false. */
export function npmRunsInstall({ dir, manifest }) {
  return INSTALL_HOOKS.some((hook) => manifest.scripts?.[hook])
    || (manifest.gypfile !== false && fs.existsSync(path.join(dir, 'binding.gyp')));
}

/** Skips the test with the reason, but fails it under CI: the real gate skips nothing silently. */
export function skipOrFailInCi(t, reason) {
  if (process.env.CI) assert.fail(`${reason} (CI is set, so this does not skip)`);
  t.skip(reason);
}

/** Runs the checkout's pnpm (the one running the tests, else pnpm on PATH): { status, stdout, stderr, error }. */
export function runPnpm(args, { cwd }) {
  const execpath = process.env.npm_execpath || '';
  if (/pnpm(\.c?js)?$/i.test(path.basename(execpath)) && /\.c?js$/i.test(execpath)) {
    return spawnSync(process.execPath, [execpath, ...args], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  }
  // On Windows pnpm on PATH is pnpm.cmd, which only cmd.exe runs.
  const [command, prefix] = process.platform === 'win32' ? // host-platform: runs the host's pnpm
    [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'pnpm']] : ['pnpm', []];
  return spawnSync(command, [...prefix, ...args], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}
