// An OpenAI API (model bridge) chat at a real start: server-runtime.mjs
// starts as in the boot test (tests/helpers/runtime-boot.mjs), the key is
// saved and switched on, and a chat is made through the runtime's own
// bootstrap route. Its runtime session must be bound as 'openai-api' (not
// folded into 'openai' or Copilot), and its launch must start the bridge
// worker, a stand-in here. The SDKs the gate asks for (Claude, OpenAI) are
// finished installs written into the state root's store (marker and sizes
// only); the stand-in never loads them. POSIX only, as the boot test's launch.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import Database from 'better-sqlite3';

import { bootRuntime } from '../tests/helpers/runtime-boot.mjs';
import { modelBridgeCatalog } from '../shared/model-bridge-catalogs.mjs';
import { MODEL_BRIDGE_PROVIDERS, OPENAI_API_PROVIDER_TYPE } from '../shared/model-bridge-providers.mjs';
import { CLAUDE_API_ENABLED_SETTING_KEY, CLAUDE_API_KEY_SETTING_KEY } from './services/claude-api-settings-service.mjs';
import { AGENT_SDK_MARKER, AGENT_SDK_STORE_FORMAT, agentSdkCheckedFiles, readAgentSdkPin } from './services/agent-sdk-paths.mjs';

// The stand-in for the bridge worker: it writes its kind and session (never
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

describe('server-runtime boot: an OpenAI API chat binds and launches as openai-api', { skip: process.platform === 'win32' && 'the Windows launch opens a console window' }, () => {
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
        fs.writeFileSync(path.join(workerDir, 'bridge-session-worker.mjs'), FAKE_BRIDGE_WORKER_SOURCE);
        fs.writeFileSync(path.join(noTmuxDir, 'tmux'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        const sdkDir = path.join(root, 'sdks');
        writeReadySdk(sdkDir, 'claude');
        writeReadySdk(sdkDir, 'openai');
        const { COPILOT_WEB_RELAY_DISABLE_CLI_SPAWN: _spawnDisabled, ...rest } = env;
        return {
          ...rest,
          OAR_SDK_DIR: sdkDir,
          npm_config_offline: 'true',
          COPILOT_WEB_RELAY_MODEL_BRIDGE_WORKER_PATH: path.join(workerDir, 'bridge-session-worker.mjs'),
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
        // New bridge chats need the Features flag (default off).
        put.run('openai_bridge_chats', 'true', now);
      } finally {
        db.close();
      }
      const post = async (url, body) => {
        const response = await fetch(`${handle.baseUrl}${url}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${handle.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json().catch(() => null) };
      };
      const model = modelBridgeCatalog(OPENAI_API_PROVIDER_TYPE).defaultModel;
      const bootstrap = await post('/api/conversation/bootstrap', { providerType: OPENAI_API_PROVIDER_TYPE, model, title: 'Bridge binding' });
      const sessionId = bootstrap.body?.ownerSessionId || null;
      const launchAnswer = sessionId ? await post(`/api/session-worker/${sessionId}/launch`, {}) : null;
      const launched = sessionId ? await waitFor(() => records()[0] || null, { timeoutMs: 20_000 }) : null;
      for (const record of records()) workerPids.add(record.pid);
      // /compact, then a send into the compacted chat.
      const conversationId = bootstrap.body?.conversationId || null;
      const compact = conversationId ? await post('/api/message', { conversationId, text: '/compact', relayMode: 'agent' }) : null;
      const compactedId = compact?.body?.compactedConversationId || null;
      const followUp = compactedId ? await post('/api/message', { conversationId: compactedId, text: 'Carry on with the slug helper.', relayMode: 'agent' }) : null;
      for (const record of records()) workerPids.add(record.pid);
      await handle.shutdown();
      for (const record of records()) workerPids.add(record.pid);
      const after = new Database(handle.databasePath, { readonly: true, fileMustExist: true });
      let binding = null;
      let compactedBinding = null;
      try {
        compactedBinding = compact?.body?.compactedConversationId
          ? after.prepare('SELECT provider_type, provider_model, sdk_session_id, claude_native_session_id FROM runtime_sessions WHERE conversation_id = ?').get(compact.body.compactedConversationId) || null
          : null;
        binding = bootstrap.body?.conversationId
          ? after.prepare('SELECT provider_type, provider_model, sdk_session_id FROM runtime_sessions WHERE conversation_id = ?').get(bootstrap.body.conversationId) || null
          : null;
      } finally {
        after.close();
      }
      result = { bootstrap, sessionId, launchAnswer, record: launched, binding, model, compact, followUp, compactedBinding, output: handle.output() };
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

  const why = () => `${JSON.stringify({ bootstrap: result.bootstrap, launch: result.launchAnswer, compact: result.compact, followUp: result.followUp, compactedBinding: result.compactedBinding })}\n${result.output}`;

  it('the bootstrap makes the chat on the OpenAI API provider', () => {
    assert.equal(result.bootstrap.status, 200, why());
    assert.equal(result.bootstrap.body.selectedProviderType, OPENAI_API_PROVIDER_TYPE, why());
  });

  it('binds its runtime session as openai-api, with the model', () => {
    assert.ok(result.binding, why());
    assert.equal(result.binding.provider_type, OPENAI_API_PROVIDER_TYPE, why());
    assert.equal(result.binding.provider_model, result.model);
    assert.equal(result.binding.sdk_session_id, result.sessionId);
  });

  it('launches the bridge worker for it', () => {
    assert.ok(result.record, `the stand-in worker wrote no record\n${why()}`);
    assert.equal(result.record.script, 'bridge-session-worker.mjs');
    assert.equal(result.record.workerKind, OPENAI_API_PROVIDER_TYPE);
    assert.equal(result.record.sessionId, result.sessionId);
  });

  it('a /compact keeps the chat on openai-api, and the next send is taken', () => {
    assert.equal(result.compact?.status, 200, why());
    assert.ok(result.compactedBinding, why());
    assert.equal(result.compactedBinding.provider_type, OPENAI_API_PROVIDER_TYPE, why());
    assert.equal(result.compactedBinding.provider_model, result.model);
    // Bound as a bootstrapped chat is: its own id, no CLI session to resume.
    assert.equal(result.compactedBinding.sdk_session_id, result.compact.body.compactedConversationId);
    assert.equal(result.compactedBinding.claude_native_session_id, null);
    assert.equal(result.followUp?.status, 200, why());
  });
});

// A Claude API chat compacted the way the page does it (POST
// /api/conversation/:id/compact): its successor takes a send at once, bound to
// its own id with no CLI session to resume, as a freshly bootstrapped chat.
describe('server-runtime boot: a compacted Claude API chat takes the next send', () => {
  let result;
  before(async () => {
    const handle = await bootRuntime();
    try {
      const now = new Date().toISOString();
      const source = randomUUID();
      const db = new Database(handle.databasePath, { timeout: 10_000 });
      try {
        const put = db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)');
        put.run(CLAUDE_API_KEY_SETTING_KEY, ['sk', 'ant-api03-FAKEFAKEFAKEFAKE00'].join('-'), now);
        put.run(CLAUDE_API_ENABLED_SETTING_KEY, 'true', now);
        db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at, sdk_session_id) VALUES (?, 'Release checklist', ?, ?, ?)`).run(source, now, now, source);
        db.prepare(`INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, runtime_key, model, provider_type, provider_model, claude_native_session_id, created_at, last_used_at)
          VALUES (?, ?, ?, ?, 'claude-sonnet-5-5', 'claude-api', 'claude-sonnet-5-5', 'native-source-1', ?, ?)`)
          .run(randomUUID(), source, source, `claude:${source}`, now, now);
      } finally {
        db.close();
      }
      const post = async (url, body) => {
        const response = await fetch(`${handle.baseUrl}${url}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${handle.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json().catch(() => null) };
      };
      const compact = await post(`/api/conversation/${source}/compact`, {});
      const target = compact.body?.compactedConversationId || null;
      const followUp = target ? await post('/api/message', { conversationId: target, text: 'Next item on the checklist.', relayMode: 'agent' }) : null;
      await handle.shutdown();
      const after = new Database(handle.databasePath, { readonly: true, fileMustExist: true });
      let binding = null;
      let conversationSdk = null;
      try {
        binding = target ? after.prepare('SELECT provider_type, sdk_session_id, claude_native_session_id FROM runtime_sessions WHERE conversation_id = ?').get(target) || null : null;
        conversationSdk = target ? after.prepare('SELECT sdk_session_id FROM conversations WHERE id = ?').get(target)?.sdk_session_id ?? null : null;
      } finally {
        after.close();
      }
      result = { compact, target, followUp, binding, conversationSdk, output: handle.output() };
    } finally {
      await handle.kill();
      handle.cleanup();
    }
  });

  const why = () => `${JSON.stringify({ compact: result.compact, followUp: result.followUp, binding: result.binding })}\n${result.output}`;

  it('compacts, and the successor takes a send', () => {
    assert.equal(result.compact.status, 200, why());
    assert.equal(result.followUp?.status, 200, why());
  });

  it('binds the successor to its own id on claude-api, with no session to resume', () => {
    assert.equal(result.binding?.provider_type, 'claude-api', why());
    assert.equal(result.binding.sdk_session_id, result.target);
    assert.equal(result.conversationSdk, result.target);
    assert.equal(result.binding.claude_native_session_id, null, 'the source\'s CLI session is not resumed');
  });
});

// A chat compacted by an older relay, whose successor was left with no
// session ids: its first send binds it to its own id, as compaction does now,
// and is taken. A chat that was never compacted keeps the old answer.
describe('server-runtime boot: an older compacted chat with no binding takes its first send', () => {
  let result;
  before(async () => {
    const handle = await bootRuntime();
    try {
      const now = new Date().toISOString();
      const [source, successor, plain] = [randomUUID(), randomUUID(), randomUUID()];
      const db = new Database(handle.databasePath, { timeout: 10_000 });
      try {
        const put = db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)');
        put.run(CLAUDE_API_KEY_SETTING_KEY, ['sk', 'ant-api03-FAKEFAKEFAKEFAKE00'].join('-'), now);
        put.run(CLAUDE_API_ENABLED_SETTING_KEY, 'true', now);
        const conversation = db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at, compacted_from, archived, compacted_into) VALUES (?, ?, ?, ?, ?, ?, ?)`);
        conversation.run(source, 'Release checklist', now, now, null, 1, successor);
        conversation.run(successor, 'Release checklist (compacted)', now, now, source, 0, null);
        conversation.run(plain, 'Unbound chat', now, now, null, 0, null);
        // As those relays left the successor: a runtime row on the provider, no session ids.
        const runtime = db.prepare(`INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, runtime_key, model, provider_type, provider_model, created_at, last_used_at)
          VALUES (?, ?, NULL, ?, 'claude-sonnet-5-5', 'claude-api', 'claude-sonnet-5-5', ?, ?)`);
        runtime.run(randomUUID(), successor, `rt:${successor}`, now, now);
        runtime.run(randomUUID(), plain, `rt:${plain}`, now, now);
      } finally {
        db.close();
      }
      const post = async (body) => {
        const response = await fetch(`${handle.baseUrl}/api/message`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${handle.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json().catch(() => null) };
      };
      const repaired = await post({ conversationId: successor, text: 'Next item on the checklist.', relayMode: 'agent' });
      const untouched = await post({ conversationId: plain, text: 'Hello again.', relayMode: 'agent' });
      await handle.shutdown();
      const after = new Database(handle.databasePath, { readonly: true, fileMustExist: true });
      const read = (id) => ({
        conversationSdk: after.prepare('SELECT sdk_session_id FROM conversations WHERE id = ?').get(id)?.sdk_session_id ?? null,
        runtime: after.prepare('SELECT provider_type, model, sdk_session_id, claude_native_session_id FROM runtime_sessions WHERE conversation_id = ?').get(id) || null,
      });
      try {
        result = { successor, plain, repaired, untouched, successorRows: read(successor), plainRows: read(plain), output: handle.output() };
      } finally {
        after.close();
      }
    } finally {
      await handle.kill();
      handle.cleanup();
    }
  });

  const why = () => `${JSON.stringify({ repaired: result.repaired, untouched: result.untouched, successor: result.successorRows, plain: result.plainRows })}\n${result.output}`;

  it('the compacted successor\'s first send is taken and binds it to its own id', () => {
    assert.equal(result.repaired.status, 200, why());
    assert.equal(result.successorRows.conversationSdk, result.successor);
    assert.equal(result.successorRows.runtime.sdk_session_id, result.successor);
    assert.equal(result.successorRows.runtime.provider_type, 'claude-api');
    assert.equal(result.successorRows.runtime.model, 'claude-sonnet-5-5');
    assert.equal(result.successorRows.runtime.claude_native_session_id, null, 'a new session, no resume');
  });

  it('a chat that was never compacted is left as it was', () => {
    assert.equal(result.untouched.status, 409, why());
    assert.equal(result.untouched.body?.error, 'Conversation is not session-bound yet');
    assert.equal(result.plainRows.conversationSdk, null);
    assert.equal(result.plainRows.runtime.sdk_session_id, null);
  });
});
