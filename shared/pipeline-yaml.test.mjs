import test from 'node:test';
import assert from 'node:assert/strict';

import { YAML_MAX_DEPTH, YamlSubsetError, parseYamlSubset, writeYamlSubset, yamlDepthOf, yamlLineOf } from './pipeline-yaml.mjs';

const read = (text) => parseYamlSubset(text).value;
const lines = (...parts) => parts.join('\n');

/** The error a text is refused with: { line, message }. */
function refused(text, options) {
  try {
    parseYamlSubset(text, options);
  } catch (error) {
    assert.ok(error instanceof YamlSubsetError, `expected a YamlSubsetError, got ${error}`);
    return { line: error.line, column: error.column, message: error.message };
  }
  return assert.fail(`the text was read, but should be refused:\n${text}`);
}

test('plain scalars: null, booleans, decimal numbers, everything else text', () => {
  assert.deepEqual(read(lines(
    'a: null',
    'b: ~',
    'c:',
    'd: true',
    'e: false',
    'f: 12',
    'g: -3.5',
    'h: 1e3',
    'i: 0',
    'j: yes',
    'k: on',
    'l: 1.2.3',
    'm: 2026-12-17',
    'n: characters/{{inputs.id}}',
    'o: http://example.com/a?b=c',
    'p: a text with  spaces   # and a comment',
  )), {
    a: null, b: null, c: null, d: true, e: false, f: 12, g: -3.5, h: 1000, i: 0, j: 'yes', k: 'on', l: '1.2.3',
    m: '2026-12-17', n: 'characters/{{inputs.id}}', o: 'http://example.com/a?b=c', p: 'a text with  spaces',
  });
});

test('quoted scalars: escapes in double quotes, doubled quotes in single quotes', () => {
  assert.deepEqual(read(lines(
    'a: "tab\\there \\"quoted\\" back\\\\slash \\u00e9 \\x41 \\U0001F600 \\/ \\0"',
    'b: \'it\'\'s # not a comment\'',
    'c: "true"',
    'd: \'12\'',
    'e: ""',
    '"a key: with colon": 1',
    '\'single\': 2',
  )), {
    a: 'tab\there "quoted" back\\slash é A \u{1F600} / \0',
    b: 'it\'s # not a comment',
    c: 'true',
    d: '12',
    e: '',
    'a key: with colon': 1,
    single: 2,
  });
});

test('block maps and lists nest by indentation; a list may stand at its key\'s indentation', () => {
  assert.deepEqual(read(lines(
    'executor:',
    '  kind: temporary',
    '  nested:',
    '    deep: 1',
    'triggers:',
    '  - manual',
    '  - schedule',
    'same:',
    '- a',
    '- b',
    'ports:',
    '  - name: id',
    '    type: text',
    '    constraints:',
    '      pattern: "^[a-z]+$"',
    '  - name: refs',
    '    type: folder',
    '  -',
    '    name: below',
    '  - - x',
    '    - y',
    '  - { name: flow }',
    'last: done',
  )), {
    executor: { kind: 'temporary', nested: { deep: 1 } },
    triggers: ['manual', 'schedule'],
    same: ['a', 'b'],
    ports: [
      { name: 'id', type: 'text', constraints: { pattern: '^[a-z]+$' } },
      { name: 'refs', type: 'folder' },
      { name: 'below' },
      ['x', 'y'],
      { name: 'flow' },
    ],
    last: 'done',
  });
});

test('flow maps and lists, nested and over several lines, with comments', () => {
  assert.deepEqual(read(lines(
    'inputs:  { refs: inputs.refs, n: 2, ok: true, none: null, empty: }',
    'command: ["python", "scripts/s3_mesh.py", "--id", "{{inputs.id}}"]',
    'port: { name: id, type: text, constraints: { pattern: "^[a-z0-9-]+$" }, tags: [a, b,], }',
    'long: [',
    '  one,   # the first',
    '  { two: 2 },',
    '  "three"',
    ']   # closed',
    'json: {"a":1, "b": [true, false]}',
    'after: 1',
  )), {
    inputs: { refs: 'inputs.refs', n: 2, ok: true, none: null, empty: null },
    command: ['python', 'scripts/s3_mesh.py', '--id', '{{inputs.id}}'],
    port: { name: 'id', type: 'text', constraints: { pattern: '^[a-z0-9-]+$' }, tags: ['a', 'b'] },
    long: ['one', { two: 2 }, 'three'],
    json: { a: 1, b: [true, false] },
    after: 1,
  });
});

test('block strings: literal and folded, with clip, strip and keep', () => {
  assert.deepEqual(read(lines(
    'clip: |',
    '  line one',
    '    indented',
    '',
    '  line three',
    '',
    'strip: |-',
    '  no line end',
    'keep: |+',
    '  kept',
    '',
    '',
    'folded: >',
    '  these lines',
    '  are one',
    '',
    '  a new paragraph',
    '    kept as it is',
    '  and on',
    'foldstrip: >-',
    '  a',
    '  b',
    'list:',
    '  - |',
    '    in a list',
    'end: 1',
  )), {
    clip: 'line one\n  indented\n\nline three\n',
    strip: 'no line end',
    keep: 'kept\n\n\n',
    folded: 'these lines are one\na new paragraph\n  kept as it is\nand on\n',
    foldstrip: 'a b',
    list: ['in a list\n'],
    end: 1,
  });
});

test('comments and blank lines are skipped; an empty text is an empty map', () => {
  assert.deepEqual(read(''), {});
  assert.deepEqual(read('# only a comment\n\n'), {});
  assert.deepEqual(read(lines('# top', '', 'a: 1   # trailing', '  # indented comment', 'b: "x # y"', '')), { a: 1, b: 'x # y' });
});

test('every entry knows its lines: lineOf follows keys and list indexes', () => {
  const doc = parseYamlSubset(lines(
    'pipeline: demo',
    '# about the segments',
    'segments:',
    '  design:',
    '    type: agent',
    '    inputs: { refs: inputs.refs }',
    '  mesh:',
    '    type: script',
    'inputs:',
    '  - { name: id, type: text }',
    '  - name: refs',
    '    type: folder',
  ), { firstLine: 2 });
  assert.equal(yamlLineOf(doc, ['pipeline']), 2);
  assert.equal(yamlLineOf(doc, ['segments']), 4);
  assert.equal(yamlLineOf(doc, ['segments', 'design', 'type']), 6);
  // Inside a flow map the line is that of the entry holding it.
  assert.equal(yamlLineOf(doc, ['segments', 'design', 'inputs', 'refs']), 7);
  assert.equal(yamlLineOf(doc, ['segments', 'mesh']), 8);
  assert.equal(yamlLineOf(doc, ['inputs', 0]), 11);
  assert.equal(yamlLineOf(doc, ['inputs', 1, 'type']), 13);
  assert.equal(yamlLineOf(doc, ['nothing']), null);
  assert.equal(yamlLineOf(doc, []), null);
  // The comment above an entry belongs to it.
  const segments = doc.node.entries.find((entry) => entry.key === 'segments');
  assert.deepEqual([segments.first, segments.line, segments.last], [1, 2, 7]);
});

test('refused, each with its line: what is outside the subset', () => {
  const cases = [
    [lines('a: 1', 'b: &anchor x'), 2, /anchors/],
    [lines('a: 1', 'b: *alias'), 2, /aliases/],
    [lines('a: !tag x'), 1, /tags/],
    [lines('a: 1', '&k b: 2'), 2, /anchors, aliases and tags/],
    [lines('a: 1', '---', 'b: 2'), 2, /second document/],
    [lines('a: 1', '...'), 2, /second document/],
    [lines('%YAML 1.2', 'a: 1'), 1, /directives/],
    [lines('a:', '\tb: 1'), 2, /tab/],
    [lines('? complex', ': value'), 1, /complex keys/],
    [lines('base: { a: 1 }', 'other:', '  <<: 1'), 3, /merge keys/],
    [lines('a: |2', '  text'), 1, /indentation indicators/],
    [lines('a: 1', 'a: 2'), 2, /"a" is here twice/],
    [lines('m: { x: 1, x: 2 }'), 1, /"x" is here twice/],
    [lines('a:', '  1: one'), 2, /whole number/],
    [lines('__proto__: 1'), 1, /__proto__/],
    [lines('a: 1', 'b: 0x1F'), 2, /outside the subset/],
    [lines('a: 1_000'), 1, /outside the subset/],
    [lines('a: +1'), 1, /outside the subset/],
    [lines('a: 007'), 1, /outside the subset/],
    [lines('a: .5'), 1, /outside the subset/],
    [lines('a: .inf'), 1, /outside the subset/],
    [lines('a: True'), 1, /outside the subset/],
    [lines('a: NULL'), 1, /outside the subset/],
    [lines('l: [1, 0o17]'), 1, /outside the subset/],
    [lines('a: @home'), 1, /cannot start with @/],
    [lines('a: `x`'), 1, /cannot start with `/],
    [lines('a: - b'), 1, /list item cannot start here/],
  ];
  for (const [text, line, pattern] of cases) {
    const error = refused(text);
    assert.equal(error.line, line, `${JSON.stringify(text)}: ${error.message}`);
    assert.match(error.message, pattern, JSON.stringify(text));
  }
});

test('refused, each with its line: what is broken', () => {
  const cases = [
    [lines('a: 1', 'just some text'), 2, /expected a "key: value" line/],
    [lines('a: first line', '  second line'), 2, /unexpected indentation/],
    [lines('a:', '    b: 1', '  c: 2'), 3, /unexpected indentation/],
    [lines('a: 1', '  b: 2'), 2, /unexpected indentation/],
    [lines(' a: 1'), 1, /first column/],
    [lines('a: "open'), 1, /not closed on its line/],
    [lines('a: \'open'), 1, /not closed on its line/],
    [lines('a: "bad \\q escape"'), 1, /unknown escape/],
    [lines('a: "x" y'), 1, /unexpected text after the value/],
    [lines('a: [1, 2] x'), 1, /unexpected text after the value/],
    [lines('a: 1', 'b: { x: 1', 'c: 2'), 3, /expected , or \}/],
    [lines('a: [1, 2'), 1, /not closed/],
    [lines('a: { x }'), 1, /expected "key: value"/],
    [lines('a: [x: 1]'), 1, /colon followed by a space/],
    [lines('a: b: c'), 1, /colon followed by a space/],
    [lines('a: {{inputs.id}}'), 1, /expected "key: value"/],
    [lines('a: [ {{x}} ]'), 1, /expected "key: value"/],
    [lines('a: [a{b]'), 1, /brackets or braces/],
    [lines(': 1'), 1, /key is missing/],
    [lines('a: |', '    deep', '  shallow'), 3, /indented less than the block string/],
    [lines('a: | text'), 1, /only - or \+ may follow/],
    [lines('- a', 'b: 1'), 2, /after a list/],
    [lines('a:', '  - x', '  y: 1'), 3, /unexpected indentation|"key: value"/],
    [lines('a: }'), 1, /unexpected \}/],
  ];
  for (const [text, line, pattern] of cases) {
    const error = refused(text);
    assert.equal(error.line, line, `${JSON.stringify(text)}: ${error.message}`);
    assert.match(error.message, pattern, JSON.stringify(text));
  }
});

test('firstLine moves the error lines to the file\'s numbering; a column is told where known', () => {
  const error = refused(lines('a: 1', 'b:   *x'), { firstLine: 2 });
  assert.equal(error.line, 3);
  assert.equal(error.column, 6);
});

test('writing: what is written reads back as the same value', () => {
  const values = [
    {},
    { a: null, b: true, c: false, d: 0, e: -1.5, f: 1e21, g: 1e-7, h: -0 },
    { text: 'plain', spaced: 'two words', empty: '', number: '12', bool: 'true', nul: 'null', tilde: '~', hex: '0x1F', word: 'True', dot5: '.5' },
    { colon: 'a: b', hash: 'a #b', lead: ' lead', trail: 'trail ', dash: '- x', quote: 'say "hi"', single: 'it\'s', back: 'a\\b', star: '*x', amp: '&x', bang: '!x', at: '@x', pct: '%x', q: '? x', pipe: '| x', gt: '> x' },
    { braces: '{{inputs.id}}', pattern: '^[a-z0-9-]+$', comma: 'a, b', url: 'http://example.com/x?y=1#z', unicode: 'grüße \u{1F600}', control: 'a\u0001b\tc' },
    { multi: 'line one\nline two\n', strip: 'a\nb', keep: 'a\nb\n\n\n', blankInside: 'a\n\nb\n', indented: 'a\n  b\n', leadSpace: ' a\nb', leadBreak: '\na', onlyBreaks: '\n\n', cr: 'a\r\nb', spaces: 'a\n   \nb' },
    { list: [], map: {}, nested: { list: [1, 'two', [3, [4]], { five: 5 }], deep: { deeper: { deepest: [] } } } },
    { 'key with space': 1, 'key: colon': 2, '': 3, '#hash': 4, '-dash': 5, 'a.b/c-d': 6, true: 7, null: 8 },
    {
      long: Array.from({ length: 30 }, (_, i) => `item number ${i}`),
      ports: [
        { name: 'id', type: 'text', required: true, constraints: { pattern: '^[a-z0-9-]+$' }, description: 'a long description that makes the entry go past the width of one line easily' },
        { name: 'refs', type: 'folder' },
        { multi: 'x\ny\n', after: [1, 2] },
      ],
      matrix: [[1, 2], Array.from({ length: 40 }, (_, i) => `cell ${i}`), []],
    },
  ];
  for (const value of values) {
    const text = writeYamlSubset(value);
    assert.deepEqual(read(text), value, text);
    // Written once more from what was read, with or without the base, it is the same text.
    assert.equal(writeYamlSubset(read(text)), text);
    assert.equal(writeYamlSubset(read(text), { base: parseYamlSubset(text) }), text);
  }
});

test('writing: generated values of every shape read back the same', () => {
  // A small fixed-seed generator, so a failure shows the same value again.
  let seed = 20261217;
  const next = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const atoms = ['', 'a', 'two words', 'x: y', '# c', 'true', '1', '-', '--- x', 'tab\there', 'line\nbreak', 'a\n b\n\n', '{', '[x]', 'k,', '"', '\'', '\\', '  ', 'ä', 'on', '1e3', '.x', 'a.b'];
  const scalar = () => [null, true, false, next(1000) - 500, next(1000) / 8, atoms[next(atoms.length)]][next(6)];
  const key = () => ['a', 'b', 'key', 'with space', 'k:v', 'x-y', '_z', 'q.r', '{', atoms[next(atoms.length)] + 'k'][next(10)];
  const make = (depth) => {
    const kind = depth > 3 ? 0 : next(4);
    if (kind === 0 || kind === 1) return scalar();
    if (kind === 2) return Array.from({ length: next(5) }, () => make(depth + 1));
    const out = {};
    for (let i = next(5); i > 0; i -= 1) out[key()] = make(depth + 1);
    return out;
  };
  for (let round = 0; round < 300; round += 1) {
    const value = { root: make(0), other: make(1), segments: { one: make(1) } };
    const block = (path) => path.length === 1 || (path.length === 2 && path[0] === 'segments');
    const text = writeYamlSubset(value, { block });
    assert.deepEqual(read(text), value, text);
  }
});

test('writing: the layout: top-level maps as blocks, small maps and lists on one line', () => {
  assert.equal(writeYamlSubset({
    pipeline: 'demo',
    run: { autostart: true, parallel: 1 },
    triggers: ['manual'],
    inputs: [{ name: 'id', type: 'text' }],
    note: 'first\nsecond\n',
    segments: { design: { type: 'agent', inputs: { refs: 'inputs.refs' } } },
  }, { block: (path) => path.length === 1 || (path.length === 2 && path[0] === 'segments') }), lines(
    'pipeline: demo',
    'run:',
    '  autostart: true',
    '  parallel: 1',
    'triggers: [manual]',
    'inputs: [{ name: id, type: text }]',
    'note: |',
    '  first',
    '  second',
    'segments:',
    '  design:',
    '    type: agent',
    '    inputs: { refs: inputs.refs }',
  ));
});

test('writing over a base: unchanged entries keep their lines and comments; changed ones are written anew', () => {
  const text = lines(
    '# The character pipeline.',
    'pipeline:   demo        # its key',
    '',
    '# How it runs.',
    'run:',
    '  autostart: true   # starts by itself',
    '  # one at a time',
    '  parallel: 1',
    'inputs:',
    '  - { name: id,   type: text }   # odd spacing stays',
    'segments:',
    '  # the first step',
    '  design:',
    '    type: agent',
    '    inputs:  { refs: inputs.refs }',
    '  mesh:',
    '    type: script',
    '# the end',
    '',
  );
  const base = parseYamlSubset(text);
  // Nothing changed: the same text.
  assert.equal(writeYamlSubset(base.value, { base }), text);

  // One nested value changes: only its line is rewritten.
  const paused = structuredClone(base.value);
  paused.run.parallel = 3;
  assert.equal(writeYamlSubset(paused, { base }), text.replace('  parallel: 1', '  parallel: 3'));

  // A segment is added, one is removed, a key is added at the top: the rest stays.
  const edited = structuredClone(base.value);
  delete edited.segments.mesh;
  edited.segments.gate = { type: 'owner_gate', options: ['approve', 'redo'] };
  edited.title = 'Demo';
  assert.equal(writeYamlSubset(edited, { base, block: (path) => path.length === 1 || (path.length === 2 && path[0] === 'segments') }), lines(
    '# The character pipeline.',
    'pipeline:   demo        # its key',
    '',
    '# How it runs.',
    'run:',
    '  autostart: true   # starts by itself',
    '  # one at a time',
    '  parallel: 1',
    'inputs:',
    '  - { name: id,   type: text }   # odd spacing stays',
    'segments:',
    '  # the first step',
    '  design:',
    '    type: agent',
    '    inputs:  { refs: inputs.refs }',
    '  gate:',
    '    type: owner_gate',
    '    options: [approve, redo]',
    'title: Demo',
    '# the end',
    '',
  ));

  // The order follows the value: moved entries take their comments along.
  const { run, pipeline, ...rest } = base.value;
  const moved = { run, pipeline, ...rest };
  const written = writeYamlSubset(moved, { base });
  assert.deepEqual(read(written), moved);
  assert.deepEqual(Object.keys(read(written)), ['run', 'pipeline', 'inputs', 'segments']);
  assert.ok(written.startsWith('\n# How it runs.\nrun:\n  autostart: true   # starts by itself\n'));
  assert.match(written, /# The character pipeline\.\npipeline: {3}demo {8}# its key\n/);
});

test('writing refuses what the subset cannot hold', () => {
  assert.throws(() => writeYamlSubset([1]), /must be a map/);
  assert.throws(() => writeYamlSubset({ a: Number.NaN }), /not finite/);
  assert.throws(() => writeYamlSubset({ a: () => 1 }), /cannot be written/);
  assert.throws(() => writeYamlSubset({ a: { 1: 'x' } }), /cannot be written/);
  // A value that is undefined is left out, like in JSON.
  assert.equal(writeYamlSubset({ a: 1, b: undefined }), 'a: 1');
});

test('nesting deeper than 64 levels is refused with its line, never a stack overflow', () => {
  assert.equal(YAML_MAX_DEPTH, 64);
  const deep = {
    flowList: (n) => `x: ${'['.repeat(n)}${']'.repeat(n)}`,
    flowMap: (n) => `x: ${'{ a: '.repeat(n)}1${' }'.repeat(n)}`,
    dashes: (n) => `deep:\n  ${'- '.repeat(n)}1`,
    indent: (n) => `deep:\n${Array.from({ length: n }, (_, i) => `${' '.repeat(2 + i)}k${i}:`).join('\n')} 1`,
  };
  for (const [name, make] of Object.entries(deep)) {
    // 64 levels below the top map still read; one more is refused.
    assert.doesNotThrow(() => parseYamlSubset(make(63)), name);
    for (const n of [64, name === 'indent' ? 600 : 8192]) {
      const error = refused(make(n));
      assert.match(error.message, /nest deeper than 64 levels/, name);
      assert.ok(error.line >= 1 && error.line <= 66, `${name}: line ${error.line}`);
    }
  }
  // The writer refuses a value it could not read back.
  let value = 1;
  for (let i = 0; i < 70; i += 1) value = [value];
  assert.throws(() => writeYamlSubset({ x: value }), /nest deeper than 64 levels/);
  value = 1;
  for (let i = 0; i < 20_000; i += 1) value = { a: value };
  assert.equal(yamlDepthOf(value), 65, 'the depth count stops past the limit');
  assert.throws(() => writeYamlSubset(value), TypeError);
});
