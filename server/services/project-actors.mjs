'use strict';

// The actors of the project service (project-service.mjs): who a write or a
// read comes from, the record of a writer kept in the history and on a slice,
// and the checks of what a writer may do. A pipeline step's session carries
// the step it writes for as `run` (pipeline-project-link.mjs).

import { readLineage } from '../../shared/remote-relay-contract.mjs';

// The longest note on why a caller's line is unknown, in characters.
const LINEAGE_NOTE_MAX = 300;

function text(value) {
  return typeof value === 'string' ? value.trim() : (value == null ? '' : String(value).trim());
}

/**
 * How a note appended by `record` (actorRecord) is signed: the owner; an agent
 * here by its session id; a paired relay's agent by its relay alone, so a
 * third relay's owner page never shows its session (the history keeps it).
 */
export function noteByline(record, { homeRelayId } = {}) {
  if (record?.kind === 'person') return 'the owner';
  const name = text(record?.relayName);
  if (text(record?.relayId) !== text(homeRelayId)) return name ? `agent on ${name}` : 'agent of a paired relay';
  return `agent ${text(record?.conversationId) || 'unknown'}${name ? ` on ${name}` : ''}`;
}

// An older signature of a note by an agent on another relay, at a line start:
// `_<date> <time>Z, agent <session> on <relay>:_`; $1 ends at "agent".
export const AGENT_BYLINE_WITH_SESSION = /^(_\d{4}-\d{2}-\d{2} \d{2}:\d{2}Z, agent) (?:(?!:_)[^\n])+? on (?=(?:(?!:_)[^\n])*:_)/gm;

/**
 * The service's actor helpers. `self`: this relay's id; `fail(code, message,
 * details)` throws the service's error; `errors`: its error codes; `kinds`:
 * the actor kinds it takes; `idMax`: the longest id kept of a step.
 */
export function createProjectActors({ self, fail, errors, kinds, idMax }) {
  function normalizeActor(actor) {
    if (!actor || typeof actor !== 'object' || !kinds.includes(actor.kind)) {
      fail(errors.invalid, 'actor kind must be person, agent, peer or cli', { field: 'actor' });
    }
    const given = text(actor.relayId);
    if (actor.kind === 'person' && given && given !== self) {
      fail(errors.invalid, 'the person writing here is this relay\'s owner; another relay writes as a peer', { field: 'actor.relayId' });
    }
    const relayId = given || (actor.kind === 'person' ? self : '');
    if (!relayId) fail(errors.invalid, 'actor relayId is required', { field: 'actor.relayId' });
    // The owner writing from a paired relay's page (project-owner-peer.mjs):
    // the person still, with the relay the page was open on.
    const viaRelayId = text(actor.viaRelayId);
    if (viaRelayId && actor.kind !== 'person') fail(errors.invalid, 'viaRelayId goes with the person only', { field: 'actor.viaRelayId' });
    if (viaRelayId && viaRelayId === self) fail(errors.invalid, 'viaRelayId names another relay', { field: 'actor.viaRelayId' });
    // A lineage that is missing or not well-formed is not known.
    const lineage = actor.lineage == null ? null : readLineage(actor.lineage);
    return Object.freeze({
      lineage,
      lineageUnknown: actor.lineageUnknown === true || lineage == null,
      // Why the line is unknown, when the caller's relay knows (project-lineage.mjs).
      lineageNote: text(actor.lineageNote).replace(/[\r\n]+/g, ' ').slice(0, LINEAGE_NOTE_MAX),
      kind: actor.kind,
      relayId,
      viaRelayId,
      conversationId: actor.kind === 'person' ? '' : text(actor.conversationId),
      calledAs: text(actor.calledAs),
      relayName: text(actor.relayName),
      rights: new Set(Array.isArray(actor.rights) || actor.rights instanceof Set ? [...actor.rights] : []),
      // An import session's agent: the draft it imports (project-import.mjs).
      importFor: actor.kind === 'agent' && actor.importer === true ? text(actor.importProjectId) : '',
      // A pipeline step's session: the step it writes for (pipeline-project-link.mjs).
      run: actor.kind === 'agent' ? stepOfActor(actor.run) : null,
    });
  }

  /** { runId, stepId, segment } of a pipeline step's writer, or null. */
  function stepOfActor(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const runId = text(raw.runId).slice(0, idMax);
    const segment = text(raw.segment).slice(0, idMax);
    if (!runId || !segment) return null;
    return { runId, stepId: text(raw.stepId).slice(0, idMax), segment };
  }

  function actorRecord(actor) {
    return {
      kind: actor.kind === 'person' ? 'person' : 'agent',
      relayId: actor.relayId,
      conversationId: actor.conversationId || null,
      calledAs: actor.calledAs || null,
      relayName: actor.relayName || '',
      ...(actor.viaRelayId ? { via: actor.viaRelayId } : {}),
      ...(actor.importFor ? { importer: true } : {}),
      ...(actor.run ? { run: actor.run } : {}),
    };
  }

  const isPersonActor = (actor) => actor.kind === 'person';

  function needWriter(actor) {
    if (actor.kind === 'cli') fail(errors.readOnlyCaller, 'the cli token may read projects but not change them');
    if (actor.kind !== 'person' && !actor.conversationId) {
      fail(errors.readOnlyCaller, 'a write needs the calling session');
    }
  }

  function needPerson(actor, what) {
    if (!isPersonActor(actor)) fail(errors.ownerOnly, `${what} is the owner's alone`, { what });
  }

  function needRight(actor, right, what) {
    if (isPersonActor(actor) || actor.importFor || actor.rights.has(right)) return;
    fail(errors.rightRequired, `${what} needs the agent right "${right}"`, { right });
  }

  return { normalizeActor, actorRecord, isPersonActor, needWriter, needPerson, needRight };
}
