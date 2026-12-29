import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { MODEL_BRIDGE_PROVIDERS, OPENAI_API_PROVIDER_TYPE } from '../../shared/model-bridge-providers.mjs';
import { CODEX_PLAN_WORKER_KIND, OPENAI_CODEX_WORKER_ENV, OPENAI_CODEX_WORKER_KIND } from '../../shared/openai-codex.mjs';
import { mintAgentTokenWithKey } from '../../shared/relay-credentials.mjs';
import { CODEX_AUTH_FILE } from '../openai-codex/codex-account.mjs';
import { codexHomeFor, codexPlanHome, ensureCodexHome, ensureCodexPlanHome } from '../openai-codex/codex-paths.mjs';
import { copyCodexRollout } from '../openai-codex/codex-rollout-copy.mjs';
import { takeCodexWorkerEnv } from '../openai-codex-worker/codex-session-worker.mjs';
import { createCodexBillingSwitchService, registerCodexBillingSwitch } from './codex-billing-switch-service.mjs';
import { createSessionWorkerLaunchEnv } from './session-worker-launch-env.mjs';
import { workerSecretEnvVarsFor } from './session-worker-launch-service.mjs';

// What a worker launched by a billing switch is handed, in both directions:
// the real switch, the real rollout copy in a temp data folder and the real
// launch environment. The plan side never gets the key; the key side's home
// never gets the sign-in.

const PLAN = 'codex-plan';
const KEY = 'openai-codex';
const MODEL = 'gpt-6.2-sol';
const THREAD = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0002';
const FAKE_KEY = 'made-up-placeholder-not-a-key';
const FAKE_TOKEN = 'fake-chatgpt-token-for-launch-tests-only';
const ROLLOUT_NAME = `rollout-2026-10-25T12-00-00-${THREAD}.jsonl`;
const ROLLOUT_BODY = '{"invented":"rollout line"}\n';
const SIGNING_KEY = crypto.randomBytes(32);
const keys = MODEL_BRIDGE_PROVIDERS[OPENAI_API_PROVIDER_TYPE].settings;

function filesUnder(dir) {
  const out = [];
  const walk = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(dir, full).split(path.sep).join('/'));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
}

/** A chat on `provider` with a thread, its rollout in that mode's home, a signed-in plan home and a saved key. */
function setup(provider) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-codex-billing-launch-'));
  const planHome = ensureCodexPlanHome(dataDir);
  fs.writeFileSync(path.join(planHome, CODEX_AUTH_FILE), JSON.stringify({ tokens: { access_token: FAKE_TOKEN } }), { mode: 0o600 });
  fs.writeFileSync(path.join(planHome, 'config.toml'), 'model = "fake"\n', { mode: 0o600 });
  const keyHome = ensureCodexHome(dataDir, 'conv-1');
  const fromHome = provider === PLAN ? planHome : keyHome;
  const dated = path.join(fromHome, 'sessions', '2026', '10', '25');
  fs.mkdirSync(dated, { recursive: true });
  fs.writeFileSync(path.join(dated, ROLLOUT_NAME), ROLLOUT_BODY, { mode: 0o600 });

  const db = new Database(':memory:');
  applySchema(db);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  const at = new Date(Date.parse('2026-10-25T12:00:00.000Z')).toISOString();
  db.prepare(`INSERT INTO conversations (id, title, archived, created_at, updated_at) VALUES ('conv-1', 'Chat', 0, ?, ?)`).run(at, at);
  db.prepare(`
    INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, runtime_key, model, provider_type, provider_model, grok_native_session_id, created_at, last_used_at)
    VALUES ('rs-1', 'conv-1', 'conv-1', 'rs-1', ?, ?, ?, ?, ?, ?)
  `).run(MODEL, provider, MODEL, THREAD, at, at);

  const appSettings = { [keys.apiKey]: FAKE_KEY, [keys.enabled]: 'true' };
  const launchEnv = createSessionWorkerLaunchEnv({
    stmts,
    config: {},
    // The relay's own environment holds a host key and a stale worker key: neither may pass to the plan side.
    sessionWorkerLaunchEnv: { PATH: '/usr/bin', OPENAI_API_KEY: FAKE_KEY, [OPENAI_CODEX_WORKER_ENV.apiKey]: FAKE_KEY, CODEX_HOME: '/home/dev/elsewhere' },
    dataDir,
    getCursorProviderSettings: () => ({}),
    getDeepSeekProviderSettings: () => ({}),
    getClaudeApiProviderSettings: () => ({}),
    readGrokApiKey: () => '',
    getOpenAIProviderSettings: () => ({}),
    agentTokenForConversation: (id) => mintAgentTokenWithKey(SIGNING_KEY, { kind: 's', subject: id }),
    readToolsPolicy: () => '',
    mintStepToken: () => '',
    readAppSettingValue: (key) => appSettings[key] ?? null,
  });
  const launches = [];
  let service = null;
  service = registerCodexBillingSwitch(stmts, createCodexBillingSwitchService({
    db,
    stmts,
    getWorker: () => null,
    planReadiness: () => ({ enabled: true, availableModels: [MODEL] }),
    keyReadiness: () => ({ enabled: true, availableModels: [MODEL] }),
    getCapState: () => ({ reached: false }),
    copyRollout: (args) => copyCodexRollout({ ...args, dataDir }),
    stopWorker: async () => ({ ok: true }),
    // The launch as the relay builds it; the worker's answer follows what the test set.
    launchWorker: async (sid) => {
      const env = launchEnv.buildSessionWorkerLaunchEnvWithAgentToken(sid);
      launches.push(env);
      const taken = takeCodexWorkerEnv({ ...env });
      if (taken.billingResume) service.settleResumeCheck('conv-1', { ok: launches.resumeFails !== true, threadId: taken.billingResume, code: 'openai-codex.thread' });
      return { ok: true };
    },
    resumeTimeoutMs: 2000,
    logger: { log() {}, warn() {} },
  }));
  return { dataDir, planHome, keyHome, service, launches, launchEnv, db };
}

/** The plan side's launch: no key under any name, nothing of the tap, no secret file entry. */
function assertPlanLaunchHoldsNoKey(env) {
  assert.equal(env.COPILOT_WEB_RELAY_WORKER_KIND, CODEX_PLAN_WORKER_KIND);
  assert.equal(env[OPENAI_CODEX_WORKER_ENV.mode], 'plan');
  assert.equal(Object.hasOwn(env, OPENAI_CODEX_WORKER_ENV.apiKey), false, 'no MODEL_BRIDGE_API_KEY in a plan launch');
  assert.equal(Object.values(env).some((value) => String(value).includes(FAKE_KEY)), false, 'the key under no name');
  assert.equal(Object.keys(env).some((name) => /TAP/i.test(name)), false, 'no tap token');
  assert.equal(Object.hasOwn(env, OPENAI_CODEX_WORKER_ENV.baseUrl), false, 'no key endpoint');
  assert.equal(workerSecretEnvVarsFor(env).includes(OPENAI_CODEX_WORKER_ENV.apiKey), false, 'no key in the secret file');
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.CODEX_HOME, undefined);
  const taken = takeCodexWorkerEnv({ ...env });
  assert.equal(taken.plan, true);
  assert.equal(taken.apiKey, '');
}

/** The key side: the key in the launch, nothing of the sign-in in the launch or in the chat's home. */
function assertKeyLaunchHoldsNoSignIn(env, s) {
  assert.equal(env.COPILOT_WEB_RELAY_WORKER_KIND, OPENAI_CODEX_WORKER_KIND);
  assert.equal(env[OPENAI_CODEX_WORKER_ENV.apiKey], FAKE_KEY);
  assert.equal(Object.hasOwn(env, OPENAI_CODEX_WORKER_ENV.mode), false, 'not plan mode');
  assert.equal(Object.values(env).some((value) => String(value).includes(FAKE_TOKEN)), false, 'no ChatGPT token in a key launch');
  assert.equal(env.CODEX_HOME, undefined);
  assert.equal(codexHomeFor(s.dataDir, 'conv-1'), s.keyHome);
  assert.equal(fs.existsSync(path.join(s.keyHome, CODEX_AUTH_FILE)), false, 'a key-mode CODEX_HOME holds no auth.json');
  assert.deepEqual(filesUnder(s.keyHome), [`sessions/2026/10/25/${ROLLOUT_NAME}`], 'the chat\'s home holds the thread\'s rollout and nothing else');
  for (const file of filesUnder(s.keyHome)) {
    assert.equal(fs.readFileSync(path.join(s.keyHome, file), 'utf8').includes(FAKE_TOKEN), false, 'no token in a file of the key home');
  }
}

test('key → plan: the worker launched for the switch gets plan mode and the thread to resume, never the key', async () => {
  const s = setup(KEY);
  const result = await s.service.switchBilling({ conversationId: 'conv-1', to: PLAN, by: 'user' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(s.launches.length, 1);
  const env = s.launches[0];
  assertPlanLaunchHoldsNoKey(env);
  assert.equal(env[OPENAI_CODEX_WORKER_ENV.billingResume], THREAD);
  assert.equal(env[OPENAI_CODEX_WORKER_ENV.model], MODEL);
  // The check itself fails on a plan launch that is handed the key.
  assert.throws(() => assertPlanLaunchHoldsNoKey({ ...env, [OPENAI_CODEX_WORKER_ENV.apiKey]: FAKE_KEY }), /no MODEL_BRIDGE_API_KEY in a plan launch/);
  // The plan home got the thread's rollout, byte for byte, beside what it held.
  assert.equal(fs.readFileSync(path.join(s.planHome, 'sessions', '2026', '10', '25', ROLLOUT_NAME), 'utf8'), ROLLOUT_BODY);
  assert.deepEqual(filesUnder(s.planHome), [CODEX_AUTH_FILE, 'config.toml', `sessions/2026/10/25/${ROLLOUT_NAME}`].sort());
  assert.equal(codexPlanHome(s.dataDir), s.planHome);
  // The next launch of the chat, with no switch waiting: still keyless, and no thread to prove.
  const next = s.launchEnv.buildSessionWorkerLaunchEnvWithAgentToken('conv-1');
  assertPlanLaunchHoldsNoKey(next);
  assert.equal(Object.hasOwn(next, OPENAI_CODEX_WORKER_ENV.billingResume), false);
});

test('plan → key: the worker launched for the switch gets the key and the thread; its home holds the rollout and no auth.json', async () => {
  const s = setup(PLAN);
  const result = await s.service.switchBilling({ conversationId: 'conv-1', to: KEY, by: 'user' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(s.launches.length, 1);
  const env = s.launches[0];
  assertKeyLaunchHoldsNoSignIn(env, s);
  assert.equal(env[OPENAI_CODEX_WORKER_ENV.billingResume], THREAD);
  assert.equal(fs.readFileSync(path.join(s.keyHome, 'sessions', '2026', '10', '25', ROLLOUT_NAME), 'utf8'), ROLLOUT_BODY);
  // The plan home keeps its own files, the rollout included (the source is never touched).
  assert.deepEqual(filesUnder(s.planHome), [CODEX_AUTH_FILE, 'config.toml', `sessions/2026/10/25/${ROLLOUT_NAME}`].sort());
  const next = s.launchEnv.buildSessionWorkerLaunchEnvWithAgentToken('conv-1');
  assertKeyLaunchHoldsNoSignIn(next, s);
  assert.equal(Object.hasOwn(next, OPENAI_CODEX_WORKER_ENV.billingResume), false);
});

test('there and back: each launch is of its own mode only', async () => {
  const s = setup(PLAN);
  assert.equal((await s.service.switchBilling({ conversationId: 'conv-1', to: KEY, by: 'user' })).ok, true);
  assert.equal((await s.service.switchBilling({ conversationId: 'conv-1', to: PLAN, by: 'user' })).ok, true);
  assert.equal(s.launches.length, 2);
  assertKeyLaunchHoldsNoSignIn(s.launches[0], s);
  assertPlanLaunchHoldsNoKey(s.launches[1]);
});

test('a resume that fails: the launch after the way back is the old mode\'s, and the copy is gone', async () => {
  for (const [from, to] of [[PLAN, KEY], [KEY, PLAN]]) {
    const s = setup(from);
    s.launches.resumeFails = true;
    const result = await s.service.switchBilling({ conversationId: 'conv-1', to, by: 'user' });
    assert.equal(result.ok, false);
    assert.equal(s.db.prepare(`SELECT provider_type FROM runtime_sessions WHERE id = 'rs-1'`).get().provider_type, from);
    // The switch's launch in the new mode, then the old mode's again.
    assert.equal(s.launches.length, 2);
    const back = s.launches[1];
    assert.equal(Object.hasOwn(back, OPENAI_CODEX_WORKER_ENV.billingResume), false, 'no thread to prove on the way back');
    if (from === PLAN) {
      assertPlanLaunchHoldsNoKey(back);
      assert.deepEqual(filesUnder(s.keyHome), [], 'the copy in the key home is removed');
    } else {
      assert.equal(back[OPENAI_CODEX_WORKER_ENV.apiKey], FAKE_KEY);
      assert.equal(Object.hasOwn(back, OPENAI_CODEX_WORKER_ENV.mode), false);
      assert.deepEqual(filesUnder(s.planHome), [CODEX_AUTH_FILE, 'config.toml'], 'the copy in the plan home is removed');
    }
  }
});
