import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EXECUTOR_KINDS,
  EXECUTOR_TOOLS,
  HTTP_SEGMENT_METHODS,
  IMPLICIT_OUTPUTS,
  NOT_BUILT_PROPERTIES,
  PIPELINE_PROPERTY_SCOPES,
  PROPERTY_KINDS,
  ROUTING_SEGMENT_TYPES,
  SEGMENT_TYPES,
  SEGMENT_TYPE_PROPERTIES,
  TRIGGER_KINDS,
  TRIGGER_LIMITS,
  TOOLS_POLICY_PROVIDERS,
  MAINTAINER_CASE_ON,
  MAINTAINER_THRESHOLD_KEYS,
  checkPipelineProperties,
  effectiveExecutor,
  executorMcpModelWarnings,
  effectiveMaintainer,
  maintainerRuleProblems,
  executorRuleProblems,
  propertyLabelKey,
  scopeProperties,
  segmentProperties,
  triggerEntry,
} from './pipeline-properties.mjs';
import { HEADER_KEYS, validatePipelineText } from './pipeline-format.mjs';
import * as ports from './pipeline-ports.mjs';
import { PICK_OUTPUTS, RELAY_HOLD_OUTPUTS, RELAY_REBOOT_OUTPUTS, RESOURCES_OUTPUTS } from './pipeline-local-segments.mjs';

const codes = (problems) => problems.map((problem) => problem.code);
const messages = (problems) => problems.map((problem) => problem.message);

test('the table holds the properties the plan names, per scope and per segment type', () => {
  const keys = (scope) => Object.keys(scopeProperties(scope));
  assert.deepEqual(keys('pipeline'), [...HEADER_KEYS]);
  assert.deepEqual(keys('executor'), ['kind', 'relay', 'provider', 'model', 'effort', 'mode', 'tools', 'cwd', 'title', 'group', 'auto_compact_window', 'scope', 'session', 'rotate_after_tokens', 'mcp']);
  assert.deepEqual(keys('run'), ['autostart', 'paused', 'parallel', 'queue_cap', 'max_steps']);
  // Whole, 1 to 16, default 4.
  assert.deepEqual({ ...scopeProperties('run').max_steps }, { kind: 'number', integer: true, minimum: 1, maximum: 16, default: 4 });
  assert.deepEqual(keys('limits'), ['images_per_run', 'image_spend_per_day_usd', 'audio_per_run']);
  assert.deepEqual(keys('failure'), ['retries', 'then', 'max_sendbacks', 'skip']);
  // Plan l.241: the defaults the engine applies are named in the table.
  const defaults = (scope) => Object.fromEntries(Object.entries(scopeProperties(scope)).filter(([, spec]) => spec.default !== undefined).map(([key, spec]) => [key, spec.default]));
  assert.deepEqual(defaults('run'), { autostart: true, paused: false, parallel: 1, queue_cap: 10, max_steps: 4 });
  assert.deepEqual(defaults('failure'), { retries: 0, then: 'stop', max_sendbacks: 2, skip: false });
  assert.deepEqual(keys('project'), ['key', 'milestone']);
  assert.deepEqual(keys('segment'), ['type', 'inputs', 'outputs', 'failure', 'executor', 'hook_visible']);
  assert.deepEqual(keys('trigger_schedule'), ['name', 'at', 'every_minutes', 'once', 'inputs']);
  assert.deepEqual(keys('trigger_webhook'), ['hook', 'map']);
  assert.deepEqual(keys('trigger_event'), ['name', 'type', 'session', 'project', 'slice_state', 'pipeline', 'bot', 'match', 'map']);
  assert.deepEqual([...TRIGGER_KINDS], ['manual', 'schedule', 'webhook', 'event']);
  assert.equal(scopeProperties('nope'), null);
  assert.equal(scopeProperties('toString'), null);

  assert.deepEqual(Object.keys(SEGMENT_TYPE_PROPERTIES), [...SEGMENT_TYPES]);
  const own = (type) => Object.keys(SEGMENT_TYPE_PROPERTIES[type].properties);
  assert.deepEqual(own('agent'), ['timeout_minutes']);
  assert.deepEqual(own('check'), ['executor_must_differ_from', 'on', 'timeout_minutes']);
  assert.deepEqual(own('owner_gate'), ['options', 'on', 'hook_settle']);
  assert.deepEqual(own('branch'), ['when', 'else', 'on']);
  assert.deepEqual(own('script'), ['relay', 'needs', 'command', 'script', 'args', 'program', 'offline', 'timeout_minutes']);
  // Exactly one of command and script; program auto by default.
  assert.deepEqual({ ...SEGMENT_TYPE_PROPERTIES.script.properties.command }, { kind: 'argv', required: true, unless: 'script', placeholders: true });
  assert.equal(SEGMENT_TYPE_PROPERTIES.script.properties.program.default, 'auto');
  assert.deepEqual({ ...SEGMENT_TYPE_PROPERTIES.script.properties.offline, values: [...SEGMENT_TYPE_PROPERTIES.script.properties.offline.values] }, { kind: 'choice', values: ['fail', 'skip'], default: 'fail' });
  assert.deepEqual(own('http'), ['method', 'url', 'headers', 'body', 'expect_status', 'request_timeout_seconds', 'allow_private', 'timeout_minutes']);
  assert.deepEqual(own('image'), ['preset', 'size', 'quality', 'count', 'timeout_minutes']);
  assert.deepEqual(own('fanout'), ['max_parallel', 'max_items']);
  assert.deepEqual({ ...SEGMENT_TYPE_PROPERTIES.fanout.properties.max_parallel }, { kind: 'number', integer: true, minimum: 1, maximum: 16, default: 4 });
  assert.deepEqual({ ...SEGMENT_TYPE_PROPERTIES.fanout.properties.max_items }, { kind: 'number', integer: true, minimum: 1, maximum: 1000, default: 100 });
  assert.deepEqual(own('join'), ['fanout']);
  // The key of the pipeline it runs.
  assert.deepEqual(own('pipeline'), ['pipeline', 'relay', 'offline', 'timeout_minutes']);
  assert.deepEqual({ ...SEGMENT_TYPE_PROPERTIES.pipeline.properties.pipeline }, { kind: 'text', required: true, pattern: '^[a-z0-9][a-z0-9_-]{0,39}$' });
  assert.deepEqual({ ...SEGMENT_TYPE_PROPERTIES.join.properties.fanout }, { kind: 'segment', required: true });
  assert.deepEqual(own('wait_control'), ['control', 'wait_for']);
  assert.deepEqual(own('resources'), ['min_mem_mb', 'min_disk_mb', 'max_load', 'needs_gpu']);
  assert.deepEqual(own('pick'), ['where', 'order_by', 'prefer']);
  assert.deepEqual(own('relay_hold'), ['deadline_minutes', 'settle_seconds', 'lease_minutes', 'watcher_hours', 'poll_seconds', 'busy_command']);
  assert.deepEqual(own('relay_reboot'), ['dry_run']);
  assert.deepEqual(keys('control'), ['type', 'title', 'default']);
  // The engine's step timeout: whole minutes, 1 to 1440.
  assert.deepEqual({ ...SEGMENT_TYPE_PROPERTIES.agent.properties.timeout_minutes }, { kind: 'number', integer: true, minimum: 1, maximum: 1440 });
  assert.deepEqual(Object.keys(segmentProperties('script')), ['type', 'inputs', 'outputs', 'failure', 'executor', 'hook_visible', 'relay', 'needs', 'command', 'script', 'args', 'program', 'offline', 'timeout_minutes']);
  assert.equal(segmentProperties('magic'), null);

  // What pipeline-ports took from its own lists now comes from the table.
  assert.deepEqual([...ROUTING_SEGMENT_TYPES], ['check', 'owner_gate', 'maintainer_gate', 'branch']);
  assert.deepEqual(IMPLICIT_OUTPUTS, {
    check: [{ name: 'verdict', type: 'json' }],
    // Item is json here; with the model its type comes from the wired list.
    fanout: [{ name: 'item', type: 'json' }, { name: 'index', type: 'number' }],
    join: [{ name: 'dropped', type: 'list', items: { type: 'number' } }, { name: 'skipped', type: 'list', items: { type: 'number' } }],
    owner_gate: [{ name: 'choice', type: 'text' }, { name: 'note', type: 'text', required: false }],
    maintainer_gate: [{ name: 'choice', type: 'text' }, { name: 'note', type: 'text', required: false }],
    http: [{ name: 'status', type: 'number' }, { name: 'body', type: 'json' }],
    // Step 5: the value the control had when the gate let the run on.
    wait_control: [{ name: 'value', type: 'boolean' }],
    resources: [...RESOURCES_OUTPUTS],
    pick: [...PICK_OUTPUTS],
    relay_hold: [...RELAY_HOLD_OUTPUTS],
    relay_reboot: [...RELAY_REBOOT_OUTPUTS],
  });
  assert.equal(ports.ROUTING_SEGMENT_TYPES, ROUTING_SEGMENT_TYPES);
  assert.equal(ports.IMPLICIT_OUTPUTS, IMPLICIT_OUTPUTS);
  assert.deepEqual([...EXECUTOR_KINDS], ['permanent', 'temporary', 'spawned']);
  assert.deepEqual({ ...SEGMENT_TYPE_PROPERTIES.http.properties.method }, { kind: 'choice', values: HTTP_SEGMENT_METHODS, default: 'GET' });
  assert.deepEqual([...HTTP_SEGMENT_METHODS], ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
});

test('every spec is plain data of a known kind, frozen, with a label key', () => {
  const walk = (spec, where) => {
    assert.ok(PROPERTY_KINDS.includes(spec.kind), `${where}: kind ${spec.kind}`);
    assert.ok(Object.isFrozen(spec), `${where} is frozen`);
    if (spec.kind === 'map' && spec.scope) assert.ok(scopeProperties(spec.scope), `${where}: scope ${spec.scope}`);
    if (spec.kind === 'map' && !spec.scope) walk(spec.values, `${where}.values`);
    if (spec.kind === 'list') walk(spec.items, `${where}.items`);
    if (spec.kind === 'choice') assert.ok(spec.values.length > 0, `${where}: values`);
    if (spec.pattern !== undefined) assert.doesNotThrow(() => new RegExp(spec.pattern, 'u'), where);
  };
  for (const [scope, { properties }] of Object.entries(PIPELINE_PROPERTY_SCOPES)) {
    for (const [key, spec] of Object.entries(properties)) walk(spec, `${scope}.${key}`);
  }
  for (const [type, { properties }] of Object.entries(SEGMENT_TYPE_PROPERTIES)) {
    for (const [key, spec] of Object.entries(properties)) walk(spec, `${type}.${key}`);
  }
  assert.equal(JSON.parse(JSON.stringify(PIPELINE_PROPERTY_SCOPES)).run.properties.parallel.minimum, 1);
  assert.throws(() => { PIPELINE_PROPERTY_SCOPES.run.properties.parallel.minimum = 0; }, TypeError);
  // The placeholders flag marks where {{...}} is filled at run time.
  assert.equal(scopeProperties('executor').cwd.placeholders, true);
  // A step fills its model and effort; never its provider, never the maintainer's.
  assert.deepEqual(['provider', 'model', 'effort'].map((key) => scopeProperties('executor')[key].placeholders === true), [false, true, true]);
  assert.deepEqual(['provider', 'model', 'effort', 'cwd'].map((key) => scopeProperties('maintainer')[key].placeholders === true), [false, false, false, false]);
  assert.equal(SEGMENT_TYPE_PROPERTIES.script.properties.command.placeholders, true);
  assert.equal(SEGMENT_TYPE_PROPERTIES.http.properties.url.placeholders, true);
  // A secret may stand only in an http segment's url, header values and body.
  const secretSpots = [];
  for (const [type, { properties }] of Object.entries(SEGMENT_TYPE_PROPERTIES)) {
    for (const [key, spec] of Object.entries(properties)) if (spec.secrets || spec.values?.secrets) secretSpots.push(`${type}.${key}`);
  }
  assert.deepEqual(secretSpots, ['http.url', 'http.headers', 'http.body']);
  assert.equal(propertyLabelKey('executor', 'cwd'), 'pipelines.property.executor.cwd');
  assert.equal(propertyLabelKey('segment.script', 'command'), 'pipelines.property.segment.script.command');
});

const model = () => ({
  pipeline: 'demo',
  title: 'Demo',
  version: 1,
  executor: { kind: 'temporary', relay: 'this', provider: 'claude', tools: true, cwd: 'work/{{inputs.id}}', auto_compact_window: 500000, scope: 'run' },
  run: { autostart: true, paused: false, parallel: 2, queue_cap: 0 },
  limits: { images_per_run: 48, image_spend_per_day_usd: 4.5 },
  triggers: [
    'manual',
    { schedule: { name: 'nightly', at: '2026-12-18T02:00:00Z', every_minutes: 1440, inputs: { id: 'n1' } } },
    { schedule: { every_minutes: 60, once: false } },
    { webhook: { hook: 'inbox', map: { id: 'body.ref.id' } } },
    { event: { type: 'project_changed', project: 'demo', slice_state: 'verified', map: { id: 'event.detail.sliceKey' } } },
  ],
  inputs: [{ name: 'id', type: 'text' }],
  segments: {
    design: { type: 'agent', executor: { model: 'opus', effort: 'high' }, failure: { retries: 2, then: 'stop' }, prompt: 'Design it.' },
    review: { type: 'check', executor_must_differ_from: 'design', on: { fail: 'design' } },
    gate: { type: 'owner_gate', options: ['approve', 'redo'], on: { redo: 'design' } },
    pick: { type: 'branch', when: [{ if: 'x == 1', then: 'gate' }], else: 'design' },
    mesh: { type: 'script', relay: 'this', needs: ['gpu'], command: ['python', 'mesh.py', '{{inputs.id}}'], timeout_minutes: 40, failure: { retries: 1, then: 'design', max_sendbacks: 2 } },
    post: { type: 'http', method: 'POST', url: 'https://example.com/hook', headers: { 'x-run': '{{run.id}}' }, body: { id: '{{inputs.id}}' }, expect_status: [200, 201], request_timeout_seconds: 60, allow_private: false },
    paint: { type: 'image', preset: 'sheet', size: '1024x1024', quality: 'high', count: 4, failure: { retries: 1, skip: true } },
  },
  schemas: {},
  mirror: 'pipelines/demo.pipeline.md',
  layout: { design: { x: 1, y: 2 } },
  project: { key: 'demo', milestone: 'per_run' },
  intro: 'What it does.',
});
const check = (edit) => {
  const value = model();
  edit?.(value);
  return checkPipelineProperties(value);
};
const only = (edit, code, pattern, path) => {
  const problems = check(edit);
  assert.deepEqual(codes(problems), [code], messages(problems).join('\n'));
  assert.match(problems[0].message, pattern);
  if (path) assert.deepEqual(problems[0].path, path);
};

test('a pipeline that uses every property of the table has no problems', () => {
  assert.deepEqual(check(), []);
  assert.deepEqual(checkPipelineProperties({ pipeline: 'empty' }), []);
  assert.deepEqual(checkPipelineProperties(null), []);
  // The intro and the prompts are the model's, not header properties.
  assert.deepEqual(check((m) => { m.segments.gate.prompt = 'Choose.'; }), []);
});

test('an unknown property, or one of another segment type, is a problem with its path', () => {
  only((m) => { m.executor.temperature = 1; }, 'property_unknown', /^unknown property "executor\.temperature" \(known: kind, relay, provider, /, ['executor', 'temperature']);
  only((m) => { m.run.burst = 3; }, 'property_unknown', /"run\.burst"/, ['run', 'burst']);
  only((m) => { m.segments.design.failure.backoff = 5; }, 'property_unknown', /^segment design: unknown property "failure\.backoff"/, ['segments', 'design', 'failure', 'backoff']);
  only((m) => { m.segments.design.color = 'red'; }, 'property_unknown', /^segment design: unknown property "color" \(known: type, inputs, outputs, failure, executor, hook_visible, timeout_minutes\)/);
  only((m) => { m.segments.mesh.url = 'https://example.com'; }, 'property_type', /^segment mesh: url is a property of http segments, not of script$/, ['segments', 'mesh', 'url']);
  only((m) => { m.segments.design.on = { a: 'gate' }; }, 'property_type', /on is a property of check, owner_gate, maintainer_gate, branch segments/);
  only((m) => { m.segments.pick.when[0].unless = 'y'; }, 'property_unknown', /"when\[0\]\.unless"/, ['segments', 'pick', 'when', 0, 'unless']);
  only((m) => { m.limits.runs_per_day = 3; }, 'property_unknown', /^unknown property "limits\.runs_per_day" \(known: images_per_run, image_spend_per_day_usd, audio_per_run\)$/, ['limits', 'runs_per_day']);
  only((m) => { m.project.owner = 'x'; }, 'property_unknown', /^unknown property "project\.owner" \(known: key, milestone\)$/, ['project', 'owner']);
  only((m) => { m.segments.review.strictness = 2; }, 'property_unknown', /^segment review: unknown property "strictness" \(known: type, inputs, outputs, failure, executor, hook_visible, executor_must_differ_from, on, timeout_minutes\)$/, ['segments', 'review', 'strictness']);
  only((m) => { m.segments.post.retry_on = [500]; }, 'property_unknown', /^segment post: unknown property "retry_on" \(known: .*method, url, headers, body, expect_status, request_timeout_seconds, allow_private, timeout_minutes\)$/, ['segments', 'post', 'retry_on']);
  only((m) => { m.segments.paint.style = 'flat'; }, 'property_unknown', /^segment paint: unknown property "style" \(known: .*preset, size, quality, count, timeout_minutes\)$/, ['segments', 'paint', 'style']);
  // A property of other segment types names them.
  only((m) => { m.segments.gate.timeout_minutes = 5; }, 'property_type', /timeout_minutes is a property of agent, script, image, audio, check, http, pipeline segments, not of owner_gate/);
  assert.deepEqual(check((m) => { m.segments.design.timeout_minutes = 5; }), []);
  only((m) => { m.segments.design.timeout_minutes = 1441; }, 'property_value', /timeout_minutes must be a whole number from 1 to 1440/);
});

test('an event trigger on session_idle_stopped parses clean; an unknown field of it is a problem', () => {
  const idle = { event: { type: 'session_idle_stopped', session: 'conv-1', project: 'prj_1', match: 'idle', map: { id: 'event.detail.sessionId' } } };
  assert.deepEqual(check((m) => { m.triggers.push(idle); }), []);
  const problems = check((m) => { m.triggers.push({ event: { type: 'session_idle_stopped', minutes: 5 } }); });
  assert.deepEqual(codes(problems), ['property_unknown'], messages(problems).join('\n'));
  assert.match(problems[0].message, /minutes/);
});

test('tools: false and decision, rotate_after_tokens: values and where they hold', () => {
  assert.deepEqual(NOT_BUILT_PROPERTIES, {});
  assert.deepEqual([...EXECUTOR_TOOLS], [true, false, 'decision']);
  assert.deepEqual([...TOOLS_POLICY_PROVIDERS], ['claude', 'claude-api', 'deepseek', 'openai-api', 'gemini', 'gemini-plan', 'openai-codex', 'codex-plan']);
  // The sample's executor: temporary, this relay, claude, scope run.
  for (const tools of [true, false, 'decision']) assert.deepEqual(check((m) => { m.executor.tools = tools; }), []);
  for (const provider of ['claude-api', 'deepseek']) assert.deepEqual(check((m) => { m.executor.tools = 'decision'; m.executor.provider = provider; }), []);
  assert.deepEqual(check((m) => { m.executor.rotate_after_tokens = 10000; }), []);
  assert.deepEqual(check((m) => { m.executor.kind = 'spawned'; m.executor.rotate_after_tokens = 200000; }), []);
  // Wrong values.
  only((m) => { m.executor.tools = 'some'; }, 'property_value', /^executor\.tools must be one of true, false, decision$/, ['executor', 'tools']);
  only((m) => { m.executor.rotate_after_tokens = 9999; }, 'property_value', /^executor\.rotate_after_tokens must be a whole number, 10000 or more$/, ['executor', 'rotate_after_tokens']);
  only((m) => { m.segments.design.executor.rotate_after_tokens = 'soon'; }, 'property_kind', /^segment design: executor\.rotate_after_tokens must be a whole number, 10000 or more$/, ['segments', 'design', 'executor', 'rotate_after_tokens']);
  only((m) => { m.run.rotate_after_tokens = 1; }, 'property_unknown', /^unknown property "run\.rotate_after_tokens" \(known: autostart, paused, parallel, queue_cap, max_steps\)$/, ['run', 'rotate_after_tokens']);
});

test('tools: false and decision only where OAR enforces them: its own session, a Claude CLI provider, this relay', () => {
  only((m) => { m.executor.tools = 'decision'; m.executor.provider = 'codex'; }, 'tools_not_enforced', /^executor\.tools: decision is not enforced by codex$/, ['executor', 'tools']);
  only((m) => { m.executor.tools = false; delete m.executor.provider; }, 'tools_not_enforced', /^executor\.tools: false is not enforced by the default provider$/, ['executor', 'tools']);
  only((m) => { m.executor.tools = 'decision'; m.executor.relay = 'relay-b'; }, 'tools_not_enforced', /^executor\.tools: decision is not enforced on a peer executor$/, ['executor', 'tools']);
  only((m) => { m.executor.tools = false; m.executor.relay = '@relay-b'; }, 'tools_not_enforced', /^executor\.tools: false is not enforced on a peer executor$/);
  assert.deepEqual(check((m) => { m.executor.tools = 'decision'; m.executor.relay = '@self'; }), []);
  only((m) => { m.executor.tools = 'decision'; m.executor.kind = 'permanent'; m.executor.session = 'abc'; }, 'tools_not_enforced', /^executor\.tools: decision is not enforced on a permanent session \(OAR did not make it\)$/);
  // A segment's own executor is checked on its merged settings, at the key it sets.
  only((m) => { m.segments.design.executor.tools = 'decision'; m.segments.design.executor.provider = 'github'; }, 'tools_not_enforced', /^segment design: executor\.tools: decision is not enforced by github$/, ['segments', 'design', 'executor', 'tools']);
  only((m) => { m.executor.tools = 'decision'; m.segments.design.executor.relay = 'relay-b'; }, 'tools_not_enforced', /^segment design: executor\.tools: decision is not enforced on a peer executor$/, ['segments', 'design', 'executor']);
  // A segment that sets none of the keys these rules read inherits the default's verdict.
  assert.deepEqual(codes(check((m) => { m.executor.tools = 'decision'; m.executor.provider = 'codex'; })), ['tools_not_enforced']);
  // Its own true puts it back.
  assert.deepEqual(check((m) => { m.executor.provider = 'codex'; m.segments.design.executor.tools = true; }), []);
});

test('rotate_after_tokens: a session OAR made and reuses, on this relay', () => {
  only((m) => { m.executor.rotate_after_tokens = 50000; m.executor.scope = 'step'; }, 'rotate_not_applicable', /^executor\.rotate_after_tokens applies to kind spawned, or temporary with scope run$/, ['executor', 'rotate_after_tokens']);
  only((m) => { m.executor.rotate_after_tokens = 50000; m.executor.kind = 'permanent'; m.executor.session = 'abc'; }, 'rotate_not_applicable', /applies to kind spawned, or temporary with scope run/);
  only((m) => { m.executor.rotate_after_tokens = 50000; m.executor.relay = 'relay-b'; }, 'rotate_not_applicable', /^executor\.rotate_after_tokens is not built for a peer executor$/);
  only((m) => { m.segments.design.executor.rotate_after_tokens = 50000; m.segments.design.executor.scope = 'step'; }, 'rotate_not_applicable', /^segment design: executor\.rotate_after_tokens applies to/, ['segments', 'design', 'executor', 'rotate_after_tokens']);
});

test('effectiveExecutor and executorRuleProblems: the defaults under the layers, empty values skipped', () => {
  const model = { executor: { provider: 'claude', tools: 'decision' }, segments: { a: { executor: { kind: 'spawned', provider: '', rotate_after_tokens: 20000 } } } };
  assert.deepEqual(effectiveExecutor(model), { kind: 'temporary', scope: 'step', relay: 'this', tools: 'decision', provider: 'claude' });
  assert.deepEqual(effectiveExecutor(model, 'a'), { kind: 'spawned', scope: 'step', relay: 'this', tools: 'decision', provider: 'claude', rotate_after_tokens: 20000 });
  assert.deepEqual(executorRuleProblems(effectiveExecutor(model, 'a')), []);
  assert.deepEqual(executorRuleProblems({ kind: 'temporary', relay: 'this', tools: true, rotate_after_tokens: 20000 }).map((p) => p.code), ['rotate_not_applicable']);
  assert.deepEqual(executorRuleProblems({}), []);
});

test('failure.skip: a boolean, and not together with failure.then; the conflict is told at both fields', () => {
  only((m) => { m.segments.paint.failure.skip = 'yes'; }, 'property_kind', /failure\.skip/, ['segments', 'paint', 'failure', 'skip']);
  const problems = check((m) => { m.segments.design.failure.skip = true; });
  assert.deepEqual(codes(problems), ['failure_skip_with_then', 'failure_skip_with_then']);
  assert.deepEqual(problems.map((problem) => problem.path), [['segments', 'design', 'failure', 'skip'], ['segments', 'design', 'failure', 'then']]);
  assert.match(problems[0].message, /^segment design: failure\.skip cannot be set together with failure\.then/);
  assert.deepEqual(check((m) => { m.segments.design.failure = { retries: 2, skip: false, then: 'stop' }; }), [], 'skip: false is the default');
});

test('hook_visible: true, false or a list of port names; hook_settle only a boolean of owner_gate', () => {
  assert.deepEqual(check((m) => { m.segments.design.hook_visible = true; m.segments.gate.hook_settle = true; }), []);
  assert.deepEqual(check((m) => { m.segments.design.hook_visible = ['title', 'sheet']; m.segments.gate.hook_settle = false; }), []);
  only((m) => { m.segments.design.hook_visible = []; }, 'property_value', /^segment design: hook_visible needs at least 1 entry$/, ['segments', 'design', 'hook_visible']);
  only((m) => { m.segments.design.hook_visible = ['title', 3]; }, 'property_kind', /hook_visible must list port names/, ['segments', 'design', 'hook_visible', 1]);
  only((m) => { m.segments.design.hook_visible = 'title'; }, 'property_kind', /hook_visible must be true or false, or a list of port names/);
  only((m) => { m.segments.gate.hook_settle = ['Publish']; }, 'property_kind', /hook_settle must be true or false$/);
  only((m) => { m.segments.design.hook_settle = true; }, 'property_type', /hook_settle is a property of owner_gate segments, not of agent/);
});

test('a missing required property is told at its owner', () => {
  only((m) => { delete m.segments.mesh.command; }, 'property_missing', /^segment mesh: script or command is required$/, ['segments', 'mesh']);
  only((m) => { delete m.segments.gate.options; delete m.segments.gate.on; }, 'property_missing', /options is required/, ['segments', 'gate']);
  only((m) => { delete m.segments.post.url; }, 'property_missing', /url is required/);
  only((m) => { delete m.project.key; }, 'property_missing', /^project\.key is required$/, ['project']);
  only((m) => { m.segments.pick.when[0] = { if: 'x exists' }; }, 'property_missing', /when\[0\]\.then is required/, ['segments', 'pick', 'when', 0]);
  only((m) => { delete m.pipeline; }, 'property_missing', /^pipeline is required$/, []);
  const typeless = checkPipelineProperties({ pipeline: 'x', segments: { a: { relay: 'this' }, b: { type: 'magic' } } });
  assert.deepEqual(typeless.map((problem) => [problem.code, problem.path]), [['property_missing', ['segments', 'a']], ['property_value', ['segments', 'b', 'type']]]);
  assert.match(typeless[0].message, /^segment a: type is required \(one of agent, script, /);
  assert.match(typeless[1].message, /^segment b: type must be one of agent, script, /);
});

test('values of the wrong kind or out of bounds', () => {
  only((m) => { m.run.parallel = 0; }, 'property_value', /^run\.parallel must be a whole number, 1 or more$/, ['run', 'parallel']);
  only((m) => { m.run.parallel = 1.5; }, 'property_kind', /^run\.parallel must be a whole number, 1 or more$/);
  only((m) => { m.run.paused = 'yes'; }, 'property_kind', /^run\.paused must be true or false$/);
  only((m) => { m.run.queue_cap = -1; }, 'property_value', /queue_cap must be a whole number, 0 or more/);
  only((m) => { m.limits.image_spend_per_day_usd = -0.5; }, 'property_value', /must be a number, 0 or more/);
  only((m) => { m.limits.image_spend_per_day_usd = '4'; }, 'property_kind', /must be a number, 0 or more/);
  only((m) => { m.version = 2; }, 'property_value', /^version must be 1$/);
  only((m) => { m.pipeline = 'Not A Key'; }, 'property_value', /^pipeline must match /);
  only((m) => { m.title = 5; }, 'property_kind', /^title must be text$/);
  only((m) => { m.mirror = 'x'.repeat(401); }, 'property_value', /longer than 400 characters/);
  only((m) => { m.executor.kind = 'forever'; }, 'property_value', /^executor\.kind must be one of permanent, temporary, spawned$/);
  only((m) => { m.executor.kind = { a: 1 }; }, 'property_kind', /executor\.kind must be one of/);
  only((m) => { m.executor.scope = 'pipeline'; }, 'property_value', /executor\.scope must be one of step, run/);
  only((m) => { m.executor.relay = '  '; }, 'property_value', /^executor\.relay must not be empty$/);
  only((m) => { m.executor = 'fast'; }, 'property_kind', /^executor must be a map/);
  only((m) => { m.segments.design.executor.tools = 'yes'; }, 'property_value', /^segment design: executor\.tools must be one of true, false, decision$/, ['segments', 'design', 'executor', 'tools']);
  only((m) => { m.segments.mesh.needs = ['gpu', 'gpu']; }, 'property_value', /needs has "gpu" twice/, ['segments', 'mesh', 'needs', 1]);
  only((m) => { m.segments.mesh.needs = ['tpu']; }, 'property_value', /^segment mesh: needs\[0\] must be one of gpu$/, ['segments', 'mesh', 'needs', 0]);
  only((m) => { m.segments.mesh.needs = 'gpu'; }, 'property_kind', /needs must be a list/);
  only((m) => { m.segments.mesh.command = 'python mesh.py'; }, 'property_kind', /command must be a list of texts/);
  only((m) => { m.segments.mesh.command = []; }, 'property_kind', /command must be a list of texts/);
  only((m) => { m.segments.mesh.command = ['python', 3]; }, 'property_kind', /command must be a list of texts/);
  only((m) => { m.segments.mesh.command = [' ', 'x']; }, 'property_value', /command must start with the command/, ['segments', 'mesh', 'command', 0]);
  only((m) => { m.segments.mesh.timeout_minutes = 0; }, 'property_value', /timeout_minutes must be a whole number from 1 to 1440/);
  only((m) => { m.segments.paint.count = 0; }, 'property_value', /count must be a whole number, 1 or more/);
  only((m) => { m.segments.post.headers = { a: 1 }; }, 'property_kind', /^segment post: headers\.a must be text$/, ['segments', 'post', 'headers', 'a']);
  // expect_status: one status or a list of them.
  assert.deepEqual(check((m) => { m.segments.post.expect_status = 204; }), []);
  only((m) => { m.segments.post.expect_status = 600; }, 'property_value', /^segment post: expect_status must be a whole number from 100 to 599$/, ['segments', 'post', 'expect_status']);
  only((m) => { m.segments.post.expect_status = [200, 99]; }, 'property_value', /^segment post: expect_status\[1\] must be a whole number from 100 to 599$/, ['segments', 'post', 'expect_status', 1]);
  only((m) => { m.segments.post.expect_status = []; }, 'property_value', /^segment post: expect_status needs at least 1 entry$/);
  only((m) => { m.segments.post.expect_status = '200'; }, 'property_kind', /^segment post: expect_status must be a whole number from 100 to 599, or a list of them$/);
  only((m) => { m.segments.post.request_timeout_seconds = 301; }, 'property_value', /^segment post: request_timeout_seconds must be a whole number from 1 to 300$/, ['segments', 'post', 'request_timeout_seconds']);
  only((m) => { m.segments.post.allow_private = 'yes'; }, 'property_kind', /^segment post: allow_private must be true or false$/, ['segments', 'post', 'allow_private']);
  only((m) => { m.segments.post.method = 'post'; }, 'property_value', /^segment post: method must be one of GET, POST, PUT, PATCH, DELETE, HEAD$/, ['segments', 'post', 'method']);
  only((m) => { m.segments.gate.options = []; delete m.segments.gate.on; }, 'property_value', /options needs at least 1 entry/);
  assert.deepEqual(codes(check((m) => { m.segments.gate.options = []; })), ['property_value', 'route_unknown_option'], 'with no options, no on: key is among them');
  only((m) => { m.segments.gate.options = ['approve', '']; delete m.segments.gate.on; }, 'property_value', /options\[1\] must not be empty/);
  only((m) => { m.segments.pick.when = { if: 'x', then: 'gate' }; }, 'property_kind', /when must be a list/);
  only((m) => { m.segments.pick.when = ['x == 1']; }, 'property_kind', /when\[0\] must be a map/);
  only((m) => { m.segments.pick.when[0].if = ' '; }, 'property_value', /when\[0\]\.if must not be empty/);
  // A rule's if is read as the branch reads it: an unreadable one is a problem when saved, not at run time.
  only((m) => { m.segments.pick.when[0].if = 'x ~ 1'; }, 'property_value', /^segment pick: when\[0\]\.if: write "<port>\[\.<path>\] <op> <literal>"/, ['segments', 'pick', 'when', 0, 'if']);
  only((m) => { m.segments.pick.when[0].if = 'x matches /(a+)+$/'; }, 'property_value', /^segment pick: when\[0\]\.if: a quantified group may not hold a quantifier$/);
  assert.deepEqual(check((m) => { m.segments.pick.when.push({ if: 'x.tags contains "draft"', then: 'design' }, { if: 'x exists', then: 'gate' }); }), []);
  // Text where a number is written stays text (the YAML subset reads 4.5 as a number, "4.5" as text).
  only((m) => { m.segments.design.failure.retries = '2'; }, 'property_kind', /failure\.retries must be a whole number, 0 or more/);
});

test('segment references: routes, failure.then and a check\'s executor_must_differ_from', () => {
  only((m) => { m.segments.gate.on.redo = 'nowhere'; }, 'route_unknown_segment', /^segment gate: on\.redo names "nowhere", which is no segment$/, ['segments', 'gate', 'on', 'redo']);
  only((m) => { m.segments.gate.on.maybe = 'design'; }, 'route_unknown_option', /^segment gate: on\.maybe is not among its options \(approve, redo\)$/, ['segments', 'gate', 'on', 'maybe']);
  only((m) => { m.segments.review.on.whatever = 'nowhere'; }, 'route_unknown_segment', /on\.whatever names "nowhere"/);
  assert.deepEqual(check((m) => { m.segments.review.on.anything = 'gate'; }), [], 'a check routes on any verdict word');
  only((m) => { m.segments.pick.else = 'stop'; }, 'route_unknown_segment', /else names "stop", which is no segment$/);
  only((m) => { m.segments.pick.when[0].then = 7; }, 'route_unknown_segment', /when\[0\]\.then names 7/);
  only((m) => { m.segments.mesh.failure.then = 'nowhere'; }, 'route_unknown_segment', /failure\.then names "nowhere", which is no segment \(nor stop\)/);
  assert.deepEqual(check((m) => { m.segments.mesh.failure.then = 'stop'; }), []);
  only((m) => { m.segments.review.executor_must_differ_from = 'nobody'; }, 'segment_unknown', /executor_must_differ_from names "nobody", which is no segment/, ['segments', 'review', 'executor_must_differ_from']);
  // Without options the gate's on: keys are not compared (options is told missing instead).
  only((m) => { delete m.segments.gate.options; }, 'property_missing', /options is required/);
});

test('checkPipelineModel runs the property check first, then the ports and wiring', () => {
  const problems = ports.checkPipelineModel({
    pipeline: 'demo',
    run: { parallel: 0 },
    segments: { a: { type: 'agent', inputs: { x: 'inputs.gone' }, colour: 'red' } },
  });
  assert.deepEqual(codes(problems), ['property_value', 'property_unknown', 'wire_unknown_input']);
});

test('a property problem keeps the file readable and gives the line', () => {
  const lines = (...parts) => parts.join('\n');
  const checked = validatePipelineText(lines(
    '---',
    'pipeline: lines',
    'executor:',
    '  kind: forever',
    'segments:',
    '  gate:',
    '    type: owner_gate',
    '    options: [approve, redo]',
    '    on:',
    '      redo: gate',
    '      maybe: gate',
    '  mesh:',
    '    type: script',
    '    command: [make]',
    '    needs: [gpu, gpu]',
    '    temperature: 2',
    '---',
    '',
  ));
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.problems.map((problem) => [problem.line, problem.code]), [
    [4, 'property_value'],
    [11, 'route_unknown_option'],
    [15, 'property_value'],
    [16, 'property_unknown'],
  ]);
});

test('trigger entries: a plain manual, or a map with one kind and its scope', () => {
  assert.deepEqual(triggerEntry('manual'), { kind: 'manual', spec: {} });
  assert.deepEqual(triggerEntry({ webhook: { hook: 'a' } }), { kind: 'webhook', spec: { hook: 'a' } });
  assert.equal(triggerEntry('schedule'), null);
  assert.equal(triggerEntry({ webhook: { hook: 'a' }, event: { type: 'turn_end' } }), null);
  assert.equal(triggerEntry({ manual: {} }), null);
  only((m) => { m.triggers = ['cron']; }, 'property_value', /^triggers\[0\] must be manual, or a map with one of schedule, webhook, event/, ['triggers', 0]);
  only((m) => { m.triggers = [{ chat: { bot: 'x' } }]; }, 'property_kind', /^triggers\[0\] must be manual, or a map with one key/, ['triggers', 0]);
  only((m) => { m.triggers = [{ webhook: {} }]; }, 'property_missing', /^triggers\[0\]\.webhook\.hook is required/, ['triggers', 0, 'webhook']);
  only((m) => { m.triggers = [{ webhook: { hook: 'a', secret: 'x' } }]; }, 'property_unknown', /"triggers\[0\]\.webhook\.secret"/, ['triggers', 0, 'webhook', 'secret']);
  only((m) => { m.triggers = [{ schedule: { every_minutes: 2 } }]; }, 'property_value', /every_minutes must be a whole number from 5 to 10080/);
  only((m) => { m.triggers = [{ schedule: { at: 'tomorrow' } }]; }, 'property_value', /at must match/);
  only((m) => { m.triggers = [{ schedule: { name: 'x' } }]; }, 'property_missing', /schedule needs at or every_minutes/, ['triggers', 0, 'schedule']);
  only((m) => { m.triggers = [{ schedule: { at: '2026-12-18T02:00:00Z', once: false } }]; }, 'property_missing', /repeats, so it needs every_minutes/);
  only((m) => { m.triggers = [{ event: { type: 'heartbeat' } }]; }, 'property_value', /type must be one of turn_end, /);
});

test('triggers: at most 10 schedules, names unique per kind, one entry per hook', () => {
  const schedule = (n) => ({ schedule: { name: `s${n}`, every_minutes: 5 } });
  assert.deepEqual(check((m) => { m.triggers = Array.from({ length: TRIGGER_LIMITS.schedules }, (_, n) => schedule(n)); }), []);
  only((m) => { m.triggers = Array.from({ length: TRIGGER_LIMITS.schedules + 1 }, (_, n) => schedule(n)); }, 'trigger_limit', /at most 10 schedules/, ['triggers', 10, 'schedule']);
  only((m) => { m.triggers = [schedule(1), schedule(1)]; }, 'property_value', /name "s1" is used by triggers\[0\] already/, ['triggers', 1, 'schedule']);
  only((m) => { m.triggers = [{ webhook: { hook: 'a' } }, { webhook: { hook: 'a' } }]; }, 'property_value', /hook "a" is used by triggers\[0\]/);
  // The same name in two kinds is fine.
  assert.deepEqual(check((m) => { m.triggers = [schedule(1), { event: { name: 's1', type: 'turn_end' } }]; }), []);
  only((m) => { m.triggers = Array.from({ length: 33 }, () => 'manual'); }, 'property_value', /triggers has more than 32 entries/);
});

test('trigger entries in a file: plain and one-key maps parse, a problem gives its line', () => {
  const checked = validatePipelineText([
    '---',
    'pipeline: hooks',
    'triggers:',
    '  - manual',
    '  - schedule: { name: nightly, every_minutes: 1440, inputs: { id: n } }',
    '  - webhook:',
    '      hook: inbox',
    '      map: { id: body.id }',
    '  - event: { type: turn_end, match: "done" }',
    '  - webhook: { hook: inbox }',
    '---',
    '',
  ].join('\n'));
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.problems.map((problem) => [problem.line, problem.code]), [[10, 'property_value']]);
});

test('an owner gate and an http segment have fixed outputs to wire from; declaring one again is port_twice', () => {
  const wired = ports.checkPipelineModel({
    pipeline: 'demo',
    segments: {
      gate: { type: 'owner_gate', options: ['ok'] },
      post: { type: 'http', url: 'https://example.com/' },
      after: { type: 'agent', inputs: { c: 'gate.choice', n: 'gate.note', s: 'post.status', b: 'post.body' } },
    },
  });
  assert.deepEqual(wired, []);
  const twice = ports.checkPipelineModel({ pipeline: 'demo', segments: { gate: { type: 'owner_gate', options: ['ok'], outputs: [{ name: 'choice', type: 'text' }] } } });
  assert.deepEqual(codes(twice), ['port_twice']);
});

test('{{ secret.NAME }} stands only in an http segment\'s url, header values and body, with a secret name', () => {
  assert.deepEqual(check((m) => {
    m.segments.post.url = 'https://example.com/hook?key={{ secret.API_KEY }}';
    m.segments.post.headers.authorization = 'Bearer {{secret.TOKEN_2}}';
    m.segments.post.body = { nested: ['{{ secret.API_KEY }}'] };
  }), []);
  only((m) => { m.segments.design.prompt = 'Use {{ secret.API_KEY }}.'; }, 'secret_placeholder', /^segment design: prompt uses \{\{ secret\.API_KEY \}\}; a secret goes only into an http segment's url, headers or body$/, ['segments', 'design', 'prompt']);
  only((m) => { m.segments.mesh.command = ['curl', '{{secret.API_KEY}}']; }, 'secret_placeholder', /^segment mesh: command\[1\] uses \{\{ secret\.API_KEY \}\}/, ['segments', 'mesh', 'command', 1]);
  only((m) => { m.executor.cwd = 'work/{{ secret.API_KEY }}'; }, 'secret_placeholder', /^executor\.cwd uses \{\{ secret\.API_KEY \}\}/, ['executor', 'cwd']);
  only((m) => { m.intro = 'Key {{ secret.API_KEY }}'; }, 'secret_placeholder', /^intro uses/, ['intro']);
  only((m) => { m.segments.post.headers.authorization = 'Bearer {{ secret.api_key }}'; }, 'secret_placeholder', /^segment post: headers\.authorization: api_key is no secret name/, ['segments', 'post', 'headers', 'authorization']);
  // An unknown property is told once as unknown, and its secret as misplaced.
  assert.deepEqual(codes(check((m) => { m.segments.post.query = '{{ secret.API_KEY }}'; })), ['property_unknown', 'secret_placeholder']);
});

test('a script segment runs a script of its pipeline (script) or a program (command): exactly one', () => {
  const scriptOf = (edit) => (m) => {
    delete m.segments.mesh.command;
    m.segments.mesh.script = 'mesh.py';
    edit?.(m.segments.mesh);
  };
  assert.deepEqual(check(scriptOf()), []);
  assert.deepEqual(check(scriptOf((s) => { s.args = ['--id', '{{ inputs.id }}']; s.program = 'python'; })), []);
  assert.deepEqual(check(scriptOf((s) => { s.program = ['/home/dev/venv/bin/python', '-I']; })), []);
  only(scriptOf((s) => { s.command = ['python']; }), 'property_value', /^segment mesh: script and command exclude each other/, ['segments', 'mesh', 'script']);
  only((m) => { m.segments.mesh.args = ['x']; }, 'property_value', /^segment mesh: args goes with script/, ['segments', 'mesh', 'args']);
  only((m) => { m.segments.mesh.program = 'python'; }, 'property_value', /^segment mesh: program goes with script/, ['segments', 'mesh', 'program']);
  only(scriptOf((s) => { s.program = 'perl'; }), 'property_value', /program must be one of auto, python, bash, node, powershell, cmd, or a list/, ['segments', 'mesh', 'program']);
  only(scriptOf((s) => { s.program = []; }), 'property_kind', /program must be one of .* or a list of texts/);
  only(scriptOf((s) => { s.program = [' ']; }), 'property_value', /program must start with the program/, ['segments', 'mesh', 'program', 0]);
  only(scriptOf((s) => { s.args = 'x'; }), 'property_kind', /args must be a list/);
  only(scriptOf((s) => { s.script = 'a..py'; }), 'property_value', /^segment mesh: script: a script name has no \.\.$/, ['segments', 'mesh', 'script']);
  only(scriptOf((s) => { s.script = 'con.py'; }), 'property_value', /device name on Windows/);
  // A step names its script: no placeholder, no revision.
  only(scriptOf((s) => { s.script = '{{ inputs.id }}'; }), 'property_value', /script is plain text: no \{\{\.\.\.\}\} placeholders/);
  only(scriptOf((s) => { s.script = 'mesh.py@3'; }), 'property_value', /script: a script name has letters/);
});

test('cmd reads its line again: an argument with & | < > ^ % ! " or a line break is refused', () => {
  const cmd = (args, extra = {}) => (m) => {
    delete m.segments.mesh.command;
    Object.assign(m.segments.mesh, { script: 'build.cmd', args, ...extra });
  };
  assert.deepEqual(check(cmd(['--out', 'dist', '{{ inputs.id }}'])), []);
  for (const bad of ['a&b', 'a|b', 'a<b', 'a>b', 'a^b', '50%', 'hi!', 'say "x"', 'two\nlines']) {
    only(cmd(['ok', bad]), 'script_args_cmd', /^segment mesh: args\[1\]: cmd reads its line again/, ['segments', 'mesh', 'args', 1]);
  }
  only(cmd(['a&b'], { script: 'build.py', program: 'cmd' }), 'script_args_cmd', /args\[0\]/);
  // A default is the author's text, cmd may get as written: checked too.
  assert.deepEqual(check(cmd(['{{ inputs.id | default: "dist" }}'])), []);
  for (const bad of ['{{ inputs.id | default: "a & b" }}', '--x={{ inputs.id | default: "\\"q\\"" }}', '{{inputs.id|default:"50%"}}']) {
    only(cmd(['ok', bad]), 'script_args_cmd', /^segment mesh: args\[1\]: cmd reads its line again/, ['segments', 'mesh', 'args', 1]);
  }
  only(cmd(['ok'], { script: 'build.py', program: ['cmd', '/c', '{{ inputs.id | default: "a|b" }}'] }), 'script_args_cmd', /program\[2\]/, ['segments', 'mesh', 'program', 2]);
  // Another program reads its arguments as given.
  assert.deepEqual(check(cmd(['a&b'], { script: 'build.py' })), []);
});

test('with the pipeline\'s scripts as context: unknown, empty, and the program auto cannot find', () => {
  const withScript = (name, extra = {}) => (m) => {
    delete m.segments.mesh.command;
    Object.assign(m.segments.mesh, { script: name, ...extra });
  };
  const context = (scripts, platform = 'linux') => ({ scripts, platform });
  const run = (edit, ctx) => {
    const value = model();
    edit(value);
    return checkPipelineProperties(value, ctx);
  };
  // Without the context (a text checked alone) these checks are left out.
  assert.deepEqual(run(withScript('tool.rb'), null), []);
  assert.deepEqual(run(withScript('mesh.py'), context([{ name: 'mesh.py' }])), []);
  const unknown = run(withScript('mesh.py'), context([{ name: 'a.py' }, { name: 'b.sh' }]));
  assert.deepEqual(codes(unknown), ['script_unknown']);
  assert.match(unknown[0].message, /^segment mesh: script names "mesh\.py", which is no script of this pipeline \(scripts: a\.py, b\.sh\)$/);
  assert.deepEqual(unknown[0].path, ['segments', 'mesh', 'script']);
  assert.match(run(withScript('mesh.py'), context([]))[0].message, /\(it has none\)$/);
  assert.match(run(withScript('mesh.py'), context([{ name: 'Mesh.py' }]))[0].message, /\(did you mean Mesh\.py\?\)$/);
  assert.deepEqual(codes(run(withScript('mesh.py'), context([{ name: 'mesh.py', empty: true }]))), ['script_empty']);
  // auto: by the ending, else the #! line on POSIX, else choose one.
  assert.deepEqual(codes(run(withScript('tool.rb'), context([{ name: 'tool.rb' }]))), ['script_program']);
  assert.match(run(withScript('tool.rb'), context([{ name: 'tool.rb' }]))[0].message, /^segment mesh: choose a program for tool\.rb$/);
  assert.deepEqual(run(withScript('tool.rb'), context([{ name: 'tool.rb', shebang: true }])), []);
  assert.deepEqual(codes(run(withScript('tool.rb'), context([{ name: 'tool.rb', shebang: true }], 'win32'))), ['script_program']);
  assert.deepEqual(run(withScript('tool.rb', { program: ['ruby'] }), context([{ name: 'tool.rb' }])), []);
  // bash is never auto on Windows; cmd runs on Windows only.
  assert.deepEqual(run(withScript('a.sh'), context([{ name: 'a.sh' }])), []);
  assert.deepEqual(codes(run(withScript('a.sh'), context([{ name: 'a.sh' }], 'win32'))), ['script_program']);
  assert.deepEqual(run(withScript('a.sh', { program: 'bash' }), context([{ name: 'a.sh' }], 'win32')), []);
  assert.deepEqual(codes(run(withScript('a.bat'), context([{ name: 'a.bat' }]))), ['script_program']);
  assert.deepEqual(run(withScript('a.bat'), context([{ name: 'a.bat' }], 'win32')), []);
  assert.deepEqual(codes(run(withScript('a.py', { program: 'cmd' }), context([{ name: 'a.py' }]))), ['script_program']);
  for (const [name, platform] of [['a.py', 'win32'], ['a.js', 'linux'], ['a.mjs', 'darwin'], ['a.cjs', 'win32'], ['a.ps1', 'linux'], ['a.ps1', 'win32'], ['a.bash', 'linux'], ['a.cmd', 'win32']]) {
    assert.deepEqual(run(withScript(name), context([{ name }], platform)), [], `${name} on ${platform}`);
  }
});

test('a segment called scripts stays allowed, and nothing about it changes', () => {
  assert.deepEqual(check((m) => { m.segments.scripts = { type: 'agent' }; }), []);
  const text = ['---', 'pipeline: demo', 'segments:', '  scripts:', '    type: script', '    command: [echo, hi]', '    outputs: [{ name: out, type: text }]', '  next:', '    type: agent', '    inputs: { a: scripts.out }', '---', ''].join('\n');
  const result = validatePipelineText(text, { scripts: [], platform: 'linux' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.problems, []);
});

test('maintainer: the executor properties plus when and how long, with the plan\'s ranges and defaults', () => {
  const keys = Object.keys(scopeProperties('maintainer'));
  assert.deepEqual(keys, ['kind', 'relay', 'provider', 'model', 'effort', 'mode', 'tools', 'cwd', 'title', 'group', 'auto_compact_window', 'session', 'rotate_after_tokens', 'on', 'stalled_minutes', 'give_up_minutes', 'max_cases_per_run']);
  assert.deepEqual([...MAINTAINER_THRESHOLD_KEYS], ['on', 'stalled_minutes', 'give_up_minutes', 'max_cases_per_run']);
  const defaults = Object.fromEntries(Object.entries(scopeProperties('maintainer')).filter(([, spec]) => spec.default !== undefined).map(([key, spec]) => [key, spec.default]));
  assert.deepEqual(JSON.parse(JSON.stringify(defaults)), { kind: 'spawned', on: ['held', 'stalled'], stalled_minutes: 30, give_up_minutes: 60, max_cases_per_run: 3 });
  assert.deepEqual([...MAINTAINER_CASE_ON], ['held', 'stalled']);
  assert.equal(scopeProperties('pipeline').maintainer.scope, 'maintainer');

  const ok = (maintainer) => assert.deepEqual(check((m) => { m.maintainer = maintainer; }), [], JSON.stringify(maintainer));
  ok({});
  ok({ provider: 'claude', model: 'opus', on: ['held'], stalled_minutes: 5, give_up_minutes: 1440, max_cases_per_run: 0 });
  ok({ kind: 'permanent', session: 'conv-maintainer', stalled_minutes: 1440, give_up_minutes: 10, max_cases_per_run: 10 });
  only((m) => { m.maintainer = { stalled_minutes: 4 }; }, 'property_value', /maintainer\.stalled_minutes must be a whole number from 5 to 1440/, ['maintainer', 'stalled_minutes']);
  only((m) => { m.maintainer = { stalled_minutes: 1441 }; }, 'property_value', /stalled_minutes/);
  only((m) => { m.maintainer = { give_up_minutes: 9 }; }, 'property_value', /maintainer\.give_up_minutes must be a whole number from 10 to 1440/);
  only((m) => { m.maintainer = { give_up_minutes: 1441 }; }, 'property_value', /give_up_minutes/);
  only((m) => { m.maintainer = { max_cases_per_run: 11 }; }, 'property_value', /maintainer\.max_cases_per_run must be a whole number from 0 to 10/);
  only((m) => { m.maintainer = { max_cases_per_run: 1.5 }; }, 'property_kind', /max_cases_per_run/);
  only((m) => { m.maintainer = { on: ['held', 'paused'] }; }, 'property_value', /maintainer\.on\[1\] must be one of held, stalled/);
  only((m) => { m.maintainer = { on: [] }; }, 'property_value', /maintainer\.on needs at least 1 entry/);
  only((m) => { m.maintainer = { on: ['held', 'held'] }; }, 'property_value', /twice/);
  only((m) => { m.maintainer = { scope: 'run' }; }, 'property_unknown', /unknown property "maintainer\.scope"/, ['maintainer', 'scope']);
  only((m) => { m.maintainer = { nudge: true }; }, 'property_unknown', /unknown property "maintainer\.nudge"/);
  only((m) => { m.maintainer = 'conv-maintainer'; }, 'property_kind', /maintainer must be a map/);
});

test('maintainer_gate: the owner_gate\'s options and routes, and a problem without a maintainer named', () => {
  assert.deepEqual(Object.keys(SEGMENT_TYPE_PROPERTIES.maintainer_gate.properties), ['options', 'on']);
  const gate = { type: 'maintainer_gate', options: ['merged', 'send_back'], on: { send_back: 'design' } };
  assert.deepEqual(check((m) => { m.segments.merge = { ...gate }; m.maintainer = {}; }), []);
  only((m) => { m.segments.merge = { ...gate }; }, 'maintainer_gate_unnamed', /^segment merge: a maintainer_gate needs the pipeline's maintainer/, ['segments', 'merge']);
  only((m) => { m.segments.merge = { type: 'maintainer_gate', options: [] }; m.maintainer = {}; }, 'property_value', /options needs at least 1 entry/);
  only((m) => { m.segments.merge = { ...gate, on: { stop: 'design' } }; m.maintainer = {}; }, 'route_unknown_option', /on.stop is not among its options/);
  // An owner_gate needs no maintainer.
  assert.deepEqual(check(), []);
});

test('maintainer save checks: tools decision, a permanent maintainer elsewhere or without a session, the maintainer as a segment executor', () => {
  only((m) => { m.maintainer = { tools: 'decision', provider: 'claude' }; }, 'maintainer_tools', /^maintainer\.tools: decision is refused/, ['maintainer', 'tools']);
  only((m) => { m.maintainer = { kind: 'permanent', session: 'conv-m', relay: 'peer-a' }; }, 'maintainer_relay', /^maintainer\.relay: a permanent maintainer on another relay is not built yet/, ['maintainer', 'relay']);
  // This relay by any of its names; a spawned maintainer on a peer is not refused here.
  ok2({ kind: 'permanent', session: 'conv-m', relay: 'this' });
  ok2({ kind: 'permanent', session: 'conv-m', relay: '@self' });
  ok2({ kind: 'spawned', relay: 'peer-a' });
  only((m) => { m.maintainer = { kind: 'permanent' }; }, 'property_missing', /^maintainer\.session is required for kind permanent/, ['maintainer']);
  // The maintainer's session runs a segment: refused, by the segment's own executor or by the default it inherits.
  only((m) => {
    m.segments.design.executor = { kind: 'permanent', session: 'conv-m' };
    m.maintainer = { kind: 'permanent', session: ' conv-m ' };
  }, 'maintainer_is_executor', /^maintainer\.session is the executor of segment design; the maintainer must be another session$/, ['maintainer', 'session']);
  const inherited = check((m) => {
    m.executor = { kind: 'permanent', session: 'conv-m' };
    m.maintainer = { kind: 'permanent', session: 'conv-m' };
  });
  assert.deepEqual(inherited.filter((p) => p.code === 'maintainer_is_executor').map((p) => p.message.match(/segment (\w+)/)[1]), ['design', 'review', 'paint']);
  // Only segments that run in a session count: a script segment under that default does not.
  const scriptsOnly = { pipeline: 'demo', executor: { kind: 'permanent', session: 'conv-m' }, maintainer: { kind: 'permanent', session: 'conv-m' }, segments: { mesh: { type: 'script', command: ['true'] } } };
  assert.deepEqual(checkPipelineProperties(scriptsOnly), []);
  // Another session is fine.
  ok2({ kind: 'permanent', session: 'conv-other' }, (m) => { m.segments.design.executor = { kind: 'permanent', session: 'conv-m' }; });
  // The executor rules apply to it too, named as the maintainer's.
  only((m) => { m.maintainer = { tools: false, provider: 'github' }; }, 'tools_not_enforced', /^maintainer\.tools: false is not enforced by github/);
});

function ok2(maintainer, also) {
  assert.deepEqual(check((m) => { also?.(m); m.maintainer = maintainer; }), [], JSON.stringify(maintainer));
}

test('effectiveMaintainer: its defaults and its own keys, never the pipeline executor, no thresholds', () => {
  assert.equal(effectiveMaintainer({ pipeline: 'x' }), null);
  assert.deepEqual(effectiveMaintainer({ executor: { provider: 'claude', model: 'opus' }, maintainer: {} }), { kind: 'spawned', relay: 'this', tools: true });
  assert.deepEqual(effectiveMaintainer({ maintainer: { provider: 'claude', model: '', on: ['held'], stalled_minutes: 9 } }), { kind: 'spawned', relay: 'this', tools: true, provider: 'claude' });
  assert.deepEqual(maintainerRuleProblems({ pipeline: 'x' }), []);
});

// Executor `mcp` (plan §3.6).
test('executor.mcp: a list of names or { server, tools }; each of its codes', () => {
  assert.deepEqual(check((m) => { m.executor.mcp = ['mail-fixture', { server: 'tracker', tools: ['list_issues', 'get_issue'] }]; }), []);
  assert.deepEqual(check((m) => { m.executor.mcp = []; }), [], '[]: none');
  only((m) => { m.executor.mcp = 'tracker'; }, 'mcp_invalid', /^executor\.mcp must be a list/, ['executor', 'mcp']);
  only((m) => { m.executor.mcp = ['Tracker']; }, 'mcp_invalid', /is no MCP server name/);
  only((m) => { m.executor.mcp = ['tracker', 'tracker']; }, 'mcp_invalid', /names the server tracker twice/);
  only((m) => { m.executor.mcp = [{ server: 'tracker', tools: [] }]; }, 'mcp_invalid', /tools must be a list of 1 to 64/);
  only((m) => { m.executor.mcp = [{ server: 'tracker', tools: ['a b'] }]; }, 'mcp_invalid', /is no tool name/);
  only((m) => { m.executor.mcp = [{ server: 'tracker', tools: ['x', 'x'] }]; }, 'mcp_invalid', /names a tool twice/);
  only((m) => { m.executor.mcp = [{ server: 'tracker', also: 1 }]; }, 'mcp_invalid', /unknown key "also"/);
  only((m) => { m.executor.mcp = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9']; }, 'mcp_invalid', /more than 8 servers/);
  only((m) => { m.executor.mcp = [{ server: 'tracker', tools: Array.from({ length: 65 }, (_, i) => 't' + i) }]; }, 'mcp_invalid', /1 to 64/);
  only((m) => { m.executor.mcp = ['tracker']; m.executor.provider = 'codex'; }, 'mcp_not_wired', /do not reach sessions of codex/);
  only((m) => { m.executor.mcp = ['tracker']; delete m.executor.provider; }, 'mcp_not_wired', /the default provider/);
  only((m) => { m.executor.mcp = ['tracker']; m.executor.relay = 'relay-b'; }, 'mcp_peer', /paired relay/);
  only((m) => { m.executor.mcp = ['tracker']; m.executor.kind = 'permanent'; m.executor.session = 'abc'; }, 'mcp_permanent', /kind permanent/);
  only((m) => { m.segments.design.executor.mcp = ['tracker']; m.segments.design.executor.provider = 'github'; }, 'mcp_not_wired', /^segment design: executor\.mcp/, ['segments', 'design', 'executor', 'mcp']);
});

test('executor.mcp: the registry\'s problem and warnings; tools_unlisted is a warning only', () => {
  const servers = { tracker: { pipelines: true }, mail: { pipelines: false } };
  const lookup = (name) => servers[name] || null;
  const withRegistry = (edit) => { const value = model(); edit(value); return checkPipelineProperties(value, { mcpServer: lookup }); };
  assert.deepEqual(codes(withRegistry((m) => { m.executor.mcp = ['tracker']; })), []);
  const off = withRegistry((m) => { m.executor.mcp = ['tracker', 'mail']; });
  assert.deepEqual(codes(off), ['mcp_not_for_pipelines']);
  assert.match(off[0].message, /the MCP server mail is not for pipelines/);
  assert.deepEqual(off[0].path, ['executor', 'mcp']);
  // Without a reader of the registry, nothing of it.
  assert.deepEqual(check((m) => { m.executor.mcp = ['mail']; }), []);
  // Unknown: a warning, never a problem.
  assert.deepEqual(codes(withRegistry((m) => { m.executor.mcp = ['nowhere']; })), []);
  const decision = model();
  decision.executor.tools = 'decision';
  decision.executor.mcp = ['nowhere', { server: 'tracker', tools: ['search'] }];
  assert.deepEqual(codes(checkPipelineProperties(decision, { mcpServer: lookup })), [], 'mcp_tools_unlisted is no problem');
  assert.deepEqual(codes(executorMcpModelWarnings(decision, lookup)), ['mcp_unknown', 'mcp_tools_unlisted']);
  assert.match(executorMcpModelWarnings(decision, lookup)[1].message, /nowhere has no tools: list/);
  decision.executor.mcp = [{ server: 'tracker', tools: ['search'] }];
  assert.deepEqual(executorMcpModelWarnings(decision, lookup), []);
  decision.executor.tools = true;
  decision.executor.mcp = ['tracker'];
  assert.deepEqual(executorMcpModelWarnings(decision, lookup), [], 'a tools: true step needs no list');
});

test('executor.mcp: a segment\'s list replaces the pipeline\'s; [] means none', () => {
  const value = model();
  value.executor.mcp = ['tracker', 'mail'];
  value.segments.design.executor.mcp = [{ server: 'docs', tools: ['read'] }];
  value.segments.review.executor = { mcp: [] };
  assert.deepEqual(effectiveExecutor(value, 'design').mcp, [{ server: 'docs', tools: ['read'] }]);
  assert.deepEqual(effectiveExecutor(value, 'review').mcp, []);
  assert.deepEqual(effectiveExecutor(value, 'paint').mcp, ['tracker', 'mail']);
  // The registry judges the segment on its own list, not the pipeline's.
  const servers = { tracker: { pipelines: true }, mail: { pipelines: false }, docs: { pipelines: true } };
  const problems = checkPipelineProperties(value, { mcpServer: (name) => servers[name] || null });
  assert.deepEqual(problems.map((problem) => problem.path), [['executor', 'mcp']]);
});
