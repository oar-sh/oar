'use strict';

import { createAskUserRoutingService } from '../services/ask-user-routing-service.mjs';
import { admitRemoteRelayRequest, readRemoteRelayRequest } from '../services/remote-relay-inbound.mjs';
import { REMOTE_RELAY_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { isPersonOnlyQuestion, isRelayAskId, relayQuestionKind, SENSITIVE_FILE_QUESTION_KIND } from '../../shared/relay-asks.mjs';
import { isRemoteRelayApprovalRow, isUserOnlyRow } from '../services/user-only-card.mjs';
import { agentConversationOf, agentTargetGuard, isAgent, isPerson, notPerson } from '../services/relay-principal.mjs';
import { AUTH_ANSWER_PERSON_REQUIRED_MESSAGE, AUTH_ERROR_CODES } from '../../shared/relay-route-policy.mjs';
import { askForPairedRelay, sendRelayAskError } from './relay-ask-routes.mjs';
import { closedQuestionAnswer, questionAcceptsFreeText } from '../../shared/question-answer-rule.mjs';
import {
  extractRequestedSchema,
  normalizeSchema,
  schemaFields,
  validateStructuredAnswer,
  summarizeStructuredAnswer,
  flatAnswerToStructured,
} from '../../shared/question-schema.mjs';

function normalizeId(value) {
  const text = String(value || '').trim();
  return text || null;
}

function resolveNestedValue(source, keyPath) {
  let current = source;
  for (const key of keyPath) {
    if (!current || typeof current !== 'object') return null;
    current = current[key];
  }
  return current;
}

function firstKnownValue(source, keyPaths = []) {
  for (const keyPath of keyPaths) {
    const value = resolveNestedValue(source, keyPath);
    const normalized = normalizeId(value);
    if (normalized) return normalized;
  }
  return null;
}

function reply(status, body) {
  return { status, body };
}

function parseRowJson(value) {
  try {
    return JSON.parse(String(value || ''));
  } catch {
    return null;
  }
}

/**
 * The choices of a stored card that takes no typed text (approval and
 * permission cards, and a card with choices that stored no flag, as the
 * runtime's formatQuestionRow reads it for the card view), or null for a
 * card that takes any reply.
 */
function closedQuestionOfRow(row) {
  const envelope = parseRowJson(row?.request);
  const parsedChoices = parseRowJson(row?.choices);
  const choices = Array.isArray(parsedChoices) ? parsedChoices.map((choice) => String(choice ?? '')) : [];
  const allowFreeform = envelope && typeof envelope === 'object' && typeof envelope.allowFreeform === 'boolean'
    ? envelope.allowFreeform
    : null;
  if (questionAcceptsFreeText({ allowFreeform, choices })) return null;
  return { choices, multiSelect: envelope?.context?.multiSelect === true };
}

function extractContinuationOwnership(rawRequest) {
  const parsed = rawRequest && typeof rawRequest === 'object' ? rawRequest : null;
  if (!parsed) {
    return {
      continuationId: null,
      continuationQuestionId: null,
    };
  }

  return {
    continuationId: firstKnownValue(parsed, [
      ['continuationId'],
      ['continuation_id'],
      ['continuation', 'id'],
      ['toolArgs', 'continuationId'],
      ['toolArgs', 'continuation_id'],
      ['toolArgs', 'continuation', 'id'],
      ['input', 'continuationId'],
      ['input', 'continuation_id'],
      ['input', 'continuation', 'id'],
      ['request', 'continuationId'],
      ['request', 'continuation_id'],
      ['request', 'continuation', 'id'],
      ['arguments', 'continuationId'],
      ['arguments', 'continuation_id'],
      ['arguments', 'continuation', 'id'],
    ]),
    continuationQuestionId: firstKnownValue(parsed, [
      ['questionId'],
      ['question_id'],
      ['askUserQuestionId'],
      ['ask_user_question_id'],
      ['continuation', 'questionId'],
      ['continuation', 'question_id'],
      ['toolArgs', 'questionId'],
      ['toolArgs', 'question_id'],
      ['input', 'questionId'],
      ['input', 'question_id'],
      ['request', 'questionId'],
      ['request', 'question_id'],
      ['arguments', 'questionId'],
      ['arguments', 'question_id'],
    ]),
  };
}

export function registerAskUserRoutes(app, deps) {
  const {
    auth,
    io,
    db,
    stmts,
    uuidv4,
    ts,
    questionExpiresAt,
    sanitizeRelayQuestionPrompt,
    sanitizeRelayQuestionRequest,
    sanitizeRelayQuestionContext,
    parseQuestionRequest,
    normalizeQuestionChoices,
    formatQuestionRow,
    normalizeRelayMode,
    DEFAULT_RELAY_MODE,
    sessionWorkerRegistry,
    pushDispatchService,
    // Relay event subscriptions: a question is an event for its watchers.
    relayEventService = null,
    // Remote relays: another relay's agent answering a question is refused
    // while the inbound switch is off. Absent in older wiring (no-op).
    remoteRelayInbound = null,
    // Questions that don't block (relay-ask-service.mjs): their ids answer
    // here like a card's. Absent in older wiring (no asks).
    relayAskService = null,
    // One conversation whichever id names it (the agent token's subject is a
    // conversation id, a card may name the SDK session's).
    sameConversation = (left, right) => !!left && left === right,
  } = deps;

  const bind = agentTargetGuard(sameConversation, stmts);
  const askUserRoutingService = createAskUserRoutingService(db, {
    sessionWorkerRegistry,
  });

  // A request from another relay's agent, by the test the inbound switch
  // applies (X-OAR-Remote-Origin or a body origin). Made even without the
  // remote-relay deps: an approval card is only ever this relay's user's.
  function fromRemoteRelay(req) {
    return readRemoteRelayRequest(req, remoteRelayInbound || {}).remote;
  }

  // Not the person: an agent token, or another relay's request (which until
  // peer keys still comes with the owner token). Replaces the remote flag
  // as the person gate (agent auth §2.3).
  function notOwner(req) {
    return notPerson(req, readRemoteRelayRequest(req, remoteRelayInbound || {}));
  }

  // No agent and no other relay answers or dismisses any card (agent auth
  // §0.1): only the person, in this relay's UI.
  function refuseNonPersonAnswer(req, res, reason) {
    if (!notOwner(req)) return false;
    console.warn(`[${ts()}] QUESTION  reject id=${String(req.params.id || '').slice(0, 12)} reason=${reason}`);
    res.status(403).json({ error: AUTH_ANSWER_PERSON_REQUIRED_MESSAGE, code: AUTH_ERROR_CODES.personRequired });
    return true;
  }

  app.get('/api/relay-questions', auth, (req, res) => {
    const conversationId = req.query.conversationId ? String(req.query.conversationId) : null;
    const status = String(req.query.status || 'pending').trim() || 'pending';
    let rows = stmts.listQuestions.all(status, conversationId, conversationId);
    if (notOwner(req)) rows = rows.filter((row) => !isUserOnlyRow(row));
    const questions = rows.map(formatQuestionRow).map((question) => ({ ...question, kind: relayQuestionKind(question) }));
    // Questions that don't block, on request (read_session's pendingQuestions):
    // the cards' own readers take only what a turn waits on.
    if (String(req.query.includeAsks || '') === '1' && relayAskService?.isAvailable?.() && status === 'pending') {
      const asks = conversationId ? relayAskService.listOf(conversationId) : relayAskService.listHere();
      // A paired relay's read_session never learns the asking turn's queue id.
      const shown = fromRemoteRelay(req) ? askForPairedRelay : (ask) => ask;
      questions.push(...asks
        .filter((ask) => !ask.relayId && ask.status === 'pending' && (!conversationId || ask.conversationId === conversationId))
        .map(shown));
    }
    res.json({ questions });
  });

  app.get('/api/relay-question/:id', auth, (req, res) => {
    if (isRelayAskId(req.params.id)) {
      const ask = relayAskService?.get?.(req.params.id) || null;
      if (!ask) return res.status(404).json({ error: 'Not found' });
      return res.json({ question: fromRemoteRelay(req) ? askForPairedRelay(ask) : ask });
    }
    const row = stmts.getQuestion.get(req.params.id);
    if (!row || (isRemoteRelayApprovalRow(row) && notOwner(req))) {
      return res.status(404).json({ error: 'Not found' });
    }
    const question = formatQuestionRow(row);
    res.json({ question: { ...question, kind: relayQuestionKind(question) } });
  });

  /**
   * An ask (relay_tool `ask`) is the user's to answer: from this relay's
   * own UI here, from a paired relay's Inbox through its own route
   * (relay-ask-routes.mjs). Never from an agent, this relay's or another's.
   */
  function refuseAgentOnAsk(req, res) {
    if (!notOwner(req)) return false;
    console.warn(`[${ts()}] QUESTION  reject id=${String(req.params.id || '').slice(0, 12)} reason=ask-from-agent`);
    res.status(403).json({
      error: 'This question was asked with ask: only the user answers it, in the Inbox or the session.',
      code: REMOTE_RELAY_ERROR_CODES.forbidden,
    });
    return true;
  }

  function answerAsk(req, res, dismiss) {
    if (refuseAgentOnAsk(req, res)) return;
    if (!relayAskService?.isAvailable?.()) return res.status(503).json({ error: 'Questions that don\'t block are not available on this relay right now' });
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
      const ask = dismiss
        ? relayAskService.dismiss(req.params.id)
        : relayAskService.answer(req.params.id, { answer: String(body.answer ?? ''), choice: String(body.choice ?? '') });
      console.log(`[${ts()}] QUESTION  ${String(ask.id).slice(0, 12)} ${dismiss ? 'dismissed' : 'answered'} (ask)`);
      res.json({ ok: true, question: ask });
    } catch (error) {
      sendRelayAskError(res, error, dismiss ? 'The dismissal' : 'The answer');
    }
  }

  // POST /api/relay-question/:id/dismiss — an ask closed without an answer.
  app.post('/api/relay-question/:id/dismiss', auth, (req, res) => {
    if (refuseNonPersonAnswer(req, res, 'dismiss-from-agent')) return;
    if (!isRelayAskId(req.params.id)) return res.status(400).json({ error: 'Only a question asked with ask can be dismissed; a card waits for its answer.' });
    answerAsk(req, res, true);
  });

  app.post('/api/relay-question', auth, bind, (req, res) => {
    const { queueId, messageId, conversationId, mode, prompt, choices, request, context, allowFreeform, requestedSchema } = req.body;
    console.log(`[${ts()}] relay-question POST: ${choices?.length ?? 0} possible answer(s)`);
    const q = stmts.findQById.get(queueId || messageId);
    if (!q || q.status !== 'processing') {
      return res.status(409).json({ error: 'No active relay turn' });
    }
    // Attempt fencing: a caller that names its processing attempt may only
    // open a card while that attempt still owns the row. The stored value is
    // always the row's own attempt_id (server-authoritative), so stale-attempt
    // cleanup covers questions from unfenced callers too.
    const claimedAttemptId = String(req.body.attemptId || '').trim() || null;
    if (claimedAttemptId && String(q.attempt_id || '') !== claimedAttemptId) {
      console.warn(`[${ts()}] STALE ATTEMPT ${String(q.id).slice(0,8)} route=relay-question claimed=${claimedAttemptId.slice(0,8)} current=${String(q.attempt_id || '').slice(0,8) || 'none'}`);
      return res.status(409).json({ error: 'stale_attempt' });
    }

    const effectiveMessageId = messageId || q.id;
    
    // Check for an identical pending question (same prompt + choices) to handle retries.
    // Do NOT reuse questions with different prompts/choices - this allows multiple
    // concurrent ask_user calls in the same turn to each create their own question.
    const promptText = sanitizeRelayQuestionPrompt({ prompt });
    const normalizedChoices = normalizeQuestionChoices(choices);
    const choicesJson = normalizedChoices.length ? JSON.stringify(normalizedChoices) : null;
    
    const existingPending = stmts.findPendingQuestionByMessage.get(effectiveMessageId);
    if (existingPending) {
      const existingPrompt = String(existingPending.prompt || '');
      const existingChoices = existingPending.choices || null;
      const promptMatches = existingPrompt === promptText;
      const choicesMatch = existingChoices === choicesJson;
      
      if (promptMatches && choicesMatch) {
        // This is likely a retry of the same question - reuse it
        const question = formatQuestionRow(existingPending);
        return res.json({ question, reused: true });
      }
      // Different question - continue to create a new one
    }

    const relayMode = normalizeRelayMode(mode || q.relay_mode) || DEFAULT_RELAY_MODE;
    const now = new Date().toISOString();
    const questionId = uuidv4();
    const requestedSessionId = normalizeId(req.body.sdk_session_id);
    const queueOwnerSessionId = normalizeId(q.owner_sdk_session_id);
    const sdkSessionId = requestedSessionId || queueOwnerSessionId || null;
    const ownerWorkerId = sdkSessionId
      ? normalizeId(sessionWorkerRegistry?.getWorker?.(sdkSessionId)?.workerId)
      : null;
    const parsedQuestionRequest = parseQuestionRequest(request);
    const requestJson = sanitizeRelayQuestionRequest({
      request: parsedQuestionRequest,
      context: sanitizeRelayQuestionContext(context),
      allowFreeform: typeof allowFreeform === 'boolean' ? allowFreeform : (!normalizedChoices.length),
    });
    // Capture the elicitation requestedSchema (explicit field or nested in the request)
    // so multi-field structured answers can be validated and rendered.
    const resolvedSchema = normalizeSchema(requestedSchema)
      || extractRequestedSchema(requestedSchema)
      || extractRequestedSchema(parsedQuestionRequest);
    const requestSchemaJson = resolvedSchema ? JSON.stringify(resolvedSchema) : null;
    const continuation = extractContinuationOwnership(parsedQuestionRequest);
    // questionExpiresAt normalizes: absent/junk falls back to the 8h default,
    // explicit finite values (including 0) are honored.
    const expiresAt = questionExpiresAt(now, req.body.timeout_ms);

    stmts.insertQuestion.run(
      questionId,
      q.id,
      conversationId || q.conversation_id,
      effectiveMessageId,
      relayMode,
      promptText,
      choicesJson,
      requestJson,
      requestSchemaJson,
      sdkSessionId,
      ownerWorkerId,
      continuation.continuationId,
      continuation.continuationQuestionId,
      now,
      expiresAt,
      String(q.attempt_id || '').trim() || null,
    );

    const question = formatQuestionRow(stmts.getQuestion.get(questionId));
    const fieldCount = resolvedSchema ? schemaFields(resolvedSchema).length : 0;
    console.log(`[${ts()}] QUESTION  ${questionId.slice(0,8)} conv=${question.conversationId.slice(0,8)} mode=${relayMode} fields=${fieldCount} prompt="${promptText.slice(0,60)}"`);
    io.emit('relay_question', { question });
    void pushDispatchService?.notifyQuestion?.(question);
    try { relayEventService?.noteQuestion?.(question); } catch {}
    res.json({ question });
  });

  /**
   * Answers a pending card (not an ask) once its caller is admitted: the
   * person's answer here, or the person's answer from a paired relay's Inbox
   * (relay-ask-routes.mjs), which checked who may first and answers for the
   * card's own session (`ownSession`), or the person's press in the bot's
   * linked chat (telegram-bot-inbound.mjs, `via` 'telegram', for the card's
   * own session too). Returns { status, body }.
   */
  function answerQuestion(rawId, { answer, structuredAnswer, sdk_session_id, continuation_id, continuation_question_id } = {}, { ownSession = false, via = null } = {}) {
    const id = String(rawId || '').trim();
    const row = stmts.getQuestion.get(id);
    if (!row) return reply(404, { error: 'Not found' });
    if (row.status !== 'pending') return reply(409, { error: `Question already ${row.status}` });
    const sdkSessionId = ownSession ? cardSessionOf(row) : normalizeId(sdk_session_id);
    const continuationId = ownSession ? null : normalizeId(continuation_id);
    const continuationQuestionId = ownSession ? null : normalizeId(continuation_question_id);

    const schema = parseQuestionRequest(row.request_schema);
    const hasSchema = schema && typeof schema === 'object' && schemaFields(schema).length > 0;

    // Resolve a structured answer object when a schema is present. Accept either
    // an explicit `structuredAnswer` object or, for single-field schemas, the
    // flat `answer` string mapped onto the lone field (backward compatibility).
    let structured = null;
    let flatText = String(answer || '').trim();

    if (hasSchema) {
      let candidate = null;
      if (structuredAnswer && typeof structuredAnswer === 'object' && !Array.isArray(structuredAnswer)) {
        candidate = structuredAnswer;
      } else if (flatText) {
        candidate = flatAnswerToStructured(schema, flatText);
      }
      if (!candidate) {
        return reply(400, { error: 'Structured answer required', schema });
      }
      const validation = validateStructuredAnswer(schema, candidate);
      if (!validation.ok) {
        return reply(400, { error: 'Invalid structured answer', fields: validation.errors });
      }
      structured = validation.value;
      flatText = summarizeStructuredAnswer(schema, structured) || flatText;
    } else if (!flatText) {
      return reply(400, { error: 'Empty answer' });
    } else {
      // A card that takes no typed text is answered by its choices only.
      // Anything else is refused and the card stays open: it must not pass
      // for an answer (an approval reader would take it for a denial).
      const closed = closedQuestionOfRow(row);
      if (closed) {
        const accepted = closedQuestionAnswer(closed, flatText);
        if (!accepted) {
          console.warn(`[${ts()}] QUESTION  reject id=${id.slice(0, 8)} reason=not-a-choice`);
          return reply(400, { error: 'This question takes one of its choices, not typed text', choices: closed.choices });
        }
        flatText = accepted;
      }
    }

    const result = askUserRoutingService.routeAnswer({
      question_id: id,
      sdk_session_id: sdkSessionId,
      continuation_id: continuationId,
      continuation_question_id: continuationQuestionId,
      answer: flatText,
      structured_answer: structured ? JSON.stringify(structured) : null,
    });
    if (!result.ok) {
      console.warn(
        `[${ts()}] QUESTION  reject id=${id.slice(0, 8)} reason=${String(result.error || 'unknown').slice(0, 64)} sid=${String(sdkSessionId || 'none').slice(0, 8)}`,
      );
      if (result.error === 'session mismatch' || result.error === 'owner mismatch') {
        const targetSessionId = String(row.sdk_session_id || '').trim() || null;
        return reply(403, { error: result.error, expectedSessionId: targetSessionId });
      }
      return reply(400, { error: result.error });
    }

    const question = formatQuestionRow(stmts.getQuestion.get(id));
    console.log(`[${ts()}] QUESTION  ${id.slice(0,8)} answered ${structured ? `fields=${Object.keys(structured).length}` : `len=${flatText.length}`}${via ? ` via=${String(via).slice(0, 16)}` : ''}`);
    io.emit('relay_question_updated', { question });
    return reply(200, { ok: true, question });
  }

  // The session a card waits in, as the Inbox here names it when it answers.
  function cardSessionOf(row) {
    return normalizeId(row?.sdk_session_id)
      || normalizeId(sessionWorkerRegistry?.getWorkerByWorkerId?.(normalizeId(row?.owner_worker_id))?.sdkSessionId);
  }

  app.post('/api/relay-question/:id/answer', auth, (req, res) => {
    if (refuseNonPersonAnswer(req, res, 'answer-from-agent')) return;
    if (!admitRemoteRelayRequest(req, res, remoteRelayInbound)) return;
    if (isRelayAskId(req.params.id)) return answerAsk(req, res, false);
    const id = String(req.params.id || '').trim();
    const row = stmts.getQuestion.get(id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    // Belt and braces: a person-only card (approval, Safety check, cloud
    // permission) is the person's even if the gate above ever changes.
    if (isUserOnlyRow(row) && notOwner(req)) {
      console.warn(`[${ts()}] QUESTION  reject id=${id.slice(0, 8)} reason=person-only-from-agent`);
      return res.status(403).json({ error: AUTH_ANSWER_PERSON_REQUIRED_MESSAGE, code: AUTH_ERROR_CODES.personRequired });
    }
    const { status, body } = answerQuestion(id, req.body);
    return res.status(status).json(body);
  });

  // A Safety check card that closed with no answer: the tool call was denied,
  // so the session gets a line and its watchers an event (question_answered,
  // status timed_out). Only on a real expiry — the worker's deadline or the
  // sweep's, never a stopped turn or an early timeout — and once per card.
  const EXPIRY_SKEW_MS = 5_000;
  const notedExpiries = new Set();
  function noteSafetyCheckExpired(row, reason) {
    if (reason === 'aborted' || !row || row.status !== 'timed_out' || notedExpiries.has(row.id)) return;
    const context = parseQuestionRequest(row.request)?.context;
    if (!isPersonOnlyQuestion(context)) return;
    const createdAt = Date.parse(row.created_at);
    const expiresAt = Date.parse(row.expires_at);
    if (!Number.isFinite(expiresAt) || Date.now() < expiresAt - EXPIRY_SKEW_MS) return;
    if (notedExpiries.size >= 500) notedExpiries.clear();
    notedExpiries.add(row.id);
    const minutes = Math.max(1, Math.round((expiresAt - (Number.isFinite(createdAt) ? createdAt : expiresAt)) / 60_000));
    const denied = context.kind === SENSITIVE_FILE_QUESTION_KIND ? 'the edit was denied' : 'the command was denied';
    const text = `Safety check closed after ${minutes} min with no answer; ${denied}`;
    const conversationId = String(row.conversation_id || '');
    try {
      const mode = normalizeRelayMode(row.relay_mode) || DEFAULT_RELAY_MODE;
      const timestamp = new Date().toISOString();
      let turnSeq = null;
      const insert = () => {
        turnSeq = stmts.nextTurnSeq?.(row.message_id) ?? null;
        const responseMessageId = stmts.findQById?.get?.(row.message_id)?.response_message_id || null;
        stmts.insertActivity.run(row.message_id, responseMessageId, conversationId, mode, text, timestamp, null, null, turnSeq);
      };
      const tx = typeof db?.transaction === 'function' ? db.transaction(insert) : null;
      if (typeof tx?.immediate === 'function') tx.immediate(); else insert();
      io.emit('relay_activity', {
        messageId: row.message_id, conversationId, mode, text, timestamp, ...(turnSeq !== null ? { turnSeq } : {}),
      });
    } catch (error) {
      console.warn(`[${ts()}] QUESTION  ${String(row.id).slice(0, 8)} expiry line failed: ${error?.message || error}`);
    }
    // dismissed: an older relay that does not read status shows a dismissal,
    // never "the user answered".
    relayEventService?.record?.('question_answered', conversationId, {
      questionId: row.id, prompt: 'Safety check', status: 'timed_out', dismissed: true, answer: text, personOnly: true,
    });
  }

  app.post('/api/relay-question/:id/timeout', auth, (req, res) => {
    const row = stmts.getQuestion.get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    // A timeout denies. Workers report their deadline here with their agent
    // token: an agent may time out its own conversation's cards only. The
    // person may time out any; another relay never a person-only one.
    const remote = fromRemoteRelay(req);
    const ownAgentCard = isAgent(req) && !remote
      && sameConversation(String(row.conversation_id || ''), agentConversationOf(req));
    if (!isPerson(req) && !ownAgentCard) {
      console.warn(`[${ts()}] QUESTION  reject id=${String(row.id).slice(0, 8)} reason=timeout-not-own-conversation`);
      return res.status(403).json({
        error: 'An agent may time out only its own conversation\'s cards.',
        code: AUTH_ERROR_CODES.personRequired,
      });
    }
    if (isUserOnlyRow(row) && remote && !ownAgentCard) {
      return res.status(403).json({ error: AUTH_ANSWER_PERSON_REQUIRED_MESSAGE, code: AUTH_ERROR_CODES.personRequired });
    }
    const reason = String(req.body?.reason || '');
    if (row.status !== 'pending') {
      // The sweep expired it first; the worker reports that it saw so.
      noteSafetyCheckExpired(row, reason);
      return res.json({ ok: true, question: formatQuestionRow(row) });
    }

    const result = stmts.timeoutQuestion.run(row.id);
    if (result.changes > 0) {
      const closed = stmts.getQuestion.get(row.id);
      const question = formatQuestionRow(closed);
      console.log(`[${ts()}] QUESTION  ${row.id.slice(0,8)} timed out`);
      io.emit('relay_question_updated', { question });
      noteSafetyCheckExpired(closed, reason);
      return res.json({ ok: true, question });
    }

    return res.json({ ok: true, question: formatQuestionRow(stmts.getQuestion.get(row.id)) });
  });

  return { answerQuestion };
}
