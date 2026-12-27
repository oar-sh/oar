// A Gemini API (model bridge) chat at a real start, with nothing injected:
// server-runtime.mjs starts as in the boot test (tests/helpers/runtime-boot.mjs),
// the key is saved and switched on, its settings routes answer, and a chat is
// made through the runtime's own bootstrap route. Its runtime session must be
// bound as 'gemini' (not 'gemini-plan', 'claude' or Copilot), and its launch
// must start the real bridge worker, server/model-bridge/bridge-session-worker.mjs,
// as the gemini kind. The SDKs the gate asks for (Claude, Gen AI) are finished
// installs written into the state root's store (marker and sizes only): the
// worker gets as far as its own start, no request reaches Google. POSIX only,
// as the boot test's launch; the process check reads /proc (Linux).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import Database from 'better-sqlite3';

import { bootRuntime } from '../tests/helpers/runtime-boot.mjs';
import { modelBridgeCatalog } from '../shared/model-bridge-catalogs.mjs';
import { MODEL_BRIDGE_PROVIDERS } from '../shared/model-bridge-providers.mjs';
import { AGENT_SDK_MARKER, AGENT_SDK_STORE_FORMAT, agentSdkCheckedFiles, readAgentSdkPin } from './services/agent-sdk-paths.mjs';

const GEMINI = 'gemini';
const REAL_WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'model-bridge', 'bridge-session-worker.mjs');
// Joined, so the file holds no key-shaped literal.
const FAKE_KEY = ['AIza', 'FAKEFAKEFAKEFAKEFAKEFAKE0000boot123'].join('');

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

// The store's Claude SDK as a stand-in that holds the worker at its first
// import for 30 s (blocked, no CPU): long enough to see the real worker
// running. Its packages resolve; nothing in them is ever called.
function holdAtClaudeSdkImport(root) {
  const pin = readAgentSdkPin('claude');
  const modules = path.join(root, pin.id, pin.dirName, 'node_modules');
  const stub = (name, source) => {
    const dir = path.join(modules, ...name.split('/'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.js'), source);
  };
  stub('@anthropic-ai/claude-agent-sdk', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);\nmodule.exports = {};\n');
  stub('zod', 'module.exports = {};\n');
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitFor(read, { timeoutMs, stepMs = 50 }) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value || Date.now() >= until) return value;
    await delay(stepMs);
  }
}

// The processes of this user started with `script` and `--session-id <id>`:
// their command line and the worker kind in their environment (no other
// variable is kept).
function processesRunning(script, sessionId) {
  const found = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const argv = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').filter(Boolean);
      const at = argv.indexOf('--session-id');
      if (!argv.includes(script) || at === -1 || argv[at + 1] !== sessionId) continue;
      const kindLine = fs.readFileSync(`/proc/${name}/environ`, 'utf8').split('\0').find((line) => line.startsWith('COPILOT_WEB_RELAY_WORKER_KIND='));
      found.push({ pid: Number(name), argv, workerKind: kindLine ? kindLine.split('=')[1] : null });
    } catch {}
  }
  return found;
}

describe('server-runtime boot: a Gemini API chat binds as gemini and starts the real bridge worker', { skip: process.platform !== 'linux' && 'the process check reads /proc' }, () => {
  let result;
  const workerPids = new Set();
  before(async () => {
    let logDir = '';
    const handle = await bootRuntime({
      envChange: (env) => {
        const root = env.RUNTIME_PROBE_ROOT;
        const noTmuxDir = path.join(root, 'no-tmux');
        logDir = path.join(root, 'worker-logs');
        fs.mkdirSync(noTmuxDir, { recursive: true });
        fs.writeFileSync(path.join(noTmuxDir, 'tmux'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        const sdkDir = path.join(root, 'sdks');
        writeReadySdk(sdkDir, 'claude');
        writeReadySdk(sdkDir, 'gemini');
        holdAtClaudeSdkImport(sdkDir);
        const { COPILOT_WEB_RELAY_DISABLE_CLI_SPAWN: _spawnDisabled, COPILOT_WEB_RELAY_MODEL_BRIDGE_WORKER_PATH: _noInjection, ...rest } = env;
        return {
          ...rest,
          OAR_SDK_DIR: sdkDir,
          COPILOT_WEB_RELAY_LOG_DIR: logDir,
          npm_config_offline: 'true',
          // A Google key, endpoint or Vertex switch in the relay's environment changes nothing.
          GOOGLE_API_KEY: ['AIza', 'FAKEFAKEFAKEFAKEFAKEFAKE0000host456'].join(''),
          GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:9/',
          GOOGLE_GENAI_USE_VERTEXAI: 'true',
          PATH: `${noTmuxDir}${path.delimiter}${env.PATH}`,
        };
      },
    });
    try {
      const keys = MODEL_BRIDGE_PROVIDERS[GEMINI].settings;
      const now = new Date().toISOString();
      const db = new Database(handle.databasePath, { timeout: 10_000 });
      try {
        const put = db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)');
        put.run(keys.apiKey, FAKE_KEY, now);
        put.run(keys.enabled, 'true', now);
      } finally {
        db.close();
      }
      const call = async (method, url, body) => {
        const response = await fetch(`${handle.baseUrl}${url}`, {
          method,
          headers: { Authorization: `Bearer ${handle.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        const text = await response.text();
        let json = null;
        try { json = JSON.parse(text); } catch {}
        return { status: response.status, body: json, text };
      };
      const settings = await call('GET', '/api/settings/gemini');
      const model = modelBridgeCatalog(GEMINI).defaultModel;
      const bootstrap = await call('POST', '/api/conversation/bootstrap', { providerType: GEMINI, model, title: 'Gemini binding' });
      const sessionId = bootstrap.body?.ownerSessionId || null;
      const launchAnswer = sessionId ? await call('POST', `/api/session-worker/${sessionId}/launch`, {}) : null;
      const processes = sessionId ? await waitFor(() => {
        const list = processesRunning(REAL_WORKER, sessionId);
        return list.length ? list : null;
      }, { timeoutMs: 20_000 }) : null;
      for (const entry of processes || []) workerPids.add(entry.pid);
      await handle.shutdown();
      const db2 = new Database(handle.databasePath, { readonly: true, fileMustExist: true });
      let binding = null;
      try {
        binding = bootstrap.body?.conversationId
          ? db2.prepare('SELECT provider_type, provider_model, sdk_session_id FROM runtime_sessions WHERE conversation_id = ?').get(bootstrap.body.conversationId) || null
          : null;
      } finally {
        db2.close();
      }
      const logs = fs.existsSync(logDir) ? fs.readdirSync(logDir).filter((name) => name.startsWith('worker-')).map((name) => fs.readFileSync(path.join(logDir, name), 'utf8')).join('\n') : '';
      result = { settings, bootstrap, sessionId, launchAnswer, processes, binding, model, logs, output: handle.output() };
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

  const why = () => `${JSON.stringify({ settings: result.settings?.status, bootstrap: result.bootstrap, launch: result.launchAnswer, processes: result.processes })}\n${result.output}\n${result.logs}`;

  it('its settings routes answer through the runtime, the key never read back', () => {
    assert.equal(result.settings.status, 200, why());
    assert.equal(result.settings.body.providerType, GEMINI);
    assert.equal(result.settings.body.configured, true);
    assert.equal(result.settings.body.enabled, true);
    assert.ok(!result.settings.text.includes(FAKE_KEY));
  });

  it('the bootstrap makes the chat on the gemini provider', () => {
    assert.equal(result.bootstrap.status, 200, why());
    assert.equal(result.bootstrap.body.selectedProviderType, GEMINI, why());
  });

  it('binds its runtime session as gemini, with the model', () => {
    assert.ok(result.binding, why());
    assert.equal(result.binding.provider_type, GEMINI, why());
    assert.equal(result.binding.provider_model, result.model);
    assert.equal(result.binding.sdk_session_id, result.sessionId);
  });

  it('launches the real bridge worker by its file path, as the gemini kind', () => {
    assert.ok(result.processes?.length, `no process runs ${REAL_WORKER} for the session\n${why()}`);
    assert.equal(result.processes[0].workerKind, GEMINI, why());
    assert.equal(result.processes[0].argv.includes(REAL_WORKER), true);
  });

  it('no key reaches the relay\'s output or the worker log', () => {
    assert.ok(!result.output.includes(FAKE_KEY));
    assert.ok(!result.logs.includes(FAKE_KEY));
  });
});
