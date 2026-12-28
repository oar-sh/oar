// The Codex host side: the per-chat home, the config OAR writes, the
// environment and the launch.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  codexForeignConfigPaths, codexHomeFor, ensureCodexHome, findForeignCodexConfig, isCodexPrivatePath, removeCodexHome,
} from './codex-paths.mjs';
import {
  CODEX_AUTO_COMPACT_CAP, CODEX_FEATURES_OFF, CODEX_TAP_TOKEN_CONFIG_KEY, CODEX_TAP_TOKEN_ENV,
  buildCodexConfig, codexConfigToml, codexThreadConfig, tomlString, toToml,
} from './codex-config.mjs';
import { buildCodexEnv } from './codex-env.mjs';
import { CODEX_APP_SERVER_ARGS, codexLaunchSpawn, resolveCodexLaunch, startupConfigProblem } from './codex-launch.mjs';
import { OPENAI_CODEX_CODES } from '../../shared/openai-codex.mjs';

const posixOnly = { skip: process.platform === 'win32' ? 'POSIX modes' : false };
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'oar-codex-host-'));
const TOKEN = 'tap-token-0123456789abcdefghijklmnopqrstuv';

test('one Codex home per conversation under the data dir, 0700, and state copies skip it', posixOnly, () => {
  const data = tempDir();
  const home = ensureCodexHome(data, 'conv-1');
  assert.equal(home, path.join(data, 'openai-codex', 'home', 'conv-1'));
  for (const dir of [path.join(data, 'openai-codex'), path.join(data, 'openai-codex', 'home'), home]) {
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700, dir);
  }
  // An existing, too open home is tightened again.
  fs.chmodSync(home, 0o755);
  ensureCodexHome(data, 'conv-1');
  assert.equal(fs.statSync(home).mode & 0o777, 0o700);
  assert.notEqual(ensureCodexHome(data, 'conv-2'), home, 'two chats never share a home');
  for (const bad of ['', '../x', 'a/b', '.', '..', 'a\\b', '-x', 'x'.repeat(129)]) assert.throws(() => codexHomeFor(data, bad), /bad conversation id/, bad);
  assert.throws(() => codexHomeFor('relative', 'conv-1'), /absolute/);
  assert.equal(isCodexPrivatePath(home), true);
  assert.equal(isCodexPrivatePath(path.join(home, 'sessions', 'x.jsonl')), true);
  assert.equal(isCodexPrivatePath(path.join(data, 'openai-codex')), false);
  assert.equal(isCodexPrivatePath(path.join(data, 'gemini-plan', 'home')), false);
  assert.equal(removeCodexHome(data, 'conv-1'), true);
  assert.equal(fs.existsSync(home), false);
  assert.equal(removeCodexHome(data, 'conv-1'), false);
});

test('Windows: the homes folder and the home get the relay user\'s owner-only ACL', () => {
  const calls = [];
  const fsImpl = { mkdirSync: () => {}, chmodSync: () => { throw new Error('no chmod on Windows'); } };
  const data = path.resolve('/data');
  ensureCodexHome(data, 'conv-1', { fsImpl, platform: 'win32', env: { USERNAME: 'dev' }, runAcl: (args) => calls.push(args) });
  assert.deepEqual(calls.map((args) => args.slice(1)), [['/inheritance:r', '/grant:r', 'dev:(OI)(CI)F'], ['/inheritance:r', '/grant:r', 'dev:(OI)(CI)F']]);
  assert.match(calls[1][0], /conv-1$/);
  assert.throws(() => ensureCodexHome(data, 'conv-1', { fsImpl, platform: 'win32', env: {}, runAcl: () => {} }), /USERNAME/);
});

test('a system-wide or managed Codex config is found; the chat\'s own config.toml is not foreign', () => {
  assert.deepEqual(codexForeignConfigPaths({ platform: 'linux' }), ['/etc/codex/config.toml', '/etc/codex/requirements.toml', '/etc/codex/managed_config.toml']);
  assert.deepEqual(codexForeignConfigPaths({ platform: 'win32', env: { ProgramData: 'D:\\PD' } }),
    ['D:\\PD\\OpenAI\\Codex\\config.toml', 'D:\\PD\\OpenAI\\Codex\\requirements.toml', 'D:\\PD\\OpenAI\\Codex\\managed_config.toml']);
  const present = new Set(['/etc/codex/requirements.toml']);
  const fsImpl = { existsSync: (file) => present.has(file) };
  assert.equal(findForeignCodexConfig({ platform: 'linux', fsImpl }), '/etc/codex/requirements.toml');
  present.clear();
  present.add('/h/config.toml');
  assert.equal(findForeignCodexConfig({ home: '/h', platform: 'linux', fsImpl }), '');
  present.add(path.join('/h', 'managed_config.toml'));
  assert.equal(findForeignCodexConfig({ home: '/h', platform: 'linux', fsImpl }), path.join('/h', 'managed_config.toml'));
});

test('TOML strings escape quotes, backslashes and control characters; a Windows data dir with spaces survives', () => {
  assert.equal(tomlString('C:\\Users\\dev\\OAR data\\'), '"C:\\\\Users\\\\dev\\\\OAR data\\\\"');
  assert.equal(tomlString('a"b\nc\td\u0001é'), '"a\\"b\\nc\\td\\u0001é"');
  assert.equal(toToml({ a: 1, b: { 'c d': { e: 'x' }, f: [true, 'y'] } }), 'a = 1\n\n[b]\nf = [true, "y"]\n\n[b."c d"]\ne = "x"\n');
  assert.throws(() => toToml({ a: Number.NaN }), /finite/);
  assert.throws(() => toToml({ a: null }), /no TOML form/);
});

test('the config: the tap is the only provider, every 6b hardening switch is set, no token in the file', () => {
  const config = buildCodexConfig({ tapPort: 4321 });
  assert.equal(config.model_provider, 'oar');
  assert.deepEqual(config.model_providers.oar, {
    name: 'OAR',
    base_url: 'http://127.0.0.1:4321/v1',
    wire_api: 'responses',
    requires_openai_auth: false,
    supports_websockets: false,
    request_max_retries: 2,
    stream_max_retries: 2,
    capabilities: { remote_compaction: 'v2' },
  });
  // 6b condition 3, one by one.
  assert.equal(config.cli_auth_credentials_store, 'ephemeral');
  assert.equal(config.mcp_oauth_credentials_store, 'file');
  assert.deepEqual(config.analytics, { enabled: false });
  assert.deepEqual(config.feedback, { enabled: false });
  assert.equal(config.check_for_update_on_startup, false);
  assert.equal(config.approvals_reviewer, 'user', 'approvals are never routed to Codex\'s own reviewer');
  assert.deepEqual(config.otel, { exporter: 'none', trace_exporter: 'none', metrics_exporter: 'none', log_user_prompt: false });
  assert.deepEqual(config.history, { persistence: 'none' });
  for (const name of ['plugins', 'apps', 'image_generation', 'guardian_approval', 'in_app_updates', 'daemon_updates', 'unbounded_connection_retries', 'in_app_voice']) {
    assert.equal(config.features[name], false, `features.${name}`);
  }
  assert.equal(Object.values(config.features).every((value) => value === false), true);
  assert.deepEqual(Object.keys(config.features), [...CODEX_FEATURES_OFF]);
  assert.deepEqual(config.shell_environment_policy, {
    inherit: 'core', ignore_default_excludes: false, exclude: ['OAR_*', 'OPENAI_*', 'CODEX_*', 'GIT_CONFIG_*', 'GIT_EXTERNAL_DIFF'],
    set: {
      GIT_CONFIG_COUNT: '4', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: '', GIT_CONFIG_KEY_1: 'diff.external', GIT_CONFIG_VALUE_1: '',
      GIT_CONFIG_KEY_2: 'core.pager', GIT_CONFIG_VALUE_2: 'cat', GIT_CONFIG_KEY_3: 'log.showSignature', GIT_CONFIG_VALUE_3: 'false',
    },
  });
  assert.equal(config.web_search, 'disabled');
  assert.deepEqual(config.agents, { enabled: false });
  assert.equal(config.model_auto_compact_token_limit, CODEX_AUTO_COMPACT_CAP);
  const text = codexConfigToml({ tapPort: 4321 });
  assert.doesNotMatch(text, /env_key|bearer|OAR_CODEX_TAP_TOKEN/i, 'the tap token is not in the file');
  assert.doesNotMatch(text, /windows|sandbox/i, 'windows.sandbox is never set');
  assert.match(text, /^\[model_providers\.oar\]$/m);
  assert.match(text, /^check_for_update_on_startup = false$/m);
  assert.match(text, /^approvals_reviewer = "user"$/m);
  assert.match(text, /^\[analytics\]\nenabled = false$/m);
  assert.match(text, /^\[feedback\]\nenabled = false$/m);
});

test('the config follows the session: web search, sub-agents, the compact window below 272K, the env fallback', () => {
  const on = buildCodexConfig({ tapPort: 1, webSearch: true, subagents: true, autoCompactTokens: 150_000, model: 'gpt-x' });
  assert.equal(on.web_search, 'live');
  assert.deepEqual(on.agents, { enabled: true });
  assert.equal(on.model_auto_compact_token_limit, 150_000);
  assert.equal(on.model, 'gpt-x');
  assert.equal(buildCodexConfig({ tapPort: 1, autoCompactTokens: 1_000_000 }).model_auto_compact_token_limit, CODEX_AUTO_COMPACT_CAP);
  assert.ok(CODEX_AUTO_COMPACT_CAP < 272_000);
  assert.equal(buildCodexConfig({ tapPort: 1, tokenVia: 'env' }).model_providers.oar.env_key, CODEX_TAP_TOKEN_ENV);
  for (const port of [0, 70000, 'x', undefined]) assert.throws(() => buildCodexConfig({ tapPort: port }), /tap port/);
  assert.deepEqual(codexThreadConfig({ tapToken: TOKEN }), { [CODEX_TAP_TOKEN_CONFIG_KEY]: TOKEN });
  assert.equal(CODEX_TAP_TOKEN_CONFIG_KEY, 'model_providers.oar.experimental_bearer_token');
  assert.throws(() => codexThreadConfig({ tapToken: 'short' }), /tap token/);
});

test('the env is an allow-list: no key, token or OAR credential reaches Codex', () => {
  const relay = {
    PATH: '/usr/bin', HOME: '/home/dev', LANG: 'C.UTF-8', SSH_AUTH_SOCK: '/run/ssh', HTTPS_PROXY: 'http://proxy.example.com:3128',
    OPENAI_API_KEY: 'sk-fake-key', OPENAI_BASE_URL: 'https://evil.example.com', CODEX_API_KEY: 'x', CODEX_HOME: '/home/dev/.codex',
    CODEX_ACCESS_TOKEN: 'y', OAR_AGENT_TOKEN: 'z', OAR_WORKER_SECRET: 'w', AZURE_OPENAI_API_KEY: 'a', ANTHROPIC_API_KEY: 'b',
    AWS_SECRET_ACCESS_KEY: 'c', GITHUB_TOKEN: 'd', RUST_LOG: 'trace', NODE_OPTIONS: '--inspect',
  };
  const env = buildCodexEnv(relay, { codexHome: '/data/openai-codex/home/conv-1', platform: 'linux' });
  assert.deepEqual(env, {
    PATH: '/usr/bin', HOME: '/home/dev', LANG: 'C.UTF-8', SSH_AUTH_SOCK: '/run/ssh', HTTPS_PROXY: 'http://proxy.example.com:3128',
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
    CODEX_HOME: '/data/openai-codex/home/conv-1',
  });
  assert.equal(buildCodexEnv(relay, { codexHome: '/h', tapToken: TOKEN, platform: 'linux' })[CODEX_TAP_TOKEN_ENV], TOKEN, 'only the env fallback carries the token');
  // Windows: names are case-blind, the profile folders stay the user's.
  const win = buildCodexEnv({ Path: 'C:\\Windows', USERPROFILE: 'C:\\Users\\dev', openai_api_key: 'sk-x', SystemRoot: 'C:\\Windows' }, { codexHome: 'C:\\d\\h', platform: 'win32' });
  assert.deepEqual(win, { Path: 'C:\\Windows', USERPROFILE: 'C:\\Users\\dev', SystemRoot: 'C:\\Windows', CODEX_HOME: 'C:\\d\\h' });
  assert.throws(() => buildCodexEnv(relay, {}), /CODEX_HOME/);
});

test('a proxy never sees the tap: with any proxy variable, NO_PROXY and no_proxy add loopback to what was there', () => {
  const home = { codexHome: '/h', platform: 'linux' };
  assert.deepEqual(buildCodexEnv({ PATH: '/usr/bin' }, home), { PATH: '/usr/bin', CODEX_HOME: '/h' }, 'no proxy, no NO_PROXY');
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    const env = buildCodexEnv({ [name]: 'http://proxy.example.com:3128' }, home);
    assert.equal(env.NO_PROXY, '127.0.0.1,localhost', name);
    assert.equal(env.no_proxy, '127.0.0.1,localhost', name);
  }
  const kept = buildCodexEnv({ https_proxy: 'http://proxy.example.com:3128', NO_PROXY: 'corp.example.com, localhost', no_proxy: '.example.org' }, home);
  assert.equal(kept.NO_PROXY, 'corp.example.com,localhost,.example.org,127.0.0.1');
  assert.equal(kept.no_proxy, kept.NO_PROXY);
  assert.equal(buildCodexEnv({ HTTPS_PROXY: '' }, home).NO_PROXY, undefined, 'an empty proxy variable is no proxy');
  // Windows: one name (case-blind there), the existing one when set.
  const win = buildCodexEnv({ HTTPS_PROXY: 'http://proxy.example.com:3128', No_Proxy: 'corp.example.com' }, { codexHome: 'C:\\h', platform: 'win32' });
  assert.equal(win.No_Proxy, 'corp.example.com,127.0.0.1,localhost');
  assert.deepEqual(Object.keys(win).filter((name) => name.toUpperCase() === 'NO_PROXY'), ['No_Proxy']);
  assert.equal(buildCodexEnv({ HTTP_PROXY: 'http://proxy.example.com:3128' }, { codexHome: 'C:\\h', platform: 'win32' }).NO_PROXY, '127.0.0.1,localhost');
});

test('the launch: verified binary, owner-only config, strict app-server on stdio, nothing else spawned', posixOnly, () => {
  const data = tempDir();
  const binary = { ok: true, command: '/store/codex/bin/codex', entry: { version: '0.174.0' }, platformKey: 'linux-x64' };
  const refused = resolveCodexLaunch({ dataDir: data, conversationId: 'c1', storeDir: null, tapPort: 1, resolveBinary: () => ({ ok: false, code: OPENAI_CODEX_CODES.sdkMissing, message: 'x' }) });
  assert.equal(refused.code, OPENAI_CODEX_CODES.sdkMissing);
  assert.equal(fs.existsSync(path.join(data, 'openai-codex')), false, 'no home is made for a refused launch');
  const noForeign = { existsSync: (file) => !String(file).startsWith('/etc/codex') && fs.existsSync(file) };
  const fsImpl = new Proxy(fs, { get: (target, name) => (name === 'existsSync' ? noForeign.existsSync : target[name]) });
  const launch = resolveCodexLaunch({
    dataDir: data, conversationId: 'c1', storeDir: '/store', tapPort: 4321, fsImpl,
    env: { PATH: '/usr/bin', HOME: '/home/dev', OPENAI_API_KEY: 'sk-fake' }, resolveBinary: () => binary,
  });
  assert.equal(launch.ok, true, launch.message);
  assert.deepEqual(launch.args, ['app-server', '--strict-config', '--listen', 'stdio://']);
  assert.deepEqual(CODEX_APP_SERVER_ARGS, launch.args);
  assert.deepEqual(launch.env, { PATH: '/usr/bin', HOME: '/home/dev', CODEX_HOME: path.join(data, 'openai-codex', 'home', 'c1') });
  assert.equal(fs.statSync(launch.configPath).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(launch.configPath, 'utf8'), /base_url = "http:\/\/127\.0\.0\.1:4321\/v1"/);
  assert.deepEqual(fs.readdirSync(launch.codexHome).sort(), ['config.toml', 'rules'], 'no temporary file left behind');
  assert.deepEqual(fs.readdirSync(path.join(launch.codexHome, 'rules')), ['oar.rules'], 'OAR\'s rules file alone, no temporary file');
  // A managed config in the home stops it.
  fs.writeFileSync(path.join(launch.codexHome, 'managed_config.toml'), '');
  const foreign = resolveCodexLaunch({ dataDir: data, conversationId: 'c1', storeDir: '/store', tapPort: 4321, fsImpl, resolveBinary: () => binary });
  assert.equal(foreign.code, OPENAI_CODEX_CODES.foreignConfig);
  // The spawn wrapper starts exactly the launch.
  const spawned = [];
  const spawn = codexLaunchSpawn(launch, (command, args, options) => { spawned.push({ command, args, options }); return {}; });
  spawn(launch.command, launch.args, { env: { OPENAI_API_KEY: 'sk-fake' } });
  assert.deepEqual(spawned[0].options.env, launch.env, 'the caller\'s env never replaces the launch\'s');
  assert.equal(spawned[0].options.shell, false);
  spawn(launch.command, ['app-server', '--strict-config', '--print-startup-config']);
  assert.throws(() => spawn('/usr/bin/codex', launch.args), /another command/);
  assert.throws(() => spawn(launch.command, ['exec', '--json']), /other arguments/);
  assert.throws(() => spawn(launch.command, [...launch.args, '-c', 'model_provider=openai']), /other arguments/);
});

test('the startup probe: a managed or cloud requirement, or a config Codex refuses, stops the start', () => {
  assert.equal(startupConfigProblem('{"appServerVersion":"0.174.0","configRequirements":{"supportsIndependentSpeedModes":true,"requirements":null}}\n'), null);
  assert.equal(startupConfigProblem('{"configRequirements":{"requirements":{"allowed_approval_policies":["never"]}}}').code, OPENAI_CODEX_CODES.foreignConfig);
  assert.match(startupConfigProblem('{"error":{"code":-32600,"message":"failed to load configuration: unknown configuration field `x`"}}\nError: startup configuration unavailable').message, /unknown configuration field/);
  assert.equal(startupConfigProblem('').code, OPENAI_CODEX_CODES.foreignConfig);
});

test('the dropped names: OPENAI_*, CODEX_*, OAR_*, Azure OpenAI and Anthropic never reach Codex, in any case; the pass lists\' names do', async () => {
  const { isDroppedCodexEnvName } = await import('./codex-env.mjs');
  for (const name of ['OPENAI_API_KEY', 'openai_base_url', 'CODEX_HOME', 'codex_access_token', 'OAR_AGENT_TOKEN', 'OAR_STEP_TOKEN', 'AZURE_OPENAI_KEY', 'ANTHROPIC_API_KEY']) {
    assert.equal(isDroppedCodexEnvName(name), true, name);
  }
  for (const name of ['PATH', 'HOME', 'HTTPS_PROXY', 'SSL_CERT_FILE', 'LANG', '']) assert.equal(isDroppedCodexEnvName(name), false, name || '(empty)');
});
