#!/usr/bin/env node
// Image session worker (kind `image`): a per-conversation Node process for a
// Qwen Image chat. It speaks the same relay contracts as the other workers
// but runs no agent and loads no agent SDK: every row goes to the relay's
// image routes (image-session-process.mjs), where the provider call, its
// cap, the booking and the reply run. The provider key stays in the relay.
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
import { buildSimpleSteeringState } from '../../shared/worker-runtime/simple-steering-state.mjs';
import { resolveBuildId } from '../../shared/build-id.mjs';
import { installWorkerLogFile } from '../../shared/worker-runtime/worker-log-file.mjs';
import { installWorkerCrashGuard } from '../../shared/worker-crash-guard.mjs';
import { createImageSessionRunner } from './image-session-process.mjs';

// Windows console launch: the launcher names the worker log, this copies
// stdout/stderr into it. A no-op wherever the launcher redirects instead.
installWorkerLogFile();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HEARTBEAT_MS = 10_000;
// What this worker is, said in every heartbeat and socket hello: the kind
// the launch service starts it as (COPILOT_WEB_RELAY_WORKER_KIND).
const WORKER_KIND = 'image';

function parseSessionIdArg(argv = process.argv) {
  const index = argv.indexOf('--session-id');
  if (index !== -1 && argv[index + 1]) return String(argv[index + 1]).trim();
  const inline = argv.find((arg) => String(arg || '').startsWith('--session-id='));
  if (inline) return String(inline.split('=')[1] || '').trim();
  return String(process.env.SESSION_ID || '').trim();
}

function dbg(...parts) {
  const timestamp = new Date().toISOString();
  console.log(`[image-worker ${timestamp}]`, ...parts);
}

async function main() {
  const sdkSessionId = parseSessionIdArg();
  if (!sdkSessionId) {
    console.error('image-session-worker: missing --session-id');
    process.exit(2);
  }

  const configPath = String(process.env.COPILOT_WEB_RELAY_CONFIG || '').trim()
    || path.resolve(__dirname, '..', 'config.json');
  // The code this process started on, read once and kept for its whole life
  // (the relay recycles a worker whose build differs from its own).
  const buildId = resolveBuildId(path.resolve(__dirname, '..', '..')).id;
  const serverUrl = resolveRelayServerUrl({ configPath });
  // This session's agent token (OAR_AGENT_TOKEN), bound to its conversation.
  const token = loadAgentToken({ env: process.env, configPath, conversationId: sdkSessionId });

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

  let keepalive = null;
  const runner = createImageSessionRunner({ api, dbg, onActivity: () => keepalive?.nudge() });

  let heartbeatTimer = null;
  const heartbeat = createHeartbeatController({
    api,
    buildId,
    workerKind: WORKER_KIND,
    pollMs: HEARTBEAT_MS,
    getSessionReady: () => true,
    getHeartbeatTimer: () => heartbeatTimer,
    setHeartbeatTimer: (timer) => { heartbeatTimer = timer; },
    // The lease: the running image rows.
    getActiveQueueMessageId: () => runner.getActiveQueueMessageId(),
    // No steering; the snapshot says only when the relay may replace this
    // worker: never while an image row runs.
    getSteeringState: () => buildSimpleSteeringState({
      activeAttempt: runner.getActiveQueueAttempts()[0] || null,
      turnActive: runner.isTurnActive(),
    }),
    getHeldResultIds: () => runner.finishedTurns.heldIds(),
    onAnswered: () => runner.finishedTurns.retryNow(),
  });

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
    finishedTurns: runner.finishedTurns,
    onDeliver: async (pending, reason) => {
      dbg('queue.deliver received', `reason=${reason}`, `msgId=${pending?.message?.id || 'none'}`);
      try {
        return await runner.handlePendingPayload(pending);
      } catch (error) {
        dbg('image row handling failed', error?.message || String(error));
        return false;
      }
    },
    onStopRequested: (reason) => shutdown(reason),
  });
  keepalive = createWorkerKeepalive({ heartbeat, link: wsLink, busyMs: HEARTBEAT_MS });

  const shutdown = async (signal) => {
    dbg(`shutting down (${signal})`);
    try { wsLink.stop(); } catch {}
    try { keepalive.stop(); } catch {}
    try { heartbeat.stopHeartbeat(); } catch {}
    try { await runner.dispose(); } catch {}
    process.exit(0);
  };
  process.on('SIGTERM', () => { shutdown('SIGTERM'); });
  process.on('SIGINT', () => { shutdown('SIGINT'); });
  installWorkerCrashGuard({
    api,
    workerName: 'image-session-worker',
    getActiveQueueMessageIds: () => runner.getActiveQueueAttempts(),
  });

  dbg(`starting session=${sdkSessionId.slice(0, 8)} server=${serverUrl} build=${buildId || 'unknown'}`);
  keepalive.start();
  wsLink.start();
}

main().catch((error) => {
  console.error('image-session-worker fatal:', error?.stack || error?.message || error);
  process.exit(1);
});
