import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PATTERN_LIMITS,
  PORT_CONSTRAINTS,
  PORT_TYPES,
  SCHEMA_KEYWORDS,
  checkJsonSchema,
  checkPipelineModel,
  checkPortDef,
  checkPortValue,
  checkSchemaDef,
  patternProblem,
  placeholderSyntaxWarnings,
  portTypeText,
  portTypesMatch,
  readSegmentInput,
  segmentOutputPorts,
} from './pipeline-ports.mjs';

const messages = (problems) => problems.map((problem) => problem.message);
const codes = (problems) => problems.map((problem) => problem.code);
const fits = (port, value, options) => checkPortValue(port, value, options).length === 0;
const file = (extra = {}) => ({ relay: 'relay-a', path: 'out/picture.png', bytes: 1000, sha256: 'a'.repeat(64), mime: 'image/png', ...extra });

test('the port types and their constraints are the plan\'s table', () => {
  assert.deepEqual([...PORT_TYPES], ['text', 'number', 'boolean', 'json', 'file', 'image', 'model3d', 'audio', 'video', 'folder', 'list']);
  assert.deepEqual(Object.fromEntries(Object.entries(PORT_CONSTRAINTS).map(([type, set]) => [type, Object.keys(set)])), {
    text: ['minLength', 'maxLength', 'pattern', 'enum'],
    number: ['minimum', 'maximum', 'integer'],
    boolean: [],
    json: ['schema'],
    file: ['mime', 'maxBytes', 'extension'],
    image: ['mime', 'maxBytes', 'minWidth', 'minHeight', 'maxWidth', 'maxHeight'],
    model3d: ['extension', 'maxBytes'],
    audio: ['mime', 'maxBytes', 'maxSeconds'],
    video: ['mime', 'maxBytes', 'maxSeconds'],
    folder: ['minFiles', 'extension'],
    list: ['items', 'minItems', 'maxItems'],
  });
});

// -- definitions ------------------------------------------------------------

test('a port as written: name, type, required, description, default', () => {
  assert.deepEqual(checkPortDef({ name: 'id', type: 'text', required: true, default: 'x', description: 'the id', constraints: { pattern: '^[a-z]+$' } }), []);
  for (const type of PORT_TYPES) assert.deepEqual(checkPortDef({ name: 'p', type }), [], type);
  assert.deepEqual(codes(checkPortDef('id')), ['port_shape']);
  assert.deepEqual(codes(checkPortDef({ type: 'text' })), ['port_name']);
  assert.deepEqual(codes(checkPortDef({ name: 'a.b', type: 'text' })), ['port_name']);
  assert.deepEqual(codes(checkPortDef({ name: '9lives', type: 'text' })), ['port_name']);
  assert.deepEqual(codes(checkPortDef({ name: 'p' })), ['port_type']);
  assert.deepEqual(codes(checkPortDef({ name: 'p', type: 'string' })), ['port_type']);
  assert.deepEqual(codes(checkPortDef({ name: 'p', type: 'text', required: 'yes' })), ['port_shape']);
  assert.deepEqual(codes(checkPortDef({ name: 'p', type: 'text', description: 5 })), ['port_shape']);
  assert.deepEqual(codes(checkPortDef({ name: 'p', type: 'text', constraints: [] })), ['port_shape']);
  assert.deepEqual(codes(checkPortDef({ name: 'p', type: 'text', from: 'a.b' })), ['port_key']);
  // The path of a problem leads to where it is written.
  assert.deepEqual(checkPortDef({ name: 'p', type: 'text', constraints: { maxLength: -1 } }, { path: ['inputs', 0] })[0].path, ['inputs', 0, 'constraints', 'maxLength']);
  // The default must fit the port.
  assert.deepEqual(codes(checkPortDef({ name: 'p', type: 'number', default: 'five' })), ['port_default']);
  assert.deepEqual(codes(checkPortDef({ name: 'p', type: 'text', default: 'toolong', constraints: { maxLength: 3 } })), ['port_default']);
  assert.deepEqual(checkPortDef({ name: 'p', type: 'list', items: 'number', default: [1, 2] }), []);
});

test('constraints as written, per type', () => {
  const bad = (type, constraints, extra = {}) => checkPortDef({ name: 'p', type, constraints, ...extra }, { schemas: { facts: { type: 'object' } } });
  // A constraint of another type is refused.
  assert.match(messages(bad('text', { minimum: 1 }))[0], /a text port has no constraint "minimum" \(it takes minLength, maxLength, pattern, enum\)/);
  assert.match(messages(bad('boolean', { enum: ['x'] }))[0], /it takes none/);
  for (const [type, set] of Object.entries(PORT_CONSTRAINTS)) {
    for (const other of ['minLength', 'minimum', 'mime', 'minFiles', 'minItems', 'schema']) {
      if (!Object.hasOwn(set, other)) assert.deepEqual(codes(bad(type, { [other]: 1 })), ['port_constraint'], `${type}.${other}`);
    }
  }
  // text
  assert.deepEqual(bad('text', { minLength: 1, maxLength: 5, pattern: '^a', enum: ['a', 'ab'] }), []);
  assert.equal(bad('text', { minLength: -1 }).length, 1);
  assert.equal(bad('text', { maxLength: 1.5 }).length, 1);
  assert.equal(bad('text', { pattern: '(' }).length, 1);
  assert.equal(bad('text', { enum: [] }).length, 1);
  assert.equal(bad('text', { enum: ['a', 2] }).length, 1);
  assert.match(messages(bad('text', { minLength: 5, maxLength: 2 }))[0], /minLength is above maxLength/);
  // number
  assert.deepEqual(bad('number', { minimum: -1.5, maximum: 10, integer: true }), []);
  assert.equal(bad('number', { minimum: '1' }).length, 1);
  assert.equal(bad('number', { integer: 1 }).length, 1);
  assert.match(messages(bad('number', { minimum: 5, maximum: 2 }))[0], /minimum is above maximum/);
  // json
  assert.deepEqual(bad('json', { schema: 'facts' }), []);
  assert.deepEqual(bad('json', {}, { schema: 'facts' }), []);
  assert.deepEqual(codes(bad('json', { schema: 'nowhere' })), ['schema_unknown']);
  assert.deepEqual(codes(bad('json', { schema: 5 })), ['port_constraint']);
  assert.match(messages(bad('json', { schema: 'facts' }, { schema: 'facts' }))[0], /schema is written twice/);
  // files
  assert.deepEqual(bad('file', { mime: ['application/pdf', 'text/*'], maxBytes: 10, extension: ['pdf', 'txt'] }), []);
  assert.deepEqual(bad('image', { mime: 'image/png', maxBytes: 10, minWidth: 1, minHeight: 1, maxWidth: 9, maxHeight: 9 }), []);
  assert.equal(bad('image', { mime: 'png' }).length, 1);
  assert.equal(bad('image', { mime: [] }).length, 1);
  assert.equal(bad('image', { maxBytes: -1 }).length, 1);
  assert.match(messages(bad('image', { minWidth: 9, maxWidth: 1 }))[0], /minWidth is above maxWidth/);
  assert.match(messages(bad('image', { minHeight: 9, maxHeight: 1 }))[0], /minHeight is above maxHeight/);
  assert.equal(bad('file', { extension: '.pdf' }).length, 1);
  assert.deepEqual(bad('model3d', { extension: ['glb', 'VRM'], maxBytes: 5 }), []);
  assert.match(messages(bad('model3d', { extension: 'stl' }))[0], /must be among glb, gltf, vrm, fbx, obj/);
  assert.deepEqual(bad('audio', { mime: 'audio/*', maxBytes: 5, maxSeconds: 1.5 }), []);
  assert.deepEqual(bad('video', { mime: 'video/mp4', maxBytes: 5, maxSeconds: 60 }), []);
  assert.equal(bad('video', { maxSeconds: 'long' }).length, 1);
  assert.deepEqual(bad('folder', { minFiles: 1, extension: 'png' }), []);
  assert.equal(bad('folder', { minFiles: 0.5 }).length, 1);
  // list
  assert.deepEqual(bad('list', { items: 'image', minItems: 1, maxItems: 4 }), []);
  assert.deepEqual(bad('list', { items: { type: 'text', constraints: { maxLength: 3 } } }), []);
  assert.deepEqual(bad('list', {}, { items: { type: 'list', items: 'number' } }), []);
  assert.equal(bad('list', { items: 'pictures' }).length, 1);
  assert.equal(bad('list', { items: 5 }).length, 1);
  assert.deepEqual(codes(bad('list', { items: { type: 'text', constraints: { minimum: 1 } } })), ['port_constraint']);
  assert.deepEqual(codes(bad('list', { items: { type: 'text', name: 'x' } })), ['port_key']);
  assert.match(messages(bad('list', { minItems: 3, maxItems: 1 }))[0], /minItems is above maxItems/);
});

// -- values -----------------------------------------------------------------

test('values: text', () => {
  const port = { name: 'p', type: 'text', constraints: { minLength: 2, maxLength: 4, pattern: '^[a-z]+$', enum: ['ab', 'abcd', 'abcde', 'AB'] } };
  assert.ok(fits(port, 'ab'));
  assert.ok(fits({ type: 'text' }, ''));
  assert.match(messages(checkPortValue(port, 5))[0], /expected text, got number/);
  assert.match(messages(checkPortValue(port, 'a'))[0], /2 characters or more/);
  assert.match(messages(checkPortValue(port, 'abcde'))[0], /4 characters or fewer/);
  assert.match(messages(checkPortValue(port, 'AB'))[0], /must match/);
  assert.match(messages(checkPortValue(port, 'abc'))[0], /must be one of ab, abcd, abcde, AB/);
  // Length counts characters, not code units.
  assert.ok(fits({ type: 'text', constraints: { maxLength: 2 } }, '\u{1F600}\u{1F600}'));
  assert.ok(!fits({ type: 'text' }, null));
});

test('values: number and boolean', () => {
  const port = { type: 'number', constraints: { minimum: 1, maximum: 10, integer: true } };
  assert.ok(fits(port, 1) && fits(port, 10));
  assert.match(messages(checkPortValue(port, 0))[0], /1 or more/);
  assert.match(messages(checkPortValue(port, 11))[0], /10 or less/);
  assert.match(messages(checkPortValue(port, 2.5))[0], /whole number/);
  assert.match(messages(checkPortValue(port, '3'))[0], /expected a number, got string/);
  assert.ok(!fits({ type: 'number' }, Number.NaN));
  assert.ok(fits({ type: 'number' }, -2.5));
  assert.ok(fits({ type: 'boolean' }, true) && fits({ type: 'boolean' }, false));
  assert.match(messages(checkPortValue({ type: 'boolean' }, 'yes'))[0], /expected true or false/);
  assert.ok(!fits({ type: 'boolean' }, 0));
});

test('values: json with a named schema', () => {
  const schemas = { facts: { type: 'object', required: ['palette'], properties: { palette: { type: 'array', items: { type: 'string' } } } } };
  const port = { type: 'json', schema: 'facts' };
  assert.ok(fits({ type: 'json' }, { any: ['thing', 1, null] }));
  assert.ok(fits({ type: 'json' }, null));
  assert.ok(!fits({ type: 'json' }, undefined));
  assert.ok(fits(port, { palette: ['red'] }, { schemas }));
  assert.deepEqual(messages(checkPortValue(port, { palette: ['red', 5] }, { schemas })), ['value.palette[1]: expected string, got number']);
  assert.deepEqual(messages(checkPortValue(port, {}, { schemas })), ['value: palette is missing']);
  assert.match(messages(checkPortValue(port, {}, { schemas: {} }))[0], /no schema is named "facts"/);
  // The schema in constraints works the same.
  assert.ok(!fits({ type: 'json', constraints: { schema: 'facts' } }, [], { schemas }));
});

test('values: file refs and their constraints', () => {
  assert.ok(fits({ type: 'file' }, file()));
  assert.ok(fits({ type: 'file' }, { relay: 'relay-a', path: 'x' }));
  for (const broken of [null, 'out/x.png', {}, { relay: 'relay-a' }, { path: 'x' }, { relay: '', path: 'x' }]) {
    assert.match(messages(checkPortValue({ type: 'file' }, broken))[0], /expected a file ref with relay and path/);
  }
  assert.match(messages(checkPortValue({ type: 'file' }, file({ bytes: -1 })))[0], /bytes must be a whole number/);
  assert.match(messages(checkPortValue({ type: 'file' }, file({ sha256: 'abc' })))[0], /sha256 must be 64 hex digits/);

  const sized = { type: 'file', constraints: { maxBytes: 1000, mime: ['image/*', 'application/pdf'], extension: ['PNG', 'pdf'] } };
  assert.ok(fits(sized, file()));
  assert.ok(fits(sized, file({ mime: 'application/pdf', path: 'a/b.PDF' })));
  assert.match(messages(checkPortValue(sized, file({ bytes: 1001 })))[0], /is 1001 bytes, above the 1000 allowed/);
  assert.match(messages(checkPortValue(sized, file({ bytes: undefined })))[0], /size is not known/);
  assert.match(messages(checkPortValue(sized, file({ mime: 'text/plain' })))[0], /is text\/plain; allowed: image\/\*, application\/pdf/);
  assert.match(messages(checkPortValue(sized, file({ mime: undefined })))[0], /unknown media type/);
  assert.match(messages(checkPortValue(sized, file({ path: 'out/picture.gif' })))[0], /has the extension gif; allowed: PNG, pdf/);
  assert.match(messages(checkPortValue(sized, file({ path: 'out.dir/picture' })))[0], /has the extension \(none\)/);
});

test('values: image, model3d, audio, video, folder', () => {
  const image = { type: 'image', constraints: { minWidth: 64, maxWidth: 512, minHeight: 64, maxHeight: 512 } };
  assert.ok(fits(image, file({ width: 64, height: 512 })));
  assert.match(messages(checkPortValue(image, file({ width: 63, height: 100 })))[0], /its width is 63, below the 64 needed/);
  assert.match(messages(checkPortValue(image, file({ width: 100, height: 513 })))[0], /its height is 513, above the 512 allowed/);
  // A size that is not known cannot pass a size constraint.
  assert.deepEqual(messages(checkPortValue(image, file())), ['its width is not known', 'its width is not known', 'its height is not known', 'its height is not known']);
  assert.ok(fits({ type: 'image' }, file()));

  assert.ok(fits({ type: 'model3d' }, file({ path: 'out/hero.vrm' })));
  assert.ok(fits({ type: 'model3d' }, file({ path: 'out/hero.GLB' })));
  assert.match(messages(checkPortValue({ type: 'model3d' }, file()))[0], /has the extension png; a 3D model is one of glb, gltf, vrm, fbx, obj/);
  const vrm = { type: 'model3d', constraints: { extension: 'vrm', maxBytes: 10 } };
  assert.deepEqual(messages(checkPortValue(vrm, file({ path: 'out/hero.glb', bytes: 11 }))), ['is 11 bytes, above the 10 allowed', 'has the extension glb; allowed: vrm']);

  for (const type of ['audio', 'video']) {
    const port = { type, constraints: { maxSeconds: 30, mime: `${type}/*` } };
    assert.ok(fits(port, file({ mime: `${type}/mp4`, seconds: 30 })), type);
    assert.match(messages(checkPortValue(port, file({ mime: `${type}/mp4`, seconds: 31 })))[0], /is 31 s long, above the 30 allowed/);
    assert.match(messages(checkPortValue(port, file({ mime: `${type}/mp4` })))[0], /its length is not known/);
    assert.match(messages(checkPortValue(port, file({ seconds: 1 })))[0], /is image\/png/);
  }

  const folder = { type: 'folder', constraints: { minFiles: 2, extension: ['png', 'jpg'] } };
  assert.ok(fits(folder, { relay: 'relay-a', path: 'refs', files: 2 }));
  assert.ok(fits({ type: 'folder' }, { relay: 'relay-a', path: 'refs' }));
  assert.match(messages(checkPortValue(folder, { relay: 'relay-a', path: 'refs', files: 1 }))[0], /needs 2 files or more, has 1/);
  assert.match(messages(checkPortValue(folder, { relay: 'relay-a', path: 'refs' }))[0], /has an unknown number/);
  assert.match(messages(checkPortValue(folder, 'refs'))[0], /expected a folder ref/);
  // Where the ref lists its files' extensions, they are checked.
  assert.ok(fits(folder, { relay: 'relay-a', path: 'refs', files: 3, extensions: ['PNG', 'jpg'] }));
  assert.match(messages(checkPortValue(folder, { relay: 'relay-a', path: 'refs', files: 3, extensions: ['png', 'txt'] }))[0], /other types \(txt\)/);
});

test('values: lists check their size and every item', () => {
  const port = { type: 'list', constraints: { items: { type: 'number', constraints: { minimum: 0 } }, minItems: 1, maxItems: 3 } };
  assert.ok(fits(port, [0, 1, 2]));
  assert.match(messages(checkPortValue(port, 'x'))[0], /expected a list, got string/);
  assert.match(messages(checkPortValue(port, []))[0], /needs 1 items or more, has 0/);
  assert.match(messages(checkPortValue(port, [1, 2, 3, 4]))[0], /takes 3 items at most, has 4/);
  assert.deepEqual(messages(checkPortValue(port, [1, -1, 'x'])), ['item 2: must be 0 or more', 'item 3: expected a number, got string']);
  assert.ok(fits({ type: 'list', items: 'image' }, [file(), file()]));
  assert.ok(!fits({ type: 'list', items: 'image' }, [file(), 'x']));
  assert.ok(fits({ type: 'list' }, [1, 'mixed', null]));
  assert.deepEqual(messages(checkPortValue({ type: 'list', items: { type: 'list', items: 'text' } }, [['a'], [1]])), ['item 2: item 1: expected text, got number']);
  assert.match(messages(checkPortValue({ type: 'unknown' }, 1))[0], /unknown port type/);
});

// -- the JSON-schema subset ---------------------------------------------------

test('schemas as written: the subset\'s keywords only', () => {
  assert.deepEqual([...SCHEMA_KEYWORDS], ['type', 'properties', 'required', 'items', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength', 'pattern', 'additionalProperties']);
  assert.deepEqual(checkSchemaDef({
    type: 'object',
    required: ['name'],
    additionalProperties: false,
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 10, pattern: '^[a-z]+$' },
      size: { type: ['integer', 'null'], minimum: 0, maximum: 9 },
      tags: { type: 'array', items: { enum: ['a', 'b', 1, null] } },
      more: { type: 'object', additionalProperties: { type: 'number' } },
    },
  }), []);
  const paths = (schema) => checkSchemaDef(schema, ['schemas', 's']).map((problem) => problem.path.slice(2).join('.'));
  assert.deepEqual(paths('object'), ['']);
  assert.deepEqual(paths({ $ref: '#/x', oneOf: [], format: 'date' }), ['$ref', 'oneOf', 'format']);
  assert.deepEqual(paths({ type: 'text' }), ['type']);
  assert.deepEqual(paths({ type: [] }), ['type']);
  assert.deepEqual(paths({ properties: [] }), ['properties']);
  assert.deepEqual(paths({ properties: { a: { type: 'int' }, b: 5 } }), ['properties.a.type', 'properties.b']);
  assert.deepEqual(paths({ required: 'name' }), ['required']);
  assert.deepEqual(paths({ items: { minimum: 'x' } }), ['items.minimum']);
  assert.deepEqual(paths({ enum: [] }), ['enum']);
  assert.deepEqual(paths({ minLength: -1, maxLength: 1.5 }), ['minLength', 'maxLength']);
  assert.deepEqual(paths({ pattern: '(' }), ['pattern']);
  assert.deepEqual(paths({ additionalProperties: { type: 'nothing' } }), ['additionalProperties.type']);
  assert.deepEqual(paths({ additionalProperties: 'no' }), ['additionalProperties']);
});

test('values against a schema: types', () => {
  const check = (schema, value) => messages(checkJsonSchema(schema, value));
  const samples = { object: {}, array: [], string: 's', number: 1.5, integer: 2, boolean: true, null: null };
  for (const [type, value] of Object.entries(samples)) {
    assert.deepEqual(check({ type }, value), [], type);
    for (const [other, wrong] of Object.entries(samples)) {
      if (other === type || (type === 'number' && other === 'integer')) continue;
      assert.equal(check({ type }, wrong).length, 1, `${type} takes no ${other}`);
    }
  }
  assert.deepEqual(check({ type: 'integer' }, 1.5), ['value: expected integer, got a number that is not whole']);
  assert.deepEqual(check({ type: ['string', 'null'] }, null), []);
  assert.deepEqual(check({ type: ['string', 'null'] }, 5), ['value: expected string or null, got number']);
  assert.deepEqual(check({}, { anything: [1, 'goes'] }), []);
});

test('values against a schema: every keyword', () => {
  const check = (schema, value) => messages(checkJsonSchema(schema, value));
  assert.deepEqual(check({ enum: ['a', 1, null, { k: [1] }] }, { k: [1] }), []);
  assert.deepEqual(check({ enum: ['a', 1] }, 'b'), ['value: must be one of ["a",1]']);
  assert.deepEqual(check({ minimum: 1, maximum: 3 }, 1), []);
  assert.deepEqual(check({ minimum: 1, maximum: 3 }, 0), ['value: must be 1 or more']);
  assert.deepEqual(check({ minimum: 1, maximum: 3 }, 4), ['value: must be 3 or less']);
  assert.deepEqual(check({ minLength: 2, maxLength: 3 }, 'ab'), []);
  assert.deepEqual(check({ minLength: 2 }, 'a'), ['value: must have 2 characters or more']);
  assert.deepEqual(check({ maxLength: 3 }, 'abcd'), ['value: must have 3 characters or fewer']);
  assert.deepEqual(check({ pattern: '^#[0-9a-f]{6}$' }, '#00ff7f'), []);
  assert.deepEqual(check({ pattern: '^#[0-9a-f]{6}$' }, 'red'), ['value: must match ^#[0-9a-f]{6}$']);
  // Keywords of another kind of value are not applied.
  assert.deepEqual(check({ minimum: 5, minLength: 5 }, 'text!'), []);
  assert.deepEqual(check({ items: { type: 'number' } }, [1, 'x', 3, null]), ['value[1]: expected number, got string', 'value[3]: expected number, got null']);
  const object = { type: 'object', required: ['a', 'b'], properties: { a: { type: 'string' }, c: { type: 'object', required: ['d'] } } };
  assert.deepEqual(check(object, { a: 'x', b: 1, extra: true }), []);
  assert.deepEqual(check(object, { a: 1, c: {} }), ['value: b is missing', 'value.a: expected string, got number', 'value.c: d is missing']);
  assert.deepEqual(check({ ...object, additionalProperties: false }, { a: 'x', b: 1, extra: true }), ['value: b is not allowed', 'value: extra is not allowed']);
  assert.deepEqual(check({ additionalProperties: { type: 'number' } }, { x: 1, y: 'no' }), ['value.y: expected number, got string']);
  assert.deepEqual(checkJsonSchema({ items: { type: 'string' } }, [1], 'facts')[0], { at: 'facts[0]', message: 'facts[0]: expected string, got number' });
});

// -- wiring -----------------------------------------------------------------

test('a segment input is a reference, a literal, or the long form', () => {
  assert.deepEqual(readSegmentInput('design.drawboard').source, { kind: 'segment', segment: 'design', port: 'drawboard' });
  assert.deepEqual(readSegmentInput('inputs.refs').source, { kind: 'input', name: 'refs' });
  assert.equal(readSegmentInput('inputs.refs').port, null);
  // A port name starts with a letter or _, so 1.5 or v1.2 is no reference.
  for (const literal of ['fast', 'two words', 'a.b.c', 'trailing.', '.leading', 'v1.2 beta', 'v1.2', '1.5', 5, true, null, ['a.b']]) {
    assert.deepEqual(readSegmentInput(literal).source, { kind: 'literal', value: literal }, String(literal));
  }
  // A text of the shape name.name is always a reference, whatever it was meant as.
  assert.deepEqual(readSegmentInput('v1.x').source, { kind: 'segment', segment: 'v1', port: 'x' });
  assert.deepEqual(readSegmentInput('example.com').source, { kind: 'segment', segment: 'example', port: 'com' });
  assert.deepEqual(readSegmentInput({ value: 'example.com' }).source, { kind: 'literal', value: 'example.com' });
  const long = readSegmentInput({ from: 'design.sheet', type: 'image', required: false, description: 'the sheet' });
  assert.deepEqual(long.source, { kind: 'segment', segment: 'design', port: 'sheet' });
  assert.deepEqual(long.port, { type: 'image', required: false, description: 'the sheet' });
  assert.deepEqual(long.problems, []);
  assert.deepEqual(readSegmentInput({ type: 'text', default: 'x' }).source, { kind: 'none' });
  assert.deepEqual(codes(readSegmentInput({ from: 'a.b', value: 1 }).problems), ['input_source']);
  assert.deepEqual(codes(readSegmentInput({ from: 'not a reference' }).problems), ['input_source']);
  assert.deepEqual(codes(readSegmentInput({ from: 'a.b', name: 'x', wire: 1 }).problems), ['port_key', 'port_key']);
});

const base = () => ({
  pipeline: 'demo',
  inputs: [
    { name: 'id', type: 'text' },
    { name: 'refs', type: 'folder' },
    { name: 'sizes', type: 'list', items: 'number' },
  ],
  segments: {
    design: {
      type: 'agent',
      inputs: { refs: 'inputs.refs', id: 'inputs.id' },
      outputs: [
        { name: 'drawboard', type: 'image' },
        { name: 'facts', type: 'json', schema: 'design-facts' },
        { name: 'sheets', type: 'list', items: 'image' },
      ],
      failure: { retries: 2, then: 'stop' },
    },
    review: { type: 'check', inputs: { board: { from: 'design.drawboard', type: 'image' } } },
    gate: { type: 'owner_gate', inputs: { verdict: 'review.verdict', drawboard: 'design.drawboard' }, options: ['approve', 'redo'], on: { redo: 'design' } },
    mesh: { type: 'script', command: ['make', 'mesh'], inputs: { sheets: { from: 'design.sheets', type: 'list', items: 'image' } }, failure: { retries: 1, then: 'design', max_sendbacks: 2 } },
  },
  schemas: { 'design-facts': { type: 'object', required: ['palette'] } },
});
const check = (edit) => {
  const model = base();
  edit?.(model);
  return checkPipelineModel(model);
};
const only = (edit, code, pattern, path) => {
  const problems = check(edit);
  assert.deepEqual(codes(problems), [code], messages(problems).join('\n'));
  assert.match(problems[0].message, pattern);
  if (path) assert.deepEqual(problems[0].path, path);
};

test('a well-wired pipeline has no problems; a check segment always has its verdict', () => {
  assert.deepEqual(check(), []);
  assert.deepEqual(checkPipelineModel({ pipeline: 'empty' }), []);
  assert.deepEqual(codes(checkPipelineModel(null)), ['shape']);
  assert.deepEqual(segmentOutputPorts(base().segments.review).map((port) => port.name), ['verdict']);
  assert.deepEqual(segmentOutputPorts(base().segments.design).map((port) => port.name), ['drawboard', 'facts', 'sheets']);
  only((m) => { m.segments.review.outputs = [{ name: 'verdict', type: 'json' }]; }, 'port_twice', /always has the output verdict/);
});

test('wiring: the source must exist', () => {
  only((m) => { m.segments.design.inputs.id = 'inputs.name'; }, 'wire_unknown_input', /segment design, input id: the pipeline has no input name/, ['segments', 'design', 'inputs', 'id']);
  only((m) => { m.segments.gate.inputs.drawboard = 'desing.drawboard'; }, 'wire_unknown_segment', /no segment is named desing.*\{ value: \.\.\. \}/);
  only((m) => { m.segments.gate.inputs.drawboard = 'design.board'; }, 'wire_unknown_port', /segment design has no output board/);
  only((m) => { m.segments.mesh.inputs.sheets.from = 'review.result'; }, 'wire_unknown_port', /segment review has no output result/);
  // A literal with a dot in it reads as a reference: it must be written as a value.
  only((m) => { m.segments.mesh.inputs.host = 'example.com'; }, 'wire_unknown_segment', /no segment is named example/);
  assert.deepEqual(check((m) => { m.segments.mesh.inputs.host = { value: 'example.com' }; }), []);
  assert.deepEqual(check((m) => { m.segments.mesh.inputs.mode = 'fast'; m.segments.mesh.inputs.tries = 3; }), []);
});

test('placeholders: every {{ inputs.<port> }} must be an input the segment maps', () => {
  const unmapped = (edit) => check(edit).filter((problem) => problem.code === 'placeholder_unmapped');
  // Mapped ports, upstream outputs and run fields pass.
  assert.deepEqual(check((m) => {
    m.segments.design.prompt = 'Draw {{ inputs.id }} from {{ inputs.refs.0 }} for {{ run.marker }} on {{ run.relay }}.';
    m.segments.review.prompt = 'Look at {{ inputs.board }} and {{ design.facts }}.';
  }), []);
  // The same rule for agent, check and maintainer_gate prompts: each name told once, all of them.
  only((m) => { m.segments.review.prompt = 'Diff against {{ inputs.base }}, then {{inputs.base}} again.'; }, 'placeholder_unmapped',
    /segment review, prompt: \{\{ inputs\.base \}\} names no input of this segment \(map it under inputs:, e\.g\. base: inputs\.base\)/, ['segments', 'review', 'prompt']);
  only((m) => { m.segments.design.prompt = 'Use {{ inputs.sizes }}.'; }, 'placeholder_unmapped', /segment design, prompt: \{\{ inputs\.sizes \}\}/);
  assert.deepEqual(unmapped((m) => { m.segments.ask = { type: 'maintainer_gate', inputs: { verdict: 'review.verdict' }, options: ['go'], prompt: 'Merge {{ inputs.branch }} after {{ inputs.verdict }}?' }; }).map((problem) => problem.message),
    ['segment ask, prompt: {{ inputs.branch }} names no input of this segment (map it under inputs:, e.g. branch: inputs.branch)']);
  assert.deepEqual(unmapped((m) => { m.segments.review.prompt = '{{ inputs.base }} {{ inputs.head }} {{ inputs }}'; }).map((problem) => problem.message), [
    'segment review, prompt: {{ inputs.base }} names no input of this segment (map it under inputs:, e.g. base: inputs.base)',
    'segment review, prompt: {{ inputs.head }} names no input of this segment (map it under inputs:, e.g. head: inputs.head)',
    'segment review, prompt: {{ inputs }} names no input of this segment',
  ]);
  // Executor and placeholder fields: the segment's cwd, the pipeline's cwd per segment that runs with it, a script's command.
  only((m) => { m.segments.design.executor = { cwd: 'work/{{ inputs.slug }}' }; }, 'placeholder_unmapped', /segment design, executor\.cwd: \{\{ inputs\.slug \}\}/, ['segments', 'design', 'executor', 'cwd']);
  assert.deepEqual(unmapped((m) => { m.executor = { cwd: 'work/{{ inputs.id }}' }; }).map((problem) => [problem.message.split(',')[0], problem.path.join('.')]), [
    ['segment review', 'executor.cwd'],
    ['segment mesh', 'executor.cwd'],
  ]);
  only((m) => { m.segments.mesh.command = ['make', '{{ inputs.id }}']; }, 'placeholder_unmapped', /segment mesh, command: \{\{ inputs\.id \}\}/, ['segments', 'mesh', 'command']);
  assert.deepEqual(check((m) => { m.segments.mesh.inputs.id = 'inputs.id'; m.segments.mesh.command = ['make', '{{ inputs.id }}']; }), []);
  // An executor's model and effort: per segment that runs in a session (not a script's), a mapped one passes.
  only((m) => { m.segments.review.executor = { model: '{{ inputs.model }}' }; }, 'placeholder_unmapped', /segment review, executor\.model: \{\{ inputs\.model \}\}/, ['segments', 'review', 'executor', 'model']);
  assert.deepEqual(unmapped((m) => { m.executor = { effort: '{{ inputs.effort }}' }; }).map((problem) => [problem.message.split(',')[0], problem.path.join('.')]), [
    ['segment design', 'executor.effort'],
    ['segment review', 'executor.effort'],
  ]);
  assert.deepEqual(check((m) => { m.segments.review.inputs.model = 'inputs.id'; m.segments.review.executor = { model: '{{ inputs.model }}', effort: '{{ run.relay }}' }; }), []);
  // An image step runs in a session too: its model is read as well.
  const image = (m) => { m.segments.pic = { type: 'image', prompt: 'Draw it.', outputs: [{ name: 'p', type: 'image' }], executor: { provider: 'openai', model: '{{ inputs.model }}' } }; };
  assert.deepEqual(unmapped(image).map((problem) => [problem.message.split(':')[0], problem.path.join('.')]), [['segment pic, executor.model', 'segments.pic.executor.model']]);
});

test('placeholders: a bad default is placeholder_syntax, another filter a warning; a default does not excuse an unmapped input; a secret takes none', () => {
  const warned = (edit) => {
    const model = base();
    edit(model);
    return placeholderSyntaxWarnings(model);
  };
  // A good default on a mapped input passes.
  assert.deepEqual(check((m) => { m.segments.review.prompt = 'Look at {{ inputs.board | default: "no board" }}.'; }), []);
  // Another filter, an unquoted or misspelt default: no problem (a run leaves it as text), a warning.
  for (const bad of ['{{ inputs.board | defaults: "x" }}', '{{ inputs.board | default: x }}', '{{ inputs.board | upper }}']) {
    const edit = (m) => { m.segments.review.prompt = `Look at ${bad}.`; };
    assert.deepEqual(check(edit), [], bad);
    assert.deepEqual(warned(edit).map((warning) => [warning.code, warning.path.join('.')]), [['placeholder_syntax', 'segments.review.prompt']], bad);
  }
  assert.match(warned((m) => { m.segments.review.prompt = 'Look at {{ inputs.board | defaults: "x" }}.'; })[0].message,
    /^segment review, prompt: \{\{ inputs\.board \| defaults: "x" \}\} is not a placeholder: the only filter is \| default: "<text>"/);
  assert.deepEqual(warned((m) => { m.segments.review.prompt = 'Look at {{ inputs.board | default: "no board" }}.'; }), []);
  // A default over the limit blocks: a run would fail on it.
  only((m) => { m.segments.review.prompt = `{{ inputs.board | default: "${'y'.repeat(201)}" }}`; }, 'placeholder_syntax', /segment review, prompt: .*longer than 200 characters/);
  // Unmapped with a default: still unmapped.
  only((m) => { m.segments.review.prompt = 'Diff {{ inputs.base | default: "main" }}.'; }, 'placeholder_unmapped', /segment review, prompt: \{\{ inputs\.base \}\} names no input/);
  // The executor cwd and a script command are scanned too.
  assert.deepEqual(warned((m) => { m.segments.design.executor = { cwd: 'work/{{ inputs.id | default: x }}' }; }).map((warning) => warning.path), [['segments', 'design', 'executor', 'cwd']]);
  assert.deepEqual(check((m) => { m.segments.mesh.inputs.id = 'inputs.id'; m.segments.mesh.command = ['make', '{{ inputs.id | default: "all" }}']; }), []);
  // A secret with a default, in an http segment's header.
  const secret = check((m) => { m.segments.fetch = { type: 'http', url: 'https://example.com/a', headers: { Authorization: 'Bearer {{ secret.API_KEY | default: "anon" }}' } }; })
    .filter((problem) => problem.code === 'placeholder_syntax');
  assert.deepEqual(secret.map((problem) => problem.message), ['segment fetch, headers: {{ secret.API_KEY }}: a secret takes no default']);
});

test('placeholders: a name no run fills (bare, an unknown root, an unknown run field) is the warning placeholder_name; a default does not hide it', () => {
  const warned = (edit) => {
    const model = base();
    edit(model);
    return placeholderSyntaxWarnings(model).filter((warning) => warning.code === 'placeholder_name');
  };
  for (const name of ['typo.port | default: "x"', 'typo.port', 'typo', 'typo | default: "x"', 'inputs', 'secret', 'run', 'run.seq | default: "x"', 'run.id.x', 'design']) {
    const found = warned((m) => { m.segments.review.prompt = `Look at {{ ${name} }}.`; });
    assert.deepEqual(found.map((warning) => warning.path.join('.')), ['segments.review.prompt'], name);
    assert.match(found[0].message, /^segment review, prompt: \{\{ \S+ \}\} names no input, segment port or run field \(run\.id, run\.marker, run\.relay\), so no run fills it$/, name);
    // A warning: the save is not refused for it.
    assert.deepEqual(check((m) => { m.segments.review.prompt = `Look at {{ ${name} }}.`; }).filter((problem) => problem.code === 'placeholder_name'), [], name);
  }
  // Known roots: a mapped input, a segment's port (as written; the port is not checked here), a run field, a secret.
  for (const name of ['inputs.board', 'design.drawboard', 'design.nope | default: "x"', 'run.id', 'run.marker', 'run.relay | default: "here"', 'secret.API_KEY']) {
    assert.deepEqual(warned((m) => { m.segments.review.prompt = `Look at {{ ${name} }}.`; }), [], name);
  }
  // Every placeholder field: an executor cwd, a script command.
  assert.deepEqual(warned((m) => { m.segments.design.executor = { cwd: 'work/{{ typo.id | default: "x" }}' }; }).map((warning) => warning.path), [['segments', 'design', 'executor', 'cwd']]);
  assert.deepEqual(warned((m) => { m.segments.mesh.command = ['make', '{{ item }}']; }).map((warning) => warning.path), [['segments', 'mesh', 'command']]);
});

test('wiring: types must match where the input names one; no conversion', () => {
  only((m) => { m.segments.review.inputs.board.type = 'file'; }, 'wire_type', /input board: it takes file, but design\.drawboard gives image/);
  only((m) => { m.segments.review.inputs.board = { from: 'inputs.id', type: 'number' }; }, 'wire_type', /it takes number, but inputs\.id gives text/);
  only((m) => { m.segments.mesh.inputs.sheets.items = 'file'; }, 'wire_type', /it takes list<file>, but design\.sheets gives list<image>/);
  only((m) => { m.segments.mesh.inputs.sheets = { from: 'design.drawboard', type: 'list', items: 'image' }; }, 'wire_type', /it takes list<image>, but design\.drawboard gives image/);
  only((m) => { m.segments.mesh.inputs.sheets = { from: 'design.sheets', type: 'image' }; }, 'wire_type', /it takes image, but design\.sheets gives list<image>/);
  only((m) => { m.segments.gate.inputs.verdict = { from: 'review.verdict', type: 'text' }; }, 'wire_type', /it takes text, but review\.verdict gives json/);
  // A list of T feeds a list of T; a list without items takes any list.
  assert.deepEqual(check((m) => { m.segments.mesh.inputs.sizes = { from: 'inputs.sizes', type: 'list', items: 'number' }; }), []);
  assert.deepEqual(check((m) => { m.segments.mesh.inputs.sizes = { from: 'inputs.sizes', type: 'list' }; }), []);
  // The short form takes its source's type.
  assert.deepEqual(check((m) => { m.segments.mesh.inputs.any = 'design.facts'; }), []);

  assert.equal(portTypeText({ type: 'list', items: { type: 'list', items: 'text' } }), 'list<list<text>>');
  assert.equal(portTypeText({ type: 'list' }), 'list<?>');
  assert.equal(portTypesMatch({ type: 'file' }, { type: 'file' }), true);
  assert.equal(portTypesMatch({ type: 'image' }, { type: 'file' }), false);
  assert.equal(portTypesMatch({ type: 'list', items: 'text' }, { type: 'list', constraints: { items: { type: 'text' } } }), true);
});

test('wiring: a required input is wired, given a value or has a default', () => {
  only((m) => { m.segments.mesh.inputs.quality = { type: 'text' }; }, 'input_unwired', /segment mesh, input quality: a required input must be wired/);
  only((m) => { m.segments.mesh.inputs.quality = { type: 'text', required: true }; }, 'input_unwired', /required/);
  assert.deepEqual(check((m) => { m.segments.mesh.inputs.quality = { type: 'text', required: false }; }), []);
  assert.deepEqual(check((m) => { m.segments.mesh.inputs.quality = { type: 'text', default: 'high' }; }), []);
  assert.deepEqual(check((m) => { m.segments.mesh.inputs.quality = { type: 'text', value: 'high' }; }), []);
  // A literal and a default must fit the port they are given to.
  only((m) => { m.segments.mesh.inputs.quality = { type: 'number', value: 'high' }; }, 'port_value', /the value does not fit: expected a number/);
  only((m) => { m.segments.mesh.inputs.quality = { type: 'number', default: 'high' }; }, 'port_default', /the default does not fit/);
  only((m) => { m.segments.mesh.inputs.quality = { type: 'text', value: 'ultra', constraints: { enum: ['low', 'high'] } }; }, 'port_value', /must be one of low, high/);
  only((m) => { m.segments.mesh.inputs.quality = { from: 'inputs.id', constraints: { maxLength: 3 } }; }, 'port_type', /constraints need the port's type/);
  only((m) => { m.segments.mesh.inputs['bad name'] = 'fast'; }, 'port_name', /a port name has/);
  only((m) => { m.segments.mesh.inputs = ['design.sheets']; }, 'shape', /inputs must be a map/);
});

test('ports as written are checked where they stand', () => {
  only((m) => { m.inputs.push({ name: 'id', type: 'text' }); }, 'port_twice', /the pipeline has the port id twice/, ['inputs', 3]);
  only((m) => { m.inputs[0].type = 'string'; }, 'port_type', /port id: type must be one of/, ['inputs', 0, 'type']);
  only((m) => { m.segments.design.outputs[0].constraints = { maxSeconds: 5 }; }, 'port_constraint', /an image port has no constraint "maxSeconds"/, ['segments', 'design', 'outputs', 0, 'constraints', 'maxSeconds']);
  only((m) => { m.segments.design.outputs.push({ name: 'facts', type: 'json' }); }, 'port_twice', /segment design has the port facts twice/);
  only((m) => { m.segments.mesh.outputs = { model: 'model3d' }; }, 'shape', /segment mesh: outputs must be a list of ports/);
  only((m) => { delete m.schemas['design-facts']; }, 'schema_unknown', /no schema is named "design-facts"/, ['segments', 'design', 'outputs', 1, 'schema']);
  only((m) => { m.schemas['design-facts'].format = 'x'; }, 'schema_def', /keyword "format" is outside the subset/, ['schemas', 'design-facts', 'format']);
});

test('cycles: never through plain wires, only through routes', () => {
  // The base goes back through routes (gate on: redo → design, mesh failure → design) and is fine.
  assert.deepEqual(check(), []);
  only((m) => { m.segments.design.inputs.again = 'mesh.out'; m.segments.mesh.outputs = [{ name: 'out', type: 'text' }]; },
    'wire_cycle', /the wires form a cycle \(design → mesh → design\).*only through a route/, ['segments', 'design', 'inputs', 'again']);
  only((m) => { m.segments.design.inputs.self = 'design.drawboard'; }, 'wire_cycle', /\(design → design\)/);
  // A longer cycle is told once.
  const long = check((m) => {
    m.segments.a = { type: 'agent', inputs: { x: 'c.out' }, outputs: [{ name: 'out', type: 'text' }] };
    m.segments.b = { type: 'agent', inputs: { x: 'a.out' }, outputs: [{ name: 'out', type: 'text' }] };
    m.segments.c = { type: 'agent', inputs: { x: 'b.out', y: 'a.out' }, outputs: [{ name: 'out', type: 'text' }] };
  });
  assert.deepEqual(codes(long), ['wire_cycle']);
  assert.match(long[0].message, /\(a → b → c → a\)/);
  // A diamond is no cycle.
  assert.deepEqual(check((m) => {
    m.segments.left = { type: 'agent', inputs: { x: 'design.drawboard' }, outputs: [{ name: 'out', type: 'text' }] };
    m.segments.right = { type: 'agent', inputs: { x: 'design.drawboard' }, outputs: [{ name: 'out', type: 'text' }] };
    m.segments.join = { type: 'agent', inputs: { l: 'left.out', r: 'right.out' } };
  }), []);
});

test('routes: who may route, and where to (the property table, shared/pipeline-properties.mjs)', () => {
  only((m) => { m.segments.design.on = { redo: 'design' }; }, 'property_type', /segment design: on is a property of check, owner_gate, maintainer_gate, branch segments, not of agent/, ['segments', 'design', 'on']);
  only((m) => { m.segments.gate.on.redo = 'nowhere'; }, 'route_unknown_segment', /on\.redo names "nowhere", which is no segment/, ['segments', 'gate', 'on', 'redo']);
  only((m) => { m.segments.gate.on.maybe = 'design'; }, 'route_unknown_option', /on\.maybe is not among its options \(approve, redo\)/);
  only((m) => { m.segments.gate.on = ['design']; }, 'property_kind', /on must be a map/);
  only((m) => { m.segments.gate.options = ['approve', 'redo', 'redo']; }, 'property_value', /options has "redo" twice/, ['segments', 'gate', 'options', 2]);
  assert.deepEqual(check((m) => { m.segments.review.on = { fail: 'design' }; }), []);
  // A branch routes with when / else, or with on.
  const branch = { type: 'branch', inputs: { n: 'inputs.id' }, when: [{ if: 'n == a', then: 'design' }, { if: 'n matches /^b/', then: 'mesh' }], else: 'gate' };
  assert.deepEqual(check((m) => { m.segments.pick = structuredClone(branch); }), []);
  assert.deepEqual(check((m) => { m.segments.pick = { type: 'branch', on: { a: 'design' } }; }), []);
  only((m) => { m.segments.pick = { ...structuredClone(branch), else: 'nowhere' }; }, 'route_unknown_segment', /else names "nowhere"/);
  only((m) => { m.segments.pick = structuredClone(branch); m.segments.pick.when[1].then = 'nowhere'; }, 'route_unknown_segment', /when\[1\]\.then names "nowhere"/, ['segments', 'pick', 'when', 1, 'then']);
  only((m) => { m.segments.pick = structuredClone(branch); m.segments.pick.when[0] = { then: 'design' }; }, 'property_missing', /when\[0\]\.if is required/, ['segments', 'pick', 'when', 0]);
  only((m) => { m.segments.pick = { ...structuredClone(branch), when: 'n == a' }; }, 'property_kind', /when must be a list/);
  only((m) => { m.segments.design.when = []; }, 'property_type', /when is a property of branch segments, not of agent/);
  only((m) => { m.segments.design.else = 'mesh'; }, 'property_type', /else is a property of branch segments/);
  // The failure policy.
  only((m) => { m.segments.mesh.failure.then = 'nowhere'; }, 'route_unknown_segment', /failure\.then names "nowhere"/, ['segments', 'mesh', 'failure', 'then']);
  only((m) => { m.segments.mesh.failure.retries = -1; }, 'property_value', /failure\.retries must be a whole number, 0 or more/);
  only((m) => { m.segments.mesh.failure.max_sendbacks = 1.5; }, 'property_kind', /failure\.max_sendbacks must be a whole number/);
  only((m) => { m.segments.mesh.failure = 'stop'; }, 'property_kind', /failure must be a map/);
});

// -- patterns that cannot take long ----------------------------------------

test('a pattern that could take long on some texts is refused; a safe one is allowed', () => {
  const refusedFor = {
    '^(a+)+$': /a repeated part holds a repeat that can take the same characters/,
    '(a*b?)*': /a repeated part that can match empty text/,
    '\\d+\\d*': /two repeats can take the same characters one after the other/,
    'a*a?': /two repeats can take the same characters/,
    '(a|ab)*': /alternatives that can start with the same character inside a repeated part/,
    '(aa*)+': /a repeated part holds a repeat/,
    '(\\w+\\s?)*': /a repeated part holds a repeat/,
    '(.*a){12}': /a repeated part holds a repeat/,
    '^[^@]+\\.[^@]+\\.[^@]+$': /two repeats can take the same characters one after the other in more than one place \(at \[\^@\]\+\); make the repeats not overlap, e\.g\. \[\^@\.\]\+ instead of \[\^@\]\+;/,
    // Parts that share only a character beyond ASCII (checker round 2): the sets are exact code-point ranges.
    '^(?:[aĀ]|[bĀ])+$': /alternatives that can start with the same character inside a repeated part/,
    '^(?:[aĀ]|[bĀ]|[cĀ])*x$': /alternatives that can start with the same character inside a repeated part/,
    '^(?:[a\\u{100}]|[b\\u{100}])+$': /alternatives that can start with the same character inside a repeated part/,
    '^[aĀ]*[bĀ]*[cĀ]*[dĀ]*[eĀ]*[fĀ]*$': /two repeats can take the same characters one after the other/,
    '^[\\uD83D\\uDE00b]*\\u{1F600}*[c\\u{1F600}]*$': /two repeats can take the same characters/,
    '^(?:[^a-z]|Ā)+$': /alternatives that can start with the same character/,
    '^(?:.|\\u2027)+$': /alternatives that can start with the same character/,
    '^(?:\\s|\\u3000)+$': /alternatives that can start with the same character/,
    '^(?:\\W|é)+$': /alternatives that can start with the same character/,
    '^[^\\p{L}]*a*b*$': /two repeats can take the same characters/,
    '(a)\\1': /back-references/,
    '(?<x>a)\\k<x>': /back-references/,
    'a{1001}': /a count above 1000/,
    '((((((((((a{2}){2}){2}){2}){2}){2}){2}){2}){2}){2})': /the pattern is too complex to check/,
    [`^${'x'.repeat(257)}$`]: /pattern is longer than 256 characters/,
    '(': /^pattern must be a regular expression$/,
  };
  for (const [pattern, reason] of Object.entries(refusedFor)) {
    const started = performance.now();
    const problem = patternProblem(pattern);
    assert.match(problem, reason, pattern);
    assert.ok(performance.now() - started < 1000, `${pattern} took too long to check`);
  }
  assert.equal(patternProblem(5), 'pattern must be a regular expression');
  for (const pattern of ['^[a-z0-9]+(-[a-z0-9]+)*$', '^\\d+\\.\\d+\\.\\d+$', '^(foo|bar)+$', '^https?://[^\\s/]+(/\\S*)?$', '^\\p{L}+$',
    '^[^@\\s.]+@[^@\\s.]+\\.[a-z]{2,}$', '^(?=.*\\d)[a-z\\d]{8,}$', '^#[0-9a-f]{6}$', '\\.(jpg|jpeg|png)$', '^\\d{4}-\\d{2}-\\d{2}$',
    // Exact sets: these parts share no character.
    '^(?:[aĀ]|[bĂ])+$', '^(?:.|\\n)+$', '^(?:\\S|\\u3000)+$', '^(?:\\w|é)+$', '^[\\uD83D\\uDE00b]*\\u{1F601}*$', '^[^\\d]*\\d+$']) {
    assert.equal(patternProblem(pattern), '', pattern);
  }
  assert.deepEqual(PATTERN_LIMITS, { length: 256, value: 4096, count: 1000, ambiguous: 8, pairs: 1, ambiguousWithPair: 2 });
});

// -- one pair of overlapping repeats ----------------------------------------

const PAIR_REFUSED = /two repeats can take the same characters one after the other in more than one place \(at .+?\)(; a pattern that does not start with \^ counts as one)?; make the repeats not overlap/;
const UNANCHORED = /; a pattern that does not start with \^ counts as one;/;

test('a pattern may hold one pair of repeats that can take the same characters one after the other, not two', () => {
  const allowed = {
    // No pair: the repeats cannot take what lies between them, or each other's characters.
    none: ['^\\d+-\\d+$', '^[a-z]+@[a-z]+$', '^\\d+[a-z]+\\d+$', '^[^@]+@[^@]+$'],
    // Exactly one pair, side by side or across characters both can take.
    one: ['^\\d+\\d+$', '^[\\uD83D\\uDE00b]*\\u{1F600}*$', '^[^\\p{L}]*a*$','^\\d*\\d?$', '^.*foo.*$', '^[^@]+\\.[^@]+$', '^\\S+@\\S+$', '^\\S+\\S{2,}$', '^\\p{L}+\\p{L}+$', '^(?:ab)+(?:ab)+$',
      // The email pattern: [a-z0-9.-]+ and [a-z]{2,} are its only pair; '@' closes the first repeat.
      '^[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}$'],
    // A pair and a second pair that cannot reach it are still two pairs; only these keep to one.
    apart: ['^\\d+\\d+-[a-z]+@[a-z]+$', '^[a-z]+@[a-z]+-\\d+\\d+$'],
  };
  for (const [group, patterns] of Object.entries(allowed)) {
    for (const pattern of patterns) assert.equal(patternProblem(pattern), '', `${group}: ${pattern}`);
  }
  const refused = [
    // Two pairs: \S+ and \S+ across '@', and again across '.'.
    '^\\S+@\\S+\\.\\S+$',
    '^\\d+\\d+\\d+$',
    '^.*foo.*bar.*$',
    // Two pairs that are not next to each other: each split of the first is tried with every split of the second.
    '^\\d+\\d+-\\d+\\d+$',
    '^.*a.*-[a-z]+[a-z]+$',
  ];
  for (const pattern of refused) assert.match(patternProblem(pattern), PAIR_REFUSED, pattern);
  assert.doesNotMatch(patternProblem('^\\S+@\\S+\\.\\S+$'), UNANCHORED);
});

test('a pattern without ^ at its start counts as its pair once it has a repeat', () => {
  // Tried from every position of the value, so one more pair is one too many.
  for (const pattern of ['a.*b.*c', '\\d+\\d+', '.*foo.*', '[a-z]+[a-z]*@']) {
    const problem = patternProblem(pattern);
    assert.match(problem, PAIR_REFUSED, pattern);
    assert.match(problem, UNANCHORED, pattern);
  }
  for (const pattern of ['\\d+-\\d+', '[a-z]+@[a-z]+', '\\.(jpg|jpeg|png)$', 'foo', '^a+|^b+', '(?:^\\d+\\d+$)', '(?=\\d)^\\d+\\d+$']) {
    assert.equal(patternProblem(pattern), '', pattern);
  }
  // Anchored in one branch only: the other is tried from every position.
  assert.match(patternProblem('^a+a+|b+'), UNANCHORED);
});

test('a pair inside a repeated part is refused, and a lookaround\'s repeat pairs with the repeats before it', () => {
  // Inside a repeat the pair comes back with every round.
  assert.match(patternProblem('^(?:\\d+\\d+x){2}$'), /two repeats can take the same characters one after the other \(at \\d\+\)/);
  assert.match(patternProblem('^(?:\\d+\\d+x)+$'), /two repeats can take the same characters one after the other \(at \\d\+\)/);
  assert.equal(patternProblem('^(?:\\d+\\d+x)?$'), '');
  // A lookaround runs again at every split the repeats before it try.
  for (const pattern of ['^\\d+\\d+(?=\\d*x)', '^.*.*(?=.*x)', '^\\d+\\d+(?!\\d*$)', '^\\d+\\d+(?<=^\\d*x)z']) {
    assert.match(patternProblem(pattern), PAIR_REFUSED, pattern);
  }
  for (const pattern of ['^\\d+(?=\\d*x)', '^(?=.*\\d)(?=.*[a-z]).{8,}$', '^(?=.*\\d)[a-z\\d]{8,}$', '^\\d+(?=x)\\d+$']) {
    assert.equal(patternProblem(pattern), '', pattern);
  }
});

test('a lookaround inside a repeated part pairs with that part when its repeat can read over the rounds', () => {
  // It runs again in every round and reads on to the value's end: the square of the length, cubed
  // when tried from every position or after another pair (seconds at 4 KB).
  for (const pattern of ['(?:(?=\\d*x)\\d)+$', '^a*a*(?:(?=\\d*x)\\d)+$', '^\\d+\\d+;(?:(?!\\s*;)[^;])+$', '^(?:a(?<=[ab]*)b)+\\d+\\d+$']) {
    assert.match(patternProblem(pattern), PAIR_REFUSED, pattern);
  }
  assert.match(patternProblem('(?:(?=\\d*x)\\d)+$'), UNANCHORED);
  // Counted once, though each round of the part walks it again; nested repeats included.
  for (const pattern of ['^(?:(?=\\d*x)\\d)+$', '^(?:(?:(?=\\d*x)\\d)+y)+$', '^(?:(?!\\s*;)[^;])+$']) {
    assert.equal(patternProblem(pattern), '', pattern);
  }
  // A lookaround whose repeat cannot read over the rounds, or that holds no repeat, costs nothing.
  for (const pattern of ['(?:(?=\\dx?)\\d)+$', '^a*a*(?:(?=\\dx?)\\d)+$', '(?:(?!--).)*$', '^\\d+\\d+;(?:(?!--).)+$']) {
    assert.equal(patternProblem(pattern), '', pattern);
  }
});

test('with its pair used, a pattern holds at most two groups of alternatives that can start alike', () => {
  const groups = (k) => '(?:a|a)'.repeat(k);
  // Each such group doubles the time of the pair: (?:a|a){k} before \d+\d+ is 2^k times as slow.
  assert.equal(patternProblem(`^${groups(2)}\\d+\\d+$`), '');
  assert.match(patternProblem(`^${groups(3)}\\d+\\d+$`),
    /more than 2 groups of alternatives that can start with the same character in a pattern where two repeats can take the same characters one after the other;/);
  assert.match(patternProblem(`^\\d+\\d+${groups(3)}$`), /more than 2 groups of alternatives/);
  assert.match(patternProblem(`${groups(3)}\\d+x`), /more than 2 groups of alternatives .*; a pattern that does not start with \^ counts as one/);
  // Without a pair the limit stays at 8.
  assert.equal(patternProblem(`^${groups(8)}\\d+$`), '');
  assert.match(patternProblem(`^${groups(9)}\\d+$`), /more than 8 groups of alternatives that can start with the same character/);
});

test('a pattern allowed with its pair still tests values as written', () => {
  const email = { type: 'text', constraints: { pattern: '^[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}$' } };
  assert.deepEqual(checkPortDef({ name: 'mail', ...email }), []);
  assert.ok(fits(email, 'dev.user+tag@mail.example.com'));
  assert.match(messages(checkPortValue(email, 'dev@example'))[0], /must match/);
  const foo = { type: 'text', constraints: { pattern: '^.*foo.*$' } };
  assert.ok(fits(foo, 'a foo b'));
  assert.ok(!fits(foo, 'a fo b'));
  // The two-pair pattern is refused on the port, named with it, and never run on a value.
  const port = { name: 'mail', type: 'text', default: 'a@b.c', constraints: { pattern: '^\\S+@\\S+\\.\\S+$' } };
  const problems = checkPortDef(port);
  assert.deepEqual(codes(problems), ['port_constraint']);
  assert.match(problems[0].message, /mail.*pattern is not allowed: two repeats can take the same characters one after the other in more than one place/);
  assert.match(messages(checkPortValue(port, '@'.repeat(2047) + '.'.repeat(2048) + ' '))[0], /cannot be tested: pattern is not allowed/);
});

test('the worst values for the allowed pairs at the value cap are measured', (t) => {
  // Measured, not asserted: the times depend on the machine, so ms are no pass/fail.
  const n = PATTERN_LIMITS.value;
  const worst = [
    ['^\\d+\\d+$', `${'1'.repeat(n - 1)}x`],
    ['^.*.*$', `${'a'.repeat(n - 1)}\n`],
    ['^.*.*$', `${'\u{1F600}'.repeat((n - 2) / 2)}\n`],
    ['^\\S+@\\S+$', `${'@'.repeat(n - 1)} `],
    ['^\\p{L}+\\p{L}+$', `${'é'.repeat(n - 1)}1`],
    ['^.*foo.*$', `${'foo'.repeat((n - 1) / 3)}\n`],
    ['^[^@]+\\.[^@]+$', `${'.'.repeat(n - 1)}@`],
    ['^[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}$', `a@${'a.'.repeat(n / 2 - 2)}!`],
    ['^(?:a|a)(?:a|a)\\d+\\d+$', `aa${'1'.repeat(n - 3)}x`],
    ['\\d+-\\d+', '1'.repeat(n)],
    ['^\\d+(?=\\d*x)', '1'.repeat(n)],
  ];
  for (const [pattern, value] of worst) {
    assert.equal(patternProblem(pattern), '', pattern);
    assert.ok(value.length <= n, pattern);
    const port = { type: 'text', constraints: { pattern } };
    const started = performance.now();
    const found = checkPortValue(port, value);
    const ms = performance.now() - started;
    assert.equal(found.length, 1, pattern);
    t.diagnostic(`${pattern} on ${value.length} characters: ${ms.toFixed(1)} ms`);
  }
});

test('an unsafe pattern is refused where it is written and never run on a value', () => {
  // The checker's case: the default would hold a backtracking pattern for minutes.
  const port = { name: 'x', type: 'text', default: `${'a'.repeat(25)}!`, constraints: { pattern: '^(a+)+$' } };
  let started = performance.now();
  const problems = checkPortDef(port);
  assert.ok(performance.now() - started < 1000);
  assert.deepEqual(codes(problems), ['port_constraint']);
  assert.match(problems[0].message, /pattern is not allowed: a repeated part holds a repeat/);
  // A value is not tested against it, and a value too long to test does not fit.
  started = performance.now();
  assert.match(messages(checkPortValue(port, `${'a'.repeat(40)}!`))[0], /cannot be tested: pattern is not allowed/);
  assert.ok(performance.now() - started < 1000);
  assert.match(messages(checkPortValue({ type: 'text', constraints: { pattern: '^a' } }, 'a'.repeat(4097)))[0], /is longer than 4096 characters, too long to test/);
  assert.ok(fits({ type: 'text', constraints: { pattern: '^a' } }, 'a'.repeat(4096)));
  // JSON schemas too.
  assert.deepEqual(messages(checkSchemaDef({ type: 'string', pattern: '(x+x+)+y' })).length, 1);
  assert.match(messages(checkJsonSchema({ type: 'string', pattern: '(x+x+)+y' }, 'x'.repeat(40)))[0], /cannot be tested/);
  // A literal wired to a port whose pattern is refused gets that one problem, not a second for the value.
  const model = {
    pipeline: 'p',
    segments: { s: { type: 'agent', inputs: { x: { value: `${'a'.repeat(25)}!`, type: 'text', constraints: { pattern: '^(a+)+$' } } } } },
  };
  started = performance.now();
  const found = checkPipelineModel(model);
  assert.ok(performance.now() - started < 1000);
  assert.deepEqual(codes(found), ['port_constraint'], messages(found).join('\n'));
});

test('checkPortValue measure: null keeps the ref\'s claims; a ref in its place, a refusal, or the size, type and pixel limits left for later; a list\'s items too', () => {
  const port = { name: 'pic', type: 'image', constraints: { mime: 'image/png', maxBytes: 100, maxWidth: 50 } };
  const bare = { relay: 'relay-a', path: '/home/dev/pic.png' };
  const asked = [];
  const by = (answer) => (ref, info) => { asked.push([ref.path, info.type]); return answer; };
  // null: the claims, as without a measure.
  assert.deepEqual(messages(checkPortValue(port, bare, { measure: by(null) })), messages(checkPortValue(port, bare)));
  // A measured ref is checked in its place; the claims it replaced do not count.
  assert.ok(fits(port, { ...bare, mime: 'image/gif', bytes: 9999, width: 900 }, { measure: by({ ref: { ...bare, mime: 'image/png', bytes: 64, width: 40 } }) }));
  assert.deepEqual(messages(checkPortValue(port, { ...bare, mime: 'image/png', bytes: 64, width: 40 }, { measure: by({ ref: { ...bare, mime: 'image/gif', bytes: 64, width: 40 } }) })), ['is image/gif; allowed: image/png']);
  assert.deepEqual(messages(checkPortValue(port, bare, { at: 'input pic', measure: by({ refused: '/home/dev/pic.png does not exist' }) })), ['input pic: /home/dev/pic.png does not exist']);
  // later: the size, type and pixel limits wait; the extension limit and the ref's shape still count.
  assert.ok(fits(port, bare, { measure: by({ later: true }) }));
  const named = { name: 'doc', type: 'file', constraints: { extension: 'pdf', maxBytes: 10 } };
  assert.deepEqual(messages(checkPortValue(named, { relay: 'relay-a', path: 'a.txt' }, { measure: by({ later: true }) })), ['has the extension txt; allowed: pdf']);
  // A list's items each go through it; a folder never does.
  asked.length = 0;
  const list = { name: 'pics', type: 'list', constraints: { items: { type: 'image', constraints: { mime: 'image/png' } } } };
  assert.deepEqual(messages(checkPortValue(list, [bare, { ...bare, path: '/home/dev/b.png' }], { measure: by({ refused: 'gone' }) })), ['item 1: gone', 'item 2: gone']); // platform-agnostic: the refs' paths are only handed to the stub
  assert.deepEqual(asked, [['/home/dev/pic.png', 'image'], ['/home/dev/b.png', 'image']]); // platform-agnostic: what the stub was handed, no path is joined
  asked.length = 0;
  checkPortValue({ name: 'dir', type: 'folder' }, { relay: 'relay-a', path: '/home/dev' }, { measure: by({ refused: 'never' }) });
  assert.deepEqual(asked, []);
});

test('finally: a segment of the pipeline that does work and gets its inputs once for the run', () => {
  assert.deepEqual(check((m) => { m.finally = 'mesh'; }), []);
  only((m) => { m.finally = 'nowhere'; }, 'segment_unknown', /finally names "nowhere", which is no segment/, ['finally']);
  // A wrong type is told as for every segment property (then:, fanout:): it names no segment.
  only((m) => { m.finally = ['mesh']; }, 'segment_unknown', /^finally names \["mesh"\], which is no segment/, ['finally']);
  only((m) => { m.finally = 'gate'; }, 'finally_segment', /^finally: segment gate is of type owner_gate, which does no cleanup of its own/, ['finally']);
  const fanned = (name) => (m) => {
    m.segments.split = { type: 'fanout', inputs: { items: 'inputs.sizes' } };
    m.segments.each = { type: 'agent', inputs: { size: 'split.item' }, outputs: [{ name: 'done', type: 'text' }] };
    m.segments.gather = { type: 'join', fanout: 'split', inputs: { all: 'each.done' } };
    m.finally = name;
  };
  const finallyProblems = (edit) => check(edit).filter((problem) => problem.path?.[0] === 'finally');
  assert.deepEqual(finallyProblems(fanned('mesh')), []);
  const inBody = finallyProblems(fanned('each'));
  assert.deepEqual(inBody.map((problem) => problem.code), ['finally_inputs']);
  assert.match(inBody[0].message, /^finally: segment each is in the body of fanout split, so it gets its inputs only per item, never once for the run/);
  assert.deepEqual(finallyProblems(fanned('gather')).map((problem) => problem.code), ['finally_segment']);
});
