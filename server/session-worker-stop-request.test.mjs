'use strict';

// Every session worker ends itself when the relay asks it to (the stop_worker
// control, sent before the relay's force path): its socket link's
// onStopRequested runs the same shutdown SIGTERM runs, so its dispose hooks
// (the Codex usage booking and the others) get to finish. The entry files
// start a worker on import, so the wiring is pinned by source inspection; the
// link's side is covered by shared/worker-runtime/worker-websocket-link.test.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ENTRIES = [
  'claude-worker/claude-session-worker-main.mjs',
  'claude-cloud-worker/claude-cloud-session-worker.mjs',
  'copilot-worker/copilot-sdk-session-worker.mjs',
  'cursor-worker/cursor-session-worker.mjs',
  'gemini-plan-worker/gemini-plan-session-worker.mjs',
  'grok-worker/grok-session-worker.mjs',
  'image-worker/image-session-worker.mjs',
  'openai-codex-worker/codex-session-worker.mjs',
];

test('every worker entry that opens a socket link is listed here', () => {
  const linked = [];
  for (const dir of fs.readdirSync(__dirname, { withFileTypes: true })) {
    if (!dir.isDirectory() || !dir.name.endsWith('-worker')) continue;
    for (const name of fs.readdirSync(path.join(__dirname, dir.name))) {
      if (!name.endsWith('.mjs') || name.endsWith('.test.mjs')) continue;
      const source = fs.readFileSync(path.join(__dirname, dir.name, name), 'utf8');
      if (/\bcreateWorkerWebSocketLink\(\{/.test(source)) linked.push(`${dir.name}/${name}`);
    }
  }
  assert.deepEqual(linked.sort(), [...ENTRIES].sort());
});

for (const file of ENTRIES) {
  test(`${file}: the relay's stop request runs the worker's SIGTERM shutdown`, () => {
    const source = fs.readFileSync(path.join(__dirname, file), 'utf8').replace(/\r\n/g, '\n');
    const from = source.indexOf('createWorkerWebSocketLink({');
    const link = source.slice(from, source.indexOf('\n  });', from) + 1);
    assert.match(link, /\n    onStopRequested: \(reason\) => shutdown\(reason\),\n/);
    assert.match(source, /\n  const shutdown = async \(signal\) => \{\n/);
    assert.match(source, /\n  process\.on\('SIGTERM', \(\) => \{ (void )?shutdown\('SIGTERM'\); \}\);\n/);
  });
}
