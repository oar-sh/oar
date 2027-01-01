import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { pipelineSchema } from '../../routes/pipeline-routes.mjs';
import { PIPELINE_WINDOW_PROVIDERS as SERVER_WINDOW_PROVIDERS } from '../../services/pipeline-executors.mjs';
import { checkPipelineProperties } from '../../../shared/pipeline-properties.mjs';
import { PIPELINE_PROPERTIES_CSS, PIPELINE_WINDOW_PROVIDERS, renderPropertiesPanel } from './pipeline-properties-panel.mjs';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

const { window } = new JSDOM('<!doctype html><body></body>');
const doc = window.document;
// As the browser gets it: plain JSON.
const SCHEMA = JSON.parse(JSON.stringify(pipelineSchema()));

function sampleModel() {
  return {
    pipeline: 'character',
    title: 'Character',
    version: 1,
    executor: { kind: 'temporary', model: 'opus' },
    run: { parallel: 1 },
    layout: { design: [40, 40] },
    inputs: [
      { name: 'id', type: 'text', required: true },
      { name: 'refs', type: 'folder' },
    ],
    intro: 'What this pipeline does.',
    segments: {
      design: {
        type: 'agent',
        inputs: { refs: 'inputs.refs' },
        outputs: [
          { name: 'board', type: 'image' },
          { name: 'facts', type: 'json', schema: 'design-facts' },
        ],
        prompt: 'Design it.',
      },
      gate: {
        type: 'owner_gate',
        inputs: { board: { from: 'design.board', type: 'image', required: false } },
        options: ['approve', 'redo'],
        on: { redo: 'design' },
        prompt: '',
      },
      mesh: {
        type: 'script',
        inputs: { sheet: 'inputs.id', picture: { type: 'image', description: 'the sheet' } },
        command: ['python', 'mesh.py'],
        timeout_minutes: 40,
        prompt: '',
      },
    },
    schemas: { 'design-facts': { type: 'object' } },
  };
}

function render(options = {}) {
  const calls = [];
  const renames = [];
  let deletes = 0;
  const panel = renderPropertiesPanel(doc, {
    model: sampleModel(),
    schema: SCHEMA,
    selection: null,
    onChange: (path, value) => calls.push({ path, value }),
    onRename: (key) => renames.push(key),
    onDelete: () => { deletes += 1; },
    ...options,
  });
  return { panel, calls, renames, deletes: () => deletes };
}

const field = (panel, path) => panel.querySelector(`[data-path='${JSON.stringify(path)}']`);
const change = (control, value) => {
  if (value !== undefined) control.value = value;
  control.dispatchEvent(new window.Event('change'));
};
const choose = (select, label) => {
  const option = [...select.options].find((entry) => entry.textContent === label);
  assert.ok(option, `option ${label}`);
  select.value = option.value;
  select.dispatchEvent(new window.Event('change'));
};
const messageOf = (node) => [...node.querySelectorAll('.pipeline-props-message')].map((p) => p.textContent).join(' ');
const buttons = (panel, text) => [...panel.querySelectorAll('button')].filter((button) => button.textContent === text);

test('the CSS names only .pipeline-props classes', () => {
  const selectors = PIPELINE_PROPERTIES_CSS.match(/\.[a-z][a-z0-9-]*/g) || [];
  assert.ok(selectors.length > 0);
  for (const selector of selectors) assert.match(selector, /^\.pipeline-props/);
});

test('no model: a short note', () => {
  const { panel } = render({ model: null });
  assert.ok(panel.classList.contains('pipeline-props'));
  assert.match(panel.textContent, /No model: fix the text first/);
});

test('pipeline selection: executor, run and limits fieldsets; no layout, no segments', () => {
  const { panel } = render();
  for (const key of ['executor', 'run', 'limits', 'project']) {
    const node = field(panel, [key]);
    assert.ok(node, key);
    assert.equal(node.tagName, 'FIELDSET');
  }
  assert.equal(field(panel, ['layout']), null);
  assert.equal(field(panel, ['segments']), null);
  const kind = field(panel, ['executor', 'kind']);
  assert.equal(kind.dataset.labelKey, 'pipelines.property.executor.kind');
  assert.equal(kind.querySelector('select').value, 'temporary');
  const timeout = field(panel, ['executor', 'auto_compact_window']);
  assert.equal(timeout.querySelector('label').textContent, tEn('pipelineEditor.fieldLabel.autoCompactWindow'));
  const pipeline = field(panel, ['pipeline']);
  assert.equal(pipeline.dataset.labelKey, 'pipelines.property.pipeline.pipeline');
  assert.match(pipeline.querySelector('.pipeline-props-hint').textContent, /required/);
  assert.equal(field(panel, ['intro']).querySelector('textarea').value, 'What this pipeline does.');
  assert.ok(field(panel, ['inputs']).querySelectorAll('.pipeline-props-port').length === 2);
});

test('the window providers equal the executors\' (the browser cannot import them)', () => {
  assert.deepEqual([...PIPELINE_WINDOW_PROVIDERS], [...SERVER_WINDOW_PROVIDERS]);
});

test('auto_compact_window: off with a note under a provider that does not apply it', () => {
  const windowOf = (pipelineProvider, segmentProvider) => {
    const model = sampleModel();
    if (pipelineProvider) model.executor.provider = pipelineProvider;
    if (segmentProvider) model.segments.design.executor = { provider: segmentProvider };
    const top = field(renderPropertiesPanel(doc, { model, schema: SCHEMA, onChange() {} }), ['executor', 'auto_compact_window']);
    const segment = field(renderPropertiesPanel(doc, { model, schema: SCHEMA, selection: { segment: 'design' }, onChange() {} }),
      ['segments', 'design', 'executor', 'auto_compact_window']);
    const read = (node) => ({ off: node.querySelector('input').disabled, note: node.querySelector('.pipeline-props-note')?.textContent || '' });
    return { top: read(top), segment: read(segment) };
  };
  const off = { off: true, note: tEn('pipelineEditor.note.windowUnsupported') };
  const on = { off: false, note: '' };
  // A Codex chat compacts at its own cap (codex-config.mjs).
  for (const provider of ['github', 'cursor', 'openai-codex']) assert.deepEqual(windowOf(provider), { top: off, segment: off }, provider);
  for (const provider of [undefined, 'claude', 'claude-api', 'deepseek']) assert.deepEqual(windowOf(provider), { top: on, segment: on }, String(provider));
  // The segment's own provider wins over the pipeline's.
  assert.deepEqual(windowOf('github', 'claude'), { top: off, segment: on });
  assert.deepEqual(windowOf('claude', 'cursor'), { top: on, segment: off });
});

test('run.parallel: a note when an executor is one permanent session', () => {
  const noteOf = (model) => field(renderPropertiesPanel(doc, { model, schema: SCHEMA, onChange() {} }), ['run', 'parallel'])
    .querySelector('.pipeline-props-note')?.textContent;
  assert.equal(noteOf(sampleModel()), undefined);
  const serial = tEn('pipelineEditor.note.oneAtATime');
  const top = sampleModel();
  top.executor = { kind: 'permanent', session: 'conv-1' };
  assert.equal(noteOf(top), serial);
  const segment = sampleModel();
  segment.segments.mesh.executor = { kind: 'permanent', session: 'conv-1' };
  assert.equal(noteOf(segment), serial);
  assert.equal(field(renderPropertiesPanel(doc, { model: top, schema: SCHEMA, onChange() {} }), ['run', 'parallel']).querySelector('input').disabled, false);
});

test('executor.tools: a select of true, false and decision; a boolean is shown as itself, not as JSON', () => {
  const model = sampleModel();
  model.executor.tools = true;
  const { panel, calls } = render({ model });
  const node = field(panel, ['executor', 'tools']);
  const select = node.querySelector('select');
  assert.ok(select, 'a select, not the JSON box');
  assert.equal(node.querySelector('textarea'), null);
  assert.deepEqual([...select.options].map((option) => option.textContent), [tEn('pipelineEditor.value.notSet'), 'true', 'false', 'decision']);
  assert.equal(select.options[select.selectedIndex].textContent, 'true');
  choose(select, 'decision');
  choose(select, 'false');
  assert.deepEqual(calls.map((call) => call.value), ['decision', false]);
  assert.ok(calls.every((call) => JSON.stringify(call.path) === JSON.stringify(['executor', 'tools'])));
});

test('segment selection of a script: command and timeout, not the owner gate\'s options', () => {
  const { panel } = render({ selection: { segment: 'mesh' } });
  const command = field(panel, ['segments', 'mesh', 'command']);
  assert.equal(command.dataset.labelKey, 'pipelines.property.segment.script.command');
  assert.equal(command.querySelector('textarea').value, 'python\nmesh.py');
  assert.match(command.querySelector('.pipeline-props-hint').textContent, /placeholders allowed/);
  const timeout = field(panel, ['segments', 'mesh', 'timeout_minutes']);
  assert.equal(timeout.querySelector('label').textContent, tEn('pipelineEditor.fieldLabel.timeoutMinutes'));
  assert.equal(timeout.querySelector('input').value, '40');
  assert.equal(field(panel, ['segments', 'mesh', 'options']), null);
  assert.equal(field(panel, ['segments', 'mesh', 'type']), null);
  assert.equal(field(panel, ['segments', 'mesh', 'failure']).dataset.labelKey, 'pipelines.property.segment.failure');
  assert.ok(field(panel, ['segments', 'mesh', 'prompt']).querySelector('textarea'));
  assert.match(panel.querySelector('.pipeline-props-type').textContent, /script/);
});

test('a number commits a Number; out of bounds is not committed and says why', () => {
  const { panel, calls } = render({ selection: { segment: 'mesh' } });
  const input = field(panel, ['segments', 'mesh', 'timeout_minutes']).querySelector('input');
  change(input, '30');
  assert.deepEqual(calls, [{ path: ['segments', 'mesh', 'timeout_minutes'], value: 30 }]);
  assert.equal(typeof calls[0].value, 'number');
  change(input, '0');
  assert.equal(calls.length, 1);
  assert.match(messageOf(field(panel, ['segments', 'mesh', 'timeout_minutes'])), /from 1 to 1440/);
  change(input, '1441');
  assert.equal(calls.length, 1);
  change(input, '');
  assert.deepEqual(calls[1], { path: ['segments', 'mesh', 'timeout_minutes'], value: undefined });
});

test('a text checks its pattern and required before committing', () => {
  const { panel, calls } = render();
  const node = field(panel, ['pipeline']);
  const input = node.querySelector('input');
  change(input, 'Bad Name');
  change(input, '');
  assert.equal(calls.length, 0);
  assert.match(messageOf(node), new RegExp(escapeRe(tEn('pipelineEditor.ports.required'))));
  change(input, 'good-name');
  assert.deepEqual(calls, [{ path: ['pipeline'], value: 'good-name' }]);
});

test('a boolean select gives true, false and undefined', () => {
  const { panel, calls } = render();
  const select = field(panel, ['run', 'autostart']).querySelector('select');
  assert.equal(select.value, '');
  choose(select, 'yes');
  choose(select, 'no');
  choose(select, tEn('pipelineEditor.value.notSet'));
  assert.deepEqual(calls.map((call) => call.value), [true, false, undefined]);
  assert.deepEqual(calls[0].path, ['run', 'autostart']);
});

test('owner gate: the on: rows follow its options', () => {
  const { panel, calls } = render({ selection: { segment: 'gate' } });
  const on = field(panel, ['segments', 'gate', 'on']);
  assert.equal(on.dataset.labelKey, 'pipelines.property.segment.owner_gate.on');
  const rows = [...on.querySelectorAll('.pipeline-props-row')];
  assert.deepEqual(rows.map((row) => JSON.parse(row.dataset.path).at(-1)), ['approve', 'redo']);
  assert.equal(rows[1].querySelector('select').value, 'design');
  assert.equal(rows[0].querySelector('select').value, '');
  assert.equal(buttons(on, tEn('common.action.add')).length, 0);
  change(rows[0].querySelector('select'), 'mesh');
  assert.deepEqual(calls, [{ path: ['segments', 'gate', 'on', 'approve'], value: 'mesh' }]);

  const model = sampleModel();
  model.segments.gate.options = ['a', 'b', 'c'];
  const other = renderPropertiesPanel(doc, { model, schema: SCHEMA, selection: { segment: 'gate' }, onChange() {} });
  const keys = [...field(other, ['segments', 'gate', 'on']).querySelectorAll('.pipeline-props-row')].map((row) => JSON.parse(row.dataset.path).at(-1));
  // `redo` is no option any more: still listed, so it can be removed.
  assert.deepEqual(keys, ['a', 'b', 'c', 'redo']);
});

test('problems: under the field with the longest matching path, else at the top', () => {
  const problems = [
    { line: 12, code: 'property_value', message: 'timeout_minutes must be a whole number, 1 or more', path: ['segments', 'mesh', 'timeout_minutes'] },
    { line: 3, code: 'x', message: 'somewhere else', path: ['nothing', 'here'] }, // i18n-ignore: a path in the model
    { code: 'y', message: 'no path' },
  ];
  const { panel } = render({ selection: { segment: 'mesh' }, problems });
  const timeout = field(panel, ['segments', 'mesh', 'timeout_minutes']);
  assert.deepEqual([...timeout.querySelectorAll('.pipeline-props-problem')].map((p) => p.textContent),
    ['line 12: timeout_minutes must be a whole number, 1 or more']);
  const top = panel.querySelector('.pipeline-props-top');
  assert.deepEqual([...top.querySelectorAll('.pipeline-props-problem')].map((p) => p.textContent), ['line 3: somewhere else', 'no path']);

  const nested = render({ problems: [{ line: 5, message: 'kind is odd', path: ['executor', 'kind'] }] }).panel;
  const executor = field(nested, ['executor']);
  assert.equal(executor.querySelector(':scope > .pipeline-props-problems').children.length, 0);
  assert.equal(field(nested, ['executor', 'kind']).querySelector('.pipeline-props-problem').textContent, 'line 5: kind is odd');
});

test('failure.skip with failure.then: the conflict stands under both fields; skip is a yes/no field', () => {
  const model = sampleModel();
  model.segments.mesh.failure = { retries: 1, skip: true, then: 'design' };
  const problems = checkPipelineProperties(model);
  const { panel, calls } = render({ model, selection: { segment: 'mesh' }, problems });
  const under = (path) => [...field(panel, path).querySelectorAll('.pipeline-props-problem')].map((p) => p.textContent);
  assert.match(under(['segments', 'mesh', 'failure', 'skip']).join(), /failure\.skip cannot be set together with failure\.then/);
  assert.match(under(['segments', 'mesh', 'failure', 'then']).join(), /failure\.then cannot be set together with failure\.skip/);
  assert.equal(panel.querySelector('.pipeline-props-top').children.length, 0);
  choose(field(panel, ['segments', 'mesh', 'failure', 'skip']).querySelector('select'), tEn('pipelineEditor.value.notSet'));
  assert.deepEqual(calls.at(-1), { path: ['segments', 'mesh', 'failure', 'skip'], value: undefined });
});

test('rename: refused for a taken key, committed for a free one', () => {
  const { panel, renames } = render({ selection: { segment: 'mesh' } });
  const input = panel.querySelector('.pipeline-props-key');
  assert.equal(input.value, 'mesh');
  change(input, 'design');
  assert.deepEqual(renames, []);
  assert.match(messageOf(panel.querySelector('.pipeline-props-head')), /already/);
  change(input, 'inputs');
  assert.deepEqual(renames, []);
  change(input, 'mesh2');
  assert.deepEqual(renames, ['mesh2']);
});

test('delete calls onDelete', () => {
  const run = render({ selection: { segment: 'mesh' } });
  buttons(run.panel, tEn('common.action.delete'))[0].click();
  assert.equal(run.deletes(), 1);
});

test('ports: Add port commits a new list; a field change keeps the fields not shown', () => {
  const { panel, calls } = render();
  const inputs = field(panel, ['inputs']);
  buttons(inputs, tEn('pipelineEditor.ports.add'))[0].click();
  assert.deepEqual(calls[0], {
    path: ['inputs'],
    value: [{ name: 'id', type: 'text', required: true }, { name: 'refs', type: 'folder' }, { name: 'port', type: 'text' }],
  });
  const row = field(panel, ['inputs', 1]);
  change(row.querySelector('.pipeline-props-port-type'), 'image');
  assert.deepEqual(calls[1], { path: ['inputs', 1], value: { name: 'refs', type: 'image' } });
  change(row.querySelector('.pipeline-props-port-name'), 'id');
  assert.equal(calls.length, 2);
  assert.match(messageOf(row), /already/);
  buttons(row, tEn('common.action.remove'))[0].click();
  assert.deepEqual(calls[2], { path: ['inputs'], value: [{ name: 'id', type: 'text', required: true }] });

  const segment = render({ selection: { segment: 'design' } });
  const facts = field(segment.panel, ['segments', 'design', 'outputs', 1]);
  change(facts.querySelector('.pipeline-props-port-description'), 'The palette');
  assert.deepEqual(segment.calls[0], {
    path: ['segments', 'design', 'outputs', 1],
    value: { name: 'facts', type: 'json', schema: 'design-facts', description: 'The palette' },
  });
  assert.match(facts.textContent, /For json: schema/);
});

test('fixed outputs of a check are listed above the declared ones', () => {
  const model = sampleModel();
  model.segments.review = { type: 'check', outputs: [{ name: 'notes', type: 'text' }] };
  const panel = renderPropertiesPanel(doc, { model, schema: SCHEMA, selection: { segment: 'review' }, onChange() {} });
  const outputs = field(panel, ['segments', 'review', 'outputs']);
  assert.match(outputs.querySelector('.pipeline-props-fixed').textContent, /verdict \(json\)/);
  assert.equal(outputs.querySelectorAll('.pipeline-props-port').length, 1);
});

test('wiring: a short form stays short, a long form keeps its facts', () => {
  const { panel, calls } = render({ selection: { segment: 'mesh' } });
  const sheet = field(panel, ['segments', 'mesh', 'inputs', 'sheet']);
  const sheetSource = sheet.querySelector('.pipeline-props-wire-source');
  assert.equal(sheetSource.value, 'inputs.id');
  const values = [...sheetSource.options].map((option) => option.value);
  assert.ok(values.includes('design.board'));
  assert.ok(values.includes('gate.board') === false, 'gate has no outputs');
  assert.ok(!values.some((value) => value.startsWith('mesh.')), 'not its own outputs');
  change(sheetSource, 'design.board');
  assert.deepEqual(calls[0], { path: ['segments', 'mesh', 'inputs', 'sheet'], value: 'design.board' });

  const picture = field(panel, ['segments', 'mesh', 'inputs', 'picture']);
  const pictureSource = picture.querySelector('.pipeline-props-wire-source');
  assert.equal(pictureSource.value, '');
  change(pictureSource, 'design.board');
  assert.deepEqual(calls[1], {
    path: ['segments', 'mesh', 'inputs', 'picture'],
    value: { type: 'image', description: 'the sheet', from: 'design.board' },
  });

  // value…: a JSON literal; a reference-shaped text is wrapped.
  choose(sheetSource, tEn('pipelineEditor.wiring.value'));
  assert.equal(calls.length, 2);
  const literal = sheet.querySelector('.pipeline-props-wire-value');
  change(literal, '"a.b"');
  assert.deepEqual(calls[2].value, { value: 'a.b' });
  change(literal, '{oops');
  assert.equal(calls.length, 3);
  change(literal, '3');
  assert.equal(calls[3].value, 3);

  // A type turns the short form long.
  change(sheet.querySelector('.pipeline-props-wire-type'), 'text');
  assert.deepEqual(calls[4].value, { from: 'inputs.id', type: 'text' });
  buttons(sheet, tEn('common.action.remove'))[0].click();
  assert.deepEqual(calls[5], { path: ['segments', 'mesh', 'inputs', 'sheet'], value: undefined });

  // The gate's long form back to untyped: only `from` left, so short again.
  const gate = render({ selection: { segment: 'gate' } });
  const board = field(gate.panel, ['segments', 'gate', 'inputs', 'board']);
  assert.equal(board.querySelector('.pipeline-props-wire-source').value, 'design.board');
  change(board.querySelector('.pipeline-props-wire-type'), '');
  assert.deepEqual(gate.calls[0].value, { from: 'design.board', required: false });
});

test('a value of the wrong kind is shown as JSON', () => {
  const model = sampleModel();
  model.run = 'fast';
  model.segments.mesh.timeout_minutes = 'soon';
  const panel = renderPropertiesPanel(doc, { model, schema: SCHEMA, onChange() {} });
  assert.equal(field(panel, ['run']).querySelector('textarea').value, '"fast"');
  const seg = renderPropertiesPanel(doc, { model, schema: SCHEMA, selection: { segment: 'mesh' }, onChange() {} });
  assert.equal(field(seg, ['segments', 'mesh', 'timeout_minutes']).querySelector('textarea').value, '"soon"');
});

test('read only: every control disabled, no buttons', () => {
  for (const selection of [null, { segment: 'mesh' }, { segment: 'gate' }, { segment: 'design' }]) {
    const { panel, calls } = render({ selection, readOnly: true });
    const controls = [...panel.querySelectorAll('input, select, textarea')];
    assert.ok(controls.length > 3);
    assert.ok(controls.every((control) => control.disabled));
    assert.equal(panel.querySelectorAll('button').length, 0);
    change(controls[0]);
    assert.equal(calls.length, 0);
  }
});

test('the model is not mutated', () => {
  const model = sampleModel();
  const before = structuredClone(model);
  const calls = [];
  const onChange = (path, value) => calls.push({ path, value });
  for (const selection of [null, { segment: 'mesh' }, { segment: 'gate' }, { segment: 'design' }]) {
    const panel = renderPropertiesPanel(doc, { model, schema: SCHEMA, selection, onChange, onRename() {}, onDelete() {} });
    for (const control of panel.querySelectorAll('input, textarea')) change(control, control.type === 'number' ? '2' : `${control.value}x`);
    for (const select of panel.querySelectorAll('select')) {
      if (select.options.length > 1) {
        select.selectedIndex = select.options.length - 1;
        change(select);
      }
    }
    for (const button of panel.querySelectorAll('button')) button.click();
  }
  assert.ok(calls.length > 10);
  assert.deepEqual(model, before);
});

// ─── The Executor box's lists (provider-model-picker.mjs) ────────────────────

// New Chat's source as it loads it: a catalog and the provider payloads.
const PICKER = {
  catalog: {
    models: ['auto', 'gpt-9-mini', 'opus-x', 'sonnet-x'],
    providersByModel: { 'gpt-9-mini': ['github-copilot'], 'opus-x': ['claude'], 'sonnet-x': ['claude'] },
    reasoningByModel: { 'gpt-9-mini': ['low', 'high'] },
    reasoningByProvider: { claude: { 'opus-x': ['low', 'high', 'xhigh'], 'sonnet-x': ['low'] } },
  },
  settings: { copilot: { enabled: true }, claude: { enabled: true }, claudeCloud: { enabled: true, models: ['cloud-1'] }, openai: { enabled: true } },
};
const optionTexts = (select) => [...select.options].map((option) => option.textContent);
const selectedText = (select) => select.options[select.selectedIndex]?.textContent;

test('the schema names create_session\'s modes for executor.mode', async () => {
  const { REMOTE_RELAY_MODES } = await import('../../../shared/remote-relay-contract.mjs');
  assert.deepEqual(SCHEMA.executorModes, [...REMOTE_RELAY_MODES]);
});

test('executor without the picker source: provider, model and effort stay text boxes; mode is a list', () => {
  const { panel } = render();
  for (const key of ['provider', 'model', 'effort']) {
    const node = field(panel, ['executor', key]);
    assert.ok(node.querySelector('input[type=text]'), key);
    assert.equal(node.querySelector('select'), null, key);
  }
  const mode = field(panel, ['executor', 'mode']).querySelector('select');
  assert.deepEqual(optionTexts(mode), [tEn('settingsPickers.pipeline.notSet'), ...SCHEMA.executorModes]);
});

test('executor with the picker: linked lists, (not set) first, picks committed as create_session\'s words', () => {
  const model = sampleModel();
  model.executor = { provider: 'claude', model: 'opus-x', effort: 'high' };
  const { panel, calls } = render({ model, picker: PICKER });
  const select = (key) => field(panel, ['executor', key]).querySelector('select');
  // Copilot, OpenAI and Claude are on, A to Z by name; no image provider and no Claude Cloud for a step.
  assert.deepEqual(optionTexts(select('provider')), [tEn('settingsPickers.pipeline.notSet'), 'Claude SDK', 'Copilot', 'OpenAI (BYOK)']);
  assert.equal(select('provider').value, 'claude');
  assert.deepEqual([...select('model').options].map((option) => option.value), ['', 'opus-x', 'sonnet-x']);
  assert.equal(select('model').value, 'opus-x');
  assert.deepEqual([...select('effort').options].map((option) => option.value), ['', 'low', 'high', 'xhigh']);
  assert.equal(select('effort').value, 'high');
  assert.equal(calls.length, 0, 'rendering changes nothing');
  // The help lines stay; the text hint does not.
  assert.ok(field(panel, ['executor', 'model']).querySelector('.pipeline-props-help'));
  assert.equal(field(panel, ['executor', 'model']).querySelector('.pipeline-props-hint'), null);

  choose(select('provider'), 'Copilot');
  choose(select('model'), select('model').options[2].textContent);
  choose(select('effort'), 'low');
  choose(select('effort'), tEn('settingsPickers.pipeline.notSet'));
  assert.deepEqual(calls, [
    // The provider takes model and effort along: Copilot lists neither, one edit of the map.
    { path: ['executor'], value: { provider: 'github' } },
    { path: ['executor', 'model'], value: 'sonnet-x' },
    { path: ['executor', 'effort'], value: 'low' },
    { path: ['executor', 'effort'], value: undefined },
  ]);
});

test('executor with the picker: a value the lists lack stays selected, marked, and is not rewritten', () => {
  const model = sampleModel();
  model.executor = { provider: 'copilot', model: 'retired-9', effort: 'turbo', mode: 'Agent' };
  const { panel, calls } = render({ model, picker: PICKER });
  const select = (key) => field(panel, ['executor', key]).querySelector('select');
  assert.equal(selectedText(select('provider')), tEn('settingsPickers.pipeline.unavailable', { value: 'copilot' }));
  assert.equal(select('provider').value, 'copilot');
  assert.equal(selectedText(select('model')), tEn('settingsPickers.pipeline.unavailable', { value: 'retired-9' }));
  assert.equal(selectedText(select('effort')), tEn('settingsPickers.pipeline.unavailable', { value: 'turbo' }));
  assert.equal(selectedText(select('mode')), tEn('settingsPickers.pipeline.unavailable', { value: 'Agent' }));
  assert.ok(field(panel, ['executor', 'model']).querySelector('.pipeline-props-picker-note').textContent.includes(tEn('settingsPickers.pipeline.unknownProvider', { provider: 'copilot' })));
  assert.equal(calls.length, 0);
});

test('executor with the picker: nothing set lists the default provider\'s models and says so', () => {
  const model = sampleModel();
  model.executor = {};
  const { panel } = render({ model, picker: PICKER });
  const node = field(panel, ['executor', 'model']);
  assert.deepEqual([...node.querySelector('select').options].map((option) => option.value), ['', 'auto', 'gpt-9-mini']);
  assert.equal(node.querySelector('select').value, '');
  assert.ok(node.querySelector('.pipeline-props-picker-note').textContent.includes(tEn('settingsPickers.pipeline.defaultProviderModels', { provider: 'Copilot' })));
  assert.ok(field(panel, ['executor', 'effort']).textContent.includes(tEn('settingsPickers.pipeline.pickModel')));
});

test('a segment\'s executor inherits the pipeline\'s provider and model; its (not set) names them', () => {
  const model = sampleModel();
  model.executor = { provider: 'claude', model: 'opus-x' };
  model.segments.design.executor = { effort: 'xhigh' };
  const { panel, calls } = render({ model, picker: PICKER, selection: { segment: 'design' } });
  const select = (key) => field(panel, ['segments', 'design', 'executor', key]).querySelector('select');
  assert.equal(selectedText(select('provider')), tEn('settingsPickers.pipeline.notSetInherited', { inherited: 'Claude SDK' }));
  assert.equal(selectedText(select('model')), tEn('settingsPickers.pipeline.notSetInherited', { inherited: 'opus-x' }));
  assert.deepEqual([...select('model').options].map((option) => option.value), ['', 'opus-x', 'sonnet-x']);
  assert.equal(select('effort').value, 'xhigh');
  choose(select('model'), select('model').options[2].textContent);
  assert.deepEqual(calls, [{ path: ['segments', 'design', 'executor', 'model'], value: 'sonnet-x' }]);
});

test('an executor on another relay: the lists are this relay\'s, and the model field says so', () => {
  const model = sampleModel();
  model.executor = { relay: 'relay-b', provider: 'claude' };
  const { panel } = render({ model, picker: PICKER });
  assert.match(field(panel, ['executor', 'model']).textContent, /The list is this relay's; relay relay-b may offer others\./);
  assert.match(field(panel, ['executor', 'provider']).textContent, /The list is this relay's; relay relay-b may offer others\./);
  const local = sampleModel();
  local.executor = { relay: 'this', provider: 'claude' };
  assert.doesNotMatch(field(render({ model: local, picker: PICKER }).panel, ['executor', 'model']).textContent, /may offer others/);
});

test('executor with the picker, read only: the lists are disabled', () => {
  const { panel, calls } = render({ picker: PICKER, readOnly: true });
  const selects = ['provider', 'model', 'effort', 'mode'].map((key) => field(panel, ['executor', key]).querySelector('select'));
  assert.ok(selects.every((select) => select && select.disabled));
  change(selects[0]);
  assert.equal(calls.length, 0);
});

test('a provider of the wrong kind is still shown as JSON with the picker', () => {
  const model = sampleModel();
  model.executor = { provider: 7 };
  const { panel } = render({ model, picker: PICKER });
  assert.equal(field(panel, ['executor', 'provider']).dataset.kind, 'json');
  assert.ok(field(panel, ['executor', 'model']).querySelector('select'));
});

test('a provider picked in the panel keeps a model and effort the new provider lists, and clears the rest in one edit', () => {
  const picker = {
    ...PICKER,
    catalog: { ...PICKER.catalog, providersByModel: { ...PICKER.catalog.providersByModel, 'sonnet-x': ['claude', 'claude-api'] }, reasoningByProvider: { ...PICKER.catalog.reasoningByProvider, 'claude-api': { 'sonnet-x': ['low'] } } },
    settings: { ...PICKER.settings, claudeApi: { enabled: true } },
  };
  const model = sampleModel();
  model.executor = { provider: 'claude', model: 'sonnet-x', effort: 'low', cwd: 'work' };
  const kept = render({ model, picker });
  choose(field(kept.panel, ['executor', 'provider']).querySelector('select'), 'Claude API');
  assert.deepEqual(kept.calls, [{ path: ['executor'], value: { provider: 'claude-api', model: 'sonnet-x', effort: 'low', cwd: 'work' } }]);

  const segment = sampleModel();
  segment.executor = { provider: 'claude', model: 'opus-x' };
  segment.segments.design.executor = { model: 'opus-x', effort: 'xhigh' };
  const cleared = render({ model: segment, picker, selection: { segment: 'design' } });
  choose(field(cleared.panel, ['segments', 'design', 'executor', 'provider']).querySelector('select'), 'Copilot');
  assert.deepEqual(cleared.calls, [{ path: ['segments', 'design', 'executor'], value: { provider: 'github' } }]);

  // (not set) with nothing else in the box: the executor map goes, no `executor: {}` stays.
  const lone = sampleModel();
  lone.segments.design.executor = { provider: 'claude' };
  const unset = render({ model: lone, picker, selection: { segment: 'design' } });
  const select = field(unset.panel, ['segments', 'design', 'executor', 'provider']).querySelector('select');
  choose(select, [...select.options][0].textContent);
  assert.deepEqual(unset.calls, [{ path: ['segments', 'design', 'executor'], value: undefined }]);
});

test('controls: one row per switch (key, type, title, default, Remove); Add switch; a rename goes to onRenameControl', () => {
  const model = { ...sampleModel(), controls: { window: { type: 'switch', title: 'Maintenance window', default: 'off' } } };
  const controlRenames = [];
  const { panel, calls } = render({ model, onRenameControl: (from, to) => controlRenames.push([from, to]) });
  const section = field(panel, ['controls']);
  assert.ok(section, 'the Controls section');
  const rows = section.querySelectorAll('.pipeline-props-control');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].querySelector('legend').textContent, 'window');
  assert.equal(field(panel, ['controls', 'window', 'title']).querySelector('input').value, 'Maintenance window');
  assert.equal(field(panel, ['controls', 'window', 'default']).querySelector('select').value, 'off');
  assert.ok(field(panel, ['controls', 'window', 'type']));

  choose(field(panel, ['controls', 'window', 'default']).querySelector('select'), 'on');
  assert.deepEqual(calls.at(-1), { path: ['controls', 'window', 'default'], value: 'on' });

  const key = rows[0].querySelector('.pipeline-props-control-key');
  change(key, 'bad key');
  assert.deepEqual(controlRenames, []);
  assert.notEqual(messageOf(rows[0]), '');
  change(key, 'maintenance');
  assert.deepEqual(controlRenames, [['window', 'maintenance']]);

  buttons(section, tEn('common.action.remove'))[0].click();
  assert.deepEqual(calls.at(-1), { path: ['controls', 'window'], value: undefined }, 'without onRemoveControl: the entry alone');
  const removed = [];
  const withHook = render({ model, onRemoveControl: (name) => removed.push(name) });
  buttons(field(withHook.panel, ['controls']), tEn('common.action.remove'))[0].click();
  assert.deepEqual(removed, ['window']);
  assert.equal(withHook.calls.length, 0);

  section.querySelector('.pipeline-props-add-key').value = 'window';
  buttons(section, tEn('pipelineEditor.controls.add'))[0].click();
  assert.match(messageOf(section), /already/);
  section.querySelector('.pipeline-props-add-key').value = 'reviewer';
  section.querySelector('.pipeline-props-add-title').value = 'Reviewer present';
  buttons(section, tEn('pipelineEditor.controls.add'))[0].click();
  assert.deepEqual(calls.at(-1), { path: ['controls', 'reviewer'], value: { type: 'switch', title: 'Reviewer present', default: 'off' } });
});

test('a wait_control gate\'s control is a select of the declared switches, not JSON; one not declared shows as unknown', () => {
  const model = {
    ...sampleModel(),
    controls: { window: { type: 'switch' }, reviewer: { type: 'switch' } },
    segments: { ...sampleModel().segments, hold: { type: 'wait_control', control: 'window' } },
  };
  const { panel, calls } = render({ model, selection: { segment: 'hold' } });
  const box = field(panel, ['segments', 'hold', 'control']);
  assert.equal(box.querySelector('.pipeline-props-json'), null, 'no JSON');
  const select = box.querySelector('select');
  assert.deepEqual([...select.options].map((option) => option.textContent), [tEn('pipelineEditor.value.notSet'), 'window', 'reviewer']);
  assert.equal(select.value, 'window');
  choose(select, 'reviewer');
  assert.deepEqual(calls.at(-1), { path: ['segments', 'hold', 'control'], value: 'reviewer' });
  const gone = render({ model: { ...model, segments: { ...model.segments, hold: { type: 'wait_control', control: 'slot' } } }, selection: { segment: 'hold' } });
  const options = [...field(gone.panel, ['segments', 'hold', 'control']).querySelector('select').options].map((option) => option.textContent);
  assert.deepEqual(options, [tEn('pipelineEditor.value.notSet'), 'window', 'reviewer', tEn('pipelineEditor.value.unknown', { value: 'slot' })]);
});

test('controls: none yet shows only the add row; read only shows the rows without buttons', () => {
  const empty = render();
  const section = field(empty.panel, ['controls']);
  assert.equal(section.querySelectorAll('.pipeline-props-control').length, 0);
  assert.equal(buttons(section, tEn('pipelineEditor.controls.add')).length, 1);
  const model = { ...sampleModel(), controls: { window: { type: 'switch', default: 'on' } } };
  const locked = render({ model, readOnly: true });
  const rows = field(locked.panel, ['controls']).querySelectorAll('.pipeline-props-control');
  assert.equal(rows.length, 1);
  assert.equal(buttons(locked.panel, tEn('pipelineEditor.controls.add')).length, 0);
  assert.equal(buttons(locked.panel, tEn('common.action.remove')).length, 0);
  for (const node of rows[0].querySelectorAll('input, select, textarea')) assert.equal(node.disabled, true, node.className);
});
