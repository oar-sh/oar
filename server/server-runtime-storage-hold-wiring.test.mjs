import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { bootRuntime } from '../tests/helpers/runtime-boot.mjs';

// The storage hold's two wires in the running relay (server-runtime.mjs), on
// a real runtime start (tests/helpers/runtime-boot.mjs, a scratch state root);
// tests/helpers/storage-hold-runtime-faults.mjs brings the fault:
// - armNet() once the relay listens: an uncaught storage error after that
//   holds the relay, which stays up (before it, the start stops: exit 78);
// - startWith's flushEvents: the resume flushes the undelivered relay events.

const faultModule = pathToFileURL(path.resolve(import.meta.dirname, '..', 'tests', 'helpers', 'storage-hold-runtime-faults.mjs')).href;
const TIMEOUT_MS = 150_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withFault(mode, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-storage-hold-wiring-'));
  const outFile = path.join(dir, 'notes.log');
  const freeFlag = path.join(dir, 'free');
  const notes = () => { try { return fs.readFileSync(outFile, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  let handle = null;
  try {
    handle = await bootRuntime({
      envChange: (env) => ({
        ...env,
        STORAGE_FAULT: mode,
        STORAGE_FAULT_OUT: outFile,
        STORAGE_FAULT_FREE: freeFlag,
        NODE_OPTIONS: [env.NODE_OPTIONS, `--import=${faultModule}`].filter(Boolean).join(' '),
      }),
    });
    const headers = { Authorization: `Bearer ${handle.token}`, 'Content-Type': 'application/json' };
    const status = async () => (await fetch(`${handle.baseUrl}/api/status`, { headers })).json();
    await run({ handle, headers, status, notes, free: () => fs.writeFileSync(freeFlag, '1') });
  } finally {
    if (handle) {
      try { await handle.shutdown(); } catch {}
      try { await handle.kill?.(); } catch {}
      try { handle.cleanup?.(); } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a storage error nothing catches after the relay listens holds it, and it stays up', { timeout: TIMEOUT_MS }, async () => {
  await withFault('after-listen', async ({ status, notes }) => {
    for (let i = 0; i < 60 && !notes().includes('throwing'); i += 1) await sleep(250);
    assert.ok(notes().includes('throwing'), 'the fault never fired');
    await sleep(1500);
    let answer = null;
    try { answer = await status(); } catch (error) { assert.fail(`the relay is gone after the storage error: ${error?.message || error}`); }
    assert.equal(answer?.storageHold?.held, true, JSON.stringify(answer?.storageHold ?? null));
  });
});

test('the resume flushes the undelivered relay events', { timeout: TIMEOUT_MS }, async () => {
  await withFault('low-space', async ({ handle, headers, status, notes, free }) => {
    const held = await status();
    assert.equal(held?.storageHold?.held, true, 'the start on a low volume holds');
    const before = notes().filter((line) => line === 'watchers-query').length;
    free();
    const check = await fetch(`${handle.baseUrl}/api/relay/storage-hold/check`, { method: 'POST', headers, body: '{}' });
    assert.equal(check.status, 200, await check.text());
    await sleep(1500);
    assert.equal((await status())?.storageHold ?? null, null, 'resumed');
    const after = notes().filter((line) => line === 'watchers-query').length;
    assert.ok(after > before, `the undelivered events were not looked up on resume (${before} → ${after})`);
  });
});
