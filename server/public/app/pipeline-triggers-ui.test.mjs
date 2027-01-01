import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';

import { createPipelineTriggerActions } from './pipeline-triggers-ui.mjs';

const { document } = new JSDOM('<!doctype html><body></body>').window;

function setup({ answers = {}, confirmed = true } = {}) {
  const calls = [];
  const state = { editor: { id: 'ppl_1', model: { inputs: [{ name: 'topic', type: 'text' }, { name: 'n', type: 'number' }, { name: 'tags', type: 'list<text>' }] } }, paints: 0 };
  const actions = createPipelineTriggerActions({
    request: async (method, url, body) => {
      calls.push([method, url, body]);
      return answers[`${method} ${url}`] || { ok: true, body: { ok: true } };
    },
    pipelineUrl: (id, rest = '') => `/api/pipelines/${id}${rest}`,
    editor: () => state.editor,
    renderNow: () => { state.paints += 1; },
    confirm: () => confirmed,
    origin: () => 'https://relay.example.com',
    doc: () => document,
  });
  const at = (selector) => (wanted) => (wanted === selector ? {} : null);
  return { actions, calls, state, at };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('Run… opens the form, Start sends the typed inputs, the answer shows; Close drops it', async () => {
  const { actions, calls, state, at } = setup({
    answers: { 'POST /api/pipelines/ppl_1/runs': { ok: true, body: { ok: true, run: { seq: 2, state: 'queued' } } } }, // i18n-ignore: run state value as data
  });
  assert.equal(actions.runForm(), null);
  assert.equal(actions.click(at('[data-pipeline-run]')), true);
  const form = actions.runForm();
  document.body.replaceChildren(form);
  form.elements.topic.value = 'cats';
  assert.equal(actions.input(form.elements.topic), true);
  assert.deepEqual(state.editor.run.values, { topic: 'cats' });
  form.elements.n.value = '4';
  assert.equal(actions.submit(form), true);
  await settle();
  assert.deepEqual(calls, [['POST', '/api/pipelines/ppl_1/runs', { inputs: { topic: 'cats', n: 4 } }]]);
  assert.equal(state.editor.run.result, tEn('pipelines.run.resultQueued', { seq: 2 }));
  assert.equal(actions.click(at('[data-pipeline-run-cancel]')), true);
  assert.equal(state.editor.run, null);
  assert.equal(actions.click(() => null), false, 'other clicks pass through');
});

test('a bad field is refused before any request; a refusal shows its problems', async () => {
  const { actions, calls, state, at } = setup({
    answers: { 'POST /api/pipelines/ppl_1/runs': { ok: false, error: 'The pipeline is a draft', details: { problems: [{ message: 'not active' }] } } },
  });
  actions.click(at('[data-pipeline-run]'));
  let form = actions.runForm();
  form.elements.tags.value = '[oops';
  actions.submit(form);
  await settle();
  assert.deepEqual(calls, []);
  assert.deepEqual(state.editor.run.problems, [tEn('pipelines.run.needJson', { name: 'tags', type: 'list<text>' })]);
  form = actions.runForm();
  form.elements.tags.value = '["a"]';
  actions.submit(form);
  await settle();
  assert.deepEqual(state.editor.run.problems, ['The pipeline is a draft', 'not active']);
});

test('hooks: make one shows its secret once, rotate asks first, Done hides the secret', async () => {
  const hook = { id: 'hk_1', name: 'deploy', inUse: false };
  const { actions, calls, state, at } = setup({
    answers: {
      'POST /api/pipelines/ppl_1/hooks': { ok: true, body: { ok: true, hook, secret: 'not-a-real-secret' } },
      'GET /api/pipelines/ppl_1/triggers': { ok: true, body: { ok: true, schedules: [], hooks: [hook], ignored: {} } },
    },
  });
  const form = document.createElement('form');
  form.dataset.pipelineHookForm = '1';
  form.innerHTML = '<input name="name" value="deploy">';
  assert.equal(actions.submit(form), true);
  await settle();
  await settle();
  assert.deepEqual(calls.map(([method, url]) => `${method} ${url}`), ['POST /api/pipelines/ppl_1/hooks', 'GET /api/pipelines/ppl_1/triggers']);
  assert.equal(state.editor.triggers.secret.secret, 'not-a-real-secret');
  const tab = actions.body();
  assert.match(tab.textContent, /POST https:\/\/relay\.example\.com\/api\/pipelines\/hooks\/hk_1/);
  assert.equal(tab.querySelector('.pipeline-secret').textContent, 'not-a-real-secret');
  actions.click(at('[data-pipeline-hook-secret-done]'));
  assert.equal(state.editor.triggers.secret, null);
});

test('a hook action the person does not confirm sends nothing', async () => {
  const { actions, calls } = setup({ confirmed: false });
  const node = { dataset: { pipelineHookDelete: 'hk_1' } };
  assert.equal(actions.click((selector) => (selector === '[data-pipeline-hook-delete]' ? node : null)), true);
  await settle();
  assert.deepEqual(calls, []);
});
