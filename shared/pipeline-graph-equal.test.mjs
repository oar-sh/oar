import test from 'node:test';
import assert from 'node:assert/strict';

import { maintainerRefusedKeys, pipelineGraphDifference, pipelineGraphEqual } from './pipeline-graph-equal.mjs';

// A model as the parser gives it: a check routes back to its writer, a
// fanout and its join, a call of another pipeline.
const base = () => ({
  pipeline: 'demo',
  version: 1,
  title: 'Demo',
  inputs: [{ name: 'topic', type: 'text' }],
  triggers: [{ kind: 'manual' }],
  executor: { kind: 'temporary', provider: 'claude', tools: true },
  segments: {
    write: { type: 'agent', prompt: 'Write about {{topic}}.', inputs: { topic: 'inputs.topic' }, outputs: [{ name: 'draft', type: 'text' }] },
    review: { type: 'check', prompt: 'Is it good?', inputs: { draft: 'write.draft' }, on: { pass: 'split', fail: 'write' }, failure: { then: 'write' } },
    split: { type: 'fanout', inputs: { items: 'review.items' }, max_items: 10, max_parallel: 2 },
    each: { type: 'agent', prompt: 'One item.', inputs: { item: 'split.item' } },
    gather: { type: 'join', fanout: 'split', inputs: { all: 'each.result' } },
    call: { type: 'pipeline', pipeline: 'child', inputs: { topic: 'inputs.topic' } },
    route: { type: 'branch', inputs: { draft: 'write.draft' }, when: [{ if: { input: 'draft', contains: 'urgent' }, then: 'call' }], else: 'split' },
  },
});

const edit = (change) => {
  const model = base();
  change(model);
  return model;
};

test('graph equal: prompts, titles, the provider and max_parallel are no part of the graph', () => {
  assert.equal(pipelineGraphEqual(base(), base()), true);
  const fixed = edit((m) => {
    m.title = 'Demo, fixed';
    m.segments.write.prompt = 'Write a short text about {{topic}}.';
    m.segments.review.prompt = 'Check the facts.';
    m.executor.provider = 'openai-api';
    m.segments.split.max_parallel = 4;
    m.segments.each.executor = { provider: 'gemini' };
  });
  assert.equal(pipelineGraphDifference(base(), fixed), '');
});

test('graph changes: each part of the graph is named where it differs', () => {
  const cases = [
    [(m) => { m.segments.extra = { type: 'agent', prompt: 'x' }; }, 'segments'],
    [(m) => { m.segments.review.type = 'agent'; }, 'segments.review.type'],
    [(m) => { m.segments.review.inputs = { draft: 'inputs.topic' }; }, 'segments.review.inputs'],
    [(m) => { m.segments.write.outputs = [{ name: 'draft', type: 'json' }]; }, 'segments.write.outputs'],
    [(m) => { m.segments.review.on.fail = 'split'; }, 'segments.review.routes'],
    [(m) => { m.segments.review.failure.then = 'stop'; }, 'segments.review.routes'],
    [(m) => { m.segments.gather.fanout = 'other'; }, 'segments.gather.fanout'],
    [(m) => { m.segments.split.max_items = 20; }, 'segments.split.max_items'],
    [(m) => { m.segments.call.pipeline = 'other'; }, 'segments.call.pipeline'],
    // A branch's condition decides the route as much as its target does.
    [(m) => { m.segments.route.when[0].if = { input: 'draft', contains: 'later' }; }, 'segments.route.routes'],
    [(m) => { m.segments.route.when[0].then = 'split'; }, 'segments.route.routes'],
    [(m) => { m.segments.route.else = 'call'; }, 'segments.route.routes'],
    [(m) => { m.segments.call.relay = 'relay-b'; }, 'segments.call.pipeline'],
    [(m) => { m.segments.each.executor = { tools: 'decision' }; }, 'segments.each.executor'],
    [(m) => { m.executor.kind = 'spawned'; }, 'segments.write.executor'],
    [(m) => { m.inputs = [{ name: 'topic', type: 'json' }]; }, 'inputs'],
    // The file order decides which routes go back: a swap is a change.
    [(m) => { const { write, review, ...rest } = m.segments; m.segments = { review, write, ...rest }; }, 'segments'],
  ];
  for (const [change, where] of cases) assert.equal(pipelineGraphDifference(base(), edit(change)), where, String(change));
});

test('graph: a permanent executor\'s session id is part of it, a temporary one\'s stray session is not', () => {
  const permanent = edit((m) => { m.segments.each.executor = { kind: 'permanent', session: 'conv-1' }; });
  const moved = edit((m) => { m.segments.each.executor = { kind: 'permanent', session: 'conv-2' }; });
  assert.equal(pipelineGraphDifference(permanent, moved), 'segments.each.executor');
  assert.equal(pipelineGraphEqual(base(), edit((m) => { m.segments.each.executor = { session: 'conv-2' }; })), true);
});

test('refused keys: the header keys and each executor key are named, a prompt edit names none', () => {
  assert.deepEqual(maintainerRefusedKeys(base(), edit((m) => { m.segments.write.prompt = 'Better.'; m.title = 'New'; })), []);
  const header = edit((m) => {
    m.triggers = [{ kind: 'manual' }, { kind: 'schedule', cron: '0 * * * *' }];
    m.run = { concurrency: 2 };
    m.limits = { max_run_minutes: 10 };
    m.project = { key: 'alpha' };
    m.maintainer = { kind: 'spawned' };
    m.mirror = { path: 'demo.md' };
  });
  assert.deepEqual(maintainerRefusedKeys(base(), header), ['triggers', 'run', 'limits', 'project', 'maintainer', 'mirror']);
  const executors = edit((m) => {
    m.executor = { kind: 'permanent', session: 'conv-1', relay: 'relay-b', tools: false, provider: 'claude' };
    m.segments.each.executor = { tools: 'decision' };
  });
  assert.deepEqual(maintainerRefusedKeys(base(), executors), ['executor.relay', 'executor.tools', 'executor.kind', 'executor.session', 'segments.each.executor.tools']);
  // A permanent session id that changes, on a segment.
  const one = edit((m) => { m.segments.each.executor = { kind: 'permanent', session: 'conv-1' }; });
  const two = edit((m) => { m.segments.each.executor = { kind: 'permanent', session: 'conv-2' }; });
  assert.deepEqual(maintainerRefusedKeys(one, two), ['segments.each.executor.session']);
  // The provider or model is no refused key.
  assert.deepEqual(maintainerRefusedKeys(base(), edit((m) => { m.executor.provider = 'gemini'; m.segments.each.executor = { model: 'small' }; })), []);
});

test('refused keys: a new segment\'s executor keys count as changes; a new segment without them names none', () => {
  const added = edit((m) => { m.segments.extra = { type: 'agent', prompt: 'x', executor: { relay: 'relay-b', kind: 'spawned' } }; });
  assert.deepEqual(maintainerRefusedKeys(base(), added), ['segments.extra.executor.relay', 'segments.extra.executor.kind']);
  assert.deepEqual(maintainerRefusedKeys(base(), edit((m) => { m.segments.extra = { type: 'agent', prompt: 'x' }; })), []);
});
