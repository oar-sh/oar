// Worker socket delivery, as the runtime wires it: what a session worker's
// socket is handed when it asks for work (requestSessionWorkerSocketDelivery:
// the kill, replacement, pause, shutdown and tunnel gates, the worker's
// registration, the claim with its fences, and the settings that ride along),
// and the requeue of a delivery the socket could not send
// (recoverUndeliveredSessionWorkerMessage). The runtime makes one, where this
// code stood, and hands both to the worker socket service. The runtime
// constants and hoisted functions it reads are set when it is made and never
// change, so they are read then; the runtime state, the project parts, the
// replacement fence, the billing swap and the claim checks are made later and
// are read from deps at each call. It holds no state of its own.

import { DEEPSEEK_DEFAULT_AUTO_COMPACT_WINDOW } from '../../shared/deepseek-models.mjs';
import { buildClaudeAttributionSettings } from '../../shared/claude-attribution.mjs';
import { isModelBridgeProviderType } from '../../shared/model-bridge-providers.mjs';
import { claudeBackgroundCommandLimitMinutesToMs } from '../../shared/claude-background-command-limit.mjs';
import { turnCeilingMinutesToMs } from '../../shared/turn-ceiling.mjs';
import { parseAutoCompactWindow } from '../../shared/auto-compact-window.mjs';
import { parseThinkingDisplay, parseThinkingEnabled } from '../../shared/claude-thinking.mjs';
import { backgroundTaskTimeoutMinutesToMs } from '../../shared/background-task-timeout.mjs';
import { DEFAULT_SAFETY_CHECK_TIMEOUT_MINUTES, safetyCheckTimeoutMinutesToMs } from '../../shared/question-timeout.mjs';
import { readSessionTools } from '../../shared/session-tools.mjs';
import { buildDequeuedRelayMessage, dequeuePendingMessageForWorkerLoop, modelRequiredFailure } from '../routes/messages-worker-claim-routes.mjs';
import { parseAttachments } from './message-attachments.mjs';
import { normalizeWorkerKind } from './session-worker-registry-service.mjs';
import { isRelayShutdownQueued, relayShutdownGateReply } from './relay-shutdown-gate.mjs';

export function createWorkerSocketDelivery(deps) {
  const {
    db,
    stmts,
    io,
    sessionWorkerRegistry,
    sessionWorkerSupervisor,
    queueCounts,
    touchCli,
    hydrateAttachment,
    ensureRuntimeSessionBinding,
    configuredConversationSessionMode,
    normalizeRelayMode,
    DEFAULT_RELAY_MODE,
    getCursorProviderSettings,
    getClaudeCloudProviderSettings,
    getBackgroundTaskTimeoutMinutes,
    getTurnCeilingMinutes,
    getClaudeBackgroundCommandLimitMinutes,
    // The safe folders (Settings → Security) and the folders they may not
    // touch; absent in a test that does not need them.
    getClaudeSafeFolders = () => null,
    // How long a person-only Safety check card waits (Settings → Security).
    getClaudeSafetyCheckTimeoutMinutes = () => DEFAULT_SAFETY_CHECK_TIMEOUT_MINUTES,
    // The session's MCP gateway entries ({ url, token, servers } or null;
    // mcp-gateway/session-delivery.mjs); absent in a test that does not need them.
    mcpDeliveryFor = () => null,
    claudeAttributionForConversation,
    deepseekAttributionForConversation,
    computeRetryDelayMs,
    addMsIso,
    wakeSessionWorkerQueue,
    runtimeLogPrefix,
  } = deps;
  // Present on every Claude-family delivery, an empty list included, so a
  // folder the owner removed stops counting at the worker's next turn.
  const safeFoldersSetting = () => {
    const safeFolders = getClaudeSafeFolders();
    return safeFolders ? { claudeSafeFolders: safeFolders } : {};
  };

  async function requestSessionWorkerSocketDelivery({ sessionId, pid, reason = 'worker-ready', workerKind = null } = {}) {
    const requesterSessionId = String(sessionId || '').trim();
    if (!requesterSessionId) return { message: null, reason: 'missing-session-id' };
    touchCli();
    if (sessionWorkerSupervisor?.isKillBlocked?.(requesterSessionId) === true) {
      return {
        message: null,
        routing: {
          enabled: true,
          requesterSessionId,
          blockedReason: 'session-killed',
          lifecycle: sessionWorkerSupervisor?.getLifecycleState?.(requesterSessionId) || null,
        },
      };
    }
    // The process asking is being replaced (the worker recycle passed its holds
    // for it): no work, as for a killed session; the worker stays ready, and
    // what waits goes to the new one. Unlike the killed marker above, this
    // survives the marker's grace and every clearRestartSchedule.
    if (deps.workerReplacementFence.isHeld(requesterSessionId, pid)) {
      return {
        message: null,
        routing: {
          enabled: true,
          requesterSessionId,
          blockedReason: 'worker-replacement',
          lifecycle: sessionWorkerSupervisor?.getLifecycleState?.(requesterSessionId) || null,
        },
      };
    }
    sessionWorkerSupervisor?.noteSessionHeartbeat?.(requesterSessionId);
    if (deps.runtimeState.relayPaused) {
      return { message: null, paused: true, reason: 'relay_paused' };
    }
    if (isRelayShutdownQueued(deps.runtimeState)) {
      return relayShutdownGateReply(deps.runtimeState);
    }
    if (deps.runtimeState.tunnelState?.blocking) {
      return {
        message: null,
        paused: true,
        reason: 'ssh_tunnel_required',
        sshTunnel: {
          mode: deps.runtimeState.tunnelState?.mode ?? null,
          required: deps.runtimeState.tunnelState?.required ?? false,
          connected: deps.runtimeState.tunnelState?.connected ?? false,
          lastError: deps.runtimeState.tunnelState?.lastError ?? null,
        },
      };
    }

    if (deps.runtimeState.cloudflaredTunnelState?.blocking) {
      return {
        message: null,
        paused: true,
        reason: 'cloudflared_tunnel_required',
        cloudflaredTunnel: {
          mode: deps.runtimeState.cloudflaredTunnelState?.mode ?? null,
          required: deps.runtimeState.cloudflaredTunnelState?.required ?? false,
          connected: deps.runtimeState.cloudflaredTunnelState?.connected ?? false,
          lastError: deps.runtimeState.cloudflaredTunnelState?.lastError ?? null,
        },
      };
    }

    const counts = queueCounts();
    const existingWorker = sessionWorkerRegistry?.getWorker?.(requesterSessionId) || null;
    // The kind the socket's worker stated is registered with it, so what a
    // response ran on is known from the first turn on (not from its first
    // heartbeat).
    const statedKind = normalizeWorkerKind(workerKind);
    if (!existingWorker) {
      sessionWorkerRegistry?.upsertWorker?.({
        sdkSessionId: requesterSessionId,
        workerId: `worker-${requesterSessionId.slice(0, 8)}`,
        status: 'ready',
        pid: pid || null,
        queueDepth: Math.max(0, Number(counts.pendingCount || 0)),
        ...(statedKind ? { kind: statedKind } : {}),
      });
    } else if (pid && existingWorker.pid !== pid) {
      sessionWorkerRegistry?.upsertWorker?.({
        ...existingWorker,
        sdkSessionId: requesterSessionId,
        pid,
        status: existingWorker.status || 'ready',
        queueDepth: Math.max(0, Number(counts.pendingCount || 0)),
        kind: statedKind,
      });
    } else if (statedKind && existingWorker.kind !== statedKind) {
      sessionWorkerRegistry?.upsertWorker?.({ ...existingWorker, kind: statedKind });
    }

    const dequeueResult = await dequeuePendingMessageForWorkerLoop({
      db,
      stmts,
      nowIso: new Date().toISOString(),
      requesterSessionId,
      ownerLeaseMs: 60_000,
      sessionWorkerSupervisor,
      // A Claude chat's row goes only to a worker of its billing: the socket's
      // own word, else what the worker last said in a heartbeat.
      workerKind: workerKind || sessionWorkerRegistry?.getWorker?.(requesterSessionId)?.kind || null,
      claudeApiClaimCheck: deps.claudeApiClaimCheck,
      onBillingFence: deps.handleClaudeBillingFence,
      // Copilot switched off: a Copilot row fails here with its note, never
      // through the billing fence (messages-worker-claim-routes.mjs).
      copilotClaimCheck: deps.copilotClaimCheck,
      onCopilotFence: deps.handleCopilotFence,
      onModelFence: (fence) => deps.failFencedRow(fence, 'model-required', modelRequiredFailure()),
      // The fence check above, asked again before every claim: ensureWorker
      // and a transient error's backoff both wait.
      isReplacementFenced: () => deps.workerReplacementFence.isHeld(requesterSessionId, pid),
    });
    if (!dequeueResult?.message) {
      return {
        message: null,
        routing: {
          enabled: true,
          requesterSessionId,
          blockedReason: String(dequeueResult?.blockedReason || '').trim() || null,
          lifecycle: dequeueResult?.lifecycle || null,
        },
      };
    }

    const out = buildDequeuedRelayMessage({
      msg: dequeueResult.message,
      stmts,
      parseAttachments,
      hydrateAttachment,
      ensureRuntimeSessionBinding,
      configuredConversationSessionMode,
      normalizeRelayMode,
      defaultRelayMode: DEFAULT_RELAY_MODE,
      getCursorProviderSettings,
      getClaudeCloudProviderSettings,
      projectHint: (conversationId, messageId) => deps.projectParts.sessionHint(conversationId, messageId),
    });
    if (out?.ownerSessionId) {
      const worker = sessionWorkerRegistry?.getWorker?.(out.ownerSessionId) || null;
      sessionWorkerRegistry?.upsertWorker?.({
        ...(worker || {}),
        sdkSessionId: out.ownerSessionId,
        conversationId: out.conversationId,
        runtimeSessionId: out.runtimeSessionId,
        pid: pid || worker?.pid || null,
        status: 'processing',
        queueDepth: Math.max(0, Number(queueCounts?.().pendingCount || 0)),
      });
      sessionWorkerSupervisor?.markProcessing?.(out.ownerSessionId, Number(queueCounts?.().processingCount || 0));
    }
    console.log(`${runtimeLogPrefix()}WS DEQUEUE ${out.id.slice(0, 8)} session=${requesterSessionId.slice(0, 8)} reason=${String(reason || 'worker-ready')}`);
    io.emit('message_status', { messageId: out.id, conversationId: out.conversationId, status: 'processing' });
    // The first message after a billing swap tells the new worker so.
    const billingSwap = out?.ownerSessionId ? deps.claudeBillingSwapService.takeSwapNote(out.ownerSessionId) : null;
    return {
      message: out,
      // Piggybacked settings so workers pick up slider changes on the next
      // delivery without a restart.
      settings: {
        ...(billingSwap ? { billingSwap } : {}),
        backgroundTaskTimeoutMs: backgroundTaskTimeoutMinutesToMs(getBackgroundTaskTimeoutMinutes()),
        // The Safety check timeout, in ms (0 minutes = the 8 h of any
        // question); only the Claude worker raises such cards.
        claudeSafetyCheckTimeoutMs: safetyCheckTimeoutMinutesToMs(getClaudeSafetyCheckTimeoutMinutes()),
        // The user's max-turn-duration ceiling (0 = no limit): worker-local
        // watchdogs (Grok's prompt ceiling) must honor it rather than imposing
        // their own cap on a turn the user asked to leave unbounded.
        turnCeilingMs: turnCeilingMinutesToMs(getTurnCeilingMinutes()),
        // Per-conversation, unlike the two above: delivery is already scoped to
        // one conversation, so the worker picks the window up on its next turn
        // without a new queue column or push channel. null = Auto.
        ...((() => {
          const conv = out.conversationId ? stmts.getConvAnyStatus.get(out.conversationId) : null;
          const deliveredProvider = String(out.providerType || '').trim().toLowerCase();
          return {
            // DeepSeek's window is 1M; its sessions compact at 400K unless the
            // conversation pins another window.
            autoCompactWindow: parseAutoCompactWindow(conv?.auto_compact_window)
              ?? (deliveredProvider === 'deepseek' ? DEEPSEEK_DEFAULT_AUTO_COMPACT_WINDOW : null),
            // Per-conversation thinking control, same delivery scoping. An
            // explicit null on thinkingEnabled means Host default — the worker
            // distinguishes it from an absent key (an older relay), so both
            // keys are always present here.
            thinkingEnabled: parseThinkingEnabled(conv?.thinking_enabled),
            thinkingDisplay: parseThinkingDisplay(conv?.thinking_display),
            // The session's tool selection, the same map as OAR_SESSION_TOOLS at
            // launch: a worker whose CLI was built with another one rebuilds it.
            sessionTools: readSessionTools(conv?.tools_json),
            // The MCP servers it has on, through the relay's gateway (null:
            // none). Present on every delivery, so a worker drops entries
            // the session switched off.
            mcpGateway: (() => {
              try {
                return mcpDeliveryFor({ conversationId: out.conversationId, providerType: deliveredProvider || 'github', toolsJson: conv?.tools_json, mcpToolsJson: conv?.mcp_tools_json ?? null }) || null;
              } catch {
                return null;
              }
            })(),
            // What this session's commits and PRs say (Claude and Claude
            // Cloud): the finished settings object, or null for the CLI's own
            // attribution. Always present on such a delivery, so the worker can
            // tell "left as it was" (absent) from "vanilla" (null).
            ...((() => {
              // A DeepSeek session runs Claude Code on the host like a Claude
              // one: the same two settings, with DeepSeek's attribution.
              if (deliveredProvider === 'deepseek') {
                return {
                  attribution: deepseekAttributionForConversation(conv, out.providerModel || out.model),
                  claudeBackgroundCommandLimitMs: claudeBackgroundCommandLimitMinutesToMs(getClaudeBackgroundCommandLimitMinutes()),
                  ...safeFoldersSetting(),
                };
              }
              // A bridge session (OpenAI API, Gemini) runs Claude Code on the
              // host: the Claude tab's attribution mode with the vendor model's
              // name, never Claude Code's own lines (they would credit Claude),
              // and the Claude tab's background command limit and safe folders.
              if (isModelBridgeProviderType(deliveredProvider)) {
                const model = out.providerModel || out.model;
                return {
                  attribution: claudeAttributionForConversation(conv, model) ?? buildClaudeAttributionSettings({ mode: 'oar', modelLabel: model }),
                  claudeBackgroundCommandLimitMs: claudeBackgroundCommandLimitMinutesToMs(getClaudeBackgroundCommandLimitMinutes()),
                  ...safeFoldersSetting(),
                };
              }
              // A Claude API session is a Claude session on another bill:
              // Claude's attribution and background command limit.
              const localClaude = deliveredProvider === 'claude' || deliveredProvider === 'claude-api';
              if (!localClaude && deliveredProvider !== 'claude-cloud') return {};
              return {
                attribution: claudeAttributionForConversation(conv, out.providerModel || out.model, {
                  relayFolderFallback: localClaude,
                }),
                // The Claude tab's background command limit; the worker
                // hands it to the CLI it spawns next. The safe folders, which
                // its person-only asks are checked against. Claude Cloud runs
                // no local CLI, so it gets neither.
                ...(localClaude
                  ? { claudeBackgroundCommandLimitMs: claudeBackgroundCommandLimitMinutesToMs(getClaudeBackgroundCommandLimitMinutes()), ...safeFoldersSetting() }
                  : {}),
              };
            })()),
          };
        })()),
      },
      routing: {
        enabled: true,
        requesterSessionId,
      },
    };
  }

  async function recoverUndeliveredSessionWorkerMessage({ pending = null, sessionId = null, reason = 'ws-send-failed' } = {}) {
    const messageId = String(pending?.message?.id || pending?.messageId || '').trim();
    const requesterSessionId = String(sessionId || pending?.message?.ownerSessionId || '').trim();
    if (!messageId) return false;
    const row = stmts.findQById.get(messageId);
    if (!row || String(row.status || '').trim().toLowerCase() !== 'processing') return false;

    const retryCount = Number(row.retry_count || 0) + 1;
    const nextAttemptAt = addMsIso(Math.min(5_000, computeRetryDelayMs(retryCount)));
    // The undelivered payload names the exact attempt that was minted for it, so
    // this requeue can be fenced precisely: if the row has moved on to another
    // attempt since the failed send, leave it alone.
    const deliveredAttemptId = String(pending?.message?.attemptId || '').trim() || null;
    const result = db.prepare(`
      UPDATE queue
      SET status = 'pending',
          processing_at = NULL,
          attempt_id = NULL,
          retry_count = ?,
          next_attempt_at = ?,
          owner_lease_expires_at = NULL
      WHERE id = ?
        AND status = 'processing'${deliveredAttemptId ? `
        AND attempt_id = ?` : ''}
    `).run(...(deliveredAttemptId
      ? [retryCount, nextAttemptAt, messageId, deliveredAttemptId]
      : [retryCount, nextAttemptAt, messageId]));
    if (result.changes <= 0) return false;

    if (requesterSessionId) {
      sessionWorkerSupervisor?.markIdle?.(requesterSessionId, Number(queueCounts?.().pendingCount || 0));
    }
    console.warn(`${runtimeLogPrefix()}WS REQUEUE ${messageId.slice(0, 8)} session=${requesterSessionId ? requesterSessionId.slice(0, 8) : 'unknown'} retry=${retryCount} reason=${String(reason || 'ws-send-failed')}`);
    io.emit('message_status', { messageId, conversationId: row.conversation_id, status: 'pending' });
    io.emit('queue_updated', { recovered: 1, reason: 'worker-ws-send-failed' });
    wakeSessionWorkerQueue('worker-ws-send-failed');
    return true;
  }

  return { requestSessionWorkerSocketDelivery, recoverUndeliveredSessionWorkerMessage };
}
