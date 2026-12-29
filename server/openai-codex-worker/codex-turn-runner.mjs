/**
 * The Codex worker's turns over one `codex app-server` (plan §3).
 *
 * One OAR turn at a time, on one Codex thread per conversation.
 *
 * - Start: the app-server is started on the first delivery (the worker's
 *   startAppServer: verified binary, the chat's own CODEX_HOME). A thread is
 *   started, or the stored one resumed (`thread/resume`, its config,
 *   instructions and sandbox sent again); a failed resume starts a new thread
 *   with a note. Its id is posted as the native session id.
 * - Turn: `turn/start` with the turn's model, effort, sandbox policy,
 *   approval policy and collaboration mode (§3.1, codex-approvals.mjs); the
 *   mode text goes as the collaboration mode's developer instructions. The
 *   turn ends at its `turn/completed`.
 * - Steer: a delivery while the turn runs goes in with `turn/steer` and
 *   `expectedTurnId`; Codex refuses it for a turn that ended or cannot be
 *   steered (a compaction): that delivery is handed back to the relay, which
 *   delivers it again as the next turn.
 * - Stop: `turn/interrupt`; no `turn/completed` within CODEX_CANCEL_KILL_MS
 *   kills the app-server, and the next delivery resumes the thread.
 * - /compact: `thread/compact/start` in the same chat; the compaction runs
 *   as a turn of its own (no steering meanwhile).
 * - The thread config (the tap token, OAR's MCP server for the session's
 *   tool selection) is fixed per app-server process: a changed selection
 *   restarts it and resumes the thread with the new one.
 * - Codex exiting mid-turn ends the turn with "Codex stopped"; the next
 *   delivery starts a new app-server and resumes.
 * - Tokens and cost come from the tap's ledger (codex-usage.mjs), taken at
 *   each turn's end; the context meter from thread/tokenUsage/updated.
 * - Frames of no running turn (a late background command, a sub-agent
 *   thread) go to `onIdleNotification` (C3's lingering registry).
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { createCodexNormalizer } from './codex-normalizer.mjs';
import { codexTurnSettings, createCodexApprovalPolicy } from './codex-approvals.mjs';
import { PLAN_GIT_FORMS_INSTRUCTION } from './codex-plan-commands.mjs';
import { CODEX_TURN_CODES, classifyCodexFailure, codexTerminalError } from './codex-errors.mjs';
import { buildCodexContextUsage } from './codex-usage.mjs';
import { CodexHostError } from './app-server-client.mjs';
import { CODEX_PLAN_PROVIDER_ID, OPENAI_CODEX_PROVIDER_ID } from '../../shared/openai-codex.mjs';
import { buildGrokPlanReadyBoardPayload, buildGrokUserText, grokModeNudge } from '../grok-worker/grok-turn-runner.mjs';
import { countPlanLikeLines } from '../../shared/plan-lines.mjs';
import { EMPTY_TURN_COMPLETION_NOTE } from '../../shared/empty-turn-completion.mjs';
import { STEER_FOLDED_TEXT, STEER_STOPPED_TEXT, STEER_TURN_FAILED_TEXT } from '../../shared/steer-settle-markers.mjs';
import { buildSteerSettleFailure } from '../../shared/steer-settle-failure.mjs';
import { withSteerNote } from '../../shared/steer-note.mjs';
import { createFinishedTurnStore, isStaleAttemptError } from '../../shared/worker-runtime/finished-turns.mjs';
import { createTurnStartReporter } from '../../shared/worker-runtime/turn-started.mjs';
import { registerContinuationRow } from '../../shared/worker-runtime/continuation-registration.mjs';
import { missingWorkingDirectoryError } from '../../shared/worker-runtime/working-directory.mjs';
import { parseThinkingDisplay } from '../../shared/claude-thinking.mjs';

/**
 * The relay routes this worker posts to with provider `openai-codex`. C4
 * registers the ones the relay does not have yet (native session, context).
 */
export const OPENAI_CODEX_ROUTES = Object.freeze({
  // { conversationId, nativeSessionId }
  nativeSession: '/api/openai-codex-native-session',
  // { conversationId, sdkSessionId, model, contextUsage, modelUsage }
  contextUsage: '/api/openai-codex-context-usage',
  turnTokens: '/api/turn-token-usage',
  // { conversationId, rateLimits }: each account/rateLimits/updated, as it
  // comes (the Codex plan's usage card; plan-usage-codex-plan.mjs).
  rateLimits: '/api/codex-plan-rate-limits',
  // { conversationId }: a codex-plan chat's Codex was refused as signed out (401).
  planSignedOut: '/api/codex-plan-signed-out',
});

// The agent's name in its failure texts: codex-plan chats run Codex on the
// ChatGPT plan, openai-codex chats the OpenAI API's Codex engine.
export const CODEX_AGENT_LABEL = 'OpenAI API';
export const CODEX_PLAN_AGENT_LABEL = 'Codex';
const MAX_SETTLED_TURN_IDS = 200;
const MAX_EARLY_FRAMES = 500;
export const CODEX_CANCEL_KILL_MS = 15_000;
const SETTLE_RETRY_DELAYS_MS = Object.freeze([500, 2_000, 5_000]);
const CODEX_EFFORTS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh']);
const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp)$/i;

// The same texts Claude gets for these modes (claude-sdk-adapter.mjs
// MODE_SYSTEM_PROMPT_APPEND; a test keeps the two equal). Plan keeps Codex's
// own plan-mode instructions (null).
export const CODEX_MODE_INSTRUCTIONS = Object.freeze({
  ask: 'Prioritize clarification questions (AskUserQuestion) before implementation work; do not make broad assumptions when a question would materially change the result.',
  autopilot: 'Keep moving unless user input is truly blocking; avoid unnecessary questions.',
});

// The engine's own notes, by provider: "Codex" alone is the ChatGPT plan's
// (codex-plan); an openai-codex chat names the OpenAI API's Codex engine.
export const CODEX_RESUME_FAILED_NOTE = 'System note: the OpenAI API Codex engine could not resume its thread; the agent starts without its earlier context.';
export const CODEX_PLAN_RESUME_FAILED_NOTE = 'System note: Codex could not resume its thread; the agent starts without its earlier context.';
export const CODEX_STOPPED_NOTE = 'The OpenAI API Codex engine stopped';
export const CODEX_PLAN_STOPPED_NOTE = 'Codex stopped';
const CODEX_RETRYING_LEAD = 'The OpenAI API Codex engine is retrying';
const CODEX_PLAN_RETRYING_LEAD = 'Codex is retrying';

/** The engine notes of a chat on `provider` (codex-plan or openai-codex). */
export function codexEngineNotes(provider) {
  const plan = provider === CODEX_PLAN_PROVIDER_ID;
  return {
    resumeFailed: plan ? CODEX_PLAN_RESUME_FAILED_NOTE : CODEX_RESUME_FAILED_NOTE,
    stopped: plan ? CODEX_PLAN_STOPPED_NOTE : CODEX_STOPPED_NOTE,
    retrying: plan ? CODEX_PLAN_RETRYING_LEAD : CODEX_RETRYING_LEAD,
  };
}
// Once per key on this relay, after OpenAI refused the key a reasoning summary.
export const CODEX_SUMMARY_REFUSED_NOTE = 'Thoughts need a verified OpenAI organization. OAR asks this key for no reasoning summaries from now on. After verifying, create a new API key; the old key keeps the refusal.';
export const CODEX_SUMMARY_REFUSED_GUIDANCE = 'Send the message again: OAR asks for no reasoning summary from now on.';
// The relay's record of a refused key (its fingerprint), in Codex's data folder.
export const CODEX_SUMMARY_STATE_FILE = 'summary-refused.json';

function relayModeOf(message) {
  return String(message?.relayMode || 'agent').trim().toLowerCase() || 'agent';
}

function isCompactText(text) {
  return String(text || '').trim().toLowerCase() === '/compact';
}

/** The Codex input items of a delivery: its text, then each image attachment as a local image. */
export function buildCodexInput(text, message = {}) {
  const input = [{ type: 'text', text: String(text || '') }];
  for (const attachment of Array.isArray(message?.attachments) ? message.attachments : []) {
    const filePath = String(attachment?.path || attachment?.absolutePath || '').trim();
    if (!filePath) continue;
    const mime = String(attachment?.mimeType || attachment?.type || '').toLowerCase();
    if (mime.startsWith('image/') || IMAGE_EXTENSIONS.test(filePath)) input.push({ type: 'localImage', path: filePath });
  }
  return input;
}

/**
 * The reasoning summary Codex asks for, from the conversation's thinking
 * state ({enabled, display}): 'auto' (the most detailed the model gives)
 * unless the thoughts are hidden. Codex reasons either way.
 */
export function codexReasoningSummaryOf(thinking) {
  return parseThinkingDisplay(thinking?.display) === 'omitted' ? 'none' : 'auto';
}

// OpenAI's 400 for a reasoning summary an unverified organization asked for
// (code unsupported_value, param reasoning.summary).
const SUMMARY_REFUSAL = /organization must be verified to generate reasoning summar/i;

/**
 * Whether a failure is OpenAI refusing the reasoning summary: that 400 (the
 * tap's status and message), or Codex's own error text carrying it.
 */
export function isReasoningSummaryRefusal(info) {
  const { status = null, message = '' } = info || {};
  if (status != null && Number(status) !== 400) return false;
  return SUMMARY_REFUSAL.test(String(message || '').slice(0, 4000));
}

/** A Responses request body without its reasoning summary; null when it asks for none. */
export function withoutReasoningSummary(body) {
  if (!body?.length || !body.includes('"summary"')) return null;
  let json;
  try { json = JSON.parse(body.toString('utf8')); } catch { return null; }
  if (!json?.reasoning || typeof json.reasoning !== 'object' || json.reasoning.summary == null) return null;
  delete json.reasoning.summary;
  return Buffer.from(JSON.stringify(json));
}

/** A key's fingerprint, to remember it by (never the key itself). */
export function codexKeyFingerprint(key) {
  const value = String(key || '').trim();
  return value ? createHash('sha256').update(`oar-codex-summary\n${value}`).digest('hex').slice(0, 32) : '';
}

/**
 * Whether OpenAI refuses this account reasoning summaries, remembered per
 * relay (`file`) for one key (`fingerprint`) until the key changes. Every
 * Codex provider shares it: the runner asks for summaries through it, and the
 * tap's hooks (tapHooks) resend a refused call once without the summary and
 * leave the summary out of every later one, sub-agents and compaction
 * included. Without a file it remembers for the worker's life.
 */
export function createCodexSummaryGate({ fingerprint = '', file = '', fsImpl = fs, dbg = () => {} } = {}) {
  let refused = false;
  let noteOwed = false;
  if (fingerprint && file) {
    try { refused = JSON.parse(fsImpl.readFileSync(file, 'utf8'))?.keyFingerprint === fingerprint; } catch {}
  }
  function refuse() {
    if (refused) return false;
    refused = true;
    noteOwed = true;
    if (fingerprint && file) {
      try {
        fsImpl.mkdirSync(path.dirname(file), { recursive: true });
        fsImpl.writeFileSync(file, `${JSON.stringify({ keyFingerprint: fingerprint, refusedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
      } catch (error) {
        dbg('summary refusal not stored', error?.message || String(error));
      }
    }
    return true;
  }
  return {
    refused: () => refused,
    refuse,
    /** The summary turn/start asks for. */
    summaryFor: (thinking) => (refused ? 'none' : codexReasoningSummaryOf(thinking)),
    /** True once after a refusal: the note is posted then. */
    takeNote() {
      const owed = noteOwed;
      noteOwed = false;
      return owed;
    },
    tapHooks: () => ({
      rewriteBody: (route, body) => (refused ? withoutReasoningSummary(body) : null),
      retryOnce: (info, body) => {
        if (!isReasoningSummaryRefusal(info)) return null;
        const next = withoutReasoningSummary(body);
        if (next) refuse();
        return next;
      },
    }),
  };
}

/** The effort Codex gets: one it names, else none (Codex's default). */
export function codexEffortOf(value) {
  const effort = String(value || '').trim().toLowerCase();
  return CODEX_EFFORTS.includes(effort) ? effort : null;
}

export function createCodexTurnRunner({
  api,
  sdkSessionId,
  cwd,
  defaultModel = '',
  // The provider the token report names: openai-codex, or codex-plan in plan mode.
  provider = OPENAI_CODEX_PROVIDER_ID,
  // The conversation's thinking state, as the last delivery gave it.
  getThinking = () => null,
  // createCodexSummaryGate's: whether this account gets reasoning summaries.
  summaryGate = createCodexSummaryGate(),
  // ({ onNotification, onRequest, onExit, signal }) → an app-server handle
  // (startCodexAppServer's), for every process this runner starts.
  startAppServer,
  // (tools) → thread/start's config (the tap token, mcp_servers.oar, …).
  threadConfigFor = () => ({}),
  getSessionTools = () => null,
  toolsPolicy = '',
  usageLedger = null,
  // Every notification, before it is routed (the lingering registry).
  observeNotification = () => {},
  onIdleNotification = () => {},
  onTurnSettled = () => {},
  onCodexExit = () => {},
  getBackgroundTaskCount = () => 0,
  continuationRetryDelayMs = 2_000,
  // `{ available, reason }` of the sandbox self-test (checkCodexSandbox in codex-launch.mjs), null before it ran.
  getSandboxState = () => null,
  platform = process.platform,
  continuationOutageWindowMs = 120_000,
  finishedTurns: finishedTurnsOption = null,
  turnStartReporter = null,
  controlPoller = null,
  checkWorkingDirectoryImpl = missingWorkingDirectoryError,
  cancelKillMs = CODEX_CANCEL_KILL_MS,
  settleRetryDelaysMs = SETTLE_RETRY_DELAYS_MS,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  dbg = () => {},
} = {}) {
  const finishedTurns = finishedTurnsOption || createFinishedTurnStore({ api, dbg });
  const engineNotes = codexEngineNotes(provider);
  const turnStarts = turnStartReporter || createTurnStartReporter({ api, dbg });
  const seenUnknown = new Set();
  const tokenRunId = randomUUID();
  const context = { mode: 'agent', tools: getSessionTools() || null, toolsPolicy };
  // The ids of turns that have ended (bounded): their late frames and
  // requests are never taken for the running turn's.
  const settledTurnIds = new Set();
  const rememberSettled = (id) => {
    if (!id) return;
    settledTurnIds.add(id);
    while (settledTurnIds.size > MAX_SETTLED_TURN_IDS) settledTurnIds.delete(settledTurnIds.values().next().value);
  };
  const approvalPolicy = createCodexApprovalPolicy({
    getContext: () => ({
      ...context,
      tools: getSessionTools() || context.tools,
      platform,
      // The git filter check's folder when a request names none (codex-plan-git-probe.mjs).
      cwd,
      sandboxAvailable: getSandboxState()?.available ?? null,
      settledTurnIds,
    }),
    dbg,
  });
  let planSandboxNoted = false;
  let server = null;
  let serverConfigKey = '';
  let threadId = '';
  let threadModel = '';
  let nativeSessionId = '';
  let lastNudgedMode = '';
  let lastRelayMode = 'agent';
  let turn = null;
  let turnCeilingMs = null;
  let disposing = false;
  // The tap's last upstream failure (status, type, code), for the error codes.
  let lastTapError = null;

  const attemptFields = (message) => (message?.attemptId ? { attemptId: message.attemptId } : {});
  const sleep = (ms) => new Promise((resolve) => { const t = setTimeoutImpl(resolve, ms); t?.unref?.(); });

  async function post(route, body) {
    try {
      await api('POST', route, body);
      return true;
    } catch (error) {
      dbg('post failed', route, error?.message || String(error));
      return false;
    }
  }

  async function stopServer(reason, { kill = false } = {}) {
    const current = server;
    server = null;
    if (!current) return;
    dbg(kill ? 'killing codex' : 'closing codex', reason);
    try { await (kill ? current.kill() : current.close()); } catch (error) { dbg('codex stop failed', error?.message || String(error)); }
  }

  // ------------------------------------------------------------- frames --

  function idleFrame(method, params) {
    try { onIdleNotification(method, params, { threadId, turnActive: Boolean(turn) }); } catch (error) { dbg('idle frame failed', error?.message || String(error)); }
  }

  /** The running turn's id is known now: the frames held for it go where they belong. */
  function turnIdKnown(state, turnId) {
    if (!turnId || state.turnId) return;
    state.turnId = turnId;
    const held = state.early.splice(0, state.early.length);
    for (const [method, params] of held) {
      if (frameTurnId(params) === turnId && !state.settled) handleTurnFrame(state, method, params);
      else idleFrame(method, params);
    }
  }

  function frameTurnId(params) {
    return String(params?.turnId || params?.turn?.id || '');
  }

  function onNotification(method, params = {}) {
    try { observeNotification(method, params); } catch (error) { dbg('observer failed', error?.message || String(error)); }
    // Account-wide, of no thread or turn: forwarded at once, also between turns.
    if (method === 'account/rateLimits/updated') {
      if (params?.rateLimits) void post(OPENAI_CODEX_ROUTES.rateLimits, { conversationId: String(turn?.message?.conversationId || sdkSessionId || ''), rateLimits: params.rateLimits });
      return;
    }
    const state = turn;
    const ofThread = !params?.threadId || params.threadId === threadId;
    const turnId = frameTurnId(params);
    if (state && ofThread && !state.settled && !(turnId && settledTurnIds.has(turnId))) {
      if (method === 'turn/started' && turnId) turnIdKnown(state, turnId);
      if (!turnId || turnId === state.turnId) {
        handleTurnFrame(state, method, params);
        return;
      }
      // A frame with a turn id before the running turn's id is known: held
      // until it is (it may be this turn's, or a late one of another).
      if (!state.turnId) {
        if (state.early.length < MAX_EARLY_FRAMES) state.early.push([method, params]);
        else idleFrame(method, params);
        return;
      }
    }
    idleFrame(method, params);
  }

  function handleTurnFrame(state, method, params) {
    if (method === 'error') {
      const info = params?.error || {};
      if (params?.willRetry) {
        queue(state, [{ channel: 'activity', payload: { text: `${engineNotes.retrying}: ${String(info.message || 'the request failed').slice(0, 200)}` } }]);
      } else {
        state.lastError = { message: String(info.message || ''), codexErrorInfo: info.codexErrorInfo ?? null };
      }
      return;
    }
    if (method === 'turn/completed') {
      const done = params?.turn || {};
      state.status = String(done.status || 'completed');
      if (done.error) state.lastError = { message: String(done.error.message || ''), codexErrorInfo: done.error.codexErrorInfo ?? null };
      state.resolveCompleted();
      return;
    }
    const actions = state.normalizer.normalize(method, params);
    if (actions.length) queue(state, actions);
  }

  function queue(state, actions) {
    state.dispatchChain = state.dispatchChain.then(async () => {
      for (const action of actions) await dispatch(state, action);
    }).catch((error) => dbg('dispatch failed', error?.message || String(error)));
  }

  async function dispatch(state, action) {
    const { message } = state;
    const base = { messageId: message.id, conversationId: message.conversationId, mode: message.relayMode || 'agent', ...attemptFields(message) };
    turnStarts.noteAction(message, action);
    switch (action.channel) {
      case 'stream':
        await post('/api/stream', { ...base, text: action.payload.text, done: action.payload.done === true });
        return;
      case 'thought':
        await post('/api/thought', { ...base, reasoningId: action.payload.reasoningId, text: action.payload.text, done: action.payload.done === true });
        return;
      case 'activity':
        await post('/api/activity', { ...base, text: action.payload.text });
        return;
      case 'context':
        state.fill = action.payload;
        return;
      default:
    }
  }

  function onServerRequest(method, params = {}) {
    return approvalPolicy(method, params);
  }

  // -------------------------------------------------------------- start --

  function threadSettings(message) {
    return codexTurnSettings({ mode: relayModeOf(message), tools: getSessionTools() || null, toolsPolicy, platform, sandboxAvailable: getSandboxState()?.available ?? null });
  }

  function requestedModel(message) {
    const raw = String(message?.model || '').trim();
    const explicit = raw && raw.toLowerCase() !== 'auto' ? raw : '';
    return explicit || String(message?.providerModel || '').trim() || defaultModel || '';
  }

  async function postActivity(message, text) {
    if (!text) return;
    await post('/api/activity', {
      messageId: message.id, conversationId: message.conversationId, mode: message.relayMode || 'agent', text, ...attemptFields(message),
    });
  }

  async function ensureThread(message, signal) {
    if (server?.exited) server = null;
    const config = threadConfigFor(getSessionTools() || null) || {};
    const configKey = JSON.stringify(config);
    if (server && configKey !== serverConfigKey) await stopServer('tool selection changed');
    if (server && threadId) return;
    const missing = checkWorkingDirectoryImpl(cwd);
    if (missing) throw missing;
    if (!server) {
      server = await startAppServer({
        onNotification,
        onRequest: onServerRequest,
        onExit: (info) => onServerExit(info),
        signal,
      });
      serverConfigKey = configKey;
    }
    const settings = threadSettings(message);
    const model = requestedModel(message);
    const common = {
      cwd,
      ...(model ? { model } : {}),
      approvalPolicy: settings.approvalPolicy,
      sandbox: settings.sandbox,
      approvalsReviewer: 'user',
      // The thread outlives a mode switch, so the plan line rides on every
      // thread (Codex's own plan-mode prompt stays: collaborationMode's
      // developer_instructions is null in plan).
      developerInstructions: PLAN_GIT_FORMS_INSTRUCTION,
      config,
    };
    const resumeId = String(message?.openaiCodexNativeSessionId || message?.nativeSessionId || nativeSessionId || threadId || '').trim();
    let started = null;
    if (resumeId) {
      try {
        started = await server.request('thread/resume', { threadId: resumeId, ...common, excludeTurns: true });
      } catch (error) {
        dbg('thread resume failed', error?.message || String(error));
        if (!server || server.exited) throw error;
        await postActivity(message, engineNotes.resumeFailed);
      }
    }
    if (!started) started = await server.request('thread/start', common);
    const id = String(started?.thread?.id || '').trim();
    if (!id) throw new CodexHostError('openai-codex.thread', 'Codex started no thread');
    threadId = id;
    threadModel = String(started?.model || model || '').trim();
    if (id !== nativeSessionId) {
      const saved = await post(OPENAI_CODEX_ROUTES.nativeSession, { conversationId: message.conversationId, nativeSessionId: id });
      if (saved) nativeSessionId = id;
    }
  }

  // A billing switch's check (codex-billing-resume.mjs), before the worker
  // takes work: this mode's Codex resumes the thread, or this throws. Never a
  // new thread in its place. The first turn resumes it again, with the
  // turn's own settings.
  async function resumeThread(resumeId) {
    const config = threadConfigFor(getSessionTools() || null) || {};
    try {
      if (!server || server.exited) {
        server = await startAppServer({ onNotification, onRequest: onServerRequest, onExit: (info) => onServerExit(info) });
        serverConfigKey = JSON.stringify(config);
      }
      const resumed = await server.request('thread/resume', { threadId: resumeId, cwd, config, excludeTurns: true });
      const id = String(resumed?.thread?.id || '').trim();
      if (!id) throw new CodexHostError('openai-codex.thread', 'Codex resumed no thread');
      if (id === resumeId) nativeSessionId = id;
      return id;
    } catch (error) {
      await stopServer('billing resume failed', { kill: true });
      throw error;
    }
  }

  function onServerExit(info) {
    dbg('codex exited', JSON.stringify(info || {}));
    try { void Promise.resolve(onCodexExit(info)).catch(() => {}); } catch {}
    const state = turn;
    if (state && !state.settled) {
      state.exited = info || {};
      state.resolveCompleted();
    }
  }

  // -------------------------------------------------------------- turns --

  function steeringHold() {
    if (!turn || turn.ending) return null;
    if (turn.compaction) return 'compaction';
    if (turn.cancelled) return 'other';
    if (turn.ownTurnWaiting) return 'other';
    if (!turn.turnId) return 'delivery';
    return null;
  }

  function canSteer() {
    return Boolean(turn && !turn.ending && !steeringHold());
  }

  async function handBack(message) {
    if (!message?.id) return false;
    dbg('steering held; handing the delivery back', message.id);
    await api('POST', '/api/requeue', { messageId: message.id, class: 'steering-held', ...attemptFields(message) })
      .catch((error) => dbg('hand-back failed', message.id, error?.message || String(error)));
    return false;
  }

  async function steerInto(state, message, pending) {
    const text = withSteerNote(buildGrokUserText(message));
    try {
      await server.request('turn/steer', { threadId, input: buildCodexInput(text, message), expectedTurnId: state.turnId });
    } catch (error) {
      // The turn ended meanwhile, or Codex cannot steer it: the delivery
      // runs as the next turn (the relay delivers it again).
      dbg('steer refused', error?.message || String(error));
      if (state.ending || state.settled) {
        await state.finished;
        return handlePendingPayload(pending);
      }
      return handBack(message);
    }
    state.steers.push({ message });
    dbg('steered a delivery into the running turn', message.id);
    void post('/api/queue-consumed', {
      conversationId: String(message.conversationId || sdkSessionId || ''),
      entries: [{ id: String(message.id), attemptId: message.attemptId || null }],
    });
    await state.finished;
    return true;
  }

  function cancelTurn(state) {
    if (state.cancelled) return;
    state.cancelled = true;
    if (!state.turnId) {
      // Still starting: the start is aborted; a turn/start on its way is
      // interrupted as soon as its id is known (runTurn).
      state.startAbort.abort();
      if (!state.startSent) state.resolveCompleted();
      return;
    }
    interruptTurn(state);
  }

  function interruptTurn(state) {
    if (state.interruptSent) return;
    state.interruptSent = true;
    const current = server;
    if (!current) {
      state.resolveCompleted();
      return;
    }
    current.request('turn/interrupt', { threadId, turnId: state.turnId }, { timeoutMs: cancelKillMs })
      .catch((error) => dbg('turn/interrupt failed', error?.message || String(error)));
    state.killTimer = setTimeoutImpl(() => {
      if (!state.settled && turn === state && state.status === null) {
        state.killed = true;
        void stopServer('no turn/completed after interrupt', { kill: true }).then(() => state.resolveCompleted());
      }
    }, cancelKillMs);
    state.killTimer?.unref?.();
  }

  async function publishResponse(message, { text, model, terminalError = null, kind = null, consumedSteerIds = [] }) {
    const body = {
      messageId: message.id,
      conversationId: message.conversationId,
      text: String(text || ''),
      model: model || null,
      modelOrigin: String(message?.model || '').trim().toLowerCase() === 'auto' ? 'auto' : 'manual',
      ...(terminalError ? { terminalError } : {}),
      ...(kind ? { kind } : {}),
      ...(consumedSteerIds.length ? { consumedSteerIds } : {}),
      ...attemptFields(message),
    };
    try {
      const outcome = await finishedTurns.post(body, { keep: !kind });
      return outcome === 'gone' ? 'failed' : outcome;
    } catch (error) {
      if (isStaleAttemptError(error)) return 'stale';
      dbg('response could not be saved', message.id, error?.message || String(error));
      return 'failed';
    }
  }

  async function publishSettleMarker(message, { text, model, kind, variant }) {
    for (let attempt = 0; attempt <= settleRetryDelaysMs.length; attempt += 1) {
      if (attempt) await sleep(settleRetryDelaysMs[attempt - 1]);
      const outcome = await publishResponse(message, { text, model, kind });
      if (outcome !== 'failed') return;
    }
    const terminalError = buildSteerSettleFailure(message, { variant, agentLabel: provider === CODEX_PLAN_PROVIDER_ID ? CODEX_PLAN_AGENT_LABEL : CODEX_AGENT_LABEL });
    await publishResponse(message, { text: terminalError.message, model, terminalError });
  }

  async function publishTokens(state, model) {
    const models = usageLedger?.take?.({ model }) || [];
    if (!models.length) return;
    const body = {
      conversationId: state.message.conversationId,
      turnId: String(state.message.id),
      runId: state.message.attemptId || tokenRunId,
      provider,
      ...(threadId ? { nativeSessionId: threadId } : {}),
      at: new Date().toISOString(),
      models,
    };
    // A failed post is sent again as it was (the relay books a repeat of the
    // same turn and run only once). The cap counts the cost until a post goes
    // through, so a booking that never lands still counts.
    for (let attempt = 0; attempt <= settleRetryDelaysMs.length; attempt += 1) {
      if (attempt) await sleep(settleRetryDelaysMs[attempt - 1]);
      if (await post(OPENAI_CODEX_ROUTES.turnTokens, body)) {
        usageLedger?.booked?.(models);
        return;
      }
    }
  }

  // One booking per turn: a worker stopped mid-turn books from dispose and
  // from settle, and both wait for the same post.
  function bookTurn(state, model) {
    state.booking ||= publishTokens(state, model);
    return state.booking;
  }

  async function publishContext(state, model) {
    const built = buildCodexContextUsage({ fill: state.fill, model });
    if (!built) return;
    await post(OPENAI_CODEX_ROUTES.contextUsage, { conversationId: state.message.conversationId, sdkSessionId, model, ...built });
  }

  async function settle(state, model) {
    const { message } = state;
    state.ending = true;
    await state.dispatchChain;
    if (disposing) {
      dbg('worker stopping mid-turn; the rows are left to the relay', message.id);
      // The calls made so far are booked all the same.
      await bookTurn(state, model);
      return;
    }
    for (const action of state.normalizer.finish()) await dispatch(state, action);
    // Without a tap to resend it (or past it), the refusal fails the turn:
    // remembered, so the next one asks for no summary.
    const summaryRefused = !state.cancelled && Boolean(state.lastError) && isReasoningSummaryRefusal({ message: state.lastError.message });
    if (summaryRefused) summaryGate.refuse();
    if (summaryGate.takeNote()) await postActivity(message, CODEX_SUMMARY_REFUSED_NOTE);
    void bookTurn(state, model);
    void publishContext(state, model);
    const text = state.normalizer.text();
    const steers = state.steers.map((entry) => ({ id: String(entry.message.id), attemptId: entry.message.attemptId || null }));
    if (state.cancelled) {
      await post('/api/stream', { messageId: message.id, conversationId: message.conversationId, mode: message.relayMode || 'agent', text, done: true, ...attemptFields(message) });
      for (const entry of state.steers) await publishSettleMarker(entry.message, { text: STEER_STOPPED_TEXT, model, kind: 'stopped', variant: 'stopped' });
      return;
    }
    const failed = state.exited || state.status === 'failed' || (state.status !== 'completed' && state.lastError);
    if (failed) {
      const exitText = state.exited
        ? `${engineNotes.stopped} (${state.exited.signal ? `signal ${state.exited.signal}` : `exit ${state.exited.code ?? '?'}`})`
        : '';
      const classified = state.exited && !state.lastError
        ? { code: CODEX_TURN_CODES.stopped, message: exitText }
        : classify({ ...(state.lastError || {}), message: state.lastError?.message || exitText, tap: lastTapError }, message);
      if (summaryRefused) classified.guidance = CODEX_SUMMARY_REFUSED_GUIDANCE;
      await publishResponse(message, { text: text || `System note: ${classified.message}`, model, terminalError: codexTerminalError(classified, message), consumedSteerIds: steers });
      for (const entry of state.steers) await publishSettleMarker(entry.message, { text: STEER_TURN_FAILED_TEXT, model, kind: 'stopped', variant: 'turnFailed' });
      return;
    }
    if (relayModeOf(message) === 'plan' && countPlanLikeLines(text) >= 2) {
      const board = buildGrokPlanReadyBoardPayload({ message, planText: text });
      if (board) await post('/api/relay-board', board);
    }
    const published = text || EMPTY_TURN_COMPLETION_NOTE;
    await post('/api/stream', { messageId: message.id, conversationId: message.conversationId, mode: message.relayMode || 'agent', text: published, done: true, ...attemptFields(message) });
    await publishResponse(message, { text: published, model, consumedSteerIds: steers });
    for (const entry of state.steers) await publishSettleMarker(entry.message, { text: STEER_FOLDED_TEXT, model, kind: 'folded', variant: 'folded' });
  }

  // A failure in this chat's words; in a codex-plan chat a sign-in that ended
  // is told to the relay, which checks the sign-in and stops the plan chats.
  function classify(failure, message) {
    const classified = classifyCodexFailure({ ...failure, plan: provider === CODEX_PLAN_PROVIDER_ID });
    if (classified.signedOut) {
      Promise.resolve().then(() => post(OPENAI_CODEX_ROUTES.planSignedOut, { conversationId: message?.conversationId || '' })).catch(() => {});
    }
    return classified;
  }

  function collaborationModeFor(message, settings, model) {
    if (!model) return null;
    const mode = relayModeOf(message);
    return {
      mode: settings.collaborationMode,
      settings: {
        model,
        developer_instructions: settings.collaborationMode === 'plan' ? null : (CODEX_MODE_INSTRUCTIONS[mode] || null),
        reasoning_effort: codexEffortOf(message?.reasoningEffort),
      },
    };
  }

  async function runTurn(message) {
    const compaction = isCompactText(message.text || message.content);
    let resolveCompleted;
    let resolveFinished;
    const state = {
      message,
      steers: [],
      turnId: '',
      status: null,
      lastError: null,
      exited: null,
      fill: null,
      compaction,
      cancelled: false,
      ending: false,
      settled: false,
      booking: null,
      early: [],
      killTimer: null,
      ceilingTimer: null,
      startAbort: new AbortController(),
      dispatchChain: Promise.resolve(),
      normalizer: createCodexNormalizer({ seenUnknown, dbg }),
      completed: new Promise((resolve) => { resolveCompleted = resolve; }),
      finished: new Promise((resolve) => { resolveFinished = resolve; }),
    };
    state.resolveCompleted = resolveCompleted;
    turn = state;
    context.mode = relayModeOf(message);
    lastRelayMode = context.mode;
    context.tools = getSessionTools() || null;
    const controlState = controlPoller?.start?.({ queueMessageId: message.id, onAbortTurn: async () => cancelTurn(state) });
    try {
      let model = requestedModel(message);
      try {
        await ensureThread(message, state.startAbort.signal);
      } catch (error) {
        if (state.cancelled || disposing) return true;
        const classified = classify({ code: error?.code, message: error?.message, tap: lastTapError }, message);
        await publishResponse(message, { text: `System note: ${classified.message}`, model: model || null, terminalError: codexTerminalError(classified, message) });
        await stopServer('start failed', { kill: true });
        threadId = '';
        return true;
      }
      model = model || threadModel;
      if (state.cancelled) return true;
      // Known once Codex is up (the worker runs the self-test before it).
      if (context.mode === 'plan' && !planSandboxNoted) {
        const sandbox = getSandboxState();
        const reason = platform === 'win32' ? 'Codex has no sandbox on Windows'
          : sandbox?.available === false ? `Codex's sandbox is not available here (${sandbox.reason || 'its self-test failed'})`
            : sandbox?.available !== true ? 'Codex\'s sandbox self-test has not passed' : '';
        if (reason) {
          planSandboxNoted = true;
          await postActivity(message, `Plan mode: ${reason}, so every command is declined.`);
        }
      }

      const settings = threadSettings(message);
      let result;
      state.startSent = true;
      if (compaction) {
        result = await server.request('thread/compact/start', { threadId });
      } else {
        const nudge = grokModeNudge(message.relayMode, lastNudgedMode);
        const text = [nudge, buildGrokUserText(message)].filter(Boolean).join('\n\n');
        lastNudgedMode = relayModeOf(message);
        const collaborationMode = collaborationModeFor(message, settings, model);
        const effort = codexEffortOf(message?.reasoningEffort);
        result = await server.request('turn/start', {
          threadId,
          input: buildCodexInput(text, message),
          cwd,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          summary: summaryGate.summaryFor(getThinking()),
          approvalPolicy: settings.approvalPolicy,
          sandboxPolicy: settings.sandboxPolicy,
          approvalsReviewer: 'user',
          ...(collaborationMode ? { collaborationMode } : {}),
        });
      }
      if (result?.turn?.id) turnIdKnown(state, String(result.turn.id));
      if (turnCeilingMs) {
        state.ceilingTimer = setTimeoutImpl(() => {
          if (state.settled) return;
          // A failure, not a stop: interrupted, then settled as stalled.
          state.lastError = { message: `Codex turn exceeded ${Math.round(turnCeilingMs / 1000)} s`, codexErrorInfo: null };
          if (state.turnId) interruptTurn(state);
          else state.resolveCompleted();
        }, turnCeilingMs);
        state.ceilingTimer?.unref?.();
      }
      if (state.cancelled) {
        // A stop that came while turn/start was on its way.
        if (state.turnId) interruptTurn(state);
        else state.resolveCompleted();
      }
      await state.completed;
      if (state.status === 'interrupted' && !state.lastError) state.cancelled = true;
      // Killed after a stop: the stop's own acknowledgement settles it.
      if (state.killed && !state.lastError) { state.cancelled = true; state.exited = null; }
      if (state.exited) server = null;
      await settle(state, model || threadModel || null);
      return true;
    } catch (error) {
      if (disposing) return false;
      const classified = classify({ code: error?.code, message: error?.message, tap: lastTapError }, message);
      dbg('turn failed', classified.code, classified.message);
      state.ending = true;
      await publishResponse(message, { text: `System note: ${classified.message}`, model: requestedModel(message) || threadModel || null, terminalError: codexTerminalError(classified, message) });
      if (server?.exited || error?.closed) {
        server = null;
      }
      return true;
    } finally {
      state.settled = true;
      rememberSettled(state.turnId);
      for (const [heldMethod, heldParams] of state.early.splice(0, state.early.length)) idleFrame(heldMethod, heldParams);
      controlPoller?.stop?.(controlState);
      if (state.killTimer) clearTimeoutImpl(state.killTimer);
      if (state.ceilingTimer) clearTimeoutImpl(state.ceilingTimer);
      if (turn === state) turn = null;
      resolveFinished();
      try { onTurnSettled({ message, threadId }); } catch {}
    }
  }

  async function handlePendingPayload(pending) {
    const message = pending?.message || pending;
    if (!message?.id) return false;
    const running = turn;
    if (running) {
      if (canSteer() && relayModeOf(message) !== relayModeOf(running.message)) {
        // Never folded into a turn of another mode (a plan turn must not
        // gain an agent steer's permissions): it runs as its own turn after.
        dbg('delivery in another relay mode; handed back to run after the current turn', message.id);
        running.ownTurnWaiting = true;
        return handBack(message);
      }
      if (canSteer()) return steerInto(running, message, pending);
      if (running.ending) {
        await running.finished;
        return handlePendingPayload(pending);
      }
      return handBack(message);
    }
    return runTurn(message);
  }

  /** A lingering note into the running turn; false when it cannot be steered now. */
  async function steerNote(text) {
    const state = turn;
    if (!state || !state.turnId || state.ending || state.compaction || state.cancelled || !server) return false;
    try {
      await server.request('turn/steer', { threadId, input: [{ type: 'text', text: String(text) }], expectedTurnId: state.turnId });
      return true;
    } catch (error) {
      dbg('note steer refused', error?.message || String(error));
      return false;
    }
  }

  /**
   * A turn of the agent's own with the chat idle (a background command or a
   * sub-agent ended): the relay gives it a row, then it runs as any turn.
   */
  async function startContinuation(text) {
    if (disposing) return false;
    const { response, outcome } = await registerContinuationRow({
      api,
      body: { conversationId: sdkSessionId, sdkSessionId, relayMode: lastRelayMode, trigger: 'background_task' },
      retryDelayMs: continuationRetryDelayMs,
      outageWindowMs: continuationOutageWindowMs,
      isAbandoned: () => disposing,
      onFailure: (error) => dbg('continuation registration failed', error?.message || String(error)),
    });
    if (outcome !== 'registered') {
      dbg('continuation turn not registered', outcome);
      return false;
    }
    const message = {
      id: String(response.messageId),
      attemptId: String(response.attemptId || '') || null,
      conversationId: String(response.conversationId || '').trim() || sdkSessionId,
      text: String(text),
      relayMode: lastRelayMode,
      continuation: true,
    };
    // A delivery may have started a turn meanwhile: this one runs after it.
    while (turn) await turn.finished;
    await runTurn(message);
    return true;
  }

  function getActiveQueueAttempt() {
    if (!turn?.message?.id) return null;
    return { id: String(turn.message.id), attemptId: turn.message.attemptId || null, ...turnStarts.requeueFields(turn.message) };
  }

  return {
    finishedTurns,
    handlePendingPayload,
    getActiveQueueMessageId: () => String(turn?.message?.id || ''),
    getActiveQueueAttempt,
    isTurnActive: () => Boolean(turn),
    isTurnEnding: () => Boolean(turn?.ending),
    canSteer,
    steeringHold,
    backgroundTaskCount: () => Number(getBackgroundTaskCount()) || 0,
    // Codex's id of the turn that runs now; '' once Codex has completed it
    // (a command that ends while the turn settles ended after it).
    activeTurnId: () => (turn && !turn.settled && turn.status === null && !turn.exited ? turn.turnId : ''),
    isCompacting: () => Boolean(turn?.compaction),
    mainThreadId: () => threadId,
    resumeThread,
    steerNote,
    startContinuation,
    noteTapError(info) { lastTapError = info || null; },
    get threadId() { return threadId; },
    get nativeSessionId() { return nativeSessionId; },
    get server() { return server; },
    get context() { return { ...context }; },
    request(method, params, options) {
      if (!server) return Promise.reject(new Error('codex is not running'));
      return server.request(method, params, options);
    },
    setTurnCeilingMs(value) {
      const ms = Number(value);
      turnCeilingMs = Number.isFinite(ms) && ms > 0 ? ms : null;
    },
    dispose: async () => {
      disposing = true;
      const active = turn;
      finishedTurns.stop();
      await stopServer('dispose');
      // The worker exits after this: what the stopped turn already spent is
      // booked first. That covers a graceful exit (SIGTERM, SIGINT, dispose,
      // the relay's stop message); only the relay's force stop after its grace
      // period (Stop-Process -Force, SIGKILL, tmux kill-session) cuts it off.
      if (active) await bookTurn(active, requestedModel(active.message) || threadModel || null);
    },
  };
}
