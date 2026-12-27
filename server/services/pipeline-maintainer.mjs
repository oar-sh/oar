'use strict';

/**
 * A pipeline's maintainer (plan S16): the session prompted first when a step
 * holds or stalls. This file holds its model and its rights, and stores the
 * cases it works on (pipeline-maintainer-cases.mjs runs them).
 *
 * - Identity. The keys that say who the maintainer is: kind, relay,
 *   provider, model, mode, tools, cwd and a permanent maintainer's session
 *   id (`maintainerIdentity`), hashed (`maintainerIdentityHash`). Effort and
 *   the thresholds (`on`, `stalled_minutes`, `give_up_minutes`,
 *   `max_cases_per_run`) are not part of it.
 * - The owner's Allow. `pipelines.maintainer_allow_json` holds
 *   `{ hash, by, at }`: the identity the owner allowed. Only two things set
 *   it: the owner's Allow on the card, and the owner's own direct save of
 *   the text or properties (the save routes pass `maintainerAllow`, which
 *   the pipeline service hands to `onSave` as `ownerAllow`). Any other
 *   save, an agent's or one the relay makes for the owner (a revert, a
 *   mirror import, a raised limit), keeps the Allow, a pending card and a
 *   Deny as they are while the identity stays; a new or changed identity is
 *   saved as it is (the revision stays) and raises a system card
 *   (`pipeline_maintainer`) in the saving session (in the Inbox only when the
 *   saver is a person, or the session is on another relay or gone); the
 *   pending card is kept under `pending` `{ hash, cardId, by, at, denied? }`
 *   in the same column, so a restart keeps it, and a Deny sticks until the
 *   identity changes. Until the owner allows it, the maintainer has no
 *   rights and the pipeline reads "maintainer waiting for the owner's
 *   Allow". A maintainer the file no longer names drops the Allow, so naming
 *   it again asks again.
 * - Rights (`resolver`, registered with pipeline-grants.mjs addResolver).
 *   They come from the live `pipeline_sessions` row with role `maintainer`
 *   whose `settings_hash` is the allowed identity hash, and only while the
 *   pipeline's maintainer is that identity: that row's conversation,
 *   followed along its compactions, holds edit and run on that pipeline
 *   only. A retired row holds none. A permanent maintainer's row is written
 *   when its identity is allowed (the owner's save or the card); a spawned
 *   maintainer's row comes with its first case.
 * - Cases (`openCase`, `closeCase`, `casesOfRun`, `openCaseOfStep`): one
 *   open case per step (the table's partial unique index), `give_up_at`
 *   fixed when it opens.
 */

import { createHash, randomUUID } from 'node:crypto';

import { checkPipelineProperties, effectiveMaintainer } from '../../shared/pipeline-properties.mjs';
import { MAINTAINER_ALLOW_COLUMN, MAINTAINER_CASE_REASONS, PIPELINE_MAINTAINER_CASES_TABLE, migratePipelineMaintainer } from '../migrations/0081-pipeline-maintainer.mjs';

export const PIPELINE_MAINTAINER_SYSTEM = 'pipeline_maintainer';
export const PIPELINE_MAINTAINER_ROLE = 'maintainer';
export const MAINTAINER_ALLOW_OPTIONS = Object.freeze(['Allow', 'Deny']);
export const MAINTAINER_TEXT_MAX = 2000;
export const MAINTAINER_WAITING_TEXT = 'maintainer waiting for the owner\'s Allow';
export const MAINTAINER_DENIED_TEXT = 'maintainer not allowed: the owner said no; change it or save it yourself as the owner';
export const MAINTAINER_STATES = Object.freeze(['allowed', 'waiting', 'denied', 'invalid']);
export const MAINTAINER_CASE_ID_PREFIX = 'mcase_';
// The rights the live maintainer row holds on its pipeline (pipeline-grants.mjs levels).
const MAINTAINER_LEVELS = Object.freeze(['edit', 'run']);

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clipText = (value) => {
  const all = String(value ?? '');
  return all.length > MAINTAINER_TEXT_MAX ? all.slice(0, MAINTAINER_TEXT_MAX) : all;
};
const isLocalRelay = (value) => ['this', 'self'].includes(text(String(value ?? '')).replace(/^@/, '').toLowerCase() || 'this');

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/**
 * The identity-bearing keys of a model's maintainer, in a fixed order, or
 * null when it names none. A relay that is this one is written `this`; the
 * session id counts for kind permanent only.
 */
export function maintainerIdentity(model) {
  const exec = effectiveMaintainer(model);
  if (!exec) return null;
  const value = (key) => (typeof exec[key] === 'string' ? exec[key].trim() : exec[key] ?? null);
  return {
    kind: value('kind'),
    relay: isLocalRelay(exec.relay) ? 'this' : value('relay'),
    provider: value('provider'),
    model: value('model'),
    mode: value('mode'),
    tools: value('tools'),
    cwd: value('cwd'),
    session: exec.kind === 'permanent' ? value('session') : null,
  };
}

/** The hash the owner's Allow covers (sha256 hex of the identity), or null without a maintainer. */
export function maintainerIdentityHash(model) {
  const identity = maintainerIdentity(model);
  if (!identity) return null;
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

/** Is the model's maintainer free of problems (its properties and its save checks)? */
export function maintainerUsable(model) {
  if (!isMap(model) || !isMap(model.maintainer)) return false;
  return !checkPipelineProperties(model).some((problem) => problem.path?.[0] === 'maintainer');
}

function identityLine(identity) {
  const parts = [`kind ${identity.kind}`];
  if (identity.session) parts.push(`session ${identity.session}`);
  if (identity.relay && identity.relay !== 'this') parts.push(`relay ${identity.relay}`);
  for (const key of ['provider', 'model', 'mode', 'cwd']) if (identity[key]) parts.push(`${key} ${identity[key]}`);
  if (identity.tools !== true) parts.push(`tools ${identity.tools}`);
  return parts.join(', ');
}

/**
 * `db`: the relay database (the table and column are made here when
 * missing). `cards`: `{ raise(card) => askId, withdraw(askId) }`, the relay's
 * pipeline cards (none: no card can be raised, the Allow stays pending).
 * `liveConversationId(id)`: follows compactions. `sessionLive(id)`: is the
 * conversation on this relay and not archived.
 */
export function createPipelineMaintainer({
  db,
  selfRelayId = () => '',
  cards = null,
  liveConversationId = (id) => id,
  sessionLive = null,
  now = () => Date.now(),
  logger = console,
} = {}) {
  if (!db) throw new Error('the pipeline maintainer needs the database');
  migratePipelineMaintainer(db);
  const self = () => text(typeof selfRelayId === 'function' ? selfRelayId() : selfRelayId);
  const iso = () => new Date(now()).toISOString();
  const sql = {
    pipeline: db.prepare(`SELECT id, key, model_json, deleted_at, ${MAINTAINER_ALLOW_COLUMN} AS allow_json FROM pipelines WHERE id = ?`),
    setAllow: db.prepare(`UPDATE pipelines SET ${MAINTAINER_ALLOW_COLUMN} = ? WHERE id = ?`),
    byCard: db.prepare(`SELECT id FROM pipelines WHERE json_valid(${MAINTAINER_ALLOW_COLUMN}) AND json_extract(${MAINTAINER_ALLOW_COLUMN}, '$.pending.cardId') = ?`),
    liveRow: db.prepare(`SELECT * FROM pipeline_sessions WHERE pipeline_id = ? AND role = '${PIPELINE_MAINTAINER_ROLE}' AND run_id = '' AND item_key = '' AND retired_at IS NULL`),
    insertRow: db.prepare(`INSERT INTO pipeline_sessions (id, pipeline_id, role, run_id, item_key, relay, conversation_id, settings_hash, decision_only, created_at)
      VALUES (?, ?, '${PIPELINE_MAINTAINER_ROLE}', '', '', ?, ?, ?, 0, ?)`),
    retireRow: db.prepare('UPDATE pipeline_sessions SET retired_at = ? WHERE id = ? AND retired_at IS NULL'),
    conversation: db.prepare('SELECT archived FROM conversations WHERE id = ?'),
    insertCase: db.prepare(`INSERT INTO ${PIPELINE_MAINTAINER_CASES_TABLE} (id, pipeline_id, run_id, step_id, reason, state, conversation_id, opened_at, give_up_at)
      VALUES (@id, @pipeline_id, @run_id, @step_id, @reason, 'open', @conversation_id, @opened_at, @give_up_at)`),
    caseById: db.prepare(`SELECT * FROM ${PIPELINE_MAINTAINER_CASES_TABLE} WHERE id = ?`),
    openOfStep: db.prepare(`SELECT * FROM ${PIPELINE_MAINTAINER_CASES_TABLE} WHERE step_id = ? AND state = 'open'`),
    ofRun: db.prepare(`SELECT * FROM ${PIPELINE_MAINTAINER_CASES_TABLE} WHERE run_id = ? ORDER BY opened_at, rowid`),
    closeCase: db.prepare(`UPDATE ${PIPELINE_MAINTAINER_CASES_TABLE} SET state = @state, note = @note, recommendation = @recommendation, closed_at = @closed_at
      WHERE id = @id AND state = 'open'`),
    anyOfStep: db.prepare(`SELECT 1 FROM ${PIPELINE_MAINTAINER_CASES_TABLE} WHERE step_id = ? LIMIT 1`),
    allOpen: db.prepare(`SELECT * FROM ${PIPELINE_MAINTAINER_CASES_TABLE} WHERE state = 'open' ORDER BY give_up_at`),
    openedSince: db.prepare(`SELECT COUNT(*) AS n FROM ${PIPELINE_MAINTAINER_CASES_TABLE} WHERE conversation_id = ? AND opened_at >= ?`),
    setCaseConversation: db.prepare(`UPDATE ${PIPELINE_MAINTAINER_CASES_TABLE} SET conversation_id = ? WHERE id = ? AND state = 'open'`),
  };

  const warn = (line) => logger?.warn?.(`[pipelines] maintainer: ${line}`);

  function isLive(conversationId) {
    const id = text(conversationId);
    if (!id) return false;
    if (typeof sessionLive === 'function') return sessionLive(id) === true;
    const row = sql.conversation.get(id);
    return !!row && Number(row.archived || 0) !== 1;
  }

  // -- the Allow --------------------------------------------------------------

  function allowOf(pipelineId) {
    const raw = parseJson(sql.pipeline.get(text(pipelineId))?.allow_json, null);
    return isMap(raw) ? raw : null;
  }

  function writeAllow(pipelineId, value) {
    const kept = isMap(value) && (text(value.hash) || isMap(value.pending)) ? value : null;
    sql.setAllow.run(kept ? JSON.stringify(kept) : null, pipelineId);
  }

  /**
   * A permanent maintainer's row for an allowed identity: kept when it
   * matches, else the old retired and a new one made. For role maintainer
   * `settings_hash` is the identity hash (`maintainerIdentityHash`), not an
   * executor settings hash: the executors' retire-on-settings-change must
   * skip maintainer rows, and a spawned maintainer's row must be written
   * with the identity hash, or the resolver gives it no rights.
   */
  function syncPermanentRow(pipelineId, model, hash, at) {
    const identity = maintainerIdentity(model);
    const live = sql.liveRow.get(pipelineId);
    const wanted = identity?.kind === 'permanent' && identity.relay === 'this' && identity.session ? identity.session : '';
    if (!wanted) {
      // A spawned maintainer's row (made with its first case) stays while its identity is the allowed one.
      if (live && live.settings_hash !== hash) sql.retireRow.run(at, live.id);
      return;
    }
    if (live && live.settings_hash === hash && live.conversation_id === wanted) return;
    if (live) sql.retireRow.run(at, live.id);
    sql.insertRow.run(`pses_${randomUUID()}`, pipelineId, self() || '', wanted, hash, at);
  }

  function retireLiveRow(pipelineId, at) {
    const live = sql.liveRow.get(pipelineId);
    if (live) sql.retireRow.run(at, live.id);
  }

  function byOf(record) {
    return record?.kind === 'person' ? { kind: 'person' } : { kind: 'agent', relayId: text(record?.relayId) || null, conversationId: text(record?.conversationId) || null };
  }

  /**
   * Inside a save's transaction (pipeline-service.mjs), after the row was
   * written: the Allow follows the saved model. `model` null: deleted (the
   * Allow stays with the history; the row is retired). `ownerAllow`: the
   * owner's own direct save (the save routes only); without it a person's
   * save allows nothing. Answers what has to happen after the commit
   * (`afterCommit`), or null.
   */
  function onSave({ pipelineId, key = '', model, record, at = iso(), ownerAllow = false }) {
    const id = text(pipelineId);
    if (!id) return null;
    const allow = allowOf(id);
    const pending = isMap(allow?.pending) ? allow.pending : null;
    const followUp = { pipelineId: id, key, withdraw: [], raise: null };
    if (pending?.cardId) followUp.withdraw.push(pending.cardId);
    if (!model || !isMap(model.maintainer)) {
      // No maintainer (or deleted): no rights, and naming one again asks again.
      if (allow) writeAllow(id, null);
      retireLiveRow(id, at);
      return followUp.withdraw.length ? followUp : null;
    }
    const hash = maintainerIdentityHash(model);
    if (!maintainerUsable(model)) {
      // A maintainer with problems is nobody's yet: no card; an Allow of another identity stays, unused,
      // and so does the owner's Deny (a pending card is withdrawn).
      if (pending && !pending.denied) writeAllow(id, { ...allow, pending: undefined });
      if (allow?.hash !== hash) retireLiveRow(id, at);
      return followUp.withdraw.length ? followUp : null;
    }
    if (record?.kind === 'person' && ownerAllow === true) {
      writeAllow(id, { hash, by: byOf(record), at });
      syncPermanentRow(id, model, hash, at);
      return followUp.withdraw.length ? followUp : null;
    }
    if (allow?.hash === hash) {
      // The allowed identity (a threshold change, or changed back): nothing to ask.
      if (pending) writeAllow(id, { hash: allow.hash, by: allow.by, at: allow.at });
      syncPermanentRow(id, model, hash, at);
      return followUp.withdraw.length ? followUp : null;
    }
    // Not the allowed identity: the old one's rights end.
    retireLiveRow(id, at);
    if (pending && pending.hash === hash && (pending.cardId || pending.denied)) {
      // The same identity is asked already (that card stays) or the owner said no (that sticks).
      followUp.withdraw = [];
      return null;
    }
    // A new identity: the owner is asked.
    const by = byOf(record);
    writeAllow(id, { ...(allow?.hash ? { hash: allow.hash, by: allow.by, at: allow.at } : {}), pending: { hash, cardId: null, by, at } });
    followUp.raise = {
      hash,
      identity: maintainerIdentity(model),
      // The saving session when it is on this relay; else the card shows in the Inbox only.
      conversationId: by.relayId && by.relayId === self() && by.conversationId ? by.conversationId : '',
    };
    return followUp;
  }

  /** After the save committed: the old card withdrawn, the new one raised and its id kept. */
  function afterCommit(followUp) {
    if (!followUp) return null;
    for (const cardId of followUp.withdraw || []) {
      try { cards?.withdraw?.(cardId); } catch (error) { warn(`card ${cardId} not withdrawn: ${error?.message || error}`); }
    }
    if (!followUp.raise) return null;
    const { hash, identity } = followUp.raise;
    let conversationId = text(followUp.raise.conversationId);
    if (conversationId && !isLive(liveConversationId(conversationId))) conversationId = '';
    else if (conversationId) conversationId = liveConversationId(conversationId);
    let cardId = null;
    try {
      cardId = cards?.raise?.({
        conversationId,
        system: PIPELINE_MAINTAINER_SYSTEM,
        pipelineId: followUp.pipelineId,
        question: `Allow this maintainer for pipeline ${followUp.key || followUp.pipelineId}? It gets edit and run rights on this pipeline.`,
        options: [...MAINTAINER_ALLOW_OPTIONS],
        detail: `Maintainer: ${identityLine(identity)}. It is prompted when a step of this pipeline holds or stalls, and may then retry, send back, cancel the step and edit the pipeline. Until you allow it, holds come to you.`,
      }) || null;
    } catch (error) {
      warn(`the Allow card for ${followUp.key || followUp.pipelineId} was not raised: ${error?.message || error}`);
    }
    if (!cardId) return null;
    const stored = db.transaction(() => {
      const allow = allowOf(followUp.pipelineId);
      // Changed again meanwhile: this card asks for nothing any more.
      if (!isMap(allow?.pending) || allow.pending.hash !== hash || allow.pending.cardId) return false;
      writeAllow(followUp.pipelineId, { ...allow, pending: { ...allow.pending, cardId } });
      return true;
    }).immediate();
    if (!stored) {
      try { cards?.withdraw?.(cardId); } catch {}
      return null;
    }
    return cardId;
  }

  /** The owner answered a `pipeline_maintainer` card. Answers true when it was this service's. */
  function answerCard(ask) {
    const cardId = text(ask?.id);
    if (!cardId || ask?.system !== PIPELINE_MAINTAINER_SYSTEM) return false;
    const found = sql.byCard.get(cardId);
    if (!found) return true;
    const choice = text(ask.choice) || text(ask.answer);
    const allowed = ask.status === 'answered' && choice.toLowerCase() === MAINTAINER_ALLOW_OPTIONS[0].toLowerCase();
    db.transaction(() => {
      const row = sql.pipeline.get(found.id);
      const allow = parseJson(row?.allow_json, null);
      if (!row || !isMap(allow?.pending) || allow.pending.cardId !== cardId) return;
      const model = parseJson(row.model_json, null);
      const at = iso();
      const hash = maintainerIdentityHash(model);
      const base = allow.hash ? { hash: allow.hash, by: allow.by, at: allow.at } : {};
      if (!allowed) {
        writeAllow(row.id, { ...base, pending: { ...allow.pending, cardId: null, denied: true, deniedAt: at } });
        return;
      }
      // The file names another maintainer by now: nothing of this card applies.
      if (row.deleted_at || hash !== allow.pending.hash || !maintainerUsable(model)) {
        writeAllow(row.id, base);
        return;
      }
      writeAllow(row.id, { hash, by: { kind: 'person', card: cardId, ...(allow.pending.by ? { savedBy: allow.pending.by } : {}) }, at });
      syncPermanentRow(row.id, model, hash, at);
    }).immediate();
    return true;
  }

  /** A `pipeline_maintainer` card closed without an answer (its session archived): the Allow stays pending, without a card. */
  function cardClosed(ask) {
    const cardId = text(ask?.id);
    if (!cardId || ask?.system !== PIPELINE_MAINTAINER_SYSTEM) return false;
    const found = sql.byCard.get(cardId);
    if (!found) return true;
    db.transaction(() => {
      const allow = allowOf(found.id);
      if (isMap(allow?.pending) && allow.pending.cardId === cardId) writeAllow(found.id, { ...allow, pending: { ...allow.pending, cardId: null } });
    }).immediate();
    return true;
  }

  /**
   * The maintainer's state for a pipeline's view: null without one, else
   * `{ state, message?, kind, session? }` (state allowed, waiting, denied or
   * invalid).
   */
  function stateOf(pipelineId, model) {
    if (!isMap(model) || !isMap(model.maintainer)) return null;
    const identity = maintainerIdentity(model);
    const base = { kind: identity.kind, ...(identity.session ? { session: identity.session } : {}) };
    if (!maintainerUsable(model)) return { ...base, state: 'invalid', message: 'maintainer has problems; see the pipeline\'s problems' };
    const allow = allowOf(pipelineId);
    const hash = maintainerIdentityHash(model);
    if (allow?.hash === hash) return { ...base, state: 'allowed' };
    if (isMap(allow?.pending) && allow.pending.hash === hash && allow.pending.denied) return { ...base, state: 'denied', message: MAINTAINER_DENIED_TEXT };
    return { ...base, state: 'waiting', message: MAINTAINER_WAITING_TEXT };
  }

  // -- rights -----------------------------------------------------------------

  /** The live maintainer row of a pipeline whose identity is allowed and still the file's, or null. */
  function allowedRow(pipelineId) {
    const row = sql.pipeline.get(text(pipelineId));
    if (!row || row.deleted_at) return null;
    const allow = parseJson(row.allow_json, null);
    const model = parseJson(row.model_json, null);
    const hash = maintainerIdentityHash(model);
    if (!hash || !text(allow?.hash) || allow.hash !== hash || !maintainerUsable(model)) return null;
    const live = sql.liveRow.get(row.id);
    if (!live || live.settings_hash !== hash) return null;
    return live;
  }

  /**
   * The pipeline's maintainer when the owner allowed it and the file still
   * names it: `{ pipelineId, key, model, exec, hash, row }` (`row`: its live
   * session row, null for a spawned one before its first case), else null.
   */
  function allowedMaintainer(pipelineId) {
    const row = sql.pipeline.get(text(pipelineId));
    if (!row || row.deleted_at) return null;
    const allow = parseJson(row.allow_json, null);
    const model = parseJson(row.model_json, null);
    const hash = maintainerIdentityHash(model);
    if (!hash || !text(allow?.hash) || allow.hash !== hash || !maintainerUsable(model)) return null;
    const live = sql.liveRow.get(row.id);
    return { pipelineId: row.id, key: row.key, model, exec: effectiveMaintainer(model), hash, row: live && live.settings_hash === hash ? live : null };
  }

  /** A spawned maintainer's session made for its first case: its row, with the identity hash (any other live row retired). */
  function keepSpawnedRow(pipelineId, { conversationId, relay = '', hash }) {
    const at = iso();
    return db.transaction(() => {
      retireLiveRow(text(pipelineId), at);
      const id = `pses_${randomUUID()}`;
      sql.insertRow.run(id, text(pipelineId), text(relay) || self() || '', text(conversationId), text(hash), at);
      return id;
    }).immediate();
  }

  /** pipeline-grants.mjs resolver: edit and run on its own pipeline for the allowed maintainer's session. */
  function resolver({ pipelineId, conversationId, level } = {}) {
    if (!MAINTAINER_LEVELS.includes(level)) return false;
    const asking = text(conversationId);
    if (!asking) return false;
    const row = allowedRow(pipelineId);
    if (!row) return false;
    const live = text(liveConversationId(row.conversation_id));
    return live === asking && isLive(live);
  }

  // -- cases ------------------------------------------------------------------

  function caseView(row) {
    if (!row) return null;
    return {
      id: row.id,
      pipelineId: row.pipeline_id,
      runId: row.run_id,
      stepId: row.step_id,
      reason: row.reason,
      state: row.state,
      conversationId: row.conversation_id || null,
      note: row.note ?? null,
      recommendation: row.recommendation ?? null,
      openedAt: row.opened_at,
      giveUpAt: row.give_up_at,
      closedAt: row.closed_at ?? null,
    };
  }

  /**
   * Opens a case for a step: `{ pipelineId, runId, stepId, reason, conversationId, giveUpMinutes }`.
   * Answers the case, or null when the step has an open case already.
   */
  function openCase({ pipelineId, runId, stepId, reason, conversationId = null, giveUpMinutes = 60 } = {}) {
    if (!MAINTAINER_CASE_REASONS.includes(reason)) throw new Error(`a case's reason is one of ${MAINTAINER_CASE_REASONS.join(', ')}, not ${reason}`);
    const minutes = Number.isFinite(Number(giveUpMinutes)) ? Number(giveUpMinutes) : 60;
    const opened = now();
    const row = {
      id: `${MAINTAINER_CASE_ID_PREFIX}${randomUUID()}`,
      pipeline_id: text(pipelineId),
      run_id: text(runId),
      step_id: text(stepId),
      reason,
      conversation_id: text(conversationId) || null,
      opened_at: new Date(opened).toISOString(),
      give_up_at: new Date(opened + minutes * 60_000).toISOString(),
    };
    if (!row.pipeline_id || !row.run_id || !row.step_id) throw new Error('a case needs its pipeline, run and step');
    try {
      sql.insertCase.run(row);
    } catch (error) {
      if (/UNIQUE/i.test(String(error?.message))) return null;
      throw error;
    }
    return caseView(sql.caseById.get(row.id));
  }

  /** Closes an open case: state fixed, gave_up, timed_out or owner; note and recommendation clipped. Answers true when it was open. */
  function closeCase(caseId, { state, note = null, recommendation = null } = {}) {
    if (!['fixed', 'gave_up', 'timed_out', 'owner'].includes(state)) throw new Error(`a case closes as fixed, gave_up, timed_out or owner, not ${state}`);
    return sql.closeCase.run({
      id: text(caseId),
      state,
      note: note == null ? null : clipText(note),
      recommendation: recommendation == null ? null : clipText(recommendation),
      closed_at: iso(),
    }).changes > 0;
  }

  const openCaseOfStep = (stepId) => caseView(sql.openOfStep.get(text(stepId)));
  /** Did the step ever have a case (open or closed)? */
  const stepHadCase = (stepId) => !!sql.anyOfStep.get(text(stepId));
  const openCases = () => sql.allOpen.all().map(caseView);
  /** The cases a maintainer session got since `sinceMs` (its hourly cap). */
  const casesOfSessionSince = (conversationId, sinceMs) => Number(sql.openedSince.get(text(conversationId), new Date(sinceMs).toISOString())?.n) || 0;
  const setCaseConversation = (caseId, conversationId) => sql.setCaseConversation.run(text(conversationId), text(caseId)).changes > 0;
  const casesOfRun = (runId) => sql.ofRun.all(text(runId)).map(caseView);
  const caseById = (id) => caseView(sql.caseById.get(text(id)));

  return {
    onSave,
    afterCommit,
    answerCard,
    cardClosed,
    stateOf,
    allowOf,
    resolver,
    allowedRow,
    allowedMaintainer,
    keepSpawnedRow,
    openCase,
    closeCase,
    openCaseOfStep,
    stepHadCase,
    openCases,
    casesOfSessionSince,
    setCaseConversation,
    casesOfRun,
    caseById,
  };
}
