// The publisher loads the SDK adapter only for a plan scan, so a worker
// without the Claude Agent SDK (Claude Cloud) can start. A local Claude worker
// must lose nothing by that: its session process loads the adapter and the
// preview tool at its start, and the first plan scan loads them too and gives
// the adapter's answer. Each case runs in a child of its own, which records the
// modules it resolves.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const url = (name) => pathToFileURL(path.join(here, name)).href;

// Runs `body` (module code) in a child whose loader hook reports every module
// it resolves; `loaded` holds the claude-worker ones. `body` prints the result.
const HOOK = `let port;
export function initialize(data) { port = data.port; }
export async function resolve(specifier, context, next) {
  const resolved = await next(specifier, context);
  port.postMessage(resolved.url);
  return resolved;
}`;

function inChild(body) {
  const script = `import { register } from 'node:module';
import { MessageChannel } from 'node:worker_threads';
const loaded = new Set();
const { port1, port2 } = new MessageChannel();
port1.on('message', (u) => { const name = String(u).split('/claude-worker/')[1]; if (name) loaded.add(name); });
port1.unref();
register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(HOOK)}), { data: { port: port2 }, transferList: [port2] });
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
${body}`;
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: process.env, encoding: 'utf8' }));
}

const FAKE_SCAN = `const answer = { rate_limits: {}, behaviors: { day: { request_count: 3 } } };
const queryImpl = () => ({ async initializationResult() {}, usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => answer, close() {} });`;

test('the first plan scan loads the adapter and the preview tool, and gives the adapter\'s answer', () => {
  const out = inChild(`${FAKE_SCAN}
const { scanPlanBehaviorsOnDemand } = await import(${JSON.stringify(url('claude-turn-publisher.mjs'))});
await settle();
const before = [...loaded];
const result = await scanPlanBehaviorsOnDemand(() => {}, { queryImpl, timeoutMs: 2000 });
await settle();
process.stdout.write(JSON.stringify({ before, after: [...loaded], result }));`);
  assert.ok(!out.before.includes('claude-sdk-adapter.mjs'), 'not loaded by the publisher alone');
  assert.ok(!out.before.includes('claude-preview-tool.mjs'));
  assert.ok(out.after.includes('claude-sdk-adapter.mjs'), 'the scan loads the adapter');
  assert.ok(out.after.includes('claude-preview-tool.mjs'), 'and with it the preview tool');
  assert.deepEqual(out.result?.behaviors, { day: { request_count: 3 } }, 'the adapter\'s scan answered');
});

test('a local Claude session process has the adapter and the preview tool from its start', () => {
  const out = inChild(`await import(${JSON.stringify(url('claude-session-process.mjs'))});
await settle();
process.stdout.write(JSON.stringify({ loaded: [...loaded] }));`);
  assert.ok(out.loaded.includes('claude-sdk-adapter.mjs'));
  assert.ok(out.loaded.includes('claude-preview-tool.mjs'));
});
