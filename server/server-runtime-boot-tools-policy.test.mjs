// The tools policy at a real launch: server-runtime.mjs starts as in the boot
// test (tests/helpers/runtime-boot.mjs), and a Claude conversation whose row
// says tools_policy 'decision' is launched through the runtime's own path. Its
// worker, a stand-in, must get OAR_TOOLS_POLICY and the conversation's step
// token: the policy is read from the row by the runtime's own reader, and the
// token minted by its own secret store. The Claude SDK the gate asks for is a
// finished install written into the state root's store (marker and sizes
// only); the stand-in never loads it. POSIX only, as the boot test's launch.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import Database from 'better-sqlite3';

import { bootRuntime } from '../tests/helpers/runtime-boot.mjs';
import { AGENT_TOKEN_ENV, STEP_TOKEN_ENV, TOOLS_POLICY_ENV } from '../shared/relay-credentials.mjs';
import { AGENT_SDK_MARKER, AGENT_SDK_STORE_FORMAT, agentSdkCheckedFiles, readAgentSdkPin } from './services/agent-sdk-paths.mjs';

// The stand-in for the Claude worker: it writes its kind, its session, the
// policy, and of its tokens only whether they are there and the conversation
// the step token names (never a token), then waits to be stopped; after 30 s
// it ends by itself.
const FAKE_CLAUDE_WORKER_SOURCE = `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const stepToken = String(process.env[${JSON.stringify(STEP_TOKEN_ENV)}] || '');
const named = /^oart1_([A-Za-z0-9_-]+)\\./.exec(stepToken);
const record = {
  pid: process.pid,
  sessionId: process.env.SESSION_ID || null,
  workerKind: process.env.COPILOT_WEB_RELAY_WORKER_KIND || null,
  toolsPolicy: process.env[${JSON.stringify(TOOLS_POLICY_ENV)}] ?? null,
  agentToken: Boolean(process.env[${JSON.stringify(AGENT_TOKEN_ENV)}]),
  stepToken: Boolean(stepToken),
  stepTokenConversation: named ? Buffer.from(named[1], 'base64url').toString('utf8') : null,
  stepTokenIsAgentToken: Boolean(stepToken) && stepToken === process.env[${JSON.stringify(AGENT_TOKEN_ENV)}],
};
const file = path.join(dir, 'record-' + process.pid + '.json');
fs.writeFileSync(file + '.tmp', JSON.stringify(record));
fs.renameSync(file + '.tmp', file);
setTimeout(() => {}, 30_000);
`;

// A finished Claude SDK install for this host as the store checks it: the
// pinned folder, every checked file, and the marker with their sizes.
function writeReadyClaudeSdk(root) {
  const pin = readAgentSdkPin('claude');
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

describe('server-runtime boot: a decision session\'s launch', { skip: process.platform === 'win32' && 'the Windows launch opens a console window' }, () => {
  const conversationId = randomUUID();
  const sessionId = randomUUID();
  let launch;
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
        fs.writeFileSync(path.join(workerDir, 'claude-session-worker.mjs'), FAKE_CLAUDE_WORKER_SOURCE);
        fs.writeFileSync(path.join(noTmuxDir, 'tmux'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        // Named: the store's default folder follows the home folder of the
        // process that resolves it, and this one is not the runtime.
        const sdkDir = path.join(root, 'sdks');
        writeReadyClaudeSdk(sdkDir);
        const { COPILOT_WEB_RELAY_DISABLE_CLI_SPAWN: _spawnDisabled, ...rest } = env;
        return {
          ...rest,
          OAR_SDK_DIR: sdkDir,
          // Should the store still find no SDK, its install fails at once
          // instead of fetching one.
          npm_config_offline: 'true',
          COPILOT_WEB_RELAY_CLAUDE_WORKER_PATH: path.join(workerDir, 'claude-session-worker.mjs'),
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
        db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at, tools_policy) VALUES (?, 'Decision step', ?, ?, 'decision')`)
          .run(conversationId, now, now);
        db.prepare(`INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, runtime_key, model, provider_type, provider_model, created_at, last_used_at)
          VALUES (?, ?, ?, ?, 'sonnet', 'claude', 'sonnet', ?, ?)`)
          .run(randomUUID(), conversationId, sessionId, `claude:${sessionId}`, now, now);
      } finally {
        db.close();
      }
      const response = await fetch(`${handle.baseUrl}/api/session-worker/${sessionId}/launch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${handle.token}`, 'Content-Type': 'application/json' },
        body: '{}',
      });
      const body = await response.json().catch(() => null);
      const launched = await waitFor(() => records()[0] || null, { timeoutMs: 20_000 });
      for (const record of records()) workerPids.add(record.pid);
      await handle.shutdown();
      for (const record of records()) workerPids.add(record.pid);
      launch = { status: response.status, body, record: launched, output: handle.output() };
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

  const why = () => `${JSON.stringify(launch.body)}\n${launch.output}`;

  it('launches the session\'s Claude worker', () => {
    assert.equal(launch.status, 200, why());
    assert.ok(launch.record, `the stand-in worker wrote no record\n${why()}`);
    assert.equal(launch.record.sessionId, sessionId);
    assert.equal(launch.record.workerKind, 'claude');
  });

  it('gives it the policy from the conversation\'s row and the conversation\'s step token', () => {
    assert.equal(launch.record?.toolsPolicy, 'decision', why());
    assert.equal(launch.record.stepToken, true);
    assert.equal(launch.record.stepTokenConversation, conversationId);
    assert.equal(launch.record.stepTokenIsAgentToken, false);
  });
});
