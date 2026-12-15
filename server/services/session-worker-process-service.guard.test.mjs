import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The relay reads the Windows process list through PowerShell; done
// synchronously that holds the relay's only thread for 0.5-1.5 s idle and
// for seconds under load (2026-10-01: 502s for a whole Windows relay). The
// inspector has asynchronous finders only, and no module runs PowerShell
// synchronously.

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SYNC_FINDER = /\.(findProcessForSession|findProcessesForSession|findWindowsProcessForSession|findWindowsProcessesForSession|findWindowsProcessTreeForSession|getWindowsProcessSnapshot|getPosixProcessSnapshot|stopWindowsPids)\b(?!Async)/;
const SYNC_POWERSHELL = /execFileSync\w*\(\s*(?:['"]powershell(\.exe)?['"]|systemToolPath\('powershell)/;

function* sourceFiles(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'public' || entry.name === 'logs' || entry.name === 'data') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(full);
    else if (/\.(mjs|js)$/.test(entry.name) && !/\.test\.|\.spec\./.test(entry.name)) yield full;
  }
}

test('no relay module reads the process list synchronously', () => {
  const offenders = [];
  for (const file of sourceFiles(serverDir)) {
    const relative = path.relative(serverDir, file);
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      if (SYNC_FINDER.test(line) || SYNC_POWERSHELL.test(line)) offenders.push(`${relative}:${index + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test('the stop script never lists the relay\'s own or parent pid', async () => {
  const { createSessionWorkerProcessInspector } = await import('./session-worker-process-service.mjs');
  const calls = [];
  const lines = [];
  const inspector = createSessionWorkerProcessInspector({
    platform: 'win32',
    selfPid: 7100,
    parentPid: 7000,
    logger: { log: (line) => lines.push(line), warn: (line) => lines.push(line) },
    execFileImpl(command, args, options, callback) {
      calls.push(args[2]);
      callback(null, '');
    },
  });
  assert.deepEqual(await inspector.stopWindowsPidsAsync([7100, 9001, 7000, 1]), [9001]);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\$ids = @\(9001\)/, 'only the pid that may go is asked for');
  // Neither walked into as a child nor stopped, should a reused pid make it look like one.
  assert.match(calls[0], /\$keep = @\(7100,7000\)/);
  assert.match(calls[0], /if \(\$proc\.worker -or \$keep -contains \[int\]\$proc\.processId\) \{ continue \}/);
  assert.match(calls[0], /if \(\$keep -contains \[int\]\$id\) \{ continue \}; +try \{ Stop-Process -Id \$id/);
  assert.deepEqual(lines, [
    '[kill] refused pid=7100 tree=yes by=session-worker-stop windows: this process',
    '[kill] pid=9001 tree=yes by=session-worker-stop windows',
    '[kill] refused pid=7000 tree=yes by=session-worker-stop windows: this process\'s parent',
    '[kill] refused pid=1 tree=yes by=session-worker-stop windows: not a process of its own',
  ]);
  // Only the relay's own pids asked for: no PowerShell at all.
  assert.deepEqual(await inspector.stopWindowsPidsAsync([7100, 7000]), []);
  assert.equal(calls.length, 1);
});
