import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PLACEHOLDER_PROBLEMS,
  PLACEHOLDER_SECRET_NAME,
  fillPlaceholders,
  isFileRef,
  lookupPlaceholder,
  placeholderNames,
  renderPlaceholderValue,
  secretPlaceholderNames,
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
