'use strict';

// Pipelines on their home relay: the rules over the tables of migration
// 0061 (repositories/pipeline-repository.mjs).
//
// A pipeline is one Markdown file (shared/pipeline-format.mjs), kept as its
// text and as the parsed model. Its key is the header's `pipeline:` and its
// `paused` flag the header's run.paused or the owner's pause switch
// (pipeline-organizer.mjs, migration 0088; `pausedBy` names which): the
// text is the single source of everything else.
// `state` is draft or active. A text that cannot be read is refused in
// every state. A text with property, port, schema, wiring or route problems
// (shared/pipeline-properties.mjs, shared/pipeline-ports.mjs) may be saved
// as a draft, which shows them and cannot be run (`usable: false`); as
// active it is refused.
//
// Calls: a `pipeline` segment calls another pipeline here. Its call
// problems depend on the other pipelines, so they are checked inside the
// write transaction (pipeline-calls.mjs) and stored with the format's. An
// active save with one is refused; a draft keeps them. A save that breaks
// its callers goes through: their stored problems are rewritten in the same
// transaction and the answer's `warnings` name the active ones. A pipeline
// that active pipelines call, or that live runs pin, is not deleted
// (PIPELINE_IN_USE).
//
// Every saved change is a revision: its number, who made it, the whole text
// after it and the unified line diff from the one before. `version` is the
// pipeline's latest revision number. A write may carry the `version` it
// read; when the pipeline changed since, it is refused with
// PIPELINE_CONFLICT in the shape of the projects' conflict (who changed it,
// when, the version now). A write that changes nothing makes no revision.
// Deleting is soft and a revision too; the key is free again afterwards.
// Reverting makes a new revision whose text is the old one.
//
// Every write is one synchronous transaction. After it committed, the repo
// mirror is brought in line (pipeline-mirror.mjs; its state is not part of
// the version) and `onChange({ pipelineId, key, version, action })` is
// called.
//
// The actor of a write is { kind: 'person'|'agent'|'peer'|'cli', relayId,
// conversationId, calledAs, relayName }, as for projects. This service asks
// for no right and reads no grant: who may create or change a pipeline is
// decided by its caller before the write. The cli token and an agent without
// a session may read but write nothing.
//
// A pipeline's controls (shared/pipeline-controls.mjs) keep their values
// here, not in the text: setControls writes them, logs each flip (who, key,
// from, to; the history shows it among the revisions) and tells
// `onChange({ pipelineId, key, version, action: 'control', flips,
// controls })`. A save drops the values of keys the file no longer declares.
//
// "Agents may run and control" (migration 0073) is kept here too, never in
// the text: with it on, agents run the pipeline and control its runs
// without a grant (pipeline-tool.mjs). Only the person sets it
// (setAgentsMayRun). A save, delete or revert by an agent turns it off, on
// the pipeline and on every pipeline here that calls it (directly or
// further up), and records who and when; the owner's saves keep it. Each
// change tells `onChange({ pipelineId, key, version, action:
// 'agents_may_run', agentsMayRun, agentsMayRunChange, agentEditsKeep })`.
//
// The owner's "Agent edits keep agents may run" (migration 0085, off by
// default, setAgentEditsKeep, the person only): with it on, a save of this
// relay's agent or a paired relay whose caller says it holds an edit grant
// (`keepAccess`: a session grant, an Allow once, the pipeline's maintainer;
// a peer: "full" and its owner's grant) leaves the switch as it is. A caller
// keeps its switch only with its own setting on too. Deletes and new
// pipelines never keep. A switch-off raises one owner card per pipeline
// (system `pipeline_access`, Inbox only: "Turn on again", "Show diff"); a
// newer switch-off replaces it, the owner turning the switch on takes it
// back. The answer of the write names the switch-off (`agentsMayRunOff`) or
// the keep (`agentsMayRunKept`) with the rev. The card keeps what it saw of
// each pipeline it names (accessSnapshot): "Turn on again" turns on only the
// ones still as seen, with every pipeline they call.
//
// A pipeline's own scripts (migration 0076) are kept by the script service
// this one makes (pipeline-script-service.mjs, `service.scripts`). The steps
// that name a script are checked against the scripts the pipeline has and
// the platform they run on (`scriptContext`), so every save and every check
// of a stored text reads them, and a script write checks the pipeline again
// (its problems, not its version). A rename rewrites `script: <old>` in the
// text through `change` here, in the script write's transaction.
//
// A pipeline's maintainer (pipeline-maintainer.mjs, `maintainer`): every
// write tells it the saved model inside its transaction, so the owner's
// Allow follows the file (the owner's save allows at once; an agent's save
// that names a new maintainer asks the owner on a card, raised after the
// commit). A pipeline's view carries the maintainer's state.

import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';

import { unifiedLineDiff } from '../../shared/line-diff.mjs';
import { PIPELINE_CHECKS_VERSION, parsePipelineText, pipelineModelDifference, validatePipelineText, writePipelineText } from '../../shared/pipeline-format.mjs';
import { callKeys, isCallProblem } from '../../shared/pipeline-calls.mjs';
import { EXECUTOR_MCP_REGISTRY_PROBLEMS } from '../../shared/pipeline-mcp.mjs';
import { executorMcpModelWarnings, executorMcpRegistryProblems } from '../../shared/pipeline-properties.mjs';
import { createPipelineRepository } from '../repositories/pipeline-repository.mjs';
import { createPipelineCalls, problemsByLine } from './pipeline-calls.mjs';
import { readMirrorFile, syncMirror } from './pipeline-mirror.mjs';
import { declaredControls, switchValue } from '../../shared/pipeline-controls.mjs';
import { PIPELINE_CONTROL_FLIPS_TABLE, PIPELINE_CONTROL_VALUES_TABLE, migratePipelineControls } from '../migrations/0072-pipeline-controls.mjs';
import { PIPELINE_AGENT_ACCESS_TABLE, migratePipelineAgentAccess } from '../migrations/0073-pipeline-agent-access.mjs';
import { migratePipelineScripts } from '../migrations/0076-pipeline-scripts.mjs';
import { PIPELINE_AGENT_EDITS_TABLE, migratePipelineAgentEdits } from '../migrations/0085-pipeline-agent-edits-keep.mjs';
import { PIPELINE_SCRIPT_RENAMED_NOTE, PIPELINE_SCRIPT_STATUS, createPipelineScriptService } from './pipeline-script-service.mjs';
import { createPipelineMaintainer } from './pipeline-maintainer.mjs';
import { PIPELINE_ORG_ERRORS, PIPELINE_ORG_STATUS, createPipelineOrganizer } from './pipeline-organizer.mjs';
import { pipelineFamilies } from './pipeline-org-families.mjs';
import { maintainerRefusedKeys } from '../../shared/pipeline-graph-equal.mjs';

export const PIPELINE_ID_PREFIX = 'ppl_';
// The owner's card when an agent's change turned "Agents may run and control" off (relay-ask-service.mjs).
export const PIPELINE_ACCESS_CARD_SYSTEM = 'pipeline_access';
export const PIPELINE_ACCESS_CARD_OPTIONS = Object.freeze(['Turn on again', 'Show diff']);
export const PIPELINE_STATES = Object.freeze(['draft', 'active']);
export const PIPELINE_ACTOR_KINDS = Object.freeze(['person', 'agent', 'peer', 'cli']);
export const PIPELINE_LIMITS = Object.freeze({
  // UTF-8 bytes of a pipeline's file.
  text: 256 * 1024,
  note: 2_000,
  revisionsPage: 20,
  revisionsPageMax: 200,
});

export const PIPELINE_ERRORS = Object.freeze({
  notFound: 'PIPELINE_NOT_FOUND',
  deleted: 'PIPELINE_DELETED',
  conflict: 'PIPELINE_CONFLICT',
  invalid: 'PIPELINE_INVALID',
  tooLong: 'PIPELINE_TOO_LONG',
  keyTaken: 'PIPELINE_KEY_TAKEN',
  keyReserved: 'PIPELINE_KEY_RESERVED',
  unusable: 'PIPELINE_UNUSABLE',
  inUse: 'PIPELINE_IN_USE',
  revisionNotFound: 'PIPELINE_REVISION_NOT_FOUND',
  readOnlyCaller: 'PIPELINE_READ_ONLY_CALLER',
  mirror: 'PIPELINE_MIRROR',
  controlUnknown: 'PIPELINE_CONTROL_UNKNOWN',
  ownerOnly: 'PIPELINE_OWNER_ONLY',
});

const STATUS = Object.freeze({
  PIPELINE_NOT_FOUND: 404,
  PIPELINE_DELETED: 410,
  PIPELINE_CONFLICT: 409,
  PIPELINE_INVALID: 400,
  PIPELINE_TOO_LONG: 400,
  PIPELINE_KEY_TAKEN: 409,
  PIPELINE_KEY_RESERVED: 400,
  PIPELINE_UNUSABLE: 422,
  PIPELINE_IN_USE: 409,
  PIPELINE_REVISION_NOT_FOUND: 404,
  PIPELINE_READ_ONLY_CALLER: 403,
  PIPELINE_MIRROR: 409,
  PIPELINE_CONTROL_UNKNOWN: 404,
  PIPELINE_OWNER_ONLY: 403,
  // A pipeline's scripts (pipeline-script-service.mjs).
  ...PIPELINE_SCRIPT_STATUS,
  // The organizer and the owner's pause switch (pipeline-organizer.mjs).
  ...PIPELINE_ORG_STATUS,
});

/**
 * Keys a pipeline may not take: the literal paths under /api/pipelines/
 * that are matched before `/:pipelineId`, so such a key could not be
 * addressed by it.
 */
export const RESERVED_PIPELINE_KEYS = Object.freeze(['check', 'schema', 'script-programs']);

function refuseReservedKey(key) {
  if (RESERVED_PIPELINE_KEYS.includes(String(key).toLowerCase())) {
    fail(PIPELINE_ERRORS.keyReserved, `the key ${key} is reserved; choose another`, { key, field: 'pipeline', reserved: [...RESERVED_PIPELINE_KEYS] });
  }
}

export class PipelineError extends Error {
  constructor(code, message, details = {}) {
    super(message || code);
    this.name = 'PipelineError';
    this.code = code;
    this.status = STATUS[code] || 400;
    this.details = details;
  }

  toJSON() {
    return { code: this.code, status: this.status, message: this.message, details: this.details };
  }
}

function fail(code, message, details) {
  throw new PipelineError(code, message, details);
}

const trimmed = (value) => (typeof value === 'string' ? value.trim() : (value == null ? '' : String(value).trim()));
const json = (value) => (value == null ? null : JSON.stringify(value));

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/** A pipeline's file as it is stored: LF line ends, no byte order mark. */
export function normalizePipelineText(text) {
  return String(text ?? '').replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
}

/**
 * @param {object} options
 * @param {object} options.db              better-sqlite3 database (migration 0061 applied)
 * @param {string} options.selfRelayId     this relay's id: the home of the pipelines made here
 * @param {string|object|Function} [options.mirrorRoot]  the folder a relative pipeline cwd is resolved in: the
 *                                         pipeline root (pipeline-root.mjs), or a getter read at each use
 * @param {object} [options.fs]            node:fs, for the mirror
 * @param {Function} [options.onChange]    called after a committed write
 */
export function createPipelineService({
  db,
  repository = createPipelineRepository(db),
  selfRelayId,
  mirrorRoot = null,
  fs = undefined,
  now = () => Date.now(),
  randomId = (prefix) => `${prefix}${randomBytes(9).toString('base64url')}`,
  onChange = null,
  // ({ model, text }) => { problems, warnings }: the names of paired relays the file uses (pipeline-relay-names.mjs).
  relayCheck = null,
  // Where this relay runs its scripts (process.platform): the script checks of a segment (script_program).
  platform = process.platform,
  // () => the MCP server registry (mcp-server-registry.mjs) or null: the checks of executor.mcp that need it.
  mcpServers = null,
  // The maintainer's model and rights (pipeline-maintainer.mjs); without one, one that raises no card.
  maintainer = null,
  // The relay's pipeline cards ({ raise(card) => askId, withdraw(askId) }): the switch-off card; none raises no card.
  cards = null,
  logger = console,
} = {}) {
  if (!db) throw new Error('createPipelineService needs db');
  const self = trimmed(selfRelayId);
  if (!self) throw new Error('createPipelineService needs selfRelayId');
  const repo = repository;
  const calls = createPipelineCalls({ db, repository: repo, now, logger });
  const controls = createPipelineControls({ db, now });
  const access = createPipelineAgentAccess({ db });
  const edits = createPipelineAgentEdits({ db });
  // Pins, tags, Quick switches, the sort and the pause switch: never in the text, no revision.
  const organizer = createPipelineOrganizer({ db, now, randomId, fail });
  migratePipelineScripts(db);
  const maintainers = maintainer || createPipelineMaintainer({ db, selfRelayId: self, now, logger });
  const iso = () => new Date(now()).toISOString();
  // Made below, with its host: the parts of this service it uses.
  let scripts = null;

  /** What the checks of a script segment read: the pipeline's scripts (none for a new one) and the platform. */
  function scriptContext(pipelineId, { rename = null } = {}) {
    return { scripts: pipelineId ? scripts.contextOf(pipelineId, { rename }) : [], platform, ...mcpContext() };
  }

  /** The registry's view of an MCP server by name, or null (no registry, no such server). */
  function mcpServer(name) {
    const registry = typeof mcpServers === 'function' ? mcpServers() : null;
    if (!registry) return null;
    try {
      return registry.get(name) || null;
    } catch {
      return null;
    }
  }

  /** What the executor.mcp checks read: a reader of the registry, when there is one. */
  function mcpContext() {
    return typeof mcpServers === 'function' ? { mcpServer } : {};
  }

  // -- actors ---------------------------------------------------------------

  function writerOf(actor) {
    if (!actor || typeof actor !== 'object' || !PIPELINE_ACTOR_KINDS.includes(actor.kind)) {
      fail(PIPELINE_ERRORS.invalid, 'actor kind must be person, agent, peer or cli', { field: 'actor' });
    }
    if (actor.kind === 'cli') fail(PIPELINE_ERRORS.readOnlyCaller, 'the cli token may read pipelines but not change them');
    const given = trimmed(actor.relayId);
    if (actor.kind === 'person' && given && given !== self) {
      fail(PIPELINE_ERRORS.invalid, 'the person writing here is this relay\'s owner; another relay writes as a peer', { field: 'actor.relayId' });
    }
    const relayId = given || (actor.kind === 'person' ? self : '');
    if (!relayId) fail(PIPELINE_ERRORS.invalid, 'actor relayId is required', { field: 'actor.relayId' });
    const conversationId = trimmed(actor.conversationId) || null;
    if (actor.kind !== 'person' && !conversationId) {
      fail(PIPELINE_ERRORS.readOnlyCaller, 'an agent without a session may read pipelines but not change them');
    }
    const record = {
      kind: actor.kind === 'person' ? 'person' : 'agent',
      relayId,
      conversationId,
      calledAs: trimmed(actor.calledAs) || null,
      relayName: trimmed(actor.relayName),
    };
    // A paired relay's write is stored as an agent's; the mark (not stored) lets its keepAccess count.
    return actor.kind === 'peer' ? Object.defineProperty(record, 'peer', { value: true }) : record;
  }

  // -- reading --------------------------------------------------------------

  function locate(ref, { deleted = false } = {}) {
    const wanted = trimmed(ref);
    if (!wanted) fail(PIPELINE_ERRORS.invalid, 'pipeline is required', { field: 'pipeline' });
    const byId = wanted.startsWith(PIPELINE_ID_PREFIX) ? repo.pipelineById(wanted) : null;
    const row = byId || repo.pipelineByKey(wanted);
    if (row && (!row.deleted_at || deleted)) return row;
    const gone = row || repo.deletedByKey(wanted);
    if (gone) {
      if (deleted) return gone;
      fail(PIPELINE_ERRORS.deleted, 'the pipeline was deleted', { pipelineId: gone.id, key: gone.key, deletedAt: gone.deleted_at });
    }
    return fail(PIPELINE_ERRORS.notFound, 'no such pipeline', { pipeline: wanted });
  }

  function summary(row) {
    const mirror = parseJson(row.mirror_json);
    const pause = row.deleted_at ? { paused: false, epoch: 0 } : organizer.pauseOf(row.id);
    const pausedBy = [...(row.paused ? ['file'] : []), ...(pause.paused ? ['switch'] : [])];
    return {
      id: row.id,
      key: row.key,
      title: row.title,
      state: row.state,
      // The file's run.paused or the owner's switch.
      paused: pausedBy.length > 0,
      pausedBy,
      ...(pause.paused ? { pauseEpoch: pause.epoch } : {}),
      version: row.version,
      homeRelayId: row.home_relay_id,
      createdBy: parseJson(row.created_by_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.deleted_at ? { deletedAt: row.deleted_at } : {}),
      mirror,
      ...access.state(row.id),
      ...edits.state(row.id),
    };
  }

  // A saved text always reads (checked() refuses one that does not), and its
  // problems were stored with it: reading checks nothing again, unless the
  // checks changed since (problems_version). Then the text is checked again
  // in memory; reading writes nothing, the next save stores the new result.
  // The stored call problems stay: they are not the file's alone. The relay
  // names are checked again either way (withRelays).
  function findingsOf(row) {
    if (row.problems_version === PIPELINE_CHECKS_VERSION) return { errors: [], problems: withRelays(row, parseJson(row.problems_json, [])) };
    const result = validatePipelineText(row.text_md, scriptContext(row.id));
    return { errors: result.ok ? [] : result.errors, problems: withRelays(row, withCalls(result.problems, (parseJson(row.problems_json, []) || []).filter(isCallProblem))) };
  }

  // The paired relays the file names are checked again on each read, asking
  // no relay: a pairing made or removed since the save shows at once. So are
  // the MCP servers it names (withMcp).
  function withRelays(row, problems) {
    return withMcp(row, withRelayNames(row, problems));
  }

  // A server whose pipelines flag went off after the save shows at once, and
  // one switched back on loses its problem.
  function withMcp(row, problems) {
    if (typeof mcpServers !== 'function') return problems;
    const kept = (problems || []).filter((problem) => !EXECUTOR_MCP_REGISTRY_PROBLEMS.includes(problem.code));
    const model = parseJson(row.model_json);
    const fresh = executorMcpRegistryProblems(model, mcpServer);
    if (!fresh.length) return kept.length === (problems || []).length ? problems : kept;
    const lineOf = lineOfText(row.text_md);
    return [...kept, ...fresh.map((problem) => ({ line: lineOf(problem.path), ...problem }))].sort(problemsByLine);
  }

  function lineOfText(textMd) {
    try {
      const parsed = parsePipelineText(textMd);
      return parsed.ok ? parsed.lineOf : () => null;
    } catch {
      return () => null;
    }
  }

  function withRelayNames(row, problems) {
    if (typeof relayCheck !== 'function') return problems;
    const model = parseJson(row.model_json);
    const owns = typeof relayCheck.owns === 'function' ? relayCheck.owns : () => false;
    const kept = (problems || []).filter((problem) => !owns(problem, model));
    const fresh = relayCheck({ model, text: row.text_md, read: true })?.problems || [];
    return fresh.length ? [...kept, ...fresh].sort(problemsByLine) : kept;
  }

  /** The file's problems with the call problems, in the order of the file. */
  function withCalls(problems, callProblems) {
    return callProblems.length ? [...problems, ...callProblems].sort(problemsByLine) : problems;
  }

  function view(row) {
    const { errors, problems } = findingsOf(row);
    const model = parseJson(row.model_json);
    const maintainerState = row.deleted_at ? null : maintainers.stateOf(row.id, model);
    return {
      ...summary(row),
      // Its maintainer: allowed, waiting for the owner's Allow, denied or with problems.
      ...(maintainerState ? { maintainer: maintainerState } : {}),
      controls: controls.state(row.id, model),
      text: row.text_md,
      model,
      // Its own scripts without their code (pipeline-script-service.mjs listOf).
      scripts: scripts.listOf(row, { deleted: false }),
      errors,
      problems,
      // Only a pipeline without problems can be run.
      usable: errors.length === 0 && problems.length === 0,
    };
  }

  function revisionSummary(row) {
    return {
      rev: row.rev,
      action: row.action,
      actor: parseJson(row.actor_json),
      note: row.note || '',
      at: row.created_at,
    };
  }

  // -- the mirror -----------------------------------------------------------

  const mirrorRootNow = () => (typeof mirrorRoot === 'function' ? mirrorRoot() : mirrorRoot);

  function mirrorOf(row, { at = null, ...options } = {}) {
    const model = parseJson(row.model_json);
    const previous = parseJson(row.mirror_json);
    const next = row.deleted_at ? previous : syncMirror({
      model, text: row.text_md, previous, root: mirrorRootNow(), ...(fs ? { fs } : {}), at: at || iso(), rev: row.version, ...options,
    });
    if (json(next) !== json(previous)) {
      try {
        repo.setMirror(row.id, json(next));
      } catch (error) {
        logger?.warn?.(`[pipelines] could not store the mirror state of ${row.key}: ${error?.message || error}`);
      }
    }
    return next;
  }

  // -- the write frame ------------------------------------------------------

  /** After a write committed: the maintainer's card raised or withdrawn (pipeline-maintainer.mjs afterCommit). */
  function afterMaintainer(followUp) {
    if (!followUp) return;
    try {
      maintainers.afterCommit(followUp);
    } catch (error) {
      logger?.warn?.(`[pipelines] the maintainer's Allow card was not handled: ${error?.message || error}`);
    }
  }

  function tell(change) {
    if (typeof onChange !== 'function') return;
    try {
      onChange(change);
    } catch (error) {
      logger?.warn?.(`[pipelines] onChange failed: ${error?.message || error}`);
    }
  }

  function checkVersion(expected, row) {
    if (expected == null) return;
    const wanted = Number(expected);
    if (!Number.isInteger(wanted)) fail(PIPELINE_ERRORS.invalid, 'version must be an integer', { field: 'version' });
    if (wanted === row.version) return;
    const last = repo.lastRevision(row.id);
    const by = last ? parseJson(last.actor_json) : null;
    const at = last ? last.created_at : null;
    const who = !by ? 'someone' : by.kind === 'person' ? 'the owner'
      : `session ${by.conversationId || '?'}${by.relayName ? ` on relay "${by.relayName}"` : ''}`;
    fail(PIPELINE_ERRORS.conflict, `the pipeline changed since version ${wanted} (now ${row.version}): changed by ${who}${at ? ` at ${at}` : ''}; re-read and retry if still valid`, {
      pipelineId: row.id,
      state: row.state,
      version: row.version,
      by,
      at,
    });
  }

  function noteOf(value) {
    const note = trimmed(value);
    if (note.length > PIPELINE_LIMITS.note) fail(PIPELINE_ERRORS.tooLong, `note is longer than ${PIPELINE_LIMITS.note} characters`, { field: 'note', max: PIPELINE_LIMITS.note });
    return note || null;
  }

  function stateOf(value, fallback) {
    if (value == null) return fallback;
    if (!PIPELINE_STATES.includes(value)) fail(PIPELINE_ERRORS.invalid, `state must be ${PIPELINE_STATES.join(' or ')}`, { field: 'state' });
    return value;
  }

  /** The text checked for saving in `state`: its normal form and its model. `context`: scriptContext's. */
  function checked(textInput, state, context) {
    const text = normalizePipelineText(textInput);
    if (!text.trim()) fail(PIPELINE_ERRORS.invalid, 'text is required', { field: 'text' });
    if (Buffer.byteLength(text, 'utf8') > PIPELINE_LIMITS.text) fail(PIPELINE_ERRORS.tooLong, `the pipeline file is larger than ${PIPELINE_LIMITS.text} bytes`, { field: 'text', max: PIPELINE_LIMITS.text });
    const result = validatePipelineText(text, context);
    if (!result.ok) {
      const first = result.errors[0];
      fail(PIPELINE_ERRORS.unusable, `the pipeline file cannot be read: line ${first.line}: ${first.message}${result.errors.length > 1 ? ` (and ${result.errors.length - 1} more)` : ''}`, {
        errors: result.errors, problems: [],
      });
    }
    if (state === 'active') refuseProblems(result.problems);
    return { text, model: result.model, problems: result.problems };
  }

  function refuseProblems(problems) {
    if (!problems.length) return;
    const first = problems[0];
    fail(PIPELINE_ERRORS.unusable, `an active pipeline must be free of problems: ${first.line ? `line ${first.line}: ` : ''}${first.message}${problems.length > 1 ? ` (and ${problems.length - 1} more)` : ''}; save it as a draft to keep working on it`, {
      errors: [], problems,
    });
  }

  /**
   * A maintainer_gate is answered by the maintainer: an active pipeline with
   * one needs its maintainer named and allowed (the Allow is the owner's).
   * Asked inside the save's transaction, after the maintainer's onSave.
   */
  function refuseGateWithoutMaintainer(pipelineId, model, state) {
    if (state !== 'active') return;
    const gates = Object.entries(model?.segments && typeof model.segments === 'object' ? model.segments : {}).filter(([, segment]) => segment?.type === 'maintainer_gate').map(([key]) => key);
    if (!gates.length) return;
    const found = maintainers.stateOf(pipelineId, model);
    if (found?.state === 'allowed') return;
    fail(PIPELINE_ERRORS.unusable, `an active pipeline with the maintainer_gate ${gates.join(', ')} needs its maintainer allowed (${found?.message || 'no maintainer named'}); save it as a draft, let the owner allow the maintainer, then make it active`, {
      errors: [], problems: [], segments: gates,
    });
  }

  /**
   * The call check of a save, inside its transaction: refuses an active one
   * with call problems; answers the problems to store and the warnings.
   */
  function checkCalls({ id, key, previousKey = null, model, text, state, problems }) {
    const found = calls.checkSave({ id, key, previousKey, model, text, state });
    if (state === 'active') refuseProblems(found.problems);
    const relays = typeof relayCheck === 'function' ? relayCheck({ model, text }) : null;
    if (relays?.problems?.length) {
      if (state === 'active') refuseProblems(relays.problems);
      problems = [...problems, ...relays.problems].sort(problemsByLine);
    }
    const lineOf = lineOfText(text);
    const mcp = executorMcpModelWarnings(model, typeof mcpServers === 'function' ? mcpServer : null).map((warning) => ({ line: lineOf(warning.path), ...warning }));
    return { problems: withCalls(problems, found.problems), callers: found.callers, warnings: [...found.warnings, ...(relays?.warnings || []), ...mcp] };
  }

  /** A delete inside its transaction: refused while the pipeline is in use; else its callers' problems are rewritten. */
  function checkDelete(row) {
    const using = calls.inUse(row.id);
    if (using.callers.length || using.runs.length) {
      const parts = [
        using.callers.length ? `the active pipeline${using.callers.length > 1 ? 's' : ''} ${using.callers.join(', ')} call${using.callers.length > 1 ? '' : 's'} it` : '',
        using.runs.length ? `${using.runs.length} run${using.runs.length > 1 ? 's' : ''} not ended use${using.runs.length > 1 ? '' : 's'} it (${using.runs.map((run) => `${run.pipelineKey} #${run.seq}`).join(', ')})` : '',
      ].filter(Boolean);
      fail(PIPELINE_ERRORS.inUse, `the pipeline ${row.key} is in use: ${parts.join('; ')}; change or draft the callers, or let the runs end, first`, {
        pipelineId: row.id, key: row.key, callers: using.callers, runs: using.runs,
      });
    }
    const found = calls.checkSave({ id: row.id, key: row.key, deleted: true });
    return { callers: found.callers, warnings: found.warnings };
  }

  /**
   * One change of an existing pipeline: `next(row)` answers { text, state,
   * action, note, deleted }. The text is read and checked before the
   * transaction (the checks never run while the database is locked); the
   * transaction then writes only if the row is still the one checked, else
   * the change is made again on the row as it is now. `during(row, record)`
   * runs first inside the transaction, also when the text stays (a script
   * rename), and `rename` makes the checks read that script's new name.
   */
  function change(actorInput, ref, version, next, { during = null, rename = null, maintainerAllow = false, asMaintainer = false, keepAccess = false } = {}) {
    const record = writerOf(actorInput);
    const at = iso();
    let result = null;
    for (let attempt = 0; !result; attempt += 1) {
      const seen = locate(ref);
      checkVersion(version, seen);
      const wanted = next(seen);
      const state = wanted.state ?? seen.state;
      const ready = wanted.deleted
        ? { text: seen.text_md, model: parseJson(seen.model_json), problems: parseJson(seen.problems_json, []) }
        : checked(wanted.text ?? seen.text_md, state, scriptContext(seen.id, { rename }));
      const newKey = wanted.deleted ? seen.key : ready.model.pipeline;
      ready.diff = unifiedLineDiff(seen.text_md, ready.text, { oldLabel: `${seen.key} (revision ${seen.version})`, newLabel: `${newKey} (revision ${seen.version + 1})` });
      result = db.transaction(() => {
        const row = locate(ref);
        if (row.id !== seen.id || row.version !== seen.version) {
          // Changed in between: the caller's version decides, else try again.
          checkVersion(version, row);
          if (attempt >= 2) {
            fail(PIPELINE_ERRORS.conflict, 'the pipeline kept changing while this change was checked; re-read and retry', {
              pipelineId: row.id, state: row.state, version: row.version, by: null, at: null,
            });
          }
          return null;
        }
        return write(row, wanted, state, ready);
      }).immediate();
    }
    if (result.unchanged) return { ok: true, pipelineId: result.row.id, key: result.row.key, state: result.row.state, version: result.row.version, unchanged: true, ...(during ? { problems: result.problems } : {}) };
    const { row, warnings } = result;
    afterMaintainer(result.maintainer);
    const mirror = mirrorOf(row, { at });
    tell({ pipelineId: row.id, key: row.key, version: row.version, action: result.action });
    const accessFields = afterAgentEdit(result.agentEdit);
    return { ok: true, pipelineId: row.id, key: row.key, state: row.state, version: row.version, rev: row.version, mirror, ...(warnings.length ? { warnings } : {}), ...(during ? { problems: result.problems } : {}), ...accessFields };

    function write(row, wanted, state, ready) {
      const { text, model, diff } = ready;
      if (during) during(row, record);
      const key = wanted.deleted ? row.key : model.pipeline;
      const found = wanted.deleted
        ? { problems: ready.problems, ...checkDelete(row) }
        : checkCalls({ id: row.id, key, previousKey: row.key, model, text, state, problems: ready.problems });
      const { problems } = found;
      // The pipeline's maintainer edits prompts and texts; the owner's keys stay the owner's.
      const refused = asMaintainer && !wanted.deleted ? maintainerRefusedKeys(parseJson(row.model_json, {}), model) : [];
      if (refused.length) fail(PIPELINE_ERRORS.ownerOnly, `the maintainer may not change ${refused.join(', ')}: that stays the owner's`, { keys: refused });
      if (!wanted.deleted && text === row.text_md && state === row.state) {
        // Nothing to save, but problems found under older checks (or before a script rename) are replaced.
        if (row.problems_version !== PIPELINE_CHECKS_VERSION || during) repo.setProblems(row.id, json(problems), PIPELINE_CHECKS_VERSION);
        return { row, unchanged: true, problems };
      }
      if (key.toLowerCase() !== row.key.toLowerCase()) {
        refuseReservedKey(key);
        const holder = repo.pipelineByKey(key);
        if (holder && holder.id !== row.id) fail(PIPELINE_ERRORS.keyTaken, `the key ${key} belongs to another pipeline`, { key, pipelineId: holder.id });
      }
      calls.writeCallers(found.callers);
      const rev = row.version + 1;
      repo.updatePipeline({
        id: row.id,
        key,
        title: wanted.deleted ? row.title : (typeof model.title === 'string' ? model.title : ''),
        text_md: text,
        model_json: json(model),
        problems_json: json(problems),
        problems_version: wanted.deleted ? row.problems_version : PIPELINE_CHECKS_VERSION,
        state,
        paused: wanted.deleted ? row.paused : (model.run?.paused === true ? 1 : 0),
        version: rev,
        updated_at: at,
        deleted_at: wanted.deleted ? at : null,
      });
      // A control the file no longer declares loses its value: renamed, it starts at its default.
      if (!wanted.deleted) controls.prune(row.id, model);
      // The organizer's rows: a delete drops them all, a save the Quick switches of controls gone from the file.
      if (wanted.deleted) organizer.dropFor(row.id);
      else organizer.pruneControls(row.id, model);
      repo.insertRevision({
        pipeline_id: row.id,
        rev,
        action: wanted.action,
        actor_json: json(record),
        text_md: text,
        diff_text: diff,
        note: wanted.note ?? null,
        created_at: at,
      });
      // An agent's change: no other agent runs it (or a caller of it) unasked any more, unless the owner lets it keep.
      const agentEdit = agentEditAccess(row, key, record, at, { keepAccess, rev, deleted: wanted.deleted === true });
      const maintainerFollowUp = maintainers.onSave({ pipelineId: row.id, key, model: wanted.deleted ? null : model, record, at, ownerAllow: maintainerAllow === true });
      if (!wanted.deleted) refuseGateWithoutMaintainer(row.id, model, state);
      return { row: repo.pipelineById(row.id), action: wanted.action, warnings: found.warnings, agentEdit, problems, maintainer: maintainerFollowUp };
    }
  }

  // -- a pipeline's scripts ---------------------------------------------------

  /**
   * Inside a script write's transaction: the pipeline's problems checked
   * again with its scripts as they are now and stored (its version, text and
   * history stay). The call problems stored with it are kept (they are not
   * the file's alone), the relay names checked again. Answers the problems.
   */
  function recheckProblems(row) {
    const result = validatePipelineText(row.text_md, scriptContext(row.id));
    if (!result.ok) return parseJson(row.problems_json, []) || [];
    let problems = withCalls(result.problems, (parseJson(row.problems_json, []) || []).filter(isCallProblem));
    const relays = typeof relayCheck === 'function' ? relayCheck({ model: result.model, text: row.text_md })?.problems || [] : [];
    if (relays.length) problems = [...problems, ...relays].sort(problemsByLine);
    repo.setProblems(row.id, json(problems), PIPELINE_CHECKS_VERSION);
    return problems;
  }

  /**
   * A script rename's pipeline part: `script: <from>` becomes `script: <to>`
   * in the text (written over it, so every other line stays) as one revision
   * with the note "script renamed"; `during` renames the script in the same
   * transaction. Without a segment that names it the text stays and no
   * revision is made. `version` is the pipeline's as read.
   */
  function renameScriptRefs(actorInput, ref, version, { from, to, id }, during, { keepAccess = false } = {}) {
    return change(actorInput, ref, version, (row) => {
      const model = parseJson(row.model_json);
      let hits = 0;
      for (const segment of Object.values(model?.segments && typeof model.segments === 'object' ? model.segments : {})) {
        if (segment && typeof segment === 'object' && segment.type === 'script' && segment.script === from) {
          segment.script = to;
          hits += 1;
        }
      }
      if (!hits) return { text: row.text_md, action: 'update', note: PIPELINE_SCRIPT_RENAMED_NOTE };
      const text = writePipelineText(model, { base: row.text_md });
      const back = parsePipelineText(text);
      const lost = back.ok ? pipelineModelDifference(model, back.model) : 'the text';
      if (lost) fail(PIPELINE_ERRORS.invalid, `the pipeline text cannot be rewritten for the new script name: ${lost}`, { field: 'name' });
      return { text, action: 'update', note: PIPELINE_SCRIPT_RENAMED_NOTE };
    }, { during, rename: { id, name: to }, keepAccess });
  }

  scripts = createPipelineScriptService({
    db,
    now,
    randomId,
    host: {
      locate,
      writerOf,
      fail,
      invalid: PIPELINE_ERRORS.invalid,
      conflict: PIPELINE_ERRORS.conflict,
      noteOf,
      modelOf: (row) => parseJson(row.model_json),
      recheck: recheckProblems,
      // An agent's script write: no other agent runs the pipeline (or a caller of it) unasked any more, unless kept.
      agentEdited: (row, record, at, { keepAccess = false, script = null } = {}) => agentEditAccess(row, row.key, record, at, { keepAccess, rev: row.version, script }),
      afterAgentEdit: (outcome) => afterAgentEdit(outcome),
      renameRefs: renameScriptRefs,
      tell,
    },
  });

  // -- agents may run and control -------------------------------------------

  function tellAccess(row) {
    tell({ pipelineId: row.id, key: row.key, version: row.version, action: 'agents_may_run', ...access.state(row.id), ...edits.state(row.id) });
  }

  const byOf = (record) => (record?.kind === 'person'
    ? { kind: 'person' }
    : { kind: 'agent', relayId: record?.relayId || null, conversationId: record?.conversationId || null, ...(record?.relayName ? { relayName: record.relayName } : {}) });

  /**
   * Inside an agent's write (a save, revert, delete, new pipeline or script
   * write): the switch goes off on the changed pipeline and on every pipeline
   * here that calls it, directly or further up (by its key before and after
   * the write). With `keepAccess` (the caller checked this relay's agent
   * holds an edit grant for it, or is its maintainer) and the owner's
   * "Agent edits keep agents may run" on, the changed pipeline keeps it, and
   * so does each caller whose own setting is on (a paired relay's write
   * too, as pipeline-tool allows). A delete and a new pipeline never keep. The switch-off card is prepared
   * here (one per pipeline: a newer switch-off replaces it; a delete takes it
   * back) and raised after the commit (afterAgentEdit). It keeps a snapshot
   * per pipeline it names (`seen`, accessSnapshot). A pipeline carried over
   * from the replaced card keeps its old snapshot but for the changed
   * pipeline's entry and the keys new to it: what changed besides, unseen by
   * the owner, still counts against it when the card is answered.
   * Answers { pipelineId, key, rev, script, off: [row], kept, card } (off
   * and kept empty for the person's write).
   */
  function agentEditAccess(row, key, record, at, { keepAccess = false, rev = row.version, script = null, deleted = false } = {}) {
    const outcome = { pipelineId: row.id, key, rev, script, off: [], kept: false, card: null };
    if (record.kind === 'person') return outcome;
    const editedKeeps = !deleted && keepAccess === true && (record.relayId === self || record.peer === true) && edits.keeps(row.id);
    const offIds = [];
    if (access.anyOn()) {
      const seen = new Set();
      const queue = [{ id: row.id, key }, { id: row.id, key: row.key }];
      while (queue.length) {
        const next = queue.shift();
        if (seen.has(next.key)) continue;
        seen.add(next.key);
        if (editedKeeps && edits.keeps(next.id)) {
          if (next.id === row.id && access.state(row.id).agentsMayRun) outcome.kept = true;
        } else if (access.turnOff(next.id, record, at) && !offIds.includes(next.id)) {
          offIds.push(next.id);
        }
        for (const callerKey of calls.callsOf(next.key, null).calledBy) {
          const caller = repo.pipelineByKey(callerKey);
          if (caller && !caller.deleted_at) queue.push({ id: caller.id, key: caller.key });
        }
      }
    }
    outcome.off = offIds.map((id) => repo.pipelineById(id)).filter(Boolean);
    const open = edits.offCard(row.id);
    const withdraw = open?.cardId ? [open.cardId] : [];
    if (deleted) {
      if (open) edits.setOffCard(row.id, null);
      outcome.card = withdraw.length ? { pipelineId: row.id, withdraw, raise: null } : null;
      return outcome;
    }
    // The card names what is still off of the open one and what this write turned off.
    const ids = [...new Set([...(Array.isArray(open?.ids) ? open.ids : []), ...offIds])].filter((id) => {
      const found = repo.pipelineById(id);
      return found && !found.deleted_at && !access.state(id).agentsMayRun;
    });
    if (!ids.length) {
      if (open) edits.setOffCard(row.id, null);
      outcome.card = withdraw.length ? { pipelineId: row.id, withdraw, raise: null } : null;
      return outcome;
    }
    if (!offIds.length && !open) return outcome;
    const editedKey = key.toLowerCase();
    const seen = {};
    for (const id of ids) {
      const now = accessSnapshot([id, row.id]);
      if (!Array.isArray(open?.ids) || !open.ids.includes(id) || offIds.includes(id)) {
        seen[id] = now;
        continue;
      }
      // Carried over: a card stored without snapshots has none to keep, and its pipeline stays off.
      const before = open.seen?.[id];
      if (!before || typeof before !== 'object') continue;
      seen[id] = Object.fromEntries(Object.entries(now).map(([name, state]) => [name, name === editedKey || !Object.hasOwn(before, name) ? state : before[name]]));
    }
    // A replacement card keeps the base, what the owner last accepted.
    const span = !open ? { base: accessBase(row.id, rev, script), saves: 1 } : open.base ? { base: open.base, saves: open.saves + (open.at !== at) } : {};
    const stored = { cardId: null, token: randomId('pac_'), rev, ...(script ? { script } : {}), ids, seen, ...span, by: byOf(record), at };
    edits.setOffCard(row.id, stored);
    outcome.card = { pipelineId: row.id, key, withdraw, raise: stored };
    return outcome;
  }

  /**
   * What a switch-off card sees of the pipelines `ids` (not deleted) and of
   * every pipeline here they call, directly or further down: by lower-case
   * key, "<id>@<version>" and each of its scripts' "<id>@<version>", or ''
   * for a called key no pipeline holds. Two snapshots are equal while none
   * of these pipelines, their scripts or the keys they call changed.
   */
  function accessSnapshot(ids) {
    const out = new Map();
    const queue = ids.map((id) => repo.pipelineById(id)).filter((found) => found && !found.deleted_at).map((found) => ({ key: found.key, found }));
    while (queue.length) {
      const { key, found } = queue.shift();
      const name = key.toLowerCase();
      if (out.has(name)) continue;
      if (!found) {
        out.set(name, '');
        continue;
      }
      const parts = scripts.listOf(found).map((script) => `${script.id}@${script.version}`).sort();
      out.set(name, [`${found.id}@${found.version}`, ...parts].join(' '));
      for (const called of callKeys(parseJson(found.model_json, {}) || {})) {
        const child = repo.pipelineByKey(called);
        queue.push({ key: child ? child.key : called, found: child });
      }
    }
    return Object.fromEntries(out);
  }

  const sameSnapshot = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([name, state]) => Object.hasOwn(b, name) && b[name] === state);

  /** The keys of the pipelines `id` calls, directly or further down, that an agent's change turned off (none of `but`), joined, or ''. */
  function heldBy(id, but = []) {
    const out = [];
    for (const name of Object.keys(accessSnapshot([id]))) {
      const found = repo.pipelineByKey(name);
      const state = found && found.id !== id && !but.includes(found.id) ? access.state(found.id) : null;
      if (state && !state.agentsMayRun && state.agentsMayRunChange?.reason === 'agent_edit') out.push(found.key);
    }
    return keyList(out);
  }

  const keyList = (keys) => (keys.length > 4 ? `${keys.slice(0, 3).join(', ')} and ${keys.length - 3} more` : keys.join(', '));
  /** Every key while they fit in about 300 characters, else as many as fit and "and N more". */
  function allKeys(keys) {
    let n = keys.length;
    while (n > 1 && keys.slice(0, n).join(', ').length > 300) n -= 1;
    return n < keys.length ? `${keys.slice(0, n).join(', ')} and ${keys.length - n} more` : keys.join(', ');
  }

  /** The rows of a switch-off card's pipelines, the changed one first. */
  function cardRows(pipelineId, ids) {
    return [pipelineId, ...ids.filter((id) => id !== pipelineId)].filter((id) => ids.includes(id)).map((id) => repo.pipelineById(id)).filter(Boolean);
  }

  function conversationTitle(id) {
    if (!id) return '';
    try {
      return trimmed(db.prepare('SELECT title FROM conversations WHERE id = ?').get(id)?.title);
    } catch {
      return '';
    }
  }

  /** A new card's base: the rev and the script revs before the write (0: no such script then). */
  function accessBase(id, rev, script) {
    const was = Object.fromEntries(scripts.listOf(repo.pipelineById(id)).map((entry) => [entry.id, entry.version]));
    if (!script) return { rev: rev - 1, scripts: was };
    was[script.id] = script.version - 1;
    try {
      if (scripts.revision(id, script.id, was[script.id]).action === 'delete') was[script.id] = 0;
    } catch { /* the script's first revision */ }
    return { rev, scripts: was };
  }

  /** The card's diff, base to now: the text and each script that differs. `whole`: no base to read, so all of the current text. */
  function cardDiff(pipelineId, stored) {
    const row = repo.pipelineById(pipelineId);
    const base = stored.base;
    const old = base?.rev > 0 ? repo.revision(pipelineId, base.rev) : null;
    let whole = !base || (base.rev > 0 && !old);
    const live = scripts.listOf(row);
    const was = whole ? {} : base.scripts || {};
    const parts = [[old?.text_md, row.text_md, row.key, base?.rev, row.version]];
    for (const id of new Set([...Object.keys(was), ...live.map((entry) => entry.id)])) {
      const now = live.find((entry) => entry.id === id);
      const before = was[id] ? scripts.revisionCode(id, was[id]) : null;
      if (was[id] && !before) whole = true;
      if ((now?.version || 0) !== (was[id] || 0)) parts.push([before?.code, now && scripts.revisionCode(id, now.version)?.code, (now || before)?.name, was[id], now?.version]);
    }
    const diff = parts.map(([a, b, name, from, to]) => unifiedLineDiff(whole ? '' : a || '', b || '', { oldLabel: `${name} (revision ${(!whole && from) || 0})`, newLabel: `${name} (revision ${to || 0})` }));
    // What changed, for the card's lines: "kid rev 2 to rev 4", "script s new at rev 1", "script t rev 3 deleted".
    const spans = parts.map(([, , name, from, to], index) => {
      const what = index ? `script ${name}` : name;
      if ((from || 0) === (to || 0)) return '';
      if (!from) return `${what} new at rev ${to}`;
      return to ? `${what} rev ${from} to rev ${to}` : `${what} rev ${from} deleted`;
    }).filter(Boolean);
    return { whole, diff: diff.filter(Boolean).join('\n'), spans };
  }

  function cardText(pipelineId, key, stored) {
    const rows = cardRows(pipelineId, stored.ids);
    const keys = rows.map((entry) => entry.key);
    const what = stored.script?.name ? `script ${stored.script.name} (rev ${stored.script.version}) of pipeline ${key}` : `pipeline ${key} (rev ${stored.rev})`;
    const by = stored.by || {};
    const who = by.relayId && by.relayId !== self
      ? `an agent of the paired relay ${by.relayName || by.relayId}`
      : `the agent of session ${conversationTitle(by.conversationId) || by.conversationId || '?'}`;
    const question = `An agent's change to ${what} turned Agents may run off`.slice(0, 480);
    const { diff, whole, spans } = cardDiff(pipelineId, stored);
    const holds = new Map();
    for (const entry of rows) {
      const by = heldBy(entry.id, stored.ids);
      if (by) holds.set(by, [...(holds.get(by) || []), entry.key]);
    }
    // The card's own pipeline holds a caller when an earlier card's answer left that caller off: turning it on closes this card.
    const holdLine = ([by, held]) => (by === key
      ? `${keyList(held)} stay${held.length > 1 ? '' : 's'} off: ${held.length > 1 ? 'they call' : 'it calls'} ${key}, this card's pipeline, still off. Turning ${key} on closes this card; then turn ${keyList(held)} on on ${held.length > 1 ? 'their pages' : 'its page'}.`
      : `${keyList(held)} stay${held.length > 1 ? '' : 's'} off: ${by} ${by.includes(',') ? 'are' : 'is'} off with unreviewed agent changes. Turn ${by} on first.`);
    const held = [...holds];
    const since = spans.length ? keyList(spans) : `rev ${stored.base?.rev}`;
    let head = [
      `Changed by ${who}.`,
      `Agents now need a grant again to run or control ${allKeys(keys)}.`,
      // Many holders would push the rest off the card.
      ...held.slice(0, 3).map(holdLine),
      ...(held.length > 3 ? [`And ${held.length - 3} more held back by other pipelines that are off.`] : []),
      `Turn on again: agents may run and control ${keys.length > 1 ? `these ${keys.length}` : 'it'} without a grant again (only while ${key} is still at rev ${stored.rev}${stored.script ? ` and the script at rev ${stored.script.version}` : ''}). A pipeline that changed after the card was raised, or that calls one that did, stays off.`,
      whole ? 'The revisions from before the switch went off are gone: below is the full current text and scripts.' : `Below: all changes since the switch went off (${since}), ${stored.saves} agent save(s).`,
    ].join('\n');
    // A diff that does not fit is cut: the card says so first, where no cut reaches it.
    const notice = whole
      ? `Text clipped: read all of ${key} (rev ${stored.rev}) and its scripts on its page.`
      : `Diff clipped. ${stored.saves} agent save(s): ${since}. Open History${spans.length > 1 ? ' and the scripts\' history' : ''} to see everything.`;
    if (diff.length > 1988 - head.length) head = `${notice}\n${head}`;
    const room = 1990 - head.length;
    const clipped = diff && room > 40 ? (diff.length > room - 2 ? `${diff.slice(0, room - 4)}\n…` : diff) : '';
    return { question, detail: (clipped ? `${head}\n\n${clipped}` : head).slice(0, 1990) };
  }

  /** After the commit: the old card withdrawn, the new one raised and its id kept (or taken back when stale). */
  function raiseAccessCard(followUp) {
    if (!followUp) return null;
    for (const cardId of followUp.withdraw || []) {
      try { cards?.withdraw?.(cardId); } catch (error) { logger?.warn?.(`[pipelines] the agents-may-run card ${cardId} was not withdrawn: ${error?.message || error}`); }
    }
    const stored = followUp.raise;
    if (!stored || !cards?.raise) return null;
    const row = repo.pipelineById(followUp.pipelineId);
    if (!row) return null;
    let cardId = null;
    try {
      const { question, detail } = cardText(row.id, row.key, stored);
      cardId = cards.raise({
        conversationId: '',
        system: PIPELINE_ACCESS_CARD_SYSTEM,
        pipelineId: row.id,
        question,
        options: [...PIPELINE_ACCESS_CARD_OPTIONS],
        detail,
        ref: { key: row.key, rev: stored.rev, ...(stored.base?.rev > 0 ? { baseRev: stored.base.rev } : {}), ...(stored.script ? { scriptId: stored.script.id, scriptName: stored.script.name, scriptRev: stored.script.version } : {}) },
      }) || null;
    } catch (error) {
      logger?.warn?.(`[pipelines] the agents-may-run card for ${row.key} was not raised: ${error?.message || error}`);
    }
    if (!cardId) return null;
    const kept = db.transaction(() => {
      const open = edits.offCard(row.id);
      if (!open || open.token !== stored.token || open.cardId) return false;
      edits.setOffCard(row.id, { ...open, cardId });
      return true;
    }).immediate();
    if (!kept) {
      try { cards.withdraw?.(cardId); } catch {}
      return null;
    }
    return cardId;
  }

  /**
   * After an agent's write committed: the browsers hear each switch turned
   * off, the card is raised, and the write's answer gets `agentsMayRunOff`
   * ({ pipelines: [{ id, key }], rev, note }) or `agentsMayRunKept` ({ rev,
   * note }), or both (a caller without the setting went off).
   */
  function afterAgentEdit(outcome) {
    if (!outcome) return {};
    const cardId = raiseAccessCard(outcome.card);
    const told = new Set();
    for (const off of outcome.off) {
      told.add(off.id);
      tellAccess(repo.pipelineById(off.id) || off);
    }
    if (outcome.card && !told.has(outcome.pipelineId)) {
      const row = repo.pipelineById(outcome.pipelineId);
      if (row) tellAccess(row);
    }
    const fields = {};
    const where = outcome.script?.name ? `script ${outcome.script.name} (rev ${outcome.script.version}) of ${outcome.key}` : `${outcome.key} rev ${outcome.rev}`;
    if (outcome.off.length) {
      const keys = outcome.off.map((entry) => entry.key);
      fields.agentsMayRunOff = {
        pipelines: outcome.off.map((entry) => ({ id: entry.id, key: entry.key })),
        rev: outcome.rev,
        ...(outcome.script ? { script: outcome.script } : {}),
        note: `This save (${where}) turned "Agents may run and control" off on ${keys.join(', ')}: agents need a grant again to run or control ${keys.length > 1 ? 'them' : 'it'} until the owner turns it back on${cardId ? '; the owner got a card' : ''}.`,
      };
    }
    if (outcome.kept) {
      fields.agentsMayRunKept = {
        rev: outcome.rev,
        ...(outcome.script ? { script: outcome.script } : {}),
        note: `"Agents may run and control" stays on for ${outcome.key} (${where}): the owner lets saves by agents with an edit grant keep it.`,
      };
    }
    return fields;
  }

  /**
   * The owner answered a `pipeline_access` card. "Turn on again" turns the
   * switch on for each of the card's pipelines still off whose snapshot on
   * the card (accessSnapshot) is what it is now; the others stay off and
   * the log names them. So nothing is turned on once the changed pipeline
   * (or a script of it) is past the card's rev, and a caller with a change
   * the card never showed, its own or of a pipeline it calls, stays off.
   * A pipeline that calls one an agent's change turned off (heldBy) stays
   * off too, and the card comes again for those, naming the holders.
   * "Show diff" answered from elsewhere (a bot's button) raises the card
   * again: the web Inbox opens the diff without answering. Answers true when
   * the card was this service's.
   */
  function accessCardAnswered(ask) {
    const cardId = trimmed(ask?.id);
    if (!cardId || ask?.system !== PIPELINE_ACCESS_CARD_SYSTEM) return false;
    const pipelineId = edits.byCard(cardId);
    if (!pipelineId) return true;
    const choice = (trimmed(ask.choice) || trimmed(ask.answer)).toLowerCase();
    const turnOn = ask.status === 'answered' && choice === PIPELINE_ACCESS_CARD_OPTIONS[0].toLowerCase();
    const showDiff = ask.status === 'answered' && choice === PIPELINE_ACCESS_CARD_OPTIONS[1].toLowerCase();
    const at = iso();
    const done = db.transaction(() => {
      const open = edits.offCard(pipelineId);
      if (!open || open.cardId !== cardId) return null;
      if (showDiff) {
        const again = { ...open, cardId: null, token: randomId('pac_') };
        edits.setOffCard(pipelineId, again);
        return { again };
      }
      edits.setOffCard(pipelineId, null);
      if (!turnOn) return { on: [] };
      const record = { kind: 'person', relayId: self, conversationId: null, card: cardId };
      const on = [];
      let changed = [];
      let held = {};
      // Again once one went on: it may have held another back.
      for (let more = true; more;) {
        more = false;
        changed = [];
        held = {};
        for (const id of Array.isArray(open.ids) ? open.ids : []) {
          const found = repo.pipelineById(id);
          if (!found || found.deleted_at || access.state(id).agentsMayRun) continue;
          const seen = open.seen?.[id];
          const by = heldBy(id);
          if (!seen || typeof seen !== 'object' || !sameSnapshot(seen, accessSnapshot([id, pipelineId]))) changed.push(found.key);
          else if (by) held[id] = `${found.key} stays off: ${by} is off with unreviewed agent changes`;
          else if (access.set(id, true, record, at, 'owner')) more = on.push(id) > 0;
        }
      }
      // Held back: the card comes again and names the holder.
      const again = Object.keys(held).length ? { ...open, ids: Object.keys(held), cardId: null, token: randomId('pac_') } : null;
      if (again) edits.setOffCard(pipelineId, again);
      return { on, changed, again, held: Object.values(held) };
    }).immediate();
    if (!done) return true;
    if (done.again) raiseAccessCard({ pipelineId, withdraw: [], raise: done.again });
    if (!done.on) return true;
    if (done.held.length) logger?.info?.(`[pipelines] the agents-may-run card ${cardId}: ${done.held.join('; ')}`);
    if (done.changed?.length) logger?.info?.(`[pipelines] the agents-may-run card ${cardId} was answered after a newer change: ${done.changed.join(', ')} stayed off`);
    for (const id of done.on || []) {
      const row = repo.pipelineById(id);
      if (row) tellAccess(row);
    }
    if (!(done.on || []).includes(pipelineId)) {
      const row = repo.pipelineById(pipelineId);
      if (row) tellAccess(row);
    }
    return true;
  }

  /** A `pipeline_access` card closed without an answer (withdrawn elsewhere): the pipeline keeps no card. */
  function accessCardClosed(ask) {
    const cardId = trimmed(ask?.id);
    if (!cardId || ask?.system !== PIPELINE_ACCESS_CARD_SYSTEM) return false;
    const pipelineId = edits.byCard(cardId);
    if (!pipelineId) return true;
    db.transaction(() => {
      const open = edits.offCard(pipelineId);
      if (open?.cardId === cardId) edits.setOffCard(pipelineId, null);
    }).immediate();
    return true;
  }

  /**
   * The owner's "Agents may run and control" (`on`: true or false). Only
   * the person: an agent or another relay is refused (PIPELINE_OWNER_ONLY).
   * Turning it on takes the pipeline's switch-off card back.
   * Answers { ok, pipelineId, key, changed, agentsMayRun, agentsMayRunChange }.
   */
  function setAgentsMayRun(actorInput, ref, on) {
    if (actorInput?.kind !== 'person') fail(PIPELINE_ERRORS.ownerOnly, 'only the owner sets whether agents may run and control a pipeline, on its page', { field: 'agentsMayRun' });
    const record = writerOf(actorInput);
    if (typeof on !== 'boolean') fail(PIPELINE_ERRORS.invalid, 'on must be true or false', { field: 'on' });
    const { row, changed, withdraw } = db.transaction(() => {
      const current = locate(ref);
      const done = access.set(current.id, on, record, iso(), 'owner');
      const open = on ? edits.offCard(current.id) : null;
      if (open) edits.setOffCard(current.id, null);
      return { row: current, changed: done, withdraw: open?.cardId ? [open.cardId] : [] };
    }).immediate();
    if (withdraw.length) raiseAccessCard({ pipelineId: row.id, withdraw, raise: null });
    if (changed || withdraw.length) tellAccess(row);
    return { ok: true, pipelineId: row.id, key: row.key, changed, ...access.state(row.id) };
  }

  /**
   * The owner's "Agent edits keep agents may run" (`on`: true or false), off
   * by default. Only the person: an agent or another relay is refused
   * (PIPELINE_OWNER_ONLY); no tool sets it. Answers { ok, pipelineId, key,
   * changed, agentEditsKeep, agentEditsKeepChange }.
   */
  function setAgentEditsKeep(actorInput, ref, on) {
    if (actorInput?.kind !== 'person') fail(PIPELINE_ERRORS.ownerOnly, 'only the owner sets whether agent edits keep agents may run, on the pipeline\'s page', { field: 'agentEditsKeep' });
    const record = writerOf(actorInput);
    if (typeof on !== 'boolean') fail(PIPELINE_ERRORS.invalid, 'on must be true or false', { field: 'on' });
    const { row, changed } = db.transaction(() => {
      const current = locate(ref);
      return { row: current, changed: edits.setKeep(current.id, on, byOf(record), iso()) };
    }).immediate();
    if (changed) tellAccess(row);
    const state = edits.state(row.id);
    return { ok: true, pipelineId: row.id, key: row.key, changed, agentEditsKeep: state.agentEditsKeep, ...(state.agentEditsKeepChange ? { agentEditsKeepChange: state.agentEditsKeepChange } : {}) };
  }

  // -- the operations -------------------------------------------------------

  /**
   * A new pipeline from its file (`text`), or an empty draft from `key` and
   * `title`. `state` defaults to draft. `maintainerAllow` as for update.
   */
  /**
   * The owner's pause switch (`on`: true or false). Only the person
   * (PIPELINE_ORG_OWNER_ONLY). It changes no text, version, revision or
   * mirror; it tells onChange `pause` or `resume`, so runs and triggers
   * follow as after a pause in the file. Switching off while the file pauses
   * is refused (PIPELINE_PAUSED_IN_FILE).
   * Answers { ok, pipelineId, key, changed, paused, pausedBy }.
   */
  function setOwnerPause(actorInput, ref, on) {
    orgOwner(actorInput);
    const record = writerOf(actorInput);
    const { row, changed } = db.transaction(() => {
      const current = locate(ref);
      return { row: current, changed: organizer.setPause(actorInput, current.id, on, { filePaused: !!current.paused, record }) };
    }).immediate();
    const after = summary(repo.pipelineById(row.id));
    if (changed) tell({ pipelineId: row.id, key: row.key, version: row.version, action: on ? 'pause' : 'resume', paused: after.paused, pausedBy: after.pausedBy });
    return { ok: true, pipelineId: row.id, key: row.key, changed, paused: after.paused, pausedBy: after.pausedBy };
  }

  // -- the organizer (pipeline-organizer.mjs): the owner's, never in the text --

  /** Agents and other relays are refused before any lookup. */
  function orgOwner(actorInput) {
    if (actorInput?.kind !== 'person') fail(PIPELINE_ORG_ERRORS.ownerOnly, 'only the owner arranges pipelines and flips the pause switch, in the Pipelines view', {});
  }

  /** The overview's own facts ({ quick, sort, tagCounts, groups?, families }), or null without migration 0088. */
  function organizerOverview() {
    const base = organizer.overview();
    if (!base) return null;
    const heads = repo.listPipelines({ deleted: false }).map((row) => ({ id: row.id, key: row.key, model: parseJson(row.model_json, {}) }));
    return { ...base, families: pipelineFamilies(heads) };
  }

  /** Pins or unpins a pipeline, replaces its tags and/or moves it into a group: { pinned?, tags?, groupId? }. */
  function organize(actorInput, ref, body = {}) {
    orgOwner(actorInput);
    return organizer.setPipeline(actorInput, locate(ref), body);
  }

  /**
   * An agent's organize_pipelines (pipeline-org-agents.mjs): `tags` { pipeline ref: whole new list },
   * `move` { pipeline, group: ref or null }, `createGroup` (a name), `renameGroup` ({ group, name }).
   */
  function organizeAsAgent(actorInput, { tags = {}, move, createGroup, renameGroup } = {}) {
    if (actorInput?.kind !== 'agent') fail(PIPELINE_ORG_ERRORS.ownerOnly, 'organize_pipelines is for this relay\'s agents', {});
    return organizer.organizeAsAgent(actorInput, {
      createGroup,
      renameGroup,
      move: move ? { row: locate(move.pipeline), group: move.group } : undefined,
      tags: Object.entries(tags).map(([ref, list]) => ({ row: locate(ref), tags: list })),
    });
  }

  /** The Quick switches bar: { add: { pipelineId, kind, controlKey? } } or { remove: entryId }. */
  function organizeQuick(actorInput, body = {}) {
    orgOwner(actorInput);
    if (body.add && typeof body.add === 'object') {
      const row = locate(body.add.pipelineId);
      return organizer.addQuick(actorInput, row, parseJson(row.model_json, {}), body.add);
    }
    if (body.remove != null) return organizer.removeQuick(actorInput, body.remove);
    return fail(PIPELINE_ERRORS.invalid, 'give add or remove', { field: 'add' });
  }

  function create(actorInput, opts = {}) {
    const record = writerOf(actorInput);
    const state = stateOf(opts.state, 'draft');
    const note = noteOf(opts.note);
    let source = opts.text;
    if (source == null) {
      const key = trimmed(opts.key).toLowerCase();
      if (!key) fail(PIPELINE_ERRORS.invalid, 'text or key is required', { field: 'text' });
      source = writePipelineText({ pipeline: key, ...(trimmed(opts.title) ? { title: trimmed(opts.title) } : {}), version: 1 });
    }
    const { text, model, problems: fileProblems } = checked(source, state, scriptContext(null));
    if (opts.text != null && opts.key != null && trimmed(opts.key).toLowerCase() !== model.pipeline) {
      fail(PIPELINE_ERRORS.invalid, `key ${trimmed(opts.key)} differs from the file's pipeline: ${model.pipeline}`, { field: 'key' });
    }
    refuseReservedKey(model.pipeline);
    const diff = unifiedLineDiff('', text, { oldLabel: '/dev/null', newLabel: `${model.pipeline} (revision 1)` });
    const at = iso();
    const { row, warnings, agentEdit, maintainerFollowUp } = db.transaction(() => {
      const holder = repo.pipelineByKey(model.pipeline);
      if (holder) fail(PIPELINE_ERRORS.keyTaken, `a pipeline with the key ${model.pipeline} exists already`, { key: model.pipeline, pipelineId: holder.id });
      const found = checkCalls({ id: null, key: model.pipeline, model, text, state, problems: fileProblems });
      let id = '';
      for (let attempt = 0; attempt < 8 && !id; attempt += 1) {
        const candidate = randomId(PIPELINE_ID_PREFIX);
        if (!repo.pipelineById(candidate)) id = candidate;
      }
      if (!id) throw new Error('could not make a free pipeline id');
      repo.insertPipeline({
        id,
        key: model.pipeline,
        title: typeof model.title === 'string' ? model.title : '',
        text_md: text,
        model_json: json(model),
        problems_json: json(found.problems),
        problems_version: PIPELINE_CHECKS_VERSION,
        state,
        paused: model.run?.paused === true ? 1 : 0,
        home_relay_id: self,
        created_by_json: json(record),
        created_at: at,
        updated_at: at,
      });
      repo.insertRevision({
        pipeline_id: id,
        rev: 1,
        action: 'create',
        actor_json: json(record),
        text_md: text,
        diff_text: diff,
        note,
        created_at: at,
      });
      calls.writeCallers(found.callers);
      const made = repo.pipelineById(id);
      // An agent's new pipeline may take a key others already call: those callers stop being run unasked.
      // A new pipeline never keeps: there is no edit grant for it yet.
      const agentEdit = agentEditAccess(made, made.key, record, at, { keepAccess: false, rev: 1 });
      const maintainerFollowUp = maintainers.onSave({ pipelineId: id, key: made.key, model, record, at, ownerAllow: opts.maintainerAllow === true });
      refuseGateWithoutMaintainer(id, model, state);
      return { row: made, warnings: found.warnings, agentEdit, maintainerFollowUp };
    }).immediate();
    afterMaintainer(maintainerFollowUp);
    const mirror = mirrorOf(row, { at });
    tell({ pipelineId: row.id, key: row.key, version: 1, action: 'create' });
    const accessFields = afterAgentEdit(agentEdit);
    return { ok: true, pipelineId: row.id, key: row.key, state: row.state, version: 1, rev: 1, mirror, ...(warnings.length ? { warnings } : {}), ...accessFields };
  }

  /** A pipeline whole: its text, model, errors and problems with their lines, and its mirror state. */
  function read(ref, { deleted = false } = {}) {
    return view(locate(ref, { deleted }));
  }

  /** Every pipeline not deleted (`deleted: true`: those too), without the texts. */
  function list({ deleted = false } = {}) {
    const org = deleted || !organizer.available() ? null : organizer.orgById();
    return repo.listPipelines({ deleted }).map((row) => {
      const { errors, problems } = findingsOf(row);
      const model = parseJson(row.model_json);
      // The header's use line (for agents), when it has one.
      const use = typeof model?.use === 'string' ? model.use.trim() : '';
      return {
        ...summary(row),
        problemCount: errors.length + problems.length,
        controls: controls.state(row.id, model),
        ...(use ? { use } : {}),
        ...(org && !row.deleted_at ? { org: org.get(row.id) || { pinned: null, tags: [] } } : {}),
      };
    });
  }

  /**
   * Changes a pipeline: a new `text`, or a changed `model` (written over the
   * current text, so untouched lines and comments stay), and/or its `state`.
   * `version` is the version the caller read. `maintainerAllow: true` only
   * from the owner's own save routes: a person's save allows the maintainer
   * it names only then (pipeline-maintainer.mjs).
   */
  function update(actorInput, ref, opts = {}) {
    if (opts.text != null && opts.model != null) fail(PIPELINE_ERRORS.invalid, 'give text or model, not both', { field: 'model' });
    const note = noteOf(opts.note);
    return change(actorInput, ref, opts.version, (row) => {
      let text = opts.text ?? null;
      if (opts.model != null) {
        try {
          text = writePipelineText(opts.model, { base: row.text_md });
        } catch (error) {
          fail(PIPELINE_ERRORS.invalid, `the model cannot be written: ${error?.message || error}`, { field: 'model' });
        }
        // The file must give back the model sent: never save one that lost a part of it.
        const back = parsePipelineText(text);
        const lost = back.ok ? pipelineModelDifference(opts.model, back.model) : '';
        if (lost) fail(PIPELINE_ERRORS.invalid, `the model cannot be written as a file without a change: ${lost}`, { field: 'model' });
      }
      return { text, state: stateOf(opts.state, row.state), action: 'update', note };
    }, { maintainerAllow: opts.maintainerAllow === true, asMaintainer: opts.asMaintainer === true, keepAccess: opts.keepAccess === true });
  }

  const notByMaintainer = (opts, what) => {
    if (opts.asMaintainer === true) fail(PIPELINE_ERRORS.ownerOnly, `the maintainer may not ${what} the pipeline: that stays the owner's`, { action: what });
  };

  /** Deletes a pipeline softly: a last revision, the row kept, the key free again. */
  function remove(actorInput, ref, opts = {}) {
    notByMaintainer(opts, 'delete');
    const note = noteOf(opts.note);
    return change(actorInput, ref, opts.version, () => ({ deleted: true, action: 'delete', note }));
  }

  /** A new revision whose text is that of revision `rev`. */
  function revert(actorInput, ref, opts = {}) {
    notByMaintainer(opts, 'revert');
    const rev = Number(opts.rev);
    if (!Number.isInteger(rev) || rev < 1) fail(PIPELINE_ERRORS.invalid, 'rev must be a revision number', { field: 'rev' });
    const note = noteOf(opts.note);
    return change(actorInput, ref, opts.version, (row) => {
      const old = repo.revision(row.id, rev);
      if (!old) fail(PIPELINE_ERRORS.revisionNotFound, `the pipeline has no revision ${rev}`, { pipelineId: row.id, rev });
      return { text: old.text_md, state: stateOf(opts.state, row.state), action: 'revert', note: note || `Reverted to revision ${rev}` };
    }, { keepAccess: opts.keepAccess === true });
  }

  /**
   * A page of the history, newest first: { revisions, flips, nextBefore };
   * `before` is a revision number. `flips` are the control sets of the
   * page's time span (from its oldest revision on; the first page up to
   * now), newest first: { key, from, to, actor, at }.
   */
  function revisions(ref, { before = null, limit = PIPELINE_LIMITS.revisionsPage, deleted = true } = {}) {
    const row = locate(ref, { deleted });
    const size = Math.min(Math.max(1, Number(limit) || PIPELINE_LIMITS.revisionsPage), PIPELINE_LIMITS.revisionsPageMax);
    const from = Number.isInteger(Number(before)) && Number(before) > 0 ? Number(before) : row.version + 1;
    const rows = repo.revisionsBefore(row.id, from, size + 1);
    const page = rows.slice(0, size);
    const nextBefore = rows.length > size ? page[page.length - 1].rev : null;
    const upper = from <= row.version ? repo.revision(row.id, from)?.created_at || null : null;
    const lower = nextBefore !== null ? page[page.length - 1].created_at : null;
    return {
      pipelineId: row.id,
      version: row.version,
      revisions: page.map((entry) => ({ ...revisionSummary(entry), changed: entry.diff_length > 0 })),
      flips: controls.flips(row.id, { after: lower, before: upper }),
      nextBefore,
    };
  }

  /** The controls a pipeline declares with their values here. */
  function controlsOf(ref) {
    const row = locate(ref);
    return controls.state(row.id, parseJson(row.model_json));
  }

  /**
   * A control's value for a run: `model` is the revision the run reads
   * (its declarations and defaults), the value the one kept here. Null
   * when that revision declares no such control.
   */
  function controlValue(pipelineId, key, model) {
    return controls.valueOf(pipelineId, model, key);
  }

  /**
   * A control as the pipeline's head declares it, with its value here
   * ({ key, type, title, default, value }), or null when the head declares no
   * such control any more (removed or renamed by a later save): nobody can
   * flip it then, as setControls takes only the head's keys.
   */
  function headControl(pipelineId, key) {
    const row = locate(pipelineId, { deleted: true });
    return controls.state(row.id, parseJson(row.model_json)).find((control) => control.key === key) || null;
  }

  /**
   * Sets controls of a pipeline (`values`: { key: on | off | true | false }),
   * all or none: a key the pipeline does not declare refuses the whole set.
   * The caller has checked the right. A set to the value a control has
   * changes nothing and logs nothing. Answers { ok, pipelineId, key,
   * changed: [{ key, title, from, to, changed }], controls }.
   */
  function setControls(actorInput, ref, values) {
    const record = writerOf(actorInput);
    const wanted = [];
    for (const [rawKey, rawValue] of Object.entries(values && typeof values === 'object' && !Array.isArray(values) ? values : {})) {
      const key = trimmed(rawKey);
      const value = switchValue(rawValue);
      if (!key) fail(PIPELINE_ERRORS.invalid, 'control is required (its key under controls:)', { field: 'control' });
      if (!value) fail(PIPELINE_ERRORS.invalid, `control ${key}: a switch is set to on or off`, { field: 'value', control: key });
      wanted.push([key, value]);
    }
    if (!wanted.length) fail(PIPELINE_ERRORS.invalid, 'no control to set', { field: 'controls' });
    const { row, done } = db.transaction(() => {
      const current = locate(ref);
      const model = parseJson(current.model_json);
      const known = new Set(controls.state(current.id, model).map((entry) => entry.key));
      const unknown = wanted.map(([key]) => key).filter((key) => !known.has(key));
      if (unknown.length) {
        fail(PIPELINE_ERRORS.controlUnknown, `the pipeline declares no control ${unknown.join(', ')}; nothing was changed`, { pipelineId: current.id, control: unknown[0], known: [...known] });
      }
      return { row: current, done: wanted.map(([key, value]) => controls.set(current.id, model, key, value, record)) };
    }).immediate();
    const state = controls.state(row.id, parseJson(row.model_json));
    const changed = done.map(({ key, title, from, to, changed: flipped }) => ({ key, title, from, to, changed: flipped }));
    const flipped = done.filter((entry) => entry.changed);
    if (flipped.length) {
      tell({
        pipelineId: row.id,
        key: row.key,
        version: row.version,
        action: 'control',
        flips: flipped.map(({ key, title, from, to, at }) => ({ key, title, from, to, at, by: record.kind })),
        controls: state,
      });
    }
    return { ok: true, pipelineId: row.id, key: row.key, changed, controls: state };
  }

  /** One control: setControls with one key; answers { ok, pipelineId, key, control, controls }. */
  function setControl(actorInput, ref, key, value) {
    const answer = setControls(actorInput, ref, { [trimmed(key)]: value });
    return { ok: true, pipelineId: answer.pipelineId, key: answer.key, control: answer.changed[0], controls: answer.controls };
  }

  /** One revision with its text and its diff from the revision before. */
  /** One revision; `from` (an earlier rev): its diff from that rev instead of the one before (an access card's base). */
  function revision(ref, rev, { deleted = true, from = null } = {}) {
    const row = locate(ref, { deleted });
    const found = repo.revision(row.id, Number(rev));
    if (!found) fail(PIPELINE_ERRORS.revisionNotFound, `the pipeline has no revision ${rev}`, { pipelineId: row.id, rev });
    const old = Number.isInteger(from) && from > 0 && from < found.rev - 1 ? repo.revision(row.id, from) : null;
    const diff = old ? unifiedLineDiff(old.text_md || '', found.text_md || '', { oldLabel: `${row.key} (revision ${from})`, newLabel: `${row.key} (revision ${found.rev})` }) : found.diff_text;
    return { pipelineId: row.id, ...revisionSummary(found), text: found.text_md, diff, ...(old ? { from } : {}) };
  }

  /** Looks at the mirror file without writing it: the state, with `mirror_changed` when it was edited on disk. */
  function checkMirror(ref) {
    const row = locate(ref);
    return { pipelineId: row.id, version: row.version, mirror: mirrorOf(row, { write: false }) };
  }

  /** "Import from file": the mirror file as it is on disk becomes a new revision. */
  function importMirror(actorInput, ref, opts = {}) {
    writerOf(actorInput);
    const row = locate(ref);
    const file = readMirrorFile({ model: parseJson(row.model_json), root: mirrorRootNow(), ...(fs ? { fs } : {}) });
    if (file.warning) fail(PIPELINE_ERRORS.mirror, file.warning.message, { pipelineId: row.id, warning: file.warning });
    const note = noteOf(opts.note) || 'Imported from the mirror file';
    const answer = change(actorInput, ref, opts.version, (current) => ({ text: file.text, state: stateOf(opts.state, current.state), action: 'import', note }));
    // The file equals the text now, also when that made no revision.
    return answer.unchanged ? { ...answer, mirror: mirrorOf(locate(ref)) } : answer;
  }

  /**
   * "Overwrite file": the pipeline's text replaces whatever is at the mirror
   * path. With `version` (the one the caller read), a pipeline changed since
   * is refused with PIPELINE_CONFLICT: a stale editor never writes the file.
   */
  function overwriteMirror(actorInput, ref, opts = {}) {
    writerOf(actorInput);
    const row = locate(ref);
    checkVersion(opts.version, row);
    if (typeof parseJson(row.model_json)?.mirror !== 'string') fail(PIPELINE_ERRORS.mirror, 'the pipeline has no mirror path', { pipelineId: row.id });
    const mirror = mirrorOf(row, { force: true });
    if (mirror?.warning) fail(PIPELINE_ERRORS.mirror, mirror.warning.message, { pipelineId: row.id, warning: mirror.warning });
    return { ok: true, pipelineId: row.id, version: row.version, mirror };
  }

  /** read_pipeline's call fields of a read view: { calls: [key], calledBy: [key] }. */
  function callsOf(view) {
    return calls.callsOf(view.key, view.model);
  }

  return {
    create,
    read,
    callsOf,
    list,
    update,
    remove,
    revert,
    revisions,
    revision,
    controlsOf,
    controlValue,
    headControl,
    setControl,
    setControls,
    setAgentsMayRun,
    setAgentEditsKeep,
    setOwnerPause,
    organizerOverview,
    organize,
    organizeQuick,
    organizeAsAgent,
    organizeOrder: (actorInput, body = {}) => organizer.setOrder(actorInput, body),
    organizeSort: (actorInput, sort) => organizer.setSort(actorInput, sort),
    organizeGroups: (actorInput, body = {}) => organizer.setGroup(actorInput, body),
    /** The organizer's own parts: tagsOf (what a later copy carries), available. */
    organizer,
    /** The owner answered or closed a `pipeline_access` card (pipeline-parts.mjs). */
    accessCardAnswered,
    accessCardClosed,
    checkMirror,
    importMirror,
    overwriteMirror,
    /** The pipeline's own scripts (pipeline-script-service.mjs). */
    scripts,
    /** The pipelines' maintainers: Allow cards, rights, cases (pipeline-maintainer.mjs). */
    maintainer: maintainers,
    /** The check context of a pipeline's scripts, for a text checked without saving (the check route). */
    scriptContext: (ref) => scriptContext(locate(ref).id),
    /** The check context of a text that is no saved pipeline yet: the executor.mcp checks alone. */
    draftContext: () => mcpContext(),
  };
}

// -- controls -----------------------------------------------------------------

/**
 * The values of a pipeline's controls on this relay (migration 0072), kept by
 * the service above, which checks who may set them and tells the change.
 *
 * - A control the file declares reads its stored value, else its default.
 * - A stored value whose key the file no longer declares is never read, and
 *   `prune` removes it when the file is saved: a renamed control starts at
 *   its default.
 * - Each set that changes a value is one flip entry (who, key, from, to);
 *   a set to the value it has writes nothing.
 */
export const PIPELINE_CONTROL_LIMITS = Object.freeze({ flipsPage: 200 });

export function createPipelineControls({ db, now = () => Date.now() } = {}) {
  if (!db) throw new Error('createPipelineControls needs db');
  migratePipelineControls(db);
  const iso = () => new Date(now()).toISOString();
  const sql = {
    values: db.prepare(`SELECT key, value, updated_at, updated_by_json FROM ${PIPELINE_CONTROL_VALUES_TABLE} WHERE pipeline_id = ?`),
    value: db.prepare(`SELECT value FROM ${PIPELINE_CONTROL_VALUES_TABLE} WHERE pipeline_id = ? AND key = ?`),
    upsert: db.prepare(`INSERT INTO ${PIPELINE_CONTROL_VALUES_TABLE} (pipeline_id, key, value, updated_at, updated_by_json)
      VALUES (@pipeline_id, @key, @value, @updated_at, @updated_by_json)
      ON CONFLICT (pipeline_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by_json = excluded.updated_by_json`),
    remove: db.prepare(`DELETE FROM ${PIPELINE_CONTROL_VALUES_TABLE} WHERE pipeline_id = ? AND key = ?`),
    flip: db.prepare(`INSERT INTO ${PIPELINE_CONTROL_FLIPS_TABLE} (pipeline_id, key, from_value, to_value, actor_json, created_at)
      VALUES (@pipeline_id, @key, @from_value, @to_value, @actor_json, @created_at)`),
    flips: db.prepare(`SELECT id, key, from_value, to_value, actor_json, created_at FROM ${PIPELINE_CONTROL_FLIPS_TABLE}
      WHERE pipeline_id = @pipeline_id AND (@after IS NULL OR created_at >= @after) AND (@before IS NULL OR created_at < @before)
      ORDER BY created_at DESC, id DESC LIMIT @limit`),
  };

  /** The controls `model` declares with their values here: [{ key, type, title, default, value, updatedAt?, updatedBy? }]. */
  function state(pipelineId, model) {
    const stored = new Map(sql.values.all(pipelineId).map((row) => [row.key, row]));
    return declaredControls(model).map((control) => {
      const row = stored.get(control.key);
      const value = switchValue(row?.value) || control.default;
      return { ...control, value, ...(row ? { updatedAt: row.updated_at, updatedBy: parseJson(row.updated_by_json, null) } : {}) };
    });
  }

  /** One control's value ('on', 'off'), or null when `model` declares no such control. */
  function valueOf(pipelineId, model, key) {
    const control = declaredControls(model).find((entry) => entry.key === key);
    if (!control) return null;
    return switchValue(sql.value.get(pipelineId, key)?.value) || control.default;
  }

  /**
   * Sets a declared control (inside the caller's transaction, if any):
   * { key, title, from, to, changed }. `value` is already a switch value.
   */
  function set(pipelineId, model, key, value, actor) {
    const control = declaredControls(model).find((entry) => entry.key === key);
    if (!control) return null;
    const from = valueOf(pipelineId, model, key);
    if (from === value) return { key, title: control.title, from, to: value, changed: false };
    const at = iso();
    const actorJson = JSON.stringify(actor || {});
    sql.upsert.run({ pipeline_id: pipelineId, key, value, updated_at: at, updated_by_json: actorJson });
    sql.flip.run({ pipeline_id: pipelineId, key, from_value: from, to_value: value, actor_json: actorJson, created_at: at });
    return { key, title: control.title, from, to: value, changed: true, at };
  }

  /** Removes the stored values of keys `model` no longer declares; answers their keys. */
  function prune(pipelineId, model) {
    const keep = new Set(declaredControls(model).map((control) => control.key));
    const gone = sql.values.all(pipelineId).map((row) => row.key).filter((key) => !keep.has(key));
    for (const key of gone) sql.remove.run(pipelineId, key);
    return gone;
  }

  /** Flip entries, newest first, with `after` <= created_at < `before` (ISO times, each optional). */
  function flips(pipelineId, { after = null, before = null, limit = PIPELINE_CONTROL_LIMITS.flipsPage } = {}) {
    return sql.flips.all({ pipeline_id: pipelineId, after, before, limit: Math.max(1, Math.min(Number(limit) || 1, PIPELINE_CONTROL_LIMITS.flipsPage)) })
      .map((row) => ({ key: row.key, from: row.from_value, to: row.to_value, actor: parseJson(row.actor_json, null), at: row.created_at }));
  }

  return { state, valueOf, set, prune, flips };
}

// -- agents may run and control ---------------------------------------------

/**
 * A pipeline's "Agents may run and control" switch (migration 0073), kept
 * by the service above, which checks who may set it.
 *
 * - No row: off. `state(id)` answers `{ agentsMayRun }`, with
 *   `agentsMayRunChange: { on, at, by, reason }` (reason `owner` or
 *   `agent_edit`) once it was ever set.
 * - `turnOff` is an agent edit's: it writes only when the switch is on.
 */
export function createPipelineAgentAccess({ db } = {}) {
  if (!db) throw new Error('createPipelineAgentAccess needs db');
  migratePipelineAgentAccess(db);
  const sql = {
    get: db.prepare(`SELECT agents_may_run, updated_at, updated_by_json, reason FROM ${PIPELINE_AGENT_ACCESS_TABLE} WHERE pipeline_id = ?`),
    anyOn: db.prepare(`SELECT 1 AS on_ FROM ${PIPELINE_AGENT_ACCESS_TABLE} WHERE agents_may_run = 1 LIMIT 1`),
    upsert: db.prepare(`INSERT INTO ${PIPELINE_AGENT_ACCESS_TABLE} (pipeline_id, agents_may_run, updated_at, updated_by_json, reason)
      VALUES (@pipeline_id, @agents_may_run, @updated_at, @updated_by_json, @reason)
      ON CONFLICT (pipeline_id) DO UPDATE SET agents_may_run = excluded.agents_may_run, updated_at = excluded.updated_at,
        updated_by_json = excluded.updated_by_json, reason = excluded.reason`),
  };

  function state(pipelineId) {
    const row = sql.get.get(pipelineId);
    if (!row) return { agentsMayRun: false };
    return {
      agentsMayRun: row.agents_may_run === 1,
      agentsMayRunChange: { on: row.agents_may_run === 1, at: row.updated_at, by: parseJson(row.updated_by_json, null), reason: row.reason },
    };
  }

  /** Sets it; true when that changed it. */
  function set(pipelineId, on, actor, at, reason) {
    if (state(pipelineId).agentsMayRun === on) return false;
    sql.upsert.run({ pipeline_id: pipelineId, agents_may_run: on ? 1 : 0, updated_at: at, updated_by_json: JSON.stringify(actor || {}), reason });
    return true;
  }

  function turnOff(pipelineId, actor, at) {
    return state(pipelineId).agentsMayRun ? set(pipelineId, false, actor, at, 'agent_edit') : false;
  }

  /** Whether any pipeline has it on (an agent edit looks no further otherwise). */
  function anyOn() {
    return !!sql.anyOn.get();
  }

  return { state, set, turnOff, anyOn };
}

/**
 * A pipeline's "Agent edits keep agents may run" owner setting and the open
 * card of the last agent edit that turned its switch off (migration 0085),
 * kept by the service above, which checks who may set it.
 *
 * - No row: off, no card. `state(id)` answers `{ agentEditsKeep }`, with
 *   `agentEditsKeepChange: { on, at, by }` once it was ever set, and
 *   `agentsMayRunCard: true` while a switch-off card is open.
 * - `offCard(id)`: `{ cardId, token, rev, script?, ids, by, at }` or null.
 */
export function createPipelineAgentEdits({ db } = {}) {
  if (!db) throw new Error('createPipelineAgentEdits needs db');
  migratePipelineAgentEdits(db);
  const sql = {
    get: db.prepare(`SELECT keep, keep_at, keep_by_json, off_card_json FROM ${PIPELINE_AGENT_EDITS_TABLE} WHERE pipeline_id = ?`),
    setKeep: db.prepare(`INSERT INTO ${PIPELINE_AGENT_EDITS_TABLE} (pipeline_id, keep, keep_at, keep_by_json) VALUES (@pipeline_id, @keep, @keep_at, @keep_by_json)
      ON CONFLICT (pipeline_id) DO UPDATE SET keep = excluded.keep, keep_at = excluded.keep_at, keep_by_json = excluded.keep_by_json`),
    setCard: db.prepare(`INSERT INTO ${PIPELINE_AGENT_EDITS_TABLE} (pipeline_id, off_card_json) VALUES (@pipeline_id, @off_card_json)
      ON CONFLICT (pipeline_id) DO UPDATE SET off_card_json = excluded.off_card_json`),
    byCard: db.prepare(`SELECT pipeline_id FROM ${PIPELINE_AGENT_EDITS_TABLE} WHERE json_valid(off_card_json) AND json_extract(off_card_json, '$.cardId') = ?`),
  };

  function state(pipelineId) {
    const row = sql.get.get(pipelineId);
    const card = parseJson(row?.off_card_json, null);
    return {
      agentEditsKeep: row?.keep === 1,
      ...(row?.keep_at ? { agentEditsKeepChange: { on: row.keep === 1, at: row.keep_at, by: parseJson(row.keep_by_json, null) } } : {}),
      ...(card?.cardId ? { agentsMayRunCard: true } : {}),
    };
  }

  const keeps = (pipelineId) => sql.get.get(pipelineId)?.keep === 1;

  /** Sets the owner setting; true when that changed it. */
  function setKeep(pipelineId, on, actor, at) {
    if (keeps(pipelineId) === on) return false;
    sql.setKeep.run({ pipeline_id: pipelineId, keep: on ? 1 : 0, keep_at: at, keep_by_json: JSON.stringify(actor || {}) });
    return true;
  }

  function offCard(pipelineId) {
    const card = parseJson(sql.get.get(pipelineId)?.off_card_json, null);
    return card && typeof card === 'object' && !Array.isArray(card) ? card : null;
  }

  function setOffCard(pipelineId, card) {
    sql.setCard.run({ pipeline_id: pipelineId, off_card_json: card ? JSON.stringify(card) : null });
  }

  /** The pipeline whose open switch-off card is `cardId`, or ''. */
  const byCard = (cardId) => sql.byCard.get(String(cardId || ''))?.pipeline_id || '';

  return { state, keeps, setKeep, offCard, setOffCard, byCard };
}
