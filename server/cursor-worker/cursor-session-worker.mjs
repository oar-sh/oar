#!/usr/bin/env node
// Cursor session worker: a per-conversation Node process that speaks the same
// relay contracts as the Copilot CLI workers (worker WebSocket, heartbeat,
// control polling, activity channels) but executes turns through the Cursor
// SDK using an API key from the environment.
import path from 'path';
import { fileURLToPath } from 'url';

import {
  loadAgentToken,
  resolveRelayServerUrl,
} from '../../shared/worker-runtime/config-loader.mjs';
import { createApiClient } from '../../shared/worker-runtime/api-client.mjs';
import { createWorkerWebSocketLink } from '../../shared/worker-runtime/worker-websocket-link.mjs';
import { createHeartbeatController } from '../../shared/worker-runtime/heartbeat.mjs';
import { createWorkerKeepalive } from '../../shared/worker-runtime/worker-keepalive.mjs';
import { resolveBuildId } from '../../shared/build-id.mjs';
import { installWorkerLogFile } from '../../shared/worker-runtime/worker-log-file.mjs';
import { createControlPoller } from '../../shared/control-poller.mjs';
import { installWorkerCrashGuard } from '../../shared/worker-crash-guard.mjs';
import { createCursorTurnRunner } from './cursor-turn-runner.mjs';
import { buildCursorSteeringState } from './cursor-worker-steering.mjs';
import { resolveCursorSessionStoreDir } from '../services/cursor-session-root-service.mjs';
import { resolveDeliveredSessionTools, sessionToolsFromEnv } from '../claude-worker/claude-session-tools.mjs';

// Windows console launch: the launcher names the worker log, this copies
// stdout/stderr into it. A no-op wherever the launcher redirects instead.
installWorkerLogFile();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HEARTBEAT_MS = 10_000;
// What this worker is, said in every heartbeat and socket hello: the kind
// the launch service starts it as (COPILOT_WEB_RELAY_WORKER_KIND).
const WORKER_KIND = 'cursor';

function parseSessionIdArg(argv = process.argv) {
  const index = argv.indexOf('--session-id');
  if (index !== -1 && argv[index + 1]) return String(argv[index + 1]).trim();
  const inline = argv.find((arg) => String(arg || '').startsWith('--session-id='));
  if (inline) return String(inline.split('=')[1] || '').trim();
  return String(process.env.SESSION_ID || '').trim();
}

function dbg(...parts) {
  const timestamp = new Date().toISOString();
  console.log(`[cursor-worker ${timestamp}]`, ...parts);
}

async function main() {
  const sdkSessionId = parseSessionIdArg();
  if (!sdkSessionId) {
    console.error('cursor-session-worker: missing --session-id');
    process.exit(2);
  }

  const configPath = String(process.env.COPILOT_WEB_RELAY_CONFIG || '').trim()
    || path.resolve(__dirname, '..', 'config.json');
  // The code this process started on, read once from the repo root and kept
  // for its whole life: the relay recycles a worker whose build differs from
  // its own, and a tree that moves on under us must not change our answer.
  const buildId = resolveBuildId(path.resolve(__dirname, '..', '..')).id;
  const serverUrl = resolveRelayServerUrl({ configPath });
  // This session's agent token (OAR_AGENT_TOKEN), bound to its conversation.
  const token = loadAgentToken({ env: process.env, configPath, conversationId: sdkSessionId });
  const cwd = String(process.env.COPILOT_WORKSPACE_ROOT || '').trim() || process.cwd();
  const defaultModel = String(process.env.CURSOR_RELAY_MODEL || '').trim();
  const apiKey = String(process.env.CURSOR_API_KEY || '').trim();
  if (!apiKey) {
    // Not fatal: the first turn surfaces cursor.authentication_failed with a
    // renewal hint, which is more visible to the user than a dead worker.
    console.warn('cursor-session-worker: CURSOR_API_KEY is not set; turns will fail until it is provided');
  }
  // `$CURSOR_AGENT_STORE_DIR`, else `cursor-agents` in the relay's data dir:
  // the same folder the relay's Session root looks in.
  const storeDir = resolveCursorSessionStoreDir({
    env: process.env,
    serverDir: path.resolve(__dirname, '..'),
    configPath,
    sdkSessionId,
  });

  const api = createApiClient({
    serverUrl,
    token,
    getHeaders: () => ({
      'X-Relay-Process-Pid': String(process.pid),
      'X-Relay-Parent-Pid': String(process.ppid),
      'X-Relay-Session-Id': sdkSessionId,
      'X-Relay-Conversation-Id': sdkSessionId,
    }),
  });

  const controlPoller = createControlPoller({ api, sdkSessionId, abortAckNote: 'cursor run cancelled', dbg });
  // The session's tool selection: OAR_SESSION_TOOLS at launch, then the map
  // of every delivery; a changed one rebuilds the agent handle before its turn.
  let sessionTools = sessionToolsFromEnv(process.env);
  const turnRunner = createCursorTurnRunner({
    api,
    sdkSessionId,
    cwd,
    defaultModel,
    apiKey,
    storeDir,
    controlPoller,
    getSessionTools: () => sessionTools,
    dbg,
  });

  let heartbeatTimer = null;
  const heartbeat = createHeartbeatController({
    api,
    buildId,
    workerKind: WORKER_KIND,
    pollMs: HEARTBEAT_MS,
    getSessionReady: () => true,
    getHeartbeatTimer: () => heartbeatTimer,
    setHeartbeatTimer: (timer) => { heartbeatTimer = timer; },
    getActiveQueueMessageId: () => turnRunner.getActiveQueueMessageId(),
    // No steering here; the snapshot tells the relay when it may replace
    // this worker: between turns (the agent handle is rebuilt on demand).
    getSteeringState: () => buildCursorSteeringState(turnRunner),
    // Results the relay could not take yet: named on every beat, and posted
    // again as soon as the relay answers one.
    getHeldResultIds: () => turnRunner.finishedTurns.heldIds(),
    onAnswered: () => turnRunner.finishedTurns.retryNow(),
  });

  // One timer for the heartbeat and the socket's readiness refresh: 10 s
  // while working, 30 s while idle on a relay that allows it.
  let keepalive = null;
  const wsLink = createWorkerWebSocketLink({
    serverUrl,
    readyRefreshMs: 0,
    onRelayFrame: () => keepalive?.nudge(),
    token,
    dbg,
    buildId,
    getSessionReady: () => true,
    getSessionId: () => sdkSessionId,
    getPid: () => process.pid,
    workerKind: WORKER_KIND,
    finishedTurns: turnRunner.finishedTurns,
    onDeliver: async (pending, reason) => {
      dbg('queue.deliver received', `reason=${reason}`, `msgId=${pending?.message?.id || 'none'}`);
      sessionTools = resolveDeliveredSessionTools(sessionTools, pending?.settings);
      try {
        return await turnRunner.handlePendingPayload(pending);
      } catch (error) {
        dbg('turn handling failed', error?.message || String(error));
        return false;
      }
    },
    // The relay asks this worker to stop before it ends it by force: the
    // shutdown SIGTERM runs, dispose hooks and all.
    onStopRequested: (reason) => shutdown(reason),
  });
  keepalive = createWorkerKeepalive({ heartbeat, link: wsLink, busyMs: HEARTBEAT_MS });

  const shutdown = async (signal) => {
    dbg(`shutting down (${signal})`);
    try { wsLink.stop(); } catch {}
    try { keepalive.stop(); } catch {}
    try { heartbeat.stopHeartbeat(); } catch {}
    try { controlPoller.stop(); } catch {}
    // The agent handle owns a SQLite store; close it before exiting — but
    // bounded: a dispose that hangs must never leave the process ignoring the
    // supervisor's SIGTERM (the exit path has to be as reliable as the Claude
    // worker's synchronous one).
    try {
      await Promise.race([
        turnRunner.dispose(),
        new Promise((resolve) => {
          const timer = setTimeout(resolve, 3_000);
          timer.unref?.();
        }),
      ]);
    } catch {}
    process.exit(0);
  };
  process.on('SIGTERM', () => { shutdown('SIGTERM'); });
  process.on('SIGINT', () => { shutdown('SIGINT'); });
  installWorkerCrashGuard({
    api,
    workerName: 'cursor-session-worker',
    getActiveQueueMessageIds: () => [turnRunner.getActiveQueueAttempt()],
  });

  dbg(`starting session=${sdkSessionId.slice(0, 8)} server=${serverUrl} cwd=${cwd} model=${defaultModel || 'default'} build=${buildId || 'unknown'}`);
  keepalive.start();
  wsLink.start();
}

main().catch((error) => {
  console.error('cursor-session-worker fatal:', error?.stack || error?.message || error);
  process.exit(1);
});
