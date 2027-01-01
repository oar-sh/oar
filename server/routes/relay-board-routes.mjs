'use strict';

import { persistConversationPreferences, readPlanOnly } from '../services/conversation-preferences-service.mjs';
import { fallbackReasoningEffort } from '../services/conversation-model-fallback.mjs';
import { readRemoteRelayRequest } from '../services/remote-relay-inbound.mjs';
import { agentTargetGuard, notPerson } from '../services/relay-principal.mjs';
import { queueIntoConversation, unarchivedConversationEvent } from '../repositories/queue-insert.mjs';
import { AUTH_ERROR_CODES, AUTH_PERSON_REQUIRED_MESSAGE } from '../../shared/relay-route-policy.mjs';
import { BOARD_FOLLOWUP_MESSAGE_KIND } from '../../shared/relay-events.mjs';
import {
  PLAN_BOARD_APPROVE_ONLY,
  isPendingPlanBoard,
  planBoardActionLabel,
  planBoardFollowupMode,
  planBoardFollowupText,
} from '../../shared/plan-board-actions.mjs';

function reply(status, body) {
  return { status, body };
}

function normalizeId(value) {
  const text = String(value || '').trim();
  return text || null;
}

function normalizeBoardText(value, fallback = '') {
  const text = String(value || '').trim();
  if (!text) return fallback;
  return text.slice(0, 12_000);
}

// A plan is shown whole on its card: the old shared limit of 12,000 characters
// cut a longer one in mid-sentence and left no mark. Past this size the card
// says how much is missing.
const BOARD_BODY_MAX_CHARS = 200_000;

/**
 * The code fence still open at the end of `text`, as the characters that
 * close it, or ''. By the Markdown rules: a fence is three or more backticks
 * or tildes behind at most three spaces (a backtick fence's info string holds
 * no backtick); it is closed by a line of the same character, at least as
 * long, with nothing but blanks behind it. Lines inside it open nothing.
 */
function openCodeFence(text) {
  let open = null;
  // A plan file read on Windows ends its lines with CRLF.
  for (const line of text.split(/\r?\n/)) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence) continue;
    const [, run, rest] = fence;
    if (!open) {
      if (run[0] === '`' && rest.includes('`')) continue;
      open = { char: run[0], length: run.length };
    } else if (run[0] === open.char && run.length >= open.length && !rest.trim()) {
      open = null;
    }
  }
  return open ? open.char.repeat(open.length) : '';
}

function normalizeBoardBody(value, context) {
  const text = String(value || '').trim();
  if (text.length <= BOARD_BODY_MAX_CHARS) return text;
  const lineBreak = text.lastIndexOf('\n', BOARD_BODY_MAX_CHARS);
  let kept = text.slice(0, lineBreak > BOARD_BODY_MAX_CHARS / 2 ? lineBreak : BOARD_BODY_MAX_CHARS);
  // Not half a character.
  if (/[\uD800-\uDBFF]$/.test(kept)) kept = kept.slice(0, -1);
  kept = kept.trimEnd();
  // A cut inside a code block would put the note into the code: close the block first.
  const fence = openCodeFence(kept);
  const openFence = fence ? `\n${fence}` : '';
  const planFilePath = String(context?.planFilePath || '').trim();
  const where = planFilePath ? `; the whole plan is in \`${planFilePath}\`` : '';
  return `${kept}${openFence}\n\n… cut here: ${text.length - kept.length} more characters${where}.`;
}

function normalizeBoardType(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return 'generic';
  return text.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'generic';
}


function normalizeBoardActions(rawActions) {
  const input = Array.isArray(rawActions) ? rawActions : [];
  const normalized = [];
  const seen = new Set();
  for (const entry of input) {
    const item = (typeof entry === 'string')
      ? { id: entry }
      : (entry && typeof entry === 'object' ? entry : null);
    if (!item) continue;
    const id = String(item.id || item.actionId || item.value || '').trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = String(item.label || item.title || planBoardActionLabel(id)).trim().slice(0, 120) || planBoardActionLabel(id);
    const mode = normalizeId(item.mode);
    const prompt = normalizeBoardText(item.prompt || '', '');
    normalized.push({
      id,
      label,
      mode: mode || null,
      prompt: prompt || null,
    });
  }
  return normalized.slice(0, 8);
}

function parseContext(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export function registerRelayBoardRoutes(app, deps) {
  const {
    auth,
    io,
    db,
    stmts,
    uuidv4,
    normalizeRelayMode,
    resolveRequestedModel,
    resolveRequestedReasoningEffort,
    DEFAULT_RELAY_MODE,
    formatRelayBoardRow,
    pushDispatchService,
    relayEventService,
    remoteRelayInbound = null,
    claudeCloudSessionService = null,
  } = deps;
  const bind = agentTargetGuard(deps.sameConversation, stmts);

  /**
   * The effort the follow-up runs with when the model id carries none: the
   * conversation's own, clamped to the levels the model has. A model the
   * catalog cannot check (another provider's) takes it as it is.
   */
  function conversationEffortFor(conversationId, model) {
    const preferred = String(stmts.getConvAnyStatus?.get?.(conversationId)?.preferred_reasoning_effort || '').trim().toLowerCase();
    if (!preferred) return null;
    if (typeof resolveRequestedReasoningEffort !== 'function') return preferred;
    const check = resolveRequestedReasoningEffort(model, preferred);
    if (check?.ok) return String(check.effort || '').trim() || null;
    const supported = Array.isArray(check?.supported) ? check.supported : [];
    return supported.length ? (fallbackReasoningEffort([preferred], supported) || null) : preferred;
  }

  /**
   * The session goes on in the mode that was chosen on the board: after
   * "Implement in autopilot" the composer says Autopilot, and the next message
   * carries the work on instead of planning again. The model and the effort
   * stay as they are. Advisory: the follow-up is queued whatever happens here.
   */
  function followChosenMode(conversationId, relayMode, updatedAt) {
    try {
      const existing = stmts.getConvAnyStatus?.get?.(conversationId) || null;
      if (!existing || String(existing.status || '').trim() === 'deleted') return;
      if ((normalizeRelayMode(existing.preferred_relay_mode) || '') === relayMode) return;
      const persisted = persistConversationPreferences({
        db,
        stmts,
        conversationId,
        preferredRelayMode: relayMode,
        preferredModel: existing.preferred_model,
        preferredReasoningEffort: existing.preferred_reasoning_effort,
        updatedAt,
      });
      if (!persisted.ok) return;
      // No sender: the page that pressed the button has to follow as well.
      io.emit('conversation_preferences_updated', {
        conversationId,
        preferredRelayMode: persisted.preferredRelayMode,
        preferredModel: persisted.preferredModel,
        preferredReasoningEffort: persisted.preferredReasoningEffort,
        autoCompactWindow: persisted.autoCompactWindow ?? null,
        thinkingEnabled: persisted.thinkingEnabled ?? null,
        thinkingDisplay: persisted.thinkingDisplay ?? null,
        updatedAt: persisted.updatedAt,
        senderClientId: null,
      });
    } catch {}
  }

  app.get('/api/relay-boards', auth, (req, res) => {
    const conversationId = req.query.conversationId ? String(req.query.conversationId) : null;
    const status = String(req.query.status || 'pending').trim() || 'pending';
    // Every board of one conversation, settled ones included: a reply goes on
    // showing the plan it offered and what was chosen. Per conversation only.
    if (status === 'all') {
      if (!conversationId) return res.status(400).json({ error: 'Missing conversationId' });
      const all = stmts.listBoardsForConversation.all(conversationId);
      return res.json({ boards: all.map(formatRelayBoardRow).filter(Boolean) });
    }
    const rows = stmts.listBoards.all(status, conversationId, conversationId);
    res.json({ boards: rows.map(formatRelayBoardRow).filter(Boolean) });
  });

  app.get('/api/relay-board/:id', auth, (req, res) => {
    const row = stmts.getBoard.get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json({ board: formatRelayBoardRow(row) });
  });

  app.post('/api/relay-board', auth, bind, (req, res) => {
    const {
      queueId,
      messageId,
      conversationId,
      mode,
      boardType,
      title,
      body,
      actions,
      recommendedAction,
      context,
    } = req.body || {};
    const q = stmts.findQById.get(queueId || messageId);
    if (!q || q.status !== 'processing') {
      return res.status(409).json({ error: 'No active relay turn' });
    }

    const effectiveMessageId = normalizeId(messageId) || q.id;
    const normalizedBoardType = normalizeBoardType(boardType || 'generic');
    const existing = stmts.findBoardByMessageType.get(effectiveMessageId, normalizedBoardType);
    if (existing) {
      return res.json({ board: formatRelayBoardRow(existing), reused: true });
    }

    const now = new Date().toISOString();
    const boardId = uuidv4();
    const relayMode = normalizeRelayMode(mode || q.relay_mode) || DEFAULT_RELAY_MODE;
    const normalizedActions = normalizeBoardActions(actions);
    // A plan-only session's plan card recommends "Approve plan", whatever the
    // worker or the Copilot CLI recommended.
    const boardConversationId = normalizeId(conversationId) || q.conversation_id;
    const planOnly = normalizedBoardType === 'plan_ready'
      && readPlanOnly(stmts.getConvAnyStatus?.get?.(boardConversationId));
    const normalizedRecommended = planOnly ? PLAN_BOARD_APPROVE_ONLY : normalizeId(recommendedAction);
    const boardContext = parseContext(context);

    stmts.insertBoard.run(
      boardId,
      q.id,
      normalizeId(conversationId) || q.conversation_id,
      effectiveMessageId,
      normalizedBoardType,
      relayMode,
      normalizeBoardText(title, 'Plan ready for review'),
      normalizeBoardBody(body, boardContext),
      normalizedActions.length ? JSON.stringify(normalizedActions) : null,
      normalizedRecommended,
      boardContext ? JSON.stringify(boardContext) : null,
      now,
      now,
    );

    const board = formatRelayBoardRow(stmts.getBoard.get(boardId));
    io.emit('relay_board', { board });
    void pushDispatchService?.notifyBoard?.(board);
    io.emit('relay_board_changed', { conversationId: board?.conversationId || null, boardId });
    return res.json({ board });
  });

  /**
   * Settles a pending plan card with one of its actions and queues its
   * follow-up: the person's press here, or the person's answer from a paired
   * relay's Inbox (relay-ask-routes.mjs), which checked who may first.
   * Returns { status, body }.
   */
  function actOnBoard({ boardId: rawBoardId, actionId: rawActionId, clientId: rawClientId = null }) {
    const boardId = normalizeId(rawBoardId);
    const actionId = normalizeId(rawActionId);
    const clientId = normalizeId(rawClientId);
    if (!boardId || !actionId) return reply(400, { error: 'Missing board/action id' });

    const row = stmts.getBoard.get(boardId);
    if (!row) return reply(404, { error: 'Not found' });
    if (String(row.status || '').trim().toLowerCase() !== 'pending') {
      return reply(409, { error: `Board already ${row.status}` });
    }

    const board = formatRelayBoardRow(row);
    const conversationRow = stmts.getConvAnyStatus?.get?.(String(board?.conversationId || '').trim()) || null;
    if (conversationRow && String(conversationRow.status || '').trim() === 'deleted') {
      return reply(404, { error: 'Conversation not found' });
    }
    const actions = Array.isArray(board?.actions) ? board.actions : [];
    const chosen = actionId.toLowerCase();
    // "Approve plan" is taken on any pending plan card, also one stored
    // before the button existed.
    const selected = actions.find((item) => String(item?.id || '').trim().toLowerCase() === chosen)
      || (chosen === PLAN_BOARD_APPROVE_ONLY && isPendingPlanBoard(board)
        ? { id: PLAN_BOARD_APPROVE_ONLY, label: planBoardActionLabel(PLAN_BOARD_APPROVE_ONLY), mode: planBoardFollowupMode(PLAN_BOARD_APPROVE_ONLY) }
        : null);
    if (!selected) return reply(400, { error: 'Unknown board action' });

    const now = new Date().toISOString();
    const shouldDismiss = chosen === 'exit_only';
    const approveOnly = chosen === PLAN_BOARD_APPROVE_ONLY;

    // The follow-up turn, built before anything is written.
    let followup = null;
    if (!shouldDismiss) {
      // approve_only says exactly its line; the others may carry their own.
      const followupPrompt = normalizeBoardText(approveOnly ? planBoardFollowupText(chosen) : (selected.prompt || planBoardFollowupText(chosen)), '');
      if (followupPrompt) {
        // approve_only runs this one turn in agent mode (plan mode blocks
        // the writes its plan-only steps need); the session stays in plan.
        const relayMode = normalizeRelayMode(approveOnly
          ? planBoardFollowupMode(chosen)
          : (selected.mode || planBoardFollowupMode(chosen) || board.mode)) || DEFAULT_RELAY_MODE;
        const convId = String(board?.conversationId || '').trim();
        const runtimeSession = stmts.getRuntimeSessionByConversation?.get?.(convId) || null;
        // The chat's own model; none (an old chat) leaves the row without one,
        // and the claim fails it with "Choose a model in ⚙": no default stands in.
        const latestModel = stmts.getLatestConversationModel?.get?.(convId)?.model || null;
        const modelResolution = latestModel && typeof resolveRequestedModel === 'function'
          ? resolveRequestedModel(latestModel)
          : { ok: true, model: latestModel, modelVariantId: latestModel, reasoningEffort: null };
        const resolvedBaseModel = (modelResolution?.ok ? String(modelResolution.model || '').trim() : latestModel) || null;
        const resolvedVariantModel = (modelResolution?.ok
          ? String(modelResolution.modelVariantId || latestModel || resolvedBaseModel || '').trim()
          : String(latestModel || resolvedBaseModel || '').trim()) || null;
        const resolvedReasoningEffort = (modelResolution?.ok
          ? String(modelResolution.reasoningEffort || '').trim() || null
          : null) || conversationEffortFor(convId, resolvedBaseModel);
        const followupId = uuidv4();
        // One value per placeholder of the queue insert: the context tier
        // (none: the follow-up runs on the conversation's own) and, where the
        // queue has the column, the image operation. Two short, the insert
        // threw and the action answered 500.
        const queueArgs = [
          followupId,
          convId,
          runtimeSession?.id || null,
          0,
          resolvedBaseModel,
          resolvedVariantModel,
          resolvedReasoningEffort,
          null,
          relayMode,
          followupPrompt,
          null,
          now,
          null,
          null,
          null,
          null,
        ];
        if (stmts.queueHasImageOperationId) queueArgs.push(null);
        followup = { id: followupId, convId, prompt: followupPrompt, relayMode, model: resolvedVariantModel, queueArgs };
      }
    }

    // The card is settled in the transaction that writes its follow-up: a
    // write that throws leaves the card pending, to be pressed again. Only a
    // pending card is settled: a second press (here or in the Inbox) finds it
    // settled already and queues nothing. The message and its row are written
    // together; a press into an archived chat brings the chat back with them.
    const written = db.transaction(() => {
      const settledRow = shouldDismiss
        ? stmts.dismissBoard.run(chosen, now, now, boardId)
        : stmts.markBoardAction.run(chosen, now, now, boardId);
      if (Number(settledRow?.changes) !== 1) return { settled: false };
      if (!followup) return { settled: true, unarchived: false };
      stmts.insertMsg.run(
        followup.id,
        followup.convId,
        'user',
        followup.prompt,
        followup.model,
        followup.relayMode,
        null,
        now,
        followup.model || null,
        null,
        String(followup.model || '').trim().toLowerCase() === 'auto' ? 'auto' : 'manual',
      );
      // The card agent's text, picked by the person: not the person's words.
      stmts.setMessageKind?.run?.(BOARD_FOLLOWUP_MESSAGE_KIND, followup.id);
      stmts.updateConvTime.run(now, followup.convId);
      return { settled: true, ...queueIntoConversation(db, stmts, followup.queueArgs) };
    })();
    if (!written.settled) {
      const current = stmts.getBoard.get(boardId);
      return reply(409, { error: `Board already ${current?.status || 'settled'}`, board: formatRelayBoardRow(current) });
    }

    let queuedMessageId = null;
    if (followup) {
      const { convId, relayMode } = followup;
      queuedMessageId = followup.id;
      if (written.unarchived) {
        io.emit(...unarchivedConversationEvent(convId));
        // As the unarchive route does: the cloud session comes back too.
        try {
          claudeCloudSessionService?.unarchiveSessionInBackground?.({
            conversationId: convId,
            runtimeSession: stmts.getRuntimeSessionByConversation?.get?.(convId) || null,
          });
        } catch (error) {
          console.warn(`[archive] Cloud session unarchive not started for ${convId}: ${error?.message || error}`);
        }
      }
      io.emit('user_message', {
        conversationId: convId,
        messageId: queuedMessageId,
        senderClientId: clientId || null,
        message: {
          role: 'user',
          text: followup.prompt,
          model: followup.model,
          modelOrigin: String(followup.model || '').trim().toLowerCase() === 'auto' ? 'auto' : 'manual',
          mode: relayMode,
          attachments: [],
          timestamp: now,
          kind: BOARD_FOLLOWUP_MESSAGE_KIND,
        },
      });
      if (!approveOnly) followChosenMode(convId, relayMode, now);
    }

    const updated = formatRelayBoardRow(stmts.getBoard.get(boardId));
    try {
      relayEventService?.noteBoardSettled?.(String(updated?.conversationId || board?.conversationId || ''), {
        boardId,
        boardType: updated?.boardType || board?.boardType || null,
        action: chosen,
        actionLabel: String(selected.label || '').trim() || planBoardActionLabel(chosen),
        title: updated?.title || board?.title || '',
        queuedMessageId,
      });
    } catch {}
    io.emit('relay_board_updated', { board: updated });
    io.emit('relay_board_changed', { conversationId: updated?.conversationId || null, boardId });
    return reply(200, {
      ok: true,
      board: updated,
      queuedMessageId,
    });
  }

  app.post('/api/relay-board/:id/action', auth, (req, res) => {
    // Settling a plan card is the person's (agent auth §2.2): never an agent's
    // token, never another relay's request.
    if (notPerson(req, readRemoteRelayRequest(req, remoteRelayInbound || {}))) {
      return res.status(403).json({ error: AUTH_PERSON_REQUIRED_MESSAGE, code: AUTH_ERROR_CODES.personRequired });
    }
    const { status, body } = actOnBoard({
      boardId: req.params.id,
      actionId: req.body?.actionId || req.body?.action_id,
      clientId: req.body?.clientId || req.body?.client_id,
    });
    return res.status(status).json(body);
  });

  return { actOnBoard };
}
