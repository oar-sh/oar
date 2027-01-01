import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

import { PIPELINE_HOOK_SECRET_HEADER } from '../../services/pipeline-triggers.mjs';
import {
  PIPELINE_HOOK_SECRET_HEADER_NAME,
  PIPELINE_TRIGGERS_CSS,
  readRunInputs,
  renderRunForm,
  renderTriggersTab,
  runResultText,
} from './pipeline-triggers-view.mjs';

const { document: doc } = new JSDOM('<!doctype html><body></body>').window;

const PORTS = [
  { name: 'topic', type: 'text' },
  { name: 'count', type: 'number', default: 3 },
  { name: 'loud', type: 'boolean', required: false },
  { name: 'tags', type: 'list<text>', description: 'what to look at' },
];

test('the browser names the header the hook route reads', () => {
  assert.equal(PIPELINE_HOOK_SECRET_HEADER_NAME.toLowerCase(), PIPELINE_HOOK_SECRET_HEADER);
  assert.match(PIPELINE_TRIGGERS_CSS, /\.pipeline-run-form/);
});

test('the Run form reads its fields by port type; empty fields are left to the defaults', () => {
  assert.deepEqual(readRunInputs(PORTS, { topic: ' cats ', count: '5', loud: 'true', tags: '["a","b"]' }), {
    inputs: { topic: ' cats ', count: 5, loud: true, tags: ['a', 'b'] },
    problems: [],
  });
  assert.deepEqual(readRunInputs(PORTS, { topic: '', count: '' }), { inputs: {}, problems: [] });
  const bad = readRunInputs(PORTS, { count: 'many', loud: 'maybe', tags: '[oops' });
  assert.deepEqual(bad.inputs, {});
  assert.equal(bad.problems.length, 3);
  assert.match(bad.problems[2], /tags: JSON/);
});

test('the Run form: one field per port, kept values, busy and the answer', () => {
  const form = renderRunForm(doc, { ports: PORTS, values: { topic: 'x' } });
  assert.equal(form.dataset.pipelineRunForm, '1');
  assert.deepEqual([...form.querySelectorAll('[name]')].map((node) => [node.name, node.tagName.toLowerCase()]), [
    ['topic', 'input'], ['count', 'input'], ['loud', 'select'], ['tags', 'textarea'],
  ]);
  assert.equal(form.querySelector('[name="topic"]').value, 'x');
  assert.equal(form.querySelector('[name="count"]').placeholder, tEn('pipelines.run.defaultValue', { value: 3 }));
  assert.match(form.textContent, /topic \* \(text\)/);
  assert.match(form.textContent, /what to look at/);
  assert.ok(form.querySelector('[data-pipeline-run-cancel]'));
  const busy = renderRunForm(doc, { ports: [], busy: true, result: tEn('pipelines.run.resultStarted', { seq: 3 }), problems: ['nope'] });
  assert.equal(busy.querySelector('button[type="submit"]').disabled, true);
  assert.match(busy.textContent, new RegExp(escapeRe(tEn('pipelines.run.noInputs'))));
  assert.equal(busy.querySelector('.pipelines-problem').textContent, 'nope');
  assert.equal(busy.querySelector('.pipeline-run-result').textContent, tEn('pipelines.run.resultStarted', { seq: 3 }));
});

test('the hook name field has its visible name as its label', () => {
  const tab = renderTriggersTab(doc, { hooks: [] });
  doc.body.append(tab);
  try {
    const name = tab.querySelector('[data-pipeline-hook-form] input[name="name"]');
    assert.deepEqual([...name.labels].map((label) => label.textContent.trim()), [tEn('pipelines.triggers.hookName')]);
  } finally {
    tab.remove();
  }
});

test('a run answer in one line', () => {
  assert.equal(runResultText({ ok: true, run: { seq: 3, state: 'running' } }), tEn('pipelines.run.resultStarted', { seq: 3 })); // i18n-ignore: run state values are data
  assert.equal(runResultText({ ok: true, run: { seq: 4, state: 'queued' } }), tEn('pipelines.run.resultQueued', { seq: 4 })); // i18n-ignore: run state values are data
  assert.equal(runResultText({ ok: false, run: { seq: 5, state: 'skipped' }, reason: 'paused' }), tEn('pipelines.run.resultSkipped', { seq: 5, reason: 'paused' })); // i18n-ignore: 'skipped' is the run state
  assert.equal(runResultText({ ok: false, run: { seq: 6, state: 'skipped' }, problems: [{ message: 'topic is required' }] }), tEn('pipelines.run.resultSkipped', { seq: 6, reason: 'topic is required' })); // i18n-ignore: 'skipped' is the run state
});

test('the Triggers tab: live schedules, hooks with their address, the secret once, ignored counts', () => {
  const tab = renderTriggersTab(doc, {
    schedules: [
      { id: 's1', key: 'every:60', title: 'hourly', everyMinutes: 60, nextFireAt: '2026-01-01T10:00:00.000Z', firedCount: 2, skippedCount: 1 },
      { id: 's2', key: 'old', everyMinutes: 5, endedAt: '2026-01-01T00:00:00.000Z' },
    ],
    hooks: [{ id: 'hk_1', name: 'deploy', inUse: true, lastUsedAt: '2026-01-01T09:00:00.000Z' }, { id: 'hk_2', name: 'spare', inUse: false }],
    ignored: { 'event:turn_end': { count: 2, lastAt: 't1' }, 'event:turn_end#rate': { count: 7, lastAt: 't2' }, 'hourly#paused': { count: 3, lastAt: 't3' }, none: { count: 0 } },
    secret: { hookId: 'hk_1', name: 'deploy', secret: 'not-a-real-secret' },
    hookUrl: (id) => `https://relay.example.com/api/pipelines/hooks/${id}`,
  });
  const rows = [...tab.querySelectorAll('.pipeline-trigger-row')];
  assert.equal(rows.length, 3, 'one live schedule, two hooks');
  assert.match(rows[0].textContent, /hourly.*every 60 minutes.*fired 2 times.*1 skipped/);
  assert.match(rows[1].textContent, /POST https:\/\/relay\.example\.com\/api\/pipelines\/hooks\/hk_1/);
  assert.match(rows[2].textContent, /calls get 401/);
  assert.equal(tab.querySelector('.pipeline-secret').textContent, 'not-a-real-secret');
  assert.match(tab.querySelector('.pipeline-hook-secret').textContent, /X-OAR-Hook-Secret/);
  assert.ok(tab.querySelector('[data-pipeline-hook-secret-done]'));
  assert.deepEqual([...tab.querySelectorAll('[data-pipeline-hook-rotate]')].map((b) => b.dataset.pipelineHookRotate), ['hk_1', 'hk_2']);
  assert.deepEqual([...tab.querySelectorAll('[data-pipeline-hook-delete]')].map((b) => b.dataset.pipelineHookDelete), ['hk_1', 'hk_2']);
  assert.ok(tab.querySelector('[data-pipeline-hook-form] input[name="name"]'));
  assert.match(tab.textContent, new RegExp(escapeRe(tEn('pipelines.triggers.ignoredOwn', { name: 'event:turn_end', count: 2, time: 't1' }))));
  assert.match(tab.textContent, new RegExp(escapeRe(tEn('pipelines.triggers.ignoredRate', { name: 'event:turn_end', count: 7, time: 't2' }))));
  // Paused: the first trigger of a pause is a skipped run, the rest a count.
  assert.match(tab.textContent, new RegExp(escapeRe(tEn('pipelines.triggers.ignoredPaused', { name: 'hourly', count: 3, time: 't3' }))));
  assert.match(tab.textContent, new RegExp(escapeRe(tEn('pipelines.triggers.ignored'))));
  assert.doesNotMatch(tab.textContent, /none:/);

  const readOnly = renderTriggersTab(doc, { hooks: [{ id: 'hk_1', name: 'deploy', inUse: true }], readOnly: true });
  assert.equal(readOnly.querySelector('[data-pipeline-hook-rotate], [data-pipeline-hook-delete], [data-pipeline-hook-form]'), null);
  assert.match(renderTriggersTab(doc, {}).textContent, /None\..*No hooks yet/s);
  assert.match(renderTriggersTab(doc, { loading: true }).textContent, /Loading/);
  assert.match(renderTriggersTab(doc, { failed: 'HTTP 500' }).querySelector('.pipelines-problem').textContent, /HTTP 500/);
});

test('server text is drawn as text', () => {
  const tab = renderTriggersTab(doc, { hooks: [{ id: 'hk_1', name: '<img src=x onerror=alert(1)>', inUse: true }] });
  assert.equal(tab.querySelector('img'), null);
});
