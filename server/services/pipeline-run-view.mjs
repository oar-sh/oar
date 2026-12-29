'use strict';

// Reading a pipeline run (pipeline-engine.mjs): readRun's full and compact
// views, and the words of a hold's card (cardFor), which the run view shows
// too. The engine passes its own functions and constants in `deps`.

import { FANOUT_TYPE, readItemKey } from '../../shared/pipeline-fanout.mjs';
import { UNTRUSTED_OUTPUTS_STATE, markedOutputs, stepMarks, untrustedMarks } from '../../shared/pipeline-untrusted.mjs';
import { cardDetail } from './pipeline-card-text.mjs';
import { fanoutState } from './pipeline-fanout.mjs';
import { skippedAfterFailure } from './pipeline-relay-offline.mjs';

// read_run compact: a step's error message is clipped to this many characters.
const COMPACT_ERROR_CHARS = 300;
// read_run compact: a fanout entry lists at most this many failed (or
// skipped-after-failure) items; a longer list ends with "+N more".
export const COMPACT_FAILED_ITEMS = 20;
export function createRunView(deps) {
  const {
    repo, calls, text, isMap, parseJson, loadRun, runView, stepView, currentSteps, graphOf, runRevision,
    ENDED_RUN_STATES, CARD_HOLD_KINDS, PIPELINE_ENGINE_LIMITS, PIPELINE_CARD_SYSTEM, PIPELINE_GATE_SYSTEM, PIPELINE_STALL_SYSTEM,
  } = deps;

  /**
   * The run's untrusted marks (shared/pipeline-untrusted.mjs) for read_run:
   * { run, steps: Map<stepId, { inputs, outputs }> }, `run` and each step
   * left out when nothing of it is marked. The run-time marks are the
   * outputs its current `pipeline` steps keep as marked. When the marks
   * cannot be read, every input and output counts as marked.
   */
  function marksOf(run, rows) {
    const ownOf = (row) => parseJson(row.handler_json, {})?.[UNTRUSTED_OUTPUTS_STATE];
    try {
      const { model } = runRevision(run);
      const refs = [];
      for (const row of currentSteps(rows).values()) {
        const own = row.state === 'succeeded' ? ownOf(row) : null;
        if (Array.isArray(own)) for (const port of own) if (typeof port === 'string') refs.push(`${row.segment}.${port}`);
      }
      const trigger = parseJson(run.trigger_json, {}) || {};
      const marks = untrustedMarks(model, { inputs: trigger.untrusted, refs });
      const steps = new Map();
      for (const row of rows) {
        const found = stepMarks(row.segment, model?.segments?.[row.segment], marks, ownOf(row));
        if (found) steps.set(row.id, found);
      }
      const inputs = (Array.isArray(model?.inputs) ? model.inputs : []).filter((port) => isMap(port) && marks.has(`inputs.${port.name}`)).map((port) => port.name);
      const outputs = markedOutputs(model, marks);
      return { run: inputs.length || outputs.length ? { inputs, outputs } : null, steps };
    } catch {
      const names = (value) => Object.keys((isMap(parseJson(value, {})) && parseJson(value, {})) || {});
      const all = (inputs, outputs) => (names(inputs).length || names(outputs).length ? { inputs: names(inputs), outputs: names(outputs) } : null);
      return { run: all(run.inputs_json, run.outputs_json), steps: new Map(rows.map((row) => [row.id, all(row.inputs_json, row.outputs_json)]).filter(([, found]) => found)) };
    }
  }

  function cardFor(run, entry) {
    const step = entry.stepId ? repo.stepById(entry.stepId) : null;
    const key = repo.pipelineHead(run.pipeline_id)?.key || '';
    const error = step ? parseJson(step.error_json, {}) || {} : {};
    let question;
    if (entry.kind === 'route_loop') question = `Pipeline ${key}, run ${run.seq}: ${step?.segment} routed back ${PIPELINE_ENGINE_LIMITS.routeLoops} times. Continue?`;
    else if (entry.kind === 'step') question = entry.question || `Pipeline ${key}, run ${run.seq}: step ${step?.segment} needs you`;
    else if (entry.kind === 'stall') question = `Pipeline ${key}, run ${run.seq}: step ${step?.segment} has shown no activity for ${entry.quietMinutes || '?'} min. What now?`;
    else question = `Pipeline ${key}, run ${run.seq}: step ${step?.segment} failed (attempt ${step?.attempt}). What now?`;
    // A card of an item step names its item ("split item 3 of 10").
    const label = itemLabel(step);
    if (label) question = `${question} [${label}]`;
    // A step hold's own detail (a maintainer_gate's note from its case after it), else the error.
    const detail = cardDetail(entry.kind === 'step' ? String(entry.detail || '') : error.message ? `${error.code || 'error'}: ${error.message}` : '', text(entry.deferNote));
    const system = entry.gate ? PIPELINE_GATE_SYSTEM : entry.kind === 'stall' ? PIPELINE_STALL_SYSTEM : PIPELINE_CARD_SYSTEM;
    return { kind: entry.kind, system, question, options: (entry.options || []).map((option) => (typeof option === 'string' ? option : option.label)), detail };
  }

  /** "split item 3 of 10 (index 2)" for a step of a fanout item, else ''. */
  function itemLabel(step) {
    const item = readItemKey(step?.item_key);
    if (!item) return '';
    const fanoutStep = step.parent_step_id ? repo.stepById(step.parent_step_id) : null;
    const count = fanoutState(fanoutStep)?.count;
    return `${item.fanout} item ${item.index + 1}${Number.isInteger(count) ? ` of ${count}` : ''} (index ${item.index})`;
  }

  // -- reading runs ---------------------------------------------------------------------

  function readRun(runId, { view = 'full' } = {}) {
    const run = loadRun(runId);
    const rows = repo.stepsOfRun(run.id);
    // Marked ports (`untrusted: { inputs, outputs }`) on the run and its steps, left out when none is.
    const marked = marksOf(run, rows);
    const steps = rows.map((row) => (marked.steps.has(row.id) ? { ...stepView(row), untrusted: marked.steps.get(row.id) } : stepView(row)));
    // The run's place in its call tree ({ parent, root, children }).
    const tree = calls ? calls.treeOf(run) : {};
    // How many steps (items too) failure.skip ended as skipped: a run that succeeded may still have some.
    const skipped = rows.filter((row) => !row.superseded_at && row.state === 'skipped' && skippedAfterFailure(parseJson(row.error_json, {}))).length;
    const head = (view) => ({ ...view, ...(skipped ? { skippedAfterFailure: skipped } : {}), ...(marked.run ? { untrusted: marked.run } : {}) });
    if (view === 'compact') {
      // A fanout's item steps fold into counts per body segment and
      // state (the newest attempt per item); the fanout's own step shows
      // its result ({ count }) as a result, not as ports. A step with an
      // error shows its code and a clipped message, a routed step its route.
      // A failed item keeps its own clipped error next to the counts (failed),
      // as does an item failure.skip ended as skipped (skipped); each list
      // holds COMPACT_FAILED_ITEMS items at most and then "+N more".
      const clip = (message) => (message.length > COMPACT_ERROR_CHARS ? `${message.slice(0, COMPACT_ERROR_CHARS)}… [clipped, ${message.length} chars]` : message);
      const compactError = (error) => ({ ...(error.code ? { code: String(error.code) } : {}), ...(typeof error.message === 'string' ? { message: clip(error.message) } : {}) });
      const compact = steps.filter((step) => !step.itemKey).map(({ id, segment, itemKey, attempt, state, waitReason, superseded, conversationId, outputs, error, route, untrusted }) => ({
        id, segment, itemKey, attempt, state, waitReason, superseded, conversationId,
        ...(graphOf(run).segment(segment)?.type === FANOUT_TYPE && state === 'succeeded' ? { result: outputs } : {}),
        ...(isMap(error) ? { error: compactError(error) } : {}),
        ...(route ? { route } : {}),
        ...(untrusted ? { untrusted } : {}),
      }));
      const folded = new Map();
      for (const row of currentSteps(repo.stepsOfRun(run.id)).values()) {
        const item = readItemKey(row.item_key);
        if (!item) continue;
        const key = `${item.fanout}\u0000${row.segment}`;
        if (!folded.has(key)) folded.set(key, { fanout: item.fanout, segment: row.segment, items: 0, states: {} });
        const entry = folded.get(key);
        entry.items += 1;
        entry.states[row.state] = (entry.states[row.state] || 0) + 1;
        const error = row.state === 'failed' || row.state === 'skipped' ? parseJson(row.error_json) : null;
        if (!isMap(error)) continue;
        const list = row.state === 'failed' ? 'failed' : skippedAfterFailure(error) ? 'skipped' : null;
        if (list) (entry[list] ||= []).push({ itemKey: row.item_key, error: compactError(error) });
      }
      const capped = (list) => (list.length > COMPACT_FAILED_ITEMS ? [...list.slice(0, COMPACT_FAILED_ITEMS), `+${list.length - COMPACT_FAILED_ITEMS} more`] : list);
      for (const entry of folded.values()) {
        if (entry.failed) entry.failed = capped(entry.failed);
        if (entry.skipped) entry.skipped = capped(entry.skipped);
      }
      return { run: head(runView(run)), ...tree, steps: compact, ...(folded.size ? { items: [...folded.values()] } : {}) };
    }
    return { run: head(withHoldQuestions(run, runView(run))), ...tree, steps };
  }

  // The full view's answerable holds carry their card's words (`ask`), so
  // the run view can answer them where the card would.
  function withHoldQuestions(row, view) {
    if (ENDED_RUN_STATES.includes(row.state)) return view;
    const holds = view.holds.map((entry) => {
      if (entry.pending || entry.answeredAt || !CARD_HOLD_KINDS.includes(entry.kind)) return entry;
      try {
        const card = cardFor(row, entry);
        return { ...entry, ask: { question: card.question, detail: card.detail || '', options: card.options, typed: entry.kind === 'step' } };
      } catch {
        return entry;
      }
    });
    return { ...view, holds };
  }

  return { cardFor, itemLabel, readRun };
}
