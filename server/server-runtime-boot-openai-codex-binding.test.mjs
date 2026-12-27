// An OpenAI API (Codex engine) chat at a real start: server-runtime.mjs starts as in
// the boot test (tests/helpers/runtime-boot.mjs), the openai-api key is saved
// and switched on (Codex runs on it), and a chat is made through the
// runtime's own bootstrap route. Its runtime session must be bound as
// 'openai-codex' (not folded into 'openai' or Copilot), its launch must reach
// the Codex worker descriptor (a stand-in here), a /compact stays in the same
// chat (Codex compacts natively), Settings → OpenAI answers the Codex state
// without the key, and a new openai-api (bridge) chat is refused while the
// Features flag openai_bridge_chats is off. The Codex SDK the gate asks for
// is a finished install written into the state root's store (marker and
// sizes only); the stand-in never runs it. POSIX only, as the boot test's
// launch.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import Database from 'better-sqlite3';

import { bootRuntime } from '../tests/helpers/runtime-boot.mjs';
import { modelBridgeCatalog } from '../shared/model-bridge-catalogs.mjs';
import { MODEL_BRIDGE_PROVIDERS, OPENAI_API_PROVIDER_TYPE } from '../shared/model-bridge-providers.mjs';
import { OPENAI_CODEX_PROVIDER_ID } from '../shared/openai-codex.mjs';
import { AGENT_SDK_MARKER, AGENT_SDK_STORE_FORMAT, agentSdkCheckedFiles, readAgentSdkPin } from './services/agent-sdk-paths.mjs';

// The stand-in for the Codex worker: it writes its kind and session (never
// a key), then waits to be stopped; after 30 s it ends by itself.
const FAKE_BRIDGE_WORKER_SOURCE = `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const record = {
  pid: process.pid,
  script: path.basename(process.argv[1] || ''),
  sessionId: process.env.SESSION_ID || null,
  workerKind: process.env.COPILOT_WEB_RELAY_WORKER_KIND || null,
};
const file = path.join(dir, 'record-' + process.pid + '.json');
fs.writeFileSync(file + '.tmp', JSON.stringify(record));
fs.renameSync(file + '.tmp', file);
setTimeout(() => {}, 30_000);
`;

// Joined, so the file holds no key-shaped literal.
const FAKE_KEY = ['sk', 'proj-FAKEFAKEFAKEFAKE0000boot'].join('-');

// A finished agent SDK install for this host as the store checks it: the
// pinned folder, every checked file, and the marker with their sizes.
function writeReadySdk(root, id) {
  const pin = readAgentSdkPin(id);
  const dir = path.join(root, pin.id, pin.dirName);
  const files = {};
  for (const rel of agentSdkCheckedFiles(pin)) {
    const file = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, pin.files[rel] || `{"name":"${rel}"}\n`);
    files[rel] = fs.statSync(file).size;
  }
  fs.writeFileSync(path.join(dir, AGENT_SDK_MARKER), `${JSON.stringify({
    format: AGENT_SDK_STORE_FORMAT,
    id: pin.id,
    version: pin.version,
    hash: pin.hash,
    platform: pin.host.platform,
    arch: pin.host.arch,
    libc: pin.host.libc || null,
    installedAt: new Date().toISOString(),
    files,
  }, null, 2)}\n`);
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitFor(read, { timeoutMs, stepMs = 100 }) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value || Date.now() >= until) return value;
    await delay(stepMs);
  }
}

describe('server-runtime boot: an OpenAI API (Codex engine) chat binds and launches as openai-codex', { skip: process.platform === 'win32' && 'the Windows launch opens a console window' }, () => {
  let result;
  const workerPids = new Set();
  before(async () => {
    let workerDir = '';
    const handle = await bootRuntime({
      envChange: (env) => {
        const root = env.RUNTIME_PROBE_ROOT;
        workerDir = path.join(root, 'fake-worker');
        const noTmuxDir = path.join(root, 'no-tmux');
        fs.mkdirSync(workerDir, { recursive: true });
        fs.mkdirSync(noTmuxDir, { recursive: true });
        fs.writeFileSync(path.join(workerDir, 'codex-session-worker.mjs'), FAKE_BRIDGE_WORKER_SOURCE);
        fs.writeFileSync(path.join(noTmuxDir, 'tmux'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        const sdkDir = path.join(root, 'sdks');
        writeReadySdk(sdkDir, 'codex');
        const { COPILOT_WEB_RELAY_DISABLE_CLI_SPAWN: _spawnDisabled, ...rest } = env;
        return {
          ...rest,
          OAR_SDK_DIR: sdkDir,
          npm_config_offline: 'true',
          COPILOT_WEB_RELAY_OPENAI_CODEX_WORKER_PATH: path.join(workerDir, 'codex-session-worker.mjs'),
          PATH: `${noTmuxDir}${path.delimiter}${env.PATH}`,
        };
      },
    });
    const records = () => fs.readdirSync(workerDir)
      .filter((name) => /^record-\d+\.json$/.test(name))
      .map((name) => JSON.parse(fs.readFileSync(path.join(workerDir, name), 'utf8')));
    try {
      const keys = MODEL_BRIDGE_PROVIDERS[OPENAI_API_PROVIDER_TYPE].settings;
      const now = new Date().toISOString();
      const db = new Database(handle.databasePath, { timeout: 10_000 });
      try {
        const put = db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)');
        put.run(keys.apiKey, FAKE_KEY, now);
        put.run(keys.enabled, 'true', now);
      } finally {
        db.close();
      }
      const request = async (method, url, body) => {
        const response = await fetch(`${handle.baseUrl}${url}`, {
          method,
          headers: { Authorization: `Bearer ${handle.token}`, 'Content-Type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const raw = await response.text();
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch {}
        return { status: response.status, body: parsed, raw };
      };
      const post = (url, body) => request('POST', url, body);
      const model = modelBridgeCatalog(OPENAI_API_PROVIDER_TYPE).defaultModel;
      const settings = await request('GET', '/api/settings/openai-codex');
      const bridgeRefused = await post('/api/conversation/bootstrap', { providerType: OPENAI_API_PROVIDER_TYPE, model, title: 'Bridge chat' });
      const bootstrap = await post('/api/conversation/bootstrap', { providerType: OPENAI_CODEX_PROVIDER_ID, model, title: 'Codex binding' });
      const sessionId = bootstrap.body?.ownerSessionId || null;
      const launchAnswer = sessionId ? await post(`/api/session-worker/${sessionId}/launch`, {}) : null;
      const launched = sessionId ? await waitFor(() => records()[0] || null, { timeoutMs: 20_000 }) : null;
      for (const record of records()) workerPids.add(record.pid);
      // /compact goes to Codex in the same chat (its native compaction).
      const conversationId = bootstrap.body?.conversationId || null;
      const compact = conversationId ? await post('/api/message', { conversationId, text: '/compact', relayMode: 'agent' }) : null;
      for (const record of records()) workerPids.add(record.pid);
      await handle.shutdown();
      for (const record of records()) workerPids.add(record.pid);
      const after = new Database(handle.databasePath, { readonly: true, fileMustExist: true });
      let binding = null;
      let conversations = 0;
      try {
        binding = conversationId
          ? after.prepare('SELECT provider_type, provider_model, sdk_session_id FROM runtime_sessions WHERE conversation_id = ?').get(conversationId) || null
          : null;
        conversations = after.prepare('SELECT COUNT(*) AS n FROM conversations').get().n;
      } finally {
        after.close();
      }
      result = { settings, bridgeRefused, bootstrap, sessionId, launchAnswer, record: launched, binding, model, compact, conversations, output: handle.output() };
    } finally {
      await handle.kill();
      for (const pid of workerPids) {
        try { process.kill(pid, 'SIGTERM'); } catch {}
      }
      await waitFor(() => [...workerPids].every((pid) => !isPidAlive(pid)), { timeoutMs: 5_000 });
      handle.cleanup();
    }
  });
  after(() => {
    for (const pid of workerPids) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  });

  const why = () => `${JSON.stringify({ settings: result.settings.body, bridgeRefused: result.bridgeRefused, bootstrap: result.bootstrap, launch: result.launchAnswer, compact: result.compact })}\n${result.output}`;

  it('Settings → OpenAI answers the Codex state, never the key', () => {
    assert.equal(result.settings.status, 200, why());
    assert.equal(result.settings.body.keyConfigured, true, why());
    assert.equal(result.settings.body.enabled, true, why());
    assert.equal(result.settings.body.bridgeChats, false, why());
    assert.ok(Array.isArray(result.settings.body.models) && result.settings.body.models.includes(result.model), why());
    assert.equal(result.settings.raw.includes(FAKE_KEY), false, 'the state must not carry the key');
  });

  it('a new openai-api (bridge) chat is refused while the Features flag is off', () => {
    assert.equal(result.bridgeRefused.status, 409, why());
    assert.equal(result.bridgeRefused.body?.code, 'OPENAI_BRIDGE_CHATS_OFF', why());
  });

  it('the bootstrap makes the chat on the openai-codex provider', () => {
    assert.equal(result.bootstrap.status, 200, why());
    assert.equal(result.bootstrap.body.selectedProviderType, OPENAI_CODEX_PROVIDER_ID, why());
  });

  it('binds its runtime session as openai-codex, with the model', () => {
    assert.ok(result.binding, why());
    assert.equal(result.binding.provider_type, OPENAI_CODEX_PROVIDER_ID, why());
    assert.equal(result.binding.provider_model, result.model);
    assert.equal(result.binding.sdk_session_id, result.sessionId);
  });

  it('launches the Codex worker descriptor for it', () => {
    assert.ok(result.record, `the stand-in worker wrote no record\n${why()}`);
    assert.equal(result.record.script, 'codex-session-worker.mjs');
    assert.equal(result.record.workerKind, OPENAI_CODEX_PROVIDER_ID);
    assert.equal(result.record.sessionId, result.sessionId);
  });

  it('a /compact stays in the same chat (no successor)', () => {
    assert.equal(result.compact?.status, 200, why());
    assert.equal(result.compact.body?.compactedConversationId ?? null, null, why());
    // The bridge chat was refused, so the Codex chat is the only one.
    assert.equal(result.conversations, 1, why());
  });
});
