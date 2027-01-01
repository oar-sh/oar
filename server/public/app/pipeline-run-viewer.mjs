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

import { fmtStamp, t, tp } from './i18n-core.mjs';
import { INPUTS_NODE, edgesOf } from './pipeline-model-edit.mjs';
import { wireKey } from './pipeline-canvas.mjs';

// common.sep.*: a language sets its own list, clause and label punctuation
// ('{a}、{b}'); the English stays RC3's ', ', '; ' and ': '.
const sepClauses = (items) => (items.length ? items.map((item) => String(item ?? '')).reduce((a, b) => t('common.sep.clauses', '{a}; {b}', { a, b })) : '');

// The engine's state values (keys, compared as they are) and their labels.
export const RUN_STATE_TEXT = Object.freeze({
  get queued() { return t('pipelines.runView.state.queued', 'queued'); },
  get running() { return t('common.state.running', 'running'); },
  get holding() { return t('common.state.held', 'held'); },
  get succeeded() { return t('pipelines.runView.state.succeeded', 'ok'); },
  get failed() { return t('pipelines.runView.state.failed', 'failed'); },
  get cancelled() { return t('pipelines.runView.state.cancelled', 'cancelled'); },
  get skipped() { return t('pipelines.runView.state.skipped', 'skipped'); },
});
export const STEP_STATE_TEXT = Object.freeze({
  get waiting() { return t('pipelines.step.state.waiting', 'waiting'); },
  get ready() { return t('pipelines.step.state.ready', 'ready'); },
  get running() { return t('common.state.running', 'running'); },
  get succeeded() { return t('pipelines.step.state.succeeded', 'ok'); },
  get failed() { return t('pipelines.step.state.failed', 'failed'); },
  get skipped() { return t('pipelines.step.state.skipped', 'skipped'); },
  get held() { return t('common.state.held', 'held'); },
  get cancelled() { return t('pipelines.step.state.cancelled', 'cancelled'); },
});
const waitingForOwnerText = () => t('pipelines.runView.waitingForOwner', 'waiting for the owner');
const HOLD_TEXT = Object.freeze({
  get failure() { return t('pipelines.runView.hold.failure', 'a step failed; waiting for the owner'); },
  get route_loop() { return t('pipelines.runView.hold.routeLoop', 'the run went back too often; waiting for the owner'); },
  get step() { return waitingForOwnerText(); },
  get paused() { return t('pipelines.runView.hold.paused', 'paused'); },
  get pipeline_paused() { return t('pipelines.runView.hold.pipelinePaused', 'the pipeline is paused'); },
  get stall() { return t('pipelines.runView.hold.stall', 'a step is quiet'); },
});
const TRIGGER_TEXT = Object.freeze({
  get manual() { return t('pipelines.runView.trigger.manual', 'started by hand'); },
  get agent() { return t('pipelines.runView.trigger.agent', 'started by an agent'); },
  get schedule() { return t('pipelines.runView.trigger.schedule', 'started by a schedule'); },
  get webhook() { return t('pipelines.runView.trigger.webhook', 'started by a webhook'); },
  get event() { return t('pipelines.runView.trigger.event', 'started by an event'); },
  get pipeline() { return t('pipelines.runView.trigger.pipeline', 'called by another pipeline'); },
  get chat() { return t('pipelines.runView.trigger.chat', 'started by a chat message'); },
  get mail() { return t('pipelines.runView.trigger.mail', 'started by a mail'); },
});
// The label in a map above for an engine value; '' for a value it does not know.
const labelOf = (map, value) => (typeof value === 'string' && Object.hasOwn(map, value) ? map[value] : '');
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
  return fmtStamp(iso);
}

/** "42 s", "3 min 5 s", "2 h 4 min" between two times ('' when either is missing). */
export function durationText(from, to) {
  const ms = Date.parse(String(to || '')) - Date.parse(String(from || ''));
  if (!Number.isFinite(ms) || ms < 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return t('pipelines.runView.durationS', '{s} s', { s });
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? t('pipelines.runView.durationMS', '{m} min {s} s', { m, s: s % 60 }) : t('pipelines.runView.durationM', '{m} min', { m });
  return m % 60 ? t('pipelines.runView.durationHM', '{h} h {m} min', { h: Math.floor(m / 60), m: m % 60 }) : t('pipelines.runView.durationH', '{h} h', { h: Math.floor(m / 60) });
}

/** A value as pretty-printed JSON (two spaces); text that cannot be written says so. */
export function prettyJson(value) {
  if (value === undefined) return '';
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return t('pipelines.runView.notJson', '(this value cannot be shown as JSON)');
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
  return t('pipelines.runView.runLabel', 'Run {seq}', { seq: Number(run?.seq) || '?' });
}

/** "render run 4": a run of any pipeline ({ pipelineKey, seq }). */
export function runRefText(ref) {
  return t('pipelines.runView.runRef', '{pipeline} run {seq}', { pipeline: toText(ref?.pipelineKey) || t('pipelines.runView.aPipeline', 'a pipeline'), seq: Number(ref?.seq) || '?' });
}

/** "child of render run 4": a child run's parent. */
export function childOfText(parent) {
  return t('pipelines.runView.childOf', 'child of {run}', { run: runRefText(parent) });
}

// A link to a run of this pipeline or of another one.
function runLink(doc, ref, text) {
  const node = button(doc, 'pipeline-run-link', text, { runOpenRun: toText(ref?.runId), runOpenPipeline: toText(ref?.pipelineId) });
  node.title = t('pipelines.runView.openRun', 'Open {run}', { run: runRefText(ref) });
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
const skippedAfterFailureText = () => t('pipelines.step.skippedAfterFailure', 'skipped after failure');
const supersededText = () => t('pipelines.step.superseded', 'superseded');

/** What a step's line says: its state, or what it waits for. */
export function stepStateText(step, segmentType = '') {
  if (!step) return '';
  if (step.superseded) return supersededText();
  if (skippedAfterFailure(step)) return skippedAfterFailureText();
  if (step.state === 'held' && segmentType === 'owner_gate') return waitingForOwnerText();
  if (step.state === 'held' && segmentType === 'maintainer_gate') return t('pipelines.step.waitingForMaintainer', 'waiting for the maintainer');
  if ((step.state === 'waiting' || step.state === 'held') && toText(step.waitReason)) return t('pipelines.step.stateWhy', '{state}: {reason}', { state: STEP_STATE_TEXT[step.state], reason: toText(step.waitReason) });
  return labelOf(STEP_STATE_TEXT, step.state) || toText(step.state);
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
      label: step.state === 'held' && (type === 'owner_gate' || type === 'maintainer_gate') && !step.superseded ? STEP_STATE_TEXT.waiting : (step.superseded ? supersededText() : (skippedAfterFailure(step) ? skippedAfterFailureText() : labelOf(STEP_STATE_TEXT, step.state) || step.state)),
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
  const label = step.superseded ? supersededText() : stepStateText(step, type);
  const times = [
    step.startedAt ? startedText(runTime(step.startedAt)) : '',
    step.endedAt ? t('pipelines.shared.ended', 'ended {at}', { at: runTime(step.endedAt) }) : '',
    step.startedAt && step.endedAt ? t('pipelines.step.took', 'took {duration}', { duration: durationText(step.startedAt, step.endedAt) }) : '',
  ].filter(Boolean).join(' · ');
  const wait = (step.state === 'waiting' || step.state === 'held') && toText(step.waitReason) && !label.includes(toText(step.waitReason)) ? toText(step.waitReason) : '';
  return { state: step.superseded ? 'superseded' : step.state, label, attempt: Number(step.attempt) || 1, times, wait };
}

const startedText = (at) => t('pipelines.shared.started', 'started {at}', { at });
// "ended 2026-12-17 20:31", with "after 3 min" when both times are known.
function endedText(from, to) {
  const at = runTime(to);
  const took = durationText(from, to);
  return took ? t('pipelines.shared.endedAfter', 'ended {at} after {duration}', { at, duration: took }) : t('pipelines.shared.ended', 'ended {at}', { at });
}
const runStateText = (state) => labelOf(RUN_STATE_TEXT, state) || toText(state);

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
  root.setAttribute('aria-label', t('pipelines.runView.listLabel', 'Runs'));
  if (failed) root.append(el(doc, 'p', 'pipelines-problem', t('pipelines.runView.loadFailed', 'The runs could not be loaded: {error}', { error: failed })));
  else if (!runs.length && !loading) root.append(el(doc, 'p', 'pipelines-empty', t('pipelines.runView.noRuns', 'No runs yet.')));
  if (runs.length) {
    const list = el(doc, 'ul', 'pipeline-run-list');
    for (const run of runs) {
      const row = el(doc, 'li', 'pipeline-run-row');
      row.dataset.runId = toText(run.id);
      row.tabIndex = 0;
      const head = el(doc, 'div', 'pipeline-row-head');
      head.append(el(doc, 'span', 'pipeline-name', runLabel(run)));
      head.append(stateBadge(doc, 'run', run.state, runStateText(run.state)));
      if (run.manualStart && run.state === 'queued') head.append(el(doc, 'span', 'pipeline-warn-badge', t('pipelines.runView.waitsForStart', 'waits for Start')));
      row.append(head);
      const facts = el(doc, 'div', 'pipeline-row-facts');
      const trigger = labelOf(TRIGGER_TEXT, run.trigger?.kind);
      if (trigger) facts.append(el(doc, 'span', '', trigger));
      if (run.parent) facts.append(runLink(doc, run.parent, childOfText(run.parent)));
      const when = runTime(run.startedAt || run.createdAt);
      if (when) facts.append(el(doc, 'span', '', when));
      const took = ENDED_RUN.has(run.state) ? durationText(run.startedAt, run.endedAt) : '';
      if (took) facts.append(el(doc, 'span', '', took));
      facts.append(el(doc, 'span', '', t('pipelines.shared.revision', 'revision {version}', { version: Number(run.rev) || 1 })));
      const reason = holdText(run) || toText(run.waitReason) || toText(run.error?.message);
      if (reason) facts.append(el(doc, 'span', run.state === 'failed' ? 'pipeline-run-error-text' : '', reason));
      row.append(facts);
      list.append(row);
    }
    root.append(list);
  }
  if (loading) root.append(el(doc, 'p', 'pipelines-empty', t('common.status.loading', 'Loading…')));
  else if (nextBefore) root.append(button(doc, 'chat-title-action-btn', t('pipelines.runView.loadOlder', 'Load older runs'), { runOlder: String(nextBefore) }));
  return root;
}

/** Why a run holds, from its hold list ('' when it does not). */
export function holdText(run) {
  const holds = Array.isArray(run?.holds) ? run.holds.filter((entry) => !entry?.pending) : [];
  const texts = [...new Set(holds.map((entry) => labelOf(HOLD_TEXT, entry?.kind) || toText(entry?.kind)).filter(Boolean))];
  return sepClauses(texts);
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
    if (gate) {
      return segment
        ? t('pipelines.runView.caseGateNamed', 'The maintainer answers the gate {segment}; the card comes to you if it gives up or runs out of time.', { segment })
        : t('pipelines.runView.caseGate', 'The maintainer answers the gate; the card comes to you if it gives up or runs out of time.');
    }
    return segment
      ? t('pipelines.runView.caseStepNamed', 'The maintainer has a case on {segment}; the card comes to you if it gives up or runs out of time.', { segment })
      : t('pipelines.runView.caseStep', 'The maintainer has a case on a step; the card comes to you if it gives up or runs out of time.');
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
    const question = el(doc, 'p', 'pipeline-hold-question', toText(entry.ask.question) || labelOf(HOLD_TEXT, entry.kind) || waitingForOwnerText());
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
      field.placeholder = options.length ? t('pipelines.runView.typeAnswerOr', 'Or type an answer…') : t('pipelines.runView.typeAnswer', 'Your answer…');
      field.setAttribute('aria-label', t('pipelines.runView.answer', 'Answer'));
      field.dataset.runHoldText = entry.id;
      if (typeof drafts[entry.id] === 'string') field.value = drafts[entry.id];
      field.disabled = waiting;
      const send = button(doc, 'chat-title-action-btn pipeline-hold-send', t('pipelines.runView.answer', 'Answer'), { runHoldAnswer: entry.id, runHoldTyped: '1' });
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

const RUN_CONTROL_TEXT = Object.freeze({
  get pause() { return t('pipelines.shared.pause', 'Pause'); },
  get resume() { return t('pipelines.runView.resume', 'Resume'); },
  get retry_step() { return t('common.action.retry', 'Retry'); },
  get stop() { return t('common.action.stop', 'Stop'); },
  get cancel() { return t('common.action.cancel', 'Cancel'); },
});

/** The question asked before a control that ends the run (cancel, stop); '' for the rest. */
export function runControlConfirm(action, run) {
  const seq = Number(run?.seq);
  if (action === 'cancel') {
    return seq
      ? t('pipelines.runView.confirmCancelSeq', 'Cancel run {seq}? It ends as cancelled, and its running steps are stopped.', { seq })
      : t('pipelines.runView.confirmCancel', 'Cancel the run? It ends as cancelled, and its running steps are stopped.');
  }
  if (action === 'stop') {
    return seq
      ? t('pipelines.runView.confirmStopSeq', 'Stop run {seq}? It ends as failed, and its running steps are stopped.', { seq })
      : t('pipelines.runView.confirmStop', 'Stop the run? It ends as failed, and its running steps are stopped.');
  }
  return '';
}

/**
 * The controls the run takes now, as control_run does: a queued run can only
 * be cancelled; a started one pauses or resumes, retries each failed step it
 * holds for, and stops or is cancelled; an ended one takes none.
 * Each: { action, step?, text }.
 */
export function runControlsFor(run, steps = []) {
  if (!run || ENDED_RUN.has(run.state) || !labelOf(RUN_STATE_TEXT, run.state)) return [];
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
    out.push({ action: 'retry_step', step: step.id, text: failures.length > 1 && segment ? t('pipelines.runView.retrySegment', 'Retry {segment}', { segment }) : RUN_CONTROL_TEXT.retry_step });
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
  root.setAttribute('aria-label', t('pipelines.runView.controlsLabel', 'Run controls'));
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
  line.append(button(doc, 'chat-title-action-btn', t('pipelines.runView.back', '← Runs'), { runBack: '1' }));
  if (run) {
    line.append(el(doc, 'span', 'pipeline-name', runLabel(run)));
    line.append(stateBadge(doc, 'run', run.state, runStateText(run.state)));
    const rev = Number(run.rev) || 1;
    const behind = Number(headVersion) > rev;
    line.append(el(doc, 'span', 'pipeline-version', behind
      ? t('pipelines.runView.revisionBehind', 'revision {version} (the pipeline is at {head} now)', { version: rev, head: Number(headVersion) })
      : t('pipelines.shared.revision', 'revision {version}', { version: rev })));
  }
  root.append(line);
  if (failed) root.append(el(doc, 'p', 'pipelines-problem', failed));
  if (!run) {
    if (loading) root.append(el(doc, 'p', 'pipelines-empty', t('common.status.loading', 'Loading…')));
    return root;
  }
  const facts = el(doc, 'div', 'pipeline-row-facts');
  const trigger = labelOf(TRIGGER_TEXT, run.trigger?.kind);
  if (trigger) facts.append(el(doc, 'span', '', trigger));
  const started = runTime(run.startedAt);
  if (started) facts.append(el(doc, 'span', '', startedText(started)));
  else if (runTime(run.createdAt)) facts.append(el(doc, 'span', '', t('pipelines.runView.created', 'created {at}', { at: runTime(run.createdAt) })));
  const ended = runTime(run.endedAt);
  if (ended) facts.append(el(doc, 'span', '', endedText(run.startedAt, run.endedAt)));
  if (run.parentRunId) {
    const parent = (Array.isArray(tree?.runs) ? tree.runs : []).find((entry) => entry.runId === run.parentRunId);
    facts.append(parent ? runLink(doc, parent, childOfText(parent)) : el(doc, 'span', '', t('pipelines.runView.aChildRun', 'a child run')));
  }
  const skipped = Number(run.skippedAfterFailure) || 0;
  if (skipped) facts.append(el(doc, 'span', 'pipeline-run-error-text', tp('pipelines.runView.skippedSteps', { one: '{count} step skipped after failure', other: '{count} steps skipped after failure' }, { count: skipped })));
  root.append(facts);
  const buttons = renderRunControls(doc, run, steps, controls);
  if (buttons) root.append(buttons);
  const hold = holdText(run);
  const answers = renderHoldAnswers(doc, run, answering);
  const cases = caseLines(run, { steps, model });
  // Every hold waits for the maintainer: no card is in the Inbox yet.
  const open = (Array.isArray(run.holds) ? run.holds : []).filter((entry) => !entry?.pending && !entry?.answeredAt);
  const withMaintainer = cases.length > 0 && open.every((entry) => entry.cardDeferred);
  const how = withMaintainer
    ? (answers ? t('pipelines.runView.howMaintainerHere', 'Answer here, or leave it to the maintainer.') : t('pipelines.runView.howMaintainer', 'The maintainer has it.'))
    : (answers ? t('pipelines.runView.howHere', 'Answer here or on its card in the Inbox.') : t('pipelines.runView.howInbox', 'Answer the card in the Inbox.'));
  if (hold) root.append(el(doc, 'p', 'pipeline-banner is-warn', t('pipelines.runView.held', 'Held: {why}. {how}', { why: hold, how })));
  for (const line of cases) {
    const note = el(doc, 'p', 'pipeline-banner pipeline-case-line', line);
    note.setAttribute('role', 'status');
    root.append(note);
  }
  if (answers) root.append(answers);
  if (toText(run.waitReason)) root.append(el(doc, 'p', 'pipeline-banner', waitingText(run.waitReason)));
  if (run.error) root.append(renderError(doc, run.error, t('pipelines.runView.runError', 'The run ended with an error')));
  if (isMap(run.inputs) && Object.keys(run.inputs).length) root.append(renderValues(doc, t('pipelines.runView.runInputs', 'Run inputs'), run.inputs, { marked: run.untrusted?.inputs }));
  const calls = renderRunTree(doc, { tree, runId: run.id });
  if (calls) root.append(calls);
  return root;
}

// The engine's hold reasons stay English (agents read them); these show in
// the UI language, and any other reason as it came.
const WAIT_REASON_TEXT = Object.freeze({
  get 'the pipeline is paused'() { return HOLD_TEXT.pipeline_paused; },
  get paused() { return HOLD_TEXT.paused; },
  get 'waiting for the owner (card dismissed)'() { return t('pipelines.runView.hold.ownerDismissed', 'waiting for the owner (card dismissed)'); },
  get 'waiting for the owner'() { return waitingForOwnerText(); },
});
const waitReasonText = (reason) => (Object.hasOwn(WAIT_REASON_TEXT, reason) ? WAIT_REASON_TEXT[reason] : reason);
const waitingText = (reason) => t('pipelines.shared.waiting', 'Waiting: {reason}', { reason: waitReasonText(toText(reason)) });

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
    item.append(open ? el(doc, 'strong', 'pipeline-name', t('pipelines.runView.thisRun', '{run} (this run)', { run: runRefText(entry) })) : runLink(doc, entry, runRefText(entry)));
    item.append(stateBadge(doc, 'run', entry.state, runStateText(entry.state)));
    const kids = (below.get(entry.runId) || []).filter((kid) => !drawn.has(kid.runId));
    if (kids.length) {
      const list = el(doc, 'ul', 'pipeline-run-tree');
      for (const kid of kids) if (!drawn.has(kid.runId)) list.append(branch(kid));
      item.append(list);
    }
    return item;
  };
  const section = el(doc, 'div', 'pipeline-run-values');
  section.append(el(doc, 'h3', 'pipeline-run-section', t('pipelines.runView.callTree', 'Call tree')));
  const list = el(doc, 'ul', 'pipeline-run-tree');
  list.append(branch(runs.find((entry) => entry.runId === tree.rootRunId) || runs[0]));
  section.append(list);
  if (tree.truncated) section.append(el(doc, 'p', 'pipelines-empty', tp('pipelines.runView.treeTruncated', { other: 'Only the first {count} runs of the tree are shown.' }, { count: runs.length })));
  return section;
}

/** Every step row of the run, in the order the engine made them. */
export function renderStepList(doc, { steps = [], model = null, selectedId = '' } = {}) {
  const root = el(doc, 'div', 'pipeline-run-steps');
  root.append(el(doc, 'h3', 'pipeline-run-section', t('pipelines.step.listTitle', 'Steps')));
  if (!steps.length) {
    root.append(el(doc, 'p', 'pipelines-empty', t('pipelines.step.none', 'No step has started yet.')));
    return root;
  }
  const list = el(doc, 'ol', 'pipeline-step-list');
  const segments = isMap(model?.segments) ? model.segments : {};
  for (const step of steps) {
    const row = el(doc, 'li', `pipeline-step-row${step.id === selectedId ? ' is-open' : ''}${step.superseded ? ' is-superseded' : ''}`);
    const head = button(doc, 'pipeline-step-head', '', { runStep: toText(step.id) });
    head.append(el(doc, 'span', 'pipeline-name', toText(step.segment)));
    if (toText(step.itemKey)) head.append(el(doc, 'span', 'pipeline-key', toText(step.itemKey)));
    if (Number(step.attempt) > 1) head.append(el(doc, 'span', 'pipeline-version', attemptText(step.attempt)));
    if (step.refusal) head.append(el(doc, 'span', 'pipeline-version', refusedText(step.refusal)));
    const settled = settledByBadge(doc, step);
    if (settled) head.append(settled);
    head.append(stateBadge(doc, 'step', step.superseded ? 'superseded' : step.state, stepStateText(step, toText(segments[step.segment]?.type))));
    row.append(head);
    list.append(row);
  }
  root.append(list);
  return root;
}

const attemptText = (attempt) => t('pipelines.step.attempt', 'attempt {attempt}', { attempt: Number(attempt) });

/** A gate a webhook's caller settled (the step's `settledBy`: kind hook, name): "settled by <hook>", else null. */
export function settledByBadge(doc, step) {
  const name = isMap(step?.settledBy) ? toText(step.settledBy.name) : '';
  if (!name) return null;
  const badge = el(doc, 'span', 'pipeline-version pipeline-settled-by', t('pipelines.step.settledBy', 'settled by {name}', { name }));
  badge.title = t('pipelines.step.settledByTitle', 'The webhook {name} settled this gate with its run token', { name });
  return badge;
}

/** A step's refused results (the engine's `refusal`: problems, at, count), e.g. "refused 2×". */
export function refusedText(refusal) {
  return t('pipelines.step.refusedCount', 'refused {count}×', { count: Math.max(1, Number(refusal?.count) || 1) });
}

/**
 * What a branch read of a relay its rules name (the step's `relays`: name,
 * state online|offline|unknown, probed, lastSeenAt), e.g. "relay build-box:
 * offline (probed, last seen 2026-01-02 10:00)".
 */
export function relayReadText(read) {
  const name = toText(read?.name) || '?';
  if (read?.state === 'unknown') return t('pipelines.step.relayNotPaired', 'relay {name}: not paired', { name });
  const seen = runTime(read?.lastSeenAt);
  let how = '';
  if (read?.probed && seen) how = t('pipelines.step.relayProbedSeen', 'probed, last seen {at}', { at: seen });
  else if (read?.probed) how = t('pipelines.step.relayProbed', 'probed');
  else if (seen) how = t('pipelines.step.relaySeen', 'last seen {at}', { at: seen });
  if (read?.state === 'online') {
    return how ? t('pipelines.step.relayOnlineHow', 'relay {name}: online ({how})', { name, how }) : t('pipelines.step.relayOnline', 'relay {name}: online', { name });
  }
  return how ? t('pipelines.step.relayOfflineHow', 'relay {name}: offline ({how})', { name, how }) : t('pipelines.step.relayOffline', 'relay {name}: offline', { name });
}

const errorText = () => t('common.status.error', 'Error');

function renderRefusal(doc, refusal) {
  const at = runTime(refusal?.at);
  return renderError(doc, {
    message: at
      ? t('pipelines.step.refusalAt', "The step's result did not fit its outputs (last at {at}).", { at })
      : t('pipelines.step.refusal', "The step's result did not fit its outputs."),
    findings: Array.isArray(refusal?.problems) ? refusal.problems : [],
  }, t('pipelines.step.refusedTitle', 'Refused {count}×', { count: Math.max(1, Number(refusal?.count) || 1) }));
}

function renderError(doc, error, title = errorText()) {
  const root = el(doc, 'div', 'pipeline-run-error');
  const code = toText(error?.code);
  root.append(el(doc, 'strong', '', code ? t('pipelines.runView.errorCode', '{title} ({code})', { title, code }) : title));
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
export function renderValues(doc, title, values, { empty = t('pipelines.runView.valuesNone', 'none'), marked = [] } = {}) {
  const root = el(doc, 'div', 'pipeline-run-values');
  root.append(el(doc, 'h3', 'pipeline-run-section', title));
  if (!isMap(values) || !Object.keys(values).length) {
    root.append(el(doc, 'p', 'pipelines-empty', values === null || values === undefined ? empty : prettyJson(values)));
    return root;
  }
  const list = el(doc, 'dl', 'pipeline-run-ports');
  for (const [port, value] of Object.entries(values)) {
    const name = el(doc, 'dt', 'pipeline-key', port);
    if (Array.isArray(marked) && marked.includes(port)) name.append(' ', el(doc, 'span', 'pipeline-untrusted-tag', t('pipelines.runView.untrusted', 'untrusted')));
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
  if (back) head.append(button(doc, 'chat-title-action-btn', t('pipelines.step.back', '← Steps'), { runStepBack: '1' }));
  head.append(el(doc, 'span', 'pipeline-name', toText(step?.segment)));
  if (segmentType) head.append(el(doc, 'span', 'pipeline-key', segmentType.replace('_', ' ')));
  if (Number(step?.attempt) > 1) head.append(el(doc, 'span', 'pipeline-version', attemptText(step.attempt)));
  const settled = settledByBadge(doc, step);
  if (settled) head.append(settled);
  head.append(stateBadge(doc, 'step', step?.superseded ? 'superseded' : step?.state, stepStateText(step, segmentType)));
  root.append(head);
  const facts = el(doc, 'div', 'pipeline-row-facts');
  if (toText(step?.itemKey)) facts.append(el(doc, 'span', '', t('pipelines.step.item', 'item {key}', { key: toText(step.itemKey) })));
  const started = runTime(step?.startedAt);
  if (started) facts.append(el(doc, 'span', '', startedText(started)));
  const ended = runTime(step?.endedAt);
  if (ended) facts.append(el(doc, 'span', '', endedText(step.startedAt, step.endedAt)));
  const relay = toText(step?.executor?.relay);
  if (relay && relay !== 'this') facts.append(el(doc, 'span', '', t('pipelines.step.onRelay', 'on relay {relay}', { relay })));
  if (toText(step?.route)) facts.append(el(doc, 'span', '', t('pipelines.step.wentOnTo', 'went on to {route}', { route: toText(step.route) })));
  if (script) {
    const link = button(doc, 'pipeline-run-script-link', t('pipelines.step.scriptRev', '{name}, rev {rev}', { name: script.name, rev: script.rev }), { runScript: script.id, runScriptRev: String(script.rev) });
    link.title = t('pipelines.step.scriptRevTitle', 'Open revision {rev} of {name} in the Scripts tab', { rev: script.rev, name: script.name });
    facts.append(link);
  }
  for (const read of Array.isArray(step?.relays) ? step.relays : []) facts.append(el(doc, 'span', '', relayReadText(read)));
  if (step?.superseded) facts.append(el(doc, 'span', '', t('pipelines.step.supersededBy', 'superseded by a later attempt')));
  if (facts.childElementCount) root.append(facts);
  const actions = el(doc, 'div', 'pipeline-editor-actions');
  const conversationId = toText(step?.conversationId);
  if (conversationId) {
    const open = button(doc, 'chat-title-action-btn is-primary', t('pipelines.step.openSession', 'Open session'), { runOpenSession: conversationId });
    open.title = t('pipelines.step.openSessionTitle', "Open the step's session {session}", { session: conversationId.slice(0, 8) });
    actions.append(open);
  }
  for (const child of children) {
    actions.append(runLink(doc, child, t('pipelines.step.openChildRun', 'Open child run: {run}', { run: runRefText(child) })));
    actions.append(stateBadge(doc, 'run', child.state, runStateText(child.state)));
  }
  if (!conversationId && !children.length) actions.append(el(doc, 'span', 'pipelines-empty', t('pipelines.step.noSession', 'This step has no session.')));
  root.append(actions);
  if (toText(step?.waitReason)) root.append(el(doc, 'p', 'pipeline-banner', waitingText(step.waitReason)));
  if (step?.error) root.append(renderError(doc, step.error, skippedAfterFailure(step) ? t('pipelines.step.failedSkipped', 'The step failed and was skipped') : errorText()));
  if (step?.refusal) root.append(renderRefusal(doc, step.refusal));
  if (Array.isArray(step?.feedback) ? step.feedback.length : step?.feedback) {
    const feedback = el(doc, 'div', 'pipeline-run-values');
    feedback.append(el(doc, 'h3', 'pipeline-run-section', t('pipelines.step.feedback', 'Handed to the next attempt')));
    feedback.append(el(doc, 'pre', 'pipeline-json', prettyJson(step.feedback)));
    root.append(feedback);
  }
  root.append(renderValues(doc, t('pipelines.step.inputs', 'Inputs'), step?.inputs, { empty: t('pipelines.step.inputsNone', 'not resolved yet'), marked: step?.untrusted?.inputs }));
  root.append(renderValues(doc, t('pipelines.step.outputs', 'Outputs'), step?.outputs, { empty: t('pipelines.step.outputsNone', 'none yet'), marked: step?.untrusted?.outputs }));
  root.append(renderLog(doc, log, toText(step?.id)));
  return root;
}

function renderLog(doc, log, stepId) {
  const root = el(doc, 'div', 'pipeline-run-values');
  const head = el(doc, 'div', 'pipeline-run-log-head');
  head.append(el(doc, 'h3', 'pipeline-run-section', t('pipelines.step.log', 'Log')));
  head.append(button(doc, 'chat-title-action-btn', t('common.action.refresh', 'Refresh'), { runLog: stepId }));
  root.append(head);
  if (!log || log.loading) root.append(el(doc, 'p', 'pipelines-empty', t('common.status.loading', 'Loading…')));
  else if (log.failed) root.append(el(doc, 'p', 'pipelines-problem', t('pipelines.step.logFailed', 'The log could not be read: {error}', { error: log.failed })));
  else if (!log.exists) root.append(el(doc, 'p', 'pipelines-empty', t('pipelines.step.noLog', 'No run log for this step. An agent step works in its session: open it to read along.')));
  else {
    if (log.hasMoreBefore) root.append(el(doc, 'p', 'pipelines-empty', t('pipelines.step.logTail', 'The last lines:')));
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
  else side.append(renderStepList(doc, { steps, model }), el(doc, 'p', 'pipelines-empty', t('pipelines.runView.pickHint', 'Pick a segment on the canvas or a step here for its detail.')));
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
