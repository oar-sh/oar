import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkKillTarget, killablePids } from './process-kill-guard.mjs';

function recorder() {
  const lines = [];
  return { lines, logger: { log: (line) => lines.push(`log ${line}`), warn: (line) => lines.push(`warn ${line}`) } };
}

const SELF = { selfPid: 4100, parentPid: 4000 };

test('own pid, parent pid and pid 1 are refused and logged', () => {
  const { lines, logger } = recorder();
  const refused = [4100, 4000, -4100, -4000, 1, 0, -1, null, 'x'];
  for (const pid of refused) {
    assert.equal(checkKillTarget(pid, { ...SELF, by: 'test', logger }), false, String(pid));
  }
  assert.equal(lines.length, refused.length);
  assert.ok(lines.every((line) => line.startsWith('warn [kill] refused pid=')), lines.join('\n'));
  assert.equal(lines[0], 'warn [kill] refused pid=4100 tree=no by=test: this process');
  assert.equal(lines[1], 'warn [kill] refused pid=4000 tree=no by=test: this process\'s parent');
  assert.equal(lines[2], 'warn [kill] refused pid=-4100 tree=yes by=test: this process\'s own group');
  assert.equal(lines[4], 'warn [kill] refused pid=1 tree=no by=test: not a process of its own');
  // The real process and its parent by default.
  assert.equal(checkKillTarget(process.pid, { logger: { warn() {} } }), false);
  assert.equal(checkKillTarget(process.ppid, { logger: { warn() {} } }), false);
});

test('every allowed kill is logged with pid, tree and call site first', () => {
  const { lines, logger } = recorder();
  assert.equal(checkKillTarget(5123, { ...SELF, tree: true, by: 'agent-sdk-store orphan', logger }), true);
  assert.equal(checkKillTarget(-5124, { ...SELF, by: 'cli-process-runner', logger }), true);
  assert.equal(checkKillTarget(5125, { ...SELF, by: 'session-worker-stop', logger }), true);
  assert.deepEqual(lines, [
    'log [kill] pid=5123 tree=yes by=agent-sdk-store orphan',
    'log [kill] pid=-5124 tree=yes by=cli-process-runner',
    'log [kill] pid=5125 tree=no by=session-worker-stop',
  ]);
  const quiet = { ...SELF, logger: { log() {}, warn() {} } };
  assert.deepEqual(killablePids([5200, 4100, 1, 5201, 4000], quiet), [5200, 5201]);
  assert.equal(checkKillTarget(5300, { ...SELF, logger: { log() { throw new Error('log gone'); } } }), true, 'a log that throws stops nothing');
});

// A kill by image name ends every relay on the host, this one included, and
// every other Node or agent of the user's: OAR kills by pid only.
test('no OAR code kills by image name (taskkill /IM, Stop-Process -Name, pkill, killall)', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const BY_NAME = [
    /taskkill\b[^\n]*\/IM\b/i,
    /['"`]\/IM['"`]/i,
    /Stop-Process\b[^\n]*-(?:Process)?Name\b/i,
    /Get-Process\b[^\n]*\|\s*Stop-Process/i,
    /\bpkill\b/,
    /\bkillall\b/,
  ];
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', 'data', 'logs', 'fixtures'].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(mjs|cjs|js|ps1|cmd|bat|sh)$/.test(entry.name) && !/\.test\.mjs$/.test(entry.name)) {
        fs.readFileSync(full, 'utf8').split(/\r?\n/).forEach((line, index) => {
          if (BY_NAME.some((pattern) => pattern.test(line))) offenders.push(`${path.relative(repoRoot, full)}:${index + 1}: ${line.trim()}`);
        });
      }
    }
  };
  for (const dir of ['bin', 'server', 'shared', 'scripts']) walk(path.join(repoRoot, dir));
  assert.deepEqual(offenders, []);
  // The patterns bite.
  for (const line of ["spawn('taskkill', ['/IM', 'node.exe', '/F'])", 'Stop-Process -Name node', 'pkill -f server.js', 'killall node']) {
    assert.ok(BY_NAME.some((pattern) => pattern.test(line)), line);
  }
});
