#!/usr/bin/env node
// Grok session worker: a per-conversation Node process that speaks the same
// relay contracts as the Claude/Cursor workers but executes turns through the
// Grok CLI ACP surface (grok agent stdio).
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
import { createGrokTurnRunner } from './grok-turn-runner.mjs';
import { buildGrokSteeringState } from './grok-worker-steering.mjs';
import { createGrokTaskPublisher } from './grok-background-tasks.mjs';
import { resolveDeliveredMcpGateway, resolveDeliveredSessionTools, sessionToolsFromEnv } from '../claude-worker/claude-session-tools.mjs';

// Windows console launch: the launcher names the worker log, this copies
// stdout/stderr into it. A no-op wherever the launcher redirects instead.
installWorkerLogFile();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HEARTBEAT_MS = 10_000;
// What this worker is, said in every heartbeat and socket hello: the kind
// the launch service starts it as (COPILOT_WEB_RELAY_WORKER_KIND).
const WORKER_KIND = 'grok';

function parseSessionIdArg(argv = process.argv) {
  const index = argv.indexOf('--session-id');
  if (index !== -1 && argv[index + 1]) return String(argv[index + 1]).trim();
  const inline = argv.find((arg) => String(arg || '').startsWith('--session-id='));
  if (inline) return String(inline.split('=')[1] || '').trim();
  return String(process.env.SESSION_ID || '').trim();
}

function dbg(...parts) {
  const timestamp = new Date().toISOString();
  console.log(`[grok-worker ${timestamp}]`, ...parts);
}

async function main() {
  const sdkSessionId = parseSessionIdArg();
  if (!sdkSessionId) {
    console.error('grok-session-worker: missing --session-id');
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
  const defaultModel = String(process.env.GROK_RELAY_MODEL || '').trim();
  const command = String(process.env.GROK_CLI_COMMAND || process.env.GROK_COMMAND || 'grok').trim() || 'grok';
  const alwaysApprove = String(process.env.GROK_ALWAYS_APPROVE || '1').trim() !== '0';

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

  const controlPoller = createControlPoller({
    api,
    sdkSessionId,
    abortAckNote: 'grok run cancelled',
    dbg,
  });
  // Late-bound: the heartbeat controller is built after the runner.
  let heartbeat = null;
  // The agent's terminals, published as background tasks with a console
  // (spooled output), a Stop and a settle notice.
  const taskPublisher = createGrokTaskPublisher({
    api,
    sdkSessionId,
    onBackgroundTaskSetStale: () => heartbeat?.requestPulse(),
    // Late-bound: the runner is built next.
    activeTurnId: () => turnRunner.getActiveQueueMessageId(),
    dbg,
  });
  // The session's tool selection: OAR_SESSION_TOOLS at launch, then the map
  // of every delivery; a changed one restarts the CLI before its turn.
  let sessionTools = sessionToolsFromEnv(process.env);
  // The MCP servers it has on, through the relay's gateway (delivered); a
  // changed set restarts the CLI before its turn, like the selection.
  let mcpGateway = null;
  const turnRunner = createGrokTurnRunner({
    api,
    sdkSessionId,
    cwd,
    defaultModel,
    command,
    alwaysApprove,
    controlPoller,
    taskPublisher,
    getSessionTools: () => sessionTools,
    getMcpGateway: () => mcpGateway,
    dbg,
  });

  let heartbeatTimer = null;
  heartbeat = createHeartbeatController({
    api,
    buildId,
    workerKind: WORKER_KIND,
    pollMs: HEARTBEAT_MS,
    getSessionReady: () => true,
    getHeartbeatTimer: () => heartbeatTimer,
    setHeartbeatTimer: (timer) => { heartbeatTimer = timer; },
    getActiveQueueMessageId: () => turnRunner.getActiveQueueMessageId(),
    // The relay holds the task set in memory only: the live terminal ids
    // ride every beat, and a relay that is out of step asks for the set again.
    getBackgroundTaskIds: () => turnRunner.backgroundTaskIds(),
    onResyncBackgroundTasks: () => turnRunner.resyncBackgroundTasks(),
    onAnswered: () => {
      // The relay answers again: results it could not take go now.
      turnRunner.finishedTurns.retryNow();
      return turnRunner.flushKeptTaskSettles();
    },
    getKeptPostCount: () => turnRunner.keptTaskSettleCount?.() || 0,
    getHeldResultIds: () => turnRunner.finishedTurns.heldIds(),
    // No steering here; the snapshot tells the relay when it may replace
    // this worker: no turn, and no open terminal (they end with the worker).
    getSteeringState: () => buildGrokSteeringState(turnRunner),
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
    // A relay that just (re)started learns of the terminals from the digest
    // on the next beat; ask for it now.
    onServerHello: () => heartbeat.requestPulse(),
    getSessionId: () => sdkSessionId,
    getPid: () => process.pid,
    workerKind: WORKER_KIND,
    finishedTurns: turnRunner.finishedTurns,
    onDeliver: async (pending, reason) => {
      dbg('queue.deliver received', `reason=${reason}`, `msgId=${pending?.message?.id || 'none'}`);
      const deliveredCeiling = Number(pending?.settings?.turnCeilingMs);
      if (Number.isFinite(deliveredCeiling) && deliveredCeiling >= 0) {
        turnRunner.setTurnCeilingMs?.(deliveredCeiling);
      }
      mcpGateway = resolveDeliveredMcpGateway(mcpGateway, pending?.settings);
      sessionTools = resolveDeliveredSessionTools(sessionTools, pending?.settings);
      try {
        return await turnRunner.handlePendingPayload(pending);
      } catch (error) {
        dbg('turn handling failed', error?.message || String(error));
        return false;
      }
    },
    onControl: async (control) => {
      const type = String(control?.type || '').trim();
      if (type === 'stop_background_task') {
        // The panel's Stop on a terminal row: kill its process.
        const taskId = String(control?.taskId || '').trim();
        dbg('stop background task control', taskId);
        turnRunner.stopBackgroundTask(taskId);
        return;
      }
      dbg('unknown worker control ignored', type || '(none)');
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
    try { taskPublisher.close(); } catch {}
    // Bounded: a hung ACP agent teardown must never leave the process
    // ignoring the supervisor's SIGTERM.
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
    workerName: 'grok-session-worker',
    getActiveQueueMessageIds: () => [turnRunner.getActiveQueueAttempt()],
  });

  dbg(`starting session=${sdkSessionId.slice(0, 8)} server=${serverUrl} cwd=${cwd} model=${defaultModel || 'default'} build=${buildId || 'unknown'}`);
  keepalive.start();
  wsLink.start();
}

main().catch((error) => {
  console.error('grok-session-worker fatal:', error?.stack || error?.message || error);
  process.exit(1);
});
