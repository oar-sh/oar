// readRun's untrusted marks when they cannot be read: every input and output counts as marked.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createRunView } from './pipeline-run-view.mjs';

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const parseJson = (value, fallback = null) => {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
};

function viewOf({ runRevision }) {
  const run = { id: 'run_one', state: 'succeeded', inputs_json: JSON.stringify({ topic: 'tea' }), outputs_json: JSON.stringify({ page: 'p' }), trigger_json: '{}' };
  const rows = [
    { id: 'stp_a', segment: 'fetch', item_key: '', state: 'succeeded', inputs_json: null, outputs_json: JSON.stringify({ status: 200, body: 'b' }), handler_json: null },
    { id: 'stp_b', segment: 'write', item_key: '', state: 'succeeded', inputs_json: JSON.stringify({ page: 'b' }), outputs_json: JSON.stringify({ draft: 'd' }), handler_json: null },
    { id: 'stp_c', segment: 'note', item_key: '', state: 'succeeded', inputs_json: null, outputs_json: null, handler_json: null },
  ];
  return createRunView({
    repo: { stepsOfRun: () => rows },
    calls: null,
    text: (value) => (typeof value === 'string' ? value.trim() : ''),
    isMap,
    parseJson,
    loadRun: () => run,
    runView: (row) => ({ id: row.id, holds: [] }),
    stepView: (row) => ({ id: row.id, segment: row.segment, itemKey: row.item_key }),
    currentSteps: (all) => new Map(all.map((row) => [row.id, row])),
    graphOf: () => ({ segment: () => null }),
    runRevision,
    ENDED_RUN_STATES: ['succeeded'],
    CARD_HOLD_KINDS: [],
    PIPELINE_ENGINE_LIMITS: {},
  });
}

test('marks that cannot be read fail closed: every input and output of the run and its steps counts as untrusted', () => {
  const view = viewOf({ runRevision: () => { throw new Error('the revision is gone'); } });
  for (const shape of ['full', 'compact']) {
    const read = view.readRun('run_one', { view: shape });
    assert.deepEqual(read.run.untrusted, { inputs: ['topic'], outputs: ['page'] }, shape);
    const marks = Object.fromEntries(read.steps.map((step) => [step.segment, step.untrusted]));
    assert.deepEqual(marks, {
      fetch: { inputs: [], outputs: ['status', 'body'] },
      write: { inputs: ['page'], outputs: ['draft'] },
      note: undefined,
    }, shape);
  }
});
