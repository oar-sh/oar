// The boot test: server-runtime.mjs starts for real, as server.js starts it,
// against a temp state root and a free port; answers one authenticated
// request and one socket handshake (and refuses both without the token); and
// stops through its own shutdown path. It guards the start-up order of the
// runtime, which a move of code out of the file can break without any route
// test noticing. tests/helpers/runtime-boot.mjs starts it;
// tests/helpers/runtime-probe.mjs refuses a database outside the state root
// and records writes outside it.
//
// It runs on Windows and Linux. The file-mode checks are POSIX only (the
// runtime sets no modes on Windows). A second start launches one worker, a
// stand-in script, through the runtime's own launch path (POSIX only). A
// third reads and works the restart queue, host suspend and share presence,
// and searches a message through the search worker.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import Database from 'better-sqlite3';

import { INVENTORY_FIXTURE, inventoryDiff, inventoryText } from '../scripts/server-runtime-inventory.mjs';
import { bootRuntime, isInside, runBootCycle, snapshotCheckoutFallbacks, socketEvents } from '../tests/helpers/runtime-boot.mjs';
import { AGENT_TOKEN_ENV } from '../shared/relay-credentials.mjs';
import { RELAY_SECRETS_FILE } from './services/owner-secret-store.mjs';

describe('server-runtime boot', () => {
  let run;
  before(async () => {
    run = await runBootCycle();
  });

  const why = () => run.output;

  it('resolves and opens its database inside the temp state root only', () => {
    assert.ok(isInside(run.stateRoot, run.databasePath), `database path ${run.databasePath}`);
    assert.deepEqual(run.probe.refusedDatabases, []);
    assert.ok(run.probe.databases.includes('data/oar.db'), `opened: ${run.probe.databases.join(', ')}`);
  });

  it('keeps its config and owner secret in the state root and writes nothing outside it', () => {
    assert.ok(isInside(run.stateRoot, run.configPath));
    const dataDir = path.relative(run.stateRoot, path.dirname(run.databasePath)).split(path.sep).join('/');
    assert.ok(run.statePaths.includes('config.json'), run.statePaths.join('\n'));
    assert.ok(run.statePaths.includes(`${dataDir}/${RELAY_SECRETS_FILE}`), run.statePaths.join('\n'));
    assert.deepEqual(run.probe.writesOutside, []);
  });

  it('creates and changes nothing in the checkout it runs from', () => {
    assert.deepEqual(run.checkoutAfter, run.checkoutBefore);
  });

  it('answers an authenticated request and refuses one without the token', () => {
    assert.equal(run.statusWithToken, 200, why());
    assert.equal(run.statusWithoutToken, 401, why());
  });

  it('accepts a socket with the token and refuses one without it', () => {
    assert.deepEqual(run.socketWithToken, { connected: true, error: null }, why());
    assert.equal(run.socketWithoutToken.connected, false, why());
  });

  it('stops through its own shutdown, closing the server without the forced exit', () => {
    assert.equal(run.stop.response.status, 200, run.stop.response.body);
    assert.equal(run.stop.signal, null, why());
    assert.equal(run.stop.code, 0, why());
    assert.doesNotMatch(run.output, /Runtime shutdown timeout reached; forcing exit/);
    assert.equal(run.probe.atExit.serverListening, false);
    // What is still set at exit holds no process open.
    assert.deepEqual(run.probe.atExit.timers.filter((timer) => timer.ref), []);
  });

  // A bare start makes no relay id and no pipeline row: nothing references
  // this relay yet, and an earlier version's start can set such a database
  // aside (database-file.mjs holdsStartupOnly). The id comes with first use.
  it('makes no relay id and no pipeline row on a new database', () => {
    const { settingKeys, filledTables } = run.databaseAfter;
    assert.ok(!settingKeys.includes('relay_instance_id'), `a bare boot wrote relay_instance_id; app_settings: ${settingKeys.join(', ')}`);
    assert.deepEqual(filledTables.filter((name) => name.startsWith('pipeline')), [], `tables with rows: ${filledTables.join(', ')}`);
  });

  it('sets owner-only modes on its data folder, database and config (POSIX)', { skip: process.platform === 'win32' && 'no file modes on Windows' }, () => {
    assert.deepEqual(run.modes, { dataDir: '700', database: '600', config: '600' });
  });

  // The guard before the spawn: a variable missing from the environment makes
  // the runtime fall back to a path in the checkout (server/config.json, which
  // it writes when absent; server/data; server/logs; server/backups) or, for
  // the home and temp variables, to the account's real folders; the start is
  // refused before any process runs. The home and temp variable each platform
  // reads (os.homedir, os.tmpdir) is the one dropped here.
  const homeVar = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'; // host-platform: the child's os.homedir() on this host reads it
  const tempVar = process.platform === 'win32' ? 'TEMP' : 'TMPDIR'; // host-platform: the child's os.tmpdir() on this host reads it
  for (const [drop, names] of [
    [['COPILOT_WEB_RELAY_CONFIG'], ['config', 'backups']],
    [['COPILOT_WEB_RELAY_DATA_DIR'], ['dataDir', 'database', 'uploads']],
    [['COPILOT_WEB_RELAY_DATA_DIR', 'COPILOT_WEB_RELAY_LOG_DIR'], ['dataDir', 'database', 'uploads', 'log']],
    [[homeVar], [homeVar]],
    [[tempVar], [tempVar]],
  ]) {
    it(`refuses to start without ${drop.join(' and ')}, naming ${names.join(', ')}`, async () => {
      const before = snapshotCheckoutFallbacks();
      const envChange = (env) => Object.fromEntries(Object.entries(env).filter(([key]) => !drop.includes(key)));
      await assert.rejects(bootRuntime({ envChange }), (error) => {
        assert.match(error.message, /^boot refused: the runtime would use paths outside the state root: /);
        const list = error.message.slice(error.message.indexOf('state root: ') + 'state root: '.length);
        const named = list.split('; ').map((entry) => entry.split(' ')[0]);
        assert.deepEqual(named, names);
        return true;
      });
      assert.deepEqual(snapshotCheckoutFallbacks(), before);
    });
  }

  // A pure move leaves the inventory as it is; the fixture's header says when
  // it may change (scripts/server-runtime-inventory.mjs).
  it('matches the inventory fixture', () => {
    const diff = inventoryDiff(fs.readFileSync(INVENTORY_FIXTURE, 'utf8'), inventoryText(run.probe));
    assert.deepEqual(diff, [], `server-runtime.mjs no longer matches ${path.relative(process.cwd(), INVENTORY_FIXTURE)}:\n${diff.join('\n')}`);
  });
});

// The stand-in for the Copilot SDK worker: it writes what it was started with
// (its arguments, session, kind, SDK folder, working folder, and whether it
// got an agent token, never the token) next to itself, then waits to be
// stopped; after 30 s it ends by itself, so a failed run leaves nothing.
const FAKE_WORKER_SOURCE = `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const record = {
  pid: process.pid,
  argv: process.argv.slice(2),
  sessionId: process.env.SESSION_ID || null,
  workerKind: process.env.COPILOT_WEB_RELAY_WORKER_KIND || null,
  sdkPath: process.env.COPILOT_SDK_PATH || null,
  cwd: process.cwd(),
  agentToken: Boolean(process.env[${JSON.stringify(AGENT_TOKEN_ENV)}]),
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

// A worker launch through the runtime's own path: the launch route, the
// supervisor, the spawn with its process-list check, the launch environment
// with its agent token, and the launcher's detached spawn. Only the worker is
// a stand-in (COPILOT_WEB_RELAY_COPILOT_SDK_WORKER_PATH); the SDK folder is the
// harness's stub (COPILOT_SDK_PATH), Copilot is switched on in the database,
// and a `tmux` that always fails comes first on PATH, so the launch is the
// detached one on every host. The worker stays up until the runtime has
// stopped, so no restart is scheduled for it, and is then stopped by its pid.
// Windows launches through `cmd start`, which opens a console window.
describe('server-runtime boot: a worker launch', { skip: process.platform === 'win32' && 'the Windows launch opens a console window' }, () => {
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
        fs.writeFileSync(path.join(workerDir, 'copilot-sdk-session-worker.mjs'), FAKE_WORKER_SOURCE);
        fs.writeFileSync(path.join(noTmuxDir, 'tmux'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        const { COPILOT_WEB_RELAY_DISABLE_CLI_SPAWN: _spawnDisabled, ...rest } = env;
        return {
          ...rest,
          COPILOT_WEB_RELAY_COPILOT_SDK_WORKER_PATH: path.join(workerDir, 'copilot-sdk-session-worker.mjs'),
          PATH: `${noTmuxDir}${path.delimiter}${env.PATH}`,
        };
      },
    });
    const records = () => fs.readdirSync(workerDir)
      .filter((name) => /^record-\d+\.json$/.test(name))
      .map((name) => JSON.parse(fs.readFileSync(path.join(workerDir, name), 'utf8')));
    try {
      const db = new Database(handle.databasePath, { timeout: 10_000 });
      try {
        db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('copilot_enabled', 'true', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(new Date().toISOString());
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
      const stop = await handle.shutdown();
      // Read after the stop: a second launch would have left its record.
      for (const record of records()) workerPids.add(record.pid);
      launch = {
        status: response.status,
        body,
        record: launched,
        records: records(),
        workerAliveAtStop: launched ? isPidAlive(launched.pid) : false,
        stop,
        probe: handle.readProbe(),
        output: handle.output(),
        env: handle.env,
        // The relay's default folder for its sessions, as the worker's
        // process.cwd() reports it (links resolved).
        workspaceRoot: fs.realpathSync(handle.env.COPILOT_WORKSPACE_ROOT),
      };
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

  const why = () => launch.output;

  it('answers the launch with the worker it spawned', () => {
    assert.equal(launch.status, 200, `${JSON.stringify(launch.body)}\n${why()}`);
    assert.equal(launch.body?.ok, true, why());
    assert.ok(launch.record, `the stand-in worker wrote no record\n${why()}`);
    assert.equal(launch.body.worker?.pid, launch.record.pid);
  });

  it('starts the stand-in as the session\'s Copilot SDK worker, in the session\'s folder, with an agent token', () => {
    const { record, env } = launch;
    assert.deepEqual(record.argv, ['--session-id', sessionId]);
    assert.equal(record.sessionId, sessionId);
    assert.equal(record.workerKind, 'copilot-sdk');
    assert.equal(record.sdkPath, env.COPILOT_SDK_PATH);
    assert.equal(record.cwd, launch.workspaceRoot);
    assert.equal(record.agentToken, true);
  });

  it('logs one detached spawn and launches nothing else', () => {
    const short = sessionId.slice(0, 8);
    const launches = launch.output.split('\n').filter((line) => line.includes('worker launcher:'));
    assert.equal(launches.length, 1, why());
    assert.match(launches[0], new RegExp(`worker launcher: spawned worker-${short} session=${short} pid=${launch.record.pid} mode=detached$`));
    assert.equal(launch.records.length, 1, JSON.stringify(launch.records));
    assert.equal(launch.workerAliveAtStop, true, 'the worker was up until the runtime stopped');
  });

  it('stops through its own shutdown with no timer left holding the process', () => {
    assert.equal(launch.stop.response.status, 200, launch.stop.response.body);
    assert.equal(launch.stop.signal, null, why());
    assert.equal(launch.stop.code, 0, why());
    assert.doesNotMatch(launch.output, /Runtime shutdown timeout reached; forcing exit/);
    assert.deepEqual(launch.probe.atExit.timers.filter((timer) => timer.ref), []);
  });
});

// The relay's own controls on an idle relay, through their routes: the
// restart queue's state, its picture and its maximum wait; keep waiting and
// cancel with nothing queued; the host-suspend state and the activity that
// would hold it; and two viewers of a share link, whose presence arms the
// prune timer that the shutdown stops. Nothing is queued or suspended. The
// suspend command would only log here even on Windows
// (OAR_HOST_SUSPEND_DRY_RUN); off Windows it refuses.
describe('server-runtime boot: restart, suspend and share presence', () => {
  const conversationId = randomUUID();
  let controls;
  before(async () => {
    const handle = await bootRuntime({ envChange: (env) => ({ ...env, OAR_HOST_SUSPEND_DRY_RUN: '1' }) });
    try {
      const call = async (method, route, body) => {
        const response = await fetch(`${handle.baseUrl}${route}`, {
          method,
          headers: { Authorization: `Bearer ${handle.token}`, 'Content-Type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: response.status, body: await response.json().catch(() => null) };
      };
      const shutdownState = await call('GET', '/api/relay/shutdown?action=restart');
      const maxWaitSet = await call('POST', '/api/settings/relay-restart-max-wait', { maxWaitMinutes: 60 });
      const maxWaitRead = await call('GET', '/api/settings/relay-restart-max-wait');
      const keepWaiting = await call('POST', '/api/relay/shutdown/keep-waiting', {});
      const cancelShutdown = await call('POST', '/api/relay/shutdown/cancel', {});
      const suspendState = await call('GET', '/api/host/suspend');
      const cancelSuspend = await call('POST', '/api/host/suspend/cancel', {});
      const db = new Database(handle.databasePath, { timeout: 10_000 });
      try {
        const now = new Date().toISOString();
        db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(conversationId, 'Boot test chat', now, now);
        db.prepare('INSERT INTO messages (id, conversation_id, role, text, timestamp) VALUES (?, ?, ?, ?, ?)').run('boot-search-1', conversationId, 'user', 'A kumquat for the boot test.', now);
      } finally {
        db.close();
      }
      const share = await call('POST', `/api/conversation/${conversationId}/share`, {});
      const token = share.body?.token || '';
      const firstViewer = await call('POST', `/api/shared/${token}/presence`, { viewerId: 'viewer-a' });
      const secondViewer = await call('POST', `/api/shared/${token}/presence`, { viewerId: 'viewer-b' });
      const shared = await call('GET', `/api/shared/${token}`);
      const search = await call('GET', '/api/search/messages?q=kumquat');
      const stop = await handle.shutdown();
      controls = {
        shutdownState,
        maxWaitSet,
        maxWaitRead,
        keepWaiting,
        cancelShutdown,
        suspendState,
        cancelSuspend,
        share,
        firstViewer,
        secondViewer,
        shared,
        search,
        stop,
        probe: handle.readProbe(),
        output: handle.output(),
      };
    } finally {
      await handle.kill();
      handle.cleanup();
    }
  });

  const why = () => controls.output;

  it('answers the restart queue\'s state with the picture of a restart now', () => {
    const { status, body } = controls.shutdownState;
    assert.equal(status, 200, why());
    assert.equal(body.ok, true);
    assert.equal(body.status, 'idle', JSON.stringify(body));
    assert.deepEqual(body.queue, { pendingCount: 0, processingCount: 0, parkedCount: 0 });
    assert.equal(body.maxWaitMs, 30 * 60_000);
    assert.ok(body.preview, `no picture: ${JSON.stringify(body)}`);
    assert.equal(body.preview.action, 'restart');
    assert.deepEqual(body.preview.waitingFor, []);
    assert.equal(body.preview.held.count, 0);
    assert.equal(body.preview.survival.action, 'restart');
  });

  it('stores the maximum wait, reads it back and measures the queue against it', () => {
    assert.equal(controls.maxWaitSet.status, 200, JSON.stringify(controls.maxWaitSet.body));
    assert.equal(controls.maxWaitSet.body.maxWaitMinutes, 60);
    assert.equal(controls.maxWaitSet.body.overrideMs, null);
    assert.equal(controls.maxWaitRead.status, 200);
    assert.equal(controls.maxWaitRead.body.maxWaitMinutes, 60);
    assert.equal(controls.cancelShutdown.body.maxWaitMs, 60 * 60_000);
  });

  it('keeps waiting and cancels nothing when nothing is queued', () => {
    assert.equal(controls.keepWaiting.status, 200, JSON.stringify(controls.keepWaiting.body));
    assert.equal(controls.keepWaiting.body.extended, false);
    assert.equal(controls.keepWaiting.body.status, 'idle');
    assert.equal(controls.cancelShutdown.status, 200, JSON.stringify(controls.cancelShutdown.body));
    assert.equal(controls.cancelShutdown.body.cancelled, false);
    assert.equal(controls.cancelShutdown.body.status, 'idle');
  });

  it('reads the host-suspend state and an idle host\'s activity, and cancels nothing', () => {
    const { status, body } = controls.suspendState;
    assert.equal(status, 200, why());
    assert.equal(body.state.pending, false, JSON.stringify(body));
    assert.ok(body.activity, JSON.stringify(body));
    assert.equal(body.activity.error, undefined, body.activity.error);
    assert.deepEqual(body.activity.blockers, []);
    assert.equal(body.activity.runningSubagents, 0);
    assert.equal(controls.cancelSuspend.status, 200);
    assert.equal(controls.cancelSuspend.body.cancelled, false);
  });

  it('counts two viewers of a share link', () => {
    assert.equal(controls.share.status, 200, JSON.stringify(controls.share.body));
    assert.ok(controls.share.body.token);
    assert.deepEqual(controls.firstViewer.body, { ok: true, conversationId, watcherCount: 1, capped: false });
    assert.deepEqual(controls.secondViewer.body, { ok: true, conversationId, watcherCount: 2, capped: false });
    assert.equal(controls.shared.status, 200, JSON.stringify(controls.shared.body));
    assert.equal(controls.shared.body.shared.watcherCount, 2);
  });

  it('finds a message written to its database, through the search worker', () => {
    assert.equal(controls.search.status, 200, JSON.stringify(controls.search.body));
    assert.equal(controls.search.body.pageInfo.total, 1);
    assert.deepEqual(controls.search.body.results.map((item) => [item.messageId, item.conversationTitle, item.snippet]), [['boot-search-1', 'Boot test chat', 'A <mark>kumquat</mark> for the boot test.']]);
    assert.doesNotMatch(controls.output, /message search runs in the relay's process|message search worker stopped/);
  });

  it('stops through its own shutdown with no timer left holding the process', () => {
    assert.equal(controls.stop.response.status, 200, controls.stop.response.body);
    assert.equal(controls.stop.signal, null, why());
    assert.equal(controls.stop.code, 0, why());
    assert.doesNotMatch(controls.output, /Runtime shutdown timeout reached; forcing exit/);
    assert.deepEqual(controls.probe.atExit.timers.filter((timer) => timer.ref), []);
  });
});

// The runtime's shutdown flag, seen from outside: a client stays connected
// through the immediate request. The state sent after it reads the flag
// (relay-restart-queue.mjs isShuttingDown) once the request is gone, so only
// the runtime's own flag can say shutting_down. A client connected at the
// stop leaves the socket's close wait to the exit, so this case does not
// count timers; the cases above do.
describe('server-runtime boot: the shutdown flag after an immediate request', () => {
  let flag;
  before(async () => {
    const handle = await bootRuntime();
    const frames = socketEvents(handle.baseUrl, { auth: { token: handle.token }, event: 'relay_shutdown_state' });
    try {
      const socket = await frames.connected;
      const stop = await handle.shutdown();
      await Promise.race([frames.closed, delay(5_000)]);
      flag = { socket, frames: frames.payloads, stop, output: handle.output() };
    } finally {
      frames.close();
      await handle.kill();
      handle.cleanup();
    }
  });

  it('tells a connected client it is shutting down', () => {
    assert.deepEqual(flag.socket, { connected: true, error: null });
    assert.equal(flag.stop.response.status, 200, flag.stop.response.body);
    assert.equal(flag.stop.code, 0, flag.output);
    const statuses = flag.frames.map((frame) => `${frame.status}:${frame.action}`);
    assert.equal(statuses[0], 'idle:null', JSON.stringify(flag.frames));
    assert.equal(statuses.at(-1), 'shutting_down:shutdown', JSON.stringify(flag.frames));
  });
});
