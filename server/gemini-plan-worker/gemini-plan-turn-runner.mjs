/**
 * The gemini-plan worker's turns over one `agy acp` process (plan §5).
 *
 * One OAR turn at a time. Its state: the primary row (the delivery that
 * opened it), the steered rows, and the open prompt calls.
 *
 * - Steer: a delivery that arrives while the turn runs (and steering is not
 *   held) is sent as a second session/prompt on the same session, behind the
 *   steer note, and its row is marked consumed. agy then answers the earlier
 *   prompt at once with `end_turn`: that is "steered", not the end. The turn
 *   ends when the count of open prompt calls is back to 0. Its text is all
 *   that streamed, its tokens the sum of every prompt's result. The primary
 *   row gets the reply; each steered row a settle marker (folded, or stopped /
 *   failed with the turn). A delivery that comes while the turn is ending runs
 *   as a new turn after it.
 * - Cancel: every open permission request is answered `cancelled` first,
 *   then session/cancel goes once; no prompt result within
 *   GEMINI_PLAN_CANCEL_KILL_MS kills agy, and the next delivery respawns it and
 *   loads the session.
 * - Resume: a new process loads the stored session (gemini-plan-agent.mjs
 *   drops the replay). A failed load starts a new session with a note.
 * - /compact: the text `/compact` alone goes to agy as it is, when agy listed
 *   the command; steering is held meanwhile.
 *
 * G3 hooks: `permissionPolicy` (async allowed; default cancels every request),
 * `mcpServersFor(tools)` (the ACP mcpServers entries; a changed list closes
 * agy before the next turn, which then loads the session with the new one),
 * `prepareTurn({message, agent})` (before each turn's prompt and each steer;
 * a delivery whose relay mode differs from the running turn's is never
 * steered in: it is handed back to the relay, which holds it while the turn
 * runs and delivers it again after, as its own turn),
 * `promptPrefix(message, {agent})`, `promptBlocks(text, message, {agent})`,
 * `promptDelivered({message, agent})` (agy answered the turn's first prompt).
 *
 * Lingering: frames agy sends outside a turn (it woke itself, e.g. a
 * background command ended) go into a continuation row the relay mints, as an
 * agent turn of their own. That turn settles once agy has been quiet for
 * `lingerQuietMs`; every frame restarts the timer, so a frame that comes
 * inside the window is part of the turn, never cut off. Deliveries meanwhile
 * are held by the relay (the worker is busy) and run after it.
 */
import { randomUUID } from 'node:crypto';

import { createGeminiPlanAgent, GeminiPlanAgentError, cancelAllPermissions, isAcpAuthRequired } from './gemini-plan-agent.mjs';
import { createGeminiPlanNormalizer } from './gemini-plan-normalizer.mjs';
import { joinGeminiPlanModelId, splitGeminiPlanModelId } from './gemini-plan-models.mjs';
import { buildGeminiPlanContextUsage, promptResultUsage, sumUsage, turnTokenEntry } from './gemini-plan-usage.mjs';
import { GEMINI_PLAN_ERROR_CODES, GEMINI_PLAN_PROVIDER_ID, scrubAgyRefusal, scrubAgyText } from './agy-host-interface.mjs';
import { buildGrokPlanReadyBoardPayload, buildGrokUserText, grokModeNudge } from '../grok-worker/grok-turn-runner.mjs';
import { countPlanLikeLines } from '../../shared/plan-lines.mjs';
import { EMPTY_TURN_COMPLETION_NOTE } from '../../shared/empty-turn-completion.mjs';
import { STEER_FOLDED_TEXT, STEER_STOPPED_TEXT, STEER_TURN_FAILED_TEXT } from '../../shared/steer-settle-markers.mjs';
import { buildSteerSettleFailure } from '../../shared/steer-settle-failure.mjs';
import { withSteerNote } from '../../shared/steer-note.mjs';
import { fetchRemoteRelayInflight } from '../../shared/remote-relay-tool-core.mjs';
import { createFinishedTurnStore, isStaleAttemptError } from '../../shared/worker-runtime/finished-turns.mjs';
import { createTurnStartReporter } from '../../shared/worker-runtime/turn-started.mjs';
import { missingWorkingDirectoryError } from '../../shared/worker-runtime/working-directory.mjs';
import { registerContinuationRow } from '../../shared/worker-runtime/continuation-registration.mjs';
import { GEMINI_PLAN_LIMIT_CODE, GEMINI_PLAN_LIMIT_KIND, looksLikeGeminiPlanExhaustion } from '../../shared/gemini-plan-limit.mjs';
import { parseThinkingDisplay } from '../../shared/claude-thinking.mjs';

/**
 * The relay routes this worker posts to with provider `gemini-plan`. G4
 * registers the ones the relay does not have yet (every one but response,
 * stream, thought, activity, requeue and queue-consumed).
 */
export const GEMINI_PLAN_ROUTES = Object.freeze({
  // { conversationId, nativeSessionId }
  nativeSession: '/api/gemini-plan-native-session',
  // { conversationId, sdkSessionId, model, contextUsage, modelUsage }
  contextUsage: '/api/gemini-plan-context-usage',
  // { conversationId, models: [{id,name,base,effort}], bases, currentModelId }
  models: '/api/gemini-plan-models',
  // { conversationId, title } (a proposed title, used only when it has none)
  sessionInfo: '/api/gemini-plan-session-info',
  // { conversationId } agy answered -32000: the relay marks the login signed out.
  signedOut: '/api/gemini-plan-signed-out',
  // The shared token booking, with provider 'gemini-plan' (G4 lists it).
  turnTokens: '/api/turn-token-usage',
});

export const GEMINI_PLAN_AGENT_LABEL = 'Gemini';
export const GEMINI_PLAN_CANCEL_KILL_MS = 15_000;
// How long agy stays quiet before a turn it started by itself is settled.
export const GEMINI_PLAN_LINGER_QUIET_MS = 5_000;
export const GEMINI_PLAN_LINGER_TRIGGER = 'gemini_plan_background';
// Frames that change only the session's state: outside a turn they open none.
const SESSION_STATE_KINDS = new Set(['available_commands_update', 'current_mode_update']);
const SETTLE_RETRY_DELAYS_MS = Object.freeze([500, 2_000, 5_000]);
const COMPACT_COMMAND = 'compact';

export const GEMINI_PLAN_RESUME_FAILED_NOTE = 'System note: the Gemini session could not be resumed; the agent starts without its earlier context.';
export const GEMINI_PLAN_MODEL_SWITCH_NOTE = 'System note: agy did not take the model change in this chat; it applies to new chats.';
export const GEMINI_PLAN_NO_COMPACT_NOTE = 'agy did not offer /compact in this session, so nothing was compacted. agy compacts on its own when the context fills.';

function relayModeOf(message) {
  return String(message?.relayMode || 'agent').trim().toLowerCase() || 'agent';
}

function isCompactText(text) {
  return String(text || '').trim().toLowerCase() === '/compact';
}

/** The terminal error of a failed turn, with the host's stable code where there is one. */
export function classifyGeminiPlanError(error) {
  // agy's error text goes to the transcript, the log and the DB only scrubbed.
  const message = scrubAgyText(String(error?.message || error || '')).trim() || 'Gemini turn failed';
  if (isAcpAuthRequired(error)) {
    return { code: GEMINI_PLAN_ERROR_CODES.authenticationRequired, message: 'Gemini (Google AI plan) is not signed in. Sign in under Settings → Gemini → Google AI plan.', isAuth: true };
  }
  // OAR's own refusals keep their links (the official release pages and
  // Google's install command of an agy_hash refusal); agy's text does not.
  if (error instanceof GeminiPlanAgentError) {
    return { code: String(error.code), message: scrubAgyRefusal(String(error.message || '')).trim() || message };
  }
  if (/^gemini-plan\./.test(String(error?.code || ''))) {
    return { code: String(error.code), message };
  }
  if (/turn stalled|turn exceeded/i.test(message)) return { code: 'gemini-plan.turn-stalled', message, isStalled: true };
  // An exhaustion-looking failure (429, RESOURCE_EXHAUSTED, quota, limit):
  // the relay pauses the chat until the user resumes (shared/gemini-plan-limit.mjs).
  if (looksLikeGeminiPlanExhaustion(error)) return { code: GEMINI_PLAN_LIMIT_CODE, message, isLimit: true };
  return { code: 'gemini-plan.turn-error', message };
}

function terminalErrorOf(classified, message) {
  return {
    kind: classified.isLimit ? GEMINI_PLAN_LIMIT_KIND : 'gemini-plan-turn-failed',
    code: classified.code,
    stableCode: classified.code,
    message: classified.message,
    ...(classified.isStalled ? { guidance: 'Send the message again to retry.' } : {}),
    failedAt: new Date().toISOString(),
    queueMessageId: String(message?.id || '') || null,
  };
}

export function createGeminiPlanTurnRunner({
  api,
  sdkSessionId,
  cwd,
  defaultModel = '',
  // The conversation's thinking state, as the last delivery gave it: agy
  // thinks either way; Hidden leaves its thought chunks out.
  getThinking = () => null,
  // The host's launch inputs (settings, dataDir, env, platform); the agent
  // resolves and verifies agy itself for every process it starts.
  launchOptions = {},
  createAgentImpl = createGeminiPlanAgent,
  spawnImpl = undefined,
  controlPoller = null,
  permissionPolicy = cancelAllPermissions,
  mcpServersFor = () => [],
  getSessionTools = () => null,
  promptPrefix = () => '',
  prepareTurn = async () => {},
  promptBlocks = (text) => [{ type: 'text', text }],
  promptDelivered = () => {},
  // The host's sign-out hook (the settings service's markSignedOut, through
  // the relay): called when agy answers -32000.
  onSignedOut = () => {},
  finishedTurns: finishedTurnsOption = null,
  turnStartReporter = null,
  checkWorkingDirectoryImpl = missingWorkingDirectoryError,
  cancelKillMs = GEMINI_PLAN_CANCEL_KILL_MS,
  lingerQuietMs = GEMINI_PLAN_LINGER_QUIET_MS,
  registerContinuationImpl = registerContinuationRow,
  settleRetryDelaysMs = SETTLE_RETRY_DELAYS_MS,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  dbg = () => {},
} = {}) {
  const finishedTurns = finishedTurnsOption || createFinishedTurnStore({ api, dbg });
  const turnStarts = turnStartReporter || createTurnStartReporter({ api, dbg });
  const seenUnknownKinds = new Set();
  const tokenRunId = randomUUID();
  let agent = null;
  // The mcpServers list the running agy was opened with (JSON).
  let agentServersKey = '';
  let nativeSessionId = '';
  // The session id of the last agy process, kept even when the relay did not
  // take it: a restart (a changed tool selection) loads it instead of
  // starting a new session.
  let lastAgentSessionId = '';
  let modelsPosted = false;
  let lastNudgedMode = '';
  let turn = null;
  let turnCeilingMs = null;
  // The worker is stopping (dispose): a turn cut short by it is left to the
  // relay, which takes its row back as interrupted.
  let disposing = false;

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

  async function closeAgent(reason) {
    const current = agent;
    agent = null;
    if (!current) return;
    dbg('closing agy', reason);
    try { await current.close(); } catch (error) { dbg('agy close failed', error?.message || String(error)); }
  }

  async function killAgent(reason) {
    const current = agent;
    agent = null;
    if (!current) return;
    dbg('killing agy', reason);
    try { await current.kill(); } catch (error) { dbg('agy kill failed', error?.message || String(error)); }
  }

  // ------------------------------------------------------------ lingering --

  // The open turn agy started by itself: { frames, state, timer, ready }.
  let linger = null;

  function onIdleUpdate(update) {
    if (disposing) return;
    // Session state, not a turn: agy sends its command list right after
    // session/new or session/load, which can be read before the turn sets its
    // sink. The agent keeps the list itself; it never opens a continuation.
    if (SESSION_STATE_KINDS.has(String(update?.sessionUpdate || ''))) return;
    dbg('agy frame outside a turn', String(update?.sessionUpdate || ''));
    if (!linger) linger = openLinger();
    const current = linger;
    current.frames.push(update);
    armLingerTimer(current);
    void current.ready.then(() => drainLinger(current));
  }

  function openLinger() {
    const entry = { frames: [], state: null, timer: null, closing: null };
    entry.ready = registerContinuationImpl({
      api,
      body: { conversationId: sdkSessionId, sdkSessionId, relayMode: 'agent', trigger: GEMINI_PLAN_LINGER_TRIGGER },
      retryDelayMs: 1_000,
      onFailure: (error) => dbg('continuation registration failed', error?.message || String(error)),
    }).then(({ response, outcome }) => {
      if (outcome !== 'registered' || disposing) {
        dbg('agy frames outside a turn dropped: no continuation row', outcome);
        return;
      }
      const message = {
        id: String(response.messageId),
        attemptId: response.attemptId ? String(response.attemptId) : null,
        conversationId: sdkSessionId,
        relayMode: 'agent',
        kind: 'continuation',
        text: '',
      };
      entry.state = newTurnState(message);
      entry.state.lingering = true;
      // The worker is busy with it: deliveries are held until it settles.
      if (!turn) turn = entry.state;
      entry.state.controlState = controlPoller?.start?.({ queueMessageId: message.id, onAbortTurn: async () => cancelTurn(entry.state) });
    }, (error) => dbg('continuation registration failed', error?.message || String(error)));
    return entry;
  }

  function armLingerTimer(entry) {
    if (entry.timer) clearTimeoutImpl(entry.timer);
    entry.timer = setTimeoutImpl(() => { void closeLinger(entry); }, lingerQuietMs);
    entry.timer?.unref?.();
  }

  function drainLinger(entry) {
    const { state } = entry;
    if (!state) return;
    while (entry.frames.length) {
      const actions = state.normalizer.normalizeAcpUpdate(entry.frames.shift());
      if (!actions.length) continue;
      state.dispatchChain = state.dispatchChain.then(async () => {
        for (const action of actions) await dispatch(state, action);
      }).catch((error) => dbg('dispatch failed', error?.message || String(error)));
    }
  }

  /** Settle the turn agy started by itself (quiet window over, or a delivery came). */
  function closeLinger(entry) {
    if (entry.closing) return entry.closing;
    if (entry.timer) clearTimeoutImpl(entry.timer);
    // A frame from here on opens a new turn.
    if (linger === entry) linger = null;
    entry.closing = (async () => {
      await entry.ready;
      drainLinger(entry);
      const { state } = entry;
      if (!state) return;
      state.ending = true;
      try {
        await settle(state, agent?.currentModelId || defaultModel || null);
      } finally {
        controlPoller?.stop?.(state.controlState);
        if (turn === state) turn = null;
        state.resolveFinished();
      }
    })().catch((error) => dbg('continuation settle failed', error?.message || String(error)));
    return entry.closing;
  }

  async function ensureAgent(message, modelId, signal = null) {
    if (agent && agent.exited) agent = null;
    const mcpServers = mcpServersFor(getSessionTools() || null) || [];
    const serversKey = JSON.stringify(mcpServers);
    // ACP fixes the MCP servers when the session opens: a changed tool
    // selection restarts agy, and the session is loaded with the new list.
    if (agent && serversKey !== agentServersKey) await closeAgent('tool selection changed');
    if (agent) return agent;
    const missing = checkWorkingDirectoryImpl(cwd);
    if (missing) throw missing;
    mcpServersFor.prepare?.(getSessionTools() || null);
    const resumeId = String(message?.geminiPlanNativeSessionId || message?.nativeSessionId || nativeSessionId || lastAgentSessionId || '').trim();
    agent = await createAgentImpl({
      launchOptions,
      cwd,
      nativeSessionId: resumeId,
      model: modelId,
      mcpServers,
      permissionPolicy,
      ...(spawnImpl ? { spawnImpl } : {}),
      onIdleUpdate,
      ...(signal ? { signal } : {}),
      dbg,
    });
    agentServersKey = serversKey;
    if (agent.sessionId) lastAgentSessionId = agent.sessionId;
    if (agent.sessionId && agent.sessionId !== nativeSessionId) {
      const saved = await post(GEMINI_PLAN_ROUTES.nativeSession, { conversationId: message.conversationId, nativeSessionId: agent.sessionId });
      if (saved) nativeSessionId = agent.sessionId;
    }
    if (!modelsPosted && agent.models?.models?.length) {
      modelsPosted = await post(GEMINI_PLAN_ROUTES.models, { conversationId: message.conversationId, ...agent.models });
    }
    if (resumeId && agent.resumeFailed) await postActivity(message, GEMINI_PLAN_RESUME_FAILED_NOTE);
    return agent;
  }

  async function postActivity(message, text) {
    if (!text) return;
    await post('/api/activity', {
      messageId: message.id, conversationId: message.conversationId, mode: message.relayMode || 'agent', text, ...attemptFields(message),
    });
  }

  function requestedModel(message) {
    const raw = String(message?.model || '').trim();
    const explicit = raw && raw.toLowerCase() !== 'auto' ? raw : '';
    const chosen = explicit || String(message?.providerModel || '').trim() || defaultModel;
    if (!chosen) return '';
    const { base, effort } = splitGeminiPlanModelId(chosen);
    const wanted = String(message?.reasoningEffort || '').trim().toLowerCase() || effort;
    const ids = (agent?.models?.models || []).map((entry) => entry.id);
    return joinGeminiPlanModelId(base, wanted, ids);
  }

  // ---------------------------------------------------------------- output --

  async function dispatch(state, action) {
    const { message } = state;
    const base = { messageId: message.id, conversationId: message.conversationId, mode: message.relayMode || 'agent', ...attemptFields(message) };
    turnStarts.noteAction(message, action);
    switch (action.channel) {
      case 'stream':
        await post('/api/stream', { ...base, text: action.payload.text, done: action.payload.done === true });
        return;
      case 'thought':
        // Read once per turn: a switch mid-thought never leaves one open.
        if ((state.thoughtsHidden ??= parseThinkingDisplay(getThinking()?.display) === 'omitted')) return;
        await post('/api/thought', { ...base, reasoningId: action.payload.reasoningId, text: action.payload.text, done: action.payload.done === true });
        return;
      case 'activity':
        await post('/api/activity', { ...base, text: action.payload.text });
        return;
      case 'context':
        state.fill = action.payload;
        return;
      case 'title':
        await post(GEMINI_PLAN_ROUTES.sessionInfo, { conversationId: message.conversationId, title: action.payload.title });
        return;
      case 'commands':
        agent?.setCommands(action.payload.names);
        return;
      default:
    }
  }

  async function publishResponse(message, { text, model, terminalError = null, kind = null, consumedSteerIds = [], partialText = '' }) {
    const body = {
      messageId: message.id,
      conversationId: message.conversationId,
      text: String(text || ''),
      model: model || null,
      modelOrigin: String(message?.model || '').trim().toLowerCase() === 'auto' ? 'auto' : 'manual',
      ...(terminalError ? { terminalError } : {}),
      ...(kind ? { kind } : {}),
      ...(consumedSteerIds.length ? { consumedSteerIds } : {}),
      // What a turn paused at the plan's limit had written: kept above the note.
      ...(partialText ? { partialText } : {}),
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

  // A steered row's settle marker, at most once: retried, then a terminal
  // failure, never a requeue (agy has seen the prompt).
  async function publishSettleMarker(message, { text, model, kind, variant }) {
    for (let attempt = 0; attempt <= settleRetryDelaysMs.length; attempt += 1) {
      if (attempt) await sleep(settleRetryDelaysMs[attempt - 1]);
      const outcome = await publishResponse(message, { text, model, kind });
      if (outcome !== 'failed') return;
    }
    const terminalError = buildSteerSettleFailure(message, { variant, agentLabel: GEMINI_PLAN_AGENT_LABEL });
    await publishResponse(message, { text: terminalError.message, model, terminalError });
  }

  async function publishTokens(state, model) {
    const usage = sumUsage(state.usages);
    const entry = turnTokenEntry(usage, model);
    if (!entry) return;
    await post(GEMINI_PLAN_ROUTES.turnTokens, {
      conversationId: state.message.conversationId,
      turnId: String(state.message.id),
      runId: state.message.attemptId || tokenRunId,
      provider: GEMINI_PLAN_PROVIDER_ID,
      ...(sdkSessionId ? { nativeSessionId: sdkSessionId } : {}),
      at: new Date().toISOString(),
      models: [entry],
    });
  }

  async function publishContext(state, model) {
    const built = buildGeminiPlanContextUsage({ fill: state.fill, model });
    if (!built) return;
    await post(GEMINI_PLAN_ROUTES.contextUsage, {
      conversationId: state.message.conversationId, sdkSessionId, model, ...built,
    });
  }

  // ----------------------------------------------------------------- turns --

  async function remoteRelayCallInFlight() {
    return (await fetchRemoteRelayInflight({ api, conversationId: sdkSessionId })) > 0;
  }

  function watchdog() {
    return {
      ...(turnCeilingMs !== null ? { maxTurnMs: turnCeilingMs > 0 ? turnCeilingMs : 0 } : {}),
      holdStall: remoteRelayCallInFlight,
    };
  }

  /** Send one prompt of the turn; the turn ends when the last open one settles. */
  function startPrompt(state, entry, blocks) {
    state.openPrompts += 1;
    state.prompts.push(entry);
    const current = agent;
    Promise.resolve()
      .then(() => current.prompt(blocks, watchdog()))
      .then((result) => {
        entry.result = result || {};
        state.usages.push(promptResultUsage(result));
        if (entry.role === 'primary') {
          try { promptDelivered({ message: entry.message, agent: current }); } catch (error) { dbg('promptDelivered failed', error?.message || String(error)); }
        }
      }, (error) => { entry.error = error; })
      .finally(() => {
        entry.settledAt = state.settleSeq += 1;
        state.openPrompts -= 1;
        if (state.openPrompts === 0) state.ending = true;
        if (state.openPrompts === 0) state.resolvePrompts();
      });
  }

  function steeringHold() {
    if (!turn || turn.ending) return null;
    if (turn.compaction) return 'compaction';
    if (turn.cancelled) return 'other';
    // A delivery of another relay mode was handed back: the relay holds the
    // queue until this turn ends, then delivers it as its own turn.
    if (turn.ownTurnWaiting) return 'other';
    if (!turn.promptSent) return 'delivery';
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
    // The steer gets the same preparation as a turn (the permission context
    // from the live selection); its mode equals the turn's.
    const current = agent;
    try {
      await prepareTurn({ message, agent: current });
    } catch (error) {
      dbg('steer preparation failed', error?.message || String(error));
    }
    // The turn may have changed while the preparation ran: never drop the
    // message. A stopped turn hands it back (the relay delivers it again when
    // the worker is ready); an ended one lets it start the next turn.
    if (turn !== state || state.ending || state.cancelled || agent !== current) {
      if (state.cancelled && !state.ending && turn === state) return handBack(message);
      await state.finished;
      return handlePendingPayload(pending);
    }
    const text = withSteerNote(buildGrokUserText(message));
    const entry = { message, role: 'steer' };
    state.steers.push(entry);
    dbg('steering a delivery into the running turn', message.id);
    void post('/api/queue-consumed', {
      conversationId: String(message.conversationId || sdkSessionId || ''),
      entries: [{ id: String(message.id), attemptId: message.attemptId || null }],
    });
    startPrompt(state, entry, [{ type: 'text', text }]);
    await state.finished;
    return true;
  }

  function cancelTurn(state) {
    if (state.cancelled) return;
    state.cancelled = true;
    const current = agent;
    // agy is still starting (initialize, session/load): the start is aborted
    // and agy killed, instead of waiting out the request timeouts.
    if (!current) {
      state.startAbort.abort();
      return;
    }
    // The open permission requests are answered `cancelled` inside cancel(),
    // before the session/cancel notification goes out.
    try { current.cancel(); } catch (error) { dbg('session/cancel failed', error?.message || String(error)); }
    state.killTimer = setTimeoutImpl(() => {
      if (state.openPrompts > 0) void killAgent('no prompt result after cancel');
    }, cancelKillMs);
    state.killTimer?.unref?.();
  }

  /**
   * A steer whose own prompt agy refused was never answered: its row is not
   * consumed after all and ends as a visible failure with a Resend, never as
   * folded. -32000 there signs out as anywhere else.
   */
  async function failRefusedSteer(entry, model, signOut) {
    const classified = classifyGeminiPlanError(entry.error);
    if (classified.isAuth) await signOut();
    const { message } = entry;
    await post('/api/queue-consumed', {
      conversationId: String(message.conversationId || sdkSessionId || ''),
      entries: [{ id: String(message.id), attemptId: message.attemptId || null }],
      consumed: false,
    });
    const terminalError = { ...buildSteerSettleFailure(message, { variant: 'turnFailed', agentLabel: GEMINI_PLAN_AGENT_LABEL }), detail: classified.message };
    await publishResponse(message, { text: `${terminalError.message} (${classified.message})`, model, terminalError });
  }

  async function settle(state, model) {
    const { message } = state;
    await state.dispatchChain;
    // The worker is stopping: the relay takes the rows back as interrupted
    // (a new worker loads the session); nothing here reads as their outcome.
    if (disposing) {
      dbg('worker stopping mid-turn; the rows are left to the relay', message.id);
      return;
    }
    for (const action of state.normalizer.finish()) await dispatch(state, action);
    void publishTokens(state, model);
    void publishContext(state, model);
    const text = state.normalizer.text();
    let signedOut = false;
    const signOut = async () => {
      if (signedOut) return;
      signedOut = true;
      try { await onSignedOut(); } catch {}
    };
    // The turn's outcome is the last prompt to settle. A steer that failed
    // while another prompt was still open was refused: it decides only its
    // own row. One that failed last carried the turn (agy ends the earlier
    // prompt at once on a steer), so its error is the turn's.
    const last = state.prompts.slice().sort((a, b) => b.settledAt - a.settledAt)[0];
    const lastError = last?.error || null;
    const refused = state.steers.filter((entry) => entry.error && entry !== last);
    const answered = state.steers.filter((entry) => !refused.includes(entry));
    const steers = answered.map((entry) => ({ id: String(entry.message.id), attemptId: entry.message.attemptId || null }));
    if (!state.cancelled) {
      for (const entry of refused) await failRefusedSteer(entry, model, signOut);
    }
    if (state.cancelled) {
      // As for Grok: the stop's own acknowledgement settles the row; what
      // streamed stays.
      await post('/api/stream', { messageId: message.id, conversationId: message.conversationId, mode: message.relayMode || 'agent', text, done: true, ...attemptFields(message) });
      for (const entry of state.steers) await publishSettleMarker(entry.message, { text: STEER_STOPPED_TEXT, model, kind: 'stopped', variant: 'stopped' });
      return;
    }
    if (lastError) {
      const classified = classifyGeminiPlanError(lastError);
      if (classified.isAuth) await signOut();
      await publishResponse(message, { text: text || `System note: ${classified.message}`, model, terminalError: terminalErrorOf(classified, message), consumedSteerIds: steers, partialText: classified.isLimit ? text : '' });
      for (const entry of answered) await publishSettleMarker(entry.message, { text: STEER_TURN_FAILED_TEXT, model, kind: 'stopped', variant: 'turnFailed' });
      if (agent?.exited || classified.isAuth || classified.isStalled) await killAgent('turn failed');
      return;
    }
    if (String(message.relayMode || '').toLowerCase() === 'plan' && countPlanLikeLines(text) >= 2) {
      const board = buildGrokPlanReadyBoardPayload({ message, planText: text });
      if (board) await post('/api/relay-board', board);
    }
    const published = text || EMPTY_TURN_COMPLETION_NOTE;
    await post('/api/stream', { messageId: message.id, conversationId: message.conversationId, mode: message.relayMode || 'agent', text: published, done: true, ...attemptFields(message) });
    await publishResponse(message, { text: published, model, consumedSteerIds: steers });
    for (const entry of answered) await publishSettleMarker(entry.message, { text: STEER_FOLDED_TEXT, model, kind: 'folded', variant: 'folded' });
  }

  function newTurnState(message, compaction = false) {
    let resolvePrompts;
    let resolveFinished;
    const state = {
      message,
      steers: [],
      prompts: [],
      usages: [],
      openPrompts: 0,
      settleSeq: 0,
      fill: null,
      compaction,
      cancelled: false,
      ending: false,
      promptSent: false,
      killTimer: null,
      startAbort: new AbortController(),
      sinkSet: false,
      dispatchChain: Promise.resolve(),
      normalizer: createGeminiPlanNormalizer({ seenUnknownKinds, dbg }),
      promptsDone: new Promise((resolve) => { resolvePrompts = resolve; }),
      finished: new Promise((resolve) => { resolveFinished = resolve; }),
    };
    state.resolvePrompts = resolvePrompts;
    state.resolveFinished = resolveFinished;
    return state;
  }

  async function runTurn(message) {
    const compaction = isCompactText(message.text || message.content);
    const state = newTurnState(message, compaction);
    turn = state;
    const controlState = controlPoller?.start?.({ queueMessageId: message.id, onAbortTurn: async () => cancelTurn(state) });
    try {
      let model = requestedModel(message);
      try {
        await ensureAgent(message, model, state.startAbort.signal);
      } catch (error) {
        agent = null;
        // Stopped while agy started: the stop's acknowledgement settles the
        // row, and a worker that is stopping leaves it to the relay.
        if (state.cancelled || disposing) return true;
        const classified = classifyGeminiPlanError(error);
        if (classified.isAuth) {
          try { await onSignedOut(); } catch {}
        }
        await publishResponse(message, { text: `System note: ${classified.message}`, model: model || null, terminalError: terminalErrorOf(classified, message) });
        agent = null;
        return true;
      }
      model = requestedModel(message);
      if (model && model !== agent.currentModelId) {
        const switched = await agent.setModel(model);
        if (!switched.ok && switched.code === GEMINI_PLAN_ERROR_CODES.modelNeedsTelemetry) {
          // Refused, not run on the session's old model.
          const classified = { code: switched.code, message: switched.reason };
          await publishResponse(message, { text: `System note: ${classified.message}`, model: agent.currentModelId || null, terminalError: terminalErrorOf(classified, message) });
          return true;
        }
        if (!switched.ok) await postActivity(message, GEMINI_PLAN_MODEL_SWITCH_NOTE);
      }
      try {
        await prepareTurn({ message, agent });
      } catch (error) {
        dbg('turn preparation failed', error?.message || String(error));
      }
      const turnModel = agent.currentModelId || model || null;
      if (compaction && !agent.commands.includes(COMPACT_COMMAND)) {
        await publishResponse(message, { text: GEMINI_PLAN_NO_COMPACT_NOTE, model: turnModel });
        return true;
      }
      state.sinkSet = true;
      agent.setUpdateSink((update) => {
        const actions = state.normalizer.normalizeAcpUpdate(update);
        if (!actions.length) return;
        state.dispatchChain = state.dispatchChain.then(async () => {
          for (const action of actions) await dispatch(state, action);
        }).catch((error) => dbg('dispatch failed', error?.message || String(error)));
      });
      let text;
      if (compaction) {
        text = '/compact';
      } else {
        const nudge = grokModeNudge(message.relayMode, lastNudgedMode);
        const current = agent;
        const prefix = await Promise.resolve().then(() => promptPrefix(message, { agent: current })).catch(() => '');
        text = [prefix, nudge, buildGrokUserText(message)].filter(Boolean).join('\n\n');
        lastNudgedMode = String(message.relayMode || 'agent').trim().toLowerCase();
      }
      // Stopped before anything was sent: nothing goes to agy.
      if (state.cancelled) return true;
      let blocks;
      try {
        blocks = compaction ? null : promptBlocks(text, message, { agent });
      } catch (error) {
        dbg('prompt blocks failed; sending text only', error?.message || String(error));
      }
      if (!Array.isArray(blocks) || !blocks.length) blocks = [{ type: 'text', text }];
      startPrompt(state, { message, role: 'primary' }, blocks);
      state.promptSent = true;
      await state.promptsDone;
      if (state.killTimer) clearTimeoutImpl(state.killTimer);
      agent?.setUpdateSink(null);
      await settle(state, turnModel);
      return true;
    } finally {
      controlPoller?.stop?.(controlState);
      if (state.killTimer) clearTimeoutImpl(state.killTimer);
      // A turn that ends any way (a stop before its prompt included) takes
      // its sink with it: no later frame lands on its row.
      if (state.sinkSet) agent?.setUpdateSink(null);
      if (turn === state) turn = null;
      state.resolveFinished();
    }
  }

  async function handlePendingPayload(pending) {
    const message = pending?.message || pending;
    if (!message?.id) return false;
    // A turn agy started by itself is being registered: wait for its row,
    // then this delivery is held behind it like behind any turn.
    if (!turn && linger) await linger.ready;
    const running = turn;
    if (running) {
      if (canSteer() && relayModeOf(message) !== relayModeOf(running.message)) {
        // Never folded into a turn of another mode (a plan turn must not
        // gain an agent steer's permissions): it runs as its own turn after.
        // The worker claims only rows it runs: it hands this one back, and
        // reports the hold, so the relay keeps it queued (cancellable, no
        // retry spent) and delivers it when this turn has ended.
        dbg('delivery in another relay mode; handed back to run after the current turn', message.id);
        running.ownTurnWaiting = true;
        return handBack(message);
      }
      if (running.lingering) return handBack(message);
      if (canSteer()) return steerInto(running, message, pending);
      if (running.ending) {
        // The turn's last result is in: this is a new turn, after it.
        await running.finished;
        return handlePendingPayload(pending);
      }
      return handBack(message);
    }
    try {
      return await runTurn(message);
    } catch (error) {
      if (disposing) return false;
      const classified = classifyGeminiPlanError(error);
      dbg('turn failed', classified.code, classified.message);
      await publishResponse(message, { text: `System note: ${classified.message}`, model: defaultModel || null, terminalError: terminalErrorOf(classified, message) });
      await killAgent('turn handling failed');
      return true;
    }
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
    // Every prompt of the turn has its result and the turn is settling.
    isTurnEnding: () => Boolean(turn?.ending),
    canSteer,
    steeringHold,
    // agy's own background commands are not visible with terminal:false.
    backgroundTaskCount: () => 0,
    get nativeSessionId() { return nativeSessionId; },
    get agent() { return agent; },
    setTurnCeilingMs(value) {
      const ms = Number(value);
      turnCeilingMs = Number.isFinite(ms) && ms >= 0 ? ms : null;
    },
    /** The conversation is archived or the worker stops: session/close, then kill. */
    dispose: async () => {
      disposing = true;
      if (linger?.timer) clearTimeoutImpl(linger.timer);
      finishedTurns.stop();
      await closeAgent('dispose');
    },
  };
}
