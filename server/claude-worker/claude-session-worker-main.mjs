// The body of the Claude session worker (claude-session-worker.mjs) and of the
// DeepSeek one (../deepseek-worker/deepseek-session-worker.mjs): a
// per-conversation Node process that speaks the same relay contracts as the
// Copilot CLI workers (worker WebSocket, heartbeat, control polling, activity
// channels) and executes turns through the Claude Agent SDK. A `backend`
// (null for Claude) points the CLI elsewhere; see claude-session-process.mjs.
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
import { createControlPoller } from '../../shared/control-poller.mjs';
import { resolveDeliveredAutoCompactWindow } from '../../shared/auto-compact-window.mjs';
import { resolveDeliveredThinking } from '../../shared/claude-thinking.mjs';
import { resolveDeliveredAttribution } from '../../shared/claude-attribution.mjs';
import {
  DEFAULT_CLAUDE_BACKGROUND_COMMAND_LIMIT_MS,
  resolveDeliveredClaudeBackgroundCommandLimitMs,
} from '../../shared/claude-background-command-limit.mjs';
import { resolveDeliveredSafeFolders } from '../../shared/claude-safe-folders.mjs';
import { DEFAULT_SAFETY_CHECK_TIMEOUT_MS, resolveDeliveredSafetyCheckTimeoutMs } from '../../shared/question-timeout.mjs';
import { installWorkerCrashGuard } from '../../shared/worker-crash-guard.mjs';
import { createClaudeSessionRunner } from './claude-session-process.mjs';
import { startClaudeSession } from './claude-sdk-adapter.mjs';
import { toolsPolicyFromEnv } from './claude-decision-tools.mjs';
import { resolveDeliveredMcpGateway, resolveDeliveredSessionTools, sessionToolsFromEnv } from './claude-session-tools.mjs';
import { reconnectProcessGateway } from './claude-mcp-servers.mjs';
import { STEP_TOKEN_ENV } from '../../shared/relay-credentials.mjs';
import { createRunnerLinkBridge, failSettlingRowsOnShutdown } from './claude-worker-link-wiring.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HEARTBEAT_MS = 10_000;

function parseSessionIdArg(argv = process.argv) {
  const index = argv.indexOf('--session-id');
  if (index !== -1 && argv[index + 1]) return String(argv[index + 1]).trim();
  const inline = argv.find((arg) => String(arg || '').startsWith('--session-id='));
  if (inline) return String(inline.split('=')[1] || '').trim();
  return String(process.env.SESSION_ID || '').trim();
}

export async function runClaudeSessionWorker({
  // The log line prefix and the name the crash guard reports.
  logTag = 'claude-worker',
  workerName = 'claude-session-worker',
  // The model of a session whose delivery names none.
  defaultModel = String(process.env.CLAUDE_RELAY_MODEL || '').trim(),
  // Where the CLI's turns go and what it reports; null is Anthropic's API
  // through the host's Claude login.
  backend = null,
} = {}) {
  const dbg = (...parts) => {
    const timestamp = new Date().toISOString();
    console.log(`[${logTag} ${timestamp}]`, ...parts);
  };
  const sdkSessionId = parseSessionIdArg();
  if (!sdkSessionId) {
    console.error(`${workerName}: missing --session-id`);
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
  // A step_result-only session: its policy and its step token, read
  // once at the start; the token then leaves the environment, so no child
  // process inherits it.
  const toolsPolicy = toolsPolicyFromEnv(process.env);
  const stepToken = String(process.env[STEP_TOKEN_ENV] || '').trim();
  delete process.env[STEP_TOKEN_ENV];
  const cwd = String(process.env.COPILOT_WORKSPACE_ROOT || '').trim() || process.cwd();
  const pathToClaudeCodeExecutable = String(process.env.CLAUDE_CODE_EXECUTABLE || '').trim();
  // How long background tasks alone may keep the CLI process alive (0 = no
  // limit). Seeded from the environment; refreshed from every delivery payload
  // so the settings slider applies without a worker restart.
  let backgroundTaskTimeoutMs = Number(process.env.CLAUDE_RELAY_BACKGROUND_TASK_TIMEOUT_MS) || 0;
  // Per-conversation auto-compact window (token count, null = Auto); arrives
  // piggybacked on each queue delivery, like the timeouts above.
  let autoCompactWindow = null;
  // Per-conversation thinking control ({enabled: bool|null, display}); same
  // piggyback. enabled null = host default; display defaults to 'summarized'
  // (today's behavior — visible thought bubbles).
  let thinking = resolveDeliveredThinking(null, null);
  // What this session's commits and PRs say; same piggyback. null = the
  // CLI's own attribution (vanilla).
  let attribution = null;
  // How long a backgrounded Bash command may run without its own timeout;
  // same piggyback, applied when the CLI process is next spawned.
  let backgroundCommandLimitMs = DEFAULT_CLAUDE_BACKGROUND_COMMAND_LIMIT_MS;
  // The relay's safe folders (Settings → Security); same piggyback, read at
  // each person-only ask. None until the first delivery.
  let safeFolders = null;
  // How long its Safety check cards wait (ms); same piggyback, read at each ask.
  let safetyCheckTimeoutMs = DEFAULT_SAFETY_CHECK_TIMEOUT_MS;
  // The session's tool selection: OAR_SESSION_TOOLS at launch, then the same
  // piggyback. A policy session ignores it (its launch path is stricter).
  let sessionTools = sessionToolsFromEnv(process.env);
  // The MCP servers it has on, through the relay's gateway (null: none);
  // same piggyback, applied at spawn (a change respawns an idle CLI).
  let mcpGateway = null;

  const getHeaders = () => ({
    'X-Relay-Process-Pid': String(process.pid),
    'X-Relay-Parent-Pid': String(process.ppid),
    'X-Relay-Session-Id': sdkSessionId,
    'X-Relay-Conversation-Id': sdkSessionId,
  });
  const api = createApiClient({ serverUrl, token, getHeaders });
  // The step tool's client: the step token opens step_result alone.
  const stepApi = toolsPolicy && stepToken ? createApiClient({ serverUrl, token: stepToken, getHeaders }) : null;

  const controlPoller = createControlPoller({
    api,
    sdkSessionId,
    abortAckNote: 'claude query aborted',
    // Backgrounded subagents are SDK tasks; their relay run id is the
    // spawning tool_use id, which maps to a stoppable task id. (Late-bound:
    // controls only poll while a turn is live, well after turnRunner exists.)
    onAbortSubagent: (subagentRunId) => turnRunner.stopBackgroundTaskByToolUseId(subagentRunId),
    dbg,
  });
  const linkBridge = createRunnerLinkBridge();
  // Late-bound: the heartbeat controller is built after the runner.
  let heartbeat = null;
  const turnRunner = createClaudeSessionRunner({
    api,
    sdkSessionId,
    cwd,
    defaultModel,
    controlPoller,
    pathToClaudeCodeExecutable,
    backend,
    ...(toolsPolicy
      // Its gateway carries exactly the MCP servers its step names (none: no entry).
      ? { startClaudeSessionImpl: (options) => startClaudeSession({ ...options, toolsPolicy, stepApi }), getMcpGateway: () => mcpGateway }
      // A backend may narrow the selection (a bridge provider's levers turn
      // relay_tool or preview off), never widen it.
      : { getSessionTools: () => (typeof backend?.sessionTools === 'function' ? backend.sessionTools(sessionTools) : sessionTools), getMcpGateway: () => mcpGateway }),
    idleShutdownMs: Number(process.env.CLAUDE_RELAY_IDLE_SHUTDOWN_MS) > 0
      ? Number(process.env.CLAUDE_RELAY_IDLE_SHUTDOWN_MS)
      : undefined,
    // 0 disables the watchdog (matching the background-task timeout's
    // 0 = no-limit convention); unset/invalid falls back to the default.
    pendingDeliveredTimeoutMs: (() => {
      const raw = String(process.env.CLAUDE_RELAY_PENDING_DELIVERED_TIMEOUT_MS || '').trim();
      const parsed = Number(raw);
      return raw !== '' && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
    })(),
    getBackgroundTaskTimeoutMs: () => backgroundTaskTimeoutMs,
    // A backend may cap the window (a bridge provider's cost lever).
    getAutoCompactWindow: () => (typeof backend?.autoCompactWindow === 'function' ? backend.autoCompactWindow(autoCompactWindow) : autoCompactWindow),
    getThinking: () => thinking,
    getAttribution: () => attribution,
    getBackgroundCommandLimitMs: () => backgroundCommandLimitMs,
    getSafeFolders: () => safeFolders,
    getSafetyCheckTimeoutMs: () => safetyCheckTimeoutMs,
    // A readiness flip is a hold starting or ending (question card,
    // compaction, a turn-opening delivery): the steering snapshot changed
    // with it, so it goes out now rather than on the next 10 s heartbeat.
    onBackgroundTaskSetStale: () => heartbeat?.requestPulse(),
    onDeliveryReadinessChange: (ready) => {
      linkBridge.onDeliveryReadinessChange(ready);
      heartbeat?.requestPulse();
    },
    canHandBackHeldDelivery: () => linkBridge.canHandBackHeldDelivery(),
    dbg,
  });

  let heartbeatTimer = null;
  heartbeat = createHeartbeatController({
    api,
    buildId,
    // What this worker runs on: the relay hands it only rows of that billing.
    workerKind: turnRunner.workerKind,
    pollMs: HEARTBEAT_MS,
    getSessionReady: () => true,
    getHeartbeatTimer: () => heartbeatTimer,
    setHeartbeatTimer: (timer) => { heartbeatTimer = timer; },
    getActiveQueueMessageId: () => turnRunner.getActiveQueueMessageId(),
    // The runner reports { id, attemptId } entries; the heartbeat's claim
    // payload is id-only (its String() coercion would mangle an object), while
    // the crash guard below takes the entries whole so its requeues stay
    // fenced to this attempt.
    getActiveQueueMessageIds: () => turnRunner.getActiveQueueMessageIds().map((entry) => entry.id),
    // Composer steering snapshot. Holds reach the relay within a pulse window
    // (onDeliveryReadinessChange above) and a relay that just came up gets it
    // on its first hello; the periodic beat only backstops the rest.
    getSteeringState: () => turnRunner.steeringState(),
    // Consumed rows the runner could not fail itself; the relay fails them.
    getSettleFailed: () => turnRunner.getSettleFailed(),
    onSettleFailedHandled: (ids) => turnRunner.acknowledgeSettleFailed(ids),
    // The relay holds the task set in memory only: the digest of the live
    // task ids rides every beat, and a relay that is out of step (it
    // restarted, a post was lost) asks for the set again.
    getBackgroundTaskIds: () => turnRunner.backgroundTaskIds(),
    onResyncBackgroundTasks: () => turnRunner.resyncBackgroundTasks(),
    onAnswered: () => {
      // The relay answers again: results it could not take go now.
      turnRunner.finishedTurns.retryNow();
      return turnRunner.flushKeptTaskSettles();
    },
    getKeptPostCount: () => turnRunner.keptTaskSettleCount?.() || 0,
    getHeldResultIds: () => turnRunner.finishedTurns.heldIds(),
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
    getSessionReady: () => true,
    // Mid-turn steering: while a turn is running and the runner can absorb
    // another message into it, the link keeps signalling readiness, so a
    // message sent while Claude is thinking is pushed into the live turn
    // instead of waiting for the result (docs/plans/2026-09-19-claude-mid-
    // turn-steering.md).
    getSteeringReady: () => turnRunner.canAcceptSteering(),
    // A hold (open question card, compaction, adoption) suppresses readiness
    // even between deliveries — a delivery drawn into it is only handed back.
    getDeliveryHeld: () => turnRunner.isDeliveryHeld(),
    // A relay that just (re)started knows nothing of this worker until it
    // heartbeats; the composer's steering snapshot rides that beat, and so
    // does the digest that makes the relay ask for the background tasks.
    // The CLI may have marked the gateway's servers failed while the relay
    // was away: it reconnects them once (claude-mcp-servers.mjs).
    onServerHello: () => { heartbeat.requestPulse(); void reconnectProcessGateway(turnRunner._getProcess?.(), dbg); },
    getSessionId: () => sdkSessionId,
    getPid: () => process.pid,
    workerKind: turnRunner.workerKind,
    buildId,
    finishedTurns: turnRunner.finishedTurns,
    onDeliver: async (pending, reason) => {
      dbg('queue.deliver received', `reason=${reason}`, `msgId=${pending?.message?.id || 'none'}`);
      const deliveredTimeout = Number(pending?.settings?.backgroundTaskTimeoutMs);
      if (Number.isFinite(deliveredTimeout) && deliveredTimeout >= 0) {
        backgroundTaskTimeoutMs = deliveredTimeout;
      }
      // Absent (an older relay) leaves the last known value alone; an explicit
      // null is the user choosing Auto and must clear the pin.
      autoCompactWindow = resolveDeliveredAutoCompactWindow(autoCompactWindow, pending?.settings);
      // Same presence semantics as the window: absent keys (an older relay)
      // keep the last known state; an explicit null on thinkingEnabled is the
      // user choosing Host default.
      thinking = resolveDeliveredThinking(thinking, pending?.settings);
      attribution = resolveDeliveredAttribution(attribution, pending?.settings);
      backgroundCommandLimitMs = resolveDeliveredClaudeBackgroundCommandLimitMs(backgroundCommandLimitMs, pending?.settings);
      safeFolders = resolveDeliveredSafeFolders(safeFolders, pending?.settings);
      safetyCheckTimeoutMs = resolveDeliveredSafetyCheckTimeoutMs(safetyCheckTimeoutMs, pending?.settings);
      sessionTools = resolveDeliveredSessionTools(sessionTools, pending?.settings);
      mcpGateway = resolveDeliveredMcpGateway(mcpGateway, pending?.settings);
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
        const taskId = String(control?.taskId || '').trim();
        dbg('stop background task control', taskId);
        await turnRunner.stopBackgroundTask(taskId);
        return;
      }
      if (type === 'task_output_snapshot') {
        // A console opened on a shell task with no output file: the CLI's
        // last 8 KiB goes to the relay, which serves it as a static tail.
        const taskId = String(control?.taskId || '').trim();
        dbg('task output snapshot control', taskId);
        await turnRunner.snapshotTaskOutput(taskId);
        return;
      }
      dbg('unknown worker control ignored', type || '(none)');
    },
    // The relay asks this worker to stop before it ends it by force: the
    // shutdown SIGTERM runs, dispose hooks and all.
    onStopRequested: (reason) => shutdown(reason),
  });
  keepalive = createWorkerKeepalive({ heartbeat, link: wsLink, busyMs: HEARTBEAT_MS });
  linkBridge.attach(wsLink);

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    dbg(`shutting down (${signal})`);
    try { wsLink.stop(); } catch {}
    try { keepalive.stop(); } catch {}
    try { heartbeat.stopHeartbeat(); } catch {}
    try { controlPoller.stop(); } catch {}
    // Consumed steers still settling must fail, not be left for dead-worker
    // recovery to requeue and run twice (same 2 s cap as the crash guard).
    try {
      const failed = await failSettlingRowsOnShutdown({ api, runner: turnRunner, timeoutMs: 2_000 });
      if (failed) dbg(`failed ${failed} settling row(s) before exit`);
    } catch {}
    // Hard-close the persistent CLI process; a worker teardown cannot save
    // its background tasks, and the orphan-notification replay on the next
    // resume reports whatever they left behind.
    try { turnRunner.shutdown({ graceful: false }); } catch {}
    process.exit(0);
  };
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  installWorkerCrashGuard({
    api,
    workerName,
    getActiveQueueMessageIds: () => turnRunner.getActiveQueueMessageIds(),
    onBeforeExit: () => { try { turnRunner.shutdown({ graceful: false }); } catch {} },
  });

  dbg(`starting session=${sdkSessionId.slice(0, 8)} server=${serverUrl} cwd=${cwd} model=${defaultModel || 'default'}${backend ? ` backend=${backend.id}` : ''} build=${buildId || 'unknown'}`);
  keepalive.start();
  wsLink.start();
}
