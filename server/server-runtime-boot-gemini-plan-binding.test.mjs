// A Gemini (Google AI plan) chat at a real start: server-runtime.mjs starts
// as in the boot test (tests/helpers/runtime-boot.mjs), the provider is
// switched on, and a chat is made through the runtime's own bootstrap route.
// Its runtime session must be bound as 'gemini-plan' (not folded into another
// provider), and its launch must start the gemini-plan worker by its file
// path (a stand-in here) with the relay's data dir, which the relay's
// environment does not name (its config does). No agy runs. POSIX only, as the boot test's
// launch.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import Database from 'better-sqlite3';

import { bootRuntime } from '../tests/helpers/runtime-boot.mjs';
import { GEMINI_PLAN_SETTING_KEYS } from '../shared/gemini-plan.mjs';

// The stand-in worker: it writes what it was started with (names of the
// key-shaped variables only, never a value), then waits to be stopped.
const FAKE_WORKER_SOURCE = `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const record = {
  pid: process.pid,
  script: path.basename(process.argv[1] || ''),
  sessionId: process.env.SESSION_ID || null,
  workerKind: process.env.COPILOT_WEB_RELAY_WORKER_KIND || null,
  dataDir: process.env.COPILOT_WEB_RELAY_DATA_DIR || null,
  model: process.env.GEMINI_PLAN_RELAY_MODEL || null,
  keyNames: Object.keys(process.env).filter((name) => /_API_KEY$/.test(name)).sort(),
};
const file = path.join(dir, 'record-' + process.pid + '.json');
fs.writeFileSync(file + '.tmp', JSON.stringify(record));
fs.renameSync(file + '.tmp', file);
setTimeout(() => {}, 30_000);
`;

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

describe('server-runtime boot: a Gemini (Google AI plan) chat binds and launches as gemini-plan', { skip: process.platform === 'win32' && 'the Windows launch opens a console window' }, () => {
  let result;
  const workerPids = new Set();
  before(async () => {
    let workerDir = '';
    let dataDirOverridden = true;
    const handle = await bootRuntime({
      envChange: (env) => {
        const root = env.RUNTIME_PROBE_ROOT;
        workerDir = path.join(root, 'fake-worker');
        const noTmuxDir = path.join(root, 'no-tmux');
        fs.mkdirSync(workerDir, { recursive: true });
        fs.mkdirSync(noTmuxDir, { recursive: true });
        // Named as the real worker: the launch starts it by this path.
        fs.writeFileSync(path.join(workerDir, 'gemini-plan-session-worker.mjs'), FAKE_WORKER_SOURCE);
        fs.writeFileSync(path.join(noTmuxDir, 'tmux'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        // No data dir in the relay's environment: its config names it (the
        // checkout's own default, server/data, is outside the state root),
        // so the launch must hand the worker the one the relay resolved.
        const { COPILOT_WEB_RELAY_DISABLE_CLI_SPAWN: _spawnDisabled, COPILOT_WEB_RELAY_DATA_DIR: dataDir, ...rest } = env;
        const config = JSON.parse(fs.readFileSync(env.COPILOT_WEB_RELAY_CONFIG, 'utf8'));
        fs.writeFileSync(env.COPILOT_WEB_RELAY_CONFIG, JSON.stringify({ ...config, dataDir }));
        dataDirOverridden = 'COPILOT_WEB_RELAY_DATA_DIR' in rest;
        return {
          ...rest,
          GEMINI_API_KEY: 'fake-gemini-key-for-the-boot-test',
          COPILOT_WEB_RELAY_GEMINI_PLAN_WORKER_PATH: path.join(workerDir, 'gemini-plan-session-worker.mjs'),
          PATH: `${noTmuxDir}${path.delimiter}${env.PATH}`,
        };
      },
    });
    const records = () => fs.readdirSync(workerDir)
      .filter((name) => /^record-\d+\.json$/.test(name))
      .map((name) => JSON.parse(fs.readFileSync(path.join(workerDir, name), 'utf8')));
    try {
      const now = new Date().toISOString();
      const db = new Database(handle.databasePath, { timeout: 10_000 });
      try {
        db.prepare('INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)').run(GEMINI_PLAN_SETTING_KEYS.enabled, '1', now);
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
      const model = 'gemini-helium';
      const bootstrap = await post('/api/conversation/bootstrap', { providerType: 'gemini-plan', model, title: 'Gemini plan binding' });
      const sessionId = bootstrap.body?.ownerSessionId || null;
      const launchAnswer = sessionId ? await post(`/api/session-worker/${sessionId}/launch`, {}) : null;
      const launched = sessionId ? await waitFor(() => records()[0] || null, { timeoutMs: 20_000 }) : null;
      for (const record of records()) workerPids.add(record.pid);
      await handle.shutdown();
      for (const record of records()) workerPids.add(record.pid);
      const after = new Database(handle.databasePath, { readonly: true, fileMustExist: true });
      let binding = null;
      try {
        binding = bootstrap.body?.conversationId
          ? after.prepare('SELECT provider_type, provider_model, sdk_session_id FROM runtime_sessions WHERE conversation_id = ?').get(bootstrap.body.conversationId) || null
          : null;
      } finally {
        after.close();
      }
      result = { bootstrap, sessionId, launchAnswer, record: launched, binding, model, dataDir: path.dirname(handle.databasePath), dataDirOverridden, output: handle.output() };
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

  const why = () => `${JSON.stringify({ bootstrap: result.bootstrap, launch: result.launchAnswer, record: result.record })}\n${result.output}`;

  it('the bootstrap makes the chat on gemini-plan', () => {
    assert.equal(result.bootstrap.status, 200, why());
    assert.equal(result.bootstrap.body.selectedProviderType, 'gemini-plan', why());
  });

  it('binds its runtime session as gemini-plan, with the model', () => {
    assert.ok(result.binding, why());
    assert.equal(result.binding.provider_type, 'gemini-plan', why());
    assert.equal(result.binding.provider_model, result.model);
    assert.equal(result.binding.sdk_session_id, result.sessionId);
  });

  it('launches the gemini-plan worker by its file, with the relay\'s default data dir and no key', () => {
    assert.equal(result.dataDirOverridden, false, 'the relay ran without a data dir in its environment');
    assert.ok(result.record, `the stand-in worker wrote no record\n${why()}`);
    assert.equal(result.record.script, 'gemini-plan-session-worker.mjs');
    assert.equal(result.record.workerKind, 'gemini-plan');
    assert.equal(result.record.sessionId, result.sessionId);
    assert.equal(result.record.model, result.model);
    assert.equal(result.record.dataDir, result.dataDir);
    assert.deepEqual(result.record.keyNames, [], 'no API key reaches the worker');
  });
});
