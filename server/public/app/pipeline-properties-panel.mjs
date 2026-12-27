// The pipeline editor's properties panel: the fields of the pipeline's own
// header, or of one segment, built from the property table the server
// sends (GET /api/pipelines/schema, shared/pipeline-properties.mjs). The
// panel never changes the model it is given; every edit goes out through
// onChange(path, value) (value undefined = remove the property), and the
// caller renders the panel again from the changed model.
//
// A value of the wrong kind (a text where a map belongs, ...) is shown as
// JSON so it can be fixed here instead of breaking the panel. Problems of
// the check are shown under the field whose path is the longest prefix of
// the problem's path, else at the panel's top.
//
// An executor's provider, model and effort are picked from lists, the ones
// New Chat offers (provider-model-picker.mjs), when the caller passes
// `picker` (New Chat's source: { catalog, settings }); its mode from the
// schema's executorModes. Without them these stay text boxes.
//
// DOM-built with textContent only. The browser cannot import shared/, so
// the table comes in as `schema` and the model helpers from
// pipeline-model-edit.mjs.

import { fieldHelp, segmentHelp } from './pipeline-help.mjs';
import { automaticLabel, SCRIPT_PROGRAM_LABELS, SCRIPT_PROGRAMS } from './pipeline-script-editor.mjs';
import { fillPickerSelect, pipelineExecutorChoices, pipelineExecutorWithProvider, wordChoices } from './provider-model-picker.mjs';
import {
  INPUTS_NODE,
  PORT_NAME_RE,
  controlKeyProblem,
  getAt,
  hasPermanentExecutor,
  pipelineInputPorts,
  portTypeText,
  readInput,
  segmentInputPorts,
  segmentKeyProblem,
  segmentOutputPorts,
} from './pipeline-model-edit.mjs';
import { MODEL_BRIDGE_KINDS } from './model-bridge-kinds.mjs';

// The same shape as REFERENCE_RE of shared/pipeline-ports.mjs: such a text is always a reference.
const REFERENCE_RE = /^([A-Za-z0-9][A-Za-z0-9_-]*)\.([A-Za-z_][A-Za-z0-9_-]*)$/;
const VALUE_SOURCE = '=value';
// The providers whose sessions apply an auto-compact window: the twin of
// PIPELINE_WINDOW_PROVIDERS of server/services/pipeline-executors.mjs, which
// the browser cannot import (pipeline-properties-panel.test.mjs compares).
export const PIPELINE_WINDOW_PROVIDERS = Object.freeze(['claude', 'claude-api', 'deepseek', ...MODEL_BRIDGE_KINDS]);

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
let nextId = 0;

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** `timeout_minutes` → "Timeout minutes". */
function humanize(key) {
  const text = String(key).replace(/[_-]+/g, ' ').trim();
  return text ? text[0].toUpperCase() + text.slice(1) : String(key);
}

function numberText(spec) {
  const base = spec.integer ? 'a whole number' : 'a number';
  const { minimum: min, maximum: max } = spec;
  if (min !== undefined && max !== undefined) return min === max ? `${min}` : `${base} from ${min} to ${max}`;
  if (min !== undefined) return `${base}, ${min} or more`;
  if (max !== undefined) return `${base}, at most ${max}`;
  return base;
}

function regexOf(pattern) {
  try {
    return new RegExp(pattern, 'u');
  } catch {
    return null;
  }
}

function hintOf(spec) {
  const out = [];
  if (spec.required) out.push('required');
  if (spec.default !== undefined) out.push(`default ${JSON.stringify(spec.default)}`);
  switch (spec.kind) {
    case 'number':
      out.push(numberText(spec));
      break;
    case 'text':
      if (spec.minLength === 1) out.push('not empty');
      else if (spec.minLength > 1) out.push(`at least ${spec.minLength} characters`);
      if (spec.maxLength !== undefined) out.push(`at most ${spec.maxLength} characters`);
      if (spec.pattern !== undefined) out.push(`must match ${spec.pattern}`);
      break;
    case 'list':
      if (['text', 'choice'].includes(spec.items?.kind)) out.push('one per line');
      if (spec.items?.kind === 'choice') out.push(`each one of ${(spec.items.values || []).join(', ')}`);
      if (spec.minItems !== undefined) out.push(`at least ${spec.minItems} ${spec.minItems === 1 ? 'entry' : 'entries'}`);
      if (spec.unique) out.push('no repeats');
      break;
    case 'argv':
      out.push('one argument per line, the command first');
      break;
    case 'any':
    case 'schemas':
      out.push('JSON');
      break;
    default:
      break;
  }
  if (spec.placeholders) out.push('placeholders allowed');
  return out.join('; ');
}

const isTextList = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');

/** Whether the panel's own control for `spec` can show `value`; else it is shown as JSON. */
function fits(spec, value) {
  if (value === undefined) return true;
  switch (spec.kind) {
    case 'text':
    case 'longtext':
    case 'segment':
    case 'control':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'choice':
      // executor.tools mixes booleans and a word.
      return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
    case 'list':
      return ['text', 'choice'].includes(spec.items?.kind) ? isTextList(value) : true;
    case 'argv':
      return isTextList(value);
    case 'map':
    case 'wiring':
      return isMap(value);
    case 'ports':
      return Array.isArray(value);
    default:
      return true;
  }
}

function messageSlot(doc) {
  const node = el(doc, 'p', 'pipeline-props-message');
  node.hidden = true;
  const say = (text) => {
    node.textContent = text || '';
    node.hidden = !text;
  };
  return { node, say };
}

function addButton(ctx, parent, label, className, onClick) {
  if (ctx.readOnly) return null;
  const button = el(ctx.doc, 'button', `pipeline-props-button${className ? ` ${className}` : ''}`, label);
  button.type = 'button';
  button.addEventListener('click', onClick);
  parent.append(button);
  return button;
}

function mini(doc, text, control) {
  const label = el(doc, 'label', 'pipeline-props-mini');
  label.append(el(doc, 'span', 'pipeline-props-mini-text', text), control);
  return label;
}

function problemBox(ctx, path) {
  const box = el(ctx.doc, 'div', 'pipeline-props-problems');
  ctx.slots.push({ path, node: box });
  return box;
}

// ─── Single controls ─────────────────────────────────────────────────────────

/**
 * A select over `entries` ([{ label, value }]); the current value is added
 * when it is not among them. onPick gets the picked entry's value.
 */
function selectControl(doc, entries, current, onPick) {
  const keyOf = (value) => (value === undefined ? '' : typeof value === 'string' && value !== '' ? value : JSON.stringify(value));
  const list = [...entries];
  if (current !== undefined && !list.some((entry) => keyOf(entry.value) === keyOf(current))) {
    list.push({ label: `${typeof current === 'string' ? current : JSON.stringify(current)} (unknown)`, value: current });
  }
  const select = el(doc, 'select', 'pipeline-props-select');
  for (const entry of list) {
    const option = el(doc, 'option', '', entry.label);
    option.value = keyOf(entry.value);
    select.append(option);
  }
  select.value = keyOf(current);
  select.addEventListener('change', () => {
    const entry = list.find((item) => keyOf(item.value) === select.value);
    onPick(entry ? entry.value : undefined);
  });
  return select;
}

function jsonControl(doc, value, { commit, say }) {
  const area = el(doc, 'textarea', 'pipeline-props-json');
  area.rows = 4;
  area.spellcheck = false;
  area.value = value === undefined ? '' : JSON.stringify(value, null, 2);
  area.addEventListener('change', () => {
    const text = area.value.trim();
    if (!text) return commit(undefined);
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return say(`Not valid JSON: ${error?.message || error}`);
    }
    return commit(parsed);
  });
  return area;
}

function textProblem(spec, value) {
  if (spec.minLength !== undefined && [...value.trim()].length < spec.minLength) {
    return spec.minLength === 1 ? 'Must not be empty.' : `At least ${spec.minLength} characters.`;
  }
  if (spec.maxLength !== undefined && [...value].length > spec.maxLength) return `At most ${spec.maxLength} characters.`;
  if (spec.plainLine && value.includes('{{')) return 'Plain text only: no {{...}} placeholders.';
  const pattern = spec.pattern === undefined ? null : regexOf(spec.pattern);
  if (pattern && !pattern.test(value)) return `Must match ${spec.pattern}.`;
  return '';
}

function segmentChoices(ctx, spec) {
  const keys = isMap(ctx.model?.segments) ? Object.keys(ctx.model.segments) : [];
  return [
    { label: '(not set)', value: undefined },
    ...keys.map((key) => ({ label: key, value: key })),
    ...(spec.also || []).filter((word) => !keys.includes(word)).map((word) => ({ label: word, value: word })),
  ];
}

/** A wait_control gate's control: one of the switches the header declares. */
function controlChoices(ctx) {
  const keys = isMap(ctx.model?.controls) ? Object.keys(ctx.model.controls) : [];
  return [{ label: '(not set)', value: undefined }, ...keys.map((key) => ({ label: key, value: key }))];
}

/** The control of one value of `spec`; commit(value) when it changes, say(text) for a value that is not taken. */
function buildControl(ctx, spec, value, { commit, say }) {
  const { doc } = ctx;
  if (!fits(spec, value)) return jsonControl(doc, value, { commit, say });
  switch (spec.kind) {
    case 'longtext': {
      const area = el(doc, 'textarea', 'pipeline-props-text');
      area.rows = 6;
      area.value = value ?? '';
      area.addEventListener('change', () => commit(area.value === '' ? undefined : area.value));
      return area;
    }
    case 'text': {
      const input = el(doc, 'input', 'pipeline-props-input');
      input.type = 'text';
      input.value = value ?? '';
      if (spec.maxLength !== undefined) input.maxLength = spec.maxLength;
      input.addEventListener('change', () => {
        const text = input.value;
        if (text === '') return commit(undefined);
        const problem = textProblem(spec, text);
        return problem ? say(problem) : commit(text);
      });
      return input;
    }
    case 'number': {
      const input = el(doc, 'input', 'pipeline-props-input');
      input.type = 'number';
      if (spec.integer) input.step = '1';
      if (spec.minimum !== undefined) input.min = String(spec.minimum);
      if (spec.maximum !== undefined) input.max = String(spec.maximum);
      input.value = value === undefined ? '' : String(value);
      input.addEventListener('change', () => {
        const text = String(input.value).trim();
        if (text === '') return commit(undefined);
        const number = Number(text);
        if (!Number.isFinite(number)) return say(`Must be ${numberText(spec)}.`);
        if (spec.integer && !Number.isInteger(number)) return say(`Must be ${numberText(spec)}.`);
        if ((spec.minimum !== undefined && number < spec.minimum) || (spec.maximum !== undefined && number > spec.maximum)) {
          return say(`Must be ${numberText(spec)}.`);
        }
        return commit(number);
      });
      return input;
    }
    case 'boolean':
      return selectControl(doc, [
        { label: '(not set)', value: undefined },
        { label: 'yes', value: true },
        { label: 'no', value: false },
      ], value, commit);
    case 'choice':
      return selectControl(doc, [
        { label: '(not set)', value: undefined },
        ...(spec.values || []).map((choice) => ({ label: String(choice), value: choice })),
      ], value, commit);
    case 'segment':
      return selectControl(doc, segmentChoices(ctx, spec), value, commit);
    case 'control':
      return selectControl(doc, controlChoices(ctx), value, commit);
    case 'list': {
      const items = spec.items || {};
      if (!['text', 'choice'].includes(items.kind)) return jsonControl(doc, value, { commit, say });
      const area = el(doc, 'textarea', 'pipeline-props-lines');
      area.rows = 3;
      area.value = (value || []).join('\n');
      area.addEventListener('change', () => {
        const entries = area.value.split('\n').map((line) => line.trim()).filter(Boolean);
        if (!entries.length) return commit(undefined);
        for (const entry of entries) {
          if (items.kind === 'choice' && !(items.values || []).includes(entry)) return say(`${entry} is not one of ${(items.values || []).join(', ')}.`);
          if (items.kind === 'text') {
            const problem = textProblem(items, entry);
            if (problem) return say(`${entry}: ${problem}`);
          }
        }
        if (spec.minItems !== undefined && entries.length < spec.minItems) return say(`At least ${spec.minItems} ${spec.minItems === 1 ? 'entry' : 'entries'}.`);
        if (spec.unique) {
          const twice = entries.find((entry, index) => entries.indexOf(entry) !== index);
          if (twice !== undefined) return say(`${twice} is listed twice.`);
        }
        return commit(entries);
      });
      return area;
    }
    case 'argv': {
      const area = el(doc, 'textarea', 'pipeline-props-lines');
      area.rows = 3;
      area.spellcheck = false;
      area.value = (value || []).join('\n');
      area.addEventListener('change', () => {
        const lines = area.value.split('\n').map((line) => line.replace(/\r$/, ''));
        while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
        if (!lines.length) return commit(undefined);
        if (!lines[0].trim()) return say('The first line must be the command.');
        return commit(lines);
      });
      return area;
    }
    default:
      return jsonControl(doc, value, { commit, say });
  }
}

// ─── Fields ──────────────────────────────────────────────────────────────────

const named = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * What a field says besides its hint, { note, off } (off: its control is
 * disabled), or null. An executor's auto_compact_window is off under a
 * named provider that does not apply it, the segment's provider else the
 * pipeline's (none named: the session's provider decides). A
 * permanent executor makes `parallel` moot.
 */
function fieldNote(ctx, { scope, key, parent }) {
  if (scope === 'executor' && key === 'auto_compact_window') {
    const provider = named(parent?.provider) || named(ctx.model?.executor?.provider);
    return provider && !PIPELINE_WINDOW_PROVIDERS.includes(provider) ? { note: 'not supported by this provider', off: true } : null;
  }
  if (scope === 'run' && key === 'parallel' && hasPermanentExecutor(ctx.model)) {
    return { note: 'Runs one at a time: an executor here is one permanent session.', off: false };
  }
  return null;
}

const PICKED_EXECUTOR_KEYS = Object.freeze(['provider', 'model', 'effort']);
const isLocalRelayWord = (value) => ['this', 'self'].includes(named(value).replace(/^@/, '').toLowerCase() || 'this');

/**
 * The executor map a field of scope executor sits in and what it inherits:
 * a segment's executor inherits the pipeline's, key by key.
 */
function executorContext(ctx, path, parent) {
  const own = isMap(parent) ? parent : {};
  const segmentLevel = path.length === 4 && path[0] === 'segments' && path[2] === 'executor';
  const top = segmentLevel && isMap(ctx.model?.executor) ? ctx.model.executor : {};
  return { own, inherited: top, relay: named(own.relay) || named(top.relay) };
}

/**
 * The list of an executor field that is picked, { entries, note }, or null
 * (the field keeps its own control). Entries start with (not set); a value
 * the list lacks stays, marked (provider-model-picker.mjs).
 */
function pickerList(ctx, { scope, key, path, parent, value }) {
  if (scope !== 'executor') return null;
  if (key === 'mode') {
    const modes = ctx.schema.executorModes;
    return Array.isArray(modes) && modes.length ? { entries: wordChoices(modes, value), note: '' } : null;
  }
  if (!PICKED_EXECUTOR_KEYS.includes(key) || !isMap(ctx.picker)) return null;
  const { own, inherited, relay } = executorContext(ctx, path, parent);
  const lists = pipelineExecutorChoices(ctx.picker, {
    value: { provider: own.provider, model: own.model, effort: own.effort },
    inherited: { provider: inherited.provider, model: inherited.model },
  });
  const notes = [lists[key].note];
  if (relay && !isLocalRelayWord(relay)) {
    notes.push(`The list is this relay's; relay ${relay} may offer others.`);
  }
  // A provider picked here takes the model and effort along: one edit of
  // the executor map that also clears what the new provider does not list.
  const pick = key === 'provider'
    ? (next) => ctx.change(path.slice(0, -1), pipelineExecutorWithProvider(ctx.picker, {
      value: own, inherited: { provider: inherited.provider, model: inherited.model },
    }, next))
    : null;
  return { entries: lists[key].entries, note: notes.filter(Boolean).join(' '), pick };
}

/** One property: label, control, hint, message and problems. */
function renderField(ctx, { scope, key, spec, path, parent = null, fixed = [], unknown = false }) {
  const { doc } = ctx;
  const value = getAt(ctx.model, path);
  const asJson = !fits(spec, value);
  const nested = !asJson && spec.kind === 'map' && typeof spec.scope === 'string';
  const picked = !asJson && !unknown && !nested ? pickerList(ctx, { scope, key, path, parent, value }) : null;
  const field = el(doc, nested ? 'fieldset' : 'div', 'pipeline-props-field');
  field.dataset.path = JSON.stringify(path);
  field.dataset.labelKey = `pipelines.property.${scope}.${key}`;
  field.dataset.kind = asJson ? 'json' : String(spec.kind);
  const head = el(doc, nested ? 'legend' : 'label', 'pipeline-props-label', humanize(key));
  if (unknown) head.append(el(doc, 'span', 'pipeline-props-unknown', ' (unknown)'));
  field.append(head);
  const help = unknown ? '' : fieldHelp(scope, key);
  if (help) field.append(el(doc, 'p', 'pipeline-props-help', help));

  const { node: message, say } = messageSlot(doc);
  const commit = (next) => {
    if (next === undefined && spec.required) return say('Required.');
    say('');
    return ctx.change(path, next);
  };

  if (nested) {
    renderScope(ctx, field, { scope: spec.scope, holder: isMap(value) ? value : {}, path });
  } else if (asJson) {
    const control = jsonControl(doc, value, { commit, say });
    control.id = `pipeline-props-${(nextId += 1)}`;
    head.htmlFor = control.id;
    field.append(control);
  } else if (spec.kind === 'map' && spec.values?.scope === 'control') {
    field.append(renderControls(ctx, { spec, path, value, say }));
  } else if (spec.kind === 'map') {
    field.append(renderMapRows(ctx, { spec, path, value, parent, say }));
  } else if (spec.kind === 'ports') {
    field.append(renderPorts(ctx, { path, value, fixed }));
  } else if (spec.kind === 'wiring') {
    field.append(renderWiring(ctx, { path, value }));
  } else if (picked) {
    const select = el(doc, 'select', 'pipeline-props-select pipeline-props-picker');
    const valueOf = fillPickerSelect(select, picked.entries, value);
    select.addEventListener('change', () => {
      const next = valueOf(select.value);
      if (!picked.pick) return commit(next);
      say('');
      return picked.pick(next);
    });
    select.id = `pipeline-props-${(nextId += 1)}`;
    head.htmlFor = select.id;
    field.dataset.picker = key;
    field.append(select);
  } else {
    const control = buildControl(ctx, spec, value, { commit, say });
    control.id = `pipeline-props-${(nextId += 1)}`;
    head.htmlFor = control.id;
    field.append(control);
  }

  if (picked?.note) field.append(el(doc, 'p', 'pipeline-props-note pipeline-props-picker-note', picked.note));
  // A picked field's list says what it takes; the text hint ("not empty") would only confuse.
  const hint = asJson && spec.kind !== 'any' && spec.kind !== 'schemas'
    ? `JSON: the value is not of the kind this property takes (${spec.kind})`
    : (picked ? '' : hintOf(spec));
  if (hint) field.append(el(doc, 'p', 'pipeline-props-hint', hint));
  const note = fieldNote(ctx, { scope, key, parent });
  if (note) field.append(el(doc, 'p', 'pipeline-props-note', note.note));
  if (note?.off) for (const control of field.querySelectorAll('input, select, textarea')) control.disabled = true;
  field.append(message, problemBox(ctx, path));
  return field;
}

/** The properties of `scope` in a map at `path`, then any keys the table does not know. */
function renderScope(ctx, container, { scope, holder, path }) {
  const properties = ctx.schema.scopes?.[scope]?.properties || {};
  for (const [key, spec] of Object.entries(properties)) {
    container.append(renderField(ctx, { scope, key, spec, path: [...path, key], parent: holder }));
  }
  renderUnknown(ctx, container, { scope, holder, path, known: Object.keys(properties) });
}

function renderUnknown(ctx, container, { scope, holder, path, known }) {
  for (const key of Object.keys(isMap(holder) ? holder : {})) {
    if (known.includes(key)) continue;
    container.append(renderField(ctx, { scope, key, spec: { kind: 'any' }, path: [...path, key], unknown: true }));
  }
}

// ─── Maps of values (on:, headers) ──────────────────────────────────────────

function renderMapRows(ctx, { spec, path, value, parent, say }) {
  const { doc } = ctx;
  const box = el(doc, 'div', 'pipeline-props-rows');
  const map = isMap(value) ? value : {};
  const valueSpec = isMap(spec.values) ? spec.values : { kind: 'any' };
  const allowed = spec.keysFrom
    ? (Array.isArray(parent?.[spec.keysFrom]) ? parent[spec.keysFrom].filter((entry) => typeof entry === 'string') : [])
    : null;
  const keys = allowed ? [...allowed, ...Object.keys(map).filter((key) => !allowed.includes(key))] : Object.keys(map);

  for (const key of keys) {
    const rowPath = [...path, key];
    const row = el(doc, 'div', 'pipeline-props-row');
    row.dataset.path = JSON.stringify(rowPath);
    const stray = allowed && !allowed.includes(key);
    const name = el(doc, 'span', 'pipeline-props-row-key', key);
    if (stray) name.append(el(doc, 'span', 'pipeline-props-unknown', ` (not among its ${spec.keysFrom})`));
    const { node: message, say: sayRow } = messageSlot(doc);
    const control = buildControl(ctx, valueSpec, map[key], {
      commit: (next) => {
        sayRow('');
        ctx.change(rowPath, next);
      },
      say: sayRow,
    });
    row.append(name, control);
    if ((!allowed || stray) && Object.hasOwn(map, key)) {
      addButton(ctx, row, 'Remove', 'pipeline-props-remove', () => ctx.change(rowPath, undefined));
    }
    row.append(message, problemBox(ctx, rowPath));
    box.append(row);
  }

  if (allowed && !allowed.length) {
    box.append(el(doc, 'p', 'pipeline-props-note', `Give it ${spec.keysFrom} first; each gets a row here.`));
  }
  if (!allowed && !ctx.readOnly) {
    const row = el(doc, 'div', 'pipeline-props-row pipeline-props-add');
    const keyInput = el(doc, 'input', 'pipeline-props-input pipeline-props-add-key');
    keyInput.type = 'text';
    keyInput.placeholder = 'key';
    let pending;
    const control = buildControl(ctx, valueSpec, undefined, {
      commit: (next) => {
        pending = next;
        say('');
      },
      say,
    });
    row.append(mini(doc, 'Key', keyInput), mini(doc, 'Value', control));
    addButton(ctx, row, 'Add', 'pipeline-props-add-button', () => {
      const key = keyInput.value.trim();
      if (!key) return say('Name the key first.');
      if (Object.hasOwn(map, key)) return say(`${key} is there already.`);
      if (pending === undefined) return say('Give it a value first.');
      say('');
      return ctx.change([...path, key], pending);
    });
    box.append(row);
  }
  return box;
}

// ─── Controls (the header's switches) ───────────────────────────────────────

/**
 * One box per control: its key (a new key renames it in the whole file,
 * onRenameControl), the control scope's fields (type, title, default) and
 * Remove (onRemoveControl: its wires and gates go too); then a row to add one by key and title.
 */
function renderControls(ctx, { spec, path, value, say }) {
  const { doc } = ctx;
  const box = el(doc, 'div', 'pipeline-props-rows pipeline-props-controls');
  const map = isMap(value) ? value : {};
  for (const [key, control] of Object.entries(map)) {
    const rowPath = [...path, key];
    const row = el(doc, 'fieldset', 'pipeline-props-field pipeline-props-control');
    row.dataset.path = JSON.stringify(rowPath);
    row.append(el(doc, 'legend', 'pipeline-props-label', key));
    const { node: message, say: sayRow } = messageSlot(doc);
    const keyInput = el(doc, 'input', 'pipeline-props-input pipeline-props-control-key');
    keyInput.type = 'text';
    keyInput.value = key;
    keyInput.addEventListener('change', () => {
      const next = keyInput.value.trim();
      if (next === key) return sayRow('');
      const problem = controlKeyProblem(ctx.model, key, next);
      if (problem) return sayRow(problem);
      sayRow('');
      return ctx.renameControl(key, next);
    });
    row.append(mini(doc, 'Key', keyInput));
    if (isMap(control)) renderScope(ctx, row, { scope: 'control', holder: control, path: rowPath });
    else row.append(renderField(ctx, { scope: 'control', key, spec: { kind: 'any' }, path: rowPath, unknown: true }));
    addButton(ctx, row, 'Remove', 'pipeline-props-remove', () => ctx.removeControl(key));
    row.append(message, problemBox(ctx, rowPath));
    box.append(row);
  }
  const room = !Number.isFinite(spec.maxKeys) || Object.keys(map).length < spec.maxKeys;
  if (!ctx.readOnly && room) {
    const row = el(doc, 'div', 'pipeline-props-row pipeline-props-add');
    const keyInput = el(doc, 'input', 'pipeline-props-input pipeline-props-add-key');
    keyInput.type = 'text';
    keyInput.placeholder = 'key, e.g. maintenance-window';
    const titleInput = el(doc, 'input', 'pipeline-props-input pipeline-props-add-title');
    titleInput.type = 'text';
    titleInput.placeholder = 'Title, e.g. Maintenance window';
    row.append(mini(doc, 'Key', keyInput), mini(doc, 'Title', titleInput));
    addButton(ctx, row, 'Add switch', 'pipeline-props-add-button', () => {
      const key = keyInput.value.trim();
      if (!key) return say('Name the key first.');
      const problem = controlKeyProblem(ctx.model, '', key);
      if (problem) return say(problem);
      say('');
      const title = titleInput.value.trim();
      return ctx.change([...path, key], { type: 'switch', ...(title ? { title } : {}), default: 'off' });
    });
    box.append(row);
  }
  return box;
}

// ─── Ports (pipeline inputs, segment outputs) ───────────────────────────────

function freePortName(list) {
  const taken = list.filter(isMap).map((port) => port.name);
  if (!taken.includes('port')) return 'port';
  for (let n = 2; ; n += 1) {
    if (!taken.includes(`port${n}`)) return `port${n}`;
  }
}

function renderPorts(ctx, { path, value, fixed }) {
  const { doc } = ctx;
  const box = el(doc, 'div', 'pipeline-props-ports');
  const list = Array.isArray(value) ? value : [];
  const types = Array.isArray(ctx.schema.portTypes) ? ctx.schema.portTypes : [];

  if (fixed.length) {
    const ul = el(doc, 'ul', 'pipeline-props-fixed');
    for (const port of fixed) {
      const type = portTypeText(port);
      ul.append(el(doc, 'li', 'pipeline-props-fixed-port', `${port.name}${type ? ` (${type})` : ''}: always there`));
    }
    box.append(ul);
  }

  list.forEach((port, index) => {
    const rowPath = [...path, index];
    const row = el(doc, 'div', 'pipeline-props-port');
    row.dataset.path = JSON.stringify(rowPath);
    const { node: message, say } = messageSlot(doc);
    const commitPort = (next) => {
      say('');
      ctx.change(rowPath, next);
    };
    if (!isMap(port)) {
      row.append(jsonControl(doc, port, { commit: commitPort, say }));
    } else {
      const withKey = (key, next) => {
        const out = { ...port };
        if (next === undefined) delete out[key];
        else out[key] = next;
        return out;
      };

      const name = el(doc, 'input', 'pipeline-props-input pipeline-props-port-name');
      name.type = 'text';
      name.value = typeof port.name === 'string' ? port.name : '';
      name.addEventListener('change', () => {
        const text = name.value.trim();
        if (!PORT_NAME_RE.test(text)) return say('A port name: letters, digits, _ and -, starting with a letter or _.');
        if (list.some((other, at) => at !== index && isMap(other) && other.name === text)) return say(`A port is named ${text} already.`);
        return commitPort(withKey('name', text));
      });

      const type = selectControl(doc, [
        ...(port.type === undefined ? [{ label: '(no type)', value: undefined }] : []),
        ...types.map((entry) => ({ label: entry, value: entry })),
      ], port.type, (next) => commitPort(withKey('type', next)));
      type.classList.add('pipeline-props-port-type');

      const required = selectControl(doc, [
        { label: '(not set)', value: undefined },
        { label: 'yes', value: true },
        { label: 'no', value: false },
      ], typeof port.required === 'boolean' ? port.required : undefined, (next) => commitPort(withKey('required', next)));
      required.classList.add('pipeline-props-port-required');

      const fallback = el(doc, 'input', 'pipeline-props-input pipeline-props-port-default');
      fallback.type = 'text';
      fallback.spellcheck = false;
      fallback.value = port.default === undefined ? '' : JSON.stringify(port.default);
      fallback.addEventListener('change', () => {
        const text = fallback.value.trim();
        if (!text) return commitPort(withKey('default', undefined));
        try {
          return commitPort(withKey('default', JSON.parse(text)));
        } catch (error) {
          return say(`Default: not valid JSON: ${error?.message || error}`);
        }
      });

      const description = el(doc, 'input', 'pipeline-props-input pipeline-props-port-description');
      description.type = 'text';
      description.value = typeof port.description === 'string' ? port.description : (port.description === undefined ? '' : JSON.stringify(port.description));
      description.addEventListener('change', () => commitPort(withKey('description', description.value.trim() ? description.value : undefined)));

      const constraints = jsonControl(doc, port.constraints, {
        commit: (next) => {
          if (next !== undefined && !isMap(next)) return say('Constraints are a map: { "name": value }.');
          return commitPort(withKey('constraints', next));
        },
        say,
      });
      constraints.classList.add('pipeline-props-port-constraints');
      const names = Object.keys(ctx.schema.portConstraints?.[port.type] || {});
      const constraintsHint = el(doc, 'span', 'pipeline-props-hint', names.length
        ? `For ${port.type}: ${names.join(', ')}`
        : (port.type ? `No constraints for ${port.type}` : 'Pick a type first'));

      const constraintsBox = mini(doc, 'Constraints', constraints);
      constraintsBox.append(constraintsHint);
      row.append(
        mini(doc, 'Name', name),
        mini(doc, 'Type', type),
        mini(doc, 'Required', required),
        mini(doc, 'Default (JSON)', fallback),
        mini(doc, 'Description', description),
        constraintsBox,
      );
    }
    addButton(ctx, row, 'Remove', 'pipeline-props-remove', () => {
      const rest = list.filter((_, at) => at !== index);
      ctx.change(path, rest.length ? rest : undefined);
    });
    row.append(message, problemBox(ctx, rowPath));
    box.append(row);
  });

  if (!list.length && !fixed.length) box.append(el(doc, 'p', 'pipeline-props-note', 'No ports.'));
  addButton(ctx, box, 'Add port', 'pipeline-props-add-port', () => {
    ctx.change(path, [...list, { name: freePortName(list), type: 'text' }]);
  });
  return box;
}

// ─── Wiring (a segment's inputs) ─────────────────────────────────────────────

// A literal in the short form, unless it would read as a reference or the long form.
const shortLiteral = (value) => (isMap(value) || (typeof value === 'string' && REFERENCE_RE.test(value)) ? { value } : value);

/** An `inputs` entry with a new source: { kind: 'none' | 'ref' | 'literal', ref, value }. */
function withSource(raw, next) {
  if (isMap(raw)) {
    const { from: _from, value: _value, ...facts } = raw;
    if (next.kind === 'ref') return { ...facts, from: next.ref };
    if (next.kind === 'literal') return { ...facts, value: next.value };
    return Object.keys(facts).length ? facts : undefined;
  }
  if (next.kind === 'ref') return next.ref;
  if (next.kind === 'literal') return shortLiteral(next.value);
  return undefined;
}

/** An `inputs` entry with a new type; untyped and with nothing but its source, it goes back to the short form. */
function withType(raw, type) {
  if (!isMap(raw)) {
    if (type === undefined) return raw;
    const { source } = readInput(raw);
    return source.kind === 'literal' ? { value: raw, type } : { from: raw, type };
  }
  const next = { ...raw };
  if (type === undefined) delete next.type;
  else next.type = type;
  const keys = Object.keys(next);
  if (keys.length === 1 && keys[0] === 'from' && typeof next.from === 'string') return next.from;
  if (keys.length === 1 && keys[0] === 'value' && shortLiteral(next.value) === next.value) return next.value;
  return keys.length ? next : undefined;
}

function renderWiring(ctx, { path, value }) {
  const { doc, model, schema } = ctx;
  const box = el(doc, 'div', 'pipeline-props-wiring');
  const inputs = isMap(value) ? value : {};
  const own = path[1];
  const segments = isMap(model.segments) ? model.segments : {};
  const types = Array.isArray(schema.portTypes) ? schema.portTypes : [];
  const typed = (port) => {
    const text = portTypeText(port);
    return text ? ` (${text})` : '';
  };
  const sources = [
    { label: '(no source)', value: '' },
    ...pipelineInputPorts(model).map((port) => ({ label: `${INPUTS_NODE}.${port.name}${typed(port)}`, value: `${INPUTS_NODE}.${port.name}` })),
    ...Object.entries(segments)
      .filter(([key, segment]) => key !== own && isMap(segment))
      .flatMap(([key, segment]) => segmentOutputPorts(segment, schema).map((port) => ({ label: `${key}.${port.name}${typed(port)}`, value: `${key}.${port.name}` }))),
    { label: 'value…', value: VALUE_SOURCE },
  ];

  for (const port of segmentInputPorts({ inputs })) {
    const { name, source } = port;
    const raw = inputs[name];
    const rowPath = [...path, name];
    const row = el(doc, 'div', 'pipeline-props-wire');
    row.dataset.path = JSON.stringify(rowPath);
    const { node: message, say } = messageSlot(doc);
    const commitEntry = (next) => {
      say('');
      ctx.change(rowPath, next);
    };

    const nameInput = el(doc, 'input', 'pipeline-props-input pipeline-props-wire-name');
    nameInput.type = 'text';
    nameInput.value = name;
    nameInput.addEventListener('change', () => {
      const text = nameInput.value.trim();
      if (text === name) return undefined;
      if (!PORT_NAME_RE.test(text)) return say('An input name: letters, digits, _ and -, starting with a letter or _.');
      if (Object.hasOwn(inputs, text)) return say(`An input is named ${text} already.`);
      say('');
      return ctx.change(path, Object.fromEntries(Object.entries(inputs).map(([key, entry]) => [key === name ? text : key, entry])));
    });

    let current = '';
    if (source.kind === 'input') current = `${INPUTS_NODE}.${source.name}`;
    else if (source.kind === 'segment') current = `${source.segment}.${source.port}`;
    else if (source.kind === 'literal') current = VALUE_SOURCE;
    else if (isMap(raw) && typeof raw.from === 'string') current = raw.from;
    const options = [...sources];
    if (current && !options.some((entry) => entry.value === current)) options.push({ label: `${current} (missing)`, value: current });
    const select = el(doc, 'select', 'pipeline-props-select pipeline-props-wire-source');
    for (const entry of options) {
      const option = el(doc, 'option', '', entry.label);
      option.value = entry.value;
      select.append(option);
    }
    select.value = current;

    const literal = el(doc, 'input', 'pipeline-props-input pipeline-props-wire-value');
    literal.type = 'text';
    literal.spellcheck = false;
    literal.placeholder = 'JSON, e.g. "fast" or 3';
    literal.value = source.kind === 'literal' && source.value !== undefined ? JSON.stringify(source.value) : '';
    const literalBox = mini(doc, 'Value (JSON)', literal);
    literalBox.hidden = current !== VALUE_SOURCE;

    select.addEventListener('change', () => {
      const picked = select.value;
      if (picked === VALUE_SOURCE) {
        literalBox.hidden = false;
        return undefined;
      }
      literalBox.hidden = true;
      return commitEntry(withSource(raw, picked ? { kind: 'ref', ref: picked } : { kind: 'none' }));
    });
    literal.addEventListener('change', () => {
      const text = literal.value.trim();
      if (!text) return say('Give the value as JSON first.');
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        return say(`Not valid JSON: ${error?.message || error}`);
      }
      return commitEntry(withSource(raw, { kind: 'literal', value: parsed }));
    });

    const type = selectControl(doc, [
      { label: '(untyped)', value: undefined },
      ...types.map((entry) => ({ label: entry, value: entry })),
    ], isMap(raw) ? raw.type : undefined, (next) => commitEntry(withType(raw, next)));
    type.classList.add('pipeline-props-wire-type');

    row.append(mini(doc, 'Input', nameInput), mini(doc, 'Source', select), literalBox, mini(doc, 'Type', type));
    addButton(ctx, row, 'Remove', 'pipeline-props-remove', () => ctx.change(rowPath, undefined));
    row.append(message, problemBox(ctx, rowPath));
    box.append(row);
  }

  if (!Object.keys(inputs).length) box.append(el(doc, 'p', 'pipeline-props-note', 'No inputs. Draw a wire on the canvas, or add one here.'));
  addButton(ctx, box, 'Add input', 'pipeline-props-add-input', () => {
    let name = 'in';
    for (let n = 2; Object.hasOwn(inputs, name); n += 1) name = `in${n}`;
    ctx.change([...path, name], { type: 'text' });
  });
  return box;
}

// ─── A script segment's choice ───────────────────────────────────────────────

// The fields of a script segment the choice below draws; the others are drawn as usual.
const SCRIPT_CHOICE_KEYS = Object.freeze(['command', 'script', 'args', 'program']);
const OWN_PROGRAM = '=own';

/** Whether a script segment runs a script of this pipeline (else a program on the relay, `command`). */
const runsStoredScript = (segment) => segment.script !== undefined || segment.command === undefined;

/**
 * A script segment's first choice: Script of this pipeline (a list of the
 * pipeline's scripts, New script, Edit script, the arguments and the
 * Program list) or Program on this relay (`command`). Switching drops the
 * other side's fields in one change of the segment.
 */
function renderScriptChoice(ctx, { key, segment, path, own }) {
  const { doc } = ctx;
  const stored = runsStoredScript(segment);
  const box = el(doc, 'fieldset', 'pipeline-props-field pipeline-props-script-choice');
  box.dataset.path = JSON.stringify([...path, 'script']);
  box.append(el(doc, 'legend', 'pipeline-props-label', 'Runs'));
  const choice = el(doc, 'div', 'pipeline-props-radios');
  choice.setAttribute('role', 'radiogroup');
  const group = `pipeline-props-runs-${(nextId += 1)}`;
  for (const [value, text] of [['script', 'Script of this pipeline'], ['command', 'Program on this relay']]) {
    const radio = el(doc, 'input', '');
    radio.type = 'radio';
    radio.name = group;
    radio.value = value;
    radio.checked = (value === 'script') === stored;
    radio.dataset.scriptChoice = value;
    radio.addEventListener('change', () => {
      if (!radio.checked || (value === 'script') === stored) return;
      const { command, script, args, program, ...rest } = segment;
      const names = ctx.scripts.map((entry) => named(entry?.name)).filter(Boolean);
      ctx.change(path, value === 'script' ? { ...rest, ...(names.length ? { script: names[0] } : {}) } : { ...rest, command: ['command'] });
    });
    const label = el(doc, 'label', 'pipeline-props-radio');
    label.append(radio, el(doc, 'span', '', text));
    choice.append(label);
  }
  box.append(choice);
  if (!stored) {
    box.append(renderField(ctx, { scope: 'segment.script', key: 'command', spec: own.command || { kind: 'argv' }, path: [...path, 'command'], parent: segment }));
    return box;
  }
  box.append(renderStoredScript(ctx, { key, segment, path }));
  box.append(renderField(ctx, { scope: 'segment.script', key: 'args', spec: own.args || { kind: 'list', items: { kind: 'text' } }, path: [...path, 'args'], parent: segment }));
  box.append(renderProgram(ctx, { segment, path, spec: own.program || {} }));
  return box;
}

function renderStoredScript(ctx, { key, segment, path }) {
  const { doc } = ctx;
  const field = el(doc, 'div', 'pipeline-props-field');
  field.dataset.path = JSON.stringify([...path, 'script']);
  field.dataset.kind = 'script';
  const head = el(doc, 'label', 'pipeline-props-label', 'Script');
  field.append(head);
  const names = ctx.scripts.map((entry) => named(entry?.name)).filter(Boolean);
  const current = typeof segment.script === 'string' ? segment.script : undefined;
  const select = selectControl(doc, [
    { label: names.length ? '(choose a script)' : '(no scripts yet)', value: undefined },
    ...names.map((name) => ({ label: name, value: name })),
  ], current, (next) => ctx.change([...path, 'script'], next));
  select.id = `pipeline-props-${(nextId += 1)}`;
  head.htmlFor = select.id;
  field.append(select);
  const buttons = el(doc, 'div', 'pipeline-props-head-row');
  addButton(ctx, buttons, 'New script', 'pipeline-props-script-new', () => ctx.newScript(key));
  const editButton = addButton(ctx, buttons, 'Edit script', 'pipeline-props-script-edit', () => ctx.editScript(current));
  if (editButton && (!current || !names.includes(current))) editButton.disabled = true;
  if (buttons.childElementCount) field.append(buttons);
  field.append(problemBox(ctx, [...path, 'script']));
  return field;
}

/** The Program list: Automatic (what this relay finds), the named programs, and Own (an argument list). */
function renderProgram(ctx, { segment, path, spec }) {
  const { doc } = ctx;
  const field = el(doc, 'div', 'pipeline-props-field');
  const at = [...path, 'program'];
  field.dataset.path = JSON.stringify(at);
  field.dataset.kind = 'program';
  const head = el(doc, 'label', 'pipeline-props-label', 'Program');
  field.append(head);
  const value = segment.program;
  const own = Array.isArray(value);
  const programs = Array.isArray(spec.values) && spec.values.length ? spec.values : SCRIPT_PROGRAMS;
  const name = typeof segment.script === 'string' ? segment.script : '';
  const entries = [
    ...programs.map((program) => ({ label: program === 'auto' ? automaticLabel(name, ctx.scriptPrograms, ctx.scriptPlatform) : (SCRIPT_PROGRAM_LABELS[program] || program), value: program })),
    { label: SCRIPT_PROGRAM_LABELS.own, value: OWN_PROGRAM },
  ];
  const { node: message, say } = messageSlot(doc);
  const select = selectControl(doc, entries, own ? OWN_PROGRAM : (value === undefined ? 'auto' : value), (next) => {
    say('');
    if (next === OWN_PROGRAM) return ctx.change(at, own ? value : ['program']);
    return ctx.change(at, next === 'auto' ? undefined : next);
  });
  select.id = `pipeline-props-${(nextId += 1)}`;
  head.htmlFor = select.id;
  field.append(select);
  if (own) {
    const list = buildControl(ctx, { kind: 'argv' }, value, { commit: (next) => (next === undefined ? say('Own needs the program on its first line.') : ctx.change(at, next)), say });
    list.setAttribute('aria-label', 'Own program, one argument per line');
    field.append(list, el(doc, 'p', 'pipeline-props-hint', 'one argument per line, the program first; the script and its arguments follow; placeholders allowed'));
  }
  field.append(message, problemBox(ctx, at));
  return field;
}

// ─── The two selections ──────────────────────────────────────────────────────

function renderPipeline(ctx, root) {
  const properties = ctx.schema.scopes?.pipeline?.properties || {};
  for (const [key, spec] of Object.entries(properties)) {
    // The segments are edited on the canvas, the layout belongs to it.
    if (spec?.kind === 'segments' || key === 'layout') continue;
    root.append(renderField(ctx, { scope: 'pipeline', key, spec, path: [key], parent: ctx.model }));
  }
  root.append(renderField(ctx, { scope: 'pipeline', key: 'intro', spec: { kind: 'longtext' }, path: ['intro'] }));
  renderUnknown(ctx, root, { scope: 'pipeline', holder: ctx.model, path: [], known: [...Object.keys(properties), 'intro'] });
}

function renderSegment(ctx, root, key, { onRename, onDelete }) {
  const { doc, model, schema } = ctx;
  const segments = isMap(model.segments) ? model.segments : {};
  if (!Object.hasOwn(segments, key)) {
    root.append(el(doc, 'p', 'pipeline-props-note', `There is no segment ${key}.`));
    return;
  }
  const segment = segments[key];
  const path = ['segments', key];

  const head = el(doc, 'div', 'pipeline-props-head');
  head.dataset.path = JSON.stringify(path);
  const line = el(doc, 'div', 'pipeline-props-head-row');
  const keyInput = el(doc, 'input', 'pipeline-props-input pipeline-props-key');
  keyInput.type = 'text';
  keyInput.value = key;
  keyInput.setAttribute('aria-label', 'Segment key');
  const { node: message, say } = messageSlot(doc);
  keyInput.addEventListener('change', () => {
    const next = keyInput.value.trim();
    if (next === key) return say('');
    const problem = segmentKeyProblem(model, key, next);
    if (problem) return say(problem);
    say('');
    return typeof onRename === 'function' ? onRename(next) : undefined;
  });
  line.append(mini(doc, 'Key', keyInput));
  const type = isMap(segment) ? segment.type : undefined;
  line.append(el(doc, 'span', 'pipeline-props-type', `Type: ${type === undefined ? '(none)' : typeof type === 'string' ? type : JSON.stringify(type)}`));
  addButton(ctx, line, 'Delete', 'pipeline-props-delete', () => {
    if (typeof onDelete === 'function') onDelete();
  });
  const typeHelp = segmentHelp(type);
  head.append(line);
  if (typeHelp) head.append(el(doc, 'p', 'pipeline-props-help pipeline-props-type-help', typeHelp));
  head.append(message, problemBox(ctx, path));
  root.append(head);

  if (!isMap(segment)) {
    root.append(renderField(ctx, { scope: 'segment', key, spec: { kind: 'any' }, path }));
    return;
  }
  const common = schema.scopes?.segment?.properties || {};
  const typeScope = schema.segmentTypeProperties?.[type];
  const own = isMap(typeScope?.properties) ? typeScope.properties : {};
  if (!typeScope) root.append(el(doc, 'p', 'pipeline-props-note', `Unknown segment type; its own properties are shown as JSON.`));
  const fixed = Array.isArray(schema.implicitOutputs?.[type]) ? schema.implicitOutputs[type] : [];
  for (const [name, spec] of Object.entries(common)) {
    if (name === 'type') continue;
    root.append(renderField(ctx, { scope: 'segment', key: name, spec, path: [...path, name], parent: segment, fixed: name === 'outputs' ? fixed : [] }));
  }
  let choiceShown = false;
  for (const [name, spec] of Object.entries(own)) {
    if (Object.hasOwn(common, name)) continue;
    if (type === 'script' && SCRIPT_CHOICE_KEYS.includes(name)) {
      if (!choiceShown) root.append(renderScriptChoice(ctx, { key, segment, path, own }));
      choiceShown = true;
      continue;
    }
    root.append(renderField(ctx, { scope: `segment.${type}`, key: name, spec, path: [...path, name], parent: segment }));
  }
  root.append(renderField(ctx, { scope: 'segment', key: 'prompt', spec: { kind: 'longtext' }, path: [...path, 'prompt'] }));
  renderUnknown(ctx, root, { scope: 'segment', holder: segment, path, known: [...Object.keys(common), ...Object.keys(own), 'prompt'] });
}

function problemText(problem) {
  const message = typeof problem?.message === 'string' ? problem.message : String(problem?.code || 'problem');
  return Number.isFinite(problem?.line) ? `line ${problem.line}: ${message}` : message;
}

function placeProblems(ctx, top, problems) {
  for (const problem of Array.isArray(problems) ? problems : []) {
    const path = Array.isArray(problem?.path) ? problem.path : null;
    let best = null;
    if (path) {
      for (const slot of ctx.slots) {
        if (slot.path.length > path.length || (best && slot.path.length <= best.path.length)) continue;
        if (slot.path.every((part, index) => String(part) === String(path[index]))) best = slot;
      }
    }
    (best ? best.node : top).append(el(ctx.doc, 'p', 'pipeline-props-problem', problemText(problem)));
  }
}

/**
 * The properties panel for `selection` (null: the pipeline's own; { segment
 * }: that segment's). See the file's head for the callbacks.
 */
export function renderPropertiesPanel(doc, {
  model,
  schema,
  selection = null,
  problems = [],
  readOnly = false,
  picker = null,
  onChange,
  onRename,
  onDelete,
  onRenameControl,
  onRemoveControl,
  scripts = [],
  scriptPrograms = null,
  scriptPlatform = '',
  onNewScript,
  onEditScript,
} = {}) {
  const root = el(doc, 'div', 'pipeline-props');
  if (readOnly) root.classList.add('is-read-only');
  const top = el(doc, 'div', 'pipeline-props-problems pipeline-props-top');
  root.append(top);
  const ctx = {
    doc,
    model,
    schema: isMap(schema) ? schema : {},
    readOnly: Boolean(readOnly),
    picker: isMap(picker) ? picker : null,
    // A script segment's lists: the pipeline's scripts, and the programs this relay finds (or null) on its platform.
    scripts: Array.isArray(scripts) ? scripts : [],
    scriptPrograms: isMap(scriptPrograms) ? scriptPrograms : null,
    scriptPlatform: typeof scriptPlatform === 'string' ? scriptPlatform : '',
    newScript: (segment) => {
      if (!readOnly && typeof onNewScript === 'function') onNewScript(segment);
    },
    editScript: (name) => {
      if (typeof onEditScript === 'function' && name) onEditScript(name);
    },
    slots: [],
    change: (path, value) => {
      if (!readOnly && typeof onChange === 'function') onChange([...path], clone(value));
    },
    renameControl: (from, to) => {
      if (!readOnly && typeof onRenameControl === 'function') onRenameControl(from, to);
    },
    // Remove takes the control's wires and gates with it (onRemoveControl); without that hook, the entry alone.
    removeControl: (key) => {
      if (readOnly) return;
      if (typeof onRemoveControl === 'function') onRemoveControl(key);
      else if (typeof onChange === 'function') onChange(['controls', key], undefined);
    },
  };
  if (!isMap(model)) {
    root.append(el(doc, 'p', 'pipeline-props-note', 'No model: fix the text first.'));
  } else if (selection && selection.segment != null) {
    renderSegment(ctx, root, String(selection.segment), { onRename: readOnly ? null : onRename, onDelete: readOnly ? null : onDelete });
  } else {
    renderPipeline(ctx, root);
  }
  placeProblems(ctx, top, problems);
  if (readOnly) {
    for (const control of root.querySelectorAll('input, select, textarea, button')) control.disabled = true;
  }
  return root;
}

export const PIPELINE_PROPERTIES_CSS = `
  .pipeline-props { display: grid; gap: calc(10px * var(--ui-scale)); padding: calc(8px * var(--ui-scale)); min-width: 0; }
  .pipeline-props [hidden] { display: none !important; }
  .pipeline-props-head { display: grid; gap: calc(4px * var(--ui-scale)); padding-bottom: calc(8px * var(--ui-scale)); border-bottom: 1px solid var(--border); }
  .pipeline-props-head-row { display: flex; flex-wrap: wrap; align-items: flex-end; gap: calc(8px * var(--ui-scale)); }
  .pipeline-props-type { color: var(--muted); font-size: var(--fs-meta-sm); padding-bottom: calc(6px * var(--ui-scale)); }
  .pipeline-props-field { display: grid; gap: calc(4px * var(--ui-scale)); min-width: 0; margin: 0; }
  fieldset.pipeline-props-field {
    padding: calc(8px * var(--ui-scale)); border: 1px solid var(--border);
    border-radius: calc(6px * var(--ui-scale)); background: var(--bg2);
  }
  .pipeline-props-label { font-weight: 600; font-size: var(--fs-meta-sm); overflow-wrap: anywhere; }
  .pipeline-props-unknown { font-weight: normal; color: var(--warn); }
  .pipeline-props select.pipeline-props-picker { max-width: 100%; text-overflow: ellipsis; }
  .pipeline-props input, .pipeline-props select, .pipeline-props textarea {
    box-sizing: border-box; width: 100%; min-width: 0; min-height: calc(32px * var(--ui-scale));
    padding: calc(4px * var(--ui-scale)) calc(6px * var(--ui-scale));
    border: 1px solid var(--border); border-radius: calc(4px * var(--ui-scale));
    background: var(--bg3); color: inherit; font: inherit;
  }
  .pipeline-props textarea { resize: vertical; }
  .pipeline-props-json, .pipeline-props-lines, .pipeline-props-wire-value, .pipeline-props-port-default { font-family: var(--mono, monospace); }
  .pipeline-props input:focus-visible, .pipeline-props select:focus-visible, .pipeline-props textarea:focus-visible { outline: none; border-color: var(--accent); }
  .pipeline-props input:disabled, .pipeline-props select:disabled, .pipeline-props textarea:disabled { opacity: 0.75; }
  .pipeline-props-help { margin: 0 0 calc(2px * var(--ui-scale)); color: var(--text); opacity: 0.8; font-size: var(--fs-meta-sm); line-height: 1.35; }
  .pipeline-props-hint, .pipeline-props-note { margin: 0; color: var(--muted); font-size: var(--fs-meta-sm); overflow-wrap: anywhere; }
  .pipeline-props-message, .pipeline-props-problem { margin: 0; color: var(--warn); font-size: var(--fs-meta-sm); overflow-wrap: anywhere; }
  .pipeline-props-problems:empty { display: none; }
  .pipeline-props-top { display: grid; gap: calc(2px * var(--ui-scale)); }
  .pipeline-props-rows, .pipeline-props-ports, .pipeline-props-wiring { display: grid; gap: calc(6px * var(--ui-scale)); }
  .pipeline-props-row, .pipeline-props-port, .pipeline-props-wire {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(calc(120px * var(--ui-scale)), 1fr));
    align-items: end; gap: calc(6px * var(--ui-scale)); padding: calc(6px * var(--ui-scale));
    border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale)); background: var(--bg2);
  }
  .pipeline-props-row-key { font-size: var(--fs-meta-sm); overflow-wrap: anywhere; align-self: center; }
  .pipeline-props-row > .pipeline-props-message, .pipeline-props-port > .pipeline-props-message,
  .pipeline-props-wire > .pipeline-props-message, .pipeline-props-row > .pipeline-props-problems,
  .pipeline-props-port > .pipeline-props-problems, .pipeline-props-wire > .pipeline-props-problems { grid-column: 1 / -1; }
  .pipeline-props-mini { display: grid; gap: calc(2px * var(--ui-scale)); min-width: 0; color: var(--muted); font-size: var(--fs-meta-sm); }
  .pipeline-props-fixed { list-style: none; margin: 0; padding: 0; color: var(--muted); font-size: var(--fs-meta-sm); }
  .pipeline-props-button {
    min-height: calc(32px * var(--ui-scale)); padding: 0 calc(10px * var(--ui-scale));
    border: 1px solid var(--border); border-radius: calc(4px * var(--ui-scale));
    background: var(--bg3); color: inherit; font: inherit; cursor: pointer; justify-self: start;
  }
  .pipeline-props-button:hover { border-color: var(--accent); color: var(--accent); }
  .pipeline-props-radios { display: flex; flex-wrap: wrap; gap: calc(4px * var(--ui-scale)) calc(14px * var(--ui-scale)); }
  .pipeline-props-radio { display: inline-flex; align-items: center; gap: calc(6px * var(--ui-scale)); min-height: 32px; font-size: var(--fs-meta-sm); cursor: pointer; }
  .pipeline-props .pipeline-props-radio input { width: auto; min-height: 0; }
  .pipeline-props-delete { margin-left: auto; border-color: var(--warn); color: var(--warn); }
  .pipeline-props-delete:hover { border-color: var(--warn); color: var(--warn); background: color-mix(in srgb, var(--warn) 14%, var(--bg3)); }
`;
