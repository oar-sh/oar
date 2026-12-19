// A pipeline gate's images inline (plan S4.3): the gate's image lines, read
// only on the relay's own pipeline cards, in the Inbox and the answer-there
// view; an image that does not load becomes its link.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { PIPELINE_CARD_IMAGES_MAX, PIPELINE_CARD_SYSTEM, appendPipelineCardImages, pipelineCardImages } from './pipeline-card-images.mjs';
import { buildAskCard } from './inbox-view.mjs';
import { buildAnswerThereCard } from './answer-there.js';
import { gateCard } from '../../services/pipeline-segments.mjs';

const doc = new JSDOM('<!doctype html><body></body>').window.document;
const SELF = { id: 'self', name: 'bench-relay', self: true, reachable: true };
const NOW = Date.parse('2026-03-02T12:00:00.000Z');

// The detail as the gate writes it.
const GATE_DETAIL = gateCard({
  run: { id: 'run_a1', seq: 7 },
  pipeline: { key: 'triage' },
  step: { segment: 'review' },
  segment: { options: ['approve', 'redo'] },
  inputs: {
    board: { relay: 'relay-a', path: '/home/dev/run/board.png', fileId: 'pf_abc' },
    sheets: [{ relay: 'relay-a', path: '/home/dev/run/s1.webp', fileId: 'pf_s1' }, { relay: 'relay-a', path: '/home/dev/run/s2.png' }],
    spec: { relay: 'relay-a', path: '/home/dev/run/spec.pdf', fileId: 'pf_pdf' },
    summary: 'looks fine',
  },
}).detail;

function card(extra = {}) {
  return {
    id: 'ask_1',
    kind: 'ask',
    session: { id: 'conv-1', title: 'Session 1', startedBy: 'owner' },
    question: 'Pipeline triage, run 7: review',
    options: ['approve', 'redo'],
    status: 'pending',
    createdAt: new Date(NOW - 60_000).toISOString(),
    detail: GATE_DETAIL,
    ...extra,
  };
}

test('the gate\'s image lines are read from a pipeline card, in detail order', () => {
  assert.equal(PIPELINE_CARD_SYSTEM, 'pipeline_hold');
  assert.deepEqual(pipelineCardImages(card({ system: 'pipeline_hold' })), [
    { port: 'board', name: 'board.png', url: '/api/pipelines/runs/run_a1/files/pf_abc' },
    { port: 'sheets', name: 's1.webp', url: '/api/pipelines/runs/run_a1/files/pf_s1' },
  ]);
  // An agent's question, another system card, or none: no images.
  for (const extra of [{}, { system: 'loop_guard' }, { system: 'pipeline_hold', detail: null }]) {
    assert.deepEqual(pipelineCardImages(card(extra)), [], JSON.stringify(extra));
  }
  assert.deepEqual(pipelineCardImages(null), []);
});

test('only the exact line on this relay\'s run file route is an image', () => {
  const lines = [
    'a (image): x.png /api/pipelines/runs/run_1/files/pf_1',
    'b (image): x.png https://evil.example/api/pipelines/runs/run_1/files/pf_1',
    'c (image): x.png //evil.example/api/pipelines/runs/run_1/files/pf_1',
    'd (image): x.png /api/pipelines/runs/run_1/files/pf_1?x=1',
    'e (image): x.png /api/pipelines/runs/../files/pf_1',
    'f (image): x.png /api/pipelines/runs/run%2F1/files/pf_1',
    'g (image): x.png /api/drives/file?path=C%3A%2Fx.png',
    ' h (image): x.png /api/pipelines/runs/run_1/files/pf_1',
    'i (image): x.png /api/pipelines/runs/run_1/files/pf_1 ',
    '1j (image): x.png /api/pipelines/runs/run_1/files/pf_1',
    'k: x.png /api/pipelines/runs/run_1/files/pf_1',
    'l (image):  /api/pipelines/runs/run_1/files/pf_1',
    'm (image): two words.png /api/pipelines/runs/run_1/files/pf_2',
  ];
  const found = pipelineCardImages({ system: 'pipeline_hold', detail: lines.join('\n') });
  assert.deepEqual(found.map((image) => image.port), ['a', 'm']);
  assert.equal(found[1].name, 'two words.png');
  const many = Array.from({ length: PIPELINE_CARD_IMAGES_MAX + 3 }, (_, n) => `p${n} (image): ${n}.png /api/pipelines/runs/run_1/files/pf_${n}`);
  assert.equal(pipelineCardImages({ system: 'pipeline_hold', detail: many.join('\n') }).length, PIPELINE_CARD_IMAGES_MAX);
});

test('the Inbox shows a pipeline card\'s images inline, outside the folded detail', () => {
  const built = buildAskCard(doc, card({ system: 'pipeline_hold' }), { relay: SELF, now: NOW });
  const images = [...built.querySelectorAll('.pipeline-card-images img')];
  assert.deepEqual(images.map((img) => [img.getAttribute('src'), img.getAttribute('alt'), img.getAttribute('loading')]), [
    ['/api/pipelines/runs/run_a1/files/pf_abc', 'board: board.png', 'lazy'],
    ['/api/pipelines/runs/run_a1/files/pf_s1', 'sheets: s1.webp', 'lazy'],
  ]);
  assert.equal(built.querySelector('details .pipeline-card-images'), null, 'not inside the folded detail');
  assert.deepEqual([...built.querySelectorAll('.pipeline-card-image figcaption')].map((node) => node.textContent), ['board: board.png', 'sheets: s1.webp']);
  // The detail text itself is unchanged.
  assert.equal(built.querySelector('.inbox-item-detail-text').textContent, GATE_DETAIL);
});

test('an agent\'s question with the same lines shows no image and no link', () => {
  const built = buildAskCard(doc, card(), { relay: SELF, now: NOW });
  assert.equal(built.querySelectorAll('img, a').length, 0);
  assert.equal(built.querySelector('.pipeline-card-images'), null);
  const there = buildAnswerThereCard(doc, card());
  assert.equal(there.querySelectorAll('img').length, 0);
});

test('the answer-there view shows the same images', () => {
  const there = buildAnswerThereCard(doc, card({ system: 'pipeline_hold' }));
  assert.deepEqual([...there.querySelectorAll('.pipeline-card-images img')].map((img) => img.getAttribute('src')), [
    '/api/pipelines/runs/run_a1/files/pf_abc',
    '/api/pipelines/runs/run_a1/files/pf_s1',
  ]);
});

test('an image that does not load becomes its plain link', () => {
  const parent = doc.createElement('div');
  assert.equal(appendPipelineCardImages(doc, parent, { system: 'pipeline_hold', detail: 'board (image): board.png /api/pipelines/runs/run_a1/files/pf_abc' }), 1);
  const img = parent.querySelector('img');
  img.dispatchEvent(new doc.defaultView.Event('error'));
  assert.equal(parent.querySelector('img'), null);
  const link = parent.querySelector('a');
  assert.equal(link.getAttribute('href'), '/api/pipelines/runs/run_a1/files/pf_abc');
  assert.equal(link.textContent, 'board.png');
  assert.equal(link.getAttribute('rel'), 'noopener');
  assert.equal(appendPipelineCardImages(doc, parent, { system: 'pipeline_hold', detail: 'no images' }), 0);
  assert.equal(parent.querySelectorAll('.pipeline-card-images').length, 1);
});
