// The pipeline actions' arguments of relay_tool (shared/remote-relay-contract.mjs,
// which imports this and re-exports the lists): their states, run controls
// and step_result statuses, and the checks of each action's arguments.
// SDK-free and side-effect free, like the contract.

import { CONTROL_LIMITS, switchValue } from './pipeline-controls.mjs';

// A pipeline's states (server/services/pipeline-service.mjs PIPELINE_STATES).
export const REMOTE_RELAY_PIPELINE_STATES = Object.freeze(['draft', 'active']);
// What control_run does to a run (pipeline-engine.mjs PIPELINE_CONTROL_ACTIONS
// without the owner's `continue` of a route-loop hold), and the maintainer's
// close_case and nudge (pipeline-maintainer-cases.mjs), and set_segment (pipeline-executors.mjs).
export const REMOTE_RELAY_PIPELINE_CONTROLS = Object.freeze(['pause', 'resume', 'cancel', 'stop', 'retry_step', 'send_back', 'cancel_step', 'retry_item', 'drop_item', 'close_case', 'nudge', 'keep_waiting', 'set_segment']);
// A maintainer's nudge text is clipped to this many characters.
export const REMOTE_RELAY_NUDGE_TEXT_MAX = 2000;
// How a maintainer closes its case.
export const REMOTE_RELAY_PIPELINE_CASE_OUTCOMES = Object.freeze(['fixed', 'give_up']);
// The controls of one fanout item: they take item, an item key.
const ITEM_CONTROLS = Object.freeze(['retry_item', 'drop_item']);
// step_result's status.
export const REMOTE_RELAY_STEP_RESULT_STATUSES = Object.freeze(['ok', 'failed']);
// The writes that refuse an argument naming the owner's "Agents may run and
// control" or "Agent edits keep agents may run" (no agent sets either).
const OWNER_SETTING_ACTIONS = Object.freeze(['update_pipeline', 'control_run']);
const OWNER_SETTING_ARGUMENT = /^(agents_?may_?run|agent_?edits_?keep)/i;
// What organize_pipelines never reaches: the owner's pins, Quick switches, pause switch, sort and agent switches.
const OWNER_ORGANIZER_ARGUMENT = /^(pin|quick|pause|sort|agents?_)/i;

// The pipeline actions' own properties of relay_tool's input schema, in the
// contract's order (REMOTE_RELAY_TOOL_INPUT_SCHEMA spreads them).
export const REMOTE_RELAY_PIPELINE_TOOL_PROPERTIES = Object.freeze({
    rev: { type: 'integer', minimum: 1, description: 'read_pipeline: read this one revision (its text and its diff to the one before) instead of the pipeline; with script, that script\'s revision (its code and diff).' },
    script: {
      type: 'string',
      description: 'read_pipeline / update_pipeline: one of the pipeline\'s own scripts, by name or id (read_pipeline lists them). read_pipeline: its code and revisions (rev, before: as for the pipeline). '
        + 'update_pipeline: write that script only, never the pipeline\'s text: version is the script\'s, with text (its whole code), name (renames it and the segments that use it), revert or delete; '
        + 'create:true with text makes it. The pipeline\'s edit grant covers it. A paired relay needs OAR 0.9.46 or later for it.',
    },
    delete: { type: 'boolean', description: 'update_pipeline: delete the pipeline (its history is kept; it no longer runs or takes edits); with script, that script (refused while a segment uses it). control_run set_segment: remove the segment\'s model and effort set on the run.' },
    revert: { type: 'integer', minimum: 1, description: 'update_pipeline: make this revision\'s text the pipeline\'s text again, as a new revision; with script, that script\'s revision\'s code.' },
    inputs: {
      type: 'object',
      description: 'run_pipeline: the run\'s inputs, keyed by the names of the pipeline\'s inputs (read_pipeline lists them).',
    },
    dedupe_key: { type: 'string', description: 'run_pipeline: a run with the same key that is still kept is not started again; you get that run instead.' },
    run: { type: 'string', description: 'read_run / control_run / step_result: the run\'s id (run_pipeline and read_run answer it).' },
    control: {
      type: 'string',
      enum: [...REMOTE_RELAY_PIPELINE_CONTROLS],
      description: 'control_run: pause, resume, cancel or stop the run; retry_step a failed step (step: which, else the one that holds the run); '
        + 'send_back the work to segment; cancel_step a running step (step); retry_item a fanout item\'s failed step, drop_item the item (item); '
        + 'close_case: the pipeline\'s maintainer closes its case on a step (step, outcome, note, recommendation); '
        + 'nudge: the pipeline\'s maintainer sends text to a running step\'s session (step, text); '
        + 'keep_waiting: a stalled step\'s stall card goes and its quiet period starts again (step; the maintainer only on its stall case); '
        + 'set_segment: the model and/or effort the segment\'s later steps in this run start on (segment, model, effort; delete: true goes back to the file\'s); a running step keeps its own. A paired relay needs OAR 0.9.54.',
    },
    step: { type: 'string', description: 'control_run: the step (an id read_run lists). step_result: your step\'s id, as its prompt names it.' },
    segment: { type: 'string', description: 'control_run with send_back: the segment the work goes back to; with set_segment: the segment whose model or effort to set.' },
    item: { type: 'string', description: 'control_run with retry_item or drop_item: the fanout item, its key as read_run lists it (split#3).' },
    controls: { type: 'object', description: 'control_run with pipeline (no run): the switches to set, keyed by the control keys the pipeline declares, each "on" or "off".' },
    outcome: {
      type: 'string',
      enum: [...REMOTE_RELAY_PIPELINE_CASE_OUTCOMES],
      description: 'control_run close_case: fixed (say what you did in note) or give_up (note: why; the owner gets the hold\'s card with it).',
    },
    recommendation: { type: 'string', description: 'control_run close_case with give_up: the option of the hold\'s card you recommend to the owner, as the case prompt lists them.' },
    tags: { type: 'object', description: 'organize_pipelines: new tags, keyed by pipeline key or id, each the pipeline\'s whole new list (e.g. {"demo-sync": ["nightly"]}; [] removes them all).' },
    create_group: { type: 'string', description: 'organize_pipelines: make a group (at the top) with this name.' },
    rename_group: { type: 'string', description: 'organize_pipelines: the group (id or name) to rename to name; only a group an agent made.' },
});

function toText(value) {
  return String(value ?? '').trim();
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// The checks of the pipeline actions' arguments; what a pipeline's text,
// inputs and outputs must hold the relay that keeps it checks.
const PIPELINE_REF_MAX = 200;
const PIPELINE_NOTE_MAX = 2000;
const PIPELINE_DEDUPE_MAX = 500;

function pipelineText(input, key, max = PIPELINE_REF_MAX) {
  const value = input?.[key];
  if (value === undefined || value === null || value === '') return { ok: true };
  if (typeof value !== 'string') return { ok: false, error: `${key} must be a string` };
  const text = value.trim();
  if (text.length > max) return { ok: false, error: `${key} is longer than ${max} characters` };
  return { ok: true, value: text || undefined };
}

// A nudge's text: a string, clipped (not refused) past REMOTE_RELAY_NUDGE_TEXT_MAX.
function nudgeText(input, key) {
  const value = input?.[key];
  if (value === undefined || value === null || value === '') return { ok: true };
  if (typeof value !== 'string') return { ok: false, error: `${key} must be a string` };
  return { ok: true, value: value.trim().slice(0, REMOTE_RELAY_NUDGE_TEXT_MAX) || undefined };
}

function pipelineNumber(input, key, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const value = input?.[key];
  if (value === undefined || value === null || value === '') return { ok: true };
  const number = typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < min || number > max) {
    return { ok: false, error: `${key} must be a whole number from ${min}${max < Number.MAX_SAFE_INTEGER ? ` to ${max}` : ''}` };
  }
  return { ok: true, value: number };
}

function pipelineFlag(input, key) {
  const value = input?.[key];
  return value === true || toText(value).toLowerCase() === 'true';
}

/**
 * The checks of one pipeline action's arguments, put into `args`. `invalid`
 * makes the contract's refusal, `views` are its read views, and `runsPageMax`
 * is the longest page of runs (the contract's list limit). `waitMax`: the
 * longest run_pipeline wait_seconds (the relay's, as send's; unset: no cut).
 */
export function validatePipelineArgs(action, input, args, { invalid, views, runsPageMax, waitMax }) {
  if (action === 'list_pipelines') return { ok: true, action, args };
  // A pipeline's "Agents may run and control" and "Agent edits keep agents may run" are the owner's alone, set on the pipeline's page.
  if (OWNER_SETTING_ACTIONS.includes(action) && Object.keys(isPlainObject(input) ? input : {}).some((key) => OWNER_SETTING_ARGUMENT.test(key))) {
    return invalid(`${action} cannot set whether agents may run a pipeline, or whether agent edits keep that: that is the owner's setting alone, on the pipeline's page. Nothing was changed.`);
  }
  const take = (key, check) => {
    const result = check(input, key);
    if (!result.ok) return result.error;
    if (result.value !== undefined) args[key] = result.value;
    return null;
  };
  const takeAll = (pairs) => pairs.map(([key, check]) => take(key, check)).find(Boolean) || null;
  const object = (key) => {
    const value = input?.[key];
    if (value === undefined || value === null) return null;
    if (!isPlainObject(value)) return `${key} must be a JSON object`;
    args[key] = value;
    return null;
  };
  const done = () => ({ ok: true, action, args });
  let error;

  if (action === 'read_pipeline') {
    error = takeAll([['pipeline', pipelineText], ['script', pipelineText], ['view', pipelineText], ['rev', pipelineNumber], ['before', pipelineNumber]]);
    if (error) return invalid(error);
    if (!args.pipeline) return invalid('read_pipeline needs pipeline (its key or id from list_pipelines)');
    if (args.view !== undefined) {
      args.view = args.view.toLowerCase();
      if (!views.includes(args.view)) return invalid(`view must be one of: ${views.join(', ')}`);
      if (args.view === 'full') delete args.view;
    }
    if (args.rev !== undefined && args.before !== undefined) return invalid('read_pipeline takes rev (one revision) or before (a page of the history), not both');
    return done();
  }

  if (action === 'update_pipeline' && input?.script !== undefined && input?.script !== null && toText(input.script) !== '') {
    return validateScriptWrite(input, args, { invalid, take, takeAll, done });
  }

  if (action === 'update_pipeline') {
    error = takeAll([['pipeline', pipelineText], ['state', pipelineText], ['revert', pipelineNumber], ['version', pipelineNumber]])
      || take('note', (source, key) => pipelineText(source, key, PIPELINE_NOTE_MAX));
    if (error) return invalid(error);
    const text = input?.text;
    if (text !== undefined && text !== null && text !== '') {
      if (typeof text !== 'string') return invalid('text must be a string: the whole pipeline file');
      args.text = text;
    }
    if (pipelineFlag(input, 'create')) args.create = true;
    if (pipelineFlag(input, 'delete')) args.delete = true;
    if (args.state !== undefined) {
      args.state = args.state.toLowerCase();
      if (!REMOTE_RELAY_PIPELINE_STATES.includes(args.state)) return invalid(`state must be one of: ${REMOTE_RELAY_PIPELINE_STATES.join(', ')}`);
    }
    const kinds = [args.create && 'create', args.delete && 'delete', args.revert !== undefined && 'revert'].filter(Boolean);
    if (kinds.length > 1) return invalid(`update_pipeline does one thing per call, not ${kinds.join(' and ')}. Nothing was changed.`);
    if (args.name !== undefined || (input?.name !== undefined && input?.name !== null && toText(input.name) !== '')) {
      return invalid('name goes with script: update_pipeline {pipeline, script, version, name} renames that script. Nothing was changed.');
    }
    if (args.create) {
      if (args.version !== undefined) return invalid('update_pipeline with create takes no version (a new pipeline has none). Nothing was created.');
      if (!args.text && !args.pipeline) return invalid('update_pipeline with create needs text (the pipeline file) or pipeline (the key of an empty draft). Nothing was created.');
      return done();
    }
    if (!args.pipeline) return invalid('update_pipeline needs pipeline (its key or id; with create: true the new pipeline\'s key)');
    if (args.version === undefined) return invalid('update_pipeline needs version (the pipeline\'s version as read_pipeline showed it): a pipeline changed since is not overwritten. Nothing was changed.');
    if (args.delete && (args.text !== undefined || args.state !== undefined)) return invalid('update_pipeline with delete takes no text or state. Nothing was changed.');
    if (args.revert !== undefined && args.text !== undefined) return invalid('update_pipeline with revert takes the text of that revision, not text. Nothing was changed.');
    if (!kinds.length && args.text === undefined && args.state === undefined) {
      return invalid('update_pipeline needs something to do: text, state, delete, revert, or create');
    }
    return done();
  }

  if (action === 'run_pipeline') {
    error = take('pipeline', pipelineText)
      || take('dedupe_key', (source, key) => pipelineText(source, key, PIPELINE_DEDUPE_MAX))
      || object('inputs');
    if (error) return invalid(error);
    if (!args.pipeline) return invalid('run_pipeline needs pipeline (its key or id from list_pipelines)');
    // wait_seconds: 0 (left out) answers at once; more is cut to the relay's longest wait, as for send.
    const wait = input?.wait_seconds;
    if (wait !== undefined && wait !== null && toText(wait) !== '') {
      const number = Number(wait);
      if (!Number.isFinite(number)) return invalid('wait_seconds must be a number of seconds');
      const asked = Math.max(0, Math.trunc(number));
      const seconds = Math.min(asked, Number.isInteger(waitMax) && waitMax >= 0 ? waitMax : asked);
      if (seconds > 0) args.wait_seconds = seconds;
      if (seconds < asked) return { ...done(), waitLimitedFrom: Math.min(asked, Number.MAX_SAFE_INTEGER) };
    }
    return done();
  }

  if (action === 'read_run') {
    error = takeAll([['run', pipelineText], ['pipeline', pipelineText], ['view', pipelineText], ['before', pipelineNumber]])
      || take('limit', (source, key) => pipelineNumber(source, key, { max: runsPageMax }));
    if (error) return invalid(error);
    if (args.run && args.pipeline) return invalid('read_run takes run (one run) or pipeline (its runs, newest first), not both');
    if (!args.run && !args.pipeline) return invalid('read_run needs run (a run id) or pipeline (to list its runs)');
    if (args.view !== undefined) {
      args.view = args.view.toLowerCase();
      if (!views.includes(args.view)) return invalid(`view must be one of: ${views.join(', ')}`);
      if (!args.run) return invalid('view goes with run');
      if (args.view === 'full') delete args.view;
    }
    if (args.run && (args.before !== undefined || args.limit !== undefined)) return invalid('before and limit go with pipeline (a page of its runs)');
    return done();
  }

  if (action === 'control_run') {
    error = takeAll([['run', pipelineText], ['control', pipelineText], ['step', pipelineText], ['segment', pipelineText], ['item', pipelineText], ['pipeline', pipelineText], ['outcome', pipelineText], ['recommendation', pipelineText]])
      || take('note', (source, key) => pipelineText(source, key, PIPELINE_NOTE_MAX))
      || take('text', (source, key) => nudgeText(source, key))
      || object('controls');
    if (error) return invalid(error);
    // The other form: a pipeline's controls (the switches its file declares under controls:), not a run.
    if (args.controls !== undefined || args.pipeline !== undefined) {
      if (['run', 'control', 'step', 'segment', 'item'].some((key) => args[key] !== undefined)) {
        return invalid('control_run takes pipeline with controls (set its switches) or run with control (one run), not both. Nothing was changed.');
      }
      if (!args.pipeline) return invalid('control_run with controls needs pipeline (its key or id from list_pipelines)');
      const entries = Object.entries(args.controls || {});
      if (!entries.length) return invalid('control_run with pipeline needs controls: { <key>: "on" | "off" } (read_pipeline lists its controls)');
      if (entries.length > CONTROL_LIMITS.controls) return invalid(`controls holds at most ${CONTROL_LIMITS.controls} keys`);
      const values = {};
      for (const [key, raw] of entries) {
        const value = switchValue(raw);
        if (!value) return invalid(`controls.${key} must be on or off. Nothing was changed.`);
        values[key] = value;
      }
      args.controls = values;
      return done();
    }
    if (!args.run) return invalid('control_run needs run (a run id)');
    if (!args.control) return invalid(`control_run needs control: one of ${REMOTE_RELAY_PIPELINE_CONTROLS.join(', ')}`);
    args.control = args.control.toLowerCase();
    if (!REMOTE_RELAY_PIPELINE_CONTROLS.includes(args.control)) return invalid(`control must be one of: ${REMOTE_RELAY_PIPELINE_CONTROLS.join(', ')}`);
    if (args.control === 'cancel_step' && !args.step) return invalid('control_run cancel_step needs step (a step id from read_run)');
    if (args.control === 'keep_waiting' && !args.step) return invalid('control_run keep_waiting needs step (the stalled step, an id from read_run)');
    if (args.control === 'send_back' && !args.segment) return invalid('control_run send_back needs segment (the segment to send the work back to)');
    if (args.control === 'set_segment') {
      error = takeAll([['model', pipelineText], ['effort', pipelineText]]);
      if (error) return invalid(error);
      if (pipelineFlag(input, 'delete')) args.delete = true;
      if (!args.segment) return invalid('control_run set_segment needs segment (the segment whose later steps take the model or effort)');
      if (!args.delete && !args.model && !args.effort) return invalid('control_run set_segment needs model, effort or delete: true. Nothing was changed.');
      if (args.delete && (args.model || args.effort)) return invalid('control_run set_segment with delete takes no model or effort. Nothing was changed.');
      if ([args.model, args.effort].some((value) => String(value ?? '').includes('{{'))) return invalid('control_run set_segment takes a literal model or effort, no placeholder. Nothing was changed.');
      if (args.step !== undefined || args.item !== undefined || args.text !== undefined) return invalid('control_run set_segment takes segment, model, effort and delete only');
      return done();
    }
    if (args.segment !== undefined && args.control !== 'send_back') return invalid('segment goes with control send_back or set_segment');
    if (ITEM_CONTROLS.includes(args.control) && !args.item) return invalid(`control_run ${args.control} needs item (an item key such as split#3, as read_run lists it)`);
    if (args.item !== undefined && !ITEM_CONTROLS.includes(args.control)) return invalid('item goes with control retry_item or drop_item');
    if (args.control === 'drop_item' && args.step !== undefined) return invalid('control_run drop_item takes no step: it drops the whole item');
    if (args.control === 'close_case') {
      if (!args.step) return invalid('control_run close_case needs step (the step of your case, as the case prompt names it)');
      args.outcome = toText(args.outcome).toLowerCase();
      if (!REMOTE_RELAY_PIPELINE_CASE_OUTCOMES.includes(args.outcome)) return invalid(`control_run close_case needs outcome: one of ${REMOTE_RELAY_PIPELINE_CASE_OUTCOMES.join(', ')}`);
      if (args.outcome === 'give_up' && !args.note) return invalid('control_run close_case with give_up needs note: why, and what the owner should know');
      if (args.recommendation !== undefined && args.outcome !== 'give_up') return invalid('recommendation goes with outcome give_up');
      return done();
    }
    if (args.control === 'nudge') {
      if (!args.step) return invalid('control_run nudge needs step (the running step, an id from read_run)');
      if (!args.text) return invalid('control_run nudge needs text (what to tell the step\'s session)');
      return done();
    }
    if (args.text !== undefined) return invalid('text goes with control nudge');
    if (['outcome', 'note', 'recommendation'].some((key) => args[key] !== undefined)) return invalid('outcome, note and recommendation go with control close_case');
    return done();
  }

  if (action === 'organize_pipelines') return validateOrganize(input, args, { invalid, take, takeAll, done });

  // step_result
  error = takeAll([['run', pipelineText], ['step', pipelineText], ['status', pipelineText]])
    || take('note', (source, key) => pipelineText(source, key, PIPELINE_NOTE_MAX))
    || object('outputs');
  if (error) return invalid(error);
  if (!args.run || !args.step) return invalid('step_result needs run and step (the ids your step\'s prompt names)');
  args.status = (args.status || 'ok').toLowerCase();
  if (!REMOTE_RELAY_STEP_RESULT_STATUSES.includes(args.status)) return invalid(`status must be one of: ${REMOTE_RELAY_STEP_RESULT_STATUSES.join(', ')}`);
  if (args.status === 'ok' && !args.outputs) return invalid('step_result with status ok needs outputs: a JSON object keyed by your step\'s output port names');
  return done();
}

/**
 * update_pipeline with script: one write of one of the pipeline's own
 * scripts, never the pipeline's text. create:true with text (or none: an
 * empty script) makes it; else version (the script's, as read_pipeline
 * {pipeline, script} showed it) and exactly one of text (its whole code),
 * name (a new name), revert (a revision of the script) or delete.
 */
function validateScriptWrite(input, args, { invalid, take, takeAll, done }) {
  const error = takeAll([['pipeline', pipelineText], ['script', pipelineText], ['name', pipelineText], ['revert', pipelineNumber], ['version', pipelineNumber]])
    || take('note', (source, key) => pipelineText(source, key, PIPELINE_NOTE_MAX));
  if (error) return invalid(error);
  const text = input?.text;
  if (text !== undefined && text !== null && text !== '') {
    if (typeof text !== 'string') return invalid('text must be a string: the whole code of the script');
    args.text = text;
  }
  if (pipelineFlag(input, 'create')) args.create = true;
  if (pipelineFlag(input, 'delete')) args.delete = true;
  if (!args.pipeline) return invalid('update_pipeline with script needs pipeline (its key or id). Nothing was changed.');
  if (input?.state !== undefined && input?.state !== null && toText(input.state) !== '') {
    return invalid('update_pipeline with script writes that script only and takes no state; change the state in a call without script. Nothing was changed.');
  }
  if (args.create) {
    if (args.version !== undefined) return invalid('update_pipeline with script and create takes no version (a new script has none). Nothing was created.');
    if (args.name !== undefined || args.revert !== undefined || args.delete) return invalid('update_pipeline with script and create takes text (its code) and note only; script is the new script\'s name. Nothing was created.');
    return done();
  }
  if (args.version === undefined) return invalid('update_pipeline with script needs version (the script\'s version as read_pipeline {pipeline, script} showed it): a script changed since is not overwritten. Nothing was changed.');
  const kinds = [args.text !== undefined && 'text', args.name !== undefined && 'name', args.revert !== undefined && 'revert', args.delete && 'delete'].filter(Boolean);
  if (kinds.length > 1) return invalid(`update_pipeline with script does one thing per call, not ${kinds.join(' and ')}. Nothing was changed.`);
  if (!kinds.length) return invalid('update_pipeline with script needs something to do: text (its whole code), name, revert, delete, or create. Nothing was changed.');
  return done();
}

/**
 * organize_pipelines: tags ({ pipeline: [tags] }), pipeline with group (a
 * move; group "none": out of its group), create_group, rename_group with name.
 * The relay checks the tags, the groups and the owner's switch.
 */
function validateOrganize(input, args, { invalid, take, takeAll, done }) {
  const owners = Object.entries(isPlainObject(input) ? input : {}).filter(([key, value]) => OWNER_ORGANIZER_ARGUMENT.test(key) && ![undefined, null, '', false].includes(value)).map(([key]) => key);
  if (owners.length) return invalid(`organize_pipelines sets tags and groups only; ${owners.join(', ')} stays the owner's, in the Pipelines view. Nothing was changed.`);
  const error = takeAll([['pipeline', pipelineText], ['group', pipelineText], ['create_group', pipelineText], ['rename_group', pipelineText], ['name', pipelineText]]);
  if (error) return invalid(error);
  const tags = input?.tags;
  if (tags !== undefined && tags !== null) {
    if (!isPlainObject(tags) || !Object.values(tags).every((list) => Array.isArray(list) && list.every((tag) => typeof tag === 'string'))) {
      return invalid('tags must be a JSON object of lists of strings: { "<pipeline key or id>": ["tag", ...] }. Nothing was changed.');
    }
    if (Object.keys(tags).length) args.tags = tags;
  }
  if (!args.pipeline !== !args.group) return invalid('organize_pipelines moves a pipeline with both pipeline and group (a group id or name, or "none"). Nothing was changed.');
  if (!args.rename_group !== !args.name) return invalid('organize_pipelines renames a group with both rename_group (the group) and name (its new name). Nothing was changed.');
  if (!args.tags && !args.pipeline && !args.create_group && !args.rename_group) {
    return invalid('organize_pipelines needs something to do: tags, pipeline with group, create_group, or rename_group with name');
  }
  return done();
}
