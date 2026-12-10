'use strict';

// Questions that don't block (relay_tool `ask`) and the Inbox.
//
// For the browser (this relay's user; a request from another relay's agent,
// or this relay's own through the loopback, is refused):
//
//   GET  /api/relay-asks?conversationId=   the asks a session's card shows
//   GET  /api/inbox                        every pending question here and on
//                                          each paired relay that answers
//   POST /api/inbox/relays/:relayId/asks/:id/answer | /dismiss
//                                          an ask of a paired relay, answered
//                                          from this Inbox (its cards are
//                                          answered there only)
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
//                                          its user answers an ask of this
//                                          relay from its Inbox: asks only;
//                                          an approval or any other card is
//                                          never answered over the pairing
//   GET  /api/relay-asks/remote/inbox      what its Inbox shows of this relay;
//                                          `?push=1`: it can push, and each
//                                          card a turn waits on says who does
//                                          (`notice`); `?kinds=owner_verify,commit_pending`:
//                                          it shows verifications and pending
//                                          commit checks, to open here
//
// Every text of an ask or card is an agent's: it goes out as data, and the
// browser shows it as plain text.

import { REMOTE_INBOX_CLAIMS, REMOTE_INBOX_NOTICES, REMOTE_RELAY_ERROR_CODES, remoteRelayOneWayAdvice, remoteRelayReAddAdvice } from '../../shared/remote-relay-contract.mjs';
import { RELAY_ASK_LIMITS, relayQuestionKind } from '../../shared/relay-asks.mjs';
import { schemaFields } from '../../shared/question-schema.mjs';
import { findOriginRemoteRelay, admitRemoteRelayRequest, readRemoteRelayRequest } from '../services/remote-relay-inbound.mjs';
import { RelayAskError } from '../services/relay-ask-service.mjs';
import { cleanSubscriberRelayId } from '../services/relay-event-service.mjs';
import { RELAY_ASK_REMOTE_PATHS, isMissingRelayAskRoute } from '../services/relay-ask-link-service.mjs';
import { notPerson } from '../services/relay-principal.mjs';
import { AUTH_ERROR_CODES } from '../../shared/relay-route-policy.mjs';
import { OWNER_VERIFY_KIND } from '../services/project-owner-card.mjs';
import { COMMIT_PENDING_KIND } from '../services/project-commit-pending-card.mjs';

// Whether a paired relay's questions can be answered over the pairing (this
// relay's Inbox answering there, a paired relay answering here). Off: a
// question is answered on the relay that holds it, by its person, and the
// Inbox shows a paired relay's questions to open there (agent auth, pending
// owner decision; the recommended option).
export const PAIRED_ASKS_ANSWER_OVER_PAIRING = false;
export const PAIRED_ASK_ANSWER_THERE_CODE = 'ANSWER_ON_THAT_RELAY';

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
// Cards answered in the last day are listed under the divider, at most these.
const INBOX_ANSWERED_CARDS_MAX = 50;
// Plan cards, pending (one per session) and settled in the last day, at most these each.
const INBOX_PLAN_CARDS_MAX = 50;
// Registry states that mean "do not even try" for the Inbox.
const UNREACHABLE_STATES = new Set(['offline', 'unauthorized']);

export function sendRelayAskError(res, error, what) {
  if (error instanceof RelayAskError) {
    const [status, code] = RELAY_ASK_ERROR_STATUS[error.code] || [400, REMOTE_RELAY_ERROR_CODES.invalidInput];
    return res.status(status).json({ error: error.message, code, ...(error.extra && typeof error.extra === 'object' ? error.extra : {}) });
  }
  return res.status(500).json({ error: `${what} failed: ${String(error?.message || error)}`, code: REMOTE_RELAY_ERROR_CODES.internal });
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
 * `forRemote`: for a paired relay's Inbox, where it is shown, never
 * answered: an approval card goes with its header alone, an answered card
 * without its answer, and nothing that routes an answer goes at all.
 */
export function inboxItemOfCard(question, session, { forRemote = false } = {}) {
  const kind = relayQuestionKind(question);
  const context = asObject(question?.context);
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
  if (forRemote && kind === 'approval') {
    return {
      ...base,
      question: '',
      ...(toText(context.variant) ? { variant: toText(context.variant) } : {}),
      ...(toText(context.summary) ? { summary: toText(context.summary) } : {}),
    };
  }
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
  };
}

/**
 * One Inbox item of a plan card (a formatted relay board). A paired
 * relay's Inbox gets its title and status alone, "Open there": a card is
 * never answered over the pairing. `question` repeats the title for one
 * that does not know plan items (0.9.19 shows it as a card's question).
 */
export function inboxItemOfPlanBoard(board, session, { forRemote = false } = {}) {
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
  if (forRemote) return { ...base, question: title };
  return {
    ...base,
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
    // Origin binding: `() => items`, this relay's own notices of refused
    // claims (one per paired relay); never shown to a paired relay.
    relayNotices = null,
    // This relay's projects (project-tool.mjs createProjectParts): the
    // verifications waiting on its person.
    projects = null,
    now = () => Date.now(),
  } = deps;
  const ownerCard = projects?.ownerCard?.({ sessionOf: (id) => sessionOf(id), relayName: () => remoteRelayRegistry?.selfName?.() }) || null;
  const importCard = projects?.importCard?.() || null;
  const pendingCard = projects?.commitPendingCard?.() || null;
  const ruleCard = projects?.ruleCard?.({ sessionOf: (id) => sessionOf(id) }) || null;
  const repoCard = projects?.repoCard?.({ sessionOf: (id) => sessionOf(id) }) || null;
  // Projects paired relays move here, until this relay's person answers.
  const moveOffers = () => {
    try {
      return projects.move().offerItems() || [];
    } catch {
      return [];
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

  // An ask of this relay is answered by this relay's person, here; another
  // relay never answers or dismisses it (agent auth §2.2).
  function refusePairedAnswer(res) {
    if (PAIRED_ASKS_ANSWER_OVER_PAIRING) return false;
    res.status(403).json({
      error: 'Questions of this relay are answered on this relay, by its user; open it there.',
      code: AUTH_ERROR_CODES.peerScope,
    });
    return true;
  }

  /**
   * The paired relay a request comes from: `{ relayId, name }`, or null after
   * answering. `name` is what this relay calls it, else the name it gives
   * itself in `claimedName` (a pairing one way round knows no name here).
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
    return { relayId, name: toText(paired?.name) || claimed || toText(request.origin?.relayName) || relayId };
  }

  /**
   * What an Inbox shows of this relay: its asks, the cards turns wait on,
   * and the verifications and pending commit checks waiting on its person
   * (for a paired relay only when it asks for their `kinds`: an older one
   * would show them as answerable).
   * `read`, when given, learns whether the pending cards could be read
   * (`read.pendingCards`): a failed read lists none, which is not "none pending".
   */
  function localInboxItems({ forRemote = false, read = null, kinds = [] } = {}) {
    const groupOf = groupLookup();
    const items = (relayAskService?.isAvailable?.() ? relayAskService.listHere() : [])
      .map((ask) => inboxItemOfAsk({ ...ask, session: { ...ask.session, group: groupOf(ask.session?.id) } }));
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
      items.push(inboxItemOfCard(question, sessionOf(question.conversationId, groupOf), { forRemote }));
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
        items.push(inboxItemOfPlanBoard(board, sessionOf(board.conversationId, groupOf), { forRemote }));
      }
    }
    if (ownerCard && (!forRemote || kinds.includes(OWNER_VERIFY_KIND))) items.push(...ownerCard.items({ forRemote }));
    if (pendingCard && (!forRemote || kinds.includes(COMMIT_PENDING_KIND))) items.push(...pendingCard.items({ forRemote }));
    if (importCard && !forRemote) items.push(...importCard.items());
    if (ruleCard && !forRemote) items.push(...ruleCard.items());
    if (repoCard && !forRemote) items.push(...repoCard.items());
    if (projects && !forRemote) items.push(...moveOffers());
    return items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  }

  function pendingOf(items) {
    return items.filter((item) => item.status === 'pending').length;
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

  async function remoteInbox(relay) {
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
      const response = await remoteRelayClient.request(relay, 'GET', `${RELAY_ASK_REMOTE_PATHS.inbox}?kinds=${OWNER_VERIFY_KIND},${COMMIT_PENDING_KIND}`, { timeoutMs: INBOX_REMOTE_TIMEOUT_MS });
      const items = (Array.isArray(response?.items) ? response.items : []).slice(0, RELAY_ASK_LIMITS.listMax);
      return { ...entry, reachable: true, items };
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
  app.get('/api/inbox', auth, async (req, res) => {
    if (refuseRemote(req, res)) return;
    const own = localInboxItems();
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
    const remote = await Promise.all(paired.map(remoteInbox));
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

  async function answerThere(req, res, action) {
    if (refuseRemote(req, res)) return;
    const relay = pairedRelayOf(req.params.relayId);
    if (!relay || !remoteRelayClient) return res.status(404).json({ error: 'No paired relay with that id.', code: REMOTE_RELAY_ERROR_CODES.unknown });
    // A paired relay's questions are answered there, by its person: the
    // pairing no longer carries answers (see PAIRED_ASKS_ANSWER_OVER_PAIRING).
    if (!PAIRED_ASKS_ANSWER_OVER_PAIRING) {
      return res.status(409).json({
        error: `Answer this question on relay "${toText(relay.name) || relay.id}" itself: a paired relay's questions are answered there.`,
        code: PAIRED_ASK_ANSWER_THERE_CODE,
        openUrl: toText(relay.url) || null,
      });
    }
    const body = asObject(req.body);
    try {
      const response = await remoteRelayClient.request(relay, 'POST', RELAY_ASK_REMOTE_PATHS[action], {
        body: {
          id: toText(req.params.id),
          ...(action === 'answer' ? { answer: String(body.answer ?? ''), choice: String(body.choice ?? '') } : {}),
          // Shown there as where the answer came from, when it has no name for this relay.
          via: toText(remoteRelayRegistry?.selfName?.()),
        },
      });
      res.json({ ok: true, ask: asObject(response?.ask) });
    } catch (error) {
      const failed = pairedAnswerFailure(error, relay);
      res.status(failed.status).json(failed.body);
    }
  }

  // POST /api/inbox/relays/:relayId/asks/:id/answer — `{ answer, choice }`.
  app.post('/api/inbox/relays/:relayId/asks/:id/answer', auth, (req, res) => { void answerThere(req, res, 'answer'); });
  app.post('/api/inbox/relays/:relayId/asks/:id/dismiss', auth, (req, res) => { void answerThere(req, res, 'dismiss'); });

  // POST /api/projects/:projectId/verifications/:verificationId/answer —
  // `{ decision: 'verify' | 'reject', note, version }`, by this relay's person
  // only. Already decided or withdrawn: 409 PROJECT_ALREADY_DECIDED.
  app.post('/api/projects/:projectId/verifications/:verificationId/answer', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    if (!ownerCard) return res.status(503).json({ error: 'Projects are not available on this relay.', code: REMOTE_RELAY_ERROR_CODES.unsupported });
    const body = asObject(req.body);
    try {
      const out = ownerCard.answer({ projectId: req.params.projectId, verificationId: req.params.verificationId, decision: body.decision, note: body.note, version: body.version });
      res.status(out.status).json(out.body);
    } catch (error) {
      res.status(500).json({ error: 'The answer failed on this relay; see its server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
      console.warn(`[projects] verification answer failed: ${error?.code || error?.name || 'error'}`);
    }
  });

  // POST /api/projects/:projectId/rule-proposals/:proposalId/answer —
  // `{ decision: 'add' | 'edit' | 'dismiss', text }`, by this relay's person
  // only. Already decided: 409 PROJECT_ALREADY_DECIDED.
  app.post('/api/projects/:projectId/rule-proposals/:proposalId/answer', auth, (req, res) => {
    if (refuseRemote(req, res)) return;
    if (!ruleCard) return res.status(503).json({ error: 'Projects are not available on this relay.', code: REMOTE_RELAY_ERROR_CODES.unsupported });
    const body = asObject(req.body);
    try {
      const out = ruleCard.answer({ projectId: req.params.projectId, proposalId: req.params.proposalId, decision: body.decision, text: body.text });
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

  // POST /api/relay-asks/remote/answer — `{ id, answer, choice }`, and
  // /dismiss — `{ id }`: an ask of this relay, answered from a paired
  // relay's Inbox. Only asks: an id of any other card is not found here.
  app.post('/api/relay-asks/remote/answer', auth, (req, res) => {
    if (refusePairedAnswer(res)) return;
    const body = asObject(req.body);
    const caller = admitPairedRelay(req, res, body.via);
    if (!caller || !available(res)) return;
    try {
      res.json({ ok: true, ask: askForPairedRelay(relayAskService.answer(toText(body.id), { answer: String(body.answer ?? ''), choice: String(body.choice ?? ''), via: caller.name })) });
    } catch (error) {
      sendRelayAskError(res, error, 'The answer');
    }
  });

  app.post('/api/relay-asks/remote/dismiss', auth, (req, res) => {
    if (refusePairedAnswer(res)) return;
    const body = asObject(req.body);
    const caller = admitPairedRelay(req, res, body.via);
    if (!caller || !available(res)) return;
    try {
      res.json({ ok: true, ask: askForPairedRelay(relayAskService.dismiss(toText(body.id), { via: caller.name })) });
    } catch (error) {
      sendRelayAskError(res, error, 'The dismissal');
    }
  });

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
      if (own === 'reached') return { ...item, notice: REMOTE_INBOX_NOTICES.here };
      if (own === 'pending') return { ...item, notice: REMOTE_INBOX_NOTICES.wait };
      const claim = claims.get(item.id);
      if (!claim) {
        claims.set(item.id, callerRelayId);
        return { ...item, notice: REMOTE_INBOX_NOTICES.you, claimed: REMOTE_INBOX_CLAIMS.now };
      }
      if (claim === callerRelayId) return { ...item, notice: REMOTE_INBOX_NOTICES.you, claimed: REMOTE_INBOX_CLAIMS.before };
      return { ...item, notice: REMOTE_INBOX_NOTICES.other };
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
  app.get('/api/relay-asks/remote/inbox', auth, (req, res) => {
    const caller = admitPairedRelay(req, res);
    if (!caller) return;
    const read = {};
    const kinds = toText(req.query?.kinds).split(',').map((kind) => kind.trim()).filter(Boolean);
    let items = localInboxItems({ forRemote: true, read, kinds });
    // Pending cards that could not be read are not "no card pending": the
    // claims stay, and no card is claimed or offered on this read.
    if (toText(req.query?.push) === '1' && read.pendingCards) items = addNotices(items, caller.relayId);
    res.json({ ok: true, items, pending: pendingOf(items) });
  });

  return { localInboxItems, noteAsked: (relayId) => relayAskLinkService?.noteAsked?.(relayId) };
}
