// The image worker runs on no agent SDK (agentSdkForWorkerKind('image') is
// null, so its launch carries no SDK folder): its modules must load where no
// agent SDK can be found, and none of them may import one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

test('the image worker\'s modules load without any agent SDK', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-image-no-sdk-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const script = `await import(${JSON.stringify(pathToFileURL(path.join(here, 'image-session-process.mjs')).href)}); process.stdout.write('loaded');`;
  // An empty HOME: no test SDK folder, no store, no SDK folder variable.
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { PATH: process.env.PATH || '', HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CACHE_HOME: path.join(home, '.cache') },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(out, 'loaded');
});

test('no image worker module names an agent SDK or the Copilot CLI', () => {
  for (const file of ['image-session-worker.mjs', 'image-session-process.mjs']) {
    const source = fs.readFileSync(path.join(here, file), 'utf8');
    assert.doesNotMatch(source, /@github\/copilot|copilot-sdk|claude-agent-sdk|@anthropic-ai|agent-sdk-store|cursor-sdk|codex/i, file);
  }
});
