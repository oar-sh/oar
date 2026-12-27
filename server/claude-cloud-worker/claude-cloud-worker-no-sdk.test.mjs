// A Claude Cloud worker runs on no agent SDK (agentSdkForWorkerKind gives it
// none, so its launch carries no SDK folder): its modules must load where no
// Claude Agent SDK can be found, or the worker dies at its start and its
// tmux pane is gone before the relay looks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

test('the Claude Cloud worker\'s modules load without the Claude Agent SDK', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-cloud-no-sdk-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const script = `await import(${JSON.stringify(pathToFileURL(path.join(here, 'claude-cloud-session-process.mjs')).href)}); process.stdout.write('loaded');`;
  // An empty HOME: no test SDK folder, no store, no SDK folder variable.
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { PATH: process.env.PATH || '', HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CACHE_HOME: path.join(home, '.cache') },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(out, 'loaded');
});
