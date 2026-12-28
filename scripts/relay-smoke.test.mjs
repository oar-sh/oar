// The driver's refusals, run as the command they are: a refused run exits 2
// and leaves no folder behind, not the scratch folder and nothing inside a
// live relay's.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const driver = path.join(path.dirname(fileURLToPath(import.meta.url)), 'relay-smoke.mjs');

function run(args) {
  const result = spawnSync(process.execPath, [driver, ...args], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
  return { code: result.status, stderr: String(result.stderr || '') };
}

function withFolder(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-smoke-refuse-'));
  try { return fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('a refused run writes nothing', () => {
  it('refuses a --scratch inside a live relay folder and does not make it', () => withFolder((root) => {
    const live = path.join(root, 'fakelive');
    const scratch = path.join(live, 'smoke-scratch');
    const { code, stderr } = run(['--live-dir', live, '--scratch', scratch]);
    assert.equal(code, 2, stderr);
    assert.match(stderr, /scratch folder is a live relay folder/);
    assert.deepEqual(fs.readdirSync(root), [], 'nothing made, the live folder neither');
  }));

  it('refuses a --scratch that holds a live relay folder', () => withFolder((root) => {
    const scratch = path.join(root, 'scratch');
    const { code } = run(['--live-dir', path.join(scratch, 'data'), '--scratch', scratch]);
    assert.equal(code, 2);
    assert.deepEqual(fs.readdirSync(root), []);
  }));

  it('refuses a --scratch too deep for the tmux socket before it is made', { skip: process.platform === 'win32' }, () => withFolder((root) => {
    const scratch = path.join(root, 'd'.repeat(90), 'scratch');
    const { code, stderr } = run(['--static-only', '--scratch', scratch]);
    assert.equal(code, 2, stderr);
    assert.match(stderr, /too deep for the relay's tmux socket/);
    assert.deepEqual(fs.readdirSync(root), []);
  }));

  it('refuses an unknown flag, a bad --key-file, an unknown --only kind and a --claude-config-dir in a live folder before the scratch is made', () => withFolder((root) => {
    const scratch = path.join(root, 'scratch');
    const live = path.join(root, 'live');
    for (const args of [
      ['--scratch', scratch, '--static-onyl'],
      ['--scratch', scratch, '--key-file', 'no-equals-sign'],
      ['--scratch', scratch, '--only', 'no-such-kind'],
      ['--scratch', scratch, '--live-dir', live, '--claude-config-dir', path.join(live, 'login')],
    ]) {
      const { code, stderr } = run(args);
      assert.equal(code, 2, `${args.join(' ')}: ${stderr}`);
      assert.deepEqual(fs.readdirSync(root), [], args.join(' '));
    }
  }));
});
