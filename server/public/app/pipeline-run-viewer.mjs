// The Pipelines view's run viewer: a pipeline's run
// list, a run on the canvas (each segment's state and attempt, the wires
// into a running step animated, a waiting gate glowing), the run's steps,
// and a step's detail: its inputs and outputs as pretty-printed JSON, the
// error, the findings handed to the next attempt, the log tail and Open
// session. Plain builders over the engine's run and step views (GET
// /api/pipelines/:id/runs…); pipeline-run-viewer-ui.mjs loads and keeps.
// Every text from the server is drawn as text (textContent), never as markup.
//
// File values (file, image, model3d, … refs: { relay, path, bytes, … }) are
// shown as JSON until the file view registers itself with
// useFileRefView: images inline, file links with their size, 3D previews.

import { INPUTS_NODE, edgesOf } from './pipeline-model-edit.mjs';
import { wireKey } from './pipeline-canvas.mjs';

export const RUN_STATE_TEXT = Object.freeze({
  queued: 'queued',
  running: 'running',
  holding: 'held',
  succeeded: 'ok',
  failed: 'failed',
  cancelled: 'cancelled',
  skipped: 'skipped',
});
export const STEP_STATE_TEXT = Object.freeze({
  waiting: 'waiting',
  ready: 'ready',
  running: 'running',
  succeeded: 'ok',
  failed: 'failed',
  skipped: 'skipped',
  held: 'held',
  cancelled: 'cancelled',
});
const HOLD_TEXT = Object.freeze({
  failure: 'a step failed; waiting for the owner',
  route_loop: 'the run went back too often; waiting for the owner',
  step: 'waiting for the owner',
  paused: 'paused',
  pipeline_paused: 'the pipeline is paused',
  stall: 'a step is quiet',
});
const TRIGGER_TEXT = Object.freeze({
  manual: 'started by hand',
  agent: 'started by an agent',
  schedule: 'started by a schedule',
  webhook: 'started by a webhook',
  event: 'started by an event',
  pipeline: 'called by another pipeline',
  chat: 'started by a chat message',
  mail: 'started by a mail',
});
const ENDED_RUN = new Set(['succeeded', 'failed', 'cancelled', 'skipped']);

const toText = (value) => (typeof value === 'string' ? value.trim() : '');
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function el(doc, tag, className, text = null) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== null && text !== undefined) node.textContent = String(text);
  return node;
}

function button(doc, className, text, data = {}) {
  const node = el(doc, 'button', className, text);
  node.type = 'button';
  for (const [key, value] of Object.entries(data)) node.dataset[key] = value;
  return node;
}

/** A short time: "2026-12-17 20:31" in the browser's zone. */
export function runTime(iso) {
  const at = new Date(String(iso || ''));
  if (Number.isNaN(at.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** "42 s", "3 min 5 s", "2 h 4 min" between two times ('' when either is missing). */
export function durationText(from, to) {
  const ms = Date.parse(String(to || '')) - Date.parse(String(from || ''));
  if (!Number.isFinite(ms) || ms < 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min${s % 60 ? ` ${s % 60} s` : ''}`;
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

/** A value as pretty-printed JSON (two spaces); text that cannot be written says so. */
export function prettyJson(value) {
  if (value === undefined) return '';
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return '(this value cannot be shown as JSON)';
  }
}

/** Whether `value` is a file or folder ref: { relay, path, … }. */
export function isFileRef(value) {
  return isMap(value) && typeof value.path === 'string' && typeof value.relay === 'string';
}

// The file view registers how a file ref shows: (doc, ref, { port }) => Element | null.
let fileRefView = null;

/** The hook for the file view: how a file ref is drawn in the step detail (null: as JSON). */
export function useFileRefView(view) {
  fileRefView = typeof view === 'function' ? view : null;
}

/** "Run 12": the run's number in its pipeline. */
export function runLabel(run) {
  return `Run ${Number(run?.seq) || '?'}`;
}

/** "render run 4": a run of any pipeline ({ pipelineKey, seq }). */
export function runRefText(ref) {
  return `${toText(ref?.pipelineKey) || 'a pipeline'} run ${Number(ref?.seq) || '?'}`;
}

/** "child of render run 4": a child run's parent. */
export function childOfText(parent) {
  return `child of ${runRefText(parent)}`;
}

// A link to a run of this pipeline or of another one.
function runLink(doc, ref, text) {
  const node = button(doc, 'pipeline-run-link', text, { runOpenRun: toText(ref?.runId), runOpenPipeline: toText(ref?.pipelineId) });
  node.title = `Open ${runRefText(ref)}`;
  return node;
}

/** The child runs step `stepId` of run `runId` started, newest first, from the run's call tree. */
export function childRunsOf(tree, runId, stepId) {
  const runs = Array.isArray(tree?.runs) ? tree.runs : [];
  return runs.filter((entry) => entry.parentRunId === runId && entry.parentStepId === stepId).sort((a, b) => Number(b.seq) - Number(a.seq));
}

/** Each segment's newest step in the run's own scope (fan-out items are part 2). */
export function newestSteps(steps = []) {
  const newest = new Map();
  for (const step of steps) {
    if (toText(step?.itemKey)) continue;
    const seen = newest.get(step.segment);
    // A superseded row gives way to any later one; among the rest the highest attempt wins.
    if (!seen || (seen.superseded && !step.superseded) || (seen.superseded === step.superseded && Number(step.attempt) >= Number(seen.attempt))) {
      newest.set(step.segment, step);
    }
  }
  return newest;
}

// A step failure.skip ended as skipped (the engine's marker in its error).
const skippedAfterFailure = (step) => step?.state === 'skipped' && step.error?.after === 'failure';
const SKIPPED_AFTER_FAILURE_TEXT = 'skipped after failure';

/** What a step's line says: its state, or what it waits for. */
export function stepStateText(step, segmentType = '') {
  if (!step) return '';
  if (step.superseded) return 'superseded';
  if (skippedAfterFailure(step)) return SKIPPED_AFTER_FAILURE_TEXT;
  if (step.state === 'held' && segmentType === 'owner_gate') return 'waiting for the owner';
  if (step.state === 'held' && segmentType === 'maintainer_gate') return 'waiting for the maintainer';
  if ((step.state === 'waiting' || step.state === 'held') && toText(step.waitReason)) return `${STEP_STATE_TEXT[step.state]}: ${toText(step.waitReason)}`;
  return STEP_STATE_TEXT[step.state] || toText(step.state);
}

/**
 * The canvas hook (renderCanvas's stepStates): segment → { state, attempt,
 * label } from each segment's newest step.
 */
export function stepStatesFor(model, steps) {
  const out = new Map();
  const segments = isMap(model?.segments) ? model.segments : {};
  for (const [segment, step] of newestSteps(steps)) {
    const type = toText(segments[segment]?.type);
    out.set(segment, {
      state: step.superseded ? 'superseded' : step.state,
      attempt: Number(step.attempt) || 1,
      label: step.state === 'held' && (type === 'owner_gate' || type === 'maintainer_gate') && !step.superseded ? 'waiting' : (step.superseded ? 'superseded' : (skippedAfterFailure(step) ? SKIPPED_AFTER_FAILURE_TEXT : STEP_STATE_TEXT[step.state] || step.state)),
    });
  }
  return out;
}

/**
 * The hover card's step (segmentCardFacts's step) for `segment`: its newest
 * step's { state, label, attempt, times, wait } as text, or null.
 */
export function stepCardFor(model, steps, segment) {
  const step = newestSteps(steps).get(segment);
  if (!step) return null;
  const type = toText(model?.segments?.[segment]?.type);
  const label = step.superseded ? 'superseded' : stepStateText(step, type);
  const times = [
    step.startedAt ? `started ${runTime(step.startedAt)}` : '',
    step.endedAt ? `ended ${runTime(step.endedAt)}` : '',
    step.startedAt && step.endedAt ? `took ${durationText(step.startedAt, step.endedAt)}` : '',
  ].filter(Boolean).join(' · ');
  const wait = (step.state === 'waiting' || step.state === 'held') && toText(step.waitReason) && !label.includes(toText(step.waitReason)) ? toText(step.waitReason) : '';
  return { state: step.superseded ? 'superseded' : step.state, label, attempt: Number(step.attempt) || 1, times, wait };
}

/** The wires into a running step (renderCanvas's activeWires). */
export function activeWiresFor(model, steps) {
  const running = new Set();
  for (const [segment, step] of newestSteps(steps)) if (step.state === 'running' && !step.superseded) running.add(segment);
  const out = new Set();
  for (const edge of edgesOf(model || {})) {
    if (edge.kind === 'wire' && running.has(edge.to.node)) out.add(wireKey(edge));
  }
  return out;
}

// The states of a segment the run went through (or stands at).
const ON_PATH = new Set(['succeeded', 'running', 'held', 'failed']);
const timeOf = (value) => {
  const at = Date.parse(value || '');
  return Number.isFinite(at) ? at : null;
};

/**
 * The path the run took, for the canvas (renderCanvas's activePath): {
 * nodes, wires, routes }. A segment is on it when its newest step succeeded,
 * runs, is held or failed (the pipeline's inputs once any step is); a wire
 * when its source succeeded (the inputs: always) and its target is on it; a
 * route (`<from>><to>`) when its source succeeded and its target's newest step
 * started after the source's ended, so a redo that was not taken stays pale.
 */
export function activePathFor(model, steps) {
  const newest = new Map();
  for (const [segment, step] of newestSteps(steps)) if (!step.superseded) newest.set(segment, step);
  const nodes = new Set();
  for (const [segment, step] of newest) if (ON_PATH.has(step.state)) nodes.add(segment);
  if (nodes.size) nodes.add(INPUTS_NODE);
  const done = (node) => (node === INPUTS_NODE ? nodes.size > 0 : newest.get(node)?.state === 'succeeded');
  const wires = new Set();
  const routes = new Set();
  for (const edge of edgesOf(model || {})) {
    if (!done(edge.from.node) || !nodes.has(edge.to.node)) continue;
    if (edge.kind === 'wire') {
      wires.add(wireKey(edge));
    } else {
      const ended = timeOf(newest.get(edge.from.node)?.endedAt);
      const started = timeOf(newest.get(edge.to.node)?.startedAt);
      if (ended !== null && started !== null && started >= ended) routes.add(`${edge.from.node}>${edge.to.node}`);
    }
  }
  return { nodes, wires, routes };
}

/** The step to show: the one picked in the list, else the newest of the segment picked on the canvas. */
export function pickStep(steps = [], { stepId = '', segment = '' } = {}) {
  if (stepId) {
    const found = steps.find((step) => step.id === stepId);
    if (found) return found;
  }
  return segment ? newestSteps(steps).get(segment) || null : null;
}

function stateBadge(doc, kind, state, text) {
  return el(doc, 'span', `pipeline-run-state is-${kind}-${String(state || '').replace(/[^a-z_]/g, '')}`, text);
}

// ─── The run list ────────────────────────────────────────────────────────────

/** One row per run, newest first: number, state, how it started, when, how long; "Load older". */
export function renderRunList(doc, { runs = [], loading = false, failed = '', nextBefore = null } = {}) {
  const root = el(doc, 'div', 'pipeline-runs');
  root.setAttribute('aria-label', 'Runs');
  if (failed) root.append(el(doc, 'p', 'pipelines-problem', `The runs could not be loaded: ${failed}`));
  else if (!runs.length && !loading) root.append(el(doc, 'p', 'pipelines-empty', 'No runs yet.'));
  if (runs.length) {
    const list = el(doc, 'ul', 'pipeline-run-list');
    for (const run of runs) {
      const row = el(doc, 'li', 'pipeline-run-row');
      row.dataset.runId = toText(run.id);
      row.tabIndex = 0;
      const head = el(doc, 'div', 'pipeline-row-head');
      head.append(el(doc, 'span', 'pipeline-name', runLabel(run)));
      head.append(stateBadge(doc, 'run', run.state, RUN_STATE_TEXT[run.state] || toText(run.state)));
      if (run.manualStart && run.state === 'queued') head.append(el(doc, 'span', 'pipeline-warn-badge', 'waits for Start'));
      row.append(head);
      const facts = el(doc, 'div', 'pipeline-row-facts');
      const trigger = TRIGGER_TEXT[run.trigger?.kind];
      if (trigger) facts.append(el(doc, 'span', '', trigger));
      if (run.parent) facts.append(runLink(doc, run.parent, childOfText(run.parent)));
      const when = runTime(run.startedAt || run.createdAt);
      if (when) facts.append(el(doc, 'span', '', when));
      const took = ENDED_RUN.has(run.state) ? durationText(run.startedAt, run.endedAt) : '';
      if (took) facts.append(el(doc, 'span', '', took));
      facts.append(el(doc, 'span', '', `revision ${Number(run.rev) || 1}`));
      const reason = holdText(run) || toText(run.waitReason) || toText(run.error?.message);
      if (reason) facts.append(el(doc, 'span', run.state === 'failed' ? 'pipeline-run-error-text' : '', reason));
      row.append(facts);
      list.append(row);
    }
    root.append(list);
  }
  if (loading) root.append(el(doc, 'p', 'pipelines-empty', 'Loading…'));
  else if (nextBefore) root.append(button(doc, 'chat-title-action-btn', 'Load older runs', { runOlder: String(nextBefore) }));
  return root;
}

/** Why a run holds, from its hold list ('' when it does not). */
export function holdText(run) {
  const holds = Array.isArray(run?.holds) ? run.holds.filter((entry) => !entry?.pending) : [];
  const texts = [...new Set(holds.map((entry) => HOLD_TEXT[entry?.kind] || toText(entry?.kind)).filter(Boolean))];
  return texts.join('; ');
}

/**
 * The run's maintainer cases, from its holds: a hold whose card waits for
 * the pipeline's maintainer (deferred) is the maintainer's case until it
 * answers, gives up or runs out of time. One line per case.
 */
export function caseLines(run, { steps = [], model = null } = {}) {
  if (!run || ENDED_RUN.has(run.state)) return [];
  const holds = (Array.isArray(run.holds) ? run.holds : []).filter((entry) => entry?.cardDeferred && !entry.pending && !entry.answeredAt);
  return holds.map((entry) => {
    const segment = toText((Array.isArray(steps) ? steps : []).find((one) => one?.id === entry.stepId)?.segment);
    const gate = toText(model?.segments?.[segment]?.type) === 'maintainer_gate';
    const name = segment ? ` ${segment}` : '';
    return gate
      ? `The maintainer answers the gate${name}; the card comes to you if it gives up or runs out of time.`
      : `The maintainer has a case on${name || ' a step'}; the card comes to you if it gives up or runs out of time.`;
  });
}

/** The holds the person answers here as on their card: a gate, a failure, a route loop. */
export function answerableHolds(run) {
  if (!run || ENDED_RUN.has(run.state)) return [];
  return (Array.isArray(run.holds) ? run.holds : []).filter((entry) => !entry?.pending && isMap(entry?.ask) && toText(entry?.id));
}

/**
 * A held run's questions with their answers, as on their cards: the
 * question, the detail, a button per option and, for a gate, a typed
 * answer. `busy`: the hold whose answer is on its way; `notes`: a line
 * under a hold (a refusal); `drafts`: typed answers to keep over a repaint.
 */
export function renderHoldAnswers(doc, run, { busy = '', notes = {}, drafts = {} } = {}) {
  const holds = answerableHolds(run);
  if (!holds.length) return null;
  const root = el(doc, 'div', 'pipeline-hold-answers');
  for (const entry of holds) {
    const box = el(doc, 'section', 'pipeline-hold-answer');
    box.dataset.holdId = entry.id;
    const question = el(doc, 'p', 'pipeline-hold-question', toText(entry.ask.question) || HOLD_TEXT[entry.kind] || 'waiting for the owner');
    question.id = `pipeline-hold-question-${entry.id}`;
    box.setAttribute('aria-labelledby', question.id);
    box.append(question);
    if (toText(entry.ask.detail)) box.append(el(doc, 'pre', 'pipeline-json pipeline-hold-detail', String(entry.ask.detail)));
    const waiting = busy === entry.id;
    const options = (Array.isArray(entry.ask.options) ? entry.ask.options : []).map(toText).filter(Boolean);
    if (options.length) {
      const row = el(doc, 'div', 'pipeline-hold-options');
      for (const option of options) {
        const pick = button(doc, 'chat-title-action-btn pipeline-hold-choice', option, { runHoldAnswer: entry.id, runHoldChoice: option });
        pick.disabled = waiting;
        row.append(pick);
      }
      box.append(row);
    }
    if (entry.ask.typed) {
      const reply = el(doc, 'div', 'pipeline-hold-reply');
      const field = el(doc, 'textarea', 'pipeline-hold-text');
      field.rows = 2;
      field.placeholder = options.length ? 'Or type an answer…' : 'Your answer…';
      field.setAttribute('aria-label', 'Answer');
      field.dataset.runHoldText = entry.id;
      if (typeof drafts[entry.id] === 'string') field.value = drafts[entry.id];
      field.disabled = waiting;
      const send = button(doc, 'chat-title-action-btn pipeline-hold-send', 'Answer', { runHoldAnswer: entry.id, runHoldTyped: '1' });
      send.disabled = waiting;
      reply.append(field, send);
      box.append(reply);
    }
    const note = toText(notes[entry.id]);
    if (note) {
      const line = el(doc, 'p', 'pipelines-problem', note);
      line.setAttribute('role', 'status');
      line.setAttribute('aria-live', 'polite');
      box.append(line);
    }
    root.append(box);
  }
  return root;
}

const RUN_CONTROL_TEXT = Object.freeze({ pause: 'Pause', resume: 'Resume', retry_step: 'Retry', stop: 'Stop', cancel: 'Cancel' });

/** The question asked before a control that ends the run (cancel, stop); '' for the rest. */
export function runControlConfirm(action, run) {
  const label = Number(run?.seq) ? `run ${Number(run.seq)}` : 'the run';
  if (action === 'cancel') return `Cancel ${label}? It ends as cancelled, and its running steps are stopped.`;
  if (action === 'stop') return `Stop ${label}? It ends as failed, and its running steps are stopped.`;
  return '';
}

/**
 * The controls the run takes now, as control_run does: a queued run can only
 * be cancelled; a started one pauses or resumes, retries each failed step it
 * holds for, and stops or is cancelled; an ended one takes none.
 * Each: { action, step?, text }.
 */
export function runControlsFor(run, steps = []) {
  if (!run || ENDED_RUN.has(run.state) || !RUN_STATE_TEXT[run.state]) return [];
  const cancel = { action: 'cancel', text: RUN_CONTROL_TEXT.cancel };
  if (run.state === 'queued') return [cancel];
  const holds = Array.isArray(run.holds) ? run.holds : [];
  const paused = holds.some((entry) => entry?.kind === 'paused');
  const out = [paused ? { action: 'resume', text: RUN_CONTROL_TEXT.resume } : { action: 'pause', text: RUN_CONTROL_TEXT.pause }];
  const rows = Array.isArray(steps) ? steps : [];
  const failures = holds.filter((entry) => ['failure', 'route_loop'].includes(entry?.kind) && toText(entry?.stepId));
  for (const entry of failures) {
    const step = rows.find((one) => one?.id === entry.stepId);
    if (!step || step.state !== 'failed' || step.superseded) continue;
    const segment = toText(step.segment);
    out.push({ action: 'retry_step', step: step.id, text: failures.length > 1 && segment ? `${RUN_CONTROL_TEXT.retry_step} ${segment}` : RUN_CONTROL_TEXT.retry_step });
  }
  out.push({ action: 'stop', text: RUN_CONTROL_TEXT.stop }, cancel);
  return out;
}

/**
 * The run's control buttons (null when it takes none). `busy`: the control
 * on its way (every button waits); `note`: a line under them (a refusal).
 */
export function renderRunControls(doc, run, steps = [], { busy = '', note = '' } = {}) {
  const controls = runControlsFor(run, steps);
  if (!controls.length && !toText(note)) return null;
  const root = el(doc, 'div', 'pipeline-run-controls');
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', 'Run controls');
  for (const control of controls) {
    const node = button(doc, `chat-title-action-btn pipeline-run-control${['stop', 'cancel'].includes(control.action) ? ' is-danger' : ''}`, control.text, {
      runControl: control.action,
      ...(control.step ? { runControlStep: control.step } : {}),
    });
    node.disabled = !!busy;
    root.append(node);
  }
  if (toText(note)) {
    const line = el(doc, 'p', 'pipelines-problem', toText(note));
    line.setAttribute('role', 'status');
    line.setAttribute('aria-live', 'polite');
    root.append(line);
  }
  return root;
}

// ─── One run ─────────────────────────────────────────────────────────────────

/**
 * The run's head: "← Runs", its number and state, how it started, its
 * times and pinned revision, the run it is a child of, what it holds or
 * waits on, its error, its inputs, and the call tree it is in.
 */
export function renderRunHead(doc, { run, tree = null, steps = [], model = null, headVersion = null, loading = false, failed = '', answering = {}, controls = {} } = {}) {
  const root = el(doc, 'div', 'pipeline-run-head');
  const line = el(doc, 'div', 'pipeline-editor-title');
  line.append(button(doc, 'chat-title-action-btn', '← Runs', { runBack: '1' }));
  if (run) {
    line.append(el(doc, 'span', 'pipeline-name', runLabel(run)));
    line.append(stateBadge(doc, 'run', run.state, RUN_STATE_TEXT[run.state] || toText(run.state)));
    const rev = Number(run.rev) || 1;
    const behind = Number(headVersion) > rev;
    line.append(el(doc, 'span', 'pipeline-version', `revision ${rev}${behind ? ` (the pipeline is at ${Number(headVersion)} now)` : ''}`));
  }
  root.append(line);
  if (failed) root.append(el(doc, 'p', 'pipelines-problem', failed));
  if (!run) {
    if (loading) root.append(el(doc, 'p', 'pipelines-empty', 'Loading…'));
    return root;
  }
  const facts = el(doc, 'div', 'pipeline-row-facts');
  const trigger = TRIGGER_TEXT[run.trigger?.kind];
  if (trigger) facts.append(el(doc, 'span', '', trigger));
  const started = runTime(run.startedAt);
  if (started) facts.append(el(doc, 'span', '', `started ${started}`));
  else if (runTime(run.createdAt)) facts.append(el(doc, 'span', '', `created ${runTime(run.createdAt)}`));
  const ended = runTime(run.endedAt);
  if (ended) facts.append(el(doc, 'span', '', `ended ${ended}${durationText(run.startedAt, run.endedAt) ? ` after ${durationText(run.startedAt, run.endedAt)}` : ''}`));
  if (run.parentRunId) {
    const parent = (Array.isArray(tree?.runs) ? tree.runs : []).find((entry) => entry.runId === run.parentRunId);
    facts.append(parent ? runLink(doc, parent, childOfText(parent)) : el(doc, 'span', '', 'a child run'));
  }
  const skipped = Number(run.skippedAfterFailure) || 0;
  if (skipped) facts.append(el(doc, 'span', 'pipeline-run-error-text', `${skipped} ${skipped === 1 ? 'step' : 'steps'} skipped after failure`));
  root.append(facts);
  const buttons = renderRunControls(doc, run, steps, controls);
  if (buttons) root.append(buttons);
  const hold = holdText(run);
  const answers = renderHoldAnswers(doc, run, answering);
  const cases = caseLines(run, { steps, model });
  // Every hold waits for the maintainer: no card is in the Inbox yet.
  const open = (Array.isArray(run.holds) ? run.holds : []).filter((entry) => !entry?.pending && !entry?.answeredAt);
  const withMaintainer = cases.length > 0 && open.every((entry) => entry.cardDeferred);
  const how = withMaintainer ? (answers ? 'Answer here, or leave it to the maintainer.' : 'The maintainer has it.') : (answers ? 'Answer here or on its card in the Inbox.' : 'Answer the card in the Inbox.');
  if (hold) root.append(el(doc, 'p', 'pipeline-banner is-warn', `Held: ${hold}. ${how}`));
  for (const line of cases) {
    const note = el(doc, 'p', 'pipeline-banner pipeline-case-line', line);
    note.setAttribute('role', 'status');
    root.append(note);
  }
  if (answers) root.append(answers);
  if (toText(run.waitReason)) root.append(el(doc, 'p', 'pipeline-banner', `Waiting: ${toText(run.waitReason)}`));
  if (run.error) root.append(renderError(doc, run.error, 'The run ended with an error'));
  if (isMap(run.inputs) && Object.keys(run.inputs).length) root.append(renderValues(doc, 'Run inputs', run.inputs, { marked: run.untrusted?.inputs }));
  const calls = renderRunTree(doc, { tree, runId: run.id });
  if (calls) root.append(calls);
  return root;
}

/**
 * The call tree a run is in, from its root down: each run a link
 * with its state, the open run marked. Null when the run calls no pipeline
 * and none calls it.
 */
export function renderRunTree(doc, { tree = null, runId = '' } = {}) {
  const runs = Array.isArray(tree?.runs) ? tree.runs : [];
  if (runs.length < 2) return null;
  const below = new Map();
  for (const entry of runs) {
    const key = toText(entry.parentRunId);
    if (!below.has(key)) below.set(key, []);
    below.get(key).push(entry);
  }
  // A run is drawn once, so a cycle that got into the database still ends.
  const drawn = new Set();
  const branch = (entry) => {
    drawn.add(entry.runId);
    const open = entry.runId === runId;
    const item = el(doc, 'li', open ? 'is-open' : '');
    item.append(open ? el(doc, 'strong', 'pipeline-name', `${runRefText(entry)} (this run)`) : runLink(doc, entry, runRefText(entry)));
    item.append(stateBadge(doc, 'run', entry.state, RUN_STATE_TEXT[entry.state] || toText(entry.state)));
    const kids = (below.get(entry.runId) || []).filter((kid) => !drawn.has(kid.runId));
    if (kids.length) {
      const list = el(doc, 'ul', 'pipeline-run-tree');
      for (const kid of kids) if (!drawn.has(kid.runId)) list.append(branch(kid));
      item.append(list);
    }
    return item;
  };
  const section = el(doc, 'div', 'pipeline-run-values');
  section.append(el(doc, 'h3', 'pipeline-run-section', 'Call tree'));
  const list = el(doc, 'ul', 'pipeline-run-tree');
  list.append(branch(runs.find((entry) => entry.runId === tree.rootRunId) || runs[0]));
  section.append(list);
  if (tree.truncated) section.append(el(doc, 'p', 'pipelines-empty', `Only the first ${runs.length} runs of the tree are shown.`));
  return section;
}

/** Every step row of the run, in the order the engine made them. */
export function renderStepList(doc, { steps = [], model = null, selectedId = '' } = {}) {
  const root = el(doc, 'div', 'pipeline-run-steps');
  root.append(el(doc, 'h3', 'pipeline-run-section', 'Steps'));
  if (!steps.length) {
    root.append(el(doc, 'p', 'pipelines-empty', 'No step has started yet.'));
    return root;
  }
  const list = el(doc, 'ol', 'pipeline-step-list');
  const segments = isMap(model?.segments) ? model.segments : {};
  for (const step of steps) {
    const row = el(doc, 'li', `pipeline-step-row${step.id === selectedId ? ' is-open' : ''}${step.superseded ? ' is-superseded' : ''}`);
    const head = button(doc, 'pipeline-step-head', '', { runStep: toText(step.id) });
    head.append(el(doc, 'span', 'pipeline-name', toText(step.segment)));
    if (toText(step.itemKey)) head.append(el(doc, 'span', 'pipeline-key', toText(step.itemKey)));
    if (Number(step.attempt) > 1) head.append(el(doc, 'span', 'pipeline-version', `attempt ${Number(step.attempt)}`));
    if (step.refusal) head.append(el(doc, 'span', 'pipeline-version', refusedText(step.refusal)));
    head.append(stateBadge(doc, 'step', step.superseded ? 'superseded' : step.state, stepStateText(step, toText(segments[step.segment]?.type))));
    row.append(head);
    list.append(row);
  }
  root.append(list);
  return root;
}

/** A step's refused results (the engine's `refusal`: problems, at, count), e.g. "refused 2×". */
export function refusedText(refusal) {
  return `refused ${Math.max(1, Number(refusal?.count) || 1)}×`;
}

/**
 * What a branch read of a relay its rules name (the step's `relays`: name,
 * state online|offline|unknown, probed, lastSeenAt), e.g. "relay build-box:
 * offline (probed, last seen 2026-01-02 10:00)".
 */
export function relayReadText(read) {
  const name = toText(read?.name) || '?';
  if (read?.state === 'unknown') return `relay ${name}: not paired`;
  const how = [read?.probed ? 'probed' : '', runTime(read?.lastSeenAt) ? `last seen ${runTime(read.lastSeenAt)}` : ''].filter(Boolean).join(', ');
  return `relay ${name}: ${read?.state === 'online' ? 'online' : 'offline'}${how ? ` (${how})` : ''}`;
}

function renderRefusal(doc, refusal) {
  const at = runTime(refusal?.at);
  return renderError(doc, {
    message: `The step's result did not fit its outputs${at ? ` (last at ${at})` : ''}.`,
    findings: Array.isArray(refusal?.problems) ? refusal.problems : [],
  }, `Refused ${Math.max(1, Number(refusal?.count) || 1)}×`);
}

function renderError(doc, error, title = 'Error') {
  const root = el(doc, 'div', 'pipeline-run-error');
  const code = toText(error?.code);
  root.append(el(doc, 'strong', '', `${title}${code ? ` (${code})` : ''}`));
  root.append(el(doc, 'p', '', toText(error?.message) || prettyJson(error)));
  const findings = Array.isArray(error?.findings) ? error.findings : [];
  if (findings.length) {
    const list = el(doc, 'ul', 'pipeline-run-findings');
    for (const finding of findings) list.append(el(doc, 'li', '', typeof finding === 'string' ? finding : prettyJson(finding)));
    root.append(list);
  }
  if (error?.details !== undefined && error?.details !== null && !(isMap(error.details) && !Object.keys(error.details).length)) {
    root.append(el(doc, 'pre', 'pipeline-json', prettyJson(error.details)));
  }
  return root;
}

function renderValue(doc, port, value) {
  if (isFileRef(value) && fileRefView) {
    const shown = fileRefView(doc, value, { port });
    if (shown) return shown;
  }
  return el(doc, 'pre', 'pipeline-json', prettyJson(value));
}

/**
 * A port map as a list: each port's name, then its value as JSON (or the
 * file view). The ports in `marked` (read_run's untrusted marks) say so.
 */
export function renderValues(doc, title, values, { empty = 'none', marked = [] } = {}) {
  const root = el(doc, 'div', 'pipeline-run-values');
  root.append(el(doc, 'h3', 'pipeline-run-section', title));
  if (!isMap(values) || !Object.keys(values).length) {
    root.append(el(doc, 'p', 'pipelines-empty', values === null || values === undefined ? empty : prettyJson(values)));
    return root;
  }
  const list = el(doc, 'dl', 'pipeline-run-ports');
  for (const [port, value] of Object.entries(values)) {
    const name = el(doc, 'dt', 'pipeline-key', port);
    if (Array.isArray(marked) && marked.includes(port)) name.append(' ', el(doc, 'span', 'pipeline-untrusted-tag', 'untrusted'));
    list.append(name);
    const cell = el(doc, 'dd', '');
    cell.append(renderValue(doc, port, value));
    list.append(cell);
  }
  root.append(list);
  return root;
}

/**
 * A step's detail: segment, attempt, state and times, Open session, what it
 * waits for, its error and the findings handed to the next attempt, its
 * inputs and outputs, and its log tail. `log` is { loading, failed, exists,
 * text, hasMoreBefore } or null (not asked yet). `back` adds "← Steps"
 * (narrow screens). `children` are the child runs the step started
 * (childRunsOf), each opened from here. `script` (stepScript) is the
 * stored script the step ran, linked to that revision in the Scripts tab
 * (by id: a script renamed or deleted since is found there too).
 */
export function renderStepDetail(doc, { step, segmentType = '', log = null, back = false, children = [], script = null } = {}) {
  const root = el(doc, 'div', 'pipeline-step-detail');
  const head = el(doc, 'div', 'pipeline-editor-title');
  if (back) head.append(button(doc, 'chat-title-action-btn', '← Steps', { runStepBack: '1' }));
  head.append(el(doc, 'span', 'pipeline-name', toText(step?.segment)));
  if (segmentType) head.append(el(doc, 'span', 'pipeline-key', segmentType.replace('_', ' ')));
  if (Number(step?.attempt) > 1) head.append(el(doc, 'span', 'pipeline-version', `attempt ${Number(step.attempt)}`));
  head.append(stateBadge(doc, 'step', step?.superseded ? 'superseded' : step?.state, stepStateText(step, segmentType)));
  root.append(head);
  const facts = el(doc, 'div', 'pipeline-row-facts');
  if (toText(step?.itemKey)) facts.append(el(doc, 'span', '', `item ${toText(step.itemKey)}`));
  const started = runTime(step?.startedAt);
  if (started) facts.append(el(doc, 'span', '', `started ${started}`));
  const ended = runTime(step?.endedAt);
  if (ended) facts.append(el(doc, 'span', '', `ended ${ended}${durationText(step.startedAt, step.endedAt) ? ` after ${durationText(step.startedAt, step.endedAt)}` : ''}`));
  const relay = toText(step?.executor?.relay);
  if (relay && relay !== 'this') facts.append(el(doc, 'span', '', `on relay ${relay}`));
  if (toText(step?.route)) facts.append(el(doc, 'span', '', `went on to ${toText(step.route)}`));
  if (script) {
    const link = button(doc, 'pipeline-run-script-link', `${script.name}, rev ${script.rev}`, { runScript: script.id, runScriptRev: String(script.rev) });
    link.title = `Open revision ${script.rev} of ${script.name} in the Scripts tab`;
    facts.append(link);
  }
  for (const read of Array.isArray(step?.relays) ? step.relays : []) facts.append(el(doc, 'span', '', relayReadText(read)));
  if (step?.superseded) facts.append(el(doc, 'span', '', 'superseded by a later attempt'));
  if (facts.childElementCount) root.append(facts);
  const actions = el(doc, 'div', 'pipeline-editor-actions');
  const conversationId = toText(step?.conversationId);
  if (conversationId) {
    const open = button(doc, 'chat-title-action-btn is-primary', 'Open session', { runOpenSession: conversationId });
    open.title = `Open the step's session ${conversationId.slice(0, 8)}`;
    actions.append(open);
  }
  for (const child of children) {
    actions.append(runLink(doc, child, `Open child run: ${runRefText(child)}`));
    actions.append(stateBadge(doc, 'run', child.state, RUN_STATE_TEXT[child.state] || toText(child.state)));
  }
  if (!conversationId && !children.length) actions.append(el(doc, 'span', 'pipelines-empty', 'This step has no session.'));
  root.append(actions);
  if (toText(step?.waitReason)) root.append(el(doc, 'p', 'pipeline-banner', `Waiting: ${toText(step.waitReason)}`));
  if (step?.error) root.append(renderError(doc, step.error, skippedAfterFailure(step) ? 'The step failed and was skipped' : 'Error'));
  if (step?.refusal) root.append(renderRefusal(doc, step.refusal));
  if (Array.isArray(step?.feedback) ? step.feedback.length : step?.feedback) {
    const feedback = el(doc, 'div', 'pipeline-run-values');
    feedback.append(el(doc, 'h3', 'pipeline-run-section', 'Handed to the next attempt'));
    feedback.append(el(doc, 'pre', 'pipeline-json', prettyJson(step.feedback)));
    root.append(feedback);
  }
  root.append(renderValues(doc, 'Inputs', step?.inputs, { empty: 'not resolved yet', marked: step?.untrusted?.inputs }));
  root.append(renderValues(doc, 'Outputs', step?.outputs, { empty: 'none yet', marked: step?.untrusted?.outputs }));
  root.append(renderLog(doc, log, toText(step?.id)));
  return root;
}

function renderLog(doc, log, stepId) {
  const root = el(doc, 'div', 'pipeline-run-values');
  const head = el(doc, 'div', 'pipeline-run-log-head');
  head.append(el(doc, 'h3', 'pipeline-run-section', 'Log'));
  head.append(button(doc, 'chat-title-action-btn', 'Refresh', { runLog: stepId }));
  root.append(head);
  if (!log || log.loading) root.append(el(doc, 'p', 'pipelines-empty', 'Loading…'));
  else if (log.failed) root.append(el(doc, 'p', 'pipelines-problem', `The log could not be read: ${log.failed}`));
  else if (!log.exists) root.append(el(doc, 'p', 'pipelines-empty', 'No run log for this step. An agent step works in its session: open it to read along.'));
  else {
    if (log.hasMoreBefore) root.append(el(doc, 'p', 'pipelines-empty', 'The last lines:'));
    root.append(el(doc, 'pre', 'pipeline-json pipeline-run-log', String(log.text || '')));
  }
  return root;
}

/**
 * The stored script a step ran: the step's segment names it (`script` in the
 * run's own model) and the run keeps the revision it took (`run.scripts`,
 * { <name>: { id, rev } }). { name, id, rev }, or null.
 */
export function stepScript(run, model, step) {
  const name = toText(model?.segments?.[step?.segment]?.script);
  const kept = name && isMap(run?.scripts) ? run.scripts[name] : null;
  if (!isMap(kept) || !toText(kept.id) || !Number.isInteger(Number(kept.rev))) return null;
  return { name, id: toText(kept.id), rev: Number(kept.rev) };
}

/**
 * An open run: its head, then (wide) the canvas with the steps or the
 * picked step's detail beside it, or (narrow, no canvas) the steps or the
 * picked step's detail below it.
 */
export function renderRunBody(doc, { run, tree = null, steps = [], model = null, step = null, log = null, headVersion = null, narrow = false, loading = false, failed = '', canvas = null, answering = {}, controls = {} } = {}) {
  const root = el(doc, 'div', 'pipeline-run-view');
  root.append(renderRunHead(doc, { run, tree, steps, model, headVersion, loading, failed, answering, controls }));
  if (!run) return root;
  const detail = step ? renderStepDetail(doc, {
    step,
    segmentType: toText(model?.segments?.[step.segment]?.type),
    log,
    back: true,
    children: childRunsOf(tree, run.id, step.id),
    script: stepScript(run, model, step),
  }) : null;
  if (narrow || !canvas) {
    root.append(detail || renderStepList(doc, { steps, model }));
    return root;
  }
  const split = el(doc, 'div', 'pipeline-canvas-split');
  const side = el(doc, 'aside', 'pipeline-side');
  if (detail) side.append(detail);
  else side.append(renderStepList(doc, { steps, model }), el(doc, 'p', 'pipelines-empty', 'Pick a segment on the canvas or a step here for its detail.'));
  split.append(canvas, side);
  root.append(split);
  return root;
}

/** Whether a socket event (pipelines_changed) is a run edge of `pipelineId`. */
export function isRunEdgeOf(detail, pipelineId) {
  return detail?.action === 'run' && !!pipelineId && detail.pipelineId === pipelineId;
}

// The run viewer's look; pipelines-ui.js adds it with the view's.
export const PIPELINE_RUN_VIEWER_CSS = `
  .pipeline-run-script-link { padding: 0; border: 0; background: none; color: var(--accent); font: inherit; text-decoration: underline; cursor: pointer; }
  .pipeline-runs, .pipeline-run-view, .pipeline-step-detail, .pipeline-run-head, .pipeline-run-steps { display: grid; gap: calc(8px * var(--ui-scale)); min-width: 0; }
  .pipeline-run-list, .pipeline-step-list { list-style: none; margin: 0; padding: 0; display: grid; gap: calc(6px * var(--ui-scale)); }
  .pipeline-run-row { display: grid; gap: calc(4px * var(--ui-scale)); padding: calc(8px * var(--ui-scale)); border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale)); background: var(--bg2); cursor: pointer; min-height: 44px; overflow-wrap: anywhere; }
  .pipeline-run-row:hover, .pipeline-run-row:focus-visible { border-color: var(--accent); outline: none; }
  .pipeline-step-row { border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale)); background: var(--bg2); }
  .pipeline-step-row.is-open { border-color: var(--accent); }
  .pipeline-step-row.is-superseded { opacity: 0.6; }
  .pipeline-step-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: calc(8px * var(--ui-scale)); width: 100%; min-height: 44px; padding: calc(4px * var(--ui-scale)) calc(8px * var(--ui-scale)); border: 0; background: none; color: var(--text); text-align: left; cursor: pointer; }
  .pipeline-run-state { padding: 0 calc(6px * var(--ui-scale)); border: 1px solid var(--border); border-radius: 999px; font-size: var(--fs-meta-xs); color: var(--muted); white-space: nowrap; }
  .pipeline-run-state.is-run-running, .pipeline-run-state.is-step-running { border-color: var(--accent); color: var(--accent); }
  .pipeline-run-state.is-run-succeeded, .pipeline-run-state.is-step-succeeded { border-color: #3a9d5d; color: #3a9d5d; }
  .pipeline-run-state.is-run-failed, .pipeline-run-state.is-step-failed { border-color: #d0453b; color: #d0453b; }
  .pipeline-run-state.is-run-holding, .pipeline-run-state.is-step-held { border-color: var(--warn); color: var(--warn); }
  .pipeline-run-error-text { color: #d0453b; }
  .pipeline-run-section { margin: 0; font-size: var(--fs-meta-sm); font-weight: 600; color: var(--muted); }
  .pipeline-run-error { display: grid; gap: calc(4px * var(--ui-scale)); padding: calc(6px * var(--ui-scale)) calc(10px * var(--ui-scale)); border: 1px solid #d0453b; border-radius: calc(8px * var(--ui-scale)); background: color-mix(in srgb, #d0453b 8%, var(--bg2)); overflow-wrap: anywhere; }
  .pipeline-run-error p { margin: 0; }
  .pipeline-run-findings { margin: 0; padding-left: calc(18px * var(--ui-scale)); }
  .pipeline-run-ports { display: grid; gap: calc(2px * var(--ui-scale)); margin: 0; }
  .pipeline-run-ports dd { margin: 0 0 calc(6px * var(--ui-scale)); min-width: 0; }
  .pipeline-json { margin: 0; padding: calc(6px * var(--ui-scale)); max-height: 40vh; overflow: auto; background: var(--bg); border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale)); font-family: var(--font-mono, monospace); font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; }
  .pipeline-run-log { white-space: pre; }
  .pipeline-run-link { padding: 0; border: 0; background: none; color: var(--accent); text-align: left; text-decoration: underline; cursor: pointer; font: inherit; overflow-wrap: anywhere; }
  .pipeline-run-tree { list-style: none; margin: 0; padding-left: calc(14px * var(--ui-scale)); display: grid; gap: calc(4px * var(--ui-scale)); }
  .pipeline-run-tree > li { display: flex; flex-wrap: wrap; align-items: baseline; gap: calc(6px * var(--ui-scale)); }
  .pipeline-run-tree > li > .pipeline-run-tree { flex-basis: 100%; }
  .pipeline-run-log-head { display: flex; align-items: center; justify-content: space-between; gap: calc(8px * var(--ui-scale)); }
  .pipeline-hold-answers { display: grid; gap: calc(8px * var(--ui-scale)); min-width: 0; }
  .pipeline-hold-answer { display: grid; gap: calc(6px * var(--ui-scale)); padding: calc(8px * var(--ui-scale)) calc(10px * var(--ui-scale)); border: 1px solid var(--warn); border-radius: calc(8px * var(--ui-scale)); background: var(--bg2); min-width: 0; overflow-wrap: anywhere; }
  .pipeline-hold-question { margin: 0; font-weight: 600; }
  .pipeline-hold-detail { max-height: 30vh; }
  .pipeline-hold-options, .pipeline-hold-reply { display: flex; flex-wrap: wrap; gap: calc(6px * var(--ui-scale)); align-items: stretch; }
  .pipeline-hold-choice, .pipeline-hold-send { min-height: 44px; min-width: 44px; white-space: normal; overflow-wrap: anywhere; }
  .pipeline-hold-text { flex: 1 1 14em; min-width: 0; min-height: 44px; padding: calc(6px * var(--ui-scale)); border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale)); background: var(--bg); color: var(--text); font: inherit; resize: vertical; }
  @media (max-width: 640px) { .pipeline-hold-choice { flex: 1 1 100%; } .pipeline-hold-send { flex: 1 1 100%; } }
  .pipeline-run-controls { display: flex; flex-wrap: wrap; align-items: center; gap: calc(6px * var(--ui-scale)); }
  .pipeline-run-controls > .pipelines-problem { flex-basis: 100%; margin: 0; }
  .pipeline-run-control { min-height: 44px; min-width: 44px; }
  .pipeline-run-control.is-danger { color: var(--danger); }
`;
