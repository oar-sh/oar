// The Pipelines view's trigger parts: the Run form built from the
// pipeline's input ports, and the Triggers tab (its schedules, its webhooks
// with their one-time secret, the events it ignored as its own). Plain
// builders over plain data; pipelines-ui.js loads and calls the person's
// routes (routes/pipeline-trigger-routes.mjs). Every text from the server
// is drawn as text (textContent), never as markup.

import { t, tp } from './i18n-core.mjs';

// common.sep.*: a language sets its own list, clause and label punctuation
// ('{a}、{b}'); the English stays RC3's ', ', '; ' and ': '.
const sepList = (items) => (items.length ? items.map((item) => String(item ?? '')).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })) : '');
const sepClauses = (items) => (items.length ? items.map((item) => String(item ?? '')).reduce((a, b) => t('common.sep.clauses', '{a}; {b}', { a, b })) : '');

export const PIPELINE_HOOK_SECRET_HEADER_NAME = 'X-OAR-Hook-Secret';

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

// The port types a plain field takes; every other type is written as JSON.
const PLAIN_TYPES = new Set(['text', 'number', 'boolean']);

/**
 * The Run form's values as inputs: { inputs, problems }. `values` maps a
 * port's name to what its field holds; an empty field is left out (the
 * port's default or the required check speaks at the run).
 */
export function readRunInputs(ports = [], values = {}) {
  const inputs = {};
  const problems = [];
  for (const port of Array.isArray(ports) ? ports : []) {
    const name = toText(port?.name);
    if (!name) continue;
    const raw = String(values[name] ?? '');
    if (!raw.trim()) continue;
    if (port.type === 'text') {
      inputs[name] = raw;
    } else if (port.type === 'number') {
      const value = Number(raw);
      if (Number.isFinite(value)) inputs[name] = value;
      else problems.push(t('pipelines.run.needNumber', '{name}: a number', { name }));
    } else if (port.type === 'boolean') {
      if (raw === 'true' || raw === 'false') inputs[name] = raw === 'true';
      else problems.push(t('pipelines.run.needYesNo', '{name}: yes or no', { name }));
    } else {
      try {
        inputs[name] = JSON.parse(raw);
      } catch {
        problems.push(t('pipelines.run.needJson', '{name}: JSON (a {type})', { name, type: port.type || t('pipelines.run.anyType', 'value') }));
      }
    }
  }
  return { inputs, problems };
}

/** What a run answer says in one line: "Run 3 started", "Run 4 waits in the queue", "Run 5 skipped: paused". */
export function runResultText(answer) {
  const run = isMap(answer?.run) ? answer.run : {};
  const seq = Number(run.seq) || 0;
  if (run.state === 'skipped') {
    const problems = Array.isArray(answer.problems) ? answer.problems.map((problem) => toText(problem?.message)).filter(Boolean) : [];
    const reason = problems.length ? sepClauses(problems) : toText(answer.reason) || t('pipelines.run.skippedReason', 'skipped');
    return seq ? t('pipelines.run.resultSkipped', 'Run {seq} skipped: {reason}', { seq, reason }) : t('pipelines.run.resultSkippedNoSeq', 'The run skipped: {reason}', { reason });
  }
  if (run.state === 'queued') return seq ? t('pipelines.run.resultQueued', 'Run {seq} waits in the queue', { seq }) : t('pipelines.run.resultQueuedNoSeq', 'The run waits in the queue');
  return seq ? t('pipelines.run.resultStarted', 'Run {seq} started', { seq }) : t('pipelines.run.resultStartedNoSeq', 'The run started');
}

/** The Run form: one field per input port, Start and Cancel. */
export function renderRunForm(doc, { ports = [], values = {}, busy = false, result = '', problems = [] } = {}) {
  const form = el(doc, 'form', 'pipeline-run-form');
  form.dataset.pipelineRunForm = '1';
  form.append(el(doc, 'strong', '', t('pipelines.run.formTitle', 'Run this pipeline')));
  const list = Array.isArray(ports) ? ports.filter((port) => toText(port?.name)) : [];
  if (!list.length) form.append(el(doc, 'span', 'pipelines-empty', t('pipelines.run.noInputs', 'It takes no inputs.')));
  for (const port of list) {
    const name = toText(port.name);
    const field = el(doc, 'label', 'pipeline-run-field');
    const required = port.required !== false && port.default === undefined;
    field.append(el(doc, 'span', 'pipeline-run-label', `${name}${required ? ' *' : ''} (${toText(port.type) || t('pipelines.run.anyType', 'value')})`));
    let control;
    if (port.type === 'boolean') {
      control = el(doc, 'select', 'pipelines-input');
      for (const [value, label] of [['', port.default === undefined ? '—' : (port.default ? t('pipelines.run.defaultYes', 'default (yes)') : t('pipelines.run.defaultNo', 'default (no)'))], ['true', t('pipelines.run.yes', 'yes')], ['false', t('pipelines.run.no', 'no')]]) {
        const option = el(doc, 'option', '', label);
        option.value = value;
        control.append(option);
      }
    } else if (PLAIN_TYPES.has(port.type)) {
      control = el(doc, 'input', 'pipelines-input');
      control.type = port.type === 'number' ? 'number' : 'text';
      if (port.default !== undefined) control.placeholder = t('pipelines.run.defaultValue', 'default: {value}', { value: String(port.default) });
    } else {
      control = el(doc, 'textarea', 'pipelines-input pipeline-run-json');
      control.rows = 2;
      control.placeholder = port.default !== undefined ? t('pipelines.run.defaultValue', 'default: {value}', { value: JSON.stringify(port.default) }) : 'JSON';
    }
    control.name = name;
    if (values[name] !== undefined) control.value = String(values[name]);
    field.append(control);
    if (toText(port.description)) field.append(el(doc, 'span', 'pipelines-empty', toText(port.description)));
    form.append(field);
  }
  const actions = el(doc, 'div', 'pipeline-run-actions');
  const go = el(doc, 'button', 'chat-title-action-btn is-primary', busy ? t('pipelines.run.starting', 'Starting…') : t('pipelines.run.start', 'Start run'));
  go.type = 'submit';
  go.disabled = busy;
  actions.append(go, button(doc, 'chat-title-action-btn', t('common.action.close', 'Close'), { pipelineRunCancel: '1' }));
  form.append(actions);
  for (const problem of problems) form.append(el(doc, 'p', 'pipelines-problem', problem));
  if (result) form.append(el(doc, 'p', 'pipelines-empty pipeline-run-result', result));
  return form;
}

function scheduleText(row) {
  const parts = [];
  if (row.everyMinutes) parts.push(tp('pipelines.triggers.everyMinutes', { one: 'every {count} minute', other: 'every {count} minutes' }, { count: row.everyMinutes }));
  if (row.at) parts.push(row.everyMinutes ? t('pipelines.triggers.from', 'from {time}', { time: row.at }) : t('pipelines.triggers.at', 'at {time}', { time: row.at }));
  if (row.once) parts.push(t('pipelines.triggers.once', 'once'));
  return sepList(parts);
}

/**
 * The Triggers tab: `schedules` and `hooks` from GET /triggers, `ignored`
 * its counts, `secret` a secret just made ({ hookId, name, secret }, shown
 * once), `hookUrl(id)` the address a caller posts to.
 */
export function renderTriggersTab(doc, {
  loading = false,
  failed = '',
  schedules = [],
  hooks = [],
  ignored = {},
  secret = null,
  hookUrl = (id) => `/api/pipelines/hooks/${id}`,
  readOnly = false,
} = {}) {
  const root = el(doc, 'div', 'pipeline-triggers');
  root.append(el(doc, 'p', 'pipeline-props-help', t('pipelines.triggers.help', 'Triggers start runs without you pressing Run…: a schedule (at a time or every N minutes), a webhook (another program sends a POST) or an event on this relay (a session finished, a project slice moved, …). Add them as entries of `triggers:` in the Text tab. The Run button always works.')));
  if (loading) {
    root.append(el(doc, 'p', 'pipelines-empty', t('common.status.loading', 'Loading…')));
    return root;
  }
  if (failed) root.append(el(doc, 'p', 'pipelines-problem', failed));

  root.append(el(doc, 'h3', 'pipeline-triggers-head', t('pipelines.triggers.schedules', 'Schedules')));
  root.append(el(doc, 'p', 'pipeline-props-help', t('pipelines.triggers.schedulesHelp', 'Start a run at a set time, or again every N minutes (5 to 10080). Schedules only fire while the pipeline is active.')));
  const live = schedules.filter((row) => !row.endedAt);
  if (!live.length) root.append(el(doc, 'p', 'pipelines-empty', t('pipelines.triggers.noSchedules', 'None. A `{example}` entry adds one (at most 10).', { example: 'schedule: { every_minutes: 60 }' })));
  const list = el(doc, 'ul', 'pipeline-trigger-list');
  for (const row of live) {
    const item = el(doc, 'li', 'pipeline-trigger-row');
    item.append(el(doc, 'span', 'pipeline-name', toText(row.title) || toText(row.key)));
    item.append(el(doc, 'span', 'pipelines-empty', scheduleText(row)));
    if (row.nextFireAt) item.append(el(doc, 'span', 'pipelines-empty', t('pipelines.triggers.next', 'next {time}', { time: row.nextFireAt })));
    if (row.firedCount) item.append(el(doc, 'span', 'pipelines-empty', tp('pipelines.triggers.fired', { one: 'fired {count} time', other: 'fired {count} times' }, { count: row.firedCount })));
    if (row.skippedCount) item.append(el(doc, 'span', 'pipelines-empty', tp('pipelines.triggers.skipped', { other: '{count} skipped (the run before still waited)' }, { count: row.skippedCount })));
    list.append(item);
  }
  if (live.length) root.append(list);

  root.append(el(doc, 'h3', 'pipeline-triggers-head', t('pipelines.triggers.webhooks', 'Webhooks')));
  root.append(el(doc, 'p', 'pipeline-props-help', t('pipelines.triggers.webhooksHelp', 'Let another program start a run by sending a POST with JSON to the hook\'s address and its secret. The JSON\'s keys become the run\'s inputs.')));
  if (secret) {
    const banner = el(doc, 'div', 'pipeline-banner is-warn pipeline-hook-secret');
    banner.append(el(doc, 'span', '', t('pipelines.triggers.secretShown', 'Secret of hook {name}, shown only now: send it in the {header} header.', { name: toText(secret.name), header: PIPELINE_HOOK_SECRET_HEADER_NAME })));
    banner.append(el(doc, 'code', 'pipeline-secret', toText(secret.secret)));
    banner.append(button(doc, 'chat-title-action-btn', t('pipelines.triggers.secretDone', 'Done, I kept it'), { pipelineHookSecretDone: '1' }));
    root.append(banner);
  }
  if (!hooks.length) root.append(el(doc, 'p', 'pipelines-empty', t('pipelines.triggers.noHooks', 'No hooks yet. Make one, then name it in a `{example}` entry.', { example: 'webhook: { hook: <name> }' })));
  const hookList = el(doc, 'ul', 'pipeline-trigger-list');
  for (const hook of hooks) {
    const item = el(doc, 'li', 'pipeline-trigger-row');
    item.append(el(doc, 'span', 'pipeline-name', toText(hook.name)));
    item.append(el(doc, 'code', 'pipeline-key', `POST ${hookUrl(hook.id)}`));
    item.append(el(doc, 'span', hook.inUse ? 'pipelines-empty' : 'pipelines-problem', hook.inUse ? t('pipelines.triggers.inUse', 'in use') : t('pipelines.triggers.unused', 'no webhook entry names it: calls get 401')));
    if (hook.lastUsedAt) item.append(el(doc, 'span', 'pipelines-empty', t('pipelines.triggers.lastCall', 'last call {time}', { time: hook.lastUsedAt })));
    if (!readOnly) {
      item.append(button(doc, 'chat-title-action-btn', t('pipelines.triggers.rotate', 'New secret'), { pipelineHookRotate: toText(hook.id) }));
      item.append(button(doc, 'chat-title-action-btn is-danger', t('common.action.deleteOpen', 'Delete…'), { pipelineHookDelete: toText(hook.id) }));
    }
    hookList.append(item);
  }
  if (hooks.length) root.append(hookList);
  if (!readOnly) {
    const form = el(doc, 'form', 'pipelines-new-form');
    form.dataset.pipelineHookForm = '1';
    const name = el(doc, 'input', 'pipelines-input');
    name.name = 'name';
    name.placeholder = t('pipelines.triggers.hookNamePlaceholder', 'hook name (a-z, 0-9, - _)');
    name.autocomplete = 'off';
    const nameField = el(doc, 'label', 'pipelines-field');
    nameField.append(el(doc, 'span', 'pipelines-field-text', t('pipelines.triggers.hookName', 'Hook name')), name);
    const make = el(doc, 'button', 'chat-title-action-btn', t('pipelines.triggers.makeHook', 'Make hook'));
    make.type = 'submit';
    form.append(nameField, make);
    root.append(form);
  }

  const counts = Object.entries(isMap(ignored) ? ignored : {}).filter(([, value]) => Number(value?.count) > 0);
  if (counts.length) {
    root.append(el(doc, 'h3', 'pipeline-triggers-head', t('pipelines.triggers.ignored', 'Triggers ignored')));
    root.append(el(doc, 'p', 'pipeline-props-help', t('pipelines.triggers.ignoredHelp', 'Events that did not start a run: a pipeline\'s own changes, too many events a minute, or the pipeline was paused.')));
    const ignoredList = el(doc, 'ul', 'pipeline-trigger-list');
    for (const [key, value] of counts) {
      const [name, why] = key.endsWith('#rate') ? [key.slice(0, -5), 'rate'] : key.endsWith('#paused') ? [key.slice(0, -7), 'paused'] : [key, 'own'];
      const count = Number(value.count);
      const params = { name, count, time: toText(value.lastAt) };
      ignoredList.append(el(doc, 'li', 'pipelines-empty', why === 'rate'
        ? tp('pipelines.triggers.ignoredRate', { one: '{name}: {count} event over 30 a minute left out (last {time})', other: '{name}: {count} events over 30 a minute left out (last {time})' }, params)
        : why === 'paused'
          ? tp('pipelines.triggers.ignoredPaused', { other: '{name}: {count} more while paused, no run; the first one of the pause is a skipped run (last {time})' }, params)
          : tp('pipelines.triggers.ignoredOwn', { one: '{name}: {count} event its own runs caused, ignored (last {time})', other: '{name}: {count} events its own runs caused, ignored (last {time})' }, params)));
    }
    root.append(ignoredList);
  }
  return root;
}

export const PIPELINE_TRIGGERS_CSS = `
  .pipeline-run-form, .pipeline-triggers { display: grid; gap: calc(6px * var(--ui-scale)); padding: calc(8px * var(--ui-scale)); border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale)); background: var(--bg2); }
  .pipeline-run-field { display: grid; gap: calc(2px * var(--ui-scale)); }
  .pipeline-run-label { font-size: var(--fs-meta-sm); color: var(--muted); }
  .pipeline-run-json { min-height: 48px; font-family: var(--font-mono, monospace); padding: calc(6px * var(--ui-scale)); }
  .pipeline-run-actions { display: flex; gap: calc(6px * var(--ui-scale)); }
  .pipeline-triggers-head { margin: calc(6px * var(--ui-scale)) 0 0; font-size: var(--fs-meta); }
  .pipeline-trigger-list { list-style: none; margin: 0; padding: 0; display: grid; gap: calc(4px * var(--ui-scale)); }
  .pipeline-trigger-row { display: flex; flex-wrap: wrap; align-items: center; gap: calc(8px * var(--ui-scale)); padding: calc(4px * var(--ui-scale)) calc(8px * var(--ui-scale)); border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale)); overflow-wrap: anywhere; }
  .pipeline-secret { font-family: var(--font-mono, monospace); user-select: all; overflow-wrap: anywhere; }
`;
