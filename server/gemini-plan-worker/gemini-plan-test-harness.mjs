// Test helpers for the gemini-plan worker: the fake agy process
// (tests/fixtures/fake-agy-acp.mjs) behind a spawn that records what the
// worker asked for, a recording relay api, and waits. Not packed.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agyPlatformKey } from '../../shared/gemini-plan.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const FAKE_AGY = path.resolve(__dirname, '..', '..', 'tests', 'fixtures', 'fake-agy-acp.mjs');

/** A temp folder with a log file for the fake, removed by `cleanup`. */
export function makeScratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-plan-test-'));
  t?.after?.(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, log: path.join(dir, 'fake-agy.jsonl') };
}

/** The frames the fake received, in order (its first line describes the start). */
export function readFakeLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/**
 * A spawnImpl that runs the fake in place of agy. `scenarios` is one name or
 * a list, one per spawn (the last repeats). `calls` gets every spawn's
 * command, args and env as the worker gave them.
 */
export function fakeAgySpawn({ scenarios = 'plain', log = '', version = '', calls = [], extraEnv = {} } = {}) {
  const list = Array.isArray(scenarios) ? scenarios : [scenarios];
  return (command, args, opts = {}) => {
    calls.push({ command, args: [...args], env: { ...(opts.env || {}) } });
    // The taskkill of a Windows dispose also comes through here.
    if (!String(command).toLowerCase().includes('agy')) return spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const scenario = list[Math.min(calls.filter((c) => String(c.command).toLowerCase().includes('agy')).length, list.length) - 1];
    return spawn(process.execPath, [FAKE_AGY, ...args], {
      ...opts,
      env: { ...(opts.env || {}), ...extraEnv, FAKE_AGY_SCENARIO: scenario, FAKE_AGY_LOG: log, ...(version ? { FAKE_AGY_VERSION: version } : {}) },
    });
  };
}

// A Windows user SID and an owner-only ACL for it (as icacls /save writes
// one), so the host's permission check reads these instead of running
// icacls and PowerShell for every spawn. POSIX reads the real modes.
const FAKE_SID = 'S-1-5-21-1000000001-1000000002-1000000003-1001';
const OWNER_ONLY_SDDL = `D:PAI(A;OICI;FA;;;${FAKE_SID})(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)`;
const windows = process.platform === 'win32';

let fakeInstall = null;
/**
 * One fake agy build for this test process: a file named like agy, its hash
 * on a test allow-list for this host's platform, checked by the host's real
 * locate, permission and hash code. The fake process the spawn starts in its
 * place (fakeAgySpawn) is tests/fixtures/fake-agy-acp.mjs.
 */
export function fakeAgyInstall() {
  if (fakeInstall) return fakeInstall;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-plan-agy-'));
  process.once('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { mode: 0o755 });
  fs.chmodSync(bin, 0o755);
  const file = path.join(bin, windows ? 'agy.exe' : 'agy');
  const content = 'fake agy build 9.9.9 for the gemini-plan worker tests\n';
  fs.writeFileSync(file, content);
  fs.chmodSync(file, 0o755);
  const sha = crypto.createHash('sha256').update(content).digest('hex');
  const platform = agyPlatformKey(process.platform, process.arch);
  const allowList = [{ version: '9.9.9', platform, archiveSha256: null, binarySha256: sha }];
  const aclOptions = windows ? { userSid: FAKE_SID, readOwners: () => [FAKE_SID, FAKE_SID], readAcl: () => OWNER_ONLY_SDDL } : {};
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  fakeInstall = { dir, file, sha, platform, allowList, aclOptions, dataDir };
  return fakeInstall;
}

/**
 * launchOptions for the agent: the fake agy as the Settings path, the test
 * allow-list, and a mixed env with keys and tokens agy must never see.
 */
export function fakeLaunchOptions(extraEnv = {}, { allowList = null } = {}) {
  const install = fakeAgyInstall();
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    ...(windows ? { USERNAME: process.env.USERNAME || 'dev' } : {}),
    GEMINI_API_KEY: 'fake-key',
    GOOGLE_CLOUD_PROJECT: 'example-project',
    OAR_AGENT_TOKEN: 'fake-token',
    ...extraEnv,
  };
  return {
    settings: { agyPath: install.file },
    dataDir: install.dataDir,
    env,
    binaryOptions: { allowList: allowList || install.allowList, ...install.aclOptions },
  };
}

/** A relay api that records every call and answers `{ ok: true }`. */
export function recordingApi() {
  const calls = [];
  const api = async (method, route, body) => {
    calls.push({ method, route, body });
    return { ok: true };
  };
  api.calls = calls;
  api.posts = (route) => calls.filter((call) => call.route === route).map((call) => call.body);
  return api;
}

export async function waitFor(predicate, { timeoutMs = 5_000, label = 'condition' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}
