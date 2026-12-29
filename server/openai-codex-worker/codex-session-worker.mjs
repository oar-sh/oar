#!/usr/bin/env node
// OpenAI Codex session worker: a per-conversation Node process that speaks
// the relay's worker contracts and runs each turn through the pinned,
// verified `codex app-server` (JSON-RPC over stdio). Codex runs its own
// agent loop; OAR answers its approvals (codex-approvals.mjs).
//
// The launch (C4) starts it with COPILOT_WEB_RELAY_WORKER_KIND 'openai-codex'
// and:
//   MODEL_BRIDGE_API_KEY        the OpenAI key (the worker secret, through the
//                               owner-only secret file under tmux)
//   OPENAI_CODEX_RELAY_MODEL    the conversation's model id (may be empty)
//   OPENAI_CODEX_BASE_URL       the openai_base_url setting (may be empty)
//   COPILOT_WEB_RELAY_DATA_DIR  the relay's data dir (the chat's CODEX_HOME
//                               lives there)
// The key is read once and taken out of this process's environment before
// anything spawns: only the loopback tap (responses-tap.mjs) holds it. Codex
// gets the tap's address and a per-worker token, in thread/start's config.
//
// codex-plan (worker kind 'codex-plan', OPENAI_CODEX_MODE=plan): no key and
// no tap. Codex runs on the ChatGPT plan's sign-in in the shared plan home
// (resolveCodexPlanLaunch, codex-account.mjs) with its built-in openai
// provider; tokens come from thread/tokenUsage/updated (createCodexPlanUsageLedger).
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadAgentToken, resolveRelayServerUrl } from '../../shared/worker-runtime/config-loader.mjs';
import { createApiClient } from '../../shared/worker-runtime/api-client.mjs';
import { createWorkerWebSocketLink } from '../../shared/worker-runtime/worker-websocket-link.mjs';
import { createHeartbeatController } from '../../shared/worker-runtime/heartbeat.mjs';
import { createWorkerKeepalive } from '../../shared/worker-runtime/worker-keepalive.mjs';
import { installWorkerLogFile, installWorkerLogRedaction } from '../../shared/worker-runtime/worker-log-file.mjs';
import { isMainModule } from '../../shared/worker-runtime/is-main-module.mjs';
import { resolveBuildId } from '../../shared/build-id.mjs';
import { createControlPoller } from '../../shared/control-poller.mjs';
import { installWorkerCrashGuard } from '../../shared/worker-crash-guard.mjs';
import { STEP_TOKEN_ENV, TOOLS_POLICY_ENV } from '../../shared/relay-credentials.mjs';
import { CODEX_PLAN_MODE, CODEX_PLAN_PROVIDER_ID, CODEX_PLAN_WORKER_KIND, OPENAI_CODEX_CODES, OPENAI_CODEX_PROVIDER_ID, OPENAI_CODEX_SDK_ID, OPENAI_CODEX_WORKER_ENV, OPENAI_CODEX_WORKER_KIND } from '../../shared/openai-codex.mjs';
import { resolveDeliveredSessionTools, sessionToolsFromEnv } from '../claude-worker/claude-session-tools.mjs';
import { buildGeminiPlanSteeringState } from '../gemini-plan-worker/gemini-plan-steering.mjs';
import { OAR_MCP_TOOL_NAMES, buildOarMcpServerLaunch, isOarMcpServerDisabled, withOarMcpTools } from '../mcp/oar-mcp-server.mjs';
import { REMOTE_RELAY_TOOL_NAME } from '../../shared/remote-relay-tool-core.mjs';
import { findReadyAgentSdkDir, writeAgentSdkLease } from '../services/agent-sdk-paths.mjs';
import { startResponsesTap } from '../model-bridge/responses-tap.mjs';
import { codexThreadConfig, codexUntrustedProjects } from '../openai-codex/codex-config.mjs';
import { checkCodexSandbox, resolveCodexLaunch } from '../openai-codex/codex-launch.mjs';
import { CodexHostError, startCodexAppServer } from './app-server-client.mjs';
import { CODEX_WEB_KEY, isStepOnlyPolicy } from './codex-approvals.mjs';
import { CODEX_SUMMARY_STATE_FILE, codexKeyFingerprint, createCodexSummaryGate, createCodexTurnRunner } from './codex-turn-runner.mjs';
import { openaiCodexRoot } from '../openai-codex/codex-paths.mjs';
import { createCodexLingering } from './codex-lingering.mjs';
import { runCodexBillingResume } from './codex-billing-resume.mjs';
import { createGrokTaskPublisher } from '../grok-worker/grok-background-tasks.mjs';
import { createCodexPlanUsageLedger, createCodexSpendCapGate, createCodexUsageLedger, createSpendCapCheck } from './codex-usage.mjs';
import { resolveCodexPlanLaunch, scrubCodexAccountText } from '../openai-codex/codex-account.mjs';
import { resolveDeliveredThinking } from '../../shared/claude-thinking.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HEARTBEAT_MS = 10_000;
// relay_tool waits up to 600 s; Codex ends an MCP call after this.
export const CODEX_MCP_TOOL_TIMEOUT_SEC = 660;
export const CODEX_MCP_STARTUP_TIMEOUT_SEC = 30;

export const CODEX_WORKER_ENV = OPENAI_CODEX_WORKER_ENV;

// Stop on a background command row: Codex terminates its own terminal.
export const CODEX_TERMINATE_METHOD = 'thread/backgroundTerminals/terminate';
const CODEX_TERMINATE_TIMEOUT_MS = 10_000;

/** The worker controls the relay sends: the panel's Stop on a row. */
export function createCodexWorkerControl({ taskPublisher, dbg = () => {} }) {
  return async (control) => {
    const type = String(control?.type || '').trim();
    if (type === 'stop_background_task') {
      const taskId = String(control?.taskId || '').trim();
      dbg('stop background task control', taskId);
      return taskPublisher.stop(taskId);
    }
    dbg('unknown worker control ignored', type || '(none)');
    return false;
  };
}

/**
 * Takes the worker's settings out of `env`: the key, the step token and the
 * tools policy leave it, and so does every other OPENAI_* variable (no
 * endpoint, header or log setting of another tool reaches anything below).
 */
export function takeCodexWorkerEnv(env = process.env) {
  const plan = String(env[CODEX_WORKER_ENV.mode] || '').trim().toLowerCase() === CODEX_PLAN_MODE;
  const settings = {
    plan,
    // Plan mode takes no key and no endpoint, whatever the environment holds.
    apiKey: plan ? '' : String(env[CODEX_WORKER_ENV.apiKey] || '').trim(),
    model: String(env[CODEX_WORKER_ENV.model] || '').trim(),
    baseUrl: plan ? '' : String(env[CODEX_WORKER_ENV.baseUrl] || '').trim(),
    dataDir: String(env.COPILOT_WEB_RELAY_DATA_DIR || '').trim(),
    toolsPolicy: ['decision', 'none'].includes(String(env[TOOLS_POLICY_ENV] || '').trim()) ? String(env[TOOLS_POLICY_ENV]).trim() : '',
    // A billing switch's launch: the thread to resume before any work.
    billingResume: String(env[CODEX_WORKER_ENV.billingResume] || '').trim(),
  };
  delete env[CODEX_WORKER_ENV.apiKey];
  delete env[STEP_TOKEN_ENV];
  delete env[TOOLS_POLICY_ENV];
  for (const key of Object.keys(env)) if (key.startsWith('OPENAI_') || key.startsWith('CODEX_')) delete env[key];
  return settings;
}

/** The OAR tools a selection leaves on, in the server's order (step-only: relay_tool alone). */
export function codexOarToolsOn(tools, toolsPolicy = '') {
  if (isStepOnlyPolicy(toolsPolicy)) return [REMOTE_RELAY_TOOL_NAME];
  return OAR_MCP_TOOL_NAMES.filter((name) => tools?.[name] !== false);
}

/** Whether Codex's sub-agents are on: builtin.subagents, on unless the map turns it off (step-only: off). */
export function codexSubagentsOn(tools, toolsPolicy = '') {
  return !isStepOnlyPolicy(toolsPolicy) && tools?.['builtin.subagents'] !== false;
}

/**
 * thread/start's config for a selection: the tap token, OAR's MCP server
 * with the tools that are on (none when every OAR tool is off or the server
 * is switched off), web search per builtin.web and sub-agents per builtin.subagents.
 */
export function buildCodexThreadConfig({ tapToken, tools = null, toolsPolicy = '', mcpLaunch = null, dataDir = '', mode = 'key', projectDir = '' } = {}) {
  const extra = {
    web_search: !isStepOnlyPolicy(toolsPolicy) && tools?.[CODEX_WEB_KEY] !== false ? 'live' : 'disabled',
  };
  // The shared plan config.toml names no project: a plan chat marks its own
  // folder untrusted here (a key chat's config.toml does it, codex-config.mjs).
  if (mode === 'plan' && projectDir) extra.projects = codexUntrustedProjects(projectDir);
  // The shared plan config.toml has sub-agents off; a plan chat turns them on
  // here. A key chat's config.toml has the same value: it stands here too, so
  // a change makes the turn runner restart Codex (a new config key).
  extra['agents.enabled'] = codexSubagentsOn(tools, toolsPolicy);
  const on = codexOarToolsOn(tools, toolsPolicy);
  if (mcpLaunch && on.length) {
    const launch = withOarMcpTools(mcpLaunch, on);
    // Codex starts the server with its own environment, which holds nothing
    // of OAR's: the server finds its conversation's credential in the
    // relay's secrets file under the data dir.
    const env = { ...(launch.env || {}), ...(dataDir ? { COPILOT_WEB_RELAY_DATA_DIR: dataDir } : {}) };
    extra['mcp_servers.oar'] = {
      command: launch.command,
      args: launch.args,
      env,
      startup_timeout_sec: CODEX_MCP_STARTUP_TIMEOUT_SEC,
      tool_timeout_sec: CODEX_MCP_TOOL_TIMEOUT_SEC,
    };
  }
  return codexThreadConfig({ tapToken, extra, mode });
}

/**
 * The summary gate of a worker: by the key's fingerprint, kept on the relay
 * (openai-codex); in plan mode (no key, no tap) this worker's memory only.
 */
export function createCodexWorkerSummaryGate(settings, { dbg: log = () => {}, createGate = createCodexSummaryGate } = {}) {
  if (settings?.plan) return createGate({ dbg: log });
  return createGate({
    fingerprint: codexKeyFingerprint(settings?.apiKey),
    file: path.isAbsolute(settings?.dataDir || '') ? path.join(openaiCodexRoot(settings.dataDir), CODEX_SUMMARY_STATE_FILE) : '',
    dbg: log,
  });
}

/**
 * The loopback tap, only with a key and never in plan mode; null without one
 * (every key-mode turn is then refused with the key code and nothing spawns).
 */
export async function startCodexWorkerTap(settings, hooks = {}, { startTap = startResponsesTap } = {}) {
  if (settings?.plan || !settings?.apiKey) return null;
  return startTap({
    apiKey: settings.apiKey,
    ...(settings.baseUrl ? { baseUrl: settings.baseUrl } : {}),
    ...hooks,
  });
}

function parseSessionIdArg(argv = process.argv) {
  const index = argv.indexOf('--session-id');
  if (index !== -1 && argv[index + 1]) return String(argv[index + 1]).trim();
  const inline = argv.find((arg) => String(arg || '').startsWith('--session-id='));
  if (inline) return String(inline.split('=')[1] || '').trim();
  return String(process.env.SESSION_ID || '').trim();
}

/**
 * What the worker's log lines (Codex's stderr, turn errors) pass through: in
 * plan mode the account scrub (the sign-in's JWTs, refresh tokens, token
 * fields, links), else the tap's scrub of the key.
 */
export function codexWorkerScrubFor({ plan = false, tap = null } = {}) {
  if (plan) return (text) => scrubCodexAccountText(String(text ?? ''));
  return (text) => (tap ? tap.scrub(String(text ?? '')) : String(text ?? ''));
}

function dbg(...parts) {
  console.log(`[openai-codex-worker ${new Date().toISOString()}]`, ...parts);
}

export async function main() {
  installWorkerLogFile();
  const sdkSessionId = parseSessionIdArg();
  if (!sdkSessionId) {
    console.error('openai-codex-session-worker: missing --session-id');
    process.exit(2);
  }
  const settings = takeCodexWorkerEnv(process.env);
  const configPath = String(process.env.COPILOT_WEB_RELAY_CONFIG || '').trim()
    || path.resolve(__dirname, '..', 'config.json');
  const buildId = resolveBuildId(path.resolve(__dirname, '..', '..')).id;
  const serverUrl = resolveRelayServerUrl({ configPath });
  const token = loadAgentToken({ env: process.env, configPath, conversationId: sdkSessionId });
  const cwd = String(process.env.COPILOT_WORKSPACE_ROOT || '').trim() || process.cwd();
  let runner = null;
  const workerKind = settings.plan ? CODEX_PLAN_WORKER_KIND : OPENAI_CODEX_WORKER_KIND;
  const ledger = settings.plan
    ? createCodexPlanUsageLedger({ getFallbackModel: () => settings.model })
    : createCodexUsageLedger({ getFallbackModel: () => settings.model });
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

  // The tap: only with a key; without one every turn is refused with the
  // key code and nothing is spawned.
  const summaryGate = createCodexWorkerSummaryGate(settings, { dbg });
  const tap = await startCodexWorkerTap(settings, {
    // The relay's monthly OpenAI cap, before every call (fails closed).
    beforeCall: createCodexSpendCapGate({ check: createSpendCapCheck({ workerKind, api, unbookedUsd: (month) => ledger.unbookedUsd(month) }) }),
    onUsage: (info) => { ledger.record(info); },
    onUpstreamError: (info) => { runner?.noteTapError(info); },
    ...summaryGate.tapHooks(),
  });
  installWorkerLogRedaction({ secrets: [settings.apiKey, tap?.token] });
  settings.apiKey = '';
  const scrub = codexWorkerScrubFor({ plan: settings.plan, tap });
  const controlPoller = createControlPoller({ api, sdkSessionId, abortAckNote: 'codex run cancelled', dbg });
  let sessionTools = sessionToolsFromEnv(process.env);
  let thinking = null;
  const launchEnv = { ...process.env };
  let mcpLaunch = null;
  if (!isOarMcpServerDisabled(launchEnv)) {
    try {
      mcpLaunch = buildOarMcpServerLaunch({ nodePath: process.execPath, conversationId: sdkSessionId, env: launchEnv, callerKind: workerKind });
    } catch (error) {
      dbg('oar mcp server unavailable', error?.message || String(error));
    }
  }

  let sandboxState = null;
  async function startAppServer({ onNotification, onRequest, onExit, signal }) {
    if (!settings.plan && !tap) throw new CodexHostError(OPENAI_CODEX_CODES.keyMissing, 'No OpenAI key is set: set it in Settings → Providers → OpenAI API.');
    const storeDir = findReadyAgentSdkDir(OPENAI_CODEX_SDK_ID, { env: launchEnv });
    if (storeDir) {
      try { writeAgentSdkLease(storeDir, { holder: `${workerKind}-worker` }); } catch (error) { dbg('codex store lease failed', error?.message || String(error)); }
    }
    const tools = sessionTools || null;
    // Plan mode: the shared plan home and its config (no tap, no per-chat
    // values in the file; those travel in thread/start's config).
    const launch = settings.plan ? resolveCodexPlanLaunch({ dataDir: settings.dataDir, storeDir, env: launchEnv }) : resolveCodexLaunch({
      dataDir: settings.dataDir,
      conversationId: sdkSessionId,
      storeDir,
      tapPort: tap.port,
      config: {
        model: settings.model || undefined,
        webSearch: !isStepOnlyPolicy(settings.toolsPolicy) && tools?.[CODEX_WEB_KEY] !== false,
        subagents: codexSubagentsOn(tools, settings.toolsPolicy),
        projectDir: cwd,
      },
      env: launchEnv,
    });
    if (!launch.ok) throw new CodexHostError(launch.code, launch.message, launch.path ? { path: launch.path } : {});
    // Once per worker, before the first turn: a failed self-test makes plan
    // mode decline every command (checkCodexSandbox, codex-launch.mjs).
    if (!sandboxState) {
      const probeDir = settings.plan ? `sandbox-check-${process.pid}` : undefined;
      sandboxState = await checkCodexSandbox({ launch, ...(probeDir ? { probeDir } : {}) }).catch((error) => ({ available: false, reason: error?.message || String(error) }));
      dbg('codex sandbox', sandboxState.available ? 'available' : `unavailable: ${sandboxState.reason}`);
    }
    return startCodexAppServer({ launch, cwd, onNotification, onRequest, onExit, scrub, signal, dbg });
  }

  // Background commands and sub-agents (plan §3.2): rows, notes, wake-ups.
  let heartbeat = null;
  const taskPublisher = createGrokTaskPublisher({
    api,
    sdkSessionId,
    onBackgroundTaskSetStale: () => heartbeat?.requestPulse(),
    activeTurnId: () => runner?.getActiveQueueMessageId() || '',
    dbg,
  });
  const lingering = createCodexLingering({
    taskPublisher,
    runner: {
      mainThreadId: () => runner.mainThreadId(),
      activeTurnId: () => runner.activeTurnId(),
      isCompacting: () => runner.isCompacting(),
      steerNote: (text) => runner.steerNote(text),
      startContinuation: (text) => runner.startContinuation(text),
      terminateTerminal: (threadId, processId) => runner.request(
        CODEX_TERMINATE_METHOD, { threadId, processId }, { timeoutMs: CODEX_TERMINATE_TIMEOUT_MS }),
    },
    dbg,
  });

  runner = createCodexTurnRunner({
    api,
    sdkSessionId,
    cwd,
    defaultModel: settings.model,
    provider: settings.plan ? CODEX_PLAN_PROVIDER_ID : OPENAI_CODEX_PROVIDER_ID,
    startAppServer,
    threadConfigFor: (tools) => buildCodexThreadConfig({
      tapToken: tap?.token || '', tools, toolsPolicy: settings.toolsPolicy, mcpLaunch, dataDir: settings.dataDir, mode: settings.plan ? 'plan' : 'key', projectDir: cwd,
    }),
    getSessionTools: () => sessionTools,
    getThinking: () => thinking,
    summaryGate,
    toolsPolicy: settings.toolsPolicy,
    usageLedger: ledger,
    controlPoller,
    observeNotification: (method, params) => {
      // Plan mode books from every thread's running total, sub-agents' too.
      if (settings.plan && method === 'thread/tokenUsage/updated') ledger.observe(params);
      lingering.observe(method, params);
    },
    onTurnSettled: () => lingering.turnSettled(),
    onCodexExit: () => lingering.codexExited(),
    getBackgroundTaskCount: () => lingering.openCount(),
    getSandboxState: () => sandboxState,
    dbg: (...parts) => dbg(...parts.map((part) => (typeof part === 'string' ? scrub(part) : part))),
  });

  let heartbeatTimer = null;
  heartbeat = createHeartbeatController({
    api,
    buildId,
    workerKind,
    pollMs: HEARTBEAT_MS,
    getSessionReady: () => true,
    getHeartbeatTimer: () => heartbeatTimer,
    setHeartbeatTimer: (timer) => { heartbeatTimer = timer; },
    getActiveQueueMessageId: () => runner.getActiveQueueMessageId(),
    // The relay holds the task set in memory only: the live ids ride every
    // beat, and a relay that is out of step asks for the set again.
    getBackgroundTaskIds: () => lingering.backgroundTaskIds(),
    onResyncBackgroundTasks: () => taskPublisher.resync(),
    onAnswered: () => {
      runner.finishedTurns.retryNow();
      return taskPublisher.flushKeptSettles();
    },
    getKeptPostCount: () => taskPublisher.keptSettleCount(),
    getHeldResultIds: () => runner.finishedTurns.heldIds(),
    getSteeringState: () => buildGeminiPlanSteeringState(runner),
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
    getSteeringReady: () => !runner.isTurnActive() || runner.canSteer(),
    getDeliveryHeld: () => runner.isTurnActive() && !runner.canSteer(),
    onServerHello: () => heartbeat.requestPulse(),
    getSessionId: () => sdkSessionId,
    getPid: () => process.pid,
    workerKind,
    finishedTurns: runner.finishedTurns,
    onDeliver: async (pending, reason) => {
      dbg('queue.deliver received', `reason=${reason}`, `msgId=${pending?.message?.id || 'none'}`);
      const ceiling = Number(pending?.settings?.turnCeilingMs);
      if (Number.isFinite(ceiling) && ceiling >= 0) runner.setTurnCeilingMs(ceiling);
      sessionTools = resolveDeliveredSessionTools(sessionTools, pending?.settings);
      thinking = resolveDeliveredThinking(thinking, pending?.settings);
      try {
        return await runner.handlePendingPayload(pending);
      } catch (error) {
        dbg('turn handling failed', scrub(error?.message || String(error)));
        return false;
      }
    },
    onControl: createCodexWorkerControl({ taskPublisher, dbg }),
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
    try { lingering.close(); } catch {}
    try {
      await Promise.race([
        runner.dispose(),
        new Promise((resolve) => { const timer = setTimeout(resolve, 5_000); timer.unref?.(); }),
      ]);
    } catch {}
    try { await tap?.close(); } catch {}
    process.exit(0);
  };
  process.on('SIGTERM', () => { shutdown('SIGTERM'); });
  process.on('SIGINT', () => { shutdown('SIGINT'); });
  installWorkerCrashGuard({
    api,
    workerName: 'openai-codex-session-worker',
    getActiveQueueMessageIds: () => [runner.getActiveQueueAttempt()],
  });

  dbg(`starting session=${sdkSessionId.slice(0, 8)} model=${settings.model || 'default'} build=${buildId || 'unknown'} ${settings.plan ? 'mode=plan' : `key=${tap ? 'set' : 'missing'}`}`);
  // Launched for a billing switch: the thread resumes here first, or this
  // worker takes no work and ends (the relay puts the chat's billing back).
  if (!(await runCodexBillingResume({ threadId: settings.billingResume, conversationId: sdkSessionId, runner, api, dbg }))) {
    return shutdown('billing resume failed');
  }
  keepalive.start();
  wsLink.start();
}

if (isMainModule(import.meta.url)) {
  main().catch((error) => {
    console.error('openai-codex-session-worker fatal:', error?.stack || error?.message || error);
    process.exit(1);
  });
}
