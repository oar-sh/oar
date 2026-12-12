#!/usr/bin/env node
// Runs before `npm test` and downloads nothing: the unit suite loads the agent
// SDKs (the root package names none) from a hand-installed copy in the
// checkout's node_modules, else from the checkout's test SDK folder, which
// `npm run test:sdks` (scripts/test-sdks.mjs) fills from the pins in
// server/agent-sdks/. Silent and exit 0 when every SDK resolves; exit 1 with
// the command when one is missing. A single `node --test <file>` skips this
// check; the loader's missing error names the same command there.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  AGENT_SDK_PACKAGE_ROOT,
  agentSdkFromCheckout,
  agentSdkSupport,
  agentSdksFromCheckout,
  checkoutSdkVersion,
  findReadyAgentSdkDir,
  hostPlatform,
  readAgentSdkPin,
  resolveTestSdkDir,
  TEST_SDK_DIR_NAME,
} from '../server/services/agent-sdk-paths.mjs';

export const TEST_SDKS_COMMAND = 'npm run test:sdks';

/** The SDKs the unit suite needs: koffi only on Windows, where the lock checks load it. */
export function testSdkIds(platform = process.platform) {
  return platform === 'win32' ? ['claude', 'cursor', 'koffi'] : ['claude', 'cursor'];
}

/**
 * Where each SDK of the suite comes from, without loading it:
 * { id, pinned, state: 'checkout' | 'ready' | 'missing' | 'unsupported',
 *   installed?, stale? }. Null outside a git checkout.
 */
export function inspectTestSdks({
  env = process.env,
  platform = process.platform,
  host = hostPlatform({ platform }),
  packageRoot = AGENT_SDK_PACKAGE_ROOT,
  pinsDir,
  fsImpl = fs,
} = {}) {
  const root = resolveTestSdkDir({ env, packageRoot, fsImpl });
  if (!root) return null;
  const rows = [];
  for (const id of testSdkIds(platform)) {
    const pin = readAgentSdkPin(id, { ...(pinsDir ? { pinsDir } : {}), host, fsImpl });
    const row = { id, pinned: pin?.version || null };
    if (!pin || agentSdkSupport(pin) === 'no') {
      rows.push({ ...row, state: 'unsupported' });
    } else if (agentSdkFromCheckout(id, { env, packageRoot, fsImpl })) {
      rows.push({ ...row, state: 'checkout', installed: checkoutSdkVersion(id, { packageRoot, fsImpl }) });
    } else if (findReadyAgentSdkDir(id, { root, host, platform, fsImpl, ...(pinsDir ? { pinsDir } : {}) })) {
      rows.push({ ...row, state: 'ready' });
    } else {
      const stale = Boolean(findReadyAgentSdkDir(id, { root, host, platform, fsImpl, anyVersion: true, ...(pinsDir ? { pinsDir } : {}) }));
      rows.push({ ...row, state: 'missing', stale });
    }
  }
  return { root, rows };
}

/** Exit code 0 or 1; writes nothing when every SDK resolves. */
export function runCheckTestSdks({
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
  ...options
} = {}) {
  const found = inspectTestSdks({ env, ...options });
  if (!found) return 0;
  if (!agentSdksFromCheckout({ env, packageRoot: options.packageRoot ?? AGENT_SDK_PACKAGE_ROOT, fsImpl: options.fsImpl ?? fs })) {
    stderr.write('OAR_AGENT_SDK_SOURCE=store keeps the unit suite off the checkout\'s SDKs; unset it for npm test.\n');
    return 1;
  }
  for (const row of found.rows) {
    if (row.state === 'checkout' && row.installed !== row.pinned) {
      stdout.write(`note: ${row.id} comes from node_modules (${row.installed || 'unknown version'}; the pin is ${row.pinned})\n`);
    }
  }
  const missing = found.rows.filter((row) => row.state === 'missing');
  if (!missing.length) return 0;
  const folder = path.resolve(found.root) === path.join(path.resolve(options.packageRoot ?? AGENT_SDK_PACKAGE_ROOT), TEST_SDK_DIR_NAME)
    ? TEST_SDK_DIR_NAME
    : found.root;
  const list = missing.map((row) => `${row.id} ${row.pinned}${row.stale ? ' (the pins changed since the last fill)' : ''}`).join(', ');
  stderr.write([
    'The unit suite needs the agent SDKs pinned in server/agent-sdks/.',
    `Missing from this checkout's test SDK folder (${folder}): ${list}`,
    'Fill it once; npm\'s cache serves what it already has:',
    '',
    `  ${TEST_SDKS_COMMAND}`,
    '',
  ].join('\n'));
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = runCheckTestSdks();
}
