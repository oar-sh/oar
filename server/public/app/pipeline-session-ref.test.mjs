import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PIPELINE_RUN_PARAM,
  pipelineRunLink,
  pipelineSessionField,
  pipelineSessionRefAnswer,
  pipelineSessionRefText,
  readPipelineSessionRef,
} from './pipeline-session-ref.mjs';

// What pipeline-executors.mjs stores in conversations.pipeline_ref_json.
const STORED = { pipelineId: 'ppl_1', pipelineKey: 'nightly', runId: 'run_9', seq: 3, stepId: 'stp_2', segment: 'review' };
const READ = { pipelineId: 'ppl_1', pipelineKey: 'nightly', runId: 'run_9', run: 3, stepId: 'stp_2', segment: 'review' };

test('the stored reference reads as the answer shape, from its JSON text or the object', () => {
  assert.deepEqual(readPipelineSessionRef(JSON.stringify(STORED)), READ);
  assert.deepEqual(readPipelineSessionRef(STORED), READ);
  // An answer read again (a paired relay's row) stays the same.
  assert.deepEqual(readPipelineSessionRef(pipelineSessionRefAnswer(STORED)), READ);
  for (const none of [null, undefined, '', 'not json', '[]', 7, { pipelineId: 'ppl_1' }, { runId: 'run_9' }]) {
    assert.equal(readPipelineSessionRef(none), null, JSON.stringify(none));
  }
  assert.deepEqual(readPipelineSessionRef({ pipelineId: 'ppl_1', runId: 'run_9', seq: 0 }), { pipelineId: 'ppl_1', pipelineKey: 'ppl_1', runId: 'run_9', run: null, stepId: '', segment: '' });
});

test('its text reads "Pipeline <key>, run <n>, step <segment>" and its link opens the run', () => {
  assert.equal(pipelineSessionRefText(READ), 'Pipeline nightly, run 3, step review');
  assert.equal(pipelineSessionRefText({ ...READ, run: null, segment: '' }), 'Pipeline nightly');
  assert.equal(pipelineSessionRefText(null), '');
  assert.equal(PIPELINE_RUN_PARAM, 'run');
  assert.equal(pipelineRunLink(READ), '/?pipeline=ppl_1&run=run_9');
  assert.equal(pipelineRunLink(READ, 'https://relay-b.example.test/app/'), 'https://relay-b.example.test/?pipeline=ppl_1&run=run_9');
  assert.equal(pipelineRunLink({ ...READ, pipelineId: 'a b&c' }), '/?pipeline=a%20b%26c&run=run_9');
  assert.equal(pipelineRunLink(READ, 'not a url'), '/?pipeline=ppl_1&run=run_9');
  assert.equal(pipelineRunLink(null), '');
});

test('the answer field and read_session\'s `pipeline`', () => {
  assert.deepEqual(pipelineSessionRefAnswer(JSON.stringify(STORED)), { ...READ, text: 'Pipeline nightly, run 3, step review', link: '/?pipeline=ppl_1&run=run_9' });
  assert.equal(pipelineSessionRefAnswer(null), null);
  const answer = pipelineSessionRefAnswer(STORED);
  assert.deepEqual(pipelineSessionField({ pipelineRef: answer }, { url: 'https://relay-b.example.test' }), {
    pipeline: { ...answer, link: 'https://relay-b.example.test/?pipeline=ppl_1&run=run_9' },
  });
  assert.deepEqual(pipelineSessionField({ pipelineRef: answer }, { name: 'this' }), { pipeline: answer });
  assert.deepEqual(pipelineSessionField({ pipelineRef: null }), {});
  assert.deepEqual(pipelineSessionField(null), {});
});
