'use strict';

/**
 * The project link of a pipeline: `project: { key, milestone:
 * per_run | <key> }` mirrors each run into a project of this relay.
 *
 * - per_run: each run gets a milestone `<pipeline>-<run seq>`; a milestone
 *   key: the run's slices go into that open milestone. One slice per
 *   segment, keyed `<pipeline>-<seq>-<segment>` (cut to the project's key
 *   length with a short hash), `depends_on` following the plain wires.
 * - Step edges move the slices: a step's session claims its slice
 *   (in_progress), a succeeded step sets it implemented, a check that
 *   passed verifies the implemented slices it reads (as the check step's
 *   session: the project's same-line rule applies), an owner gate answered
 *   with a forward choice is verified by the owner who answered its card.
 *   Failed and cancelled attempts are notes; a segment the run's route left
 *   out is dropped. A slice only moves forward: an implemented or verified
 *   slice whose segment runs again (a send-back) gets a note.
 * - A run adopts only the milestone and slices it made itself (its run id
 *   is in their text): when a deleted pipeline's key is used again and run
 *   numbers restart, the new run's keys carry its pipeline's id instead.
 * - The run is the source, the slices a mirror: the engine never reads a
 *   slice, and a move the project refuses (a hand edit, a repo project with
 *   no commit, the same session line, an unknown answerer) becomes a note,
 *   never a forced write.
 *
 * Writes go through the project service's own calls, each with a write id
 * per step and edge, so the engine's at-least-once end hooks are no-ops the
 * second time. A step's session writes as itself, on this relay or on a
 * paired one (its relay and session id there), with the step it runs for
 * kept as context (run, step, segment). A step without a session (script,
 * HTTP, image, branch, a gate), and the milestone and slices
 * themselves, are written as the run: an in-process agent whose
 * conversation id has a space in it, so no session row, agent token or peer
 * can ever be it (runActorId).
 *
 * - Fan-out items: a body segment is one slice for all its items.
 *   The first item step of a segment claims it (once per fanout step), a
 *   failed or cancelled item is a note, an item that succeeds (a check or
 *   gate too) moves nothing. When the fanout step succeeds, each body slice
 *   is implemented if an item that was not dropped succeeded in it, else
 *   dropped (an empty list, every item skipped it or was dropped); an
 *   implemented or verified slice stays. Either way it gets a summary note.
 */

import { createHash } from 'node:crypto';

import { FANOUT_TYPE, fanoutPlan, itemKeyOf, readItemKey } from '../../shared/pipeline-fanout.mjs';
import { parsePipelineText } from '../../shared/pipeline-format.mjs';
import { readSegmentInput } from '../../shared/pipeline-ports.mjs';
import { createPipelineRunRepository } from '../repositories/pipeline-run-repository.mjs';
import { PIPELINE_CARD_SYSTEM, PIPELINE_GATE_SYSTEM, stepRelayId } from './pipeline-engine.mjs';
import { fanoutState } from './pipeline-fanout.mjs';
import { skippedAfterFailure, skippedByPolicy } from './pipeline-relay-offline.mjs';
import { pipelineGraph } from './pipeline-graph.mjs';
import { linkKey } from './pipeline-link-key.mjs';

export { linkKey };

export const PROJECT_LINK_PER_RUN = 'per_run';
const NOTE_CLIP = 600;
// Segment types whose step claims its slice once its session is known
// (onStepSession); the others claim as the run when they start.
const SESSION_TYPES = new Set(['agent', 'check']);
// Parsed revisions kept at once (the oldest goes first).
export const PROJECT_LINK_MODEL_CACHE = 64;

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const clip = (value, max = NOTE_CLIP) => {
  const clean = text(value).replace(/\s+/g, ' ');
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

/** The run's own writer id: a space in it, so no conversation row or token is ever this. */
export function runActorId(runId) {
  return `pipeline run ${text(runId)}`;
}

/** The model's project link: { key, milestone } (milestone per_run by default), or null. */
export function projectLinkOf(model) {
  const link = isMap(model?.project) ? model.project : null;
  const key = text(link?.key);
  if (!key) return null;
  return { key, milestone: text(link.milestone) || PROJECT_LINK_PER_RUN };
}

/**
 * Whether a save changes the project link (RIGHTS-TOOLS asks for the
 * saver's `slices` right then): null when it stays the same or is removed,
 * else the new link { key, milestone }. Pure: no database, no I/O. A link
 * names a project of this relay only, so it carries no relay.
 */
export function projectLinkChanged(oldModel, newModel) {
  const before = projectLinkOf(oldModel);
  const after = projectLinkOf(newModel);
  if (!after) return null;
  if (before && before.key === after.key && before.milestone === after.milestone) return null;
  return { key: after.key, milestone: after.milestone };
}

/** The segments in an order where every wire's source comes before its reader (file order otherwise). */
function wireOrder(graph) {
  const done = new Set();
  const out = [];
  const visit = (key, path = new Set()) => {
    if (done.has(key) || path.has(key)) return;
    path.add(key);
    for (const source of graph.sources(key)) visit(source, path);
    path.delete(key);
    done.add(key);
    out.push(key);
  };
  for (const key of graph.order) visit(key);
  return out;
}

export function createPipelineProjectLink({
  engine,
  pipelines,
  // The project parts (project-tool.mjs createProjectParts), or a function answering them.
  projects,
  db = null,
  runs = db ? createPipelineRunRepository(db) : null,
  // The answered card of a gate step: { status, answeredVia } or null (relay_asks by default).
  gateAnswer = null,
  // Follows compacted_into to the live session (the engine's own function).
  liveConversationId = (id) => id,
  now = () => Date.now(),
  logger = console,
} = {}) {
  const parts = () => (typeof projects === 'function' ? projects() : projects) || null;
  const models = new Map();
  // runId -> { projectId, projectKey, milestoneKey, slices: Map(segment -> sliceKey) } | { off: reason }
  const plans = new Map();
  const warned = new Set();
  let askSql = null;

  function warn(message) {
    try { logger?.warn?.(`[pipelines] project link: ${message}`); } catch {}
  }

  function service() {
    return parts()?.service?.() || null;
  }

  function selfRelayId() {
    try { return text(parts()?.selfRelayId?.()); } catch { return ''; }
  }

  function modelOf(run) {
    const key = `${run.pipelineId}:${run.rev}`;
    if (!models.has(key)) {
      const found = pipelines.revision(run.pipelineId, run.rev, { deleted: true });
      const parsed = parsePipelineText(found.text);
      if (models.size >= PROJECT_LINK_MODEL_CACHE) models.delete(models.keys().next().value);
      models.set(key, parsed.ok ? parsed.model : null);
    }
    return models.get(key);
  }

  // -- actors -------------------------------------------------------------------------

  function runActor(run) {
    return {
      kind: 'agent',
      relayId: selfRelayId(),
      conversationId: runActorId(run.id),
      calledAs: 'pipeline',
      relayName: '',
      rights: ['slices', 'milestones'],
      lineage: [],
    };
  }

  /**
   * The step's session as a writer, or null when the step has none. A step
   * on a paired relay is its session there (that relay's id and the id its
   * bootstrap answered), with the step it runs for as the context. A
   * session this relay's pipelines made has the session alone as its line;
   * a permanent executor's session there has a line this relay cannot know,
   * so it verifies nothing.
   */
  function sessionActor(step) {
    const named = text(step.conversationId);
    if (!named) return null;
    const there = stepRelayId(step.relay, selfRelayId());
    if (there) {
      const known = text(step.executor?.kind) !== 'permanent';
      return {
        kind: 'agent',
        relayId: there,
        conversationId: named,
        calledAs: named,
        relayName: '',
        rights: [],
        lineage: known ? [{ relayId: there, conversationId: named }] : null,
        lineageUnknown: !known,
        run: stepContext(step),
      };
    }
    // A step can still name a session that was compacted since: its claim belongs to the live one.
    let conversationId = named;
    try { conversationId = text(liveConversationId(named)) || named; } catch {}
    const self = selfRelayId();
    let context = null;
    try { context = parts()?.verifier?.()?.verifierContext?.(conversationId) || null; } catch { context = null; }
    return {
      kind: 'agent',
      relayId: self,
      conversationId: text(context?.conversationId) || conversationId,
      calledAs: conversationId,
      relayName: '',
      rights: [],
      lineage: context ? context.lineage : null,
      lineageUnknown: context ? !!context.lineageUnknown : true,
      run: stepContext(step),
    };
  }

  /** The step a session writes for: what its history entries keep of the run. */
  function stepContext(step) {
    return { runId: text(step.runId), stepId: text(step.id), segment: text(step.segment) };
  }

  /**
   * The link a step's session is created with: the run's project and the
   * slice of the step's segment, of this relay, built from the run's own
   * plan alone. Null when the run is not mirrored or the segment has no slice.
   */
  function sessionRefOf(step, run) {
    try {
      const plan = planOf(run);
      const key = plan ? sliceOf(plan, step) : null;
      const sliceId = key ? text(sliceState(plan, key)?.id) : '';
      const homeRelayId = selfRelayId();
      return sliceId && homeRelayId ? { homeRelayId, projectId: plan.projectId, sliceId } : null;
    } catch (error) {
      warn(`run ${run?.id}: the step's project link was not read (${error?.message || error})`);
      return null;
    }
  }

  /** The owner who answered a gate step's card on this relay's own UI, or null when not known. */
  function gateAnswerOf(step) {
    if (typeof gateAnswer === 'function') return gateAnswer(step) || null;
    if (!db) return null;
    try {
      askSql ??= db.prepare(`SELECT status, answered_via AS answeredVia FROM relay_asks
        WHERE json_extract(creator_json, '$.system') IN (?, ?) AND json_extract(creator_json, '$.stepId') = ?
        ORDER BY answered_at DESC LIMIT 1`);
      return askSql.get(PIPELINE_CARD_SYSTEM, PIPELINE_GATE_SYSTEM, step.id) || null;
    } catch {
      return null;
    }
  }

  function ownerAnswered(step) {
    const answer = gateAnswerOf(step);
    if (!answer || answer.status !== 'answered') return false;
    const via = text(answer.answeredVia);
    return !via || via === selfRelayId();
  }

  // -- the run's milestone and slices -------------------------------------------------

  function off(run, reason) {
    plans.set(run.id, { off: reason });
    if (!warned.has(run.id)) {
      warned.add(run.id);
      warn(`run ${run.id} of ${run.pipelineKey} is not mirrored: ${reason}`);
      recordRef(run, { error: reason });
    }
    return null;
  }

  /** The ref stored on the run row, or null. */
  function storedRef(run) {
    if (!runs) return null;
    try {
      const ref = JSON.parse(runs.runById(run.id)?.project_ref_json || 'null');
      return ref && typeof ref === 'object' && !Array.isArray(ref) ? ref : null;
    } catch {
      return null;
    }
  }

  /** Stores the run's ref; the same ref again writes nothing (restart, replayed hooks). */
  function recordRef(run, ref) {
    if (!runs) return;
    try {
      const value = JSON.stringify(ref);
      if (runs.runById(run.id)?.project_ref_json === value) return;
      runs.updateRun(run.id, { project_ref_json: value }, new Date(now()).toISOString());
    } catch (error) {
      warn(`run ${run.id}: the project ref was not stored: ${error?.message || error}`);
    }
  }

  /** The run's plan, making its milestone and slices the first time; null when the run is not mirrored. */
  function planOf(run) {
    if (plans.has(run.id)) {
      const known = plans.get(run.id);
      return known.off ? null : known;
    }
    let model;
    try {
      model = modelOf(run);
    } catch (error) {
      return off(run, `revision ${run.rev} cannot be read (${error?.message || error})`);
    }
    const link = projectLinkOf(model);
    if (!link) {
      plans.set(run.id, { off: 'no project link' });
      return null;
    }
    const projectsHere = service();
    if (!projectsHere) return off(run, 'projects are not available on this relay');
    let view;
    try {
      view = projectsHere.readProject(link.key, { historyLimit: 0 });
    } catch (error) {
      return off(run, `project ${link.key} is not a project of this relay (${error?.code || error?.message || error})`);
    }
    const graph = pipelineGraph(model);
    const pipelineKey = text(run.pipelineKey) || text(model.pipeline) || 'pipeline';
    const perRun = link.milestone === PROJECT_LINK_PER_RUN;
    const actor = runActor(run);
    const writeId = (what) => `pl:${run.id}:${what}`.slice(0, 200);
    // The run id in the text marks what this run made: only that is adopted again (restart, replayed hooks).
    const intro = `Mirrored from pipeline ${pipelineKey}, run ${run.seq} (${run.id}). The run is the source: editing this slice does not steer the run.`;
    const ours = (body) => String(body || '').includes(`(${run.id})`);
    const known = new Map(view.milestones.flatMap((entry) => entry.slices.map((slice) => [slice.key, slice])));
    const keysOf = (...stem) => ({
      milestoneKey: perRun ? linkKey(...stem) : link.milestone,
      slices: new Map(graph.order.map((segment) => [segment, linkKey(...stem, segment)])),
    });
    const taken = (keys) => (perRun && view.milestones.some((entry) => entry.key === keys.milestoneKey && !ours(entry.goal)))
      || [...keys.slices.values()].some((key) => known.has(key) && !ours(known.get(key).notes));
    // A restart takes the keys the run stored when it made them, so an
    // edited note or goal never makes a second set mid-run.
    const stored = storedRef(run);
    let stem = stored?.projectKey === link.key && Array.isArray(stored.stem) ? stored.stem : null;
    let keys = stem && keysOf(...stem);
    if (!keys || keys.milestoneKey !== stored.milestoneKey) {
      // Run numbers restart when a deleted pipeline's key is used again: keys
      // another run made are never adopted; this run's then carry its pipeline's id.
      stem = [pipelineKey, run.seq];
      keys = keysOf(...stem);
      if (taken(keys)) {
        stem = [pipelineKey, createHash('sha256').update(text(run.pipelineId)).digest('hex').slice(0, 6), run.seq];
        keys = keysOf(...stem);
      }
      if (taken(keys)) return off(run, `the milestone and slice keys of run ${run.seq} are taken in project ${link.key}`);
    }
    const { milestoneKey, slices } = keys;
    try {
      let milestone = view.milestones.find((entry) => entry.key === milestoneKey) || null;
      if (!milestone && !perRun) return off(run, `milestone ${milestoneKey} is not in project ${link.key}`);
      if (milestone && milestone.state !== 'open') return off(run, `milestone ${milestoneKey} of project ${link.key} is ${milestone.state}`);
      if (!milestone) {
        const title = clip(`${text(model.title) || pipelineKey} run ${run.seq}`, 200);
        projectsHere.addMilestone(actor, link.key, { key: milestoneKey, title, goal: intro }, { writeId: writeId('milestone') });
      }
      const have = new Set(known.keys());
      // In the pipeline's order also when new slices go on top: each after the one before.
      let previous = null;
      for (const segment of wireOrder(graph)) {
        const key = slices.get(segment);
        if (have.has(key)) {
          previous = known.get(key)?.id || previous;
          continue;
        }
        const type = text(graph.segment(segment)?.type);
        previous = projectsHere.addSlice(actor, link.key, {
          milestone: milestoneKey,
          key,
          title: clip(`${segment}${type ? ` (${type})` : ''}: ${pipelineKey} run ${run.seq}`, 200),
          notes: intro,
          dependsOn: graph.sources(segment).map((source) => slices.get(source)).filter(Boolean),
        }, { writeId: writeId(`slice:${segment}`), topAfter: previous })?.sliceId || previous;
        have.add(key);
      }
      const projectId = view.project.id;
      const plan = { projectId, projectKey: link.key, milestoneKey, mode: perRun ? PROJECT_LINK_PER_RUN : 'milestone', slices, graph, model };
      plans.set(run.id, plan);
      recordRef(run, { projectId, projectKey: link.key, milestoneKey, mode: plan.mode, stem });
      return plan;
    } catch (error) {
      return off(run, `the milestone or slices could not be made (${error?.code || error?.message || error})`);
    }
  }

  /** The slice key a step mirrors into (an item step: its body segment's one slice), or null. */
  function sliceOf(plan, step) {
    return plan.slices.get(step.segment) || null;
  }

  function sliceState(plan, key) {
    try {
      const view = service().readProject(plan.projectKey, { historyLimit: 0, milestone: plan.milestoneKey });
      for (const milestone of view.milestones) {
        const found = milestone.slices.find((slice) => slice.key === key);
        if (found) return found;
      }
    } catch {}
    return null;
  }

  // -- writes ---------------------------------------------------------------------------

  function note(plan, run, key, paragraph, writeId) {
    try {
      service().appendSliceNote(runActor(run), plan.projectKey, key, clip(paragraph, 1_500), { writeId: `pl:${writeId}`.slice(0, 200) });
      return true;
    } catch (error) {
      warn(`run ${run.id}: note on ${key} not added (${error?.code || error?.message || error})`);
      return false;
    }
  }

  /** setSliceState, or the reason it was refused (no throw). */
  function move(plan, actor, key, input, writeId) {
    try {
      service().setSliceState(actor, plan.projectKey, key, input, { writeId: `pl:${writeId}`.slice(0, 200) });
      return null;
    } catch (error) {
      return clip(`${error?.code || 'error'}: ${error?.message || error}`, 300);
    }
  }

  function claim(plan, run, step, actor, who) {
    const key = sliceOf(plan, step);
    if (!key) return;
    const slice = sliceState(plan, key);
    if (!slice) return;
    const tag = `${step.id}:claim:${who}`;
    if (slice.state === 'planned' || slice.state === 'ready') {
      const refused = move(plan, actor, key, { state: 'in_progress' }, tag);
      if (refused) note(plan, run, key, `Attempt ${step.attempt} of ${step.segment} started; the slice stays ${slice.state} (${refused}).`, `${tag}:note`);
    } else if (slice.state === 'in_progress') {
      // A retry in another session: the claim stays where it is, the note says where the work goes on.
      const refused = move(plan, actor, key, { state: 'in_progress' }, tag);
      if (refused) note(plan, run, key, `Attempt ${step.attempt} of ${step.segment} started (${refused}).`, `${tag}:note`);
    } else {
      note(plan, run, key, `Attempt ${step.attempt} of ${step.segment} started; the slice is ${slice.state} and stays so.`, `${tag}:note`);
    }
  }

  /** in_progress (claimed by `actor` when still planned), then implemented; a note when the project refuses. */
  function implement(plan, run, step, actor) {
    const key = sliceOf(plan, step);
    if (!key) return false;
    let slice = sliceState(plan, key);
    if (!slice) return false;
    const tag = `${step.id}:done`;
    if (slice.state === 'planned' || slice.state === 'ready') {
      move(plan, actor, key, { state: 'in_progress' }, `${tag}:claim`);
      slice = sliceState(plan, key) || slice;
    }
    if (slice.state === 'implemented') return true;
    if (slice.state !== 'in_progress') {
      note(plan, run, key, `Attempt ${step.attempt} of ${step.segment} succeeded; the slice is ${slice.state} and stays so.`, `${tag}:note`);
      return false;
    }
    const refused = move(plan, actor, key, { state: 'implemented' }, tag);
    if (!refused) return true;
    note(plan, run, key, `Attempt ${step.attempt} of ${step.segment} succeeded (run output, no commit); the slice stays in_progress (${refused}).`, `${tag}:note`);
    return false;
  }

  /** Verifies the slice of `segment` when it is implemented; a note when the project refuses. */
  function verify(plan, run, step, segment, actor, checkNote, tag) {
    const key = plan.slices.get(segment);
    if (!key) return;
    const slice = sliceState(plan, key);
    if (!slice || slice.state !== 'implemented') return;
    if (!actor) {
      note(plan, run, key, `${checkNote}; not verified: ${step.segment} has no session of this relay that may verify.`, `${tag}:note`);
      return;
    }
    const refused = move(plan, actor, key, { state: 'verified', checkNote }, tag);
    if (refused) note(plan, run, key, `${checkNote}; not verified (${refused}).`, `${tag}:note`);
  }

  function whyFailed(step) {
    const error = isMap(step.error) ? step.error : {};
    return clip([text(error.code), text(error.message)].filter(Boolean).join(': ') || 'no reason given', 500);
  }

  // A step skipped by its own policy (failure.skip, offline: skip): a note, the slice stays as it is.
  function policySkipNote(step, what, run) {
    if (!isMap(step.error) || !skippedByPolicy(step.error)) return null;
    return `${what} ${skippedAfterFailure(step.error) ? 'failed and was skipped' : 'was skipped'} in run ${run.seq}: ${whyFailed(step)}`;
  }

  // -- fan-out items ------------------------------------------------------------

  /** The fanouts of the run's model with their bodies (shared fanoutPlan), read once per plan. */
  function fanoutsOf(plan) {
    plan.fanouts ??= fanoutPlan(plan.model, readSegmentInput).fanouts;
    return plan.fanouts;
  }

  function fanoutRowState(fanoutStepId) {
    try { return fanoutState(runs?.stepById(fanoutStepId)); } catch { return null; }
  }

  /** The first item step of a segment claims its slice, once per fanout step; the others write nothing. */
  function itemClaim(plan, run, step, actor) {
    const key = sliceOf(plan, step);
    if (!key) return;
    const slice = sliceState(plan, key);
    if (!slice) return;
    const tag = `${text(step.parentStepId) || step.id}:claim:${step.segment}`;
    if (slice.state === 'planned' || slice.state === 'ready') {
      const refused = move(plan, actor, key, { state: 'in_progress' }, tag);
      if (refused) note(plan, run, key, `Items of ${step.segment} started; the slice stays ${slice.state} (${refused}).`, `${tag}:note`);
    } else if (slice.state !== 'in_progress') {
      note(plan, run, key, `Items of ${step.segment} run again in run ${run.seq}; the slice is ${slice.state} and stays so.`, `${tag}:again`);
    }
  }

  /** A failed, cancelled or policy-skipped item step is a note; one that succeeded or a branch skipped moves nothing. */
  function itemEnded(plan, run, step) {
    const key = sliceOf(plan, step);
    if (!key) return;
    const what = `Item ${step.itemKey}: attempt ${step.attempt} of ${step.segment}`;
    const skipNote = step.state === 'skipped' ? policySkipNote(step, what, run) : null;
    if (skipNote) {
      note(plan, run, key, skipNote, `${step.id}:skipped`);
    } else if (step.state === 'failed') {
      note(plan, run, key, `${what} failed in run ${run.seq}: ${whyFailed(step)}`, `${step.id}:failed`);
    } else if (step.state === 'cancelled' && !step.superseded) {
      const item = readItemKey(step.itemKey);
      const dropped = !!item && !!fanoutRowState(step.parentStepId)?.dropped.has(item.index);
      note(plan, run, key, `${what} was cancelled in run ${run.seq}${dropped ? ' (item dropped)' : ''}.`, `${step.id}:cancelled`);
    }
  }

  /**
   * The fanout step succeeded: each body slice is implemented when an item
   * not dropped succeeded in it, else dropped unless an item skipped it by
   * its own policy (failure.skip, offline: skip); an implemented or verified
   * slice stays. Each gets one summary note.
   */
  function fanoutEnded(plan, run, fanoutStep) {
    const body = fanoutsOf(plan).get(fanoutStep.segment)?.body;
    if (!body?.size) return;
    const state = fanoutRowState(fanoutStep.id)
      || { count: Number.isInteger(fanoutStep.outputs?.count) ? fanoutStep.outputs.count : 0, dropped: new Set() };
    // The newest row not superseded per body segment and item of this fanout step.
    const current = new Map();
    for (const row of engine.readRun(run.id).steps) {
      if (row.parentStepId !== fanoutStep.id || row.superseded || !text(row.itemKey)) continue;
      current.set(`${row.segment}\u0000${row.itemKey}`, row);
    }
    const dropped = [...state.dropped].sort((a, b) => a - b).map((index) => itemKeyOf(fanoutStep.segment, index));
    const actor = runActor(run);
    for (const segment of plan.graph.order) {
      if (!body.has(segment)) continue;
      const key = plan.slices.get(segment);
      if (!key) continue;
      let ok = 0;
      let skipped = 0;
      for (let index = 0; index < state.count; index += 1) {
        if (state.dropped.has(index)) continue;
        const row = current.get(`${segment}\u0000${itemKeyOf(fanoutStep.segment, index)}`);
        if (row?.state === 'succeeded') ok += 1;
        else if (row?.state === 'skipped' && isMap(row.error) && skippedByPolicy(row.error)) skipped += 1;
      }
      const summary = `Fan-out ${fanoutStep.segment} ended in run ${run.seq}: ${segment} succeeded in ${ok} of ${state.count} items${dropped.length ? `; dropped: ${dropped.join(', ')}` : ''}.`;
      const tag = `${fanoutStep.id}:fanout:${segment}`;
      let slice = sliceState(plan, key);
      if (!slice) continue;
      if (slice.state === 'implemented' || slice.state === 'verified' || slice.state === 'dropped') {
        note(plan, run, key, `${summary} The slice is ${slice.state} and stays so.`, `${tag}:note`);
        continue;
      }
      if (!ok && skipped) {
        note(plan, run, key, `${summary} ${skipped} skipped by their own policy: the slice stays ${slice.state}.`, `${tag}:note`);
        continue;
      }
      if (!ok) {
        const refused = move(plan, actor, key, { state: 'dropped', note: clip(summary, 1_000) }, tag);
        note(plan, run, key, refused ? `${summary} Not dropped (${refused}).` : `${summary} No item finished it: dropped.`, `${tag}:note`);
        continue;
      }
      if (slice.state === 'planned' || slice.state === 'ready') {
        move(plan, actor, key, { state: 'in_progress' }, `${tag}:claim`);
        slice = sliceState(plan, key) || slice;
      }
      const refused = slice.state === 'in_progress'
        ? move(plan, actor, key, { state: 'implemented' }, tag)
        : `the slice is ${slice.state}`;
      note(plan, run, key, refused ? `${summary} The slice stays ${slice.state} (${refused}).` : summary, `${tag}:note`);
    }
  }

  // -- the engine's edges --------------------------------------------------------------

  function guarded(name, fn) {
    return (...args) => {
      try {
        fn(...args);
      } catch (error) {
        warn(`${name} failed: ${error?.message || error}`);
      }
    };
  }

  function typeOf(plan, step) {
    return text(plan.graph.segment(step.segment)?.type);
  }

  const onStepStarted = guarded('onStepStarted', (step, run) => {
    const plan = planOf(run);
    if (!plan || !sliceOf(plan, step)) return;
    // A session's step is claimed by that session once it is known (onStepSession).
    if (SESSION_TYPES.has(typeOf(plan, step)) && !step.conversationId) return;
    if (text(step.itemKey)) {
      itemClaim(plan, run, step, sessionActor(step) || runActor(run));
      return;
    }
    claim(plan, run, step, sessionActor(step) || runActor(run), sessionActor(step) ? 'session' : 'run');
  });

  const onStepSession = guarded('onStepSession', (step, run) => {
    const plan = planOf(run);
    if (!plan || !sliceOf(plan, step)) return;
    const actor = sessionActor(step);
    if (text(step.itemKey)) {
      itemClaim(plan, run, step, actor || runActor(run));
      return;
    }
    claim(plan, run, step, actor || runActor(run), actor ? `session:${actor.conversationId}` : 'run');
  });

  const onStepEnded = guarded('onStepEnded', (step, run) => {
    const plan = planOf(run);
    if (!plan) return;
    const key = sliceOf(plan, step);
    if (!key) return;
    if (text(step.itemKey)) {
      itemEnded(plan, run, step);
      return;
    }
    const type = typeOf(plan, step);
    if (step.state === 'succeeded') {
      const actor = sessionActor(step);
      implement(plan, run, step, actor || runActor(run));
      if (type === FANOUT_TYPE) fanoutEnded(plan, run, step);
      if (type === 'check') {
        // The check passed (a verdict not ok is a failed attempt): it verifies what it reads.
        const checkNote = `Check ${step.segment} passed in run ${run.seq} (attempt ${step.attempt}).`;
        for (const source of plan.graph.sources(step.segment)) verify(plan, run, step, source, actor, checkNote, `${step.id}:verify:${source}`);
      } else if (type === 'owner_gate') {
        const route = text(step.route);
        const back = route && plan.graph.has(route) && plan.graph.isBackward(step.segment, route);
        const choice = text(step.outputs?.choice) || route || 'go on';
        if (back) {
          note(plan, run, key, `Gate ${step.segment} chose "${clip(choice, 80)}" in run ${run.seq}: sent back to ${route}.`, `${step.id}:gate:back`);
          return;
        }
        const checkNote = `Approved at gate ${step.segment}: ${clip(choice, 80)} (run ${run.seq}).`;
        // Only the owner who answered the gate's card verifies; else a note.
        const owner = ownerAnswered(step) ? { kind: 'person' } : null;
        verify(plan, run, step, step.segment, owner, checkNote, `${step.id}:verify:${step.segment}`);
        for (const source of plan.graph.sources(step.segment)) verify(plan, run, step, source, owner, checkNote, `${step.id}:verify:${source}`);
      }
      return;
    }
    if (step.state === 'failed') {
      note(plan, run, key, `Attempt ${step.attempt} of ${step.segment} failed in run ${run.seq}: ${whyFailed(step)}`, `${step.id}:failed`);
      return;
    }
    if (step.state === 'skipped') {
      const skipNote = policySkipNote(step, `Attempt ${step.attempt} of ${step.segment}`, run);
      if (skipNote) {
        note(plan, run, key, skipNote, `${step.id}:skipped`);
        return;
      }
      const slice = sliceState(plan, key);
      if (!slice || !['planned', 'ready'].includes(slice.state)) return;
      const refused = move(plan, runActor(run), key, { state: 'dropped', note: `run ${run.seq} took another route` }, `${step.id}:skipped`);
      if (refused) note(plan, run, key, `Run ${run.seq} took another route; ${step.segment} did not run (${refused}).`, `${step.id}:skipped:note`);
      return;
    }
    if (step.state === 'cancelled' && !step.superseded) {
      note(plan, run, key, `Attempt ${step.attempt} of ${step.segment} was cancelled in run ${run.seq}.`, `${step.id}:cancelled`);
    }
  });

  const onRunEnded = guarded('onRunEnded', (run) => {
    try {
      endPlan(run);
    } finally {
      plans.delete(run.id);
      warned.delete(run.id);
    }
  });

  function endPlan(run) {
    const plan = planOf(run);
    if (!plan) return;
    if (run.state !== 'succeeded') {
      const error = isMap(run.error) ? run.error : {};
      const why = clip(text(error.message) || text(error.code), 300);
      for (const key of new Set(plan.slices.values())) {
        const slice = sliceState(plan, key);
        if (!slice || ['verified', 'dropped'].includes(slice.state)) continue;
        note(plan, run, key, `Run ${run.seq} ended ${run.state}${why ? `: ${why}` : ''}.`, `${run.id}:end:${key}`);
      }
    }
  }

  function register() {
    engine.use({ onStepStarted, onStepSession, onStepEnded, onRunEnded });
  }

  /** What the link keeps in memory (tests): runs with a plan, parsed revisions, runs warned about. */
  const sizes = () => ({ plans: plans.size, models: models.size, warned: warned.size });

  /** The pause of a linked step's project (project-service resolveSessionRef), or null: no link, not paused or not read. */
  function pausedOf(step, run) {
    const link = sessionRefOf(step, run);
    try { return link ? service()?.resolveSessionRef(link.projectId)?.paused || null : null; } catch { return null; }
  }

  return { register, onStepStarted, onStepSession, onStepEnded, onRunEnded, planOf, sessionRefOf, pausedOf, sizes };
}
