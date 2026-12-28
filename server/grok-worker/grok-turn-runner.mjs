import { randomUUID } from 'node:crypto';
import {
  createGrokAgentHandle,
  startGrokTurn,
  classifyGrokError,
} from './grok-sdk-adapter.mjs';
import { AcpClient, toAcpStdioMcpServer, withAcpMcpServers } from './acp-client.mjs';
import { buildGrokContextUsage, resolveGrokContextWindow } from './grok-context-usage.mjs';
import { extractGrokUsageFromPromptResult, normalizeGrokTurnUsage } from '../services/plan-usage-grok.mjs';
import {
  OAR_MCP_SERVER_NAME,
  OAR_MCP_TOOL_NAMES,
  buildOarMcpServerLaunch,
  isOarMcpServerDisabled,
  withOarMcpTools,
} from '../mcp/oar-mcp-server.mjs';
import { gatewayBridgeLaunches, writeGatewayBridgeHandoffs } from '../mcp/oar-mcp-bridge.mjs';
import { createPreviewInstructionsProvider } from '../../shared/preview-instructions.mjs';
import { REMOTE_RELAY_TOOL_NAME, fetchRemoteRelayInflight } from '../../shared/remote-relay-tool-core.mjs';
import { PREVIEW_TOOL_NAME } from '../../shared/preview-tool-core.mjs';
import { renderMathInstructionBlock } from '../../shared/math-instructions.mjs';
import { renderMediaEmbedInstructionBlock } from '../../shared/media-embed-instructions.mjs';
import { countPlanLikeLines } from '../../shared/plan-lines.mjs';
import { PLAN_BOARD_ACTIONS } from '../../shared/plan-board-actions.mjs';
import { EMPTY_TURN_COMPLETION_NOTE } from '../../shared/empty-turn-completion.mjs';
import { createFinishedTurnStore } from '../../shared/worker-runtime/finished-turns.mjs';
import { createTurnStartReporter } from '../../shared/worker-runtime/turn-started.mjs';
import { explainLaunchFailure, missingWorkingDirectoryError } from '../../shared/worker-runtime/working-directory.mjs';

// Grok has no exit-plan tool, so the only board source is the plan-mode
// text-shape fallback; the payload matches the Claude/Cursor workers'.
export function buildGrokPlanReadyBoardPayload({
  message,
  planText = '',
  source = 'plan-mode-fallback',
} = {}) {
  const summary = String(planText || '').trim();
  if (!summary) return null;
  return {
    queueId: message?.id,
    messageId: message?.id,
    conversationId: message?.conversationId,
    mode: message?.relayMode || 'agent',
    boardType: 'plan_ready',
    title: 'Plan ready for review',
    body: summary,
    actions: PLAN_BOARD_ACTIONS,
    recommendedAction: null,
    context: {
      source,
      queueMessageId: message?.id || null,
      conversationId: message?.conversationId || null,
      relayMode: message?.relayMode || 'agent',
    },
  };
}

function buildGrokTerminalError(classified, message) {
  return {
    kind: 'grok-turn-failed',
    code: classified.code,
    stableCode: classified.code,
    message: classified.text || classified.message,
    ...(classified.guidance ? { guidance: classified.guidance } : {}),
    // A stalled turn was cancelled and its agent is restarted for the next
    // message, so sending the message again is all it takes.
    ...(classified.isStalled ? { guidance: 'Send the message again to retry.' } : {}),
    failedAt: new Date().toISOString(),
    queueMessageId: String(message?.id || '') || null,
  };
}

const MODE_NUDGES = {
  ask: '[Relay mode: ask] Prioritize clarification questions before implementation work; '
    + 'do not make broad assumptions when a question would materially change the result.',
  autopilot: '[Relay mode: autopilot] Keep moving unless user input is truly blocking; avoid unnecessary questions.',
  plan: '[Relay mode: plan] Produce a concrete plan before making code changes; prefer outlining steps over implementing.',
};

export function grokModeNudge(relayMode, previousMode = '') {
  const mode = String(relayMode || 'agent').trim().toLowerCase();
  const previous = String(previousMode || '').trim().toLowerCase();
  if (mode === previous) return '';
  if (MODE_NUDGES[mode]) return MODE_NUDGES[mode];
  if (MODE_NUDGES[previous]) return `[Relay mode: ${mode}] Previous relay-mode instructions no longer apply.`;
  return '';
}

// The Grok CLI names an MCP tool `<server>__<tool>`, and its use_tool refuses
// a bare tool name.
const GROK_MCP_TOOL_NAME_SEPARATOR = '__';

/**
 * The one-line note on how Grok reaches the relay's tools on OAR's MCP
 * server. Without it the model tends to guess the bare tool name first and
 * only gets the call right on the retry. It names the tools the server lists:
 * both, or those the session's tool selection leaves on.
 */
export function grokOarToolNamesNote(serverName = OAR_MCP_SERVER_NAME, tools = [PREVIEW_TOOL_NAME, REMOTE_RELAY_TOOL_NAME]) {
  const qualified = (tool) => `\`${serverName}${GROK_MCP_TOOL_NAME_SEPARATOR}${tool}\``;
  const names = tools.length === 1
    ? `its qualified name, ${qualified(tools[0])}`
    : `their qualified names, ${tools.map(qualified).join(' and ')}`;
  const tool = tools.length === 1 ? 'tool lives' : 'tools live';
  return `The relay's ${tool} on the MCP server \`${serverName}\`: call ${tools.length === 1 ? 'it' : 'them'} through use_tool by ${names}. `
    + `A bare name such as \`${tools[0]}\` is refused.`;
}

/** Whether two selections give the same OAR tools (null = every tool on); built-ins have no switch here. */
function sameOarTools(a, b) {
  return [PREVIEW_TOOL_NAME, REMOTE_RELAY_TOOL_NAME].every((name) => (a?.[name] !== false) === (b?.[name] !== false));
}

/** The OAR tools a session's tool selection leaves on, in the note's order (preview first). */
function grokOarToolsOn(tools) {
  return [PREVIEW_TOOL_NAME, REMOTE_RELAY_TOOL_NAME].filter((name) => tools?.[name] !== false);
}

export function buildGrokUserText(message = {}) {
  const text = String(message?.text || message?.content || '').trim();
  const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
  const notes = [];
  for (const attachment of attachments) {
    const name = String(attachment?.name || attachment?.filename || '').trim();
    const pathValue = String(attachment?.path || attachment?.absolutePath || '').trim();
    if (pathValue) notes.push(`[Attached file: ${pathValue}]`);
    else if (name) notes.push(`[Attached file: ${name}]`);
  }
  return [text, ...notes, String(message?.projectHint || '').trim()].filter(Boolean).join('\n\n');
}

/**
 * Execute one delivered relay turn against the Grok CLI ACP surface.
 */
export function createGrokTurnRunner({
  api,
  sdkSessionId,
  cwd,
  defaultModel = '',
  command = 'grok',
  alwaysApprove = true,
  controlPoller,
  createAgentHandleImpl = createGrokAgentHandle,
  startGrokTurnImpl = startGrokTurn,
  classifyErrorImpl = classifyGrokError,
  // The error a Grok CLI started in `cwd` fails with up front, or null
  // (shared/worker-runtime/working-directory.mjs).
  checkWorkingDirectoryImpl = missingWorkingDirectoryError,
  getPreviewInstructions = createPreviewInstructionsProvider({ api }),
  env = process.env,
  nodePath = process.execPath,
  // The OAR MCP server launch (`{ command, args, env }`) every Grok session
  // gets through ACP `mcpServers`; undefined builds the default for this
  // worker's conversation, null leaves Grok without it.
  oarMcpServer = undefined,
  // The terminals' background-task rows (grok-background-tasks.mjs), built
  // by the worker entry; without one no terminal is published.
  taskPublisher = null,
  // The turns this worker finished, kept until the relay has their result
  // (shared/worker-runtime/finished-turns.mjs). The worker entry hands the
  // same store to its socket link and heartbeat.
  finishedTurns: finishedTurnsOption = null,
  // Reports each delivered turn's start and first tool call to the relay
  // (shared/worker-runtime/turn-started.mjs); built from `api` when absent.
  turnStartReporter = null,
  // The session's tool selection (shared/session-tools.mjs): the map of the
  // latest delivery, or null for every tool on. The OAR MCP server lists only
  // the tools that are on (--tools), and none on means no server; Grok's own
  // tools have no switch.
  getSessionTools = () => null,
  // The session's MCP gateway as delivered ({ url, servers } or null): one
  // stdio shim (oar-mcp-bridge.mjs) per registry server the selection has
  // on, as `<server>__<tool>`. The gateway refuses a server switched off at
  // once; the CLI drops its entry at the next restart.
  getMcpGateway = () => null,
  dbg = () => {},
} = {}) {
  const finishedTurns = finishedTurnsOption || createFinishedTurnStore({ api, dbg });
  const turnStarts = turnStartReporter || createTurnStartReporter({ api, dbg });
  const terminalTasks = taskPublisher;
  // The OAR MCP server gives Grok the relay's real tools — `preview` and
  // `relay_tool` — bound to this conversation.
  // `OAR_MCP_SERVER=0` is the operator's way back to the preview instruction
  // block, should an agent build turn out to ignore ACP `mcpServers`.
  const oarMcpLaunch = oarMcpServer !== undefined
    ? (oarMcpServer || null)
    : (() => {
      if (isOarMcpServerDisabled(env)) return null;
      try {
        return buildOarMcpServerLaunch({ nodePath, conversationId: sdkSessionId, env });
      } catch (error) {
        dbg('oar mcp server unavailable', error?.message || String(error));
        return null;
      }
    })();
  // The ACP server entries for a tool selection: the server with --tools
  // when a selection is known, none when it leaves no OAR tool on.
  const ownMcpServersFor = (tools) => {
    if (!oarMcpLaunch) return [];
    if (!tools) return [toAcpStdioMcpServer(oarMcpLaunch, OAR_MCP_SERVER_NAME)];
    const on = OAR_MCP_TOOL_NAMES.filter((name) => tools[name] !== false);
    return on.length ? [toAcpStdioMcpServer(withOarMcpTools(oarMcpLaunch, on), OAR_MCP_SERVER_NAME)] : [];
  };
  const acpMcpServersFor = (tools) => [
    ...ownMcpServersFor(tools),
    ...gatewayBridgeLaunches({ tools, gateway: getMcpGateway(), conversationId: sdkSessionId, env, nodePath }).map(({ name, launch }) => toAcpStdioMcpServer(launch, name)),
  ];
  // The selection the running CLI's session was opened with, and its servers.
  let handleSessionTools = getSessionTools() || null;
  let acpMcpServers = acpMcpServersFor(handleSessionTools);
  let agentHandle = null;
  let grokNativeSessionId = '';
  let activeMessage = null;
  let waitingForTurn = false;
  let currentAbortController = null;
  let lastNudgedRelayMode = '';
  // ACP has no system-prompt seam, so capability guidance rides the prompt
  // prefix like the mode nudge — once per worker, since the Grok session keeps
  // the history it was told in.
  let previewInstructionsSent = false;
  let mediaInstructionsSent = false;
  let oarToolNamesSent = false;
  // The user's max-turn-duration ceiling (0 = no limit), piggybacked on queue
  // deliveries; null means no delivery has told us yet and the ACP defaults
  // apply.
  let turnCeilingMs = null;

  function getActiveQueueMessageId() {
    return waitingForTurn ? String(activeMessage?.id || '') : '';
  }

  // Crash-guard shape: the attempt id, when known, fences the dying worker's
  // requeue so it cannot yank back a row a successor attempt now owns.
  function getActiveQueueAttempt() {
    if (!waitingForTurn || !activeMessage?.id) return null;
    return { id: String(activeMessage.id), attemptId: activeMessage.attemptId || null, ...turnStarts.requeueFields(activeMessage) };
  }

  function isTurnActive() {
    return waitingForTurn;
  }

  async function dispose() {
    finishedTurns.stop();
    try {
      await agentHandle?.close?.();
    } catch (error) {
      dbg('grok agent close failed on dispose', error?.message || String(error));
    }
    agentHandle = null;
  }

  async function persistNativeSessionId(message, sessionId) {
    const normalized = String(sessionId || '').trim();
    if (!normalized || normalized === grokNativeSessionId) return;
    try {
      await api('POST', '/api/grok-native-session', {
        conversationId: message.conversationId,
        grokNativeSessionId: normalized,
      });
      grokNativeSessionId = normalized;
    } catch (error) {
      dbg('grok native session persist failed', error?.message || String(error));
    }
  }

  async function ensureAgentHandle(message, model) {
    const sessionTools = getSessionTools() || null;
    // A changed set of gateway servers restarts it the same way.
    if (agentHandle && (!sameOarTools(sessionTools, handleSessionTools) || JSON.stringify(acpMcpServersFor(sessionTools)) !== JSON.stringify(acpMcpServers))) {
      // The MCP servers are fixed when the session opens: restart the CLI and
      // load the same session with the new list (and tell the model again).
      dbg('grok tool selection changed, restarting the CLI');
      try {
        await agentHandle.close?.();
      } catch (error) {
        dbg('grok agent close failed on tool selection change', error?.message || String(error));
      }
      agentHandle = null;
      oarToolNamesSent = false;
      previewInstructionsSent = false;
    }
    if (agentHandle) return agentHandle;
    handleSessionTools = sessionTools;
    acpMcpServers = acpMcpServersFor(sessionTools);
    // The CLI is spawned in the conversation's folder; a folder that is gone
    // fails with ENOENT, which would otherwise read as a CLI that is not
    // installed (classifyGrokError).
    const missingFolder = checkWorkingDirectoryImpl(cwd);
    if (missingFolder) throw missingFolder;
    // Each shim of the CLI about to start takes its one-time code from its
    // handoff file and swaps it at the gateway for its bridge token.
    writeGatewayBridgeHandoffs({ tools: sessionTools, gateway: getMcpGateway(), conversationId: sdkSessionId, env, log: (text) => dbg(text) });
    const resumeId = String(message.grokNativeSessionId || grokNativeSessionId || '').trim();
    agentHandle = await createAgentHandleImpl({
      command,
      cwd,
      alwaysApprove,
      nativeSessionId: resumeId,
      model,
      ...(terminalTasks ? { taskObserver: terminalTasks } : {}),
      // The adapter builds the ACP client and opens the session in one step,
      // so the client it builds must already carry the MCP servers — for
      // session/new and for session/load alike.
      ...(acpMcpServers.length
        ? { AcpClientImpl: withAcpMcpServers(AcpClient, acpMcpServers), mcpServers: acpMcpServers }
        : {}),
      dbg,
    }).catch((error) => { throw explainLaunchFailure(error, cwd, { check: checkWorkingDirectoryImpl }); });
    if (agentHandle.sessionId) {
      await persistNativeSessionId(message, agentHandle.sessionId);
    }
    // A silent fresh start after a failed session/load looks like the
    // conversation lost its memory for no reason — say so in the transcript.
    if (agentHandle.resumeFailed && message?.id) {
      await postActivity(message, 'System note: the previous Grok session could not be restored; this turn starts a fresh agent session without the earlier context.');
    }
    return agentHandle;
  }

  /**
   * The inactivity hold. A relay_tool call runs inside the MCP server, which
   * this worker cannot see: Grok just goes quiet for as long as the relay
   * waits on the remote turn. Before the ACP watchdog calls that a stall, the
   * relay is asked whether a call of this conversation is still in flight.
   * Keyed by the MCP server's own conversation id, which is what its calls
   * carry.
   */
  async function remoteRelayCallInFlight() {
    const inflight = await fetchRemoteRelayInflight({ api, conversationId: sdkSessionId });
    if (inflight > 0) dbg('relay_tool call in flight; holding the inactivity watchdog', String(inflight));
    return inflight > 0;
  }

  async function postActivity(message, text, subagentRunId = null) {
    if (!text) return;
    await api('POST', '/api/activity', {
      messageId: message.id,
      conversationId: message.conversationId,
      mode: message.relayMode || 'agent',
      text,
      ...(subagentRunId ? { subagentRunId } : {}),
      ...(message.attemptId ? { attemptId: message.attemptId } : {}),
    }).catch(() => {});
  }

  async function dispatchAction(message, action, state) {
    const { channel, payload } = action;
    if (channel === 'init') {
      state.responseModel = payload.model || state.responseModel;
      await persistNativeSessionId(message, payload.sessionId);
      return;
    }
    if (channel === 'stream') {
      if (!payload.subagentRunId) state.lastStreamedText = payload.text;
      await api('POST', '/api/stream', {
        messageId: message.id,
        conversationId: message.conversationId,
        mode: message.relayMode || 'agent',
        text: payload.text,
        done: payload.done === true,
        ...(payload.subagentRunId ? { subagentRunId: payload.subagentRunId } : {}),
        ...(message.attemptId ? { attemptId: message.attemptId } : {}),
      }).catch(() => {});
      return;
    }
    if (channel === 'thought') {
      await api('POST', '/api/thought', {
        messageId: message.id,
        conversationId: message.conversationId,
        mode: message.relayMode || 'agent',
        reasoningId: payload.reasoningId,
        text: payload.text,
        done: payload.done === true,
        ...(payload.subagentRunId ? { subagentRunId: payload.subagentRunId } : {}),
        ...(message.attemptId ? { attemptId: message.attemptId } : {}),
      }).catch(() => {});
      return;
    }
    if (channel === 'activity') {
      await postActivity(message, payload.text, payload.subagentRunId);
      return;
    }
    if (channel === 'subagent') {
      await api('POST', '/api/subagent-run', {
        messageId: message.id,
        conversationId: message.conversationId,
        subagentRunId: payload.subagentRunId,
        parentSubagentId: payload.parentSubagentId || undefined,
        displayName: payload.displayName || undefined,
        status: payload.status,
        // A background run outlives its turn: the relay leaves it open.
        ...(payload.background === true ? { background: true } : {}),
        ...(payload.subagentType ? { subagentType: payload.subagentType } : {}),
        ...(message.attemptId ? { attemptId: message.attemptId } : {}),
      }).catch(() => {});
      if (payload.status === 'completed' || payload.status === 'failed' || payload.status === 'cancelled') {
        // The panel row of a run that ended here ends with it.
        await terminalTasks?.subagentRunEnded?.(payload.subagentRunId, payload.status);
      }
      return;
    }
    if (channel === 'result') {
      state.result = payload;
      state.responseModel = payload.model || state.responseModel;
      // Prefer the prompt-result usage blob; fall back to a normalized stream usage.
      if (payload?.usage) {
        state.turnUsage = normalizeGrokTurnUsage(payload.usage)
          || extractGrokUsageFromPromptResult({ _meta: payload.usage })
          || state.turnUsage;
      }
    }
  }

  /**
   * Ship the turn's token usage to the relay as a context-window breakdown.
   * Advisory data: a failure here must not disturb the turn's response.
   */
  async function publishContextUsage(message, state, model) {
    if (!state.turnUsage) return;
    const usageModel = state.responseModel || state.turnUsage.modelId || model || '';
    const contextWindow = resolveGrokContextWindow(
      usageModel,
      agentHandle?.discovered?.contextWindowsByModel || {},
    );
    const built = buildGrokContextUsage({
      usage: state.turnUsage,
      model: usageModel,
      contextWindow,
    });
    if (!built) return;
    await api('POST', '/api/grok-context-usage', {
      conversationId: message.conversationId,
      sdkSessionId,
      model: usageModel,
      contextUsage: built.contextUsage,
      modelUsage: built.modelUsage,
    }).catch((error) => {
      dbg('context usage publish failed', error?.message || String(error));
    });
  }

  // A process without the row's attempt id names its run once (POST
  // /api/turn-token-usage): a turn requeued onto a restarted worker is a
  // second run of it.
  const tokenRunId = randomUUID();

  /**
   * Ship the turn's tokens to the token booking: per model where
   * the agent breaks them down, else the turn's totals under its model, with
   * the agent's own cost. Grok counts fresh input apart from the cache
   * (grok-context-usage.mjs adds the three up). Advisory, fire-and-forget.
   */
  async function publishTurnTokens(message, state, model) {
    const usage = state.turnUsage;
    if (!usage || !message?.id) return;
    const entry = (source, entryModel) => ({
      model: entryModel,
      inputTokens: source.inputTokens,
      outputTokens: source.outputTokens,
      cacheWriteTokens: source.cacheCreationTokens,
      cacheReadTokens: source.cachedReadTokens,
      reasoningTokens: source.reasoningTokens,
      ...(source.costUsd !== null && source.costUsd !== undefined ? { costUsd: source.costUsd, costSource: 'provider' } : {}),
    });
    const turnModel = state.responseModel || usage.modelId || model || '';
    const models = Array.isArray(usage.modelUsage) && usage.modelUsage.length
      ? usage.modelUsage.map((item) => entry(item, item.model))
      : (turnModel ? [entry(usage, turnModel)] : []);
    if (!models.length) return;
    await api('POST', '/api/turn-token-usage', {
      conversationId: message.conversationId,
      turnId: String(message.id),
      runId: message.attemptId || tokenRunId,
      provider: 'grok',
      ...(sdkSessionId ? { nativeSessionId: sdkSessionId } : {}),
      at: usage.capturedAt || new Date().toISOString(),
      models,
    }).catch((error) => {
      dbg('turn token publish failed', error?.message || String(error));
    });
  }

  /**
   * Ship per-turn token/cost totals for the Check Usage Grok card. Advisory:
   * failures never disturb the turn reply.
   */
  async function publishPlanUsage(message, state) {
    if (!state.turnUsage) return;
    await api('POST', '/api/grok-plan-usage', {
      conversationId: message.conversationId,
      sdkSessionId,
      usage: state.turnUsage,
      model: state.responseModel || state.turnUsage.modelId || '',
      capturedAt: state.turnUsage.capturedAt || new Date().toISOString(),
    }).catch((error) => {
      dbg('plan usage publish failed', error?.message || String(error));
    });
  }

  async function publishFinalStream(message, text) {
    await api('POST', '/api/stream', {
      messageId: message.id,
      conversationId: message.conversationId,
      mode: message.relayMode || 'agent',
      text: String(text || ''),
      done: true,
      ...(message.attemptId ? { attemptId: message.attemptId } : {}),
    }).catch(() => {});
  }

  // The turn ran: its result is kept until the relay takes it, posted again
  // while the relay cannot store it, and never requeued (that ran the prompt
  // a second time). A stale_attempt means a newer attempt owns the row.
  async function publishResponse(message, { text, model, terminalError = null, modelOrigin }) {
    const outcome = await finishedTurns.post({
      messageId: message.id,
      conversationId: message.conversationId,
      text: String(text || ''),
      model: model || null,
      modelOrigin: modelOrigin
        || (String(message?.model || '').trim().toLowerCase() === 'auto' ? 'auto' : 'manual'),
      ...(terminalError ? { terminalError } : {}),
      ...(message.attemptId ? { attemptId: message.attemptId } : {}),
    }).catch((error) => {
      dbg('response refused; not requeuing a turn that ran', message.id, error?.message || String(error));
      return 'failed';
    });
    if (outcome === 'stale') dbg('response rejected as stale_attempt; dropping superseded turn', message.id);
  }

  async function runTurn(message) {
    currentAbortController = new AbortController();
    const abortController = currentAbortController;
    const state = {
      result: null,
      lastStreamedText: '',
      responseModel: '',
      turnUsage: null,
    };
    let aborted = false;

    // The conversation's Grok model is pinned at bootstrap; the relay 409s a
    // per-message switch before delivery, so the request here can only match
    // the pinned model (or 'auto'). The handle keeps the model the session
    // was created with — it is never relabeled to a merely requested one.
    const requestedModel = String(message.model || '').trim();
    const perTurnModel = requestedModel && requestedModel.toLowerCase() !== 'auto'
      ? requestedModel
      : '';
    const model = perTurnModel
      || String(message.providerModel || '').trim()
      || defaultModel;

    await ensureAgentHandle(message, model);

    const modeNudge = grokModeNudge(message.relayMode, lastNudgedRelayMode);
    const userText = buildGrokUserText(message);
    // Advisory: a preview lookup that fails costs the guidance, never the turn.
    // With the OAR MCP server wired in, `preview` is a real tool and the HTTP
    // instruction block (which says there is none) would contradict it.
    // With the tool selection's preview off there is no block either.
    const previewBlock = previewInstructionsSent || acpMcpServers.length || handleSessionTools?.preview === false
      ? ''
      : await Promise.resolve()
        .then(() => getPreviewInstructions?.({ conversationId: message.conversationId || sdkSessionId || '' }))
        .catch(() => '');
    // The formula notation rides with the media block, once per worker.
    const mediaBlock = mediaInstructionsSent ? '' : `${renderMediaEmbedInstructionBlock()}\n\n${renderMathInstructionBlock()}`;
    // Only with OAR's MCP server attached, once per worker like the blocks above.
    const oarToolNamesBlock = !oarToolNamesSent && acpMcpServers.some((server) => server.name === OAR_MCP_SERVER_NAME)
      ? grokOarToolNamesNote(OAR_MCP_SERVER_NAME, grokOarToolsOn(handleSessionTools))
      : '';
    const promptText = [previewBlock, mediaBlock, oarToolNamesBlock, modeNudge, userText].filter(Boolean).join('\n\n');
    const pendingNudgedRelayMode = String(message.relayMode || 'agent').trim().toLowerCase();

    // The user's max-turn-duration setting overrides the worker-local
    // absolute cap: "No limit" (0) must not be silently trimmed to the
    // 30-minute default. The inactivity watchdog stays — it detects a dead
    // transport, not a long turn — but asks the relay before it fires while
    // Grok may be blocked on a relay_tool call.
    const watchdog = {
      ...(turnCeilingMs !== null ? { maxTurnMs: turnCeilingMs > 0 ? turnCeilingMs : 0 } : {}),
      ...(acpMcpServers.length ? { holdStall: remoteRelayCallInFlight } : {}),
    };

    let turn = null;
    let planBoardPosted = false;
    const controlState = controlPoller?.start?.({
      queueMessageId: message.id,
      onAbortTurn: async () => {
        aborted = true;
        abortController.abort();
        await turn?.cancel?.();
      },
    });

    try {
      let busyRetries = 0;
      let actionsDispatched = false;
      while (true) {
        try {
          turn = startGrokTurnImpl({
            handle: agentHandle,
            text: promptText,
            reasoningEffort: message.reasoningEffort || '',
            abortSignal: abortController.signal,
            watchdog: Object.keys(watchdog).length ? watchdog : null,
            dbg,
          });
          for await (const action of turn) {
            actionsDispatched = true;
            turnStarts.noteAction(message, action);
            await dispatchAction(message, action, state);
          }
          lastNudgedRelayMode = pendingNudgedRelayMode;
          if (previewBlock) previewInstructionsSent = true;
          if (mediaBlock) mediaInstructionsSent = true;
          if (oarToolNamesBlock) oarToolNamesSent = true;
          break;
        } catch (error) {
          // A stale agent whose previous prompt never settled reports busy;
          // one close-and-resume usually clears it — but only before anything
          // streamed: replaying the whole prompt over already-dispatched
          // frames would duplicate text the user has seen. A busy after
          // dispatch (or a second busy) is terminal.
          if (busyRetries === 0 && !actionsDispatched && classifyErrorImpl(error).isBusy) {
            busyRetries += 1;
            dbg('grok agent busy, recreating handle for one retry');
            await dispose();
            await ensureAgentHandle(message, model);
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      if (aborted || abortController.signal.aborted) {
        dbg('turn aborted', message.id);
        await publishFinalStream(message, state.lastStreamedText);
        return true;
      }
      // A stalled turn keeps whatever streamed before the hang so the user
      // sees the partial reply next to the stall system note.
      if (classifyErrorImpl(error).isStalled && state.lastStreamedText) {
        await publishFinalStream(message, state.lastStreamedText);
      }
      throw error;
    } finally {
      controlPoller?.stop?.(controlState);
      // Publish on every exit path that may have captured usage (including
      // abort after a partial result). Fire-and-forget: advisory data must
      // not gate the reply below — the comment used to claim this while the
      // awaits made it false.
      void publishContextUsage(message, state, model).catch(() => {});
      void publishPlanUsage(message, state).catch(() => {});
      void publishTurnTokens(message, state, model).catch(() => {});
    }

    if (aborted) {
      await publishFinalStream(message, state.lastStreamedText);
      return true;
    }

    const result = state.result;
    const responseModel = state.responseModel || model || null;
    if (!result) {
      // The turn ended without a terminal result; surface what streamed, or
      // requeue so a transient hiccup is retried instead of burning the
      // queue entry on a user-visible failure (Claude/Cursor parity).
      const fallbackText = String(state.lastStreamedText || '').trim();
      if (fallbackText) {
        await publishFinalStream(message, fallbackText);
        await publishResponse(message, { text: fallbackText, model: responseModel });
      } else {
        await api('POST', '/api/requeue', {
          messageId: message.id,
          ...(message.attemptId ? { attemptId: message.attemptId } : {}),
          ...turnStarts.requeueFields(message),
        }).catch(() => {});
      }
      return true;
    }

    if (result.isError) {
      const classified = classifyErrorImpl(new Error(result.errorMessage || result.stopReason || 'turn error'));
      const errorText = classified.isAuth
        ? `System note: the Grok agent could not authenticate (${classified.message})`
        : String(state.lastStreamedText || result.text || '').trim();
      await publishFinalStream(message, state.lastStreamedText);
      await publishResponse(message, {
        text: errorText,
        model: responseModel,
        terminalError: buildGrokTerminalError(classified, message),
      });
      return true;
    }

    const finalText = String(result.text || state.lastStreamedText || '').trim();
    if (
      !planBoardPosted
      && String(message.relayMode || '').trim().toLowerCase() === 'plan'
      && countPlanLikeLines(finalText) >= 2
    ) {
      const boardPayload = buildGrokPlanReadyBoardPayload({ message, planText: finalText });
      if (boardPayload) {
        await api('POST', '/api/relay-board', boardPayload).catch(() => {});
        planBoardPosted = true;
      }
    }
    // A terminal, non-error result carrying no prose is a COMPLETED turn, not
    // a failed delivery: requeueing re-billed a deterministically-empty turn
    // on every retry until the cap failed it (Claude/Cursor parity via the
    // shared note).
    const publishedText = finalText || EMPTY_TURN_COMPLETION_NOTE;
    await publishFinalStream(message, publishedText);
    await publishResponse(message, { text: publishedText, model: responseModel });
    return true;
  }

  async function handlePendingPayload(pending) {
    const message = pending?.message || pending;
    if (!message?.id) return false;
    if (waitingForTurn) {
      dbg('turn already active; rejecting concurrent deliver', message.id);
      return false;
    }
    waitingForTurn = true;
    activeMessage = message;
    try {
      return await runTurn(message);
    } catch (error) {
      const classified = classifyErrorImpl(error);
      dbg('turn failed', classified.code, classified.message);
      // The guidance rides on the response text — there is no separate
      // system-note channel (Claude/Cursor parity).
      const noteText = classified.isAuth
        ? `System note: the Grok agent could not authenticate (${classified.message})`
        : classified.isStalled
          ? classified.text
            || `System note: the Grok turn stalled and was stopped (${classified.message}). Send a new message to retry.`
          : classified.text || `System note: the Grok turn failed (${classified.message}).`;
      await publishResponse(message, {
        text: noteText,
        model: message.providerModel || defaultModel || null,
        terminalError: buildGrokTerminalError(classified, message),
      });
      // Recreate handle after hard failures so the next turn is clean.
      try { await dispose(); } catch { /* ignore */ }
      return true;
    } finally {
      waitingForTurn = false;
      activeMessage = null;
      currentAbortController = null;
    }
  }

  return {
    finishedTurns,
    handlePendingPayload,
    getActiveQueueMessageId,
    getActiveQueueAttempt,
    isTurnActive,
    dispose,
    // The terminals as background tasks: the heartbeat's digest and resync,
    // the panel's Stop, kept settle notices.
    backgroundTaskIds: () => terminalTasks?.backgroundTaskIds() || [],
    // Every terminal that runs and is not released, published or not yet:
    // the steering snapshot's background count (grok-worker-steering.mjs).
    openTerminalCount: () => terminalTasks?.openTerminalCount?.() || 0,
    resyncBackgroundTasks: () => terminalTasks?.resync(),
    stopBackgroundTask: (taskId) => terminalTasks?.stop(taskId) || false,
    flushKeptTaskSettles: () => terminalTasks?.flushKeptSettles(),
    keptTaskSettleCount: () => terminalTasks?.keptSettleCount?.() || 0,
    setTurnCeilingMs(value) {
      const ms = Number(value);
      turnCeilingMs = Number.isFinite(ms) && ms >= 0 ? ms : null;
    },
  };
}
