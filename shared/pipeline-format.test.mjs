import test from 'node:test';
import assert from 'node:assert/strict';

import {
  HEADER_KEYS,
  SEGMENT_TYPES,
  mirrorPathProblem,
  parsePipelineText,
  pipelineModelDifference,
  validatePipelineText,
  writePipelineText,
} from './pipeline-format.mjs';

const lines = (...parts) => parts.join('\n');

// A file with every part: comments, block and flow style, sections, an intro.
const EXAMPLE = lines(
  '---',
  'pipeline: character',
  'title: Character from pictures to VRM',
  'version: 1',
  'executor:                     # pipeline default',
  '  kind: temporary             # permanent | temporary | spawned',
  '  relay: this',
  '  provider: claude',
  '  tools: true',
  '  cwd: characters/{{inputs.id}}',
  '  auto_compact_window: 500000',
  'run:',
  '  autostart: true',
  '  paused: false',
  '  parallel: 1                 # one run at a time',
  '  queue_cap: 10',
  'limits:',
  '  images_per_run: 48',
  '  image_spend_per_day_usd: 4',
  'triggers:',
  '  - manual',
  'inputs:',
  '  - { name: id, type: text, required: true, constraints: { pattern: "^[a-z0-9-]+$" } }',
  '  - { name: refs, type: folder, required: true, description: "The source pictures" }',
  'segments:',
  '  design:',
  '    type: agent',
  '    inputs:  { refs: inputs.refs, id: inputs.id }',
  '    outputs:',
  '      - { name: drawboard, type: image, required: true }',
  '      - { name: facts, type: json, schema: design-facts }',
  '    failure: { retries: 2, then: stop }',
  '  design-gate:',
  '    type: owner_gate',
  '    inputs: { drawboard: design.drawboard }',
  '    options: [approve, redo]',
  '    on: { redo: design }',
  '  mesh:',
  '    type: script',
  '    relay: this',
  '    needs: [gpu]',
  '    inputs: { id: inputs.id }',
  '    command: ["python", "scripts/s3_mesh.py", "--id", "{{inputs.id}}"]',
  '    timeout_minutes: 40',
  'schemas:',
  '  design-facts: { type: object, required: [palette], properties: { palette: { type: array } } }',
  '---',
  '',
  'Turns a folder of pictures into a rigged model.',
  '',
  '## design',
  '',
  'You design the character from the pictures in {{inputs.refs}}.',
  '',
  '### Notes',
  '',
  '```',
  '## not a heading, this is code',
  '```',
  '',
  '## mesh',
  '',
  '(script segments have no prompt; this section is their description)',
  '',
);

test('a file with every part is read into the model', () => {
  const parsed = parsePipelineText(EXAMPLE);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.ok, true);
  const { model } = parsed;
  assert.deepEqual(Object.keys(model), ['pipeline', 'title', 'version', 'executor', 'run', 'limits', 'triggers', 'inputs', 'segments', 'schemas', 'intro']);
  assert.equal(model.pipeline, 'character');
  assert.equal(model.version, 1);
  assert.deepEqual(model.executor, { kind: 'temporary', relay: 'this', provider: 'claude', tools: true, cwd: 'characters/{{inputs.id}}', auto_compact_window: 500000 });
  assert.deepEqual(model.run, { autostart: true, paused: false, parallel: 1, queue_cap: 10 });
  assert.deepEqual(model.triggers, ['manual']);
  assert.deepEqual(model.inputs[0], { name: 'id', type: 'text', required: true, constraints: { pattern: '^[a-z0-9-]+$' } });
  assert.deepEqual(Object.keys(model.segments), ['design', 'design-gate', 'mesh']);
  assert.deepEqual(model.segments['design-gate'], { type: 'owner_gate', inputs: { drawboard: 'design.drawboard' }, options: ['approve', 'redo'], on: { redo: 'design' } });
  // Keys this file does not know inside a segment pass through.
  assert.deepEqual(model.segments.mesh.command, ['python', 'scripts/s3_mesh.py', '--id', '{{inputs.id}}']);
  assert.equal(model.segments.mesh.timeout_minutes, 40);
  // The sections are the prompts; a ## line inside a code fence is text, ### is a heading of the prompt.
  assert.equal(model.segments.design.prompt, lines(
    'You design the character from the pictures in {{inputs.refs}}.',
    '',
    '### Notes',
    '',
    '```',
    '## not a heading, this is code',
    '```',
  ));
  assert.equal(model.segments.mesh.prompt, '(script segments have no prompt; this section is their description)');
  assert.equal(Object.hasOwn(model.segments['design-gate'], 'prompt'), false);
  assert.equal(model.intro, 'Turns a folder of pictures into a rigged model.');
  assert.deepEqual(model.schemas, { 'design-facts': { type: 'object', required: ['palette'], properties: { palette: { type: 'array' } } } });
});

test('lineOf finds header entries, sections and the intro', () => {
  const { lineOf } = parsePipelineText(EXAMPLE);
  assert.equal(lineOf(['pipeline']), 2);
  assert.equal(lineOf(['run', 'parallel']), 15);
  assert.equal(lineOf(['inputs', 1]), 24);
  assert.equal(lineOf(['segments', 'design', 'inputs', 'refs']), 28);
  assert.equal(lineOf(['segments', 'design-gate', 'on', 'redo']), 37);
  assert.equal(lineOf(['segments', 'design', 'prompt']), 51);
  assert.equal(lineOf(['segments', 'mesh', 'prompt']), 61);
  assert.equal(lineOf(['intro']), 48);
  assert.equal(lineOf(['nothing', 'here']), null);
});

test('round trip: an unchanged model written over its text is that text', () => {
  const { model } = parsePipelineText(EXAMPLE);
  assert.equal(writePipelineText(model, { base: EXAMPLE }), EXAMPLE);
  // Also without a line end at the end, with CRLF line ends read as LF, and with odd spacing.
  const bare = EXAMPLE.trimEnd();
  assert.equal(writePipelineText(parsePipelineText(bare).model, { base: bare }), bare);
  const crlf = EXAMPLE.replaceAll('\n', '\r\n');
  assert.deepEqual(parsePipelineText(crlf).model, model);
  assert.equal(writePipelineText(parsePipelineText(crlf).model, { base: crlf }), EXAMPLE);
  const odd = lines('---', '# only a key', 'pipeline:    odd', '', '---', '## ghost', '') ;
  assert.equal(parsePipelineText(odd).ok, false);
  const tight = lines('---', '# only a key', 'pipeline:    odd', '', '---', 'no blank line before or after', '');
  assert.equal(writePipelineText(parsePipelineText(tight).model, { base: tight }), tight);
});

test('round trip: a model written without a base reads back as the same model', () => {
  const { model } = parsePipelineText(EXAMPLE);
  const written = writePipelineText(model);
  assert.deepEqual(parsePipelineText(written).model, model);
  // The canonical text is stable: written again from itself it does not move.
  assert.equal(writePipelineText(parsePipelineText(written).model), written);
  assert.equal(writePipelineText(parsePipelineText(written).model, { base: written }), written);
  // Its shape: header, intro, one section per prompt in segment order.
  assert.ok(written.startsWith('---\npipeline: character\ntitle: Character from pictures to VRM\nversion: 1\nexecutor:\n  kind: temporary\n'));
  assert.ok(written.endsWith('\n---\n\nTurns a folder of pictures into a rigged model.\n\n## design\n\nYou design the character from the pictures in {{inputs.refs}}.\n\n### Notes\n\n```\n## not a heading, this is code\n```\n\n## mesh\n\n(script segments have no prompt; this section is their description)\n'));

  const small = { pipeline: 'small', segments: { only: { type: 'agent', prompt: '' }, quiet: { type: 'script' } } };
  assert.equal(writePipelineText(small), lines('---', 'pipeline: small', 'segments:', '  only:', '    type: agent', '  quiet:', '    type: script', '---', '', '## only', ''));
  assert.deepEqual(parsePipelineText(writePipelineText(small)).model, small);
  const empty = { pipeline: 'empty', version: 1 };
  assert.equal(writePipelineText(empty), '---\npipeline: empty\nversion: 1\n---\n');
  assert.deepEqual(parsePipelineText(writePipelineText(empty)).model, empty);
  // Blank lines at a prompt's ends are not part of it.
  const padded = { pipeline: 'padded', segments: { a: { type: 'agent', prompt: '\n\n  text  \n\n' } }, intro: '\nhello\n' };
  assert.deepEqual(parsePipelineText(writePipelineText(padded)).model, { pipeline: 'padded', segments: { a: { type: 'agent', prompt: '  text  ' } }, intro: 'hello' });
});

test('a change touches only its lines: comments, spacing and order of the rest stay', () => {
  const { model } = parsePipelineText(EXAMPLE);

  // A property changed on the canvas.
  const one = structuredClone(model);
  one.run.parallel = 2;
  assert.equal(writePipelineText(one, { base: EXAMPLE }), EXAMPLE.replace('  parallel: 1                 # one run at a time', '  parallel: 2'));

  // A prompt edited: its section is rewritten, the others and the header are not.
  const two = structuredClone(model);
  two.segments.mesh.prompt = 'Runs the mesh script.';
  assert.equal(writePipelineText(two, { base: EXAMPLE }), EXAMPLE.replace('(script segments have no prompt; this section is their description)', 'Runs the mesh script.'));

  // failure.skip set in the form in place of then, and back: only the failure line moves, the comments stay.
  const skip = structuredClone(model);
  skip.segments.design.failure = { retries: 2, skip: true };
  const skipped = writePipelineText(skip, { base: EXAMPLE });
  assert.deepEqual(parsePipelineText(skipped).model, skip);
  assert.deepEqual(skipped.split('\n').filter((line, index) => line !== EXAMPLE.split('\n')[index]).length, 1);
  assert.match(skipped, /\n {4}failure: \{ retries: 2, skip: true \}\n/);
  assert.ok(skipped.includes('  parallel: 1                 # one run at a time'));
  assert.equal(writePipelineText(model, { base: skipped }), EXAMPLE);

  // A segment rewired: only its inputs line.
  const three = structuredClone(model);
  three.segments['design-gate'].inputs = { drawboard: 'design.drawboard', facts: 'design.facts' };
  assert.equal(
    writePipelineText(three, { base: EXAMPLE }),
    EXAMPLE.replace('    inputs: { drawboard: design.drawboard }', '    inputs: { drawboard: design.drawboard, facts: design.facts }'),
  );

  // A segment added with a prompt, one removed with its section, the intro dropped.
  const four = structuredClone(model);
  delete four.segments.mesh;
  delete four.intro;
  four.segments.check = { type: 'check', inputs: { board: 'design.drawboard' }, prompt: 'Look at the board.' };
  const written = writePipelineText(four, { base: EXAMPLE });
  assert.deepEqual(parsePipelineText(written).model, four);
  const header = EXAMPLE.slice(0, EXAMPLE.indexOf('  mesh:'));
  assert.ok(written.startsWith(header), 'the header up to the removed segment is untouched');
  assert.match(written, / {2}check:\n {4}type: check\n {4}inputs: \{ board: design\.drawboard \}\nschemas:\n {2}design-facts: /);
  assert.ok(!written.includes('## mesh') && !written.includes('rigged model'));
  assert.ok(written.endsWith('```\n\n## check\n\nLook at the board.\n'));
  // The untouched section kept its lines.
  assert.ok(written.includes('\n## design\n\nYou design the character from the pictures in {{inputs.refs}}.\n\n### Notes\n'));

  // A base that cannot be read is ignored: the model is written plainly.
  assert.equal(writePipelineText({ pipeline: 'x' }, { base: 'no header here' }), '---\npipeline: x\n---\n');
});

test('refused with line numbers: the fences and the YAML', () => {
  const first = (text) => {
    const parsed = parsePipelineText(text);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.model, null);
    return parsed.errors[0];
  };
  assert.deepEqual(first('pipeline: x\n'), { line: 1, code: 'format', message: 'a pipeline file starts with a line of three dashes (---) that opens its header' });
  assert.equal(first('').line, 1);
  assert.match(first('---\npipeline: x\n').message, /header is not closed/);
  // A YAML error carries the file's line, the header starting at line 2.
  const yaml = first(lines('---', 'pipeline: x', 'run:', '  parallel: &p 1', '---', ''));
  assert.equal(yaml.line, 4);
  assert.equal(yaml.code, 'yaml');
  assert.match(yaml.message, /anchors/);
  assert.equal(first(lines('---', 'pipeline: x', 'title: a', 'title: b', '---')).line, 4);
  assert.equal(first(lines('---', 'pipeline: x', 'segments:', '\ta: 1', '---')).line, 4);
  assert.match(first(lines('---', '- a', '- b', '---')).message, /header must be a map/);
});

test('refused with line numbers: the header\'s keys and shapes, all at once', () => {
  const parsed = parsePipelineText(lines(
    '---',
    'pipeline: Not A Key',
    'titel: typo',
    'version: 2',
    'run:',
    '  parallel: 0',
    '  paused: maybe',
    '  queue_cap: -1',
    'executor: fast',
    'triggers: manual',
    'mirror: ../outside.md',
    'segments:',
    '  inputs:',
    '    type: agent',
    '  bad key:',
    '    type: agent',
    '  step:',
    '    type: magic',
    '  untyped:',
    '    relay: this',
    '  scalar: 5',
    '  told:',
    '    type: agent',
    '    prompt: in the header',
    '---',
    '',
    '## step',
    '',
    'text',
    '',
    '## nobody',
    '',
    '## step',
    '',
  ));
  assert.equal(parsed.ok, false);
  assert.deepEqual(parsed.errors.map((error) => [error.line, error.code]), [
    [2, 'pipeline_key'],
    [3, 'unknown_key'],
    [4, 'format_version'],
    [9, 'shape'],
    [10, 'shape'],
    [11, 'mirror_path'],
    [13, 'segment_key'],
    [15, 'segment_key'],
    [18, 'segment_type'],
    [19, 'segment_type'],
    [21, 'shape'],
    [24, 'prompt_in_header'],
    [31, 'section_unknown'],
    [33, 'section_twice'],
  ]);
  assert.match(parsed.errors[1].message, /unknown header key "titel"/);
  assert.match(parsed.errors[12].message, /no segment is named "nobody".*###/);
  assert.match(parsed.errors[13].message, /first is at line 27/);
  // The run fields are properties: a wrong value there is a problem of the model, not a format error.
  assert.equal(parsed.errors.some((error) => error.line >= 6 && error.line <= 8), false);
  // A missing pipeline key is told at the header's first line.
  assert.deepEqual(parsePipelineText('---\ntitle: x\n---\n').errors.map((error) => [error.line, error.code]), [[2, 'pipeline_key']]);
});

test('the header keys and segment types are the plan\'s', () => {
  assert.deepEqual([...HEADER_KEYS], ['pipeline', 'title', 'version', 'executor', 'run', 'limits', 'triggers', 'inputs', 'outputs', 'segments', 'schemas', 'mirror', 'layout', 'project', 'controls', 'use', 'maintainer', 'finally']);
  assert.deepEqual([...SEGMENT_TYPES], ['agent', 'script', 'image', 'audio', 'check', 'owner_gate', 'maintainer_gate', 'branch', 'http', 'fanout', 'join', 'pipeline', 'wait_control', 'resources', 'pick', 'relay_hold', 'relay_reboot']);
  const every = lines(
    '---', 'pipeline: all', 'title: t', 'version: 1', 'executor: {}', 'run: {}', 'limits: {}', 'triggers: []', 'inputs: []', 'outputs: []',
    'segments: {}', 'schemas: {}', 'mirror: pipelines/all.pipeline.md', 'layout: { a: { x: 1, y: 2 } }', 'project: { key: demo, milestone: per_run }', '---', '',
  );
  assert.deepEqual(parsePipelineText(every).errors, []);
});

test('mirror paths: relative and inside the folder', () => {
  // platform-agnostic: the paths are judged as text, whatever the host.
  for (const good of ['a.md', 'pipelines/character.pipeline.md', 'deep\\er\\file.md', 'with space/x.md', '.hidden/x']) {
    assert.equal(mirrorPathProblem(good), '', good);
  }
  for (const bad of ['', '   ', '/abs/x.md', '\\abs\\x.md', 'C:/x.md', 'c:x.md', '../x.md', 'a/../../x.md', 'a//b.md', './a.md', 'a/', 'x\u0000y', 5, null, 'x'.repeat(401)]) {
    assert.notEqual(mirrorPathProblem(bad), '', String(bad));
  }
});

test('validatePipelineText adds the port and wiring problems with their lines', () => {
  const ok = validatePipelineText(EXAMPLE);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.problems, []);

  const text = lines(
    '---',
    'pipeline: wired',
    'inputs:',
    '  - { name: id, type: text }',
    '  - { name: n, type: nummer }',
    'segments:',
    '  a:',
    '    type: agent',
    '    inputs:',
    '      id: inputs.id',
    '      gone: inputs.gone',
    '      back: b.out',
    '    outputs:',
    '      - { name: out, type: text }',
    '  b:',
    '    type: agent',
    '    inputs: { in: a.out, typed: { from: a.out, type: number } }',
    '    outputs: [{ name: out, type: text }]',
    '---',
    '',
  );
  const checked = validatePipelineText(text);
  assert.equal(checked.ok, true, 'the file reads; the problems are the model\'s');
  assert.deepEqual(checked.problems.map((problem) => [problem.line, problem.code]), [
    [5, 'port_type'],
    [11, 'wire_unknown_input'],
    [12, 'wire_cycle'],
    [17, 'wire_type'],
  ]);
  assert.deepEqual(checked.problems[3].path, ['segments', 'b', 'inputs', 'typed']);
  // A file that does not read has no problems list to show.
  assert.deepEqual(validatePipelineText('nothing').problems, []);
});

test('validatePipelineText adds the property problems with their lines; the file still reads', () => {
  const checked = validatePipelineText(lines(
    '---',
    'pipeline: props',
    'run:',
    '  parallel: 0',
    '  paused: maybe',
    '  queue_cap: -1',
    '  burst: 3',
    'segments:',
    '  a:',
    '    type: agent',
    '    options: [yes, no]',
    '  s:',
    '    type: script',
    '    timeout_minutes: soon',
    '---',
    '',
  ));
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.problems.map((problem) => [problem.line, problem.code]), [
    [4, 'property_value'],
    [5, 'property_kind'],
    [6, 'property_value'],
    [7, 'property_unknown'],
    [11, 'property_type'],
    [12, 'property_missing'],
    [14, 'property_kind'],
  ]);
  assert.match(checked.problems[3].message, /unknown property "run\.burst" \(known: autostart, paused, parallel, queue_cap, max_steps\)/);
  assert.match(checked.problems[0].message, /^run\.parallel must be a whole number, 1 or more$/);
  assert.match(checked.problems[4].message, /^segment a: options is a property of owner_gate, maintainer_gate segments, not of agent$/);
  assert.match(checked.problems[5].message, /^segment s: script or command is required$/);
});

// -- writing a model only as a file that reads back the same ----------------

const TWO = lines('---', 'pipeline: p', 'segments:', '  a:', '    type: agent', '  b:', '    type: agent', '---', '', '## a', '', 'A', '', '## b', '', 'B', '');

test('a prompt that would not read back the same is refused, never written', () => {
  const { model } = parsePipelineText(TWO);
  const withPrompt = (prompt) => ({ ...model, segments: { ...model.segments, a: { ...model.segments.a, prompt } } });
  // An open code fence would hide section b; a "## b" line would start it.
  assert.throws(() => writePipelineText(withPrompt('Use this:\n```js\nconsole.log(1)'), { base: TWO }),
    { name: 'TypeError', message: /^the prompt of segment a cannot be written: the code fence opened in its line 2 \(```\) is not closed/ });
  assert.throws(() => writePipelineText(withPrompt('Intro\n\n## b\n\nmore of a'), { base: TWO }),
    { name: 'TypeError', message: /^the prompt of segment a cannot be written: its line 3 \("## b"\) would open a section: a heading inside it needs ### or deeper/ });
  assert.throws(() => writePipelineText({ ...model, intro: 'Before\n~~~\nopen' }), /^TypeError: the intro cannot be written: the code fence opened in its line 2/);
  // What does read back is written: closed fences (with a heading inside), deeper headings, ## without a space.
  for (const prompt of ['```\n## b\n```', '~~~~\n```\n~~~~\nafter', '### Notes\n\n##b', '# top']) {
    const next = withPrompt(prompt);
    const back = parsePipelineText(writePipelineText(next, { base: TWO }));
    assert.equal(back.ok, true, prompt);
    assert.equal(pipelineModelDifference(next, back.model), '', prompt);
    assert.equal(back.model.segments.b.prompt, 'B', prompt);
  }
});

test('pipelineModelDifference: the first path where the model read back differs', () => {
  const { model } = parsePipelineText(TWO);
  assert.equal(pipelineModelDifference(model, structuredClone(model)), '');
  // What the writer drops or trims is no difference: blank edges, CRLF, a null prompt, an empty intro, key order.
  const loose = structuredClone(model);
  loose.segments.a.prompt = '\n\nA\r\n\n';
  loose.intro = '';
  loose.segments = { b: loose.segments.b, a: loose.segments.a };
  assert.equal(pipelineModelDifference(loose, model), '');
  const dropped = structuredClone(model);
  delete dropped.segments.a.prompt;
  assert.equal(pipelineModelDifference({ ...model, segments: { ...model.segments, a: { type: 'agent', prompt: null } } }, dropped), '');
  // A lost or moved prompt is named by its path.
  const lost = structuredClone(model);
  delete lost.segments.b.prompt;
  assert.equal(pipelineModelDifference(model, lost), 'segments.b.prompt');
  const moved = structuredClone(model);
  moved.segments.a.prompt = 'A\n\nB';
  assert.equal(pipelineModelDifference(model, moved), 'segments.a.prompt');
  assert.equal(pipelineModelDifference({ ...model, triggers: ['manual'] }, { ...model, triggers: [] }), 'triggers');
  assert.equal(pipelineModelDifference(null, model), '(the model)');
});

test('a header nested past the limit is refused with its line, in the reader and in the check', () => {
  for (const nested of [`x: ${'['.repeat(8192)}${']'.repeat(8192)}`, `x: ${'{ a: '.repeat(8192)}1${' }'.repeat(8192)}`, `deep:\n  ${'- '.repeat(4096)}1`]) {
    const text = `---\npipeline: p\n${nested}\n---\n`;
    const parsed = parsePipelineText(text);
    assert.equal(parsed.ok, false);
    assert.match(parsed.errors[0].message, /nest deeper than 64 levels/);
    assert.ok([3, 4].includes(parsed.errors[0].line), `line ${parsed.errors[0].line}`);
    const checked = validatePipelineText(text);
    assert.deepEqual([checked.ok, checked.errors[0].line], [false, parsed.errors[0].line]);
  }
});
