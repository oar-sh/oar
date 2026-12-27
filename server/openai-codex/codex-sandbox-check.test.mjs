import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { checkCodexSandbox } from './codex-launch.mjs';

// A spawn that answers each `codex sandbox -- …` run: `runs` for the start
// probe, `write` for the write probe ({ code, writes }).
function fakeSpawn({ runs = 0, write = { code: 1, writes: false } } = {}) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd, env: options.env });
    const child = new EventEmitter();
    child.kill = () => {};
    const isWrite = args.includes('touch "$1"');
    setImmediate(() => {
      if (isWrite && write.writes) fs.writeFileSync(args.at(-1), 'x');
      if (runs === 'error' && !isWrite) child.emit('error', Object.assign(new Error('nope'), { code: 'ENOENT' }));
      else child.emit('exit', isWrite ? write.code : runs, null);
    });
    return child;
  };
  return { spawnImpl, calls };
}

function launchIn(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-codex-sandbox-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { command: '/opt/codex/bin/codex', codexHome: home, env: { CODEX_HOME: home, PATH: '/usr/bin:/bin' } };
}

test('the sandbox is available when it starts and refuses the write', async (t) => {
  const launch = launchIn(t);
  const { spawnImpl, calls } = fakeSpawn();
  assert.deepEqual(await checkCodexSandbox({ launch, platform: 'linux', spawnImpl }), { available: true, reason: '' });
  assert.deepEqual(calls.map((call) => call.args.slice(0, 4)), [['sandbox', '--', '/bin/sh', '-c'], ['sandbox', '--', '/bin/sh', '-c']]);
  assert.ok(calls.every((call) => call.command === launch.command && call.env === launch.env && call.cwd.startsWith(launch.codexHome)));
});

test('fail closed: win32, a sandbox that does not start, one that lets the write through', async (t) => {
  const launch = launchIn(t);
  assert.equal((await checkCodexSandbox({ launch, platform: 'win32', spawnImpl: () => { throw new Error('never spawned'); } })).available, false);
  for (const [label, options] of [
    ['does not start', { runs: 1 }],
    ['cannot spawn', { runs: 'error' }],
    ['write exits 0', { write: { code: 0, writes: false } }],
    ['write made the file', { write: { code: 1, writes: true } }],
  ]) {
    const result = await checkCodexSandbox({ launch, platform: 'linux', spawnImpl: fakeSpawn(options).spawnImpl });
    assert.equal(result.available, false, label);
    assert.ok(result.reason, label);
    assert.equal(fs.existsSync(path.join(launch.codexHome, 'sandbox-check', 'write-probe')), false, `${label}: no probe left`);
  }
  assert.equal((await checkCodexSandbox({ launch: null, platform: 'linux' })).available, false);
});
