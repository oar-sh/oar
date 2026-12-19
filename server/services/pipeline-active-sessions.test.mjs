import test from 'node:test';
import assert from 'node:assert/strict';
import { activePipelinesBySession, createPipelineActiveSessions } from './pipeline-active-sessions.mjs';

test('rows → per session: one entry per run, in row order, the key standing in for a missing one', () => {
  const map = activePipelinesBySession([
    { conversation_id: 'conv-a', run_id: 'run-1', seq: 3, pipeline_id: 'ppl-1', pipeline_key: 'render', title: 'Render sheets' },
    { conversation_id: 'conv-a', run_id: 'run-1', seq: 3, pipeline_id: 'ppl-1', pipeline_key: 'render', title: 'Render sheets' },
    { conversation_id: 'conv-a', run_id: 'run-7', seq: 1, pipeline_id: 'ppl-2', pipeline_key: null, title: null },
    { conversation_id: 'conv-b', run_id: 'run-1', seq: 3, pipeline_id: 'ppl-1', pipeline_key: 'render', title: '' },
    { conversation_id: '', run_id: 'run-9', seq: 1, pipeline_id: 'ppl-3' },
  ]);
  assert.deepEqual([...map.keys()], ['conv-a', 'conv-b']);
  assert.deepEqual(map.get('conv-a'), [
    { pipelineId: 'ppl-1', pipelineKey: 'render', title: 'Render sheets', runId: 'run-1', run: 3 },
    { pipelineId: 'ppl-2', pipelineKey: 'ppl-2', title: '', runId: 'run-7', run: 1 },
  ]);
  assert.equal(map.get('conv-b')[0].title, '');
});

test('a database without the pipeline tables answers nothing, and says so once', () => {
  const said = [];
  const db = { prepare() { throw new Error('no such table: pipeline_steps'); } };
  const active = createPipelineActiveSessions(db, { warn: (message) => said.push(message) });
  assert.equal(active.bySession().size, 0);
  assert.deepEqual(active.ofRun('run-1'), []);
  assert.equal(active.bySession().size, 0);
  assert.equal(said.length, 1);
});
