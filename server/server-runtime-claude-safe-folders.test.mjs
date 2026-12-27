import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The safe folders' way from the setting to the card: the runtime hands the
// Claude settings' getClaudeSafeFolders to the worker socket delivery, which
// puts them on every Claude, Claude API, DeepSeek and bridge (openai-api) delivery (not Claude
// Cloud, which runs no local CLI); the worker keeps the last copy and the
// session runner reads it at each person-only ask.

const serverDir = path.dirname(fileURLToPath(import.meta.url));
const read = (relative) => fs.readFileSync(path.join(serverDir, relative), 'utf8');
const runtime = fs.readFileSync(path.join(serverDir, 'server-runtime.mjs'), 'utf8');

test('the runtime gives the delivery the safe folders, with the data and config folders', () => {
  assert.match(runtime, /getClaudeSafeFolders, setClaudeProviderSettings[^\n]*= createClaudeProviderSettings\(\{[^\n]*dataDir: DATA_DIR, configDir: path\.dirname\(CONFIG_PATH\) \}\);/);
  assert.match(runtime, /\n  getClaudeBackgroundCommandLimitMinutes, getClaudeSafeFolders,\n/);
});

test('every local Claude-family delivery carries them; Claude Cloud does not', () => {
  const delivery = read('services/worker-socket-delivery.mjs');
  const start = delivery.indexOf("if (deliveredProvider === 'deepseek') {");
  const end = delivery.indexOf('\n      routing: {', start);
  assert.ok(start > 0 && end > start);
  const branch = delivery.slice(start, end);
  assert.equal(branch.match(/\.\.\.safeFoldersSetting\(\)/g)?.length, 3, 'DeepSeek, the bridge providers and the local Claude branch');
  assert.match(branch, /\.\.\.\(localClaude\s*\?\s*\{ claudeBackgroundCommandLimitMs: [^\n]*, \.\.\.safeFoldersSetting\(\) \}\s*: \{\}\)/);
  assert.match(delivery, /return safeFolders \? \{ claudeSafeFolders: safeFolders \} : \{\};/);
});

test('the worker keeps the delivered copy and the runner reads it at each ask', () => {
  const main = read('claude-worker/claude-session-worker-main.mjs');
  assert.match(main, /safeFolders = resolveDeliveredSafeFolders\(safeFolders, pending\?\.settings\);/);
  assert.match(main, /getSafeFolders: \(\) => safeFolders,/);
  const runner = read('claude-worker/claude-session-process.mjs');
  const build = runner.slice(runner.indexOf('const baseCanUseTool = createCanUseTool({'));
  assert.match(build.slice(0, 400), /\n      getSafeFolders,\n/);
});
