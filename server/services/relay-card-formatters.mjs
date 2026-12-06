/**
 * The relay's question and board cards as the API serves them: a stored row
 * becomes the card object, and the parsers read the JSON columns.
 *
 * The parsers only read their arguments and are plain exports. The row
 * formatters need the relay's mode normalizer, its default mode, its question
 * context sanitizer and its statements: createRelayCardFormatters(deps) binds
 * them, reading deps at each call.
 */

import { PLAN_BOARD_APPROVE_ONLY, planBoardShownActions } from '../../shared/plan-board-actions.mjs';
import { readPlanOnly } from './conversation-preferences-service.mjs';

export function parseQuestionChoices(rawChoices) {
  if (!rawChoices) return [];
  if (Array.isArray(rawChoices)) return rawChoices;
  if (typeof rawChoices !== 'string') return [];
  try {
    const parsed = JSON.parse(rawChoices);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function parseQuestionRequest(rawRequest) {
  if (!rawRequest) return null;
  if (typeof rawRequest !== 'string') return rawRequest;
  try {
    return JSON.parse(rawRequest);
  } catch {
    return rawRequest;
  }
}

export function parseBoardContext(rawContext) {
  if (!rawContext) return null;
  if (typeof rawContext !== 'string') return rawContext;
  try {
    return JSON.parse(rawContext);
  } catch {
    return null;
  }
}

export function normalizeQuestionChoices(rawChoices) {
  const input = Array.isArray(rawChoices) ? rawChoices : [];
  return input
    .map((choice) => {
      if (typeof choice === 'string') return choice.trim();
      if (choice && typeof choice === 'object') {
        return String(choice.label || choice.text || choice.value || choice.title || '').trim();
      }
      return '';
    })
    .filter(Boolean)
    .slice(0, 8);
}

/**
 * deps: { stmts, normalizeRelayMode, defaultRelayMode, sanitizeRelayQuestionContext }.
 */
export function createRelayCardFormatters(deps) {
  const normalizeRelayMode = (mode) => deps.normalizeRelayMode(mode);
  const sanitizeRelayQuestionContext = (rawContext) => deps.sanitizeRelayQuestionContext(rawContext);

  function formatQuestionRow(row) {
    if (!row) return null;
    const parsedRequest = parseQuestionRequest(row.request);
    const envelope = normalizeQuestionEnvelope(parsedRequest);
    const choices = parseQuestionChoices(row.choices);
    const requestSchema = parseQuestionRequest(row.request_schema);
    const structuredAnswer = parseQuestionRequest(row.structured_answer);
    return {
      id: row.id,
      queueId: row.queue_id,
      conversationId: row.conversation_id,
      sdkSessionId: row.sdk_session_id || null,
      ownerWorkerId: row.owner_worker_id || null,
      continuationId: row.continuation_id || null,
      continuationQuestionId: row.continuation_question_id || null,
      messageId: row.message_id,
      mode: normalizeRelayMode(row.relay_mode) || deps.defaultRelayMode,
      prompt: row.prompt,
      choices,
      request: envelope.request,
      requestSchema: requestSchema && typeof requestSchema === 'object' ? requestSchema : null,
      context: envelope.context,
      allowFreeform: envelope.allowFreeform ?? !choices.length,
      status: row.status,
      answer: row.answer || null,
      structuredAnswer: structuredAnswer && typeof structuredAnswer === 'object' ? structuredAnswer : null,
      createdAt: row.created_at,
      answeredAt: row.answered_at || null,
      expiresAt: row.expires_at,
    };
  }

  function normalizeQuestionEnvelope(parsedRequest) {
    if (!parsedRequest || typeof parsedRequest !== 'object' || Array.isArray(parsedRequest)) {
      return { request: parsedRequest, context: null, allowFreeform: null };
    }
    const hasEnvelopeFields =
      Object.prototype.hasOwnProperty.call(parsedRequest, 'request') ||
      Object.prototype.hasOwnProperty.call(parsedRequest, 'context') ||
      Object.prototype.hasOwnProperty.call(parsedRequest, 'allowFreeform');
    if (!hasEnvelopeFields) {
      return { request: parsedRequest, context: null, allowFreeform: null };
    }
    return {
      request: Object.prototype.hasOwnProperty.call(parsedRequest, 'request') ? parsedRequest.request : null,
      context: sanitizeRelayQuestionContext(parsedRequest.context),
      allowFreeform: typeof parsedRequest.allowFreeform === 'boolean' ? parsedRequest.allowFreeform : null,
    };
  }

  function parseBoardActions(rawActions) {
    if (!rawActions) return [];
    let input = rawActions;
    if (typeof rawActions === 'string') {
      try {
        input = JSON.parse(rawActions);
      } catch {
        return [];
      }
    }
    if (!Array.isArray(input)) return [];
    return input
      .map((action) => {
        if (typeof action === 'string') {
          const id = action.trim().toLowerCase();
          return id ? { id, label: id } : null;
        }
        if (!action || typeof action !== 'object') return null;
        const id = String(action.id || action.actionId || action.value || '').trim().toLowerCase();
        if (!id) return null;
        const label = String(action.label || action.title || id).trim().slice(0, 120) || id;
        const mode = normalizeRelayMode(action.mode);
        const prompt = String(action.prompt || '').trim();
        return {
          id,
          label,
          mode: mode || null,
          prompt: prompt || null,
        };
      })
      .filter(Boolean)
      .slice(0, 8);
  }

  function formatRelayBoardRow(row) {
    if (!row) return null;
    const boardType = String(row.board_type || '').trim().toLowerCase() || 'generic';
    const status = String(row.status || 'pending').trim().toLowerCase() || 'pending';
    const planOnly = readPlanOnly(deps.stmts.getConvAnyStatus.get(row.conversation_id));
    return {
      id: row.id,
      queueId: row.queue_id,
      conversationId: row.conversation_id,
      messageId: row.message_id,
      boardType,
      mode: normalizeRelayMode(row.relay_mode) || deps.defaultRelayMode,
      title: String(row.title || '').trim(),
      body: String(row.body || '').trim(),
      // A pending plan card stored before "Approve plan" existed shows it too.
      actions: planBoardShownActions({ boardType, status }, parseBoardActions(row.actions_json)),
      // On a plan-only session a pending plan card recommends "Approve plan".
      recommendedAction: (planOnly && status === 'pending' && boardType === 'plan_ready')
        ? PLAN_BOARD_APPROVE_ONLY
        : (String(row.recommended_action || '').trim() || null),
      // The UI asks before an action that leaves plan mode on such a session.
      planOnly,
      context: parseBoardContext(row.context_json),
      status,
      selectedAction: String(row.selected_action || '').trim() || null,
      actedAt: row.acted_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at || row.created_at,
    };
  }

  return {
    formatQuestionRow,
    normalizeQuestionEnvelope,
    parseBoardActions,
    formatRelayBoardRow,
  };
}
