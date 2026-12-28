// Codex on the ChatGPT plan: the plan home, its config, the account host's
// sign-in, cancel, sign-out and refresh against the stdio fake app-server
// (tests/fixtures/fake-codex-app-server.mjs, scenario `account`), the store's
// modes and the scrub. No binary, no network, no real account: every token
// here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CODEX_AUTH_FILE, CODEX_PLAN_CODES, CODEX_PLAN_DEVICE_AUTH_OFF_TEXT, checkCodexPlanStore, isDeviceAuthRefusal, codexPlanName, createCodexAccount, inCodexPlanWords, isPermanentRefreshFailure, resolveCodexPlanLaunch, scrubCodexAccountText,
} from './codex-account.mjs';
import { CODEX_SHELL_EXCLUDES, buildCodexConfig, codexConfigToml } from './codex-config.mjs';
import { codexPlanHome, ensureCodexPlanHome, isCodexPrivatePath } from './codex-paths.mjs';
import { CODEX_APP_SERVER_ARGS } from './codex-launch.mjs';
import {
  FAKE_CODEX_EARLY_USER_CODE, FAKE_CODEX_JWT, fakeRefreshTokenOf, FAKE_CODEX_REFRESH_TOKEN, FAKE_CODEX_USER_CODE, FAKE_CODEX_VERIFICATION_URL,
} from '../../tests/fixtures/fake-codex-app-server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.resolve(here, '..', '..', 'tests', 'fixtures', 'fake-codex-app-server.mjs');
const posixOnly = { skip: process.platform === 'win32' ? 'POSIX modes' : false };
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'oar-codex-account-'));
const FAKE_KEY = 'made-up-placeholder-not-a-key';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, ms = 5_000) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    const value = await check();
    if (value) return value;
    await sleep(15);
  }
  throw new Error('timed out');
}

function readCalls(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
}

const fakeBinary = () => ({ ok: true, command: process.execPath, entry: { version: '0.174.0' }, platformKey: 'linux-x64' });

/**
 * The account over the stdio fake: the real plan launch (plan home, config,
 * env), with node and the fake script in place of Codex's binary and
 * arguments, and the fake's knobs added to the env Codex would get.
 */
function accountFixture(t, { fake = {}, env = {}, dataDir = '', ...options } = {}) {
  const data = dataDir || tempDir();
  const callLog = path.join(data, 'calls.jsonl');
  const lines = [];
  const signedOut = [];
  const launches = [];
  const relayEnv = { PATH: process.env.PATH, HOME: path.join(data, 'home'), OPENAI_API_KEY: FAKE_KEY, CODEX_HOME: path.join(data, 'elsewhere'), ...env };
  const account = createCodexAccount({
    dataDir: data,
    env: relayEnv,
    findStoreDir: () => path.join(data, 'store'),
    resolveLaunch: (opts) => {
      const launch = resolveCodexPlanLaunch({ ...opts, resolveBinary: fakeBinary });
      if (!launch.ok) return launch;
      launches.push(launch);
      return { ...launch, args: [FAKE], env: { ...launch.env, FAKE_CODEX_SCENARIO: 'account', FAKE_CODEX_CALL_LOG: callLog, ...fake } };
    },
    log: (line) => lines.push(line),
    onSignedOut: (info) => signedOut.push(info),
    ...options,
  });
  t.after(() => account.stop());
  return { data, account, lines, signedOut, launches, callLog, home: codexPlanHome(data), authFile: path.join(codexPlanHome(data), CODEX_AUTH_FILE) };
}

const modeOf = (file) => fs.statSync(file).mode & 0o777;

function assertNoSecrets(text, label) {
  for (const secret of [FAKE_CODEX_JWT, FAKE_CODEX_REFRESH_TOKEN, FAKE_CODEX_USER_CODE, FAKE_CODEX_VERIFICATION_URL, 'auth.openai.com', FAKE_KEY]) {
    assert.ok(!text.includes(secret), `${label}: ${secret.slice(0, 12)}… leaked`);
  }
}

// ------------------------------------------------------------ config, paths --

test('plan config: Codex\'s built-in provider, the file store, ChatGPT sign-in only; key mode unchanged', () => {
  const plan = buildCodexConfig({ mode: 'plan', model: 'gpt-fake' });
  assert.equal(plan.model_provider, undefined);
  assert.equal(plan.model_providers, undefined);
  assert.equal(plan.cli_auth_credentials_store, 'file');
  assert.equal(plan.forced_login_method, 'chatgpt');
  assert.equal(plan.history.persistence, 'none');
  assert.deepEqual(plan.shell_environment_policy.exclude, [...CODEX_SHELL_EXCLUDES]);
  assert.ok(CODEX_SHELL_EXCLUDES.includes('CODEX_*'), 'agent shells never see CODEX_HOME');
  const toml = codexConfigToml({ mode: 'plan' });
  assert.doesNotMatch(toml, /model_providers|base_url|127\.0\.0\.1|ephemeral/);
  assert.match(toml, /^cli_auth_credentials_store = "file"$/m);
  assert.match(toml, /^forced_login_method = "chatgpt"$/m);
  const key = buildCodexConfig({ tapPort: 4100 });
  assert.equal(key.model_provider, 'oar');
  assert.equal(key.cli_auth_credentials_store, 'ephemeral');
  assert.equal(key.forced_login_method, undefined);
  assert.throws(() => buildCodexConfig({}), /tap port/);
  assert.throws(() => buildCodexConfig({ mode: 'other', tapPort: 4100 }), /mode/);
});

test('the plan home: under the data dir, 0700, private to state copies; Windows gets the owner-only ACL', posixOnly, () => {
  const data = tempDir();
  const home = ensureCodexPlanHome(data);
  assert.equal(home, path.join(data, 'openai-codex', 'plan'));
  for (const dir of [path.join(data, 'openai-codex'), home]) assert.equal(modeOf(dir), 0o700, dir);
  fs.chmodSync(home, 0o755);
  ensureCodexPlanHome(data);
  assert.equal(modeOf(home), 0o700);
  assert.equal(isCodexPrivatePath(home), true);
  assert.equal(isCodexPrivatePath(path.join(home, CODEX_AUTH_FILE)), true);
  assert.equal(isCodexPrivatePath(path.join(data, 'openai-codex', 'planner')), false);
  const calls = [];
  ensureCodexPlanHome(path.resolve('/data'), { fsImpl: { mkdirSync: () => {}, chmodSync: () => { throw new Error('no chmod'); } }, platform: 'win32', env: { USERNAME: 'dev' }, runAcl: (args) => calls.push(args) });
  assert.deepEqual(calls.map((args) => args.slice(1)), [['/inheritance:r', '/grant:r', 'dev:(OI)(CI)F']]);
  assert.match(calls[0][0], /plan$/);
});

test('the plan launch: verified binary, strict config, CODEX_HOME = plan home, no key, no tap token, nothing of ~/.codex', posixOnly, () => {
  const data = tempDir();
  const env = { PATH: '/usr/bin', HOME: '/home/dev', OPENAI_API_KEY: FAKE_KEY, CODEX_HOME: '/home/dev/.codex', OAR_AGENT_TOKEN: 'oara1_fake', OAR_CODEX_TAP_TOKEN: 'fake-tap' };
  const launch = resolveCodexPlanLaunch({ dataDir: data, storeDir: '/store', env, resolveBinary: fakeBinary });
  assert.equal(launch.ok, true);
  assert.deepEqual(launch.args, [...CODEX_APP_SERVER_ARGS]);
  assert.ok(launch.args.includes('--strict-config'));
  assert.equal(launch.codexHome, codexPlanHome(data));
  assert.equal(launch.env.CODEX_HOME, codexPlanHome(data));
  for (const name of ['OPENAI_API_KEY', 'OAR_AGENT_TOKEN', 'OAR_CODEX_TAP_TOKEN']) assert.equal(launch.env[name], undefined, name);
  assert.ok(!JSON.stringify(launch.env).includes('.codex'));
  assert.equal(modeOf(launch.configPath), 0o600);
  assert.match(fs.readFileSync(launch.configPath, 'utf8'), /forced_login_method = "chatgpt"/);
  // A home someone opened for writing is refused, not quietly tightened.
  fs.chmodSync(launch.codexHome, 0o777);
  const refused = resolveCodexPlanLaunch({ dataDir: data, storeDir: '/store', env, resolveBinary: fakeBinary });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, CODEX_PLAN_CODES.insecureStore);
  // A refused binary starts nothing and writes nothing.
  const fresh = tempDir();
  const noBinary = resolveCodexPlanLaunch({ dataDir: fresh, storeDir: null, env, resolveBinary: () => ({ ok: false, code: 'openai-codex.sdk_missing', message: 'not installed' }) });
  assert.equal(noBinary.code, 'openai-codex.sdk_missing');
  assert.equal(fs.existsSync(codexPlanHome(fresh)), false);
});

test('the store check: links, other owners and writable modes are refused; read-open modes are fixed', posixOnly, () => {
  const data = tempDir();
  const home = ensureCodexPlanHome(data);
  const file = path.join(home, CODEX_AUTH_FILE);
  assert.deepEqual(checkCodexPlanStore(home), { ok: true }, 'no file yet');
  fs.writeFileSync(file, '{}', { mode: 0o644 });
  fs.chmodSync(file, 0o644);
  assert.deepEqual(checkCodexPlanStore(home), { ok: true }, 'a check without fix changes nothing');
  assert.equal(modeOf(file), 0o644);
  assert.deepEqual(checkCodexPlanStore(home, { fix: true }), { ok: true });
  assert.equal(modeOf(file), 0o600);
  fs.chmodSync(file, 0o666);
  assert.equal(checkCodexPlanStore(home, { fix: true }).code, CODEX_PLAN_CODES.insecureStore, 'other-writable file');
  fs.chmodSync(file, 0o600);
  fs.chmodSync(home, 0o770);
  assert.equal(checkCodexPlanStore(home, { fix: true }).code, CODEX_PLAN_CODES.insecureStore, 'group-writable folder');
  fs.chmodSync(home, 0o700);
  assert.equal(checkCodexPlanStore(home, { getuid: () => process.getuid() + 1 }).code, CODEX_PLAN_CODES.insecureStore, 'another user\'s');
  fs.rmSync(file);
  fs.symlinkSync(path.join(data, 'elsewhere.json'), file);
  const linked = checkCodexPlanStore(home);
  assert.equal(linked.code, CODEX_PLAN_CODES.insecureStore, 'a link');
  assert.match(linked.message, /holds a link or another kind of file where its file belongs/, 'the link check (isSymbolicLink) refused it');
  const acl = [];
  checkCodexPlanStore('C:\\data\\openai-codex\\plan', { fix: true, platform: 'win32', env: { USERNAME: 'dev' }, fsImpl: { existsSync: () => true }, runAcl: (args) => acl.push(args) });
  assert.equal(acl.length, 1);
  assert.match(acl[0][0], /auth\.json$/);
  assert.deepEqual(acl[0].slice(1), ['/inheritance:r', '/grant:r', 'dev:F']);
});

// ------------------------------------------------------------ sign-in flows --

// A stub account host (no process): account/login/start answers per `start`,
// and `notify` sends the host's notifications. Runs on every platform.
function stubHostAccount(t, start) {
  let notify = () => {};
  const lines = [];
  const account = createCodexAccount({
    dataDir: tempDir(),
    findStoreDir: () => null,
    resolveLaunch: () => ({ ok: true, codexHome: tempDir() }),
    startAppServer: async ({ onNotification }) => {
      notify = onNotification;
      return { exited: false, close: async () => {}, request: async (method, params) => (method === 'account/login/start' ? start(params) : { status: 'canceled' }) };
    },
    log: (line) => lines.push(line),
    idleMs: 60_000,
  });
  t.after(() => account.stop());
  return { account, lines, notify: (...args) => notify(...args) };
}

test('ChatGPT refusing the device code: the words that name it, not an expired code or a server error', () => {
  for (const text of [
    'device code login is not enabled for this Codex server. Use the browser login or verify the server URL.',
    'device code request failed with status 403 Forbidden',
    'Device authorization is disabled for this workspace',
    'device auth failed with status 403',
  ]) assert.equal(isDeviceAuthRefusal(text), true, text);
  for (const text of [
    'device code request failed with status 429 Too Many Requests',
    'device auth failed with status 400',
    'device auth failed with status 401',
    'device code request failed with status 503 Service Unavailable: device code login not available',
    'device code request failed with status 500: upstream answered 401',
    'device code request failed with status 500: device code login is not enabled',
    'device code expired',
    'device code expired (403)',
    'device code request failed with status 500 Internal Server Error',
    'login type refused by the fake',
    'not enabled',
    '',
    null,
  ]) {
    assert.equal(isDeviceAuthRefusal(text), false, String(text));
  }
});

test('a device-code start ChatGPT refuses: device_auth_off with the Settings → Security words, kept on the status line', async (t) => {
  const { CodexRpcError } = await import('../openai-codex-worker/app-server-client.mjs');
  const fx = stubHostAccount(t, () => { throw new CodexRpcError('device code login is not enabled for this Codex server. Use the browser login or verify the server URL.', { code: -32603, method: 'account/login/start' }); });
  const refused = await fx.account.startLogin();
  assert.deepEqual(refused, { ok: false, code: CODEX_PLAN_CODES.deviceAuthOff, message: CODEX_PLAN_DEVICE_AUTH_OFF_TEXT });
  assert.match(CODEX_PLAN_DEVICE_AUTH_OFF_TEXT, /Switch on device code sign-in in ChatGPT → Settings → Security/);
  assert.deepEqual(await fx.account.status(), { state: 'signed_out', code: CODEX_PLAN_CODES.deviceAuthOff, message: CODEX_PLAN_DEVICE_AUTH_OFF_TEXT });
  assert.match(fx.lines.join('\n'), /sign-in not started \(codex-plan\.device_auth_off\)/);
  // The browser variant's own refusal stays as Codex words it.
  const other = stubHostAccount(t, () => { throw new CodexRpcError('device code login is not enabled', { code: -32603, method: 'account/login/start' }); });
  assert.equal((await other.account.startLogin({ variant: 'browser' })).code, CODEX_PLAN_CODES.loginFailed);
  // Any other start failure is unchanged.
  const plain = stubHostAccount(t, () => { throw new CodexRpcError('device code request failed with status 500', { code: -32603, method: 'account/login/start' }); });
  assert.equal((await plain.account.startLogin()).code, CODEX_PLAN_CODES.loginFailed);
});

test('a device-code sign-in that ends refused: device_auth_off; an expired code stays login_failed', async (t) => {
  const answer = () => ({ type: 'chatgptDeviceCode', loginId: 'login-1', userCode: 'FAKE-0000', verificationUrl: 'https://auth.openai.com/codex/device' });
  const fx = stubHostAccount(t, answer);
  assert.equal((await fx.account.startLogin()).ok, true);
  fx.notify('account/login/completed', { loginId: 'login-1', success: false, error: 'device auth failed with status 403 Forbidden' });
  assert.deepEqual(await fx.account.status(), { state: 'signed_out', code: CODEX_PLAN_CODES.deviceAuthOff, message: CODEX_PLAN_DEVICE_AUTH_OFF_TEXT });
  const expired = stubHostAccount(t, answer);
  await expired.account.startLogin();
  expired.notify('account/login/completed', { loginId: 'login-1', success: false, error: 'device code expired' });
  assert.equal((await expired.account.status()).code, CODEX_PLAN_CODES.loginFailed);
});

test('device-code sign-in: pending with code and link, then signed in; auth.json 0600 in a 0700 home; nothing secret logged', posixOnly, async (t) => {
  const fx = accountFixture(t, { fake: { FAKE_CODEX_LEAK: '1', FAKE_CODEX_LOGIN_DELAY_MS: '150' } });
  assert.deepEqual(await fx.account.status(), { state: 'signed_out' }, 'no file: no Codex start');
  assert.equal(fx.account.hostRunning, false);
  const started = await fx.account.startLogin();
  assert.equal(started.ok, true);
  assert.equal(started.state, 'login_pending');
  assert.equal(started.userCode, FAKE_CODEX_USER_CODE);
  assert.equal(started.verificationUrl, FAKE_CODEX_VERIFICATION_URL);
  assert.ok(started.expiresAt > Date.now());
  assert.equal((await fx.account.status()).state, 'login_pending');
  const signedIn = await until(async () => { const s = await fx.account.status(); return s.state === 'signed_in' ? s : null; });
  assert.deepEqual({ email: signedIn.email, planType: signedIn.planType, plan: signedIn.plan }, { email: 'user@example.com', planType: 'plus', plan: 'Plus' });
  assert.equal(modeOf(fx.authFile), 0o600, 'the 0644 file Codex wrote was tightened');
  assert.equal(modeOf(fx.home), 0o700);
  const calls = readCalls(fx.callLog);
  assert.deepEqual(calls.find((call) => call.method === 'account/login/start').params, { type: 'chatgptDeviceCode' });
  const log = fx.lines.join('\n');
  assert.match(log, /login started/);
  assert.match(log, /signed in/);
  assert.match(log, /codex stderr/, 'the host\'s stderr reached the log, scrubbed');
  assertNoSecrets(log, 'relay log');
  await fx.account.stop();
  assert.equal(fx.account.hostRunning, false);
});

test('the device code on stderr before the answer is scrubbed by its shape', posixOnly, async (t) => {
  const fx = accountFixture(t, { fake: { FAKE_CODEX_LEAK_EARLY: '1', FAKE_CODEX_LOGIN: 'wait' } });
  const started = await fx.account.startLogin();
  assert.equal(started.userCode, FAKE_CODEX_EARLY_USER_CODE);
  await until(async () => fx.lines.some((line) => /codex stderr/.test(line)));
  const log = fx.lines.join('\n');
  assert.ok(!log.includes(FAKE_CODEX_EARLY_USER_CODE), 'the code is not in the relay log');
  assert.ok(!log.includes(FAKE_CODEX_VERIFICATION_URL));
  await fx.account.stop();
});

test('refresh: a TLS "certificate has expired" or "invalid peer certificate: Expired" error keeps auth.json and counts as unreachable', posixOnly, async (t) => {
  for (const mode of ['cert-expired', 'tls-expired']) {
    const fx = accountFixture(t, { fake: { FAKE_CODEX_REFRESH: mode } });
    await fx.account.startLogin();
    await until(async () => (await fx.account.status()).state === 'signed_in');
    const kept = await fx.account.refreshIfDue({ force: true });
    assert.equal(kept.code, CODEX_PLAN_CODES.refreshUnreachable, mode);
    assert.equal(kept.state, 'signed_in', mode);
    assert.equal(fs.existsSync(fx.authFile), true, `${mode}: auth.json is kept`);
    assert.deepEqual(fx.signedOut, [], mode);
    await fx.account.stop();
  }
});

// Two refreshers on one auth.json: the account host (A) and another Codex on
// the same plan home (B, as a plan chat's worker), each its own process.
// ChatGPT spends a refresh token once (the fake's shared ledger).
async function raceTwoRefreshers(t, { mutant = false } = {}) {
  const data = tempDir();
  const fake = { FAKE_CODEX_REFRESH: 'rotate', FAKE_CODEX_TOKEN_LEDGER: path.join(data, 'spent-tokens.json') };
  // The mutant: the change guard removed (every auth.json looks like the one read).
  const guard = mutant ? { stampAuth: () => 'the-same-file' } : {};
  const a = accountFixture(t, { dataDir: data, fake, ...guard });
  await a.account.startLogin();
  await until(async () => (await a.account.status()).state === 'signed_in');
  assert.equal(a.account.hostRunning, true, 'A\'s Codex runs on the first token');
  const b = accountFixture(t, { dataDir: data, fake });
  assert.equal((await b.account.refreshIfDue({ force: true })).refreshed, true, 'B rotated the token first');
  const rotated = fakeRefreshTokenOf(a.authFile);
  assert.notEqual(rotated, FAKE_CODEX_REFRESH_TOKEN);
  await b.account.stop();
  const result = await a.account.refreshIfDue({ force: true });
  const survived = fs.existsSync(a.authFile);
  const token = fakeRefreshTokenOf(a.authFile);
  await a.account.stop();
  return { result, survived, token, rotated, signedOut: a.signedOut, lines: a.lines.join('\n') };
}

test('two refreshers on one auth.json: the rotated file survives the refused refresh; mutant without the change guard deletes it', posixOnly, async (t) => {
  const race = await raceTwoRefreshers(t);
  assert.equal(race.survived, true, 'the file B rotated is kept');
  assert.equal(race.result.refreshed, true, 'A started again on B\'s file and refreshed it');
  assert.notEqual(race.token, race.rotated, 'A rotated B\'s token in turn');
  assert.deepEqual(race.signedOut, [], 'no sign-out');
  assert.match(race.lines, /auth\.json changed since Codex read it/);
  const broken = await raceTwoRefreshers(t, { mutant: true });
  assert.equal(broken.survived, false, 'mutant: without the guard the rotated sign-in is deleted');
  assert.deepEqual(broken.signedOut.map((info) => info.reason), ['refresh_failed']);
});

// Another Codex writes a new auth.json (temp file + rename) in the moment
// between the decision to end the sign-in and its removal.
function writeNewerAuth(file, token) {
  const temp = `${file}.tmp-newer`;
  fs.writeFileSync(temp, JSON.stringify({ auth_mode: 'chatgpt', tokens: { refresh_token: token, account_id: 'acct-fake' } }), { mode: 0o600 });
  fs.renameSync(temp, file);
}

test('refresh: a newer auth.json written after the refused retry, just before the removal, is kept and nothing ends (compare-before-delete)', posixOnly, async (t) => {
  const data = tempDir();
  const ledger = path.join(data, 'spent-tokens.json');
  const second = 'rt_FAKEsecond0refresh.forTests0only0D.QWxsRmFrZQ';
  const newest = 'rt_FAKEnewest0refresh.forTests0only0E.QWxsRmFrZQ';
  // Both the sign-in's token and the one another Codex wrote first are spent.
  fs.writeFileSync(ledger, JSON.stringify([FAKE_CODEX_REFRESH_TOKEN, second]));
  let authFile = '';
  let raced = false;
  // The other Codex's second write lands right before OAR moves auth.json
  // aside (or deletes it, as a removal without the move would).
  const race = () => {
    if (raced || !authFile) return;
    raced = true;
    writeNewerAuth(authFile, newest);
  };
  const fsImpl = {
    ...fs,
    renameSync: (from, to) => {
      if (from === authFile && String(to).includes('.removing-')) race();
      return fs.renameSync(from, to);
    },
    rmSync: (target, options) => {
      if (target === authFile) race();
      return fs.rmSync(target, options);
    },
  };
  const fx = accountFixture(t, { dataDir: data, fsImpl, fake: { FAKE_CODEX_REFRESH: 'rotate', FAKE_CODEX_TOKEN_LEDGER: ledger } });
  authFile = fx.authFile;
  await fx.account.startLogin();
  await until(async () => (await fx.account.status()).state === 'signed_in');
  // The other Codex's first rotation: Codex here retries on it and is refused again.
  writeNewerAuth(fx.authFile, second);
  const result = await fx.account.refreshIfDue({ force: true });
  assert.equal(raced, true, 'the newer file landed before the removal');
  assert.equal(fs.existsSync(fx.authFile), true, 'the newer sign-in is kept');
  assert.equal(fakeRefreshTokenOf(fx.authFile), newest);
  assert.deepEqual(fx.signedOut, [], 'no sign-out');
  assert.equal(result.state, 'signed_in');
  assert.equal(result.code, CODEX_PLAN_CODES.refreshUnreachable);
  assert.deepEqual(fs.readdirSync(fx.home).filter((name) => name.startsWith('auth.json.')), [], 'nothing left aside');
  const refreshes = readCalls(fx.callLog).filter((call) => call.method === 'account/read' && call.params?.refreshToken === true).length;
  assert.equal(refreshes, 2, 'refused, retried on the changed file, refused again');
  await fx.account.stop();
});

test('refresh: a spent token on an unchanged auth.json ends the sign-in', posixOnly, async (t) => {
  const data = tempDir();
  const ledger = path.join(data, 'spent-tokens.json');
  fs.writeFileSync(ledger, JSON.stringify([FAKE_CODEX_REFRESH_TOKEN]));
  const fx = accountFixture(t, { dataDir: data, fake: { FAKE_CODEX_REFRESH: 'rotate', FAKE_CODEX_TOKEN_LEDGER: ledger } });
  await fx.account.startLogin();
  await until(async () => (await fx.account.status()).state === 'signed_in');
  const result = await fx.account.refreshIfDue({ force: true });
  assert.equal(result.code, CODEX_PLAN_CODES.refreshFailed);
  assert.equal(result.state, 'signed_out');
  assert.equal(fs.existsSync(fx.authFile), false);
  assert.deepEqual(fx.signedOut.map((info) => info.reason), ['refresh_failed']);
  assert.deepEqual(fs.readdirSync(fx.home).filter((name) => name.startsWith('auth.json.')), [], 'nothing left aside');
});

test('refresh: the proactive refresh waits while a Codex chat runs; the next check does it', posixOnly, async (t) => {
  let running = true;
  const fx = accountFixture(t, { workersRunning: () => running, refreshAfterMs: 0 });
  await fx.account.startLogin();
  await until(async () => (await fx.account.status()).state === 'signed_in');
  const refreshes = () => readCalls(fx.callLog).filter((call) => call.method === 'account/read' && call.params?.refreshToken === true).length;
  assert.deepEqual(await fx.account.refreshIfDue(), { ok: true, refreshed: false, deferred: true, state: 'signed_in' });
  assert.equal(refreshes(), 0);
  running = false;
  assert.equal((await fx.account.refreshIfDue()).refreshed, true);
  assert.equal(refreshes(), 1);
});

test('refresh: a running plan turn stops deferring once auth.json is 7 days old; the refresh runs anyway', posixOnly, async (t) => {
  let later = 0;
  const fx = accountFixture(t, { workersRunning: () => true, now: () => Date.now() + later });
  await fx.account.startLogin();
  await until(async () => (await fx.account.status()).state === 'signed_in');
  const refreshes = () => readCalls(fx.callLog).filter((call) => call.method === 'account/read' && call.params?.refreshToken === true).length;
  later = 6 * 24 * 60 * 60_000;
  assert.equal((await fx.account.refreshIfDue()).deferred, true, 'six days old: the turn may refresh it');
  assert.equal(refreshes(), 0);
  later = 7 * 24 * 60 * 60_000 + 60_000;
  const result = await fx.account.refreshIfDue();
  assert.equal(result.deferred, undefined);
  assert.equal(result.refreshed, true);
  assert.equal(refreshes(), 1);
  assert.ok(fx.account.lastRefreshOkAt > 0, 'the worked refresh is remembered');
});

test('a refresh error ends the sign-in only when ChatGPT refused it; TLS and transport words never do', () => {
  for (const text of [
    'failed to refresh token: error sending request: invalid peer certificate: Expired',
    'failed to refresh token: certificate has expired',
    'failed to refresh token: error sending request: connection refused',
    'tls handshake eof',
  ]) assert.equal(isPermanentRefreshFailure(text), false, text);
  for (const text of [
    'failed to refresh token: refresh token was revoked (401 Unauthorized)',
    'refresh_token_expired',
    'invalid_grant',
    'Your refresh token has already been used (reused)',
  ]) assert.equal(isPermanentRefreshFailure(text), true, text);
  assert.equal(isPermanentRefreshFailure('the session expired'), false, 'a bare "expired" is no refusal');
});

test('the browser variant answers ChatGPT\'s link; a failed sign-in ends signed out with a scrubbed reason', posixOnly, async (t) => {
  const fx = accountFixture(t, { fake: { FAKE_CODEX_LOGIN: 'fail' } });
  const started = await fx.account.startLogin({ variant: 'browser' });
  assert.equal(started.ok, true);
  assert.match(started.authUrl, /^https:\/\/auth\.openai\.com\//);
  assert.equal(started.userCode, undefined);
  const failed = await until(async () => { const s = await fx.account.status(); return s.state === 'signed_out' ? s : null; });
  assert.equal(failed.code, CODEX_PLAN_CODES.loginFailed);
  assert.ok(!failed.message.includes(FAKE_CODEX_JWT));
  assert.equal(fs.existsSync(fx.authFile), false);
  assert.equal((await fx.account.startLogin({ variant: 'other' })).ok, false);
});

test('cancel: the waiting sign-in is cancelled in Codex; an expired one is cancelled by itself', posixOnly, async (t) => {
  const fx = accountFixture(t, { fake: { FAKE_CODEX_LOGIN: 'wait' }, loginTtlMs: 300 });
  const started = await fx.account.startLogin();
  assert.equal((await fx.account.cancelLogin('login-other')).code, CODEX_PLAN_CODES.noLogin);
  const cancelled = await fx.account.cancelLogin(started.loginId);
  assert.deepEqual(cancelled, { ok: true, status: 'canceled' });
  assert.deepEqual(await fx.account.status(), { state: 'signed_out' });
  assert.deepEqual(readCalls(fx.callLog).filter((call) => call.method === 'account/login/cancel').map((call) => call.params), [{ loginId: started.loginId }]);
  // A new start cancels nothing that is not there, and expires after its TTL.
  const second = await fx.account.startLogin();
  assert.notEqual(second.loginId, started.loginId);
  await sleep(400);
  const expired = await fx.account.status();
  assert.equal(expired.state, 'signed_out');
  assert.equal(expired.code, CODEX_PLAN_CODES.loginExpired);
  assert.equal(readCalls(fx.callLog).filter((call) => call.method === 'account/login/cancel').length, 2);
  assert.ok(!fx.lines.join('\n').includes(FAKE_CODEX_USER_CODE));
});

test('sign-out: account/logout, auth.json gone, the host stopped, plan chats told', posixOnly, async (t) => {
  const fx = accountFixture(t);
  await fx.account.startLogin();
  await until(() => fs.existsSync(fx.authFile));
  await until(async () => (await fx.account.status()).state === 'signed_in');
  const out = await fx.account.signOut();
  assert.deepEqual(out, { ok: true, revoked: true, state: 'signed_out' });
  assert.equal(fs.existsSync(fx.authFile), false);
  assert.equal(fx.account.hostRunning, false);
  assert.deepEqual(fx.signedOut, [{ reason: 'sign_out', code: CODEX_PLAN_CODES.signedOut }]);
  assert.ok(readCalls(fx.callLog).some((call) => call.method === 'account/logout'));
  assert.deepEqual(await fx.account.status(), { state: 'signed_out' });
  // Without a working Codex the file still goes (not revoked).
  const broken = accountFixture(t, { resolveLaunch: () => ({ ok: false, code: 'openai-codex.sdk_missing', message: 'not installed' }) });
  ensureCodexPlanHome(broken.data);
  fs.writeFileSync(broken.authFile, '{}', { mode: 0o600 });
  assert.deepEqual(await broken.account.signOut(), { ok: true, revoked: false, state: 'signed_out' });
  assert.equal(fs.existsSync(broken.authFile), false);
});

test('refresh: due after 5 days; a revoked token ends signed out once, with no retry and no key', posixOnly, async (t) => {
  const fx = accountFixture(t, { fake: { FAKE_CODEX_REFRESH: 'revoked', FAKE_CODEX_LEAK: '1' } });
  await fx.account.startLogin();
  await until(async () => (await fx.account.status()).state === 'signed_in');
  assert.deepEqual(await fx.account.refreshIfDue(), { ok: true, refreshed: false, due: false, state: 'signed_in' }, 'a fresh file is not due');
  // The file aged before this Codex read it (a new mtime while it runs would be another file).
  await fx.account.stop();
  const old = (Date.now() - 6 * 24 * 60 * 60_000) / 1000;
  fs.utimesSync(fx.authFile, old, old);
  const failed = await fx.account.refreshIfDue();
  assert.equal(failed.ok, false);
  assert.equal(failed.code, CODEX_PLAN_CODES.refreshFailed);
  assert.equal(failed.state, 'signed_out');
  assert.equal(fs.existsSync(fx.authFile), false, 'a clean signed-out state');
  assert.equal(fx.account.hostRunning, false);
  assert.deepEqual(fx.signedOut, [{ reason: 'refresh_failed', code: CODEX_PLAN_CODES.refreshFailed }]);
  const status = await fx.account.status();
  assert.equal(status.state, 'signed_out');
  assert.equal(status.code, CODEX_PLAN_CODES.refreshFailed);
  // No loop: the next run finds no file and asks Codex nothing.
  const before = readCalls(fx.callLog).length;
  assert.deepEqual(await fx.account.refreshIfDue({ force: true }), { ok: true, refreshed: false, state: 'signed_out' });
  assert.equal(readCalls(fx.callLog).length, before);
  // No fallback to the key: no API-key login, and Codex never had the key.
  const calls = readCalls(fx.callLog);
  assert.equal(calls.filter((call) => call.method === 'account/read' && call.params?.refreshToken === true).length, 1);
  assert.ok(!calls.some((call) => call.method === 'account/login/start' && call.params?.type !== 'chatgptDeviceCode'));
  for (const launch of fx.launches) assert.equal(launch.env.OPENAI_API_KEY, undefined);
  assertNoSecrets(fx.lines.join('\n'), 'relay log after the refresh');
});

test('refresh: an unreachable ChatGPT keeps the sign-in; a refresh that works or an account that is gone', posixOnly, async (t) => {
  const network = accountFixture(t, { fake: { FAKE_CODEX_REFRESH: 'network' } });
  await network.account.startLogin();
  await until(async () => (await network.account.status()).state === 'signed_in');
  const kept = await network.account.refreshIfDue({ force: true });
  assert.equal(kept.code, CODEX_PLAN_CODES.refreshUnreachable);
  assert.equal(kept.state, 'signed_in');
  assert.equal(fs.existsSync(network.authFile), true);
  assert.deepEqual(network.signedOut, []);

  const ok = accountFixture(t);
  await ok.account.startLogin();
  await until(async () => (await ok.account.status()).state === 'signed_in');
  assert.deepEqual(await ok.account.refreshIfDue({ force: true }), { ok: true, refreshed: true, state: 'signed_in' });
  assert.equal(modeOf(ok.authFile), 0o600);
  const limits = await ok.account.readRateLimits();
  assert.equal(limits.ok, true);
  assert.equal(limits.rateLimits.primary.windowDurationMins, 300);
  assert.deepEqual(readCalls(ok.callLog).find((call) => call.method === 'account/rateLimits/read').params, { excludeResetCreditDetails: true });
  // The plan's models (S3): every page, the hidden one left out, with their efforts.
  const listed = await ok.account.listModels();
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.models.map((model) => model.id), ['fake-plan-model', 'fake-plan-mini']);
  assert.deepEqual(listed.models[0], { id: 'fake-plan-model', label: 'Fake Plan', efforts: ['low', 'medium'], defaultEffort: 'medium', isDefault: true });
  assert.equal(readCalls(ok.callLog).filter((call) => call.method === 'model/list').length, 2);

  const gone = accountFixture(t, { fake: { FAKE_CODEX_REFRESH: 'gone' } });
  await gone.account.startLogin();
  await until(async () => (await gone.account.status()).state === 'signed_in');
  assert.equal((await gone.account.refreshIfDue({ force: true })).code, CODEX_PLAN_CODES.refreshFailed);
  assert.equal(fs.existsSync(gone.authFile), false);
  assert.equal((await gone.account.readRateLimits()).code, CODEX_PLAN_CODES.signedOut);
});

test('the host stops after its idle time, never while a sign-in waits', posixOnly, async (t) => {
  const fx = accountFixture(t, { fake: { FAKE_CODEX_LOGIN: 'wait' }, idleMs: 80 });
  await fx.account.startLogin();
  await sleep(250);
  assert.equal(fx.account.hostRunning, true, 'a waiting sign-in keeps its host');
  await fx.account.cancelLogin();
  await until(() => !fx.account.hostRunning);
});

test('~/.codex is never read, written or copied (a fake HOME holding one)', posixOnly, async (t) => {
  const data = tempDir();
  const fakeHome = path.join(data, 'fake-home');
  const userCodex = path.join(fakeHome, '.codex');
  fs.mkdirSync(userCodex, { recursive: true });
  const userAuth = path.join(userCodex, 'auth.json');
  fs.writeFileSync(userAuth, '{"note":"the user\'s own Codex sign-in, made up"}', { mode: 0o600 });
  const past = (Date.now() - 3600_000) / 1000;
  fs.utimesSync(userAuth, past, past);
  fs.utimesSync(userCodex, past, past);
  const before = { auth: fs.statSync(userAuth), dir: fs.statSync(userCodex), list: fs.readdirSync(userCodex) };
  const fx = accountFixture(t, { env: { HOME: fakeHome, CODEX_HOME: userCodex } });
  await fx.account.startLogin();
  await until(async () => (await fx.account.status()).state === 'signed_in');
  await fx.account.refreshIfDue({ force: true });
  await fx.account.signOut();
  for (const launch of fx.launches) {
    assert.equal(launch.env.CODEX_HOME, fx.home, 'the relay\'s CODEX_HOME is never passed on');
    assert.ok(!launch.configPath.startsWith(fakeHome));
  }
  const after = { auth: fs.statSync(userAuth), dir: fs.statSync(userCodex), list: fs.readdirSync(userCodex) };
  assert.deepEqual(after.list, before.list);
  assert.equal(after.auth.mtimeMs, before.auth.mtimeMs);
  assert.equal(after.auth.atimeMs, before.auth.atimeMs, 'not even read');
  assert.equal(after.dir.mtimeMs, before.dir.mtimeMs);
  assert.ok(!fx.lines.join('\n').includes(userCodex));
});

test('no source file of the relay\'s Codex side names ~/.codex', () => {
  for (const name of fs.readdirSync(here)) {
    if (!name.endsWith('.mjs') || name.endsWith('.test.mjs')) continue;
    const code = fs.readFileSync(path.join(here, name), 'utf8').split('\n').filter((line) => !/^\s*(\/\/|\*)/.test(line)).join('\n');
    assert.doesNotMatch(code, /['"`][^'"`]*\.codex\b/, name);
    assert.doesNotMatch(code, /homedir\(\)/, name);
  }
});

// ------------------------------------------------------------------- scrub --

const SECRET_LINES = Object.freeze([
  `id_token ${FAKE_CODEX_JWT}`,
  `{"tokens":{"access_token":"${FAKE_CODEX_JWT}","refresh_token":"${FAKE_CODEX_REFRESH_TOKEN}"}}`,
  `refresh with ${FAKE_CODEX_REFRESH_TOKEN} failed`,
  `{\\"refresh_token\\":\\"${FAKE_CODEX_REFRESH_TOKEN}\\"}`,
  `Authorization: Bearer ${FAKE_CODEX_JWT}`,
]);
const RAW_SECRETS = [FAKE_CODEX_JWT, FAKE_CODEX_REFRESH_TOKEN, FAKE_CODEX_REFRESH_TOKEN.slice(3)];

function leaks(scrub) {
  const found = [];
  for (const line of SECRET_LINES) {
    const out = scrub(line);
    for (const secret of RAW_SECRETS) if (out.includes(secret)) found.push(`${secret.slice(0, 10)}… in ${line.slice(0, 24)}`);
  }
  return found;
}

test('the account scrub: JWTs, refresh tokens, token fields, the user code and links; mutant: no scrub leaks', () => {
  assert.deepEqual(leaks((text) => scrubCodexAccountText(text)), []);
  assert.ok(leaks((text) => text).length >= SECRET_LINES.length, 'the check finds a scrub that does nothing');
  const out = scrubCodexAccountText(`enter ${FAKE_CODEX_USER_CODE} at ${FAKE_CODEX_VERIFICATION_URL}`, { userCode: FAKE_CODEX_USER_CODE });
  assert.equal(out, 'enter [redacted] at [link removed]');
  // Before the pending code is known: the device-code shape alone.
  assert.equal(scrubCodexAccountText('enter WXYZ-K7Q2M at the page'), 'enter [redacted] at the page');
  assert.equal(scrubCodexAccountText('enter ABCD-EFGHI now'), 'enter [redacted] now');
  assert.equal(scrubCodexAccountText('utf-8 and ISO-8601 stay'), 'utf-8 and ISO-8601 stay');
  assert.equal(codexPlanName('plus'), 'Plus');
  assert.equal(codexPlanName('unknown'), '');
  assert.equal(codexPlanName('edu_plus'), 'Edu Plus');
  assert.equal(codexPlanName('ent26'), 'Enterprise');
});

test('read_task_output and read_worker_log scrub the Codex shapes; mutant: without the refresh-token rule one leaks', async () => {
  const { plainTail, createReadWorkerLog } = await import('../services/remote-relay-worker-log.mjs');
  const model = SECRET_LINES.map((text) => ({ text, count: 1 }));
  const taskTail = plainTail(model, 50).tail.join('\n');
  for (const secret of RAW_SECRETS) assert.ok(!taskTail.includes(secret), `read_task_output: ${secret.slice(0, 10)}…`);
  const readWorkerLog = createReadWorkerLog({
    call: async () => ({ kind: 'file', lines: model, path: '/data/logs/worker.log', size: 100, mtime: Date.now() }),
    sessionPath: (id, suffix) => `/api/conversation/${id}${suffix}`,
    refuse: (status, code, message) => Object.assign(new Error(message), { status, code }),
  });
  const answer = await readWorkerLog({ relay: { local: true, name: 'this' }, conversationId: 'conv-1' }, { lines: 50 });
  const workerTail = answer.tail.join('\n');
  for (const secret of RAW_SECRETS) assert.ok(!workerTail.includes(secret), `read_worker_log: ${secret.slice(0, 10)}…`);
  // The mutant: the shared scrub without its rt_ rule, loaded from a copy.
  const source = fs.readFileSync(path.resolve(here, '..', '..', 'shared', 'task-output-text.mjs'), 'utf8');
  const rule = /^\s*\[\/\\b\(rt_\).*$/m;
  assert.match(source, rule, 'the rule is where the mutant expects it');
  const dir = tempDir();
  const mutantFile = path.join(dir, 'task-output-text-mutant.mjs');
  fs.writeFileSync(mutantFile, source.replace(rule, ''));
  const mutant = await import(`file://${mutantFile}`);
  assert.ok(mutant.scrubTaskOutput(`refresh with ${FAKE_CODEX_REFRESH_TOKEN} failed`).includes(FAKE_CODEX_REFRESH_TOKEN), 'the mutant leaks the bare refresh token');
});

test('a Codex install refusal reads in the Codex tab\'s words: Codex, installed in Settings → Providers → Codex', () => {
  const data = tempDir();
  const missing = 'The Codex engine is not installed; install it in Settings → Providers → OpenAI API';
  const refused = resolveCodexPlanLaunch({ dataDir: data, storeDir: null, env: {}, resolveBinary: () => ({ ok: false, code: 'openai-codex.sdk_missing', message: missing }) });
  assert.equal(refused.code, 'openai-codex.sdk_missing');
  assert.equal(refused.message, 'Codex is not installed; install it in Settings → Providers → Codex');
  assert.equal(inCodexPlanWords('the Codex install is not the pinned build (x); reinstall the Codex engine in Settings → Providers → OpenAI API'),
    'the Codex install is not the pinned build (x); reinstall Codex in Settings → Providers → Codex');
  assert.equal(inCodexPlanWords(undefined), '');
});
