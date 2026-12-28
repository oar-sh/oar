import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PLACEHOLDER_DEFAULT_MAX,
  PLACEHOLDER_PROBLEMS,
  PLACEHOLDER_SECRET_NAME,
  fillPlaceholders,
  isEmptyForDefault,
  isFileRef,
  lookupPlaceholder,
  placeholderNames,
  placeholderSyntaxProblems,
  renderPlaceholderValue,
  secretPlaceholderNames,
  PLACEHOLDER_RUN_FIELDS,
} from './pipeline-placeholders.mjs';

const scope = {
  inputs: { id: 'c-17', count: 3, on: false, refs: { relay: 'relay-a', path: '/home/dev/run/a.png', bytes: 10 }, nested: { a: [{ b: 'deep' }] } },
  upstream: {
    design: { sheet: { relay: 'relay-a', path: '/home/dev/run/sheet.png' }, facts: { size: 2 }, pictures: [{ relay: 'relay-a', path: '/x/1.png' }, { relay: 'relay-a', path: '/x/2.png' }] },
    notes: { text: 'see {{ secret.API_KEY }} and {{inputs.id}}' },
  },
  run: { id: 'run_1', marker: 'oar-run-7' },
};

test('inputs, upstream ports, paths and the run fill in one pass; spaces inside the braces are allowed', () => {
  const out = fillPlaceholders('id={{inputs.id}} n={{ inputs.count }} on={{inputs.on}} deep={{inputs.nested.a.0.b}} run={{run.id}}/{{ run.marker }}', scope);
  assert.deepEqual(out, { value: 'id=c-17 n=3 on=false deep=deep run=run_1/oar-run-7', problems: [], used: ['inputs.id', 'inputs.count', 'inputs.on', 'inputs.nested.a.0.b', 'run.id', 'run.marker'] });
});

test('{{ run.relay }}: the run\'s relay name as it is (spaces, other letters); an empty one takes a default; another run field stays a problem', () => {
  assert.deepEqual(PLACEHOLDER_RUN_FIELDS, ['id', 'marker', 'relay']);
  const named = { ...scope, run: { ...scope.run, relay: 'relay Ä 2' } };
  assert.deepEqual(fillPlaceholders('on {{ run.relay }}/{{run.relay}}', named), { value: 'on relay Ä 2/relay Ä 2', problems: [], used: ['run.relay'] });
  const blank = { ...scope, run: { ...scope.run, relay: '' } };
  assert.equal(fillPlaceholders('[{{ run.relay | default: "home" }}]', blank).value, '[home]');
  const other = fillPlaceholders('{{ run.relays }} {{ run.relay.name }} {{ run.host | default: "x" }}', named);
  assert.deepEqual(other.problems.map((p) => [p.code, p.name]), [
    [PLACEHOLDER_PROBLEMS.unknown, 'run.relays'],
    [PLACEHOLDER_PROBLEMS.unknown, 'run.relay.name'],
    [PLACEHOLDER_PROBLEMS.unknown, 'run.host'],
  ]);
});

test('a ref renders as its path, a list of refs one path per line, other objects as JSON', () => {
  assert.equal(fillPlaceholders('{{design.sheet}}', scope).value, '/home/dev/run/sheet.png');
  assert.equal(fillPlaceholders('{{inputs.refs}}', scope).value, '/home/dev/run/a.png');
  assert.equal(fillPlaceholders('{{design.pictures}}', scope).value, '/x/1.png\n/x/2.png');
  assert.equal(fillPlaceholders('{{design.facts}}', scope).value, '{"size":2}');
  assert.equal(renderPlaceholderValue([]), '[]');
  assert.equal(renderPlaceholderValue(Number.NaN), undefined);
  assert.equal(isFileRef({ path: '/a' }), false);
});

test('a filled value is never scanned again: an upstream text holding placeholders stays literal, secrets included', () => {
  const asked = [];
  const out = fillPlaceholders('note: {{notes.text}}', scope, { secret: (name) => { asked.push(name); return 'fake-value'; } });
  assert.equal(out.value, 'note: see {{ secret.API_KEY }} and {{inputs.id}}');
  assert.deepEqual([out.problems, out.used, asked], [[], ['notes.text'], []]);
});

test('an unknown name stays in the text and is reported once', () => {
  const out = fillPlaceholders('{{inputs.nope}} {{ inputs.nope }} {{design.nope}} {{run.other}} {{inputs}} {{inputs..id}} {{x}} {{inputs.id.length}}', scope);
  assert.equal(out.value, '{{inputs.nope}} {{ inputs.nope }} {{design.nope}} {{run.other}} {{inputs}} {{inputs..id}} {{x}} {{inputs.id.length}}');
  assert.deepEqual(out.problems.map((p) => [p.code, p.name]), [
    [PLACEHOLDER_PROBLEMS.unknown, 'inputs.nope'],
    [PLACEHOLDER_PROBLEMS.unknown, 'design.nope'],
    [PLACEHOLDER_PROBLEMS.unknown, 'run.other'],
    [PLACEHOLDER_PROBLEMS.unknown, 'inputs'],
    [PLACEHOLDER_PROBLEMS.unknown, 'inputs..id'],
    [PLACEHOLDER_PROBLEMS.unknown, 'x'],
    [PLACEHOLDER_PROBLEMS.unknown, 'inputs.id.length'],
  ]);
  assert.deepEqual(out.used, []);
});

test('no prototype walk: __proto__, constructor and inherited names have no value', () => {
  for (const name of ['inputs.__proto__', 'inputs.constructor', 'inputs.toString', 'design.constructor.name', 'run.constructor']) {
    assert.equal(lookupPlaceholder(name, scope), undefined, name);
  }
  const own = JSON.parse('{"__proto__": "own"}');
  assert.equal(fillPlaceholders('{{inputs.__proto__}}', { inputs: own }).value, 'own');
});

test('secrets: only with a resolver, a valid name, and a value that is set', () => {
  const without = fillPlaceholders('Bearer {{secret.API_KEY}}', scope);
  assert.equal(without.value, 'Bearer {{secret.API_KEY}}');
  assert.deepEqual(without.problems, [{ code: PLACEHOLDER_PROBLEMS.secretNotAllowed, name: 'secret.API_KEY', message: 'secrets are filled only in an http segment\'s url, headers and body' }]);

  const store = { API_KEY: 'fake-1' };
  const secret = (name) => store[name];
  const out = fillPlaceholders('{{secret.API_KEY}} {{ secret.UNSET }} {{secret.lower}}', scope, { secret });
  assert.equal(out.value, 'fake-1 {{ secret.UNSET }} {{secret.lower}}');
  assert.deepEqual(out.problems.map((p) => [p.code, p.name]), [
    [PLACEHOLDER_PROBLEMS.secretMissing, 'secret.UNSET'],
    [PLACEHOLDER_PROBLEMS.secretName, 'secret.lower'],
  ]);
  assert.deepEqual(out.used, ['secret.API_KEY']);
  assert.equal(PLACEHOLDER_SECRET_NAME.test('API_KEY'), true);
});

test('lists and maps fill deep (map keys stay), other values pass through, the input is not changed', () => {
  const value = { url: 'https://example.com/c/{{inputs.id}}', headers: { 'X-{{inputs.id}}': '{{run.id}}' }, argv: ['--id', '{{inputs.id}}', 7, null, true] };
  const before = JSON.stringify(value);
  const out = fillPlaceholders(value, scope);
  assert.deepEqual(out.value, { url: 'https://example.com/c/c-17', headers: { 'X-{{inputs.id}}': 'run_1' }, argv: ['--id', 'c-17', 7, null, true] });
  assert.equal(JSON.stringify(value), before);
  assert.equal(fillPlaceholders(42, scope).value, 42);
  const keyed = fillPlaceholders(JSON.parse('{"__proto__": "{{inputs.id}}"}'), scope).value;
  assert.deepEqual([Object.getPrototypeOf(keyed) === Object.prototype, Object.hasOwn(keyed, '__proto__'), keyed.__proto__], [true, true, 'c-17']);
});

test('placeholderNames and secretPlaceholderNames list each name once, in order', () => {
  const value = { a: '{{inputs.id}} {{secret.B}}', b: ['{{ secret.A }}', '{{secret.B}}', '{{ not a placeholder }}', '{{}}'] };
  assert.deepEqual(placeholderNames(value), ['inputs.id', 'secret.B', 'secret.A']);
  assert.deepEqual(secretPlaceholderNames(value), ['B', 'A']);
});

// {{ x | default: "..." }}: card ask_f15d9880d5d7 (missing, null, empty text, empty list or map).
const empties = { inputs: { blank: '', none: null, list: [], map: {}, zero: 0, no: false, spaces: '  ', id: 'c-17', items: ['a'] }, upstream: { design: {} }, run: { id: 'run_1', marker: 'm#1' } };

test('a default fills in for a missing, null, empty text, empty list or empty map value', () => {
  for (const name of ['inputs.absent', 'inputs.blank', 'inputs.none', 'inputs.list', 'inputs.map', 'inputs.items.5', 'design.verdict']) {
    assert.deepEqual(fillPlaceholders(`[{{ ${name} | default: "none" }}]`, empties), { value: '[none]', problems: [], used: [name] }, name);
  }
});

test('a present value wins over the default, 0, false and whitespace-only text too', () => {
  const out = fillPlaceholders('{{ inputs.zero | default: "x" }}/{{inputs.no|default:"x"}}/[{{ inputs.spaces |default : "x" }}]/{{ inputs.id | default: "x" }}', empties);
  assert.deepEqual(out, { value: '0/false/[  ]/c-17', problems: [], used: ['inputs.zero', 'inputs.no', 'inputs.spaces', 'inputs.id'] });
  assert.deepEqual([0, false, '  ', 'a', [0], { a: null }].map(isEmptyForDefault), [false, false, false, false, false, false]);
  assert.deepEqual([undefined, null, '', [], {}].map(isEmptyForDefault), [true, true, true, true, true]);
});

test('the default text: escapes, | and : inside the quotes, single braces, at most 200 characters', () => {
  assert.equal(fillPlaceholders('{{ inputs.blank | default: "a \\"b\\" c:d|e \\\\ {x}" }}', empties).value, 'a "b" c:d|e \\ {x}');
  assert.equal(fillPlaceholders('{{ inputs.blank | default: "" }}', empties).value, '');
  const longest = 'y'.repeat(PLACEHOLDER_DEFAULT_MAX);
  assert.equal(fillPlaceholders(`{{ inputs.blank | default: "${longest}" }}`, empties).value, longest);
  const tooLong = `{{ inputs.blank | default: "${longest}y" }}`;
  const out = fillPlaceholders(tooLong, empties);
  assert.equal(out.value, tooLong);
  assert.deepEqual(out.problems.map((problem) => problem.code), [PLACEHOLDER_PROBLEMS.syntax]);
});

test('the default is filled in one pass and goes in as written: never rescanned, never wrapped', () => {
  const wrapped = [];
  const wrap = (name, text) => { wrapped.push(name); return `<${text}>`; };
  const out = fillPlaceholders('{{ inputs.blank | default: "{run.id}" }} {{ inputs.id | default: "x" }}', empties, { wrap });
  assert.equal(out.value, '{run.id} <c-17>');
  assert.deepEqual(wrapped, ['inputs.id']);
  // A text holding {{ is no default: the outer form stays, only the inner placeholder fills.
  assert.equal(fillPlaceholders('{{ inputs.blank | default: "{{ run.id }}" }}', empties).value, '{{ inputs.blank | default: "run_1" }}');
});

test('a secret takes no default; an unknown run field gets none; names list without the filter', () => {
  const secret = fillPlaceholders('{{ secret.API_KEY | default: "anon" }}', empties, { secret: () => undefined });
  assert.equal(secret.value, '{{ secret.API_KEY | default: "anon" }}');
  assert.deepEqual(secret.problems, [{ code: PLACEHOLDER_PROBLEMS.syntax, name: 'secret.API_KEY', message: '{{ secret.API_KEY }}: a secret takes no default' }]);
  const run = fillPlaceholders('{{ run.relayname | default: "x" }}', empties);
  assert.deepEqual([run.value, run.problems.map((problem) => problem.code)], ['{{ run.relayname | default: "x" }}', [PLACEHOLDER_PROBLEMS.unknown]]);
  assert.deepEqual(placeholderNames('{{ inputs.a | default: "x" }} {{secret.B|default:""}}'), ['inputs.a', 'secret.B']);
});

test('placeholderSyntaxProblems: other filters, unquoted or unclosed texts, braces, too long, a secret default', () => {
  const texts = (value) => placeholderSyntaxProblems(value).map((problem) => problem.text);
  assert.deepEqual(texts(['{{ x | default: "ok" }}', '{{ x }}', 'a | b', '{{ not a placeholder }}']), []);
  assert.deepEqual(texts({ a: '{{ x | defaults: "y" }}', b: ['{{ x | default: y }}', '{{ x | upper }}', '{{ x | default: "a}}b" }}', '{{ x | default: "a" | default: "b" }}'] }), [
    '{{ x | defaults: "y" }}', '{{ x | default: y }}', '{{ x | upper }}', '{{ x | default: "a}}', '{{ x | default: "a" | default: "b" }}',
  ]);
  assert.deepEqual(placeholderSyntaxProblems('{{ secret.A | default: "" }}').map((problem) => problem.message), ['{{ secret.A }}: a secret takes no default']);
  assert.match(placeholderSyntaxProblems(`{{ x | default: "${'y'.repeat(PLACEHOLDER_DEFAULT_MAX + 1)}" }}`)[0].message, /longer than 200 characters/);
  // Only a bad default blocks (a run fails on it); other filters stay text in a run.
  const blocking = (value) => placeholderSyntaxProblems(value).map((problem) => problem.blocking);
  assert.deepEqual(blocking(['{{ x | upper }}', '{{ x | default: y }}', '{{ secret.A | default: "" }}', `{{ x | default: "${'y'.repeat(PLACEHOLDER_DEFAULT_MAX + 1)}" }}`]), [false, false, true, true]);
  assert.deepEqual(fillPlaceholders('A {{ x | upper }} B', { inputs: {} }).value, 'A {{ x | upper }} B');
});
