#!/usr/bin/env node
// `npm run test:sdks`: fills a checkout's test SDK folder (.oar-test-sdks, or
// OAR_TEST_SDK_DIR) with the agent SDKs the unit suite loads, from the pins in
// server/agent-sdks/. The root package names no SDK, so a checkout's tests
// load them from there (agent-sdk-loader.mjs). It goes through the relay's
// store code: the same `npm ci --ignore-scripts` from pin-lock.json, the same
// marker, lock and lease rules, plus --prefer-offline, so a second checkout
// copies from npm's cache. It never writes to the relay's store and never
// reads OAR_SDK_DIR.
//
//   npm run test:sdks                  fill what is missing
//   npm run test:sdks -- --reinstall   install every one again
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { resolveTestSdkDir } from '../server/services/agent-sdk-paths.mjs';
import { createAgentSdkStore } from '../server/services/agent-sdk-store.mjs';
import { TEST_SDKS_COMMAND, testSdkIds } from './check-test-sdks.mjs';

const LOG_TAIL_LINES = 15;

function lastLines(text, count = LOG_TAIL_LINES) {
  return String(text || '').split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean).slice(-count);
}

// The store's own advice names the relay's variable; here it is the test one.
function forTestFolder(message) {
  return String(message || '').replace(/\bOAR_SDK_DIR\b/g, 'OAR_TEST_SDK_DIR');
}

/** Exit code: 0 filled (or nothing to do), 1 an install failed, 2 not a checkout. */
export async function runTestSdks({
  argv = process.argv.slice(2),
  env = process.env,
  platform = process.platform,
  stdout = process.stdout,
  stderr = process.stderr,
  packageRoot,
  fsImpl,
  createStore = createAgentSdkStore,
  storeOptions = {},
  now = () => Date.now(),
} = {}) {
  const root = resolveTestSdkDir({ env, ...(packageRoot ? { packageRoot } : {}), ...(fsImpl ? { fsImpl } : {}) });
  if (!root) {
    stderr.write('test-sdks: not a git checkout\n');
    return 2;
  }
  const unknown = argv.filter((arg) => arg !== '--reinstall');
  if (unknown.length) {
    stderr.write(`test-sdks: unknown argument ${unknown[0]} (only --reinstall)\n`);
    return 2;
  }
  const reinstall = argv.includes('--reinstall');
  const ids = testSdkIds(platform);
  const store = createStore({
    env: { ...env },
    platform,
    root,
    ids,
    logger: { log: () => {} },
    npmArgs: { preferOffline: true },
    ...storeOptions,
  });
  const width = Math.max(...['koffi', ...ids].map((id) => id.length));
  const line = (id, version, text) => `  ${id.padEnd(width)}  ${version ? `${String(version).padEnd(8)} ` : ''}${text}\n`;
  stdout.write(`Test SDK folder: ${root}\n`);
  let failed = false;
  try {
    for (const id of ids) {
      const before = store.status(id);
      if (!before) continue;
      if (before.state === 'unsupported') {
        stdout.write(line(id, before.pinned, `skipped: ${before.error || 'not available on this platform'}`));
        continue;
      }
      if (before.state === 'ready' && !reinstall) {
        stdout.write(line(id, before.pinned, 'already there'));
        continue;
      }
      const startedAt = now();
      const started = store.install(id, { force: reinstall, reason: 'test-sdks' });
      let status = started.status || null;
      if (started.ok && !started.ready) status = await store.ensure(id, { reason: 'test-sdks', retryFailed: true });
      if (started.ok && status?.state === 'ready') {
        const seconds = Math.max(0, Math.round((now() - startedAt) / 1000));
        stdout.write(line(id, status.pinned, `installed (npm ci from pin-lock.json, ${seconds} s)`));
        continue;
      }
      failed = true;
      const kind = status?.kind ? `${status.kind}: ` : '';
      stdout.write(line(id, status?.pinned || before.pinned, `failed: ${kind}${forTestFolder(status?.error || started.error || 'not installed')}`));
      const tail = lastLines(status?.log);
      if (tail.length) stderr.write(`${tail.map((text) => `    ${text}`).join('\n')}\n`);
    }
  } finally {
    store.dispose();
  }
  if (platform !== 'win32') stdout.write(line('koffi', null, `not needed on ${platform}`));
  if (failed) {
    stderr.write(`test-sdks: an install failed; run ${TEST_SDKS_COMMAND} again once the cause is fixed.\n`);
    return 1;
  }
  stdout.write('npm test will load the SDKs from this folder.\n');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await runTestSdks();
}
