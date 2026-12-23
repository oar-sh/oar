import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { bootRuntime } from '../tests/helpers/runtime-boot.mjs';

// A storage error the start does not catch, before the relay listens, on a
// real runtime start (tests/helpers/runtime-boot.mjs, a scratch state root):
// tests/helpers/storage-full-at-boot.mjs makes the boot's question expiry
// throw SQLITE_FULL. The relay must not sit on hold without ever listening:
// it says so in one line and exits 78 (services/storage-hold.mjs, armNet).

const faultModule = pathToFileURL(path.resolve(import.meta.dirname, '..', 'tests', 'helpers', 'storage-full-at-boot.mjs')).href;
// A start takes about 2 s alone and was seen at 22.6 s under load; a relay on
// hold would never be ready and run into this bound.
const READY_BOUND_MS = 60_000;

test('a storage error before the relay listens stops the start: one line, exit 78, within the bound', { timeout: READY_BOUND_MS + 30_000 }, async () => {
  const startedAt = Date.now();
  const failure = await bootRuntime({
    readyTimeoutMs: READY_BOUND_MS,
    envChange: (env) => ({ ...env, NODE_OPTIONS: [env.NODE_OPTIONS, `--import=${faultModule}`].filter(Boolean).join(' ') }),
  }).then(
    async (handle) => { await handle.shutdown(); return null; },
    (error) => error,
  );
  assert.ok(failure, 'the relay started anyway');
  const message = String(failure.message);
  assert.match(message, /Server exited before readiness \(code=78\)/, message);
  assert.equal(message.match(/\[storage-hold\] Not starting: the start \(\w+\) failed with SQLITE_FULL/g)?.length, 1, message);
  assert.ok(Date.now() - startedAt < READY_BOUND_MS, `exited after ${Date.now() - startedAt} ms`);
});
