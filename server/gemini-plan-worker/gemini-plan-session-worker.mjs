#!/usr/bin/env node
// Gemini (Google AI plan) session worker: a per-conversation Node process that
// speaks the relay's worker contracts and runs each turn through the user's
// own, unmodified `agy acp` (ACP over stdio). agy runs its own agent loop.
//
// The launch service (G4) starts it with COPILOT_WEB_RELAY_WORKER_KIND
// 'gemini-plan' and these variables:
//   GEMINI_PLAN_RELAY_MODEL   the conversation's model id (may be empty)
//   GEMINI_PLAN_AGY_PATH      the settings' agy path override (may be empty)
//   GEMINI_PLAN_PIN_COPY      '1' to run the read-only pinned copy
//   COPILOT_WEB_RELAY_DATA_DIR  the relay's data dir (agy's private home lives there)
import path from 'path';
import { fileURLToPath } from 'url';

import { loadAgentToken, resolveRelayServerUrl } from '../../shared/worker-runtime/config-loader.mjs';
import { createApiClient } from '../../shared/worker-runtime/api-client.mjs';
import { createWorkerWebSocketLink } from '../../shared/worker-runtime/worker-websocket-link.mjs';
import { createHeartbeatController } from '../../shared/worker-runtime/heartbeat.mjs';
import { createWorkerKeepalive } from '../../shared/worker-runtime/worker-keepalive.mjs';
import { resolveBuildId } from '../../shared/build-id.mjs';
import { installWorkerLogFile } from '../../shared/worker-runtime/worker-log-file.mjs';
import { createControlPoller } from '../../shared/control-poller.mjs';
import { installWorkerCrashGuard } from '../../shared/worker-crash-guard.mjs';
import { resolveDeliveredMcpGateway, resolveDeliveredSessionTools, sessionToolsFromEnv } from '../claude-worker/claude-session-tools.mjs';
import { GEMINI_PLAN_ROUTES, createGeminiPlanTurnRunner } from './gemini-plan-turn-runner.mjs';
import { createGeminiPlanToolHooks, prepareGeminiPlanWorkerEnv } from './gemini-plan-tool-hooks.mjs';
import { buildGeminiPlanSteeringState } from './gemini-plan-steering.mjs';
import { scrubAgyText } from './agy-host-interface.mjs';
import { resolveDeliveredThinking } from '../../shared/claude-thinking.mjs';

installWorkerLogFile();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HEARTBEAT_MS = 10_000;
const WORKER_KIND = 'gemini-plan';

function parseSessionIdArg(argv = process.argv) {
  const index = argv.indexOf('--session-id');
  if (index !== -1 && argv[index + 1]) return String(argv[index + 1]).trim();
  const inline = argv.find((arg) => String(arg || '').startsWith('--session-id='));
  if (inline) return String(inline.split('=')[1] || '').trim();
  return String(process.env.SESSION_ID || '').trim();
}

// Every logged line goes through the host's scrub: agy's errors and stderr
// may carry a code or a token.
function dbg(...parts) {
  console.log(`[gemini-plan-worker ${new Date().toISOString()}]`, ...parts.map((part) => (typeof part === 'string' ? scrubAgyText(part) : part)));
}

async function main() {
  const sdkSessionId = parseSessionIdArg();
  if (!sdkSessionId) {
    console.error('gemini-plan-session-worker: missing --session-id');
    process.exit(2);
  }
  const configPath = String(process.env.COPILOT_WEB_RELAY_CONFIG || '').trim()
    || path.resolve(__dirname, '..', 'config.json');
  const buildId = resolveBuildId(path.resolve(__dirname, '..', '..')).id;
  const serverUrl = resolveRelayServerUrl({ configPath });
  const token = loadAgentToken({ env: process.env, configPath, conversationId: sdkSessionId });
  // A step_result-only session (OAR_TOOLS_POLICY): the permission policy
  // allows relay_tool's step_result alone. The step token is no business of
  // agy's: it leaves this process's environment before agy is spawned.
  const { toolsPolicy, launchEnv } = prepareGeminiPlanWorkerEnv(process.env);
  const cwd = String(process.env.COPILOT_WORKSPACE_ROOT || '').trim() || process.cwd();
  const defaultModel = String(process.env.GEMINI_PLAN_RELAY_MODEL || '').trim();
  const launchOptions = {
    settings: {
      agyPath: String(process.env.GEMINI_PLAN_AGY_PATH || '').trim(),
      pinCopy: String(process.env.GEMINI_PLAN_PIN_COPY || '').trim() === '1',
    },
    dataDir: String(process.env.COPILOT_WEB_RELAY_DATA_DIR || '').trim(),
    env: launchEnv,
    platform: process.platform,
  };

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
  const controlPoller = createControlPoller({ api, sdkSessionId, abortAckNote: 'gemini run cancelled', dbg });
  let heartbeat = null;
  let sessionTools = sessionToolsFromEnv(process.env);
  let thinking = null;
  // The MCP servers it has on, through the relay's gateway (delivered; a
  // changed set changes the ACP entries, which restarts agy before the turn).
  let mcpGateway = null;
  const toolHooks = createGeminiPlanToolHooks({
    conversationId: sdkSessionId,
    env: launchEnv,
    getSessionTools: () => sessionTools,
    getMcpGateway: () => mcpGateway,
    toolsPolicy,
    dbg,
  });
  const turnRunner = createGeminiPlanTurnRunner({
    api,
    sdkSessionId,
    cwd,
    defaultModel,
    launchOptions,
    controlPoller,
    getSessionTools: () => sessionTools,
    getThinking: () => thinking,
    // agy answered -32000: the relay's settings service marks the login
    // signed out, so Settings and the picker show "Sign in" again.
    onSignedOut: () => api('POST', GEMINI_PLAN_ROUTES.signedOut, { conversationId: sdkSessionId }),
    ...toolHooks.runnerOptions,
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
    onAnswered: () => { turnRunner.finishedTurns.retryNow(); },
    getHeldResultIds: () => turnRunner.finishedTurns.heldIds(),
    getSteeringState: () => buildGeminiPlanSteeringState(turnRunner),
  });

  let keepalive = null;
  const wsLink = createWorkerWebSocketLink({
    serverUrl,
    readyRefreshMs: 0,
    onRelayFrame: () => keepalive?.nudge(),
    token,
    dbg,
    buildId,
    getSessionReady: () => true,
    // Steers: a delivery while a turn runs goes into it as a second prompt.
    getSteeringReady: () => !turnRunner.isTurnActive() || turnRunner.canSteer(),
    getDeliveryHeld: () => turnRunner.isTurnActive() && !turnRunner.canSteer(),
    onServerHello: () => heartbeat.requestPulse(),
    getSessionId: () => sdkSessionId,
    getPid: () => process.pid,
    workerKind: WORKER_KIND,
    finishedTurns: turnRunner.finishedTurns,
    onDeliver: async (pending, reason) => {
      dbg('queue.deliver received', `reason=${reason}`, `msgId=${pending?.message?.id || 'none'}`);
      const ceiling = Number(pending?.settings?.turnCeilingMs);
      if (Number.isFinite(ceiling) && ceiling >= 0) turnRunner.setTurnCeilingMs(ceiling);
      sessionTools = resolveDeliveredSessionTools(sessionTools, pending?.settings);
      thinking = resolveDeliveredThinking(thinking, pending?.settings);
      mcpGateway = resolveDeliveredMcpGateway(mcpGateway, pending?.settings);
      try {
        return await turnRunner.handlePendingPayload(pending);
      } catch (error) {
        dbg('turn handling failed', error?.message || String(error));
        return false;
      }
    },
    onControl: async (control) => {
      dbg('unknown worker control ignored', String(control?.type || '').trim() || '(none)');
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
    try {
      await Promise.race([
        turnRunner.dispose(),
        new Promise((resolve) => { const timer = setTimeout(resolve, 3_000); timer.unref?.(); }),
      ]);
    } catch {}
    process.exit(0);
  };
  process.on('SIGTERM', () => { shutdown('SIGTERM'); });
  process.on('SIGINT', () => { shutdown('SIGINT'); });
  installWorkerCrashGuard({
    api,
    workerName: 'gemini-plan-session-worker',
    getActiveQueueMessageIds: () => [turnRunner.getActiveQueueAttempt()],
  });

  dbg(`starting session=${sdkSessionId.slice(0, 8)} model=${defaultModel || 'default'} build=${buildId || 'unknown'}`);
  keepalive.start();
  wsLink.start();
}

main().catch((error) => {
  console.error('gemini-plan-session-worker fatal:', error?.stack || error?.message || error);
  process.exit(1);
});
