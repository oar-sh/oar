'use strict';

/**
 * relay_tool's pipeline actions, for the dispatcher:
 * list_pipelines, read_pipeline, update_pipeline, run_pipeline, read_run,
 * control_run and step_result.
 *
 * A pipeline lives on its home relay, which keeps it and decides on it. An
 * action names that relay (`relay`, default "this"):
 *
 * - On this relay (run): the pipeline service and its run engine here.
 * - On a paired relay (runThere): the call goes through the pairing to that
 *   relay's peer route (REMOTE_RELAY_PIPELINE_PEER_PATH), past this relay's
 *   gates first: the relay is unlocked in the conversation, the pairing's
 *   permission allows the action (remoteRelayPermissionAllows), the rate
 *   limit. The owner's card is shown here, on the calling turn; that relay
 *   takes this relay's word for it, as it does for the projects' rights.
 * - From a paired relay (peer): the home side of that route. It takes calls
 *   with a current pairing's key only, while this relay accepts other
 *   relays' agents, checks the arguments again and acts for that relay's
 *   session (actor kind `peer`).
 *
 * The gates, wherever the pipeline lives:
 *
 * - Reading needs nothing beyond the tool (and the pairing's read).
 * - Only a session's own agent token writes, for the conversation it is bound
 *   to (checked before any card, count or read).
 * - Creating needs the relay-wide agent right `pipelines`; the creating
 *   session then holds an edit grant for its pipeline.
 * - Changing, deleting, reverting, running and controlling an existing
 *   pipeline need a grant for that pipeline (pipeline-grants.mjs: edit for a
 *   change, run or edit for a run or control), kept on the calling session's
 *   relay; the first such call asks the owner on the calling turn. A version
 *   the agent read is checked before the card.
 * - A save that links a pipeline to a project, or changes its link (create,
 *   text, revert), needs the agent right `slices` too, asked on the calling
 *   relay; the home sees the change itself and takes that relay's word.
 * - Every save (not a delete) of a pipeline that calls others here
 *   needs the saver's run grant on each one, a kept call too; a call to a
 *   key not here refuses it (PIPELINE_UNUSABLE, call_missing), a draft too.
 *   A paired relay's save that adds a call is refused, as the home cannot
 *   check a grant kept there.
 * - step_result comes from the step's own session; the engine checks that
 *   (its relay and its conversation).
 *
 * `run` and `peer` never throw: an unexpected error answers 500, its log line
 * names the action, the conversation or relay and the error's code only.
 */

import { AGENT_TOKEN_KINDS } from '../../shared/relay-credentials.mjs';
import {
  REMOTE_RELAY_ERROR_CODES,
  REMOTE_RELAY_LIMITS,
  REMOTE_RELAY_LOCAL_ALIAS,
  REMOTE_RELAY_NO_GROUP,
  REMOTE_RELAY_PIPELINE_ACTIONS,
  REMOTE_RELAY_PIPELINE_PEER_PATH,
  normalizeRemoteRelayPermission,
  remoteRelayActionPermission,
  remoteRelayPermissionAllows,
  validateRemoteRelayToolInput,
} from '../../shared/remote-relay-contract.mjs';
import { PIPELINE_PROPERTY_SCOPES, SEGMENT_TYPE_PROPERTIES } from '../../shared/pipeline-properties.mjs';
import { parsePipelineText } from '../../shared/pipeline-format.mjs';
import { CALL_PROBLEMS, callKeys, callsAdded } from '../../shared/pipeline-calls.mjs';
import { remoteCalls, remoteCallsAdded } from '../../shared/pipeline-relay-rules.mjs';
import { maintainerRefusedKeys } from '../../shared/pipeline-graph-equal.mjs';
import { failure, homePermissionRefusal, isMissingRemoteRoute, isRemoteRelayError, shortId } from './remote-relay-replies.mjs';
import { currentPeerPairing, principalOf } from './relay-principal.mjs';
import { REMOTE_INBOUND_DISABLED_RESPONSE, readRemoteRelayRequest, remoteRelayInboundEnabled } from './remote-relay-inbound.mjs';
import { PIPELINE_ERRORS, PipelineError } from './pipeline-service.mjs';
import { PIPELINE_SCRIPT_ERRORS } from './pipeline-script-service.mjs';
import { PIPELINE_ORG_ERRORS } from './pipeline-organizer.mjs';
import { scriptNameProblem } from '../../shared/pipeline-local-segments.mjs';
import { compareSemverIsh, parseSemverIsh } from '../../shared/update-semver.mjs';
import { PIPELINE_RUN_ERRORS, PipelineRunError } from './pipeline-engine.mjs';
import { pipelineGrantLevelsFor, pipelineScriptSegments } from './pipeline-grants.mjs';
import { pairedMirrorState } from './pipeline-mirror.mjs';
import { pairedRootText } from './pipeline-root.mjs';
import { projectLinkChanged, projectLinkOf } from './pipeline-project-link.mjs';
import { PEER_HOP_WAIT_MAX_SECONDS, PEER_READ_FIRST_MS, PEER_READ_MAX_MS, runOutcome, unsettledStatus } from './pipeline-run-waiter.mjs';

const LOG_PREFIX = '[pipelines]';
const INTERNAL_TEXT = 'The pipeline action failed on this relay; see its server log.';
// The actions that change something: counted and audited as writes.
export const PIPELINE_WRITE_ACTIONS = Object.freeze(['update_pipeline', 'run_pipeline', 'control_run', 'step_result', 'organize_pipelines']);
// The actions a pipeline grant covers (the rest: create needs the right, step_result the step).
const GRANTED_ACTIONS = Object.freeze(['update_pipeline', 'run_pipeline', 'control_run']);
// The actions "Agents may run and control" lets an agent do without a grant.
const RUN_ACTIONS = Object.freeze(['run_pipeline', 'control_run']);
// The agent right a paired relay says it granted for a create.
const CREATE_RIGHT = 'pipelines';
// The agent right a save needs that links the pipeline to a project, or
// changes its link: its runs write milestones and slices there.
const LINK_RIGHT = 'slices';
// The first OAR that takes `script` on read_pipeline and update_pipeline. An
// older one lists it as ignored and reads or writes the whole pipeline, so a
// paired relay below it gets no call with `script` at all.
export const PIPELINE_SCRIPT_ARG_MIN_VERSION = '0.9.46';
// The codes a home relay answers that reach the agent as they are.
const HOME_CODES = new Set([
  ...Object.values(PIPELINE_ERRORS),
  ...Object.values(PIPELINE_RUN_ERRORS),
  ...Object.values(PIPELINE_SCRIPT_ERRORS),
  REMOTE_RELAY_ERROR_CODES.pipelineGrantRequired,
  REMOTE_RELAY_ERROR_CODES.agentRightRequired,
  REMOTE_RELAY_ERROR_CODES.invalidInput,
  REMOTE_RELAY_ERROR_CODES.rateLimited,
]);

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

// The answers to a paired relay that carry a run's texts (its steps' errors, the run's error, its cards).
const PAIRED_RUN_ACTIONS = Object.freeze(['read_run', 'run_pipeline', 'control_run']);

/** `value` with every text passed through pairedRootText (pipeline-root.mjs): no path of this relay's pipeline root. */
export function pairedRunTexts(value, relay, depth = 0) {
  if (typeof value === 'string') return pairedRootText(value, relay);
  if (depth > 32 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => pairedRunTexts(entry, relay, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, pairedRunTexts(entry, relay, depth + 1)]));
}

/** The engine's control word for a contract one (they are the same today). */
const controlOf = (control) => text(control);
// The run controls the pipeline's maintainer may use (S16.5; close_case is its own; keep_waiting on a stall case only).
const MAINTAINER_CONTROLS = Object.freeze(['retry_step', 'retry_item', 'send_back', 'cancel_step', 'nudge', 'keep_waiting']);
// The ones no grant covers: the maintainer takes them as maintainer, whatever grants its session holds.
const MAINTAINER_ONLY_CONTROLS = Object.freeze(['nudge']);

/**
 * The key a grant for a pipeline of a paired relay is kept under here: its
 * home's relay id and its id there, so it never meets one of this relay's.
 */
export function pairedPipelineGrantId(homeRelayId, pipelineId) {
  return `${text(homeRelayId)}/${text(pipelineId)}`;
}

/** A refusal decided here, with the status and code the agent sees. */
class Refusal extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** A finished answer to hand back as it is (a paired relay's refusal). */
class Reply extends Error {
  constructor(reply) {
    super('reply');
    this.reply = reply;
  }
}

/**
 * The actions on the pipelines kept on this relay, for whoever calls: a
 * session here (run) or one on a paired relay (peer). `call` carries who
 * acts and how its rights are checked:
 *
 * - `actor`: `{ kind, relayId, conversationId, ... }` for the service and
 *   the engine;
 * - `needCreate(key)`, `needGrant(action, view, scripts, remoteCalls?, script?)`, `needLink(link)`,
 *   `needCall(child, added)`: throw a Refusal when the caller may not;
 * - `levels(view)`: the grant levels the caller holds (read_pipeline);
 * - `created(pipelineId)`: the creator's grant, after a create.
 */
function createPipelineActions({ parts, logger = console } = {}) {
  function pipelineSummary(view) {
    return {
      id: view.id,
      key: view.key,
      title: view.title || '',
      state: view.state,
      paused: !!view.paused,
      // Why: the file's run.paused and/or the owner's pause switch (the switch is the owner's alone).
      ...(Array.isArray(view.pausedBy) && view.pausedBy.length ? { pausedBy: view.pausedBy } : {}),
      version: view.version,
      updatedAt: view.updatedAt,
      ...(view.deletedAt ? { deletedAt: view.deletedAt } : {}),
      ...(typeof view.problemCount === 'number' ? { problemCount: view.problemCount } : {}),
      // The owner's "Agents may run and control": run_pipeline and control_run need no grant then.
      agentsMayRun: view.agentsMayRun === true,
      // The owner's "Agent edits keep agents may run": saves by agents with an edit grant (its maintainer too) keep it on.
      agentEditsKeep: view.agentEditsKeep === true,
      // The header's use line: when to run it and with which inputs.
      ...(useLineOf(view) ? { use: useLineOf(view) } : {}),
      // Its maintainer's state ("maintainer waiting for the owner's Allow" until allowed).
      ...(view.maintainer ? { maintainer: view.maintainer } : {}),
    };
  }

  // A listed pipeline carries `use`; a read one has it in its model.
  function useLineOf(view) {
    const use = typeof view.use === 'string' ? view.use : view.model?.use;
    return typeof use === 'string' ? use.trim() : '';
  }

  // A call of a pipeline on a paired relay carries that key and relay: a relay asking for a grant here names it on its card.
  function segmentList(model) {
    const segments = isPlainObject(model?.segments) ? model.segments : {};
    const remote = new Map(remoteCalls(model).map((entry) => [entry.segment, entry]));
    return Object.entries(segments).map(([key, segment]) => ({
      key,
      type: text(segment?.type) || null,
      ...(remote.has(key) ? { pipeline: remote.get(key).key, relay: remote.get(key).relay } : {}),
    }));
  }

  // A paired relay's agent sees no path here in a mirror warning: it names this relay (pipeline-mirror.mjs).
  function mirrorFor(call, mirror) {
    return call.actor?.kind === 'peer' ? pairedMirrorState(mirror, call.relayName) : mirror;
  }

  // A script as read_pipeline lists it (pipeline-script-service.mjs summary): no code, no row facts.
  function scriptSummary(script) {
    return {
      id: script.id,
      name: script.name,
      version: script.version,
      size: script.size,
      lines: script.lines,
      usedBy: Array.isArray(script.usedBy) ? script.usedBy : [],
      ...(script.deletedAt ? { deletedAt: script.deletedAt } : {}),
    };
  }

  /**
   * read_pipeline {pipeline, script}: the script with its code and a page of
   * its revisions (before: further back; compact: no code), or with rev one
   * revision with its code and its diff from the one before.
   */
  function readScript(call, args) {
    const service = parts.service();
    const view = service.read(args.pipeline);
    const scripts = service.scripts;
    if (args.rev) {
      const found = scripts.revision(view.id, args.script, args.rev);
      const { pipelineId: _pipelineId, scriptId, ...revision } = found;
      return { pipeline: pipelineSummary(view), script: { id: scriptId, name: found.name }, revision };
    }
    const one = scripts.read(view.id, args.script);
    const history = scripts.revisions(view.id, one.id, { ...(args.before ? { before: args.before } : {}) });
    return {
      pipeline: pipelineSummary(view),
      grant: call.levels(view),
      script: { ...scriptSummary(one), ...(args.view === 'compact' ? {} : { code: one.code }) },
      revisions: history.revisions,
      nextBefore: history.nextBefore,
    };
  }

  function readPipeline(call, args) {
    if (args.script) return readScript(call, args);
    const service = parts.service();
    const view = service.read(args.pipeline);
    if (args.rev) return { pipeline: pipelineSummary(view), revision: service.revision(view.id, args.rev) };
    const history = service.revisions(view.id, { ...(args.before ? { before: args.before } : {}) });
    const answer = {
      pipeline: { ...pipelineSummary(view), usable: !!view.usable, segments: segmentList(view.model) },
      grant: call.levels(view),
      errors: view.errors,
      problems: view.problems,
      // The pipelines it calls and the ones calling it.
      ...service.callsOf(view),
      // Its own scripts (read_pipeline {pipeline, script} reads one).
      scripts: (Array.isArray(view.scripts) ? view.scripts : []).map(scriptSummary),
      // The switches it declares with their values here (control_run {pipeline, controls} sets them).
      controls: (view.controls || []).map(({ key, type, title, value }) => ({ key, type, title, value })),
      revisions: history.revisions,
      flips: history.flips || [],
      nextBefore: history.nextBefore,
    };
    if (args.view === 'compact') return answer;
    return {
      ...answer,
      text: view.text,
      model: view.model,
      mirror: mirrorFor(call, view.mirror || null),
      // What a pipeline file may hold (shared/pipeline-properties.mjs).
      properties: { scopes: PIPELINE_PROPERTY_SCOPES, segmentTypes: SEGMENT_TYPE_PROPERTIES },
    };
  }

  // This relay's own agents also see the tags and groups (organize_pipelines), a paired relay not.
  function listPipelines(call) {
    const service = parts.service();
    const own = call.actor?.kind === 'agent' && service.organizer?.available?.();
    const pipelines = service.list().map((view) => {
      const org = own && view.org;
      return { ...pipelineSummary(view), ...(org?.tags?.length ? { tags: org.tags } : {}), ...(org?.group ? { group: org.group } : {}) };
    });
    if (!own) return { pipelines };
    const groups = (service.organizerOverview()?.groups || []).map(({ id, name, parentId, byAgent }) => ({ id, name, ...(parentId ? { parentId } : {}), ...(byAgent ? { byAgent } : {}) }));
    return { pipelines, groups, agentsMayOrganize: service.organizer.agentsMayOrganize() };
  }

  // Each step's registered files ({ port, relay, path, bytes, sha256, mime }; relay 'this' is the run's relay).
  function withFiles(read) {
    const rows = typeof parts.files === 'function' && Array.isArray(read?.steps) ? parts.files().repo.filesOfRun(read.run.id) : [];
    if (!rows.length) return read;
    const steps = read.steps.map((step) => {
      const files = rows.filter((row) => row.step_id === step.id).map((row) => ({ port: row.port, relay: row.relay || 'this', path: row.path, bytes: row.bytes, sha256: row.sha256, mime: row.mime }));
      return files.length ? { ...step, files } : step;
    });
    return { ...read, steps };
  }

  // Each executor step's model ({ id, effort, from: override|step|session }) and the run's set_segment overrides.
  function withModels(read) {
    if (!Array.isArray(read?.steps) || typeof parts.executors !== 'function') return read;
    const models = parts.executors()?.stepModels?.(read.run.id) || {};
    const overrides = read.run?.counters?.overrides;
    const run = isPlainObject(overrides) && Object.keys(overrides).length ? { ...read.run, overrides } : read.run;
    return { ...read, run, steps: read.steps.map((step) => (models[step.id] ? { ...step, model: models[step.id] } : step)) };
  }

  async function readRun(args) {
    const engine = parts.engine();
    if (args.run && args.view === 'compact') return withModels(withFiles(engine.readRun(args.run, { view: 'compact' })));
    if (args.run) return withCases(await withLogTails(withModels(withFiles(engine.readRun(args.run, { view: 'full' })))));
    return engine.listRuns({ pipeline: args.pipeline, ...(args.limit ? { limit: args.limit } : {}), ...(args.before ? { before: args.before } : {}) });
  }

  // The full view's maintainer cases of the run (S16.11), when it has any.
  function withCases(view) {
    let cases = [];
    try { cases = parts.maintainer?.().casesOfRun(view.run.id) || []; } catch {}
    return cases.length ? { ...view, cases } : view;
  }

  // The full view's script steps: `logTail` (the end of the log here) or
  // `logWhere` (the paired relay that runs it; nothing is asked there).
  async function withLogTails(view) {
    const scripts = parts.scripts?.();
    if (typeof scripts?.logTail !== 'function') return view;
    const steps = await Promise.all(view.steps.map(async (step) => {
      const log = await scripts.logTail({ runId: step.runId, stepId: step.id }).catch(() => null);
      if (log?.where) return { ...step, logWhere: log.where };
      return log?.tail ? { ...step, logTail: log.tail } : step;
    }));
    return { ...view, steps };
  }

  // A version that is not the stored one is refused before any card.
  function checkVersion(view, version) {
    if (version === undefined || version === null || Number(version) === view.version) return;
    throw new PipelineError(PIPELINE_ERRORS.conflict, `the pipeline changed since version ${version} (now ${view.version}); re-read it and retry if the change still fits`, {
      pipelineId: view.id, state: view.state, version: view.version,
    });
  }

  // The keys of the script segments a write leaves the pipeline with or brings in.
  function scriptsOf(model, newText) {
    const scripts = new Set(pipelineScriptSegments(model));
    if (newText) {
      try {
        const parsed = parsePipelineText(newText);
        if (parsed?.ok) for (const key of pipelineScriptSegments(parsed.model)) scripts.add(key);
      } catch {}
    }
    return [...scripts];
  }

  // A save that links the pipeline to a project or changes its link needs
  // the saver's right for it; keeping or removing a link needs none.
  async function needLinkRight(call, oldModel, newText) {
    const link = newText ? projectLinkChanged(oldModel, safeModel(newText)) : null;
    if (link) await call.needLink(link);
  }

  // Every save of a pipeline that calls others needs the saver's run grant on
  // each of them, a kept call too: its runs start them unasked. A call
  // names a key, taken as the pipeline under it now. One not here (or
  // deleted) refuses the save, a draft too: its grant cannot be asked yet.
  // `needCall` gets the pipeline and whether the save brings that call in.
  async function needCalls(call, oldModel, newModel) {
    const service = parts.service();
    const added = new Set(callsAdded(oldModel, newModel));
    for (const key of callKeys(newModel)) {
      let child = null;
      try {
        child = service.read(key);
      } catch (error) {
        if (error?.code !== PIPELINE_ERRORS.notFound && error?.code !== PIPELINE_ERRORS.deleted) throw error;
      }
      if (child?.key !== key) {
        throw new PipelineError(PIPELINE_ERRORS.unusable, `it calls the pipeline "${key}", which is not on this relay; save it without that call until "${key}" is here`, {
          errors: [], problems: [{ code: CALL_PROBLEMS.missing, message: `no pipeline is named ${key} on this relay`, key }],
        });
      }
      await call.needCall(child, added.has(key));
    }
    // A call of a pipeline on a paired relay: that relay checks its own side on every run;
    // a save from a paired relay may not bring one in (needRemoteCall).
    for (const label of remoteCallsAdded(oldModel, newModel)) await call.needRemoteCall?.(label);
  }

  // The script's version the agent read, checked before any card (the service checks it again).
  function checkScriptVersion(view, script, version) {
    return scriptAtVersion(view.id, parts.service().scripts.read(view.id, script), version);
  }

  // A new script's name before the card: its form, and no live script of the pipeline has it.
  function checkNewScriptName(view, name) {
    const lower = name.toLowerCase();
    refuseNewScriptName(view.id, name, parts.service().scripts.list(view.id).scripts.find((one) => one.name.toLowerCase() === lower));
  }

  /**
   * update_pipeline {pipeline, script, ...}: one write of one of the
   * pipeline's own scripts, on the pipeline's edit grant (the card names the
   * script). The pipeline's text and version stay, but for a rename, which
   * rewrites the segments that name it (at the pipeline version read before
   * the card).
   */
  async function updateScript(call, args) {
    const service = parts.service();
    const scripts = service.scripts;
    const view = service.read(args.pipeline);
    if (args.create) checkNewScriptName(view, args.script);
    else if (args.name) refuseScriptRename(args.name);
    const seen = args.create ? null : checkScriptVersion(view, args.script, args.version);
    const decision = await call.needGrant('update_pipeline', view, pipelineScriptSegments(view.model), remoteCallLabels(view.model), seen?.name || args.script);
    const opts = { ...(args.note ? { note: args.note } : {}), ...(keepsAccess(call, view, decision) ? { keepAccess: true } : {}) };
    const ref = seen?.id;
    let done;
    let how = {};
    if (args.create) {
      done = scripts.create(call.actor, view.id, { ...opts, name: args.script, ...(args.text ? { code: args.text } : {}) });
      how = { created: true };
    } else if (args.delete) {
      done = scripts.remove(call.actor, view.id, ref, { ...opts, version: args.version });
      how = { deleted: true };
    } else if (args.revert) {
      done = scripts.revert(call.actor, view.id, ref, { ...opts, version: args.version, rev: args.revert });
      how = { revertedTo: args.revert };
    } else if (args.name) {
      done = scripts.rename(call.actor, view.id, ref, { ...opts, version: args.version, name: args.name, pipelineVersion: view.version });
      how = done.unchanged ? {} : { renamedFrom: seen.name };
    } else {
      done = scripts.update(call.actor, view.id, ref, { ...opts, version: args.version, code: args.text });
    }
    return {
      pipeline: {
        id: view.id,
        key: view.key,
        version: done.pipeline?.version ?? view.version,
        ...(done.pipeline ? { problems: done.pipeline.problems, usable: done.pipeline.usable } : {}),
      },
      script: { id: done.scriptId, name: done.name, version: done.version, ...(done.deletedAt ? { deletedAt: done.deletedAt } : {}) },
      ...(done.unchanged ? { unchanged: true } : how),
      ...(done.pipelineRev ? { pipelineRev: done.pipelineRev } : {}),
      ...accessFieldsOf(done),
    };
  }

  /**
   * Whether this save may keep "Agents may run and control" on (the owner's
   * "Agent edits keep agents may run" decides in the service): this relay's
   * agent holding an edit grant for this pipeline (a stored one, the
   * creator's, or the owner's Allow once), or this pipeline's own allowed
   * maintainer. A paired relay's save keeps with this relay's "full" for it
   * and the edit grant its owner gave. Any other resolver's right never keeps.
   */
  function keepsAccess(call, view, decision) {
    if (call.actor?.kind === 'peer') return call.peerEditGrant === true;
    if (call.actor?.kind !== 'agent' || text(call.actor.relayId) !== text(parts.selfRelayId?.() ?? call.actor.relayId)) return false;
    if (decision?.scope === 'session' || decision?.scope === 'once') return true;
    if (decision?.scope !== 'resolver') return false;
    try {
      return parts.maintainer?.()?.resolver?.({ pipelineId: view.id, conversationId: call.conversationId, level: 'edit' }) === true;
    } catch {
      return false;
    }
  }

  /** The save's word on "Agents may run and control": turned off (the owner got a card) or kept on. */
  function accessFieldsOf(done) {
    return {
      ...(done?.agentsMayRunOff ? { agentsMayRunOff: done.agentsMayRunOff } : {}),
      ...(done?.agentsMayRunKept ? { agentsMayRunKept: done.agentsMayRunKept } : {}),
    };
  }

  function maintainerRepins(call, done) {
    const { model } = parts.service().read(done.pipelineId);
    const { repinned, notRepinned } = parts.cases().afterMaintainerSave({ pipelineId: done.pipelineId, rev: done.version, model, actor: call.actor });
    if (!repinned.length && !notRepinned.length) return null;
    return {
      ...(repinned.length ? { repinned } : {}),
      ...(notRepinned.length ? { notRepinned, newRunsOnly: `the graph changed (${notRepinned.map((one) => one.changed).join(', ')}): this revision applies to new runs only; the case's run keeps its revision` } : {}),
    };
  }

  // Before any card: the maintainer deletes, reverts and changes none of the owner's keys (the service checks again as it writes).
  function checkMaintainerSave(view, args) {
    if (args.delete || args.revert) throw ownerKeeps(`${args.delete ? 'delete' : 'revert'} the pipeline`);
    const next = args.text ? safeModel(args.text) : null;
    const keys = next ? maintainerRefusedKeys(view.model, next) : [];
    if (keys.length) throw ownerKeeps(`change ${keys.join(', ')}`);
  }

  async function updatePipeline(call, args) {
    if (args.script) return updateScript(call, args);
    const service = parts.service();
    if (args.create) {
      let key = text(args.pipeline);
      if (args.text) {
        try { key = text(parsePipelineText(args.text)?.model?.pipeline) || key; } catch {}
      }
      await call.needCreate(key);
      await needLinkRight(call, null, args.text);
      await needCalls(call, null, args.text ? safeModel(args.text) : null);
      const made = service.create(call.actor, {
        ...(args.text ? { text: args.text } : {}),
        ...(args.pipeline ? { key: args.pipeline } : {}),
        ...(args.state ? { state: args.state } : {}),
        ...(args.note ? { note: args.note } : {}),
      });
      let granted = false;
      try {
        granted = call.created(made.pipelineId) === true;
      } catch (error) {
        logger?.warn?.(`${LOG_PREFIX} the creator's grant of ${made.key} was not stored: ${error?.message || error}`);
      }
      return { created: true, pipeline: { id: made.pipelineId, key: made.key, state: made.state, version: made.version }, grant: granted ? ['edit'] : [], mirror: mirrorFor(call, made.mirror || null), ...accessFieldsOf(made) };
    }
    const view = service.read(args.pipeline);
    checkVersion(view, args.version);
    const asMaintainer = maintainerActs(call, view, 'update_pipeline');
    if (asMaintainer) checkMaintainerSave(view, args);
    const decision = await call.needGrant('update_pipeline', view, scriptsOf(view.model, args.text), remoteCallLabels(view.model, args.text));
    const newText = args.revert ? service.revision(view.id, args.revert).text : !args.delete && args.text;
    if (newText) await needLinkRight(call, view.model, newText);
    // Every save but a delete, a state-only one too (activate).
    if (!args.delete) await needCalls(call, view.model, newText ? safeModel(newText) : view.model);
    // The version read before the card: a change meanwhile is a conflict.
    const opts = {
      version: view.version,
      ...(args.note ? { note: args.note } : {}),
      ...(asMaintainer ? { asMaintainer } : {}),
      // A delete never keeps (the service checks that too).
      ...(!args.delete && keepsAccess(call, view, decision) ? { keepAccess: true } : {}),
    };
    let done;
    if (args.delete) done = { ...service.remove(call.actor, view.id, opts), deleted: true };
    else if (args.revert) done = { ...service.revert(call.actor, view.id, { ...opts, rev: args.revert, ...(args.state ? { state: args.state } : {}) }), reverted: args.revert };
    else done = service.update(call.actor, view.id, { ...opts, ...(args.text ? { text: args.text } : {}), ...(args.state ? { state: args.state } : {}) });
    // The maintainer's save moves the runs of its cases when it keeps their graph (S16.6).
    const moved = asMaintainer && !done.unchanged ? maintainerRepins(call, done) : null;
    return {
      pipeline: { id: done.pipelineId, key: done.key, state: done.state, version: done.version },
      ...(moved || {}),
      ...(done.unchanged ? { unchanged: true } : {}),
      ...(done.deleted ? { deleted: true } : {}),
      ...(done.reverted ? { revertedTo: done.reverted } : {}),
      ...(done.mirror ? { mirror: mirrorFor(call, done.mirror) } : {}),
      ...accessFieldsOf(done),
    };
  }

  /**
   * The one place a run is started for an agent: the triggers service
   * (pipeline-triggers.mjs), so a run started from a step's session
   * carries that run's chain and the event loop guard sees it. The engine
   * reads `source.actor.conversationId` for where the run's cards go.
   */
  function startRun({ pipelineId, inputs, dedupeKey, actor }) {
    const answer = parts.triggers().run({
      pipeline: pipelineId,
      inputs: inputs || {},
      kind: 'agent',
      actor: { kind: 'agent', ...actor },
      dedupeKey: dedupeKey || null,
    });
    return {
      ok: answer.ok !== false,
      run: answer.run,
      ...(answer.duplicate ? { duplicate: true } : {}),
      ...(answer.ok === false ? { reason: answer.reason, code: answer.code, ...(answer.problems ? { problems: answer.problems } : {}) } : {}),
    };
  }

  // run_pipeline and control_run: the grant, unless the owner let agents run
  // and control this pipeline (a paired relay's agent got here only with
  // permission prompt or full, which peer() checks first).
  async function needRunGrant(call, action, view) {
    if (view.agentsMayRun === true) return;
    await call.needGrant(action, view, pipelineScriptSegments(view.model));
  }

  async function runPipeline(call, args) {
    const view = parts.service().read(args.pipeline);
    await needRunGrant(call, 'run_pipeline', view);
    const started = startRun({
      pipelineId: view.id,
      inputs: args.inputs,
      dedupeKey: args.dedupe_key,
      actor: { relayId: call.actor.relayId, conversationId: call.actor.conversationId },
    });
    const answer = { pipeline: { id: view.id, key: view.key }, run: started.run, ...(started.duplicate ? { duplicate: true } : {}) };
    // A skipped run is a row too: it says why it did not run.
    if (!started.ok) answer.skipped = { code: started.code || null, reason: started.reason || '', ...(started.problems ? { problems: started.problems } : {}) };
    const seconds = Number(args.wait_seconds) || 0;
    if (seconds > 0) {
      Object.assign(answer, await awaitRun(started, seconds, call.signal));
      // The run's state now, not at its start.
      try {
        if (answer.run?.id) answer.run = { ...answer.run, state: parts.engine().readRun(answer.run.id, { view: 'compact' }).run.state };
      } catch {}
    }
    return answer;
  }

  /**
   * wait_seconds, after the grant and the start: the run's end ({ status,
   * outputs }), hold ({ status: 'held', cards }) or pause within the wait,
   * answered when it happens; else { status: 'queued' | 'running' }.
   * pipeline-run-waiter.mjs hears the engine's changes; nothing polls.
   */
  async function awaitRun(started, seconds, signal) {
    const runId = text(started.run?.id);
    // Skipped at trigger: at once, its code in `skipped` as before.
    if (!started.ok || !runId) return started.ok ? { status: 'running' } : { status: 'skipped', outputs: {} };
    const engine = parts.engine();
    const settled = () => {
      const compact = engine.readRun(runId, { view: 'compact' });
      return compact?.run?.state === 'holding' ? runOutcome(engine.readRun(runId, { view: 'full' })) : runOutcome(compact);
    };
    const waiter = typeof parts.runWaiter === 'function' ? parts.runWaiter() : null;
    const outcome = waiter ? await waiter.wait({ runId, seconds, settled, signal }) : settled();
    if (outcome) return outcome;
    let state = '';
    try { state = engine.readRun(runId, { view: 'compact' }).run.state; } catch {}
    return { status: unsettledStatus(state) };
  }

  // The pipeline a run belongs to, deleted ones refused.
  function pipelineOfRun(runId) {
    const { run } = parts.engine().readRun(runId, { view: 'compact' });
    const view = parts.service().read(run.pipelineId, { deleted: true });
    if (view.deletedAt) throw new PipelineError(PIPELINE_ERRORS.deleted, 'the run\'s pipeline was deleted', { pipelineId: view.id, key: view.key });
    return { run, view };
  }

  // The pipeline's allowed maintainer acting on it (S16.5): its session on this relay, holding no
  // ordinary grant for the action (that session acts as any granted one). Its writes are filtered
  // here, before any card: the owner is never asked for what stays the owner's.
  function maintainerActs(call, view, action) {
    if (!isMaintainer(call, view)) return false;
    const held = call.levels?.(view) || [];
    return !pipelineGrantLevelsFor(action).some((level) => held.includes(level));
  }

  // The pipeline's allowed maintainer, its session on this relay; the grants it holds play no part.
  function isMaintainer(call, view) {
    if (call.actor?.kind !== 'agent') return false;
    return Boolean(parts.maintainer?.()?.resolver?.({ pipelineId: view.id, conversationId: call.conversationId, level: 'edit' }));
  }

  const ownerKeeps = (what) => new Refusal(403, REMOTE_RELAY_ERROR_CODES.forbidden,
    `The maintainer may not ${what}: that stays the owner's; if the owner must do it, close the case as give_up with your recommendation. Nothing was changed.`);

  // The maintainer's run controls: those of its case's step, while the case is open.
  function checkMaintainerControl(run, control, args) {
    if (!MAINTAINER_CONTROLS.includes(control)) throw ownerKeeps(control === 'set_segment' ? 'set a segment\'s model or effort' : `${control.replace(/_/g, ' ')} a run`);
    const holds = Array.isArray(run.holds) ? run.holds : [];
    const hold = control === 'retry_item'
      ? holds.find((entry) => entry.kind === 'failure' && text(entry.itemKey) === text(args.item))
      : holds.find((entry) => ['failure', 'route_loop'].includes(entry.kind));
    const stepId = text(args.step) || text(hold?.stepId);
    const maintainer = parts.maintainer();
    if (control === 'keep_waiting' && maintainer.openCaseOfStep(stepId)?.reason !== 'stalled') {
      throw new Refusal(403, REMOTE_RELAY_ERROR_CODES.forbidden, `keep_waiting goes with a stall case: step ${stepId || '(none)'} has no open stall case. Nothing was changed.`);
    }
    if (stepId && !maintainer.openCaseOfStep(stepId) && maintainer.stepHadCase(stepId)) {
      throw new Refusal(403, REMOTE_RELAY_ERROR_CODES.forbidden, `case closed: the case on step ${stepId} was closed, so its hold is the owner's now. Nothing was changed.`);
    }
    const open = (maintainer.casesOfRun(run.id) || []).filter((one) => one?.state === 'open');
    if (!open.length) {
      throw new Refusal(403, REMOTE_RELAY_ERROR_CODES.forbidden, `The maintainer acts on a run only while it has an open case there: run ${run.id} has none. Nothing was changed.`);
    }
    if (!open.some((one) => one.stepId === stepId)) {
      throw new Refusal(403, REMOTE_RELAY_ERROR_CODES.forbidden,
        `The maintainer acts only on its case's step (${open.map((one) => one.stepId).join(', ')}), not on ${stepId ? `step ${stepId}` : 'the run as a whole'}. Nothing was changed.`);
    }
  }

  // control_run {pipeline, controls}: the pipeline's switches, on the grant that controls its runs.
  async function setControls(call, args) {
    const service = parts.service();
    const view = service.read(args.pipeline);
    if (maintainerActs(call, view, 'control_run')) throw ownerKeeps('set the pipeline\'s switches');
    await needRunGrant(call, 'control_run', view);
    const done = service.setControls(call.actor, view.id, args.controls);
    return {
      pipeline: { id: view.id, key: view.key },
      changed: done.changed,
      controls: done.controls.map(({ key, title, value }) => ({ key, title, value })),
    };
  }

  async function controlRun(call, args) {
    if (args.controls) return setControls(call, args);
    const { run, view } = pipelineOfRun(args.run);
    const control = controlOf(args.control);
    if (control === 'close_case') return closeCase(call, args, run, view);
    const asMaintainer = MAINTAINER_ONLY_CONTROLS.includes(control) ? isMaintainer(call, view) : maintainerActs(call, view, 'control_run');
    if (asMaintainer) checkMaintainerControl(run, control, args);
    if (control === 'nudge') return nudge(call, args, run, view, asMaintainer);
    await needRunGrant(call, 'control_run', view);
    if (control === 'set_segment') {
      const set = parts.executors().setSegment(run.id, { segment: args.segment, model: args.model, effort: args.effort, delete: args.delete === true, actor: call.actor });
      return { pipeline: { id: view.id, key: view.key }, run: { id: run.id, state: run.state }, control, ...set };
    }
    const done = parts.engine().controlRun(run.id, {
      action: controlOf(args.control),
      ...(args.step ? { step: args.step } : {}),
      ...(args.segment ? { segment: args.segment } : {}),
      ...(args.item ? { item: args.item } : {}),
      actor: call.actor,
    });
    if (control === 'keep_waiting') parts.cases?.()?.keptWaiting?.({ runId: run.id, stepId: args.step, actor: call.actor });
    return { pipeline: { id: view.id, key: view.key }, run: { id: done.runId, state: done.state }, control: args.control };
  }

  // close_case: only the session the case was given to closes it (no grant is asked; the case names its session).
  function closeCase(call, args, run, view) {
    const done = parts.cases().closeByMaintainer({
      runId: run.id,
      stepId: args.step,
      outcome: args.outcome,
      note: args.note || '',
      recommendation: args.recommendation || '',
      actor: call.actor,
    });
    if (!done.ok) {
      const [status, code] = { forbidden: [403, REMOTE_RELAY_ERROR_CODES.forbidden], notFound: [404, REMOTE_RELAY_ERROR_CODES.notFound] }[done.code] || [400, REMOTE_RELAY_ERROR_CODES.invalidInput];
      throw new Refusal(status, code, `${done.error}. Nothing was changed.`);
    }
    return { pipeline: { id: view.id, key: view.key }, run: { id: run.id }, control: 'close_case', case: done.case };
  }

  // nudge: the maintainer's text into a running step's session, marked as the maintainer's.
  async function nudge(call, args, run, view, asMaintainer) {
    if (!asMaintainer) throw new Refusal(403, REMOTE_RELAY_ERROR_CODES.forbidden, 'Only the pipeline\'s maintainer nudges a step. Nothing was changed.');
    const done = await parts.cases().nudge({ runId: run.id, stepId: args.step, text: args.text, pipeline: { id: view.id, key: view.key } });
    if (!done.ok) throw new Refusal(400, REMOTE_RELAY_ERROR_CODES.invalidInput, `${done.error}. Nothing was changed.`);
    return { pipeline: { id: view.id, key: view.key }, run: { id: run.id }, control: 'nudge', step: done.stepId, messageId: done.messageId };
  }

  // A step held at a maintainer_gate with an open gate case: the case's session answers it here (pipeline-maintainer-cases.mjs answerGate).
  function gateAnswer(call, args) {
    const done = parts.cases?.()?.answerGate?.({ runId: text(args.run), stepId: text(args.step), outputs: args.outputs, status: args.status || 'ok', actor: call.actor });
    if (!done) return null;
    if (!done.ok) {
      const [status, code] = { forbidden: [403, REMOTE_RELAY_ERROR_CODES.forbidden], notFound: [404, REMOTE_RELAY_ERROR_CODES.notFound] }[done.code] || [400, REMOTE_RELAY_ERROR_CODES.invalidInput];
      throw new Refusal(status, code, `${done.error}. Nothing was changed.`);
    }
    return { run: text(args.run), step: text(args.step), state: 'answered', choice: done.choice, case: done.case };
  }

  function stepResult(call, args) {
    const gate = gateAnswer(call, args);
    if (gate) return gate;
    const answer = parts.engine().submitStepResult({
      run: args.run,
      step: args.step,
      outputs: args.outputs,
      status: args.status || 'ok',
      note: args.note || '',
      caller: { relayId: call.actor.relayId, conversationId: call.actor.conversationId },
    });
    const { ok: _ok, ...rest } = answer || {};
    return rest;
  }

  const ACTIONS = Object.freeze({
    list_pipelines: (call) => listPipelines(call),
    read_pipeline: (call, args) => readPipeline(call, args),
    read_run: (call, args) => readRun(args),
    update_pipeline: updatePipeline,
    run_pipeline: runPipeline,
    control_run: controlRun,
    step_result: stepResult,
    organize_pipelines: organizePipelines,
  });

  // Tags and groups only (pipeline-org-agents.mjs); the switch is read before the `pipelines` right card.
  async function organizePipelines(call, args) {
    const service = parts.service();
    if (!service.organizer?.agentsMayOrganize?.()) {
      throw new Refusal(403, PIPELINE_ORG_ERRORS.agentsOff, 'The owner has not let agents organize pipelines (Settings → Pipelines). Nothing was changed.');
    }
    await call.needOrganize();
    const group = text(args.group);
    const { changes } = service.organizeAsAgent(call.actor, {
      tags: isPlainObject(args.tags) ? args.tags : {},
      move: text(args.pipeline) ? { pipeline: text(args.pipeline), group: group.toLowerCase() === REMOTE_RELAY_NO_GROUP ? null : group } : undefined,
      createGroup: text(args.create_group) || undefined,
      renameGroup: text(args.rename_group) ? { group: text(args.rename_group), name: text(args.name) } : undefined,
    });
    return { changes, note: 'Each change shows in the owner\'s Inbox, with Undo.' };
  }

  return { act: (call, action, args) => ACTIONS[action](call, args || {}) };
}

/** A script as read before the card (here or on a paired relay): refused when deleted or not at `version`. */
function scriptAtVersion(pipelineId, one, version) {
  if (one.deletedAt) {
    throw new PipelineError(PIPELINE_SCRIPT_ERRORS.deleted, `the script ${one.name} was deleted`, { pipelineId, scriptId: one.id, name: one.name, deletedAt: one.deletedAt });
  }
  if (Number(version) !== one.version) {
    throw new PipelineError(PIPELINE_ERRORS.conflict, `the script ${one.name} changed since version ${version} (now ${one.version}); re-read it and retry if the change still fits`, {
      pipelineId, scriptId: one.id, name: one.name, version: one.version,
    });
  }
  return one;
}

/** A new script's name: refused for its form, or when `holder`, a live script of that name (case aside), has it. A deleted one does not. */
function refuseNewScriptName(pipelineId, name, holder) {
  const problem = scriptNameProblem(name);
  if (problem) throw new PipelineError(PIPELINE_SCRIPT_ERRORS.name, problem, { field: 'name', name });
  if (holder) {
    throw new PipelineError(PIPELINE_SCRIPT_ERRORS.nameTaken, `the pipeline has a script ${holder.name} already (names differ in more than case)`, { pipelineId, name, scriptId: holder.id });
  }
}

/** A rename's new name, refused for its form before the card (whether another script has it, the write checks). */
function refuseScriptRename(name) {
  const problem = scriptNameProblem(text(name));
  if (problem) throw new PipelineError(PIPELINE_SCRIPT_ERRORS.name, problem, { field: 'name', name: text(name) });
}

/** A refusal, a pipeline's or a run's error as the agent reads it. Null for anything else. */
function knownFailure(relayName, action, error) {
  if (error instanceof Reply) return error.reply;
  if (error instanceof Refusal) return failure(error.status, error.code, error.message, { relay: relayName, ...error.extra });
  if (error instanceof PipelineError || error instanceof PipelineRunError) {
    const details = isPlainObject(error.details) && Object.keys(error.details).length ? { details: error.details } : {};
    const nothing = PIPELINE_WRITE_ACTIONS.includes(action) ? ' Nothing was changed.' : '';
    return failure(error.status, error.code, `${error.message}.${nothing}`.replace(/\.\./g, '.'), { relay: relayName, ...details });
  }
  return null;
}

/**
 * `parts`: createPipelineParts (service, engine, grants, selfRelayId).
 * `agentRights()`: the rights service (or null). `consumeRateLimit(
 * conversationId, write)`, `auditWrite(entry)`, `relayAccess(conversationId,
 * entry)`, `buildOrigin(ctx)` and `mapRemoteError(error, relay, { action,
 * args })` are the dispatcher's; `localTarget()` names this relay;
 * `hasConversation(id)`: the conversation is still on this relay;
 * `registry` and `client`: the paired relays and their client.
 */
export function createPipelineTool({
  parts,
  agentRights = () => null,
  getCallerContext = async () => null,
  consumeRateLimit = () => null,
  auditWrite = () => {},
  localTarget = async () => ({ name: REMOTE_RELAY_LOCAL_ALIAS }),
  hasConversation = (id) => (typeof parts?.hasConversation === 'function' ? parts.hasConversation(id) : true),
  registry = null,
  client = null,
  relayAccess = () => null,
  buildOrigin = async () => ({}),
  mapRemoteError = null,
  // The clock and the sleep of run_pipeline's wait on a paired relay (tests replace them).
  now = () => Date.now(),
  pause = sleep,
  logger = console,
} = {}) {
  const handles = (action) => REMOTE_RELAY_PIPELINE_ACTIONS.includes(action);
  const actions = createPipelineActions({ parts, logger });

  async function selfName() {
    try {
      return text((await localTarget())?.name) || REMOTE_RELAY_LOCAL_ALIAS;
    } catch {
      return REMOTE_RELAY_LOCAL_ALIAS;
    }
  }

  function selfRelayId() {
    try {
      return text(parts?.selfRelayId?.()) || '';
    } catch {
      return '';
    }
  }

  function grants() {
    try {
      return parts?.grants?.() || null;
    } catch {
      return null;
    }
  }

  // Only a session's own agent token writes, for its own conversation, while
  // that conversation is on this relay; a step token reports its
  // conversation's step_result and nothing else.
  function needWriter(call, action) {
    const principal = principalOf(call.req);
    const session = (principal?.kind === 'agent' && principal.agentKind === AGENT_TOKEN_KINDS.session)
      || (principal?.kind === 'step' && action === 'step_result');
    const bound = session ? text(principal.conversationId) : '';
    if (!bound || bound !== call.conversationId) {
      throw new Refusal(403, PIPELINE_ERRORS.readOnlyCaller, 'Only a session\'s own agent token changes, runs or reports to pipelines through relay_tool; the cli token, the person and other callers may read them. Nothing was changed.');
    }
    let here = true;
    try { here = hasConversation(bound) !== false; } catch {}
    if (!here) throw new Refusal(403, PIPELINE_ERRORS.readOnlyCaller, 'The calling session is no longer on this relay. Nothing was changed.');
  }

  async function callerOf(call) {
    call.caller ??= { conversationId: call.conversationId, ...((await getCallerContext(call.conversationId, call.req)) || {}) };
    return call.caller;
  }

  // The relay-wide right to create a pipeline (AGENT_RIGHTS `pipelines`).
  // `where`: `{ name, local }`, the relay the pipeline is made on.
  async function needCreateRight(call, key, where) {
    await needRight(call, CREATE_RIGHT, key ? `the pipeline "${key}"` : '', where, 'so no pipeline can be created');
  }

  // The `slices` right for a save that links a pipeline to a project (or
  // changes its link), asked of this relay's owner wherever the pipeline lives.
  async function needLinkRight(call, link, where) {
    await needRight(call, LINK_RIGHT, `the project link of a pipeline to "${link.key}" (milestone ${link.milestone})`, where, 'so no pipeline can be linked to a project');
  }

  async function needRight(call, right, detail, where, unavailable) {
    const rights = agentRights();
    if (!rights) throw new Refusal(403, REMOTE_RELAY_ERROR_CODES.agentRightRequired, `Agent rights are not available on this relay, ${unavailable}. Nothing was changed.`, { right });
    const decision = await rights.ensureRight({
      right,
      conversationId: call.conversationId,
      callerContext: await callerOf(call),
      relay: where,
      detail,
      signal: call.signal,
    });
    if (decision?.allowed) return;
    const noTurn = text(decision?.code) === REMOTE_RELAY_ERROR_CODES.noTurn;
    throw new Refusal(403, noTurn ? REMOTE_RELAY_ERROR_CODES.noTurn : REMOTE_RELAY_ERROR_CODES.agentRightRequired,
      `${text(decision?.error) || `This needs the agent right "${right}".`} Nothing was changed.`, { right });
  }

  // The grant for one pipeline, kept under `grantId`; `scripts`: its script
  // segments' keys, for the card; `where`: `{ name, local }`.
  // `remoteCalls`: its calls of pipelines on paired relays ("<segment>: <key> on <relay>"), for the card.
  // `script`: the name of the pipeline's own script the call writes, for the card.
  async function needGrant(call, action, { grantId, key, id }, scripts, where, remoteCalls = [], script = '') {
    const store = grants();
    if (!store) throw new Refusal(403, REMOTE_RELAY_ERROR_CODES.pipelineGrantRequired, 'Pipeline grants are not available on this relay. Nothing was changed.');
    const decision = await store.ensure({
      pipeline: { id: grantId, key, scripts, ...(remoteCalls.length ? { remoteCalls } : {}), ...(text(script) ? { script: text(script) } : {}) },
      action,
      conversationId: call.conversationId,
      callerContext: await callerOf(call),
      relay: where,
      signal: call.signal,
    });
    if (decision?.allowed) return decision;
    const status = text(decision?.code) === REMOTE_RELAY_ERROR_CODES.invalidInput ? 400 : 403;
    throw new Refusal(status, text(decision?.code) || REMOTE_RELAY_ERROR_CODES.pipelineGrantRequired,
      `${text(decision?.error) || 'This needs a grant for the pipeline.'} Nothing was changed.`, { pipeline: { id, key } });
  }

  function levelsHeld(grantId, conversationId) {
    try {
      return grants()?.levels?.(grantId, conversationId) || [];
    } catch {
      return [];
    }
  }

  function unexpected(relayName, action, error, who) {
    try {
      logger?.warn?.(`${LOG_PREFIX} ${action} failed ${who}: ${text(error?.code) || error?.name || 'error'}`);
    } catch {}
    return failure(500, REMOTE_RELAY_ERROR_CODES.internal, INTERNAL_TEXT, { relay: relayName });
  }

  const rateLimited = (relayName, retryAfterSeconds) => failure(429, REMOTE_RELAY_ERROR_CODES.rateLimited,
    `Too many remote relay calls from this conversation (at most ${REMOTE_RELAY_LIMITS.callsPerMinute} a minute, ${REMOTE_RELAY_LIMITS.writesPerMinute} of them writes). Try again in ${retryAfterSeconds} s.`,
    { relay: relayName, retryAfterSeconds });

  function needRate(call, write, relayName) {
    const retryAfterSeconds = consumeRateLimit(call.conversationId, write);
    if (retryAfterSeconds !== null && retryAfterSeconds !== undefined) throw new Reply(rateLimited(relayName, retryAfterSeconds));
  }

  // ─── Where the pipeline lives ──────────────────────────────────────────────

  /** `{ local: true }`, `{ relay }` (a paired relay's entry) or `{ failure }`. */
  async function whereOf(call, named) {
    const query = text(named).replace(/^@/, '').toLowerCase();
    if (!query || query === REMOTE_RELAY_LOCAL_ALIAS) return { local: true };
    let resolved = null;
    try {
      resolved = await registry?.resolve?.(text(named));
    } catch {
      resolved = null;
    }
    if (resolved?.relay) return { relay: resolved.relay };
    if (resolved?.error !== 'ambiguous' && query === call.relayName.toLowerCase()) return { local: true };
    let names = [];
    try {
      names = ((await registry?.list?.()) || []).map((entry) => text(entry?.name)).filter(Boolean);
    } catch {}
    const known = [`"${REMOTE_RELAY_LOCAL_ALIAS}" (this relay)`, ...names.map((name) => `"${name}"`)].join(', ');
    return {
      failure: failure(404, REMOTE_RELAY_ERROR_CODES.unknown,
        resolved?.error === 'ambiguous'
          ? `"${named}" names more than one paired relay; use its full name (${known}). Nothing was read or changed.`
          : `No relay is called "${named}"; the relays are ${known}. Nothing was read or changed.`,
        { relay: text(named) }),
    };
  }

  /**
   * Where a step_result goes: a session a paired relay's executor made
   * reports to that pairing alone (EXE-PAIRED), whatever relay the agent
   * names; naming another one is refused. Null for any other session.
   */
  async function stepHomeOf(call, named) {
    let home = null;
    try {
      home = parts?.stepHome?.(call.conversationId) || null;
    } catch {
      home = null;
    }
    if (!home) return null;
    let entry = null;
    try {
      entry = registry?.get?.(home.entryId) || null;
    } catch {
      entry = null;
    }
    if (!entry || entry.identityHold || entry.inboundOnly || (home.relayId && text(entry.relayId) !== home.relayId)) {
      return { failure: failure(409, REMOTE_RELAY_ERROR_CODES.unknown, 'This session works for a pipeline step of a paired relay that is no longer paired with this one, so its step_result cannot go there. Nothing was changed.') };
    }
    // Left out, the relay reads as this relay's alias: it goes home too.
    const query = text(named).replace(/^@/, '').toLowerCase();
    if (!query || query === REMOTE_RELAY_LOCAL_ALIAS || [entry.name, entry.relayId, entry.id].some((value) => text(value).toLowerCase() === query)) return { relay: entry };
    const where = await whereOf(call, named);
    if (where.relay && where.relay.id === entry.id) return { relay: entry };
    return {
      failure: failure(400, REMOTE_RELAY_ERROR_CODES.invalidInput,
        `This session works for a pipeline step of relay "${entry.name}": its step_result goes there. Leave relay out or name "${entry.name}". Nothing was changed.`,
        { relay: text(named), stepRelay: text(entry.name) }),
    };
  }

  // The organizer is the owner's and stays on its relay: agents of another relay never tag or group there.
  function peerRefused(name = '') {
    return new Refusal(403, PIPELINE_ORG_ERRORS.peer, `organize_pipelines works only for this relay's own agents${name ? `, not on relay "${name}"` : ''}. Nothing was changed.`);
  }

  // ─── On this relay ─────────────────────────────────────────────────────────

  function localCall(call) {
    const where = { name: call.relayName, local: true };
    return {
      ...call,
      actor: { kind: 'agent', relayId: selfRelayId(), conversationId: call.conversationId, calledAs: call.conversationId, relayName: call.relayName },
      needCreate: (key) => needCreateRight(call, key, where),
      needLink: (link) => needLinkRight(call, link, where),
      needOrganize: () => needRight(call, CREATE_RIGHT, 'tags and groups of pipelines', where, 'so no pipeline can be organized'),
      needGrant: (action, view, scripts, remote = remoteCallLabels(view.model), script = '') => needGrant(call, action, { grantId: view.id, key: view.key, id: view.id }, scripts, where, remote, script),
      // A call is checked at save time; its runs then start the child without asking.
      needCall: async (child) => {
        await needGrant(call, 'run_pipeline', { grantId: child.id, key: child.key, id: child.id }, pipelineScriptSegments(child.model), where, remoteCallLabels(child.model));
      },
      levels: (view) => levelsHeld(view.id, call.conversationId),
      created: (pipelineId) => grants()?.grantCreator?.({ pipelineId, conversationId: call.conversationId }) === true,
    };
  }

  async function runHere(call, action, args) {
    const write = PIPELINE_WRITE_ACTIONS.includes(action);
    if (write) needWriter(call, action);
    needRate(call, write, call.relayName);
    const body = await actions.act(localCall(call), action, args);
    return { status: 200, body: { ok: true, relay: call.relayName, ...body } };
  }

  // ─── On a paired relay (the caller's side) ────────────────────────────────

  function access(conversationId, entry) {
    try {
      return relayAccess(conversationId, entry) || null;
    } catch {
      return null;
    }
  }

  function permit(relay, action) {
    if (remoteRelayPermissionAllows(relay.permission, action)) return;
    throw new Refusal(403, REMOTE_RELAY_ERROR_CODES.forbidden,
      `Relay "${relay.name}" does not let agents ${action.replace(/_/g, ' ')} (permission "${relay.permission}"); ${action} needs "${remoteRelayActionPermission(action)}". The user can change this in Settings → Relays.`,
      { permission: relay.permission });
  }

  async function startCtx(call, relay) {
    const caller = await callerOf(call);
    const hops = Math.max(0, Math.trunc(Number(caller.hops) || 0)) + 1;
    const ctx = { relay, caller, hops, conversationId: call.conversationId, signal: call.signal };
    ctx.origin = await buildOrigin(ctx);
    return ctx;
  }

  function post(ctx, action, args, extra = {}) {
    return client.request(ctx.relay, 'POST', REMOTE_RELAY_PIPELINE_PEER_PATH, {
      body: { action, args, origin: ctx.origin, ...extra },
      hops: ctx.hops,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
  }

  /**
   * run_pipeline with wait_seconds on a paired relay. Every request stays
   * short: the run starts there with a wait of at most
   * PEER_HOP_WAIT_MAX_SECONDS, then this relay reads it (read_run) with
   * pauses from PEER_READ_FIRST_MS doubling up to PEER_READ_MAX_MS until it
   * ends, holds or the wait is over. A read that fails is tried again at the
   * next pause; the wait's end answers the run as last seen, never an error,
   * and says so when that relay stopped answering. An older relay ignores
   * wait_seconds (no status in its answer): its answer stays as it is.
   */
  async function postRunAndWait(ctx, sent, extra) {
    const seconds = Number(sent.wait_seconds) || 0;
    if (seconds <= 0) return post(ctx, 'run_pipeline', sent, extra);
    const deadline = now() + seconds * 1000;
    const answer = await post(ctx, 'run_pipeline', { ...sent, wait_seconds: Math.min(seconds, PEER_HOP_WAIT_MAX_SECONDS) }, extra);
    const runId = text(answer?.run?.id);
    if (!isPlainObject(answer) || !['running', 'queued'].includes(answer.status) || !runId) return answer;
    const read = (view) => post(ctx, 'read_run', { run: runId, ...(view ? { view } : {}) });
    let last = answer;
    let missed = null;
    for (let wait = PEER_READ_FIRST_MS; now() + wait <= deadline && !ctx.signal?.aborted; wait = Math.min(wait * 2, PEER_READ_MAX_MS)) {
      await pause(wait, ctx.signal);
      if (ctx.signal?.aborted) break;
      try {
        const compact = await read('compact');
        const state = text(compact?.run?.state);
        const outcome = state === 'holding' ? runOutcome(await read('')) : runOutcome(compact);
        if (outcome) return { ...answer, ...outcome, run: { ...answer.run, state } };
        if (state) last = { ...answer, status: unsettledStatus(state), run: { ...answer.run, state } };
        missed = null;
      } catch (error) {
        // The run started there: a failed read is tried again at the next pause.
        missed = text(error?.code) || error?.name || 'error';
        logger?.warn?.(`${LOG_PREFIX} run_pipeline read of run ${runId} on relay ${text(ctx.relay?.name)} failed: ${missed}`);
      }
    }
    if (!missed) return last;
    const note = `Relay "${ctx.relay.name}" did not answer the last read of run ${runId} (${missed}); it was ${last.run?.state || last.status} when last seen. Read it with read_run when that relay is back.`;
    return { ...last, unreachable: true, note: [last.note, note].map(text).filter(Boolean).join(' ') };
  }

  // A paired relay's refusal as the agent reads it: the home's own words for
  // the pipelines' codes, an older OAR without the route as unsupported.
  function homeRefusal(error, relay, action, args) {
    const body = isPlainObject(error?.remoteBody) ? error.remoteBody : null;
    const code = text(body?.code);
    const status = Number(error?.status) || 400;
    if (code && HOME_CODES.has(code)) {
      return failure(status >= 400 && status < 500 ? status : 400, code, text(body.error) || text(error.message), {
        relay: relay.name,
        ...(isPlainObject(body.details) ? { details: body.details } : {}),
      });
    }
    const permissionRefusal = homePermissionRefusal(error, relay, action);
    if (permissionRefusal) return permissionRefusal;
    if (isMissingRemoteRoute(error) && !code) {
      return failure(409, REMOTE_RELAY_ERROR_CODES.unsupported,
        `Relay "${relay.name}" runs an older OAR without pipelines for paired relays: nothing was ${PIPELINE_WRITE_ACTIONS.includes(action) ? 'changed' : 'read'} there.`,
        { relay: relay.name, note: 'Ask the user to update that relay.' });
    }
    if (typeof mapRemoteError === 'function') return mapRemoteError(error, relay, { action, args });
    return failure(502, text(error?.code) || REMOTE_RELAY_ERROR_CODES.offline, text(error?.message) || `Relay "${relay.name}" did not answer as expected`, { relay: relay.name });
  }

  // The pipeline an action of the grant is for, as its home answers it
  // (compact): id, key, version, its script segments and its calls of pipelines on relays paired with it.
  async function homeHead(ctx, action, args) {
    let ref = args.pipeline;
    if (action === 'control_run' && !args.controls) {
      const answer = await post(ctx, 'read_run', { run: args.run, view: 'compact' });
      ref = text(answer?.run?.pipelineId);
      if (!ref) throw new Refusal(502, REMOTE_RELAY_ERROR_CODES.internal, `Relay "${ctx.relay.name}" did not name the run's pipeline. Nothing was changed.`);
    }
    const answer = await post(ctx, 'read_pipeline', { pipeline: ref, view: 'compact' });
    const pipeline = isPlainObject(answer?.pipeline) ? answer.pipeline : null;
    if (!text(pipeline?.id)) throw new Refusal(502, REMOTE_RELAY_ERROR_CODES.internal, `Relay "${ctx.relay.name}" did not answer the pipeline. Nothing was changed.`);
    const segments = Array.isArray(pipeline.segments) ? pipeline.segments : [];
    return {
      id: text(pipeline.id),
      key: text(pipeline.key),
      version: Number(pipeline.version),
      deletedAt: pipeline.deletedAt || null,
      // That relay's owner lets agents run and control it: no card here (an older relay never says so).
      agentsMayRun: pipeline.agentsMayRun === true,
      scripts: segments.filter((segment) => segment?.type === 'script').map((segment) => text(segment.key)).filter(Boolean),
      remoteCalls: segments.filter((segment) => segment?.type === 'pipeline' && text(segment.relay) && text(segment.pipeline))
        .map((segment) => `${text(segment.key)}: ${text(segment.pipeline)} on ${text(segment.relay)}`),
    };
  }

  // The link change a save there brings, as this relay reads the pipeline
  // there: the text it saves (for a revert, that revision's), and the stored
  // model only when that text links. The home checks the same itself.
  async function homeLinkChange(ctx, head, args) {
    let newText = args.text;
    if (args.revert) {
      const answer = await post(ctx, 'read_pipeline', { pipeline: head.id, rev: args.revert });
      newText = typeof answer?.revision?.text === 'string' ? answer.revision.text : '';
    }
    const newModel = newText ? safeModel(newText) : null;
    if (!projectLinkOf(newModel)) return null;
    const stored = await post(ctx, 'read_pipeline', { pipeline: head.id });
    return projectLinkChanged(isPlainObject(stored?.model) ? stored.model : null, newModel);
  }

  // A script write on a paired relay, before the card: the script as that
  // relay answers it, refused as here when stale, deleted, (create) its
  // name is taken by a live one, or (rename) the new name's form is refused. Only that relay's own script_not_found makes
  // a new name free; any other failure refuses. Answers the name for the card.
  async function homeScriptCheck(ctx, head, args) {
    const name = text(args.script);
    if (args.create) refuseNewScriptName(head.id, name, null);
    else if (args.name) refuseScriptRename(args.name);
    let answer;
    try {
      answer = await post(ctx, 'read_pipeline', { pipeline: head.id, script: name, view: 'compact' });
    } catch (error) {
      if (args.create && Number(error?.status) === 404 && text(error?.remoteBody?.code) === PIPELINE_SCRIPT_ERRORS.notFound) return name;
      throw error;
    }
    const one = isPlainObject(answer?.script) ? answer.script : null;
    if (!text(one?.id) || !text(one?.name)) {
      throw new Refusal(502, REMOTE_RELAY_ERROR_CODES.internal, `Relay "${ctx.relay.name}" did not answer the script ${name}. Nothing was changed.`);
    }
    if (!args.create) return scriptAtVersion(head.id, one, args.version).name;
    if (!one.deletedAt && text(one.name).toLowerCase() === name.toLowerCase()) refuseNewScriptName(head.id, name, one);
    return name;
  }

  async function remoteAct(call, ctx, action, args) {
    const relay = ctx.relay;
    const where = { name: relay.name, local: false };
    const { relay: _relay, ...sent } = args;
    const grantIdOf = (pipelineId) => pairedPipelineGrantId(relay.relayId, pipelineId);
    let extra = {};
    // A script write is a write of an existing pipeline: its version is the script's, its text the script's code.
    const scriptWrite = action === 'update_pipeline' && !!text(args.script);
    const pipelineText = action === 'update_pipeline' && !scriptWrite ? args.text : '';
    if (action === 'update_pipeline' && args.create && !scriptWrite) {
      let key = text(args.pipeline);
      if (args.text) {
        try { key = text(parsePipelineText(args.text)?.model?.pipeline) || key; } catch {}
      }
      await needCreateRight(call, key, where);
      const link = args.text ? projectLinkChanged(null, safeModel(args.text)) : null;
      if (link) await needLinkRight(call, link, where);
      extra = { rightsAllowed: link ? [CREATE_RIGHT, LINK_RIGHT] : [CREATE_RIGHT] };
    } else if (GRANTED_ACTIONS.includes(action)) {
      const head = await homeHead(ctx, action, args);
      if (action === 'update_pipeline' && !scriptWrite && args.version !== undefined && args.version !== null && Number(args.version) !== head.version) {
        throw new Refusal(409, PIPELINE_ERRORS.conflict,
          `the pipeline changed since version ${args.version} (now ${head.version}); re-read it and retry if the change still fits. Nothing was changed.`,
          { details: { pipelineId: head.id, version: head.version } });
      }
      const scripts = [...new Set([...head.scripts, ...(pipelineText ? pipelineScriptSegments(safeModel(pipelineText)) : [])])];
      const remote = [...new Set([...head.remoteCalls, ...(pipelineText ? remoteCallLabels(safeModel(pipelineText)) : [])])];
      const grant = { grantId: grantIdOf(head.id), key: head.key, id: head.id };
      // What the owner allowed: that pipeline, at the version read before the card.
      if (action !== 'control_run' || args.controls) sent.pipeline = head.id;
      // A script's version stays the agent's: that relay checks it.
      if (action === 'update_pipeline' && !scriptWrite) sent.version = head.version;
      if (head.agentsMayRun && RUN_ACTIONS.includes(action)) {
        // That relay decides: this one only shows no card, and sends the levels
        // this session holds anyway. Switched off meanwhile, it refuses; then
        // the card is asked here and the call sent once more.
        const held = levelsHeld(grant.grantId, call.conversationId).filter((level) => pipelineGrantLevelsFor(action).includes(level));
        const unasked = held.length ? { grantLevels: held } : {};
        try {
          return await answered(action === 'run_pipeline' ? await postRunAndWait(ctx, sent, unasked) : await post(ctx, action, sent, unasked));
        } catch (error) {
          if (held.length || text(error?.remoteBody?.code) !== REMOTE_RELAY_ERROR_CODES.pipelineGrantRequired) throw error;
        }
      }
      // A script write: that relay's script before the card, which names it.
      const cardScript = scriptWrite ? await homeScriptCheck(ctx, head, args) : '';
      await needGrant(call, action, grant, scripts, where, remote, cardScript);
      extra = { grantLevels: pipelineGrantLevelsFor(action) };
      if (action === 'update_pipeline' && !scriptWrite && (args.revert || (args.text && !args.delete))) {
        const link = await homeLinkChange(ctx, head, args);
        if (link) {
          await needLinkRight(call, link, where);
          extra.rightsAllowed = [LINK_RIGHT];
        }
      }
    }
    return answered(action === 'run_pipeline' ? await postRunAndWait(ctx, sent, extra) : await post(ctx, action, sent, extra));

    // The home's answer as the agent reads it: the grant it holds or was given there.
    function answered(answer) {
      const body = isPlainObject(answer) ? { ...answer } : {};
      delete body.ok;
      const pipelineId = text(body.pipeline?.id);
      if (action === 'read_pipeline' && pipelineId && !args.rev) body.grant = levelsHeld(grantIdOf(pipelineId), call.conversationId);
      // A script's created or deleted is that script's: the pipeline's grants stay as they are.
      if (action === 'update_pipeline' && pipelineId && !scriptWrite) {
        try {
          if (body.created) body.grant = grants()?.grantCreator?.({ pipelineId: grantIdOf(pipelineId), conversationId: call.conversationId }) ? ['edit'] : [];
          else if (body.deleted) grants()?.revokePipeline?.(grantIdOf(pipelineId));
        } catch (error) {
          logger?.warn?.(`${LOG_PREFIX} the grant of a pipeline on a paired relay was not kept: ${error?.message || error}`);
        }
      }
      return { status: 200, body: { ok: true, ...body, relay: relay.name } };
    }
  }

  // `script` to a paired relay older than PIPELINE_SCRIPT_ARG_MIN_VERSION (or
  // of a version not known here) is refused before anything is sent: that
  // relay would drop it and read or write the whole pipeline.
  function refuseOldScriptRelay(relay, action, args) {
    if (!text(args?.script)) return;
    const version = text(relay?.version);
    if (parseSemverIsh(version) && compareSemverIsh(version, PIPELINE_SCRIPT_ARG_MIN_VERSION) >= 0) return;
    const runs = version ? `runs OAR ${version}` : 'runs an OAR whose version this relay does not know';
    const would = action === 'read_pipeline' ? 'answer with the whole pipeline' : 'write the whole pipeline';
    throw new Refusal(409, REMOTE_RELAY_ERROR_CODES.unsupported,
      `Relay "${relay.name}" ${runs}, which does not know the script argument: it would ${would} instead. A pipeline's scripts there need OAR ${PIPELINE_SCRIPT_ARG_MIN_VERSION} or later. Nothing was sent.`,
      { version: version || null, needed: PIPELINE_SCRIPT_ARG_MIN_VERSION, note: 'Ask the user to update that relay.' });
  }

  async function runThere(call, action, args, relay) {
    if (action === 'organize_pipelines') throw peerRefused(relay.name);
    const write = PIPELINE_WRITE_ACTIONS.includes(action);
    if (!access(call.conversationId, relay)) {
      throw new Refusal(403, REMOTE_RELAY_ERROR_CODES.locked,
        `Relay "${relay.name}" is locked in this conversation. Ask the user to mention @${relay.name} (or its name) in a message to allow work there.`);
    }
    permit(relay, action);
    if (write) needWriter(call, action);
    refuseOldScriptRelay(relay, action, args);
    needRate(call, write, relay.name);
    const ctx = await startCtx(call, relay);
    try {
      return await remoteAct(call, ctx, action, args);
    } catch (error) {
      if (isRemoteRelayError(error)) throw new Reply(homeRefusal(error, relay, action, args));
      throw error;
    }
  }

  /**
   * One pipeline action, its arguments checked by the contract. Resolves
   * `{ status, body }`; never throws. `waitNote`: the dispatcher's words on a
   * wait_seconds cut to this relay's longest wait, added to the answer's note.
   */
  async function run({ conversationId, action, args = {}, req = null, signal, waitNote = '' } = {}) {
    const write = PIPELINE_WRITE_ACTIONS.includes(action);
    const call = { conversationId: text(conversationId), req, signal, relayName: REMOTE_RELAY_LOCAL_ALIAS, caller: null };
    let relayName = REMOTE_RELAY_LOCAL_ALIAS;
    let relayId = null;
    let reply;
    try {
      call.relayName = await selfName();
      relayName = call.relayName;
      relayId = selfRelayId() || null;
      const where = (action === 'step_result' && await stepHomeOf(call, args?.relay)) || await whereOf(call, args?.relay);
      if (where.failure) return where.failure;
      if (where.relay) {
        relayName = text(where.relay.name) || relayName;
        relayId = text(where.relay.relayId) || null;
        reply = await runThere(call, action, args || {}, where.relay);
      } else {
        reply = await runHere(call, action, args || {});
      }
    } catch (error) {
      reply = knownFailure(relayName, action, error) || unexpected(relayName, action, error, `conv=${shortId(call.conversationId)}`);
    }
    if (write) {
      const ok = reply.status === 200;
      try {
        auditWrite({
          conversationId: call.conversationId,
          action,
          relay: { name: relayName, id: relayId },
          session: null,
          outcome: ok ? 'ok' : text(reply.body?.code) || String(reply.status),
          ok,
        });
      } catch {}
    }
    if (!text(waitNote) || !isPlainObject(reply?.body)) return reply;
    return { ...reply, body: { ...reply.body, note: [reply.body.note, waitNote].map(text).filter(Boolean).join(' ') } };
  }

  // ─── From a paired relay (the home's side) ────────────────────────────────

  /**
   * One call of a paired relay's agent on REMOTE_RELAY_PIPELINE_PEER_PATH:
   * body `{ action, args, origin, rightsAllowed?, grantLevels? }`. Resolves
   * `{ status, body }`, never throws. `signal` aborts when the request goes
   * away: a run_pipeline that waits stops waiting.
   */
  async function peer({ req, inbound = null, signal = null } = {}) {
    const pairing = currentPeerPairing(registry, principalOf(req));
    if (!pairing) {
      return failure(403, REMOTE_RELAY_ERROR_CODES.peerKeyRequired,
        'This route takes calls only with the key of a current pairing with this relay. Nothing was read or changed.');
    }
    if (!remoteRelayInboundEnabled(inbound)) return { status: 403, body: { ok: false, ...REMOTE_INBOUND_DISABLED_RESPONSE } };
    const body = isPlainObject(req?.body) ? req.body : {};
    const action = text(body.action);
    // This relay's own permission for that pairing decides, whatever the
    // calling relay checked on its side: a pipeline runs code here.
    const permission = normalizeRemoteRelayPermission(pairing.entry?.permission);
    if (handles(action) && !remoteRelayPermissionAllows(permission, action)) {
      return failure(403, REMOTE_RELAY_ERROR_CODES.forbidden,
        `This relay gives yours the permission "${permission}"; ${action} needs "${remoteRelayActionPermission(action)}". Nothing was read or changed.`,
        { permission, needed: remoteRelayActionPermission(action) });
    }
    if (action === 'organize_pipelines') return knownFailure(await selfName(), action, peerRefused());
    const write = PIPELINE_WRITE_ACTIONS.includes(action);
    let relayName = REMOTE_RELAY_LOCAL_ALIAS;
    let conversationId = '';
    let reply;
    try {
      relayName = await selfName();
      if (!handles(action)) throw new Refusal(400, REMOTE_RELAY_ERROR_CODES.invalidInput, `action must be one of: ${REMOTE_RELAY_PIPELINE_ACTIONS.join(', ')}. Nothing was read or changed.`);
      const { origin } = readRemoteRelayRequest(req, inbound || {});
      conversationId = text(origin?.conversationId);
      const { relay: _relay, ...sent } = isPlainObject(body.args) ? body.args : {};
      const validation = validateRemoteRelayToolInput({ ...sent, action });
      if (!validation.ok) throw new Refusal(400, validation.code || REMOTE_RELAY_ERROR_CODES.invalidInput, validation.error);
      // A paired relay's run_pipeline waits here at most a short hop, inside its request timeout (the caller reads on after it).
      if (validation.args.wait_seconds > PEER_HOP_WAIT_MAX_SECONDS) validation.args.wait_seconds = PEER_HOP_WAIT_MAX_SECONDS;
      if (write && !conversationId) {
        throw new Refusal(400, REMOTE_RELAY_ERROR_CODES.invalidInput, 'A write from a paired relay names its calling session (origin.conversationId). Nothing was changed.', { field: 'origin' });
      }
      const rights = Array.isArray(body.rightsAllowed) ? body.rightsAllowed.map(text) : [];
      const levels = Array.isArray(body.grantLevels) ? body.grantLevels.map(text) : [];
      const peerName = text(pairing.entry?.name);
      const call = {
        conversationId,
        relayName,
        signal,
        actor: { kind: 'peer', relayId: pairing.relayId, conversationId, relayName: peerName },
        peerEditGrant: permission === 'full' && levels.includes('edit'),
        // The calling relay asked its owner; this relay takes its word.
        needCreate: async () => {
          if (!rights.includes(CREATE_RIGHT)) {
            throw new Refusal(403, REMOTE_RELAY_ERROR_CODES.agentRightRequired, `The calling relay did not grant the agent right "${CREATE_RIGHT}" for this create. Nothing was changed.`, { right: CREATE_RIGHT });
          }
        },
        // A link this relay sees change (its own projectLinkChanged): only with that relay's word.
        needLink: async (link) => {
          if (!rights.includes(LINK_RIGHT)) {
            throw new Refusal(403, REMOTE_RELAY_ERROR_CODES.agentRightRequired, `The calling relay did not grant the agent right "${LINK_RIGHT}" for the project link to "${link.key}". Nothing was changed.`, { right: LINK_RIGHT });
          }
        },
        needGrant: async (wanted, view) => {
          if (!pipelineGrantLevelsFor(wanted).some((level) => levels.includes(level))) {
            throw new Refusal(403, REMOTE_RELAY_ERROR_CODES.pipelineGrantRequired, `The calling relay did not grant this session the pipeline "${view.key}" for ${wanted}. Nothing was changed.`, { pipeline: { id: view.id, key: view.key } });
          }
        },
        // The run grant on a child is kept on the calling relay, which this one
        // cannot check: a save that adds a call is refused, naming the child.
        needCall: async (child, added) => {
          if (added) throw new Refusal(403, REMOTE_RELAY_ERROR_CODES.pipelineGrantRequired, `A save from a paired relay cannot add a call to the pipeline "${child.key}" on this relay: its run grant cannot be checked here. Nothing was changed.`, { pipeline: { id: child.id, key: child.key } });
        },
        // The same for a call of a pipeline on a relay paired with this one.
        needRemoteCall: async (label) => {
          throw new Refusal(403, REMOTE_RELAY_ERROR_CODES.pipelineGrantRequired, `A save from a paired relay cannot add a call to the pipeline ${label}: this relay's owner adds those. Nothing was changed.`, { call: label });
        },
        // The grants live on the calling relay, which answers them itself.
        levels: () => [],
        created: () => false,
      };
      const acted = await actions.act(call, action, validation.args);
      // A run's texts about this relay's pipeline root (a step's cwd_refused, copied into the run's error and cards) name this relay, no path here.
      const answer = PAIRED_RUN_ACTIONS.includes(action) ? pairedRunTexts(acted, relayName) : acted;
      // Arguments this relay does not take, named as a local call names them.
      reply = { status: 200, body: { ok: true, relay: relayName, ...answer, ...(validation.ignored?.length ? { ignored: validation.ignored } : {}) } };
    } catch (error) {
      reply = knownFailure(relayName, action, error) || unexpected(relayName, action || 'peer call', error, `relay=${shortId(pairing.relayId)}`);
    }
    if (write) {
      try {
        logger?.log?.(`${LOG_PREFIX} peer ${action} relay=${shortId(pairing.relayId)} conv=${shortId(conversationId)} → ${reply.status === 200 ? 'ok' : text(reply.body?.code) || reply.status}`);
      } catch {}
    }
    return reply;
  }

  return { handles, run, peer };
}

/** Waits `ms`, or less when `signal` aborts. */
function sleep(ms, signal = null) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', done);
      resolve();
    }
    signal?.addEventListener?.('abort', done, { once: true });
  });
}

function safeModel(pipelineText) {
  try {
    const parsed = parsePipelineText(pipelineText);
    return parsed?.ok ? parsed.model : null;
  } catch {
    return null;
  }
}

// The calls of pipelines on paired relays a write leaves or brings in, for the card: "<segment>: <key> on <relay>".
function remoteCallLabels(model, newText = '') {
  const labels = new Set(remoteCalls(model).map((entry) => `${entry.segment}: ${entry.key} on ${entry.relay}`));
  if (newText) for (const entry of remoteCalls(safeModel(newText))) labels.add(`${entry.segment}: ${entry.key} on ${entry.relay}`);
  return [...labels];
}
