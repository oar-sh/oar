import test from 'node:test';
import assert from 'node:assert/strict';

import { parsePipelineText, validatePipelineText } from './pipeline-format.mjs';
import { markedOutputs, placeholderRef, promptRef, stepMarks, untrustedMarks, untrustedPlaceholders, untrustedReads, untrustedWarnings, upstreamMarkedRefs, UNTRUSTED_WARNING } from './pipeline-untrusted.mjs';

const header = (...body) => ['---', 'pipeline: triage', 'version: 1', ...body, '---', ''].join('\n');
const section = (key, prompt) => ['', `## ${key}`, '', prompt, ''].join('\n');
const modelOf = (text) => {
  const parsed = parsePipelineText(text);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  return parsed.model;
};
const codes = (text) => validatePipelineText(text).problems.map((problem) => problem.code);

// A forwarder's summary arrives as a marked input; the mail text is fetched over http.
const MAIL = header(
  'inputs:',
  '  - { name: summary, type: json, untrusted: true }',
  '  - { name: folder, type: text }',
  'segments:',
  '  fetch: { type: http, url: "https://mail.example.com/api/messages" }',
  '  sort:',
  '    type: agent',
  '    executor: { provider: claude, tools: decision }',
  '    inputs: { summary: inputs.summary, folder: inputs.folder }',
  '    outputs: [{ name: label, type: text }]',
  '  reply: { type: agent, inputs: { label: sort.label }, outputs: [{ name: text, type: text }] }',
) + section('sort', 'Label the mail {{ fetch.body.subject }} for {{ inputs.folder }}.');

test('marks: a marked input port, every http output; unmarked inputs and agent outputs stay unmarked', () => {
  const marks = untrustedMarks(modelOf(MAIL));
  assert.deepEqual(Object.fromEntries(marks), { 'inputs.summary': 'input', 'fetch.status': 'http', 'fetch.body': 'http' });
  // A child run's trigger names its fed-from-untrusted inputs: marked like the ports' own.
  assert.equal(untrustedMarks(modelOf(MAIL), { inputs: ['folder'] }).get('inputs.folder'), 'input');
  assert.equal(untrustedMarks(null).size, 0);
});

test('marks: every output of a step whose executor names MCP servers, the pipeline\'s or its own; [] on the segment unmarks', () => {
  const model = modelOf(header(
    'executor: { provider: claude, tools: decision, mcp: [docs] }',
    'segments:',
    '  look: { type: agent, outputs: [{ name: found, type: text }] }',
    '  own: { type: agent, executor: { provider: claude, tools: decision, mcp: [{ server: wiki, tools: [search] }] }, outputs: [{ name: page, type: text }] }',
    '  plain: { type: agent, executor: { provider: claude, tools: decision, mcp: [] }, inputs: { found: look.found }, outputs: [{ name: text, type: text }] }',
  ));
  const marks = Object.fromEntries(untrustedMarks(model));
  assert.equal(marks['look.found'], 'mcp');
  assert.equal(marks['own.page'], 'mcp');
  assert.equal('plain.text' in marks, false);
});

test('derived marks: fanout item, join list, pick value, and a chain of them', () => {
  const model = modelOf(header(
    'run: { max_steps: 8 }',
    'inputs:',
    '  - { name: mails, type: list, items: { type: json }, untrusted: true }',
    '  - { name: plain, type: list, items: { type: json } }',
    'segments:',
    '  split: { type: fanout, inputs: { items: inputs.mails } }',
    '  read: { type: agent, inputs: { mail: split.item }, outputs: [{ name: label, type: text }] }',
    '  gather: { type: join, fanout: split, inputs: { mails: split.item, labels: read.label } }',
    '  other: { type: fanout, inputs: { items: inputs.plain } }',
    '  fetch: { type: http, url: "https://api.example.com/x" }',
    '  choose: { type: pick, inputs: { a: fetch.body, b: other.index } }',
  ));
  const marks = untrustedMarks(model);
  assert.equal(marks.get('split.item'), 'input');
  assert.equal(marks.get('gather.mails'), 'input');
  assert.equal(marks.get('choose.value'), 'http');
  assert.equal(marks.get('choose.considered'), 'http');
  assert.equal(marks.has('choose.chosen'), false);
  // An agent's output is not marked, nor what is gathered from it, nor an unmarked list's item.
  assert.equal(marks.has('read.label'), false);
  assert.equal(marks.has('gather.labels'), false);
  assert.equal(marks.has('other.item'), false);
});

test('reads: inputs by port name, placeholders by their first two names; run and secret are no refs', () => {
  const model = modelOf(MAIL);
  const reads = untrustedReads(model.segments.sort, untrustedMarks(model));
  assert.deepEqual(reads, [
    { via: 'input', name: 'summary', ref: 'inputs.summary', source: 'input' },
    { via: 'placeholder', name: 'fetch.body.subject', ref: 'fetch.body', source: 'http' },
  ]);
  assert.equal(placeholderRef('run.id'), null);
  assert.equal(placeholderRef('secret.API_KEY'), null);
  assert.equal(placeholderRef('inputs'), null);
  assert.equal(placeholderRef('inputs.a.b'), 'inputs.a');
});

test('reads: {{ inputs.<port> }} reads what the step\'s port is wired from, not a pipeline input of that name', () => {
  const marks = new Map([['inputs.mail', 'input'], ['fetch.body', 'http']]);
  const segment = {
    type: 'agent',
    prompt: '{{ inputs.note }} {{ inputs.page.title }} {{ inputs.mail }} {{ inputs.gone }}',
    inputs: { note: 'inputs.mail', page: 'fetch.body', mail: 'inputs.folder' },
  };
  assert.deepEqual(untrustedReads(segment, marks).filter((read) => read.via === 'placeholder'), [
    { via: 'placeholder', name: 'inputs.note', ref: 'inputs.mail', source: 'input' },
    { via: 'placeholder', name: 'inputs.page.title', ref: 'fetch.body', source: 'http' },
  ]);
  assert.equal(promptRef(segment, 'inputs.mail'), 'inputs.folder');
  assert.equal(promptRef(segment, 'inputs.gone'), null);
  assert.equal(promptRef(segment, 'fetch.body.x'), 'fetch.body');
});

test('untrustedPlaceholders: the placeholders of any text of a segment that read a marked value, read as its prompt is', () => {
  const marks = new Map([['inputs.mail', 'input'], ['fetch.body', 'http']]);
  const segment = { type: 'agent', inputs: { model: 'inputs.mail', safe: 'inputs.folder' } };
  assert.deepEqual(untrustedPlaceholders(segment, marks, '{{ inputs.model }}-{{ fetch.body.m }}-{{ inputs.safe }}-{{ run.relay }}'), [
    { name: 'inputs.model', ref: 'inputs.mail', source: 'input' },
    { name: 'fetch.body.m', ref: 'fetch.body', source: 'http' },
  ]);
  assert.deepEqual(untrustedPlaceholders(segment, marks, 'claude-opus-5'), []);
  assert.deepEqual(untrustedPlaceholders(segment, new Map(), '{{ inputs.model }}'), []);
  assert.deepEqual(untrustedPlaceholders(segment, marks, undefined), []);
});

test('the warning: an agent or check reading untrusted text without tools: decision; a decision step gets none', () => {
  const model = modelOf(MAIL);
  assert.deepEqual(untrustedWarnings(model), []);
  const open = modelOf(MAIL.replace('    executor: { provider: claude, tools: decision }\n', ''));
  const warnings = untrustedWarnings(open);
  assert.deepEqual(warnings.map((warning) => [warning.code, warning.path.join('.')]), [[UNTRUSTED_WARNING, 'segments.sort']]);
  assert.match(warnings[0].message, /inputs\.summary, fetch\.body/);
  // It is a warning, not a problem: the pipeline stays usable.
  assert.deepEqual(validatePipelineText(MAIL.replace('    executor: { provider: claude, tools: decision }\n', '')).problems, []);
  // The pipeline's executor counts as the step's.
  const piped = modelOf(MAIL.replace('    executor: { provider: claude, tools: decision }\n', '').replace('inputs:\n', 'executor: { provider: claude, tools: decision }\ninputs:\n'));
  assert.deepEqual(untrustedWarnings(piped), []);
  const check = modelOf(header(
    'inputs:', '  - { name: body, type: text, untrusted: true }',
    'segments:', '  look: { type: check, executor: { tools: false }, inputs: { body: inputs.body } }',
  ) + section('look', 'Is {{ inputs.body }} fine?'));
  assert.deepEqual(untrustedWarnings(check).map((warning) => warning.code), [UNTRUSTED_WARNING]);
});

test('the port check: untrusted on a pipeline input; refused on a segment output, an http output and a pipeline output', () => {
  assert.deepEqual(codes(MAIL), []);
  assert.deepEqual(codes(header('inputs:', '  - { name: a, type: text, untrusted: yes }')), ['port_shape']);
  assert.deepEqual(codes(header('segments:', '  a: { type: agent, outputs: [{ name: x, type: text, untrusted: true }] }')), ['port_untrusted']);
  assert.ok(codes(header('segments:', '  f: { type: http, url: "https://api.example.com/", outputs: [{ name: x, type: text, untrusted: true }] }')).includes('port_untrusted'));
  assert.deepEqual(codes(header(
    'segments:', '  a: { type: agent, outputs: [{ name: x, type: text }] }',
    'outputs: [{ name: x, type: text, from: a.x, untrusted: true }]',
  )), ['port_untrusted']);
  // A segment input's long form takes no mark either.
  assert.deepEqual(codes(header(
    'inputs:', '  - { name: a, type: text }',
    'segments:', '  s: { type: agent, inputs: { a: { from: inputs.a, untrusted: true } } }',
  )), ['port_key']);
});

// Run time: a called pipeline's marked outputs (UNTRUSTED_OUTPUTS_STATE) as refs.
const CALLS = header(
  'inputs:',
  '  - { name: topics, type: list, items: { type: text } }',
  'segments:',
  '  call: { type: pipeline, pipeline: kid, inputs: { topic: inputs.topics } }',
  '  split: { type: fanout, inputs: { items: call.pages } }',
  '  read: { type: agent, inputs: { page: split.item, draft: call.draft }, outputs: [{ name: label, type: text }] }',
  '  gather: { type: join, fanout: split, inputs: { pages: split.item, labels: read.label } }',
  'outputs: [{ name: pages, type: json, from: gather.pages }, { name: labels, type: json, from: gather.labels }, { name: draft, type: text, from: call.draft }]',
);

test('run-time refs: a called pipeline\'s marked output is marked (call) and carries through fanout and join; refs of another shape are ignored', () => {
  const model = modelOf(CALLS);
  const marks = untrustedMarks(model, { refs: ['call.pages', 'inputs.topics', 'bad', 'a.b.c', 7] });
  assert.equal(marks.get('call.pages'), 'call');
  assert.equal(marks.get('split.item'), 'call');
  assert.equal(marks.get('gather.pages'), 'call');
  assert.equal(marks.has('call.draft'), false);
  assert.equal(marks.has('inputs.topics'), false, 'an input is marked through its own list, never through a ref');
  assert.equal(marks.has('gather.labels'), false);
  assert.deepEqual(markedOutputs(model, marks), ['pages']);
  assert.deepEqual(markedOutputs(model, untrustedMarks(model)), []);
  assert.deepEqual(stepMarks('read', model.segments.read, marks), { inputs: ['page'], outputs: [] });
  assert.deepEqual(stepMarks('call', model.segments.call, marks, ['pages', 9]), { inputs: [], outputs: ['pages'] });
  assert.equal(stepMarks('read', model.segments.read, untrustedMarks(model)), null);
});

test('stepMarks lists what a prompt placeholder reads: a marked ref by its ref, an inputs placeholder by its port only once', () => {
  const model = modelOf(CALLS);
  const marks = untrustedMarks(model, { refs: ['call.pages'] });
  const gate = { type: 'owner_gate', inputs: { draft: 'call.draft' }, prompt: 'Ship {{ call.pages.0 }} and {{ call.draft }}?' };
  assert.deepEqual(stepMarks('gate', gate, marks), { inputs: ['call.pages'], outputs: [] });
  const wired = { type: 'agent', inputs: { page: 'split.item' }, prompt: 'Read {{ inputs.page }} and {{ split.item }}.' };
  assert.deepEqual(stepMarks('read', wired, marks), { inputs: ['page', 'split.item'], outputs: [] });
  assert.equal(stepMarks('gate', { ...gate, prompt: 'Ship {{ call.draft }}?' }, marks), null);
});

test('upstreamMarkedRefs: the marked outputs of the steps a step sees, as upstreamOutputs picks them', () => {
  const steps = [
    { id: 's1', segment: 'call', state: 'succeeded', untrusted: { inputs: [], outputs: ['pages'] } },
    { id: 's2', segment: 'old', state: 'succeeded', superseded: true, untrusted: { outputs: ['x'] } },
    { id: 's3', segment: 'run', state: 'failed', untrusted: { outputs: ['y'] } },
    { id: 's4', segment: 'item', itemKey: 'split:0', state: 'succeeded', untrusted: { outputs: ['a'] } },
    { id: 's5', segment: 'item', itemKey: 'split:1', state: 'succeeded', untrusted: { outputs: ['b'] } },
    { id: 's6', segment: 'self', state: 'succeeded', untrusted: { outputs: ['z'] } },
  ];
  assert.deepEqual(upstreamMarkedRefs(steps, { id: 's6' }), ['call.pages']);
  assert.deepEqual(upstreamMarkedRefs(steps, { id: 's9', itemKey: 'split:1' }), ['call.pages', 'item.b', 'self.z']);
  assert.deepEqual(upstreamMarkedRefs(null, { id: 's9' }), []);
});
