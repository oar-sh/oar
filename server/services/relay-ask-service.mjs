'use strict';

/**
 * Questions that don't block: relay_tool's `ask` (shared/relay-asks.mjs).
 * An agent asks the owner something and goes on working; the question shows
 * as a card in its session and in the Inbox, and when the owner answers or
 * dismisses it the relay tells the session the ask is in and the
 * conversation that asked (a lead asking for its implementer) with a relay
 * event, question_answered (relay-event-service.mjs noteQuestionAnswered).
 *
 * Kept in `relay_asks` (migrations/0023-relay-asks.mjs), never in
 * `relay_questions`: those cards belong to a turn that waits on them, and the
 * queue, the stall check and the expiry treat them so.
 *
 * Across paired relays an ask lives where its session lives:
 *
 * - Asked here by a paired relay's agent (`creator`): stored like any, with
 *   that relay's id and conversation; that relay looks for the outcome
 *   (statusForRelay) and tells its own conversation. The session here is
 *   told by this relay.
 * - Asked by this relay's agent about a session on a paired relay: stored
 *   there; here a mirror row (`relay_id` = the pairing's registry id,
 *   `remote_id` = its id there) that the link (relay-ask-link-service.mjs)
 *   brings up to date until it is closed, then the conversation that asked
 *   is told (applyRemoteStatus).
 *
 * A pending ask ends when its session is deleted (cancelled, nobody told)
 * and moves with a compaction. An archive keeps it pending unless the person
 * chose to withdraw the session's cards (noteConversationArchived): the Inbox
 * leaves it out and the badge does not count it, until the Inbox is asked for
 * archived sessions' cards (listHere `archived`); it can still be answered,
 * and the answer reaches whoever asked if that one is live. Closed asks are
 * kept a week; a pending one is never pruned.
 *
 * The relay asks too: the loop guard's card for a held schedule firing
 * (createLoopGuardCard). It has no asker (`created_by` NULL, so no agent may
 * withdraw it) and `creator_json` `{ system: 'loop_guard', scheduleId }`,
 * which never reads as a paired relay's creator. Its answer or dismissal goes
 * to `onSystemAnswer` as well; the relay withdraws it once no firing is held.
 */

import { randomBytes } from 'node:crypto';

import {
  RELAY_ASK_CLOSED_STATUSES,
  RELAY_ASK_ID_PREFIX,
  RELAY_ASK_KIND,
  RELAY_ASK_LIMITS,
  RELAY_ASK_SOCKET_EVENT,
  normalizeRelayAskAnswer,
  normalizeRelayAskInput,
} from '../../shared/relay-asks.mjs';
import { relayAsksTableProblem } from '../migrations/0023-relay-asks.mjs';

const LOG_PREFIX = '[relay-asks]';
const SELF = 'self';
const PRUNE_INTERVAL_MS = 60 * 60_000;
const LOOP_GUARD_SYSTEM = 'loop_guard';
// A pipeline run's owner card (pipeline-engine.mjs PIPELINE_CARD_SYSTEM), and
// an owner_gate step's card (PIPELINE_GATE_SYSTEM): both the run's to answer.
const PIPELINE_SYSTEM = 'pipeline_hold';
const PIPELINE_GATE_SYSTEM = 'pipeline_gate';
// The owner's Allow of a pipeline's maintainer (pipeline-maintainer.mjs): the pipeline's to answer.
const PIPELINE_MAINTAINER_SYSTEM = 'pipeline_maintainer';
// A stalled step's card (pipeline-engine.mjs PIPELINE_STALL_SYSTEM): the run's to answer; it does not hold the run.
const PIPELINE_STALL_SYSTEM = 'pipeline_stall';
// An agent's save turned a pipeline's "Agents may run" off (pipeline-service.mjs
// PIPELINE_ACCESS_CARD_SYSTEM): the pipeline's to answer; `ref` names its rev.
const PIPELINE_ACCESS_SYSTEM = 'pipeline_access';
const PIPELINE_SYSTEMS = new Set([PIPELINE_SYSTEM, PIPELINE_GATE_SYSTEM, PIPELINE_MAINTAINER_SYSTEM, PIPELINE_STALL_SYSTEM, PIPELINE_ACCESS_SYSTEM]);
const SYSTEMS = new Set([LOOP_GUARD_SYSTEM, ...PIPELINE_SYSTEMS]);

function toText(value) {
  return String(value ?? '').trim();
}

function shortId(value) {
  return toText(value).slice(0, 8);
}

function parseJson(value, fallback) {
  try {
    const parsed = JSON.parse(String(value ?? ''));
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function clip(value, max) {
  return toText(value).replace(/[\r\n]+/g, ' ').slice(0, max);
}

export class RelayAskError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

/** A paired relay's asker as stored: capped one-line texts, nothing else. */
export function normalizeRelayAskCreator(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const creator = {
    relayId: clip(raw.relayId, 100),
    relayName: clip(raw.relayName, 60),
    conversationId: clip(raw.conversationId, 200),
    conversationTitle: clip(raw.conversationTitle, 200),
  };
  return creator.relayId ? creator : null;
}

/** 'loop_guard', 'pipeline_hold', 'pipeline_gate', 'pipeline_maintainer', 'pipeline_stall' or 'pipeline_access' for the relay's own card (no asker, the system marker), else null. */
function systemOf(row) {
  if (!row || toText(row.created_by)) return null;
  const raw = parseJson(row.creator_json, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || toText(raw.relayId)) return null;
  return SYSTEMS.has(raw.system) ? raw.system : null;
}

/** The pipeline a 'pipeline_access' card is about: { id, key, rev, baseRev?, scriptId?, scriptName?, scriptRev? }, else null. */
function accessRefOf(row) {
  const raw = parseJson(row?.creator_json, null);
  if (!raw || typeof raw !== 'object' || raw.system !== PIPELINE_ACCESS_SYSTEM || !toText(raw.pipelineId)) return null;
  const ref = raw.ref && typeof raw.ref === 'object' && !Array.isArray(raw.ref) ? raw.ref : {};
  const rev = Number(ref.rev);
  const scriptRev = Number(ref.scriptRev);
  const baseRev = Number(ref.baseRev);
  return {
    id: toText(raw.pipelineId),
    key: toText(ref.key) || null,
    rev: Number.isInteger(rev) && rev > 0 ? rev : null,
    // The rev before the agents' saves: Show diff compares against it.
    ...(Number.isInteger(baseRev) && baseRev > 0 && baseRev < rev ? { baseRev } : {}),
    ...(toText(ref.scriptId) ? { scriptId: toText(ref.scriptId), scriptName: toText(ref.scriptName) || null, scriptRev: Number.isInteger(scriptRev) && scriptRev > 0 ? scriptRev : null } : {}),
  };
}

export function createRelayAskService({
  db,
  emit = () => {},
  // relay-event-service.mjs: question_asked for watchers, question_answered
  // for the askers.
  relayEvents = null,
  // push-dispatch-service.mjs notifyAsk, for every new card here with its
  // urgency: the web push takes urgency "now" only, the bots may take all.
  notifyAsk = () => {},
  // The relay's own cards (the loop guard's): called with the ask once the
  // person answered or dismissed it.
  onSystemAnswer = () => {},
  // A pipeline card cancelled with its session (archive with withdraw,
  // delete): called with the ask, so the run raises it elsewhere.
  onSystemClosed = () => {},
  // An agent's card here, once the person answered or dismissed it (a plan
  // stub's slice takes the answer, project-service.mjs answerStub).
  onAnswered = () => {},
  // A paired relay's name by its relay id: an answer from a paired relay's
  // Inbox stores that relay's id (its key's), and is shown by its name.
  relayNameOf = () => null,
  // An agent's card about to be answered: `{ code, message, ... }` refuses
  // the answer and the card stays open (a plan stub on an archived or moving
  // project, project-service.mjs stubAnswerBlock), null lets it through. Not
  // asked for a dismissal.
  checkAnswer = () => null,
  now = () => Date.now(),
  newId = () => `${RELAY_ASK_ID_PREFIX}${randomBytes(6).toString('hex')}`,
  logger = console,
} = {}) {
  if (!db) throw new Error('db is required');

  const problem = (() => {
    try {
      return relayAsksTableProblem(db);
    } catch (error) {
      return toText(error?.message || error) || 'unreadable';
    }
  })();
  const available = !problem;
  // The turn an ask was made in (migration 0037); without the column asks
  // still work and store none.
  const hasQueueId = available && (() => {
    try {
      return db.prepare(`PRAGMA table_info(relay_asks)`).all().some((column) => column.name === 'queue_id');
    } catch {
      return false;
    }
  })();

  const sql = available ? {
    insert: db.prepare(`
      INSERT INTO relay_asks
        (id, relay_id, remote_id, conversation_id, conversation_title, created_by, creator_json,
         question, options_json, recommendation, detail, urgency, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    `),
    insertWithQueue: hasQueueId ? db.prepare(`
      INSERT INTO relay_asks
        (id, relay_id, remote_id, conversation_id, conversation_title, created_by, creator_json,
         question, options_json, recommendation, detail, urgency, status, created_at, updated_at, queue_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
    `) : null,
    get: db.prepare(`SELECT * FROM relay_asks WHERE id = ?`),
    getMirror: db.prepare(`SELECT * FROM relay_asks WHERE relay_id = ? AND remote_id = ?`),
    // The Inbox: this relay's asks, pending and closed since, in sessions
    // that are not archived.
    listHere: db.prepare(`
      SELECT a.* FROM relay_asks a LEFT JOIN conversations c ON c.id = a.conversation_id
      WHERE a.relay_id = 'self' AND COALESCE(c.archived, 0) <> 1
        AND (a.status = 'pending' OR (a.status IN ('answered', 'dismissed') AND a.answered_at >= ?))
      ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?
    `),
    // The Inbox asked for archived sessions' cards: theirs, pending, closed
    // since, and those the archive cancelled (kept until the prune).
    listArchivedHere: db.prepare(`
      SELECT a.* FROM relay_asks a JOIN conversations c ON c.id = a.conversation_id
      WHERE a.relay_id = 'self' AND c.archived = 1 AND COALESCE(c.status, '') <> 'deleted'
        AND (a.status IN ('pending', 'cancelled') OR (a.status IN ('answered', 'dismissed') AND a.answered_at >= ?))
      ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?
    `),
    // list_questions: the asks in a session or asked by it, mirrors included.
    listOf: db.prepare(`
      SELECT * FROM relay_asks
      WHERE (conversation_id = ? OR created_by = ?)
        AND (status = 'pending' OR (status <> 'pending' AND updated_at >= ?))
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    `),
    // A session's own cards: the asks in it kept here, none it only asked
    // elsewhere and no mirrors.
    listIn: db.prepare(`
      SELECT * FROM relay_asks
      WHERE conversation_id = ? AND relay_id = 'self'
        AND (status = 'pending' OR (status <> 'pending' AND updated_at >= ?))
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    `),
    // What carryIn and carryBy are about to move.
    listCarryIn: db.prepare(`SELECT id FROM relay_asks WHERE relay_id = 'self' AND conversation_id = ? AND status = 'pending'`),
    listCarryBy: db.prepare(`SELECT id FROM relay_asks WHERE created_by = ? AND status = 'pending'`),
    // The badge: an archived session's cards do not count.
    countPendingHere: db.prepare(`
      SELECT COUNT(*) AS n FROM relay_asks a LEFT JOIN conversations c ON c.id = a.conversation_id
      WHERE a.relay_id = 'self' AND a.status = 'pending' AND COALESCE(c.archived, 0) <> 1
    `),
    countPendingIn: db.prepare(`SELECT COUNT(*) AS n FROM relay_asks WHERE relay_id = 'self' AND conversation_id = ? AND status = 'pending'`),
    countPendingBy: db.prepare(`SELECT COUNT(*) AS n FROM relay_asks WHERE created_by = ? AND status = 'pending'`),
    // The relay's own cards in a conversation (filtered again on the parsed marker).
    listPendingSystemIn: db.prepare(`
      SELECT * FROM relay_asks WHERE relay_id = 'self' AND conversation_id = ? AND status = 'pending'
        AND created_by IS NULL AND creator_json LIKE '%"system"%'
    `),
    close: db.prepare(`
      UPDATE relay_asks SET status = ?, answer = ?, choice = ?, answered_at = ?, answered_via = ?, updated_at = ?
      WHERE id = ? AND status = 'pending'
    `),
    markNotified: db.prepare(`UPDATE relay_asks SET notified_at = ? WHERE id = ?`),
    listPendingIn: db.prepare(`SELECT * FROM relay_asks WHERE relay_id = 'self' AND conversation_id = ? AND status = 'pending'`),
    cancelIn: db.prepare(`
      UPDATE relay_asks SET status = 'cancelled', updated_at = ? WHERE relay_id = 'self' AND conversation_id = ? AND status = 'pending'
    `),
    cancelMirrorsBy: db.prepare(`
      UPDATE relay_asks SET status = 'cancelled', updated_at = ? WHERE relay_id <> 'self' AND created_by = ? AND status = 'pending'
    `),
    carryIn: db.prepare(`UPDATE relay_asks SET conversation_id = ? WHERE relay_id = 'self' AND conversation_id = ? AND status = 'pending'`),
    carryBy: db.prepare(`UPDATE relay_asks SET created_by = ? WHERE created_by = ? AND status = 'pending'`),
    // Mirrors: the paired relays with asks of this relay's agents still open there.
    listMirrorRelays: db.prepare(`SELECT DISTINCT relay_id FROM relay_asks WHERE relay_id <> 'self' AND status = 'pending'`),
    listPendingMirrors: db.prepare(`SELECT * FROM relay_asks WHERE relay_id = ? AND status = 'pending' ORDER BY created_at ASC LIMIT ?`),
    // Mirrors of a removed pairing: nobody answers them any more.
    cancelMirrorsOf: db.prepare(`UPDATE relay_asks SET status = 'cancelled', updated_at = ? WHERE relay_id = ? AND status = 'pending'`),
    pruneClosed: db.prepare(`DELETE FROM relay_asks WHERE status <> 'pending' AND updated_at < ?`),
    getConversation: db.prepare(`SELECT id, title, archived, status, origin_json FROM conversations WHERE id = ?`),
  } : null;

  let lastPruneAt = 0;

  function isoNow() {
    return new Date(now()).toISOString();
  }

  function log(line) {
    try { logger?.log?.(`${LOG_PREFIX} ${line}`); } catch {}
  }

  function warn(line) {
    try { logger?.warn?.(`${LOG_PREFIX} ${line}`); } catch {}
  }

  function requireAvailable() {
    if (!available) {
      throw new RelayAskError('unavailable', 'Questions that don\'t block are not available on this relay right now (see its server log).');
    }
  }

  function conversation(id) {
    const key = toText(id);
    if (!key) return null;
    try {
      return sql.getConversation.get(key) || null;
    } catch {
      return null;
    }
  }

  function isLive(row) {
    return !!row && Number(row.archived || 0) !== 1 && toText(row.status) !== 'deleted';
  }

  // `answered_via` as shown: a paired relay's name for its relay id, else as
  // stored (a name, before answers carried the key's relay id).
  function viaName(value) {
    const via = toText(value);
    let name = '';
    try {
      name = toText(relayNameOf(via));
    } catch {}
    return clip(name || via, 60);
  }

  /** An ask as agents, the session's card and the Inbox see it. */
  function shape(row) {
    if (!row) return null;
    const mirror = toText(row.relay_id) !== SELF;
    const session = mirror ? null : conversation(row.conversation_id);
    const creator = normalizeRelayAskCreator(parseJson(row.creator_json, null));
    const asker = conversation(row.created_by);
    const options = parseJson(row.options_json, []);
    const closed = toText(row.status) !== 'pending';
    const system = mirror ? null : systemOf(row);
    const pipeline = system === PIPELINE_ACCESS_SYSTEM ? accessRefOf(row) : null;
    return {
      id: mirror ? toText(row.remote_id) : row.id,
      kind: RELAY_ASK_KIND,
      // The relay's own card, not an agent's question.
      ...(system ? { system } : {}),
      // The pipeline (and rev) a switch-off card is about: the Inbox's Show diff opens it.
      ...(pipeline ? { pipeline } : {}),
      ...(mirror ? { relayId: row.relay_id } : {}),
      session: {
        id: row.conversation_id,
        title: (mirror ? toText(row.conversation_title) : toText(session?.title)) || null,
        // Who started the session: the owner, or an agent (the Inbox's filter).
        ...(mirror ? {} : { startedBy: toText(session?.origin_json) ? 'agent' : 'owner' }),
        // Its session is archived: the Inbox shows it only when asked to.
        ...(!mirror && Number(session?.archived || 0) === 1 ? { archived: true } : {}),
      },
      // The card views of relay questions read these names.
      conversationId: row.conversation_id,
      prompt: row.question,
      choices: Array.isArray(options) ? options : [],
      question: row.question,
      options: Array.isArray(options) ? options : [],
      recommendation: toText(row.recommendation) || null,
      detail: String(row.detail || '') || null,
      urgency: row.urgency === 'now' ? 'now' : 'normal',
      status: row.status,
      ...(row.status === 'answered' ? { answer: row.answer || '', choice: toText(row.choice) || null } : {}),
      ...(closed && row.answered_at ? { answeredAt: row.answered_at } : {}),
      ...(closed && toText(row.answered_via) ? { answeredVia: viaName(row.answered_via) } : {}),
      // Who asked: a conversation here, or a paired relay's agent.
      askedBy: creator
        ? { relay: creator.relayName || null, conversationId: creator.conversationId || null, title: creator.conversationTitle || null }
        : (toText(row.created_by) ? { conversationId: row.created_by, title: toText(asker?.title) || null } : null),
      onBehalf: creator ? true : (!!toText(row.created_by) && row.created_by !== row.conversation_id),
      // The queue row of the turn that asked (null: on behalf, a paired
      // relay's agent, or older); a mirror has none.
      ...(mirror ? {} : { queueId: row.queue_id || null }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function pendingCount() {
    if (!available) return 0;
    try {
      return Number(sql.countPendingHere.get()?.n || 0);
    } catch {
      return 0;
    }
  }

  function changed(row) {
    try { emit(RELAY_ASK_SOCKET_EVENT, { ask: shape(row), pending: pendingCount() }); } catch {}
  }

  function prune() {
    if (!available || now() - lastPruneAt < PRUNE_INTERVAL_MS) return;
    lastPruneAt = now();
    try {
      sql.pruneClosed.run(new Date(now() - RELAY_ASK_LIMITS.closedKeepMs).toISOString());
    } catch (error) {
      warn(`prune failed: ${toText(error?.message || error).slice(0, 200)}`);
    }
  }

  /**
   * Stores an ask about `conversationId` (a session of this relay). The asker
   * is `createdBy` (a conversation here: the same one, or a lead asking for
   * another) or `creator` (a paired relay's agent). `queueId`: the queue row
   * of the turn that asked, when it ran in this session. Returns the ask.
   */
  function create({ conversationId, createdBy = null, creator = null, queueId = null, ...input } = {}) {
    requireAvailable();
    const session = conversation(conversationId);
    if (!isLive(session)) {
      throw new RelayAskError('notFound', `No live session ${toText(conversationId)} on this relay; use an id from list_sessions.`, { session: toText(conversationId) });
    }
    const checked = normalizeRelayAskInput(input);
    if (!checked.ok) throw new RelayAskError('invalid', checked.error);
    const asker = toText(createdBy) || null;
    const remoteCreator = asker ? null : normalizeRelayAskCreator(creator);
    const limit = RELAY_ASK_LIMITS.pendingPerConversation;
    if (asker && Number(sql.countPendingBy.get(asker)?.n || 0) >= limit) {
      throw new RelayAskError('limit', `This conversation already has ${limit} questions pending; withdraw one (list_questions shows them) or wait for an answer.`);
    }
    if (Number(sql.countPendingIn.get(session.id)?.n || 0) >= limit) {
      throw new RelayAskError('limit', `Session ${session.id} already has ${limit} questions pending for the user; wait for an answer.`);
    }
    const { question, options, recommendation, detail, urgency } = checked.value;
    const id = newId();
    const at = isoNow();
    const values = [
      id,
      SELF,
      null,
      session.id,
      null,
      asker,
      remoteCreator ? JSON.stringify(remoteCreator) : null,
      question,
      options.length ? JSON.stringify(options) : null,
      recommendation || null,
      detail || null,
      urgency,
      at,
      at,
    ];
    if (sql.insertWithQueue) sql.insertWithQueue.run(...values, clip(queueId, 200) || null);
    else sql.insert.run(...values);
    const row = sql.get.get(id);
    const ask = shape(row);
    log(`${id} in ${shortId(session.id)} by ${remoteCreator ? `relay ${shortId(remoteCreator.relayId)}` : shortId(asker)}${urgency === 'now' ? ' (now)' : ''}`);
    changed(row);
    try { relayEvents?.noteQuestion?.({ id, conversationId: session.id, prompt: question, choices: options, kind: RELAY_ASK_KIND }); } catch {}
    try { void notifyAsk({ id, conversationId: session.id, prompt: question, choices: options, urgency }); } catch {}
    prune();
    return ask;
  }

  /**
   * The loop guard's card for a held firing, in the conversation that set
   * the schedule: the relay's own words and options, urgency "now", pushed
   * even while a device is active.
   */
  function createLoopGuardCard({ conversationId, scheduleId = null, question, options = [] } = {}) {
    requireAvailable();
    const session = conversation(conversationId);
    if (!isLive(session)) throw new RelayAskError('notFound', `No live session ${toText(conversationId)} on this relay.`);
    const checked = normalizeRelayAskInput({ question, options, urgency: 'now' });
    if (!checked.ok) throw new RelayAskError('invalid', checked.error);
    const id = newId();
    const at = isoNow();
    const values = [
      id, SELF, null, session.id, null, null,
      JSON.stringify({ system: LOOP_GUARD_SYSTEM, scheduleId: clip(scheduleId, 200) || null }),
      checked.value.question, JSON.stringify(checked.value.options), null, null, 'now', at, at,
    ];
    if (sql.insertWithQueue) sql.insertWithQueue.run(...values, null);
    else sql.insert.run(...values);
    const row = sql.get.get(id);
    log(`${id} in ${shortId(session.id)} by the loop guard`);
    changed(row);
    try { relayEvents?.noteQuestion?.({ id, conversationId: session.id, prompt: checked.value.question, choices: checked.value.options, kind: RELAY_ASK_KIND }); } catch {}
    try {
      void notifyAsk({ id, conversationId: session.id, prompt: checked.value.question, choices: checked.value.options, urgency: 'now', context: { variant: LOOP_GUARD_SYSTEM } });
    } catch {}
    return shape(row);
  }

  /**
   * A pipeline run's owner card (a hold), in `conversationId`: the relay's
   * own card like the loop guard's, `creator_json` { system, runId, stepId }
   * (system 'pipeline_gate' for an owner_gate step's card,
   * 'pipeline_maintainer' for the Allow of a pipeline's maintainer, with
   * `pipelineId` and no run, 'pipeline_stall' for a stalled step's card,
   * 'pipeline_access' for an agent save's switch-off of "Agents may run",
   * with `pipelineId` and `ref` { key, rev, scriptId?, scriptName?,
   * scriptRev? }, else 'pipeline_hold'). Answers go to
   * onSystemAnswer. Returns the ask id.
   * No `conversationId`: a run no session started (Run…, a schedule, a
   * webhook): the card belongs to no session ('' in conversation_id) and
   * shows in the Inbox only.
   */
  function createPipelineCard({ conversationId, runId = null, stepId = null, pipelineId = null, system = PIPELINE_SYSTEM, question, options = [], detail = '', recommendation = '', ref = null } = {}) {
    requireAvailable();
    const inboxOnly = !toText(conversationId);
    const session = inboxOnly ? { id: '' } : conversation(conversationId);
    if (!inboxOnly && !isLive(session)) throw new RelayAskError('notFound', `No live session ${toText(conversationId)} on this relay.`);
    const checked = normalizeRelayAskInput({ question, options, detail });
    if (!checked.ok) throw new RelayAskError('invalid', checked.error);
    const id = newId();
    const at = isoNow();
    const values = [
      id, SELF, null, session.id, null, null,
      JSON.stringify({
        system: PIPELINE_SYSTEMS.has(system) ? system : PIPELINE_SYSTEM,
        runId: clip(runId, 200) || null,
        stepId: clip(stepId, 200) || null,
        ...(clip(pipelineId, 200) ? { pipelineId: clip(pipelineId, 200) } : {}),
        // The option a pipeline maintainer recommends (one of the card's options).
        ...(checked.value.options.includes(toText(recommendation)) ? { recommendation: toText(recommendation) } : {}),
        ...(system === PIPELINE_ACCESS_SYSTEM && ref && typeof ref === 'object' && !Array.isArray(ref) ? { ref: refOf(ref) } : {}),
      }),
      checked.value.question, checked.value.options.length ? JSON.stringify(checked.value.options) : null, null,
      checked.value.detail || null, checked.value.urgency, at, at,
    ];
    if (sql.insertWithQueue) sql.insertWithQueue.run(...values, null);
    else sql.insert.run(...values);
    const row = sql.get.get(id);
    log(`${id} ${inboxOnly ? 'in the Inbox' : `in ${shortId(session.id)}`} by ${runId ? `pipeline run ${shortId(runId)}` : `pipeline ${shortId(pipelineId)}`}`);
    changed(row);
    if (!inboxOnly) {
      try { relayEvents?.noteQuestion?.({ id, conversationId: session.id, prompt: checked.value.question, choices: checked.value.options, kind: RELAY_ASK_KIND }); } catch {}
    }
    try { void notifyAsk({ id, conversationId: session.id || null, prompt: checked.value.question, choices: checked.value.options, urgency: checked.value.urgency }); } catch {}
    return id;
  }

  /** A switch-off card's `ref`, kept small: the key, the revs (the base one too) and the script's id and name. */
  function refOf(ref) {
    const out = {};
    if (clip(ref.key, 200)) out.key = clip(ref.key, 200);
    if (Number.isInteger(ref.rev) && ref.rev > 0) out.rev = ref.rev;
    if (Number.isInteger(ref.baseRev) && ref.baseRev > 0) out.baseRev = ref.baseRev;
    if (clip(ref.scriptId, 200)) {
      out.scriptId = clip(ref.scriptId, 200);
      if (clip(ref.scriptName, 200)) out.scriptName = clip(ref.scriptName, 200);
      if (Number.isInteger(ref.scriptRev) && ref.scriptRev > 0) out.scriptRev = ref.scriptRev;
    }
    return out;
  }

  // A pipeline card of this relay's own (not a mirror of another relay's card).
  const ownPipelineRow = (row) => !!row && row.relay_id === SELF && PIPELINE_SYSTEMS.has(systemOf(row));

  /** Whether withdrawPipelineCard(id) would take the card back now: this relay's own pipeline card, still pending. Changes nothing. */
  function canWithdrawPipelineCard(id) {
    if (!available) return false;
    const row = sql.get.get(toText(id));
    return ownPipelineRow(row) && row.status === 'pending';
  }

  /** The run no longer holds: the relay takes its pipeline card back. */
  function withdrawPipelineCard(id) {
    if (!available) return false;
    const row = sql.get.get(toText(id));
    if (!ownPipelineRow(row)) return false;
    const at = isoNow();
    if (!sql.close.run('withdrawn', null, null, at, null, at, row.id).changes) return false;
    log(`${row.id} withdrawn by its pipeline run`);
    changed(sql.get.get(row.id));
    return true;
  }

  function pendingSystemRows(conversationId) {
    if (!available) return [];
    return sql.listPendingSystemIn.all(toText(conversationId)).filter((row) => systemOf(row) === LOOP_GUARD_SYSTEM);
  }

  /** The conversation's pending loop guard card, or null. */
  function pendingLoopGuardCard(conversationId) {
    const row = pendingSystemRows(conversationId)[0];
    return row ? shape(row) : null;
  }

  /** No firing of the conversation is held any more: the relay takes its card back. */
  function withdrawLoopGuardCards(conversationId) {
    let withdrawn = 0;
    for (const row of pendingSystemRows(conversationId)) {
      const at = isoNow();
      if (!sql.close.run('withdrawn', null, null, at, null, at, row.id).changes) continue;
      withdrawn += 1;
      log(`${row.id} withdrawn by the loop guard`);
      changed(sql.get.get(row.id));
    }
    return withdrawn;
  }

  function noteSystemAnswer(row) {
    const system = !!systemOf(row);
    try { (system ? onSystemAnswer : onAnswered)(shape(row)); } catch (error) {
      warn(`${row.id} ${system ? 'loop guard answer' : 'answer hook'} not applied: ${toText(error?.message || error).slice(0, 200)}`);
    }
  }

  function get(id) {
    if (!available) return null;
    const row = sql.get.get(toText(id));
    return row && row.relay_id === SELF ? shape(row) : null;
  }

  /**
   * The Inbox's asks of this relay: pending, and those closed in the last
   * answeredKeepMs, of sessions that are not archived. `archived`: those of
   * archived sessions too (session.archived), with the ones their archive
   * cancelled.
   */
  function listHere({ archived = false } = {}) {
    if (!available) return [];
    const since = new Date(now() - RELAY_ASK_LIMITS.answeredKeepMs).toISOString();
    const rows = sql.listHere.all(since, RELAY_ASK_LIMITS.listMax);
    if (archived !== true) return rows.map(shape);
    const more = sql.listArchivedHere.all(since, RELAY_ASK_LIMITS.listMax);
    const byNewest = (a, b) => String(b.created_at).localeCompare(String(a.created_at));
    return [...rows, ...more].sort(byNewest).map(shape);
  }

  /**
   * list_questions: the asks in a conversation or asked by it (mirrors on
   * paired relays included), pending first, then those closed in the last
   * answeredKeepMs.
   */
  function listOf(conversationId) {
    if (!available) return [];
    const id = toText(conversationId);
    const since = new Date(now() - RELAY_ASK_LIMITS.answeredKeepMs).toISOString();
    const rows = sql.listOf.all(id, id, since, RELAY_ASK_LIMITS.listMax);
    return [...rows.filter((row) => row.status === 'pending'), ...rows.filter((row) => row.status !== 'pending')].map(shape);
  }

  /**
   * A session's cards: the asks in it kept on this relay (not those it only
   * asked elsewhere, no mirrors), pending first, then those closed in the
   * last answeredKeepMs.
   */
  function listIn(conversationId) {
    if (!available) return [];
    const id = toText(conversationId);
    if (!id) return [];
    const since = new Date(now() - RELAY_ASK_LIMITS.answeredKeepMs).toISOString();
    const rows = sql.listIn.all(id, since, RELAY_ASK_LIMITS.listMax);
    return [...rows.filter((row) => row.status === 'pending'), ...rows.filter((row) => row.status !== 'pending')].map(shape);
  }

  /** Who is told the outcome of a row here: its session and the conversation that asked. */
  function tell(row) {
    const ask = shape(row);
    // `via`: the paired relay whose Inbox it came from; none for this relay's
    // own UI (the event service names this relay then).
    const via = toText(row.answered_via) ? { via: viaName(row.answered_via) } : {};
    const detail = row.status === 'answered'
      ? { questionId: row.id, prompt: row.question, answer: row.answer || '', choice: toText(row.choice), ...via }
      : { questionId: row.id, prompt: row.question, dismissed: true, ...via };
    try {
      const notify = [...new Set([row.conversation_id, row.created_by].filter(Boolean))];
      relayEvents?.noteQuestionAnswered?.({ sessionId: row.conversation_id, notify, detail });
      sql.markNotified.run(isoNow(), row.id);
    } catch (error) {
      warn(`${row.id} outcome not told: ${toText(error?.message || error).slice(0, 200)}`);
    }
    return ask;
  }

  function closeHere(id, status, { answer = null, choice = null, via = null } = {}) {
    requireAvailable();
    const row = sql.get.get(toText(id));
    if (!row || row.relay_id !== SELF) throw new RelayAskError('notFound', `No question ${toText(id)} on this relay.`);
    if (row.status !== 'pending') throw new RelayAskError('closed', `Question ${row.id} is already ${row.status}.`, { status: row.status });
    const at = isoNow();
    const result = sql.close.run(status, answer, choice || null, at, clip(via, 60) || null, at, row.id);
    if (!result.changes) throw new RelayAskError('closed', `Question ${row.id} was closed meanwhile.`);
    return sql.get.get(row.id);
  }

  /**
   * The owner's answer: `choice` (an option) and/or `answer` (text). `via`
   * names the paired relay whose Inbox it came from (null: this relay's own
   * UI). Tells the session and the asker. Returns the ask.
   */
  function answer(id, { answer: text = '', choice = '', via = null } = {}) {
    requireAvailable();
    const current = sql.get.get(toText(id));
    if (!current || current.relay_id !== SELF) throw new RelayAskError('notFound', `No question ${toText(id)} on this relay.`);
    const checked = normalizeRelayAskAnswer(shape(current), { answer: text, choice });
    if (!checked.ok) throw new RelayAskError('invalid', checked.error);
    if (current.status === 'pending' && !systemOf(current)) {
      let block = null;
      try {
        block = checkAnswer(shape(current));
      } catch (error) {
        warn(`${current.id} answer check failed: ${toText(error?.message || error).slice(0, 200)}`);
      }
      if (block) {
        const { code, message, ...where } = block;
        throw new RelayAskError('blocked', toText(message) || 'This answer cannot be taken now.', { ...where, ...(toText(code) ? { code: toText(code) } : {}) });
      }
    }
    const row = closeHere(id, 'answered', { answer: checked.value.answer, choice: checked.value.choice, via });
    log(`${row.id} answered${via ? ` from relay ${clip(via, 30)}` : ''}`);
    changed(row);
    const told = tell(row);
    noteSystemAnswer(row);
    return told;
  }

  /** The owner dismissed it: the asker is told there will be no answer. */
  function dismiss(id, { via = null } = {}) {
    const row = closeHere(id, 'dismissed', { via });
    log(`${row.id} dismissed${via ? ` from relay ${clip(via, 30)}` : ''}`);
    changed(row);
    const told = tell(row);
    noteSystemAnswer(row);
    return told;
  }

  /**
   * The agent that asked takes it back: `byConversationId` (a conversation
   * here) or `byRelayId` (a paired relay's id, for its agents' asks). Nobody
   * is told: the asker knows.
   */
  function withdraw(id, { byConversationId = null, byRelayId = null } = {}) {
    requireAvailable();
    const row = sql.get.get(toText(id));
    if (!row || row.relay_id !== SELF) throw new RelayAskError('notFound', `No question ${toText(id)} on this relay.`);
    const creator = normalizeRelayAskCreator(parseJson(row.creator_json, null));
    const mine = byRelayId
      ? !!creator && creator.relayId === toText(byRelayId)
      : !!toText(byConversationId) && row.created_by === toText(byConversationId);
    if (!mine) throw new RelayAskError('forbidden', `Question ${row.id} was asked by another conversation; only the one that asked may withdraw it.`);
    const closed = closeHere(row.id, 'withdrawn');
    log(`${row.id} withdrawn`);
    changed(closed);
    return shape(closed);
  }

  /** Its session was archived or deleted: its pending asks end, and so do the mirrors it asked. */
  function noteConversationGone(conversationId) {
    if (!available) return 0;
    const id = toText(conversationId);
    if (!id) return 0;
    const pending = sql.listPendingIn.all(id);
    const at = isoNow();
    const cancelled = sql.cancelIn.run(at, id).changes + sql.cancelMirrorsBy.run(at, id).changes;
    for (const row of pending) {
      const closed = sql.get.get(row.id);
      changed(closed);
      if (PIPELINE_SYSTEMS.has(systemOf(row))) {
        try { onSystemClosed(shape(closed)); } catch (error) { warn(`${row.id} closed hook failed: ${toText(error?.message || error).slice(0, 200)}`); }
      }
    }
    if (cancelled) log(`conv=${shortId(id)} gone: ${cancelled} pending question${cancelled === 1 ? '' : 's'} cancelled`);
    return cancelled;
  }

  /**
   * Its session was archived. `withdraw`: the person chose to withdraw its
   * cards, which end as on a delete (noteConversationGone). Else they stay
   * pending, and so do the mirrors it asked; only the relay's own cards (the
   * loop guard's, whose schedules end with the archive) are withdrawn.
   * Returns `{ kept, withdrawn }`, the session's cards here.
   */
  function noteConversationArchived(conversationId, { withdraw: withdrawAll = false } = {}) {
    if (!available) return { kept: 0, withdrawn: 0 };
    const id = toText(conversationId);
    if (!id) return { kept: 0, withdrawn: 0 };
    if (withdrawAll) {
      const withdrawn = sql.listPendingIn.all(id).length;
      noteConversationGone(id);
      return { kept: 0, withdrawn };
    }
    const withdrawn = withdrawLoopGuardCards(id);
    const kept = Number(sql.countPendingIn.get(id)?.n || 0);
    if (kept) log(`conv=${shortId(id)} archived: ${kept} pending question${kept === 1 ? '' : 's'} kept`);
    return { kept, withdrawn };
  }

  /** The pending cards in a session here (the archive's warning). */
  function pendingCountIn(conversationId) {
    if (!available) return 0;
    const id = toText(conversationId);
    if (!id) return 0;
    try {
      return Number(sql.countPendingIn.get(id)?.n || 0);
    } catch {
      return 0;
    }
  }

  /** A compaction: the successor takes over the asks in and by the conversation. */
  function carryToCompacted(sourceId, targetId) {
    if (!available) return 0;
    const from = toText(sourceId);
    const to = toText(targetId);
    if (!from || !to || from === to) return 0;
    // The rows both updates touch, each once (a self-ask in and by the
    // source is in both), so their cards follow to the successor.
    const touched = new Set();
    const moved = db.transaction(() => {
      for (const row of sql.listCarryIn.all(from)) touched.add(row.id);
      for (const row of sql.listCarryBy.all(from)) touched.add(row.id);
      return sql.carryIn.run(to, from).changes + sql.carryBy.run(to, from).changes;
    })();
    for (const id of touched) {
      const row = sql.get.get(id);
      // A mirror's card lives on the paired relay: nothing to show here.
      if (row && row.relay_id === SELF) changed(row);
    }
    if (moved) log(`conv=${shortId(from)} compacted into ${shortId(to)}: ${moved} question${moved === 1 ? '' : 's'} moved`);
    return moved;
  }

  // ─── Paired relays: the side where the session lives ───────────────────────

  /**
   * What a paired relay may learn of the asks its agents asked here: per id,
   * the status and the outcome, for the asks its relay id created only (any
   * other id reads as unknown).
   */
  function statusForRelay({ relayId, ids = [] } = {}) {
    requireAvailable();
    const subscriber = toText(relayId);
    return (Array.isArray(ids) ? ids : []).slice(0, RELAY_ASK_LIMITS.listMax).map((raw) => {
      const id = toText(raw);
      const row = id ? sql.get.get(id) : null;
      const creator = row && row.relay_id === SELF ? normalizeRelayAskCreator(parseJson(row.creator_json, null)) : null;
      if (!creator || creator.relayId !== subscriber) return { id, status: 'unknown' };
      return {
        id,
        status: row.status,
        ...(row.status === 'answered' ? { answer: row.answer || '', choice: toText(row.choice) || null } : {}),
        ...(row.answered_at ? { answeredAt: row.answered_at } : {}),
        // A paired relay's Inbox it was answered from (none: this relay's UI).
        ...(toText(row.answered_via) ? { answeredVia: viaName(row.answered_via) } : {}),
        session: { id: row.conversation_id, title: toText(conversation(row.conversation_id)?.title) || null },
      };
    });
  }

  // ─── Paired relays: the side whose agent asked ─────────────────────────────

  /**
   * This relay's copy of an ask its agent (`createdBy`) put on the paired
   * relay `relayId`; `remote` is the ask as that relay returned it.
   */
  function addMirror({ relayId, createdBy, remote } = {}) {
    requireAvailable();
    const relay = toText(relayId);
    const remoteId = toText(remote?.id);
    if (!relay || relay === SELF || !remoteId) throw new RelayAskError('invalid', 'The paired relay did not return the question.');
    const checked = normalizeRelayAskInput(remote);
    if (!checked.ok) throw new RelayAskError('invalid', `The paired relay returned a question this relay does not take: ${checked.error}`);
    const { question, options, recommendation, detail, urgency } = checked.value;
    const at = isoNow();
    const id = newId();
    sql.insert.run(
      id,
      relay,
      remoteId,
      clip(remote?.session?.id || remote?.conversationId, 200),
      clip(remote?.session?.title, 200) || null,
      toText(createdBy) || null,
      null,
      question,
      options.length ? JSON.stringify(options) : null,
      recommendation || null,
      detail || null,
      urgency,
      at,
      at,
    );
    log(`${remoteId} asked on relay ${shortId(relay)} by ${shortId(createdBy)}`);
    return shape(sql.get.get(id));
  }

  function getMirror(relayId, remoteId) {
    if (!available) return null;
    return shape(sql.getMirror.get(toText(relayId), toText(remoteId)));
  }

  /** The paired relays with asks of this relay's agents still open there. */
  function mirrorRelays() {
    if (!available) return [];
    try {
      return sql.listMirrorRelays.all().map((row) => toText(row.relay_id)).filter(Boolean);
    } catch {
      return [];
    }
  }

  function pendingMirrorIds(relayId) {
    if (!available) return [];
    return sql.listPendingMirrors.all(toText(relayId), RELAY_ASK_LIMITS.listMax).map((row) => toText(row.remote_id));
  }

  /**
   * What the paired relay said of this relay's asks there: each one closed
   * there is closed here, and its asker told (answered or dismissed; a
   * withdrawn or vanished one quietly). Returns how many closed.
   */
  function applyRemoteStatus(relayId, { relayName = '', statuses = [] } = {}) {
    if (!available) return 0;
    const relay = toText(relayId);
    let closed = 0;
    for (const state of Array.isArray(statuses) ? statuses : []) {
      const row = sql.getMirror.get(relay, toText(state?.id));
      if (!row || row.status !== 'pending') continue;
      const status = toText(state.status);
      if (status === 'pending') continue;
      const final = ['answered', 'dismissed', 'withdrawn', 'cancelled'].includes(status) ? status : 'cancelled';
      const at = isoNow();
      const text = final === 'answered' ? String(state.answer ?? '').slice(0, RELAY_ASK_LIMITS.detailMax) : null;
      const choice = final === 'answered' ? clip(state.choice, RELAY_ASK_LIMITS.optionMax) : null;
      // The Inbox of a relay paired with that one it came from (this one,
      // say); none: that relay's own UI, named by the event service.
      const via = clip(state.answeredVia, 60);
      if (!sql.close.run(final, text, choice || null, at, via || null, at, row.id).changes) continue;
      closed += 1;
      if (RELAY_ASK_CLOSED_STATUSES.includes(final) && toText(row.created_by)) {
        try {
          relayEvents?.noteQuestionAnswered?.({
            sessionId: row.conversation_id,
            sessionTitle: clip(state?.session?.title, 200) || row.conversation_title,
            relay: { id: relay, name: toText(relayName) || relay },
            notify: [row.created_by],
            detail: final === 'answered'
              ? { questionId: row.remote_id, prompt: row.question, answer: text || '', choice: choice || '', ...(via ? { via } : {}) }
              : { questionId: row.remote_id, prompt: row.question, dismissed: true, ...(via ? { via } : {}) },
          });
          sql.markNotified.run(isoNow(), row.id);
        } catch (error) {
          warn(`${row.remote_id} outcome not told: ${toText(error?.message || error).slice(0, 200)}`);
        }
      }
      log(`${row.remote_id} on relay ${shortId(relay)} ${final}`);
    }
    return closed;
  }

  /** The pairing was removed: its open mirrors end. */
  function noteRelayRemoved(relayId) {
    if (!available) return 0;
    return sql.cancelMirrorsOf.run(isoNow(), toText(relayId)).changes;
  }

  /** The agent withdrew a mirror's ask there: closed here too. */
  function closeMirror(relayId, remoteId, status = 'withdrawn') {
    if (!available) return null;
    const row = sql.getMirror.get(toText(relayId), toText(remoteId));
    if (!row) return null;
    if (row.status === 'pending') {
      const at = isoNow();
      sql.close.run(status, null, null, at, null, at, row.id);
    }
    return shape(sql.get.get(row.id));
  }

  return {
    isAvailable: () => available,
    problem: () => problem,
    create,
    createLoopGuardCard,
    createPipelineCard,
    withdrawPipelineCard,
    canWithdrawPipelineCard,
    pendingLoopGuardCard,
    withdrawLoopGuardCards,
    get,
    listHere,
    listOf,
    listIn,
    pendingCount,
    answer,
    dismiss,
    withdraw,
    noteConversationGone,
    noteConversationArchived,
    pendingCountIn,
    carryToCompacted,
    statusForRelay,
    addMirror,
    getMirror,
    mirrorRelays,
    pendingMirrorIds,
    applyRemoteStatus,
    closeMirror,
    noteRelayRemoved,
  };
}
