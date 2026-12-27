import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  AGENT_SDK_PACKAGE_ROOT,
  agentSdkFromCheckout,
  agentSdksFromCheckout,
  findReadyAgentSdkDir,
  getAgentSdkDescriptor,
  isValidAgentSdkInstall,
  resolveTestSdkDir,
  writeAgentSdkLease,
} from './services/agent-sdk-paths.mjs';
import { currentBootId, loadRelayKoffi, processIdentity } from './services/relay-singleton-guard.mjs';

/**
 * Loads an agent SDK the relay installs on demand (agent-sdk-store.mjs),
 * wherever this process has it:
 *
 *   1. OAR_AGENT_SDK_DIR_<SDK>: the folder the relay launched this worker
 *      with, kept for the worker's whole life;
 *   2. in a git checkout, a copy someone installed into its node_modules by
 *      hand (the root package names no SDK), in the relay too;
 *   3. in the relay itself, the store's ready folder (setAgentSdkStore);
 *   4. in a git checkout outside the relay (a test, a script), the pinned
 *      folder of its test SDK folder (resolveTestSdkDir, filled by
 *      `pnpm run test:sdks`), never the relay's store. Nothing is downloaded
 *      here.
 *
 * Otherwise AgentSdkMissingError. A folder is imported through its entry
 * file by path: the bare imports in it resolve from the folder's own
 * node_modules, so there is no NODE_PATH and no exports map to read.
 */

export const AGENT_SDK_MISSING_CODE = 'AGENT_SDK_MISSING';

export class AgentSdkMissingError extends Error {
  constructor(sdk, detail = '') {
    const label = getAgentSdkDescriptor(sdk)?.label || sdk;
    super(`${label} is not installed${detail ? ` (${detail})` : ''}.`);
    this.name = 'AgentSdkMissingError';
    this.code = AGENT_SDK_MISSING_CODE;
    this.sdk = sdk;
  }
}

export function agentSdkDirEnvName(sdk) {
  return `OAR_AGENT_SDK_DIR_${String(sdk || '').toUpperCase()}`;
}

let relayStore = null;
const cache = new Map();
const leased = new Set();

/**
 * The relay registers its store at start. From then on the environment's
 * folder is not looked at in this process: a relay started from inside a
 * worker's session would otherwise take that worker's SDK.
 */
export function setAgentSdkStore(store) {
  relayStore = store || null;
  cache.clear();
}

// What a checkout's hand copy gives, in the shape of the entry files.
const CHECKOUT_IMPORTS = {
  claude: {
    main: async () => ({ ...(await import('@anthropic-ai/claude-agent-sdk')), z: await import('zod') }),
  },
  cursor: {
    main: () => import('@cursor/sdk'),
    sqlite: () => import('@cursor/sdk/sqlite'),
  },
  // The entry's shape (server/agent-sdks/openai/entry.mjs).
  openai: {
    main: async () => {
      const sdk = await import('openai');
      return { default: sdk.default, OpenAI: sdk.OpenAI, APIError: sdk.APIError };
    },
  },
};

// The lease's holder: this process's start. On Windows that comes through
// koffi, which a test takes from its own test folder (`testRoot`), never from
// the relay's store, so a test writes nothing outside the test folder.
function leaseHolder({ testRoot, platform }) {
  const loadKoffi = testRoot ? () => loadRelayKoffi({ env: { OAR_SDK_DIR: testRoot }, fromCheckout: false }) : undefined;
  try { return processIdentity(process.pid, { platform, loadKoffi }); } catch { return null; }
}

function importFromDir(descriptor, dir, entry, { lease, testRoot, platform }) {
  if (!isValidAgentSdkInstall(dir, { id: descriptor.id })) {
    throw new AgentSdkMissingError(descriptor.id, `${dir} is not a finished install`);
  }
  if (lease && !leased.has(dir)) {
    leased.add(dir);
    writeAgentSdkLease(dir, { holder: leaseHolder({ testRoot, platform }), bootId: currentBootId() });
  }
  return import(pathToFileURL(path.join(dir, descriptor.entries[entry])).href);
}

/**
 * Where loadAgentSdk would take the SDK from: { source, dir }, or null.
 * `packageRoot` (tests) names another checkout to look at.
 */
export function resolveAgentSdkSource(sdk, { env = process.env, store = relayStore, fromCheckout, packageRoot = AGENT_SDK_PACKAGE_ROOT } = {}) {
  const descriptor = getAgentSdkDescriptor(sdk);
  if (!descriptor) return null;
  if (!store) {
    const dir = String(env?.[agentSdkDirEnvName(descriptor.id)] || '').trim();
    if (dir) return { source: 'env', dir: path.resolve(dir) };
  }
  if (fromCheckout ?? agentSdkFromCheckout(descriptor.id, { env, packageRoot })) return { source: 'checkout', dir: null };
  if (store) {
    const dir = store.readyDir(descriptor.id);
    return dir ? { source: 'store', dir } : null;
  }
  const testRoot = testSdkRootFor({ env, store, fromCheckout, packageRoot });
  if (testRoot) {
    const dir = findReadyAgentSdkDir(descriptor.id, { root: testRoot });
    if (dir) return { source: 'test', dir };
  }
  return null;
}

// The test SDK folder of a checkout process outside the relay, or null. An
// injected fromCheckout keeps a caller off this checkout, and
// OAR_AGENT_SDK_SOURCE=store off its folders.
function testSdkRootFor({ env, store, fromCheckout, packageRoot }) {
  if (store || fromCheckout !== undefined || !agentSdksFromCheckout({ env, packageRoot })) return null;
  return resolveTestSdkDir({ env, packageRoot });
}

/**
 * The SDK's module namespace (`entry`: 'main', or 'sqlite' for Cursor's
 * local store). Claude's carries `z`, the zod its tools are written with.
 */
export async function loadAgentSdk(sdk, { entry = 'main', env = process.env, store = relayStore, fromCheckout, packageRoot = AGENT_SDK_PACKAGE_ROOT, platform = process.platform } = {}) {
  const descriptor = getAgentSdkDescriptor(sdk);
  if (!descriptor || !descriptor.entries[entry]) throw new Error(`Unknown agent SDK entry: ${sdk}/${entry}`);
  const found = resolveAgentSdkSource(descriptor.id, { env, store, fromCheckout, packageRoot });
  if (!found) {
    // A test that moves HOME or the cache folders before the import moves the
    // test folder with them: the message names the folder looked in.
    const testRoot = testSdkRootFor({ env, store, fromCheckout, packageRoot });
    throw new AgentSdkMissingError(descriptor.id, testRoot
      ? `a checkout's tests load it from the test SDK folder, looked for in ${testRoot}; that folder follows HOME, XDG_CACHE_HOME and LOCALAPPDATA unless OAR_TEST_SDK_DIR names it, so a test that moves them must read the folder first (resolveAgentSdkSource) and pass it as ${agentSdkDirEnvName(descriptor.id)}; fill it once with: pnpm run test:sdks`
      : '');
  }
  const key = `${descriptor.id}:${entry}:${found.source}:${found.dir || ''}`;
  if (!cache.has(key)) {
    const loading = found.source === 'checkout'
      ? CHECKOUT_IMPORTS[descriptor.id][entry]()
      // The relay's own import (model discovery) holds the folder for the
      // relay's life, a worker's for its own: both lease it. So does a test
      // process: the test folder is shared by every checkout on the machine,
      // and a fill from one on other pins cleans up what no lease holds.
      : importFromDir(descriptor, found.dir, entry, { lease: true, platform, testRoot: found.source === 'test' ? testSdkRootFor({ env, store, fromCheckout, packageRoot }) : null });
    cache.set(key, loading);
    loading.catch(() => { if (cache.get(key) === loading) cache.delete(key); });
  }
  return cache.get(key);
}
