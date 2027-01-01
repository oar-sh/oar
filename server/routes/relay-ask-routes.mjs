'use strict';

// Questions that don't block (relay_tool `ask`) and the Inbox.
//
// For the browser (this relay's user; a request from another relay's agent,
// or this relay's own through the loopback, is refused):
//
//   GET  /api/relay-asks?conversationId=   the asks a session's card shows
//   GET  /api/inbox                        every pending question here and on
//                                          each paired relay that answers;
//                                          `?archived=1`: archived sessions'
//                                          asks too (session.archived)
//   POST /api/inbox/relays/:relayId/asks/:id/answer | /dismiss
//                                          a card of a paired relay, answered
//                                          from this Inbox (`kind`: ask,
//                                          ask_user, approval, cloud_permission,
//                                          plan or project_move; `answerId`);
//                                          held while that relay does not
//                                          answer (202, relay-held-answers.mjs)
//   POST /api/inbox/held-answers/:id/withdraw
//                                          take a held answer back before it
//                                          goes out
//   POST /api/inbox/held-answers/:id/told  a browser claims telling the person
//                                          of a lost answer (`told`: true for
//                                          the first only)
//   POST /api/projects/:projectId/verifications/:verificationId/answer
//                                          Verify or Reject a verification an
//                                          agent asked for (project-owner-card.mjs)
//   POST /api/projects/:projectId/rule-proposals/:proposalId/answer
//                                          Add, Edit and add, or Dismiss a
//                                          standing rule an agent proposed
//                                          (project-rule-card.mjs)
//   POST /api/inbox/project-moves/:moveId/answer
//                                          Accept or Refuse a project a paired
//                                          relay moves here (project-move-offer.mjs)
//   POST /api/inbox/project-same-name/dismiss
//                                          Dismiss the card of same-name projects
//                                          on paired relays (project-same-name-scan.mjs)
//   POST /api/inbox/mcp-agent-changes/dismiss
//                                          Dismiss notices of agent changes to MCP
//                                          servers (mcp-agent-change-card.mjs)
//
// An ask of this relay is answered through the question routes
// (ask-user-routes.mjs), like a card.
//
// For paired relays (only another relay's request, under the inbound switch,
// filed under the relay id it states):
//
//   POST /api/relay-asks/remote/ask        its agent asks about a session here
//   POST /api/relay-asks/remote/status     the outcome of the asks it asked
//   POST /api/relay-asks/remote/withdraw   it takes one back
//   POST /api/relay-asks/remote/answer | /dismiss
//                                          its person answers a card of this
//                                          relay from its Inbox (`{ id, kind,
//                                          answerId, ... }`), as far as this
//                                          relay's permission for that relay
//                                          lets it (PAIRED_ANSWER_PERMISSION:
//                                          'prompt' for asks, questions, plans
//                                          and moves, 'full' for approvals; a
//                                          Safety check never); an agent's
//                                          call never; one answer id is taken
//                                          once (relay_answer_receipts)
//   GET  /api/relay-asks/remote/inbox      what its Inbox shows of this relay;
//                                          `?push=1`: it can push, and each
//                                          card a turn waits on says who does
//                                          (`notice`); `?kinds=owner_verify,commit_pending`:
//                                          it shows verifications and pending
//                                          commit checks, to open here;
//                                          `?archived=1`: archived sessions'
//                                          asks too (a relay before them
//                                          ignores it and sends none);
//                                          `?answer=1`: each item says whether
//                                          it is answered from there
//                                          (`answerKind`, `answerable`), with
//                                          what that needs, and move offers too
//
// Every text of an ask or card is an agent's: it goes out as data, and the
// browser shows it as plain text.

import {
  REMOTE_INBOX_CLAIMS, REMOTE_INBOX_NOTICES, REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_PERMISSIONS,
  normalizeRemoteRelayPermission, remoteRelayOneWayAdvice, remoteRelayReAddAdvice,
} from '../../shared/remote-relay-contract.mjs';
import { PAIRED_ANSWER_PERMISSION, RELAY_ASK_LIMITS, isRelayAskId, pairedAnswerKindOf, relayQuestionKind } from '../../shared/relay-asks.mjs';
import { schemaFields } from '../../shared/question-schema.mjs';
import { findOriginRemoteRelay, admitRemoteRelayRequest, readRemoteRelayRequest } from '../services/remote-relay-inbound.mjs';
import { RelayAskError } from '../services/relay-ask-service.mjs';
import { cleanSubscriberRelayId } from '../services/relay-event-service.mjs';
import { RELAY_ASK_REMOTE_PATHS, isMissingRelayAskRoute } from '../services/relay-ask-link-service.mjs';
import { currentPeerPairing, notPerson, principalOf } from '../services/relay-principal.mjs';
import { isTransientRemoteError } from '../services/remote-relay-replies.mjs';
import { HELD_ANSWER_NOT_HELD_CODE, HELD_ANSWER_SETTLED_CODE, relayUnreachable } from '../services/relay-held-answers.mjs';
import { ANSWER_RECEIPTS_TABLE, hasHeldAnswers } from '../migrations/0060-relay-held-answers.mjs';
import { AUTH_ERROR_CODES } from '../../shared/relay-route-policy.mjs';
import { randomUUID } from 'node:crypto';
import { OWNER_VERIFY_KIND } from '../services/project-owner-card.mjs';
import { COMMIT_PENDING_KIND } from '../services/project-commit-pending-card.mjs';
import { createPipelineOrgCard } from '../services/pipeline-org-agents.mjs';
import { createMcpAgentChangeCard } from '../services/mcp-agent-change-card.mjs';

// Whether a paired relay's cards can be answered over the pairing (this
// relay's Inbox answering there, a paired relay's person answering here): the
// relay that holds a card checks its permission for the answering relay, by
// that relay's key, per card kind (PAIRED_ANSWER_PERMISSION).
export const PAIRED_ASKS_ANSWER_OVER_PAIRING = true;
// A card answered on its own relay only (a Safety check), or a paired relay
// whose OAR takes no answers from here: "Open there".
export const PAIRED_ASK_ANSWER_THERE_CODE = 'ANSWER_ON_THAT_RELAY';
// A card answered (or closed) already when an answer from a paired relay came.
export const PAIRED_CARD_ANSWERED_CODE = 'CARD_ALREADY_ANSWERED';
// The card kinds a paired relay's Inbox answers here.
export const PAIRED_ANSWER_KINDS = Object.freeze(['ask', 'ask_user', 'approval', 'cloud_permission', 'plan', 'project_move']);

const RELAY_ASK_ERROR_STATUS = Object.freeze({
  invalid: [400, REMOTE_RELAY_ERROR_CODES.invalidInput],
  notFound: [404, REMOTE_RELAY_ERROR_CODES.notFound],
  closed: [409, `${REMOTE_RELAY_ERROR_CODES.httpPrefix}409`],
  forbidden: [403, REMOTE_RELAY_ERROR_CODES.forbidden],
  limit: [409, REMOTE_RELAY_ERROR_CODES.questionLimit],
  unavailable: [503, REMOTE_RELAY_ERROR_CODES.unsupported],
  // An answer refused before the card closes (relay-ask-service checkAnswer):
  // the refusal's own code (PROJECT_ARCHIVED, PROJECT_MOVING) comes in its
  // extra and replaces this one.
  blocked: [409, `${REMOTE_RELAY_ERROR_CODES.httpPrefix}409`],
});

// A paired relay's Inbox is asked this long before it counts as unreachable.
const INBOX_REMOTE_TIMEOUT_MS = 5_000;
// An answer sent to a paired relay waits this long before it is held.
const ANSWER_REMOTE_TIMEOUT_MS = 15_000;
// An answer's text and an answer id, at most.
const ANSWER_TEXT_MAX = 20_000;
const ANSWER_ID_MAX = 80;
// Cards answered in the last day are listed under the divider, at most these.
const INBOX_ANSWERED_CARDS_MAX = 50;
// Plan cards, pending (one per session) and settled in the last day, at most these each.
const INBOX_PLAN_CARDS_MAX = 50;
// Registry states that mean "do not even try" for the Inbox.
const UNREACHABLE_STATES = new Set(['offline', 'unauthorized']);

/** A RelayAskError (or any other) as `{ status, body }`. */
export function relayAskErrorReply(error, what) {
  if (error instanceof RelayAskError) {
    const [status, code] = RELAY_ASK_ERROR_STATUS[error.code] || [400, REMOTE_RELAY_ERROR_CODES.invalidInput];
    return { status, body: { error: error.message, code, ...(error.extra && typeof error.extra === 'object' ? error.extra : {}) } };
  }
  return { status: 500, body: { error: `${what} failed: ${String(error?.message || error)}`, code: REMOTE_RELAY_ERROR_CODES.internal } };
}

export function sendRelayAskError(res, error, what) {
  const { status, body } = relayAskErrorReply(error, what);
  return res.status(status).json(body);
}

const PERMISSION_RANK = Object.freeze(Object.fromEntries(REMOTE_RELAY_PERMISSIONS.map((permission, index) => [permission, index + 1])));

/**
 * Whether a paired relay with `permission` (this relay's entry for it)
 * answers a card of `answerKind` here: never for a kind without a permission
 * (a Safety check), and never for 'read'.
 */
export function pairedAnswerAllowed(permission, answerKind) {
  const needed = PAIRED_ANSWER_PERMISSION[answerKind];
  if (!needed) return false;
  return (PERMISSION_RANK[normalizeRemoteRelayPermission(permission)] || 0) >= PERMISSION_RANK[needed];
}

// An item's `answerRefusal` when the level is the default: approvals and
// Cloud permission cards need 'full' set by this relay's owner.
export const PAIRED_ANSWER_FULL_UNSET = 'full_not_set';

/**
 * Whether this relay's owner set the paired relay's level here. An
 * inbound-only entry's is the default ('full'), never set and not changed.
 */
export function pairedLevelSetByOwner(entry) {
  return entry?.inboundOnly !== true;
}

/** Whether a card of `answerKind` is refused because its 'full' is the default here. */
export function pairedFullUnset(entry, answerKind) {
  return PAIRED_ANSWER_PERMISSION[answerKind] === 'full' && !pairedLevelSetByOwner(entry);
}

/**
 * What this relay's Inbox answers when a paired relay refused an answer or a
 * dismissal sent there: its 4xx status, code and reason as they came (a plan
 * stub's PROJECT_ARCHIVED, say); no answer at all is 502 with the client's code.
 */
export function pairedAnswerFailure(error, relay) {
  const status = Number(error?.status) >= 400 && Number(error.status) < 500 ? Number(error.status) : 502;
  const there = status < 500 ? asObject(error?.remoteBody) : {};
  return {
    status,
    body: {
      error: toText(there.error) || toText(error?.message) || `Relay "${toText(relay?.name)}" did not answer.`,
      code: toText(there.code) || toText(error?.code) || REMOTE_RELAY_ERROR_CODES.offline,
      // An answer that came too late: who answered there, and when.
      ...(toText(there.answeredBy) ? { answeredBy: toText(there.answeredBy) } : {}),
      ...(toText(there.answeredAt) ? { answeredAt: toText(there.answeredAt) } : {}),
    },
  };
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function toText(value) {
  return String(value ?? '').trim();
}

/**
 * One Inbox item of a card a turn waits on (a formatted relay question).
 * `forRemote`: for a paired relay's Inbox: an answered card goes without its
 * answer, and nothing that routes an answer goes at all. An approval card
 * goes with its header alone, unless `answering` (the asking relay's
 * permission, `?answer=1`) lets that relay answer it; then it goes whole,
 * and every item says whether it is answered from there.
 */
export function inboxItemOfCard(question, session, { forRemote = false, answering = null, answeringEntry = null } = {}) {
  const kind = relayQuestionKind(question);
  const context = asObject(question?.context);
  // The kind the permission check uses (not `kind`'s label, which calls a
  // Safety check and a Cloud permission card ask_user).
  const answerKind = forRemote && answering ? pairedAnswerKindOf(question) : null;
  const pending = toText(question?.status || 'pending') === 'pending';
  // Its 'full' is the default here: answered on this relay, and it says why.
  const fullUnset = !!answerKind && pending && pairedAnswerAllowed(answering, answerKind) && pairedFullUnset(answeringEntry, answerKind);
  const answerable = !!answerKind && pending && !fullUnset && pairedAnswerAllowed(answering, answerKind);
  const answerFields = answerKind ? { answerKind, answerable, ...(fullUnset ? { answerRefusal: PAIRED_ANSWER_FULL_UNSET } : {}) } : {};
  const base = {
    id: toText(question?.id),
    kind,
    session,
    header: toText(context.header) || null,
    status: toText(question?.status) || 'pending',
    createdAt: question?.createdAt || null,
    ...(question?.status === 'answered' ? { answeredAt: question?.answeredAt || null } : {}),
  };
  // Its kind and summary say what it is about, never what it would send.
  const approvalHeader = {
    ...(toText(context.variant) ? { variant: toText(context.variant) } : {}),
    ...(toText(context.summary) ? { summary: toText(context.summary) } : {}),
  };
  if (forRemote && kind === 'approval' && !answerable) return { ...base, question: '', ...approvalHeader, ...answerFields };
  const fields = schemaFields(question?.requestSchema);
  return {
    ...base,
    question: String(question?.prompt || ''),
    options: Array.isArray(question?.choices) ? question.choices.map((choice) => String(choice ?? '')).filter(Boolean) : [],
    allowFreeform: question?.allowFreeform !== false,
    multiSelect: context.multiSelect === true,
    structured: fields.length > 0,
    // A paired relay learns that a card was answered, never the answer.
    ...(forRemote ? {} : {
      ...(question?.status === 'answered' ? { answer: String(question?.answer || '') } : {}),
      sdkSessionId: question?.sdkSessionId || null,
    }),
    ...(forRemote && kind === 'approval' ? approvalHeader : {}),
    // A form card answered from there needs its fields.
    ...(answerable && fields.length > 0 ? { requestSchema: question.requestSchema } : {}),
    ...answerFields,
  };
}

/**
 * One Inbox item of a plan card (a formatted relay board). A paired
 * relay's Inbox gets its title and status alone, "Open there", unless
 * `answering` (its permission, `?answer=1`) lets it act on the card: then
 * the card goes whole. `question` repeats the title for one that does not
 * know plan items (0.9.19 shows it as a card's question).
 */
export function inboxItemOfPlanBoard(board, session, { forRemote = false, answering = null } = {}) {
  const title = toText(board?.title) || 'Plan ready for review';
  const status = toText(board?.status) || 'pending';
  const base = {
    id: toText(board?.id),
    kind: 'plan',
    session,
    title,
    status,
    createdAt: board?.createdAt || null,
  };
  const answerable = !!answering && status === 'pending' && pairedAnswerAllowed(answering, 'plan');
  if (forRemote && !answerable) return { ...base, question: title, ...(answering ? { answerKind: 'plan', answerable } : {}) };
  return {
    ...base,
    ...(forRemote ? { question: title, answerKind: 'plan', answerable } : {}),
    ...(status !== 'pending' ? { actedAt: board?.actedAt || null } : {}),
    body: String(board?.body || ''),
    actions: (Array.isArray(board?.actions) ? board.actions : [])
      .map((action) => ({ id: toText(action?.id), label: toText(action?.label) || toText(action?.id) }))
      .filter((action) => action.id),
    recommendedAction: toText(board?.recommendedAction) || null,
    planOnly: board?.planOnly === true,
    selectedAction: toText(board?.selectedAction) || null,
  };
}

/**
 * An ask as a paired relay gets it: without `queueId`, the queue row of the
 * turn that asked here, which means nothing there.
 */
export function askForPairedRelay(ask) {
  if (!ask || typeof ask !== 'object') return ask;
  const { queueId, ...rest } = ask;
  return rest;
}

/** One Inbox item of an ask (relay-ask-service.mjs shape). */
export function inboxItemOfAsk(ask) {
  const {
    id, session, question, options, recommendation, detail, urgency, status, answer, choice,
    answeredAt, answeredVia, askedBy, onBehalf, createdAt,
  } = ask;
  return {
    id,
    kind: 'ask',
    session,
    question,
    options,
    recommendation,
    detail,
    urgency,
    status,
    ...(answer !== undefined ? { answer, choice } : {}),
    ...(answeredAt ? { answeredAt } : {}),
    ...(answeredVia ? { answeredVia } : {}),
    askedBy,
    onBehalf,
    allowFreeform: true,
    createdAt,
  };
}

export function registerRelayAskRoutes(app, deps) {
  const {
    auth,
    db,
    stmts,
    formatQuestionRow,
    // Plan cards (relay boards) in the Inbox, formatted as their routes do.
    formatRelayBoardRow = null,
    // conversation-group-repository.mjs: the group of each item's session.
    conversationGroups = null,
    relayAskService = null,
    relayAskLinkService = null,
    remoteRelayInbound = null,
    // The pairings (remote-relay-registry-service.mjs) and the client that
    // calls them (remote-relay-client.mjs): the Inbox of paired relays.
    remoteRelayRegistry = null,
    remoteRelayClient = null,
    // push-dispatch-service.mjs questionNotice: whether this relay's own push
    // of a card reached a device.
    questionNotice = null,
    // telegram-bot-outbound.mjs forwardedHere: whether a bot of this relay
    // sent a message about a card (`botSent` on the item for `?push=1`).
    botForwarded = null,
    // Origin binding: `() => items`, this relay's own notices of refused
    // claims (one per paired relay); never shown to a paired relay.
    relayNotices = null,
    // This relay's projects (project-tool.mjs createProjectParts): the
    // verifications waiting on its person.
    projects = null,
    // The pipeline parts: agents' tags and groups waiting on its person (pipeline-org-agents.mjs).
    pipelines = null,
    // The card routes' own answers (ask-user-routes.mjs answerQuestion,
    // relay-board-routes.mjs actOnBoard): a paired relay's person answers a
    // question or a plan card here through them.
    answerQuestion = null,
    actOnBoard = null,
    // relay-held-answers.mjs: this relay's answers held for a paired relay
    // that does not answer.
    heldAnswers = null,
    newAnswerId = () => `ans_${randomUUID()}`,
    now = () => Date.now(),
  } = deps;
  const ownerCard = projects?.ownerCard?.({ sessionOf: (id) => sessionOf(id), relayName: () => remoteRelayRegistry?.selfName?.() }) || null;
  const importCard = projects?.importCard?.() || null;
  const pendingCard = projects?.commitPendingCard?.() || null;
  const ruleCard = projects?.ruleCard?.({ sessionOf: (id) => sessionOf(id) }) || null;
  // The card answers run as owner ops (project-owner-ops.mjs): the ones the
  // project routes set, read per answer since those register after these.
  const ownerOps = () => projects.ownerOps({
    registry: remoteRelayRegistry,
    client: remoteRelayClient,
    relayName: () => remoteRelayRegistry?.selfName?.() || '',
  });
  const repoCard = projects?.repoCard?.({ sessionOf: (id) => sessionOf(id) }) || null;
  const backfillCard = projects?.backfillCard?.({ sessionOf: (id) => sessionOf(id) }) || null;
  const pipelineCard = pipelines ? createPipelineOrgCard({ parts: pipelines, sessionOf: (id) => sessionOf(id) }) : null;
  // The notices of agent changes to MCP servers (migration 0086): this relay's Inbox only.
  const mcpChangeCard = db?.prepare ? createMcpAgentChangeCard({ db, sessionOf: (id) => sessionOf(id) }) : null;
  // Projects paired relays move here, until this relay's person answers.
  const moveOffers = () => {
    try {
      return projects.move().offerItems() || [];
    } catch {
      return [];
    }
  };
  // Projects with the same key or name on paired relays: this relay's card only.
  const sameNameScan = () => {
    try {
      return projects?.sameNameScan?.() || null;
    } catch {
      return null;
    }
  };

  const conversationStmt = db?.prepare?.(`SELECT id, title, origin_json FROM conversations WHERE id = ?`) || null;
  const answeredCardsStmt = db?.prepare?.(`
    SELECT * FROM relay_questions WHERE status = 'answered' AND answered_at >= ? ORDER BY answered_at DESC LIMIT ?
  `) || null;

  // Plan cards: of each session that is neither deleted nor
  // archived the newest pending one (an older one stays in its session),
  // and the ones settled in the last day.
  const planBoardSessionFilter = `c.status != 'deleted' AND COALESCE(c.archived, 0) = 0`;
  const pendingPlanBoardsStmt = db?.prepare?.(`
    SELECT b.* FROM relay_boards b JOIN conversations c ON c.id = b.conversation_id
    WHERE b.status = 'pending' AND b.board_type = 'plan_ready' AND ${planBoardSessionFilter}
      AND NOT EXISTS (
        SELECT 1 FROM relay_boards newer
        WHERE newer.conversation_id = b.conversation_id AND newer.status = 'pending' AND newer.board_type = 'plan_ready'
          AND (newer.created_at > b.created_at OR (newer.created_at = b.created_at AND newer.rowid > b.rowid))
      )
    ORDER BY b.created_at DESC LIMIT ?
  `) || null;
  // Answers paired relays delivered here (migration 0060): one answer id once.
  let receipts = null;
  try {
    if (db && hasHeldAnswers(db)) {
      receipts = {
        get: db.prepare(`SELECT * FROM ${ANSWER_RECEIPTS_TABLE} WHERE relay_id = ? AND answer_id = ?`),
        ofCard: db.prepare(`SELECT * FROM ${ANSWER_RECEIPTS_TABLE} WHERE card_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`),
        insert: db.prepare(`
          INSERT OR IGNORE INTO ${ANSWER_RECEIPTS_TABLE} (relay_id, answer_id, card_kind, card_id, action, result_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `),
      };
    }
  } catch {
    receipts = null;
  }
  const settledPlanBoardsStmt = db?.prepare?.(`
    SELECT b.* FROM relay_boards b JOIN conversations c ON c.id = b.conversation_id
    WHERE b.status IN ('acted', 'dismissed') AND b.board_type = 'plan_ready' AND b.acted_at >= ? AND ${planBoardSessionFilter}
    ORDER BY b.acted_at DESC LIMIT ?
  `) || null;

  /**
   * The group a session sits in, as the Inbox sections it: `{ id, name }`
   * (the name the sidebar shows), or null. One lookup per session and one
   * per group for a whole list.
   */
  function groupLookup() {
    const bySession = new Map();
    const byGroup = new Map();
    return (conversationId) => {
      const id = toText(conversationId);
      if (!id) return null;
      if (bySession.has(id)) return bySession.get(id);
      let group = null;
      try {
        const groupId = toText(conversationGroups?.groupOfConversation?.(id)?.id);
        if (groupId && !byGroup.has(groupId)) {
          const described = conversationGroups.describeGroup?.(groupId) || null;
          byGroup.set(groupId, described ? { id: groupId, name: toText(described.displayName) || 'Group' } : null);
        }
        group = groupId ? byGroup.get(groupId) : null;
      } catch {}
      bySession.set(id, group);
      return group;
    };
  }

  function sessionOf(id, groupOf = groupLookup()) {
    let row = null;
    try {
      row = conversationStmt?.get(toText(id)) || null;
    } catch {}
    return { id: toText(id), title: toText(row?.title) || null, startedBy: toText(row?.origin_json) ? 'agent' : 'owner', group: groupOf(id) };
  }

  function available(res) {
    if (relayAskService?.isAvailable?.()) return true;
    res.status(503).json({
      error: 'Questions that don\'t block are not available on this relay right now (see its server log).',
      code: REMOTE_RELAY_ERROR_CODES.unsupported,
    });
    return false;
  }

  /** This relay's user only: an agent token, and another relay's request, are refused. */
  function refuseRemote(req, res) {
    const request = readRemoteRelayRequest(req, remoteRelayInbound || {});
    if (!notPerson(req, request)) return false;
    res.status(403).json({ error: 'The Inbox is this relay\'s user\'s; agents use the relay_tool.', code: REMOTE_RELAY_ERROR_CODES.forbidden });
    return true;
  }

  /**
   * The paired relay a request comes from: `{ relayId, name, origin }`, or
   * null after answering. `name` is what this relay calls it, else the name
   * it gives itself in `claimedName` (a pairing one way round knows no name
   * here).
   */
  function admitPairedRelay(req, res, claimedName = '') {
    const request = admitRemoteRelayRequest(req, res, remoteRelayInbound);
    if (!request) return null;
    if (!request.remote || request.local) {
      res.status(403).json({
        error: 'Only another relay calls these routes; this relay\'s own agents use the relay_tool and its user the Inbox.',
        code: REMOTE_RELAY_ERROR_CODES.forbidden,
      });
      return null;
    }
    // Asks, their status and withdrawal, and push claims belong to the relay
    // that signed in with its key; a claim on another credential is refused
    // with the reason (origin binding §6.3).
    if (request.origin?.verified !== true) {
      res.status(403).json({
        error: request.unverifiedNotice || 'This route needs a paired relay signed in with its own key.',
        code: REMOTE_RELAY_ERROR_CODES.peerKeyRequired,
        originVerified: false,
      });
      return null;
    }
    const relayId = cleanSubscriberRelayId(request.origin?.relayId);
    if (!relayId) {
      res.status(400).json({ error: 'The calling relay sent no relay id.', code: REMOTE_RELAY_ERROR_CODES.invalidInput });
      return null;
    }
    const paired = findOriginRemoteRelay(remoteRelayInbound, request.origin);
    const claimed = toText(claimedName).replace(/[\r\n]+/g, ' ').slice(0, 60);
    return { relayId, name: toText(paired?.name) || claimed || toText(request.origin?.relayName) || relayId, origin: request.origin };
  }

  /**
   * What an Inbox shows of this relay: its asks, the cards turns wait on,
   * and the verifications and pending commit checks waiting on its person
   * (for a paired relay only when it asks for their `kinds`: an older one
   * would show them as answerable).
   * `read`, when given, learns whether the pending cards could be read
   * (`read.pendingCards`): a failed read lists none, which is not "none pending".
   * `archived`: the asks of archived sessions too.
   * `answering`: for a paired relay that asked `?answer=1`, its permission
   * here: each item says whether it answers it from there, and move offers
   * come along. `answeringEntry`: this relay's entry for it (pairedFullUnset).
   */
  function localInboxItems({ forRemote = false, read = null, kinds = [], archived = false, answering = null, answeringEntry = null } = {}) {
    const groupOf = groupLookup();
    const answerOf = (kind, status) => (forRemote && answering
      ? { answerKind: kind, answerable: status === 'pending' && pairedAnswerAllowed(answering, kind) }
      : {});
    const items = (relayAskService?.isAvailable?.() ? relayAskService.listHere({ archived }) : [])
      .map((ask) => ({ ...inboxItemOfAsk({ ...ask, session: { ...ask.session, group: groupOf(ask.session?.id) } }), ...answerOf('ask', ask.status) }));
    let pending = [];
    try {
      pending = stmts.listQuestions.all('pending', null, null).map(formatQuestionRow).filter(Boolean);
      if (read) read.pendingCards = true;
    } catch {
      if (read) read.pendingCards = false;
    }
    let answered = [];
    try {
      const since = new Date(now() - RELAY_ASK_LIMITS.answeredKeepMs).toISOString();
      answered = (answeredCardsStmt?.all(since, INBOX_ANSWERED_CARDS_MAX) || []).map(formatQuestionRow).filter(Boolean);
    } catch {}
    for (const question of [...pending, ...answered]) {
      items.push(inboxItemOfCard(question, sessionOf(question.conversationId, groupOf), { forRemote, answering: forRemote ? answering : null, answeringEntry }));
    }
    if (typeof formatRelayBoardRow === 'function') {
      let boards = [];
      try {
        const since = new Date(now() - RELAY_ASK_LIMITS.answeredKeepMs).toISOString();
        boards = [
          ...(pendingPlanBoardsStmt?.all(INBOX_PLAN_CARDS_MAX) || []),
          ...(settledPlanBoardsStmt?.all(since, INBOX_PLAN_CARDS_MAX) || []),
        ].map(formatRelayBoardRow).filter(Boolean);
      } catch {}
      for (const board of boards) {
        items.push(inboxItemOfPlanBoard(board, sessionOf(board.conversationId, groupOf), { forRemote, answering: forRemote ? answering : null }));
      }
    }
    if (ownerCard && (!forRemote || kinds.includes(OWNER_VERIFY_KIND))) items.push(...ownerCard.items({ forRemote }));
    if (pendingCard && (!forRemote || kinds.includes(COMMIT_PENDING_KIND))) items.push(...pendingCard.items({ forRemote }));
    if (importCard && !forRemote) items.push(...importCard.items());
    if (ruleCard && !forRemote) items.push(...ruleCard.items());
    if (repoCard && !forRemote) items.push(...repoCard.items());
    if (backfillCard && !forRemote) items.push(...backfillCard.items());
    if (pipelineCard && !forRemote) items.push(...pipelineCard.items());
    if (mcpChangeCard) items.push(...mcpChangeCard.items({ forRemote }));
    if (projects && !forRemote) items.push(...moveOffers());
    // A move offer answered from a paired relay: its project and where it
    // comes from, as the card here shows them.
    if (projects && forRemote && answering) items.push(...moveOffers().map((offer) => ({ ...offer, ...answerOf('project_move', offer.status) })));
    if (projects && !forRemote) {
      try {
        items.push(...(sameNameScan()?.items() || []));
      } catch {}
    }
    return items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  }

  // What waits: an archived session's card does not count.
  function pendingOf(items) {
    return items.filter((item) => item.status === 'pending' && item.session?.archived !== true).length;
  }

  // GET /api/relay-asks?conversationId= — the asks a session's card shows
  // (pending, and closed in the last day), or this relay's for the Inbox.
  app.get('/api/relay-asks', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    if (!relayAskService?.isAvailable?.()) return res.json({ available: false, asks: [], pending: 0 });
    const conversationId = toText(req.query.conversationId);
    const asks = conversationId
      ? relayAskService.listIn(conversationId).filter((ask) => !ask.relayId && ask.conversationId === conversationId)
      : relayAskService.listHere();
    res.json({ available: true, asks, pending: relayAskService.pendingCount() });
  });

  async function remoteInbox(relay, { archived = false } = {}) {
    // answerLink: its page takes `?answer=` (the Inbox's popup buttons).
    const entry = { id: relay.id, name: toText(relay.name) || relay.id, url: toText(relay.url) || null, answerLink: relay.answerLink === true };
    if (UNREACHABLE_STATES.has(toText(relay.lastStatus).toLowerCase())) {
      return { ...entry, reachable: false, error: toText(relay.lastError) || toText(relay.lastStatus), items: [] };
    }
    // Added one way: that relay lists no entry for this one, and shows its
    // Inbox only to a relay signed in with a key it gave. Not a fault, so
    // no call and no "not reachable": a note says how to get it.
    if (relay.peerTokenState === 'unlisted') {
      return {
        ...entry,
        reachable: true,
        oneWay: true,
        note: `Added one way: ${entry.name} shows its Inbox only to a relay it lists. To see it here, ${remoteRelayOneWayAdvice(entry.name)}.`,
        items: [],
      };
    }
    try {
      // answer=1: each item says whether it is answered from here (a relay
      // before it ignores it: its items say nothing, and are opened there).
      const query = `kinds=${OWNER_VERIFY_KIND},${COMMIT_PENDING_KIND}${archived ? '&archived=1' : ''}&answer=1`;
      const response = await remoteRelayClient.request(relay, 'GET', `${RELAY_ASK_REMOTE_PATHS.inbox}?${query}`, { timeoutMs: INBOX_REMOTE_TIMEOUT_MS });
      const items = (Array.isArray(response?.items) ? response.items : []).slice(0, RELAY_ASK_LIMITS.listMax);
      const answering = asObject(response?.answering);
      return {
        ...entry,
        reachable: true,
        items,
        // That relay's permission for this one: what it lets this Inbox answer.
        ...(toText(answering.permission) ? { answering: { permission: normalizeRemoteRelayPermission(answering.permission) } } : {}),
      };
    } catch (error) {
      // A relay that takes Inbox reads from a relay signed in with its own
      // key only (origin binding), and holds none from this one yet.
      const keyRequired = toText(error?.code) === REMOTE_RELAY_ERROR_CODES.peerKeyRequired
        || toText(error?.remoteBody?.code) === REMOTE_RELAY_ERROR_CODES.peerKeyRequired;
      const text = isMissingRelayAskRoute(error)
        ? 'runs an OAR version without the Inbox'
        : (keyRequired
          ? `it shows its Inbox only to a relay that signs in with the key it gave it, and this relay holds none it takes: ${remoteRelayReAddAdvice(entry.name)}.`
          : toText(error?.message || error).slice(0, 200));
      return { ...entry, reachable: false, error: text, items: [] };
    }
  }

  // GET /api/inbox — every pending question across this relay and the
  // paired relays that answer, with what was answered in the last day.
  // `?archived=1`: the asks of archived sessions too, here and there.
  app.get('/api/inbox', auth, async (req, res) => {
    if (refuseRemote(req, res)) return;
    const archived = toText(req.query?.archived) === '1';
    const own = localInboxItems({ archived });
    // This relay's own notices (a paired relay's refused claim): here only.
    try {
      const notices = typeof relayNotices === 'function' ? relayNotices() : [];
      if (Array.isArray(notices)) own.push(...notices);
    } catch {}
    const selfName = toText(remoteRelayRegistry?.selfName?.()) || 'this relay';
    let paired = [];
    try {
      paired = remoteRelayClient && remoteRelayRegistry?.list ? (remoteRelayRegistry.list() || []) : [];
    } catch {}
    const remote = (await Promise.all(paired.map((relay) => remoteInbox(relay, { archived })))).map(withHeldAnswers);
    const relays = [{ id: 'self', name: selfName, self: true, reachable: true, items: own }, ...remote];
    res.json({
      relays,
      pending: relays.reduce((sum, relay) => sum + pendingOf(relay.items), 0),
      // Off: a paired relay's asks show read-only here, with "Open there".
      pairedAnswers: PAIRED_ASKS_ANSWER_OVER_PAIRING,
    });
  });

  function pairedRelayOf(relayId) {
    try {
      return remoteRelayRegistry?.get?.(toText(relayId)) || null;
    } catch {
      return null;
    }
  }

  /**
   * A paired relay's Inbox entry with this relay's answers to it that wait
   * (`held`: held, and lost or withdrawn in the last day), and each card
   * with an answer held for it says which (`heldAnswerId`).
   */
  function withHeldAnswers(entry) {
    if (!heldAnswers?.isAvailable?.()) return entry;
    const held = heldAnswers.list(entry.id);
    const heldFor = new Map(held.filter((answer) => answer.state === 'held').map((answer) => [answer.cardId, answer.id]));
    const items = heldFor.size
      ? entry.items.map((item) => (heldFor.has(item.id) ? { ...item, heldAnswerId: heldFor.get(item.id) } : item))
      : entry.items;
    return { ...entry, items, held };
  }

  // What is sent for an answer of each kind: the fields that kind takes, as text.
  function answerFieldsOf(kind, body) {
    const text = (value) => String(value ?? '').slice(0, ANSWER_TEXT_MAX);
    if (kind === 'ask') return { answer: text(body.answer), choice: text(body.choice) };
    if (kind === 'plan') return { actionId: toText(body.actionId).slice(0, ANSWER_ID_MAX) };
    if (kind === 'project_move') return { decision: toText(body.decision).slice(0, ANSWER_ID_MAX), note: text(body.note) };
    const structured = asObject(body.structuredAnswer);
    return { answer: text(body.answer ?? body.choice), ...(Object.keys(structured).length ? { structuredAnswer: structured } : {}) };
  }

  // What the person saw, kept with a held answer: the card's question.
  function heldCardOf(card) {
    const question = toText(asObject(card).question).slice(0, 500);
    return question ? { question } : null;
  }

  /**
   * An answer (or dismissal) of this relay's person to a paired relay's card,
   * from the Inbox: sent there now, or held while that relay does not answer
   * (202, delivered in order when it does). `answerId` makes a resend safe.
   */
  async function answerThere(req, res, action) {
    if (refuseRemote(req, res)) return;
    const relay = pairedRelayOf(req.params.relayId);
    if (!relay || !remoteRelayClient) return res.status(404).json({ error: 'No paired relay with that id.', code: REMOTE_RELAY_ERROR_CODES.unknown });
    const openThere = (error) => res.status(409).json({ error, code: PAIRED_ASK_ANSWER_THERE_CODE, openUrl: toText(relay.url) || null });
    const name = toText(relay.name) || relay.id;
    if (!PAIRED_ASKS_ANSWER_OVER_PAIRING) {
      return openThere(`Answer this question on relay "${name}" itself: a paired relay's questions are answered there.`);
    }
    const body = asObject(req.body);
    const id = toText(req.params.id);
    // An item of another kind (a verification there) is answered there.
    if (toText(body.kind) && !PAIRED_ANSWER_KINDS.includes(toText(body.kind))) {
      return openThere(`Answer this on relay "${name}" itself: it is not answered from a paired relay.`);
    }
    const kind = toText(body.kind) || (isRelayAskId(id) ? 'ask' : 'ask_user');
    if (action === 'dismiss' && kind !== 'ask') {
      return res.status(400).json({ error: 'Only an ask is dismissed; answer this card instead.', code: REMOTE_RELAY_ERROR_CODES.invalidInput });
    }
    const givenId = toText(body.answerId);
    if (givenId && (givenId.length > ANSWER_ID_MAX || !/^[A-Za-z0-9_.:-]+$/.test(givenId))) {
      return res.status(400).json({ error: 'answerId is letters, digits and _ . : - only.', code: REMOTE_RELAY_ERROR_CODES.invalidInput });
    }
    const answerId = givenId || newAnswerId();
    const answer = action === 'answer' ? answerFieldsOf(kind, body) : {};
    const canHold = heldAnswers?.isAvailable?.() === true;
    const known = canHold ? heldAnswers.byAnswerId(answerId) : null;
    if (known) {
      if (known.state === 'held') return res.status(202).json({ ok: true, held: true, answerId, heldAnswer: known });
      return res.status(409).json({ error: `This answer is ${known.state} already.`, code: HELD_ANSWER_SETTLED_CODE, heldAnswer: known });
    }
    const hold = () => {
      let heldAnswer;
      try {
        heldAnswer = heldAnswers.hold({ relayId: relay.id, cardKind: kind, cardId: id, action, answer, answerId, card: heldCardOf(body.card) });
      } catch (error) {
        // The same answer id, held by a resend that came first: that one.
        const first = heldAnswers.byAnswerId(answerId);
        if (first?.state === 'held') return res.status(202).json({ ok: true, held: true, answerId, heldAnswer: first });
        throw error;
      }
      return res.status(202).json({ ok: true, held: true, answerId, heldAnswer });
    };
    // Not answering, or answers wait for it already: this one goes after them.
    if (canHold && (relayUnreachable(relay) || heldAnswers.heldCount(relay.id) > 0)) {
      hold();
      if (!relayUnreachable(relay)) void heldAnswers.deliver(relay.id);
      return;
    }
    const sent = await sendPairedAnswer(relay, { id, kind, action, answer, answerId });
    if (canHold && sent.transient) return hold();
    res.status(sent.status).json(sent.body);
  }

  /**
   * An answer (or dismissal) sent to the card's relay now, where its checks
   * run (answerHere): `{ status, body }`, with `transient` when that relay
   * did not answer. The one sender of this Inbox's answers and a bot's.
   */
  async function sendPairedAnswer(relay, { id, kind, action, answer, answerId }) {
    const name = toText(relay.name) || relay.id;
    const openThere = (error) => ({ status: 409, body: { error, code: PAIRED_ASK_ANSWER_THERE_CODE, openUrl: toText(relay.url) || null } });
    try {
      const response = await remoteRelayClient.request(relay, 'POST', RELAY_ASK_REMOTE_PATHS[action], {
        body: { ...answer, id, kind, answerId },
        timeoutMs: ANSWER_REMOTE_TIMEOUT_MS,
      });
      return { status: 200, body: { ...asObject(response), ok: true, answerId } };
    } catch (error) {
      if (isTransientRemoteError(error)) return { ...pairedAnswerFailure(error, relay), transient: true };
      // An OAR there from before answers over the pairing: no route, or the
      // route refused for every paired relay.
      const code = toText(error?.remoteBody?.code);
      if (isMissingRelayAskRoute(error) || (Number(error?.status) === 403 && code === AUTH_ERROR_CODES.peerScope)) {
        return openThere(`Relay "${name}" runs an OAR version that takes no answers from here: answer it there.`);
      }
      // A card only its own relay answers (a Safety check).
      if (code === PAIRED_ASK_ANSWER_THERE_CODE) return openThere(toText(error?.remoteBody?.error) || `Answer this on relay "${name}" itself.`);
      return pairedAnswerFailure(error, relay);
    }
  }

  /**
   * A paired relay's approval card as a bot press reads and answers it
   * (telegram-bot-inbound.mjs). `read` resolves `{ name, reachable, item }`:
   * the card as this Inbox lists it (`?answer=1`), null when it is gone.
   * `answer` sends one of its choices through sendPairedAnswer, so its relay
   * runs the same checks as for an Inbox answer; it is never held: a relay
   * that does not answer (or has held answers waiting) resolves
   * `unreachable`, and the press is tried again; one answered there already
   * resolves `settled`.
   */
  const pairedCards = {
    async read(relayId, cardId) {
      const relay = pairedRelayOf(relayId);
      if (!relay || !remoteRelayClient || !PAIRED_ASKS_ANSWER_OVER_PAIRING) return { name: toText(relayId), reachable: true, item: null };
      const entry = await remoteInbox(relay);
      const item = entry.reachable === false ? null : (entry.items.find((one) => toText(one?.id) === toText(cardId)) || null);
      return { name: entry.name, reachable: entry.reachable !== false, item };
    },
    async answer(relayId, cardId, { answer = '', answerId = '' } = {}) {
      const relay = pairedRelayOf(relayId);
      if (!relay || !remoteRelayClient || !PAIRED_ASKS_ANSWER_OVER_PAIRING) return { status: 404, body: { error: 'No paired relay with that id.', code: REMOTE_RELAY_ERROR_CODES.unknown } };
      const unreachable = { status: 503, unreachable: true, body: { error: `Relay "${toText(relay.name) || relay.id}" is not reachable.`, code: REMOTE_RELAY_ERROR_CODES.offline } };
      if (relayUnreachable(relay) || (heldAnswers?.isAvailable?.() === true && heldAnswers.heldCount(relay.id) > 0)) return unreachable;
      // That relay answers a card by its own kind: read it again, and send
      // only for an approval, with one of its own closed, single choices
      // while it is pending (a settled one lists none).
      const entry = await remoteInbox(relay);
      if (entry.reachable === false) return unreachable;
      const item = entry.items.find((one) => toText(one?.id) === toText(cardId)) || null;
      if (!item) return { status: 404, body: { error: 'That card is no longer listed there.', code: REMOTE_RELAY_ERROR_CODES.notFound } };
      // Settled there already: sent still, so a redelivered press (same
      // answerId) is taken once there and any other one is refused as settled.
      const pending = toText(item.status) === 'pending';
      const options = Array.isArray(item.options) ? item.options.map(toText) : [];
      const closed = toText(item.kind) === 'approval' && toText(item.answerKind) === 'approval' && (!pending || (item.answerable === true && item.allowFreeform === false))
        && item.allowFreeform !== true && item.multiSelect !== true && item.structured !== true && !item.requestSchema;
      if (!closed || (pending && !options.includes(toText(answer)))) return { status: 409, body: { error: 'Only one of an approval card\'s own choices is answered from a bot.', code: PAIRED_ASK_ANSWER_THERE_CODE } };
      const sent = await sendPairedAnswer(relay, { id: toText(cardId), kind: 'approval', action: 'answer', answer: answerFieldsOf('approval', { answer }), answerId: toText(answerId) || newAnswerId() });
      if (sent.transient) return { ...sent, unreachable: true };
      // Answered there already (by its own relay or another Inbox).
      return toText(sent.body?.code) === PAIRED_CARD_ANSWERED_CODE ? { ...sent, settled: true } : sent;
    },
  };

  // POST /api/inbox/held-answers/:id/withdraw — the person takes a held answer back.
  app.post('/api/inbox/held-answers/:id/withdraw', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    if (!heldAnswers?.withdraw) return res.status(503).json({ error: 'Held answers are not available on this relay.', code: REMOTE_RELAY_ERROR_CODES.unsupported });
    const { status, body } = heldAnswers.withdraw(toText(req.params.id));
    res.status(status).json(body);
  });

  // POST /api/inbox/held-answers/:id/told — a browser is about to tell the person of a lost answer.
  app.post('/api/inbox/held-answers/:id/told', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    if (!heldAnswers?.tell) return res.status(503).json({ error: 'Held answers are not available on this relay.', code: REMOTE_RELAY_ERROR_CODES.unsupported });
    const { status, body } = heldAnswers.tell(toText(req.params.id));
    res.status(status).json(body);
  });

  // POST /api/inbox/relays/:relayId/asks/:id/answer — `{ kind, answerId,
  // card, ... }` and the fields of that kind (answerFieldsOf); /dismiss — an ask.
  // An answer that could not be held (the database refused it) is answered
  // with an error, never left without a response.
  const answerRoute = (action) => (req, res) => answerThere(req, res, action).catch((error) => {
    if (res.headersSent) return;
    res.status(500).json({ error: `This answer was not sent and could not be held: ${toText(error?.message || error).slice(0, 200)}`, code: HELD_ANSWER_NOT_HELD_CODE });
  });
  app.post('/api/inbox/relays/:relayId/asks/:id/answer', auth, answerRoute('answer'));
  app.post('/api/inbox/relays/:relayId/asks/:id/dismiss', auth, answerRoute('dismiss'));

  // POST /api/projects/:projectId/verifications/:verificationId/answer —
  // `{ decision: 'verify' | 'reject', note, version }`, by this relay's person
  // only. Already decided or withdrawn: 409 PROJECT_ALREADY_DECIDED.
  app.post('/api/projects/:projectId/verifications/:verificationId/answer', auth, async (req, res) => {
    if (refuseRemote(req, res)) return;
    if (!ownerCard) return res.status(503).json({ error: 'Projects are not available on this relay.', code: REMOTE_RELAY_ERROR_CODES.unsupported });
    const body = asObject(req.body);
    try {
      const out = await ownerOps().run('verification.answer', { kind: 'person' }, req.params.projectId, { verificationId: req.params.verificationId }, body);
      res.status(out.status).json(out.body);
    } catch (error) {
      res.status(500).json({ error: 'The answer failed on this relay; see its server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
      console.warn(`[projects] verification answer failed: ${error?.code || error?.name || 'error'}`);
    }
  });

  // POST /api/projects/:projectId/rule-proposals/:proposalId/answer —
  // `{ decision: 'add' | 'edit' | 'dismiss', text }`, by this relay's person
  // only. Already decided: 409 PROJECT_ALREADY_DECIDED.
  app.post('/api/projects/:projectId/rule-proposals/:proposalId/answer', auth, async (req, res) => {
    if (refuseRemote(req, res)) return;
    if (!ruleCard) return res.status(503).json({ error: 'Projects are not available on this relay.', code: REMOTE_RELAY_ERROR_CODES.unsupported });
    const body = asObject(req.body);
    try {
      const out = await ownerOps().run('rule_proposal.answer', { kind: 'person' }, req.params.projectId, { proposalId: req.params.proposalId }, body);
      res.status(out.status).json(out.body);
    } catch (error) {
      res.status(500).json({ error: 'The answer failed on this relay; see its server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
      console.warn(`[projects] rule proposal answer failed: ${error?.code || error?.name || 'error'}`);
    }
  });

  // POST /api/projects/:projectId/repo-proposals/:proposalId/answer —
  // `{ decision: 'confirm' | 'edit' | 'dismiss', url, branch, current }`, by
  // this relay's person only; `current` is the confirmed line the card showed
  // (null for none). Already decided: 409 PROJECT_ALREADY_DECIDED; the line
  // changed since: 409 PROJECT_CONFLICT.
  app.post('/api/projects/:projectId/repo-proposals/:proposalId/answer', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    if (!repoCard) return res.status(503).json({ error: 'Projects are not available on this relay.', code: REMOTE_RELAY_ERROR_CODES.unsupported });
    const body = asObject(req.body);
    try {
      const out = repoCard.answer({
        projectId: req.params.projectId,
        proposalId: req.params.proposalId,
        decision: body.decision,
        url: body.url,
        branch: body.branch,
        current: body.current,
      });
      res.status(out.status).json(out.body);
    } catch (error) {
      res.status(500).json({ error: 'The answer failed on this relay; see its server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
      console.warn(`[projects] repository proposal answer failed: ${error?.code || error?.name || 'error'}`);
    }
  });

  // POST /api/projects/:projectId/backfills/:backfillId/answer —
  // `{ decision: 'confirm' | 'discard', version }`, by this relay's person
  // only; `version` (required, a positive integer) is the backfill's as the
  // card showed it. None or malformed: 400 PROJECT_INVALID; already
  // answered: 409 PROJECT_ALREADY_DECIDED; grown since: 409 PROJECT_CONFLICT.
  app.post('/api/projects/:projectId/backfills/:backfillId/answer', auth, async (req, res) => {
    if (refuseRemote(req, res)) return;
    if (!backfillCard) return res.status(503).json({ error: 'Projects are not available on this relay.', code: REMOTE_RELAY_ERROR_CODES.unsupported });
    const body = asObject(req.body);
    try {
      const out = await backfillCard.answer({ projectId: req.params.projectId, backfillId: req.params.backfillId, decision: body.decision, version: body.version });
      res.status(out.status).json(out.body);
    } catch (error) {
      res.status(500).json({ error: 'The answer failed on this relay; see its server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
      console.warn(`[projects] backfill answer failed: ${error?.code || error?.name || 'error'}`);
    }
  });

  // POST /api/inbox/project-moves/:moveId/answer — `{ decision: 'accept' |
  // 'refuse', note }`, by this relay's person only. Answered or withdrawn
  // already: 409 PROJECT_MOVE_DECIDED.
  app.post('/api/inbox/project-moves/:moveId/answer', auth, async (req, res) => {
    if (refuseRemote(req, res)) return;
    let mover = null;
    try {
      mover = projects?.move?.() || null;
    } catch {}
    if (!mover?.answerOffer) return res.status(503).json({ error: 'Projects are not available on this relay.', code: REMOTE_RELAY_ERROR_CODES.unsupported });
    const body = asObject(req.body);
    try {
      const out = await mover.answerOffer({ moveId: toText(req.params.moveId), decision: body.decision, note: typeof body.note === 'string' ? body.note : '' });
      res.status(out.status).json(out.body);
    } catch (error) {
      res.status(500).json({ error: 'The answer failed on this relay; see its server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
      console.warn(`[projects] move answer failed: ${error?.code || error?.name || 'error'}`);
    }
  });

  // POST /api/inbox/project-same-name/dismiss — the card of same-name
  // projects on paired relays goes until new pairs are found; by this
  // relay's person only.
  app.post('/api/inbox/project-same-name/dismiss', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    const scan = sameNameScan();
    if (!scan) return res.status(503).json({ error: 'Projects are not available on this relay.', code: REMOTE_RELAY_ERROR_CODES.unsupported });
    try {
      const out = scan.dismiss();
      if (!out?.ok) return res.status(500).json({ error: 'The card was not dismissed; see the server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ error: 'The card was not dismissed; see the server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
      console.warn(`[projects] same-name dismiss failed: ${error?.code || error?.name || 'error'}`);
    }
  });

  // POST /api/inbox/mcp-agent-changes/dismiss — `{ ids: [...] }` or `{ all:
  // true }`: the notices of agent changes to MCP servers go; by this relay's
  // person only.
  app.post('/api/inbox/mcp-agent-changes/dismiss', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    if (!mcpChangeCard?.available()) return res.status(503).json({ error: 'MCP servers are not available on this relay.', code: REMOTE_RELAY_ERROR_CODES.unsupported });
    try {
      const out = mcpChangeCard.dismiss(asObject(req.body));
      if (!out.ok) return res.status(400).json({ error: 'Send { ids: [...] } or { all: true }.', code: REMOTE_RELAY_ERROR_CODES.invalidInput });
      res.json({ ok: true, dismissed: out.dismissed });
    } catch (error) {
      res.status(500).json({ error: 'The notice was not dismissed; see the server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
      console.warn(`[mcp-agents] dismiss failed: ${error?.code || error?.name || 'error'}`);
    }
  });

  // POST /api/projects/:projectId/import/answer — `{ decision: 'confirm' |
  // 'discard' }`, by this relay's person only. Decided already or gone: 409
  // PROJECT_IMPORT_DECIDED.
  app.post('/api/projects/:projectId/import/answer', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    if (!importCard) return res.status(503).json({ error: 'Projects are not available on this relay.', code: REMOTE_RELAY_ERROR_CODES.unsupported });
    try {
      const out = importCard.answer({ projectId: req.params.projectId, decision: asObject(req.body).decision }, {
        renamed: (ids, title, updatedAt) => {
          for (const conversationId of ids) projects.emit?.('conversation_title_updated', { conversationId, title, updatedAt, workspaceYamlPath: null });
        },
      });
      res.status(out.status).json(out.body);
    } catch (error) {
      res.status(500).json({ error: 'The answer failed on this relay; see its server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
      console.warn(`[projects] import answer failed: ${error?.code || error?.name || 'error'}`);
    }
  });

  // ─── Paired relays ─────────────────────────────────────────────────────────

  // POST /api/relay-asks/remote/ask — `{ session, question, options,
  // recommendation, detail, urgency, asker: { conversationId, title, relayName } }`.
  app.post('/api/relay-asks/remote/ask', auth, (req, res) => {
    const body = asObject(req.body);
    const asker = asObject(body.asker);
    const caller = admitPairedRelay(req, res, asker.relayName);
    if (!caller || !available(res)) return;
    try {
      const ask = relayAskService.create({
        conversationId: toText(body.session),
        creator: { relayId: caller.relayId, relayName: caller.name, conversationId: toText(asker.conversationId), conversationTitle: toText(asker.title) },
        question: body.question,
        options: body.options,
        recommendation: body.recommendation,
        detail: body.detail,
        urgency: body.urgency,
      });
      res.json({ ok: true, ask: askForPairedRelay(ask) });
    } catch (error) {
      sendRelayAskError(res, error, 'The ask');
    }
  });

  // POST /api/relay-asks/remote/status — `{ ids }`: the asks this relay's caller asked.
  app.post('/api/relay-asks/remote/status', auth, (req, res) => {
    const caller = admitPairedRelay(req, res);
    if (!caller || !available(res)) return;
    try {
      res.json({ ok: true, asks: relayAskService.statusForRelay({ relayId: caller.relayId, ids: asObject(req.body).ids }) });
    } catch (error) {
      sendRelayAskError(res, error, 'The status');
    }
  });

  // POST /api/relay-asks/remote/withdraw — `{ id }`.
  app.post('/api/relay-asks/remote/withdraw', auth, (req, res) => {
    const caller = admitPairedRelay(req, res);
    if (!caller || !available(res)) return;
    try {
      res.json({ ok: true, ask: askForPairedRelay(relayAskService.withdraw(toText(asObject(req.body).id), { byRelayId: caller.relayId })) });
    } catch (error) {
      sendRelayAskError(res, error, 'The withdrawal');
    }
  });

  /**
   * A card of this relay as an answer from a paired relay finds it:
   * `{ kind, status, at }` (`kind` as PAIRED_ANSWER_PERMISSION names it,
   * from the card itself, never from the request), or null. A move offer is
   * gone once answered: its receipt, if one came over a pairing, says so.
   */
  function cardHere(id) {
    if (isRelayAskId(id)) {
      const ask = relayAskService?.isAvailable?.() ? relayAskService.get(id) : null;
      return ask ? { kind: 'ask', status: toText(ask.status), at: ask.answeredAt || null } : null;
    }
    const row = stmts?.getQuestion?.get?.(id) || null;
    if (row) return { kind: pairedAnswerKindOf(row), status: toText(row.status), at: row.answered_at || null };
    const board = stmts?.getBoard?.get?.(id) || null;
    if (board && board.board_type === 'plan_ready') return { kind: 'plan', status: toText(board.status), at: board.acted_at || null };
    if (projects && moveOffers().some((offer) => offer.id === id)) return { kind: 'project_move', status: 'pending', at: null };
    const receipt = receipts?.ofCard.get(id) || null;
    return receipt ? { kind: receipt.card_kind, status: 'answered', at: receipt.created_at } : null;
  }

  // Who answered a card: the paired relay whose answer came last, else
  // (an ask answered from there before receipts) its stored relay, else this one.
  function answeredByOf(id) {
    const receipt = receipts?.ofCard.get(id) || null;
    if (receipt) {
      let name = '';
      try {
        name = toText((remoteRelayRegistry?.listAll?.() || remoteRelayRegistry?.list?.() || []).find((entry) => toText(entry?.relayId) === receipt.relay_id)?.name);
      } catch {}
      return name || receipt.relay_id;
    }
    if (isRelayAskId(id)) {
      const via = toText(relayAskService?.get?.(id)?.answeredVia);
      if (via) return via;
    }
    return toText(remoteRelayRegistry?.selfName?.()) || 'this relay';
  }

  function alreadyAnswered(id, card) {
    const answeredBy = answeredByOf(id);
    const answeredAt = toText(card?.at) || null;
    return {
      status: 409,
      body: {
        error: `This card was already answered by "${answeredBy}"${answeredAt ? ` at ${answeredAt}` : ''}.`,
        code: PAIRED_CARD_ANSWERED_CODE,
        answeredBy,
        ...(answeredAt ? { answeredAt } : {}),
        cardStatus: toText(card?.status) || 'answered',
      },
    };
  }

  // Runs the answer on the card's own route: `{ status, body }`.
  async function runPairedAnswer(card, id, action, body, pairing) {
    const text = (value) => String(value ?? '').slice(0, ANSWER_TEXT_MAX);
    if (card.kind === 'ask') {
      if (!relayAskService?.isAvailable?.()) return relayAskErrorReply(new RelayAskError('unavailable', 'Questions that don\'t block are not available on this relay right now.'), 'The answer');
      try {
        const ask = action === 'dismiss'
          ? relayAskService.dismiss(id, { via: pairing.relayId })
          : relayAskService.answer(id, { answer: text(body.answer), choice: text(body.choice), via: pairing.relayId });
        return { status: 200, body: { ok: true, ask: askForPairedRelay(ask) } };
      } catch (error) {
        return relayAskErrorReply(error, action === 'dismiss' ? 'The dismissal' : 'The answer');
      }
    }
    if (card.kind === 'plan') {
      if (typeof actOnBoard !== 'function') return { status: 503, body: { error: 'Plan cards are not answered from paired relays here.', code: REMOTE_RELAY_ERROR_CODES.unsupported } };
      const out = actOnBoard({ boardId: id, actionId: toText(body.actionId).slice(0, ANSWER_ID_MAX) });
      return out.status === 200 ? { status: 200, body: { ok: true, actionId: toText(out.body?.board?.selectedAction) || toText(body.actionId) } } : out;
    }
    if (card.kind === 'project_move') {
      const mover = projects?.move?.() || null;
      if (!mover?.answerOffer) return { status: 503, body: { error: 'Projects are not available on this relay.', code: REMOTE_RELAY_ERROR_CODES.unsupported } };
      return mover.answerOffer({ moveId: id, decision: toText(body.decision), note: typeof body.note === 'string' ? text(body.note) : '' });
    }
    if (typeof answerQuestion !== 'function') return { status: 503, body: { error: 'Cards are not answered from paired relays here.', code: REMOTE_RELAY_ERROR_CODES.unsupported } };
    const out = answerQuestion(id, { answer: text(body.answer ?? body.choice), structuredAnswer: body.structuredAnswer }, { ownSession: true });
    return out.status === 200 ? { status: 200, body: { ok: true } } : out;
  }

  // Answer runs under way, by relay and answer id: a resend while the first
  // still runs gets that run's outcome.
  const pairedAnswersRunning = new Map();

  /**
   * POST /api/relay-asks/remote/answer — `{ id, kind, answerId, ... }` (the
   * fields of the card's kind), and /dismiss — `{ id, answerId }`, an ask
   * only: a paired relay's person answers a card of this relay from its
   * Inbox. The card's kind (from the card here) and this relay's permission
   * for that relay (its entry, by its key) decide; the answer is filed under
   * that relay's id from its key, never a name in the body. One answer id is
   * taken once: a resend gets the first outcome back (`replayed`).
   */
  async function answerHere(req, res, action) {
    const body = asObject(req.body);
    const caller = admitPairedRelay(req, res);
    if (!caller) return;
    // An agent's call (its session in the origin) is never an answer: only
    // the person's, from that relay's Inbox.
    if (toText(caller.origin?.conversationId)) {
      return res.status(403).json({ error: 'A card is answered by a person, from an Inbox; an agent does not answer it.', code: AUTH_ERROR_CODES.personRequired });
    }
    const pairing = currentPeerPairing(remoteRelayRegistry, principalOf(req));
    if (!pairing) {
      return res.status(403).json({ error: 'Answers come from a paired relay signed in with the key this relay gave it.', code: REMOTE_RELAY_ERROR_CODES.peerKeyRequired });
    }
    const id = toText(body.id);
    const answerId = toText(body.answerId);
    if (!id || !answerId || answerId.length > ANSWER_ID_MAX) {
      return res.status(400).json({ error: 'An answer needs the card id and an answerId.', code: REMOTE_RELAY_ERROR_CODES.invalidInput });
    }
    const key = `${pairing.relayId}\n${answerId}`;
    if (pairedAnswersRunning.has(key)) {
      const { status, body: out } = await pairedAnswersRunning.get(key);
      return res.status(status).json(status === 200 ? { ...out, replayed: true } : out);
    }
    const run = (async () => {
      const receipt = receipts?.get.get(pairing.relayId, answerId) || null;
      if (receipt) {
        if (receipt.card_id !== id) return { status: 409, body: { error: 'This answerId was used for another card.', code: REMOTE_RELAY_ERROR_CODES.invalidInput } };
        let stored = {};
        try { stored = asObject(JSON.parse(receipt.result_json || '{}')); } catch {}
        return { status: 200, body: { ...stored, replayed: true } };
      }
      const card = cardHere(id);
      if (!card) return { status: 404, body: { error: `No card ${id} on this relay.`, code: REMOTE_RELAY_ERROR_CODES.notFound } };
      if (action === 'dismiss' && card.kind !== 'ask') return { status: 400, body: { error: 'Only an ask is dismissed.', code: REMOTE_RELAY_ERROR_CODES.invalidInput } };
      const permission = normalizeRemoteRelayPermission(pairing.entry?.permission);
      if (!pairedAnswerAllowed(permission, card.kind)) {
        // A Safety check (or another card only its own relay answers).
        if (!PAIRED_ANSWER_PERMISSION[card.kind]) {
          return { status: 403, body: { error: 'This card is answered on its own relay only: open it there.', code: PAIRED_ASK_ANSWER_THERE_CODE, cardKind: card.kind } };
        }
        return {
          status: 403,
          body: {
            error: `This relay lets yours ${permission === 'read' ? 'read only' : `answer with '${permission}'`}; a card of this kind needs '${PAIRED_ANSWER_PERMISSION[card.kind]}'.`,
            code: REMOTE_RELAY_ERROR_CODES.permission,
            cardKind: card.kind,
            needed: PAIRED_ANSWER_PERMISSION[card.kind],
          },
        };
      }
      if (pairedFullUnset(pairing.entry, card.kind)) {
        return {
          status: 403,
          body: {
            error: `"${toText(pairing.entry?.name) || 'Your relay'}" may answer ${card.kind === 'approval' ? 'approvals' : 'Claude Cloud permissions'} only with full set by this relay's owner here.`,
            code: REMOTE_RELAY_ERROR_CODES.permission,
            cardKind: card.kind,
            needed: 'full',
            answerRefusal: PAIRED_ANSWER_FULL_UNSET,
          },
        };
      }
      if (card.status !== 'pending') return alreadyAnswered(id, card);
      let out;
      try {
        out = await runPairedAnswer(card, id, action, body, pairing);
      } catch (error) {
        console.warn(`[relay-asks] answer from a paired relay failed: ${toText(error?.code || error?.name) || 'error'}`);
        return { status: 500, body: { error: 'The answer failed on this relay; see its server log.', code: REMOTE_RELAY_ERROR_CODES.internal } };
      }
      if (out.status !== 200) {
        const after = cardHere(id);
        return after && after.status !== 'pending' ? alreadyAnswered(id, after) : out;
      }
      const after = cardHere(id) || card;
      const result = { ...asObject(out.body), ok: true, id, kind: card.kind, answerId, ...(after.at ? { answeredAt: after.at } : {}) };
      try {
        receipts?.insert.run(pairing.relayId, answerId, card.kind, id, action, JSON.stringify(result), new Date(now()).toISOString());
      } catch (error) {
        console.warn(`[relay-asks] answer receipt not kept: ${toText(error?.code || error?.name) || 'error'}`);
      }
      console.log(`[relay-asks] ${card.kind} ${id.slice(0, 12)} ${action === 'dismiss' ? 'dismissed' : 'answered'} from paired relay ${pairing.relayId.slice(0, 12)}`);
      return { status: 200, body: result };
    })();
    pairedAnswersRunning.set(key, run);
    try {
      const { status, body: out } = await run;
      res.status(status).json(out);
    } finally {
      pairedAnswersRunning.delete(key);
    }
  }

  app.post('/api/relay-asks/remote/answer', auth, (req, res) => { void answerHere(req, res, 'answer'); });
  app.post('/api/relay-asks/remote/dismiss', auth, (req, res) => { void answerHere(req, res, 'dismiss'); });

  // Who pushes a card a turn waits on: question id → the paired
  // relay (its id) that claimed it. In memory: after a restart a
  // card is just claimable again.
  const claims = new Map();

  /**
   * `notice` (and with `you`, `claimed`) for each pending approval and
   * ask_user item, for a caller that can push: this relay's own push
   * decides first, then the first caller to find it missed claims it.
   */
  function addNotices(items, callerRelayId) {
    const pendingIds = new Set();
    const noticed = items.map((item) => {
      if (item.status !== 'pending' || (item.kind !== 'approval' && item.kind !== 'ask_user')) return item;
      pendingIds.add(item.id);
      let own = null;
      try {
        own = typeof questionNotice === 'function' ? questionNotice(item.id) : null;
      } catch {}
      // A bot here sent it: the caller's bots send it no more (only the card's relay does).
      let botSent = false;
      try {
        botSent = typeof botForwarded === 'function' && botForwarded(item.id) === true;
      } catch {}
      const sent = botSent ? { ...item, botSent: true } : item;
      if (own === 'reached') return { ...sent, notice: REMOTE_INBOX_NOTICES.here };
      if (own === 'pending') return { ...sent, notice: REMOTE_INBOX_NOTICES.wait };
      const claim = claims.get(item.id);
      if (!claim) {
        claims.set(item.id, callerRelayId);
        return { ...sent, notice: REMOTE_INBOX_NOTICES.you, claimed: REMOTE_INBOX_CLAIMS.now };
      }
      if (claim === callerRelayId) return { ...sent, notice: REMOTE_INBOX_NOTICES.you, claimed: REMOTE_INBOX_CLAIMS.before };
      return { ...sent, notice: REMOTE_INBOX_NOTICES.other };
    });
    // A card no longer pending needs no claim.
    for (const id of claims.keys()) {
      if (!pendingIds.has(id)) claims.delete(id);
    }
    return noticed;
  }

  // GET /api/relay-asks/remote/inbox — what a paired relay's Inbox shows of
  // this one, each session with its group (a relay before 0.9.32 sends none).
  // `?push=1`: the caller can push, and learns who pushes each card.
  // `?answer=1`: each item says whether the caller answers it from there.
  app.get('/api/relay-asks/remote/inbox', auth, (req, res) => {
    const caller = admitPairedRelay(req, res);
    if (!caller) return;
    const read = {};
    const kinds = toText(req.query?.kinds).split(',').map((kind) => kind.trim()).filter(Boolean);
    // answer=1: this relay's permission for the caller, from its key: what
    // the caller's Inbox answers here ('read' without a current pairing).
    const pairing = toText(req.query?.answer) === '1' ? currentPeerPairing(remoteRelayRegistry, principalOf(req)) : null;
    const answering = toText(req.query?.answer) === '1'
      ? normalizeRemoteRelayPermission(pairing?.entry?.permission ?? 'read')
      : null;
    let items = localInboxItems({ forRemote: true, read, kinds, archived: toText(req.query?.archived) === '1', answering, answeringEntry: pairing?.entry || null });
    // Pending cards that could not be read are not "no card pending": the
    // claims stay, and no card is claimed or offered on this read.
    if (toText(req.query?.push) === '1' && read.pendingCards) items = addNotices(items, caller.relayId);
    res.json({ ok: true, items, pending: pendingOf(items), ...(answering ? { answering: { permission: answering } } : {}) });
  });

  return { localInboxItems, noteAsked: (relayId) => relayAskLinkService?.noteAsked?.(relayId), pairedCards };
}
