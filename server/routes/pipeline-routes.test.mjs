import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import Database from 'better-sqlite3';
import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';

import { REMOTE_RELAY_ERROR_CODES as CODES } from '../../shared/remote-relay-contract.mjs';
import { SEGMENT_TYPES } from '../../shared/pipeline-properties.mjs';
import { PORT_TYPES } from '../../shared/pipeline-ports.mjs';
import { routePolicyFor, ROUTE_ACCESS } from '../../shared/relay-route-policy.mjs';
import { applySchema } from '../db-schema.mjs';
import { PIPELINE_ERRORS as E, RESERVED_PIPELINE_KEYS, createPipelineService } from '../services/pipeline-service.mjs';
import { agentPrincipal, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { PIPELINE_ROUTE_PATHS as P, checkPipelineDraft, pipelineSchema, registerPipelineRoutes } from './pipeline-routes.mjs';
import { PIPELINE_STORED_SCRIPT_ROUTE_PATHS as S } from './pipeline-stored-script-routes.mjs';
import { PIPELINE_ORGANIZER_ROUTE_PATHS as O } from './pipeline-organizer-routes.mjs';

// The Pipelines view's routes: the person's list, editor, check, history,
// revert and mirror, over the real service on an in-memory database.

const lines = (...parts) => parts.join('\n');
const TEXT = lines(
  '---',
  '# the demo pipeline',
  'pipeline: demo',
  'title: Demo',
  'version: 1',
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  design:',
  '    type: agent',
  '    inputs: { id: inputs.id }',
  '    outputs: [{ name: board, type: image }]',
  '  gate:',
  '    type: owner_gate',
  '    inputs: { board: design.board }',
  '    options: [approve, redo]',
  '    on: { redo: design }',
  '---',
  '',
  '## design',
  '',
  'Draw {{inputs.id}}.',
  '',
);

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  const changes = [];
  let serial = 0;
  let clock = Date.parse('2026-12-01T08:00:00.000Z');
  const service = createPipelineService({
    db,
    selfRelayId: 'relay-a',
    now: () => (clock += 1000),
    randomId: (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`,
    onChange: (change) => changes.push(change),
    logger: { warn() {} },
  });
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete', 'patch']) app[method] = (path, ...handlers) => routes.set(`${method.toUpperCase()} ${path}`, handlers.at(-1));
  const warnings = [];
  registerPipelineRoutes(app, { auth: (_req, _res, next) => next(), service: () => service, logger: { warn: (line) => warnings.push(line) } });
  async function call(method, path, { body = {}, params = {}, query = {}, principal } = {}) {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `${method} ${path} is registered`);
    const captured = { status: 200, body: null };
    const res = { setHeader() {}, status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
    await handler(withPrincipal({ body, headers: {}, params, query }, principal), res);
    return captured;
  }
  return { db, service, changes, routes, call, warnings };
}

test('every route is registered and person-only in the route policy', () => {
  const { routes } = setup();
  const keys = [...routes.keys()].sort();
  assert.deepEqual(keys, [
    `DELETE ${P.one}`,
    `GET ${P.list}`,
    `GET ${P.mirror}`,
    `GET ${P.one}`,
    `GET ${P.revision}`,
    `GET ${P.revisions}`,
    `GET ${P.schema}`,
    `PATCH ${P.one}`,
    `POST ${P.check}`,
    `POST ${P.controls}`,
    `POST ${P.agentsMayRun}`,
    `POST ${P.agentEditsKeep}`,
    `POST ${P.pause}`,
    `POST ${P.list}`,
    `POST ${P.mirrorImport}`,
    `POST ${P.mirrorOverwrite}`,
    `POST ${P.revert}`,
    // A pipeline's own scripts (pipeline-stored-script-routes.test.mjs).
    ...['GET', 'POST'].map((method) => `${method} ${S.list}`),
    ...['GET', 'PATCH', 'DELETE'].map((method) => `${method} ${S.one}`),
    `POST ${S.rename}`,
    `POST ${S.restore}`,
    `POST ${S.revert}`,
    `GET ${S.revisions}`,
    `GET ${S.revision}`,
    `GET ${S.programs}`,
    // The organizer (pipeline-organizer-routes.test.mjs).
    ...[O.pipeline, O.order, O.quick, O.settings, O.groups].map((path) => `POST ${path}`),
    `GET ${O.settings}`,
    `POST ${O.agentChange}`,
  ].sort());
  for (const key of keys) {
    const [method, path] = key.split(' ');
    const policy = routePolicyFor(method, path);
    assert.equal(policy.listed, true, `${key} is listed`);
    assert.equal(policy.agent, ROUTE_ACCESS.deny, `${key}: agents denied`);
    assert.equal(policy.peer, ROUTE_ACCESS.deny, `${key}: peers denied`);
  }
});

test('schema, check and script-programs are registered before /:pipelineId (Express matches in order)', () => {
  const { routes } = setup();
  const order = [...routes.keys()];
  assert.ok(order.indexOf(`GET ${P.schema}`) < order.indexOf(`GET ${P.one}`));
  assert.ok(order.indexOf(`GET ${S.programs}`) !== -1 && order.indexOf(`GET ${S.programs}`) < order.indexOf(`GET ${P.one}`));
});

test('every literal path in the place of :pipelineId is a reserved key; create refuses it', async () => {
  const literals = [...Object.values(P), ...Object.values(S)]
    .map((path) => path.match(/^\/api\/pipelines\/([^/:]+)$/)?.[1])
    .filter(Boolean)
    .sort();
  assert.deepEqual(literals, [...RESERVED_PIPELINE_KEYS].sort());
  const { call, service } = setup();
  for (const key of literals) {
    const made = await call('POST', P.list, { body: { key } });
    assert.equal(made.status, 400);
    assert.deepEqual([made.body.ok, made.body.code, made.body.details.key], [false, E.keyReserved, key]);
  }
  assert.deepEqual(service.list(), []);
});

test('an agent token and a paired relay are refused on every route', async () => {
  const { routes, call, service } = setup();
  service.create({ kind: 'person' }, { text: TEXT });
  for (const key of routes.keys()) {
    const [method, path] = key.split(' ');
    for (const principal of [agentPrincipal('conv-1'), peerPrincipal({ id: 'r-b', relayId: 'relay-b', name: 'b' }), null]) {
      const answer = await call(method, path, { params: { pipelineId: 'demo', rev: '1' }, body: { text: TEXT }, principal });
      assert.equal(answer.status, 403, `${key} refused for ${principal?.kind || 'nobody'}`);
      assert.equal(answer.body.code, CODES.forbidden);
    }
  }
  assert.equal(service.read('demo').version, 1, 'nothing changed');
});

test('create, list, read: the person writes as the owner', async () => {
  const { call, changes } = setup();
  const created = await call('POST', P.list, { body: { text: TEXT, state: 'active' } });
  assert.equal(created.status, 200);
  assert.equal(created.body.ok, true);
  assert.equal(created.body.key, 'demo');
  assert.equal(created.body.state, 'active');
  assert.deepEqual(changes.map((change) => change.action), ['create']);

  const empty = await call('POST', P.list, { body: { key: 'blank', title: 'Blank one' } });
  assert.equal(empty.body.state, 'draft');

  const list = await call('GET', P.list);
  assert.deepEqual(list.body.pipelines.map((row) => [row.key, row.state, row.problemCount]), [['blank', 'draft', 0], ['demo', 'active', 0]].sort());
  assert.equal(list.body.pipelines.some((row) => 'text' in row), false, 'the list holds no texts');

  const read = await call('GET', P.one, { params: { pipelineId: 'demo' } });
  assert.equal(read.body.pipeline.text, TEXT);
  assert.equal(read.body.pipeline.usable, true);
  assert.equal(read.body.pipeline.createdBy.kind, 'person');
  assert.deepEqual(Object.keys(read.body.pipeline.model.segments), ['design', 'gate']);
});

test('a refusal carries the service\'s code, status and details', async () => {
  const { call } = setup();
  const unreadable = await call('POST', P.list, { body: { text: '---\npipeline: x\n  bad: [\n---\n' } });
  assert.equal(unreadable.status, 422);
  assert.equal(unreadable.body.code, E.unusable);
  assert.ok(unreadable.body.details.errors[0].line >= 1);

  const missing = await call('GET', P.one, { params: { pipelineId: 'nope' } });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, E.notFound);
});

test('PATCH with a model keeps the untouched lines; a stale version is a conflict', async () => {
  const { call, service } = setup();
  await call('POST', P.list, { body: { text: TEXT } });
  const { model, version } = service.read('demo');
  model.layout = { design: [40, 60], gate: [320, 60] };
  const saved = await call('PATCH', P.one, { params: { pipelineId: 'demo' }, body: { model, version } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.version, 2);
  const after = service.read('demo');
  assert.ok(after.text.includes('# the demo pipeline'), 'the comment stays');
  assert.deepEqual(after.model.layout, { design: [40, 60], gate: [320, 60] });

  const stale = await call('PATCH', P.one, { params: { pipelineId: 'demo' }, body: { text: TEXT, version: 1 } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, E.conflict);
  assert.equal(stale.body.details.version, 2);
  assert.equal(stale.body.details.by.kind, 'person');
});

test('PATCH refuses text and model together', async () => {
  const { call, service } = setup();
  await call('POST', P.list, { body: { text: TEXT } });
  const both = await call('PATCH', P.one, { params: { pipelineId: 'demo' }, body: { text: TEXT, model: service.read('demo').model, version: 1 } });
  assert.equal(both.status, 400);
  assert.equal(both.body.code, E.invalid);
});

test('history: revisions, one revision with its diff, revert', async () => {
  const { call } = setup();
  await call('POST', P.list, { body: { text: TEXT } });
  await call('PATCH', P.one, { params: { pipelineId: 'demo' }, body: { text: TEXT.replace('title: Demo', 'title: Demo two'), version: 1, note: 'retitle' } });
  const page = await call('GET', P.revisions, { params: { pipelineId: 'demo' } });
  assert.deepEqual(page.body.revisions.map((entry) => [entry.rev, entry.action, entry.note]), [[2, 'update', 'retitle'], [1, 'create', '']]);
  assert.equal(page.body.nextBefore, null);

  const limited = await call('GET', P.revisions, { params: { pipelineId: 'demo' }, query: { limit: '1' } });
  assert.deepEqual(limited.body.revisions.map((entry) => entry.rev), [2]);
  assert.equal(limited.body.nextBefore, 2);
  const older = await call('GET', P.revisions, { params: { pipelineId: 'demo' }, query: { before: '2' } });
  assert.deepEqual(older.body.revisions.map((entry) => entry.rev), [1]);

  const one = await call('GET', P.revision, { params: { pipelineId: 'demo', rev: '2' } });
  assert.match(one.body.revision.diff, /^-title: Demo$/m);
  assert.match(one.body.revision.diff, /^\+title: Demo two$/m);

  const reverted = await call('POST', P.revert, { params: { pipelineId: 'demo' }, body: { rev: 1, version: 2 } });
  assert.equal(reverted.body.version, 3);
  const read = await call('GET', P.one, { params: { pipelineId: 'demo' } });
  assert.equal(read.body.pipeline.text, TEXT);

  const noSuch = await call('GET', P.revision, { params: { pipelineId: 'demo', rev: '9' } });
  assert.equal(noSuch.status, 404);
  assert.equal(noSuch.body.code, E.revisionNotFound);
  // ?from=: the diff from that earlier revision (an access card's Show diff).
  await call('PATCH', P.one, { params: { pipelineId: 'demo' }, body: { text: TEXT.replace('title: Demo', 'title: Demo three'), version: 3 } });
  const since = await call('GET', P.revision, { params: { pipelineId: 'demo', rev: '4' }, query: { from: '2' } });
  assert.equal(since.body.revision.from, 2);
  assert.match(since.body.revision.diff, /^--- demo \(revision 2\)\n[^]*^-title: Demo two$[^]*^\+title: Demo three$/m);
});

test('maintainer: the owner\'s create and PATCH allow the maintainer they name; a revert to another one only asks', async () => {
  const { call } = setup();
  const named = (session) => TEXT.replace('segments:', `maintainer: { kind: permanent, session: ${session} }\nsegments:`);
  await call('POST', P.list, { body: { text: named('conv-one') } });
  const state = async () => (await call('GET', P.one, { params: { pipelineId: 'demo' } })).body.pipeline.maintainer.state;
  assert.equal(await state(), 'allowed');
  await call('PATCH', P.one, { params: { pipelineId: 'demo' }, body: { text: named('conv-two'), version: 1 } });
  assert.equal(await state(), 'allowed');
  const reverted = await call('POST', P.revert, { params: { pipelineId: 'demo' }, body: { rev: 1, version: 2 } });
  assert.equal(reverted.status, 200);
  assert.equal(await state(), 'waiting');
});

test('every write on a pipeline names the version it was read at: one without is refused (400, field version) and nothing changes', async () => {
  const { call, service, changes } = setup();
  await call('POST', P.list, { body: { text: TEXT } });
  await call('PATCH', P.one, { params: { pipelineId: 'demo' }, body: { text: TEXT.replace('title: Demo', 'title: Two'), version: 1 } });
  const before = changes.length;
  const writes = [
    ['PATCH', P.one, { body: { text: TEXT } }],
    ['PATCH', P.one, { body: { text: TEXT, version: '' } }],
    ['DELETE', P.one, {}],
    ['POST', P.revert, { body: { rev: 1 } }],
    ['POST', P.revert, { body: { rev: 1, version: null } }],
    ['POST', P.mirrorImport, {}],
    ['POST', P.mirrorOverwrite, {}],
  ];
  for (const [method, path, options] of writes) {
    const refused = await call(method, path, { params: { pipelineId: 'demo' }, ...options });
    assert.deepEqual({ status: refused.status, code: refused.body.code, field: refused.body.details?.field }, { status: 400, code: E.invalid, field: 'version' }, `${method} ${path}`);
  }
  assert.equal(changes.length, before);
  assert.deepEqual({ version: service.read('demo').version, title: service.read('demo').model.title }, { version: 2, title: 'Two' });
});

test('DELETE takes the version from the query; the key is free again', async () => {
  const { call } = setup();
  await call('POST', P.list, { body: { text: TEXT } });
  const stale = await call('DELETE', P.one, { params: { pipelineId: 'demo' }, query: { version: '7' } });
  assert.equal(stale.status, 409);
  const gone = await call('DELETE', P.one, { params: { pipelineId: 'demo' }, query: { version: '1' } });
  assert.equal(gone.status, 200);
  const read = await call('GET', P.one, { params: { pipelineId: 'demo' } });
  assert.equal(read.status, 410);
  const list = await call('GET', P.list);
  assert.deepEqual(list.body.pipelines, []);
  const again = await call('POST', P.list, { body: { text: TEXT } });
  assert.equal(again.status, 200);
});

test('check: a text answers its model, errors and problems with lines, and saves nothing', async () => {
  const { call, changes } = setup();
  const good = await call('POST', P.check, { body: { text: TEXT.replace(/\n/g, '\r\n') } });
  assert.equal(good.body.usable, true);
  assert.equal(good.body.text, TEXT, 'line ends made LF');
  assert.deepEqual(Object.keys(good.body.model.segments), ['design', 'gate']);

  const miswired = await call('POST', P.check, { body: { text: TEXT.replace('{ board: design.board }', '{ board: design.sheet }') } });
  assert.equal(miswired.body.usable, false);
  assert.deepEqual(miswired.body.errors, []);
  const problem = miswired.body.problems.find((entry) => entry.code === 'wire_unknown_port');
  assert.ok(problem, JSON.stringify(miswired.body.problems));
  assert.equal(problem.line, 15);
  assert.deepEqual(problem.path, ['segments', 'gate', 'inputs', 'board']);

  const broken = await call('POST', P.check, { body: { text: '---\npipeline: demo\nsegments: [\n---\n' } });
  assert.equal(broken.body.model, null);
  assert.ok(broken.body.errors.length >= 1);
  assert.equal(typeof broken.body.errors[0].line, 'number');
  assert.deepEqual(changes, [], 'nothing saved');
});

test('check: a model is written over its base, keeping comments; a model that cannot be written is an error', () => {
  const first = checkPipelineDraft({ text: TEXT });
  const model = structuredClone(first.model);
  model.segments.review = { type: 'check', inputs: { board: 'design.board' } };
  model.layout = { review: [600, 60] };
  const written = checkPipelineDraft({ model, base: TEXT });
  assert.equal(written.errors.length, 0, JSON.stringify(written.errors));
  assert.ok(written.text.startsWith('---\n# the demo pipeline\n'), written.text);
  assert.ok(written.text.includes('  review:\n'), written.text);
  assert.deepEqual(written.model.layout, { review: [600, 60] });

  const bad = checkPipelineDraft({ model: { pipeline: 'x', segments: { a: { type: 'agent', prompt: '## not allowed\n' } } } });
  assert.equal(bad.text, null);
  assert.equal(bad.errors[0].code, 'model');
  assert.equal(bad.usable, false);

  assert.throws(() => checkPipelineDraft({ text: TEXT, model }), (error) => error.code === E.invalid);
  assert.throws(() => checkPipelineDraft({}), (error) => error.code === E.invalid);
  assert.throws(() => checkPipelineDraft({ text: 'x'.repeat(300 * 1024) }), (error) => error.code === E.tooLong);
});

test('check: an output read from a route target answers a warning with its line; the pipeline stays usable', () => {
  const text = [
    '---', 'pipeline: branched', 'version: 1',
    'inputs:', '  - { name: n, type: number }',
    'segments:',
    '  pick: { type: branch, inputs: { n: inputs.n }, when: [{ if: "n > 1", then: big }], else: small }',
    '  big: { type: agent, outputs: [{ name: r, type: text }] }',
    '  small: { type: agent }',
    'outputs: [{ name: r, type: text, from: big.r }]',
    '---', '',
  ].join('\n');
  const checked = checkPipelineDraft({ text });
  assert.equal(checked.usable, true, JSON.stringify(checked.problems));
  assert.deepEqual(checked.warnings.map((warning) => [warning.code, warning.line]), [['output_route_target', 10]]);
  // An agent reading an untrusted input with its tools open: a warning too, still usable.
  const marked = checkPipelineDraft({ text: text.replace('{ name: n, type: number }', '{ name: n, type: number, untrusted: true }').replace('big: { type: agent,', 'big: { type: agent, inputs: { n: inputs.n },') });
  assert.equal(marked.usable, true, JSON.stringify(marked.problems));
  assert.deepEqual(marked.warnings.map((warning) => [warning.code, warning.line]), [['output_route_target', 10], ['untrusted_tools_open', 8]]);
  assert.equal(checkPipelineDraft({ text: TEXT }).warnings, undefined);
  // Another filter than default in a prompt (text from before defaults): a warning with its line, still usable.
  const filtered = checkPipelineDraft({ text: `${text}\n## small\n\nRun {{ inputs.n | upper }}.\n` });
  assert.equal(filtered.usable, true, JSON.stringify(filtered.problems));
  assert.deepEqual(filtered.warnings.map((warning) => warning.code), ['output_route_target', 'placeholder_syntax']);
  assert.ok(filtered.warnings[1].line > 0, JSON.stringify(filtered.warnings[1]));
  // A bare name behind a default: no run fills it, a warning with its line, still usable.
  const bare = checkPipelineDraft({ text: `${text}\n## small\n\nRun {{ n | default: "1" }}.\n` });
  assert.equal(bare.usable, true, JSON.stringify(bare.problems));
  assert.deepEqual(bare.warnings.map((warning) => warning.code), ['output_route_target', 'placeholder_name']);
  assert.ok(bare.warnings[1].line > 0, JSON.stringify(bare.warnings[1]));
});

test('schema: the property table and the types, as plain JSON', async () => {
  const { call } = setup();
  const answer = await call('GET', P.schema);
  assert.equal(answer.body.ok, true);
  const round = JSON.parse(JSON.stringify(answer.body));
  assert.deepEqual(round.segmentTypes, [...SEGMENT_TYPES]);
  assert.deepEqual(round.portTypes, [...PORT_TYPES]);
  assert.equal(round.scopes.executor.properties.kind.kind, 'choice');
  assert.equal(round.segmentTypeProperties.script.properties.command.kind, 'argv');
  assert.deepEqual(round.implicitOutputs.check, [{ name: 'verdict', type: 'json' }]);
  assert.deepEqual(pipelineSchema(), pipelineSchema(), 'the same on every call');
});

test('mirror: no mirror path is a refusal with the service\'s code', async () => {
  const { call } = setup();
  await call('POST', P.list, { body: { text: TEXT } });
  const look = await call('GET', P.mirror, { params: { pipelineId: 'demo' } });
  assert.equal(look.status, 200);
  assert.equal(look.body.version, 1);
  const overwrite = await call('POST', P.mirrorOverwrite, { params: { pipelineId: 'demo' }, body: { version: 1 } });
  assert.equal(overwrite.status, 409);
  assert.equal(overwrite.body.code, E.mirror);
});

test('an unexpected failure answers 500 without its message and logs the code only', async () => {
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete', 'patch']) app[method] = (path, ...handlers) => routes.set(`${method.toUpperCase()} ${path}`, handlers.at(-1));
  const warnings = [];
  registerPipelineRoutes(app, {
    auth: (_req, _res, next) => next(),
    service: () => { throw Object.assign(new Error('secret detail'), { code: 'SQLITE_BUSY' }); },
    logger: { warn: (line) => warnings.push(line) },
  });
  const captured = { status: 200, body: null };
  const res = { status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
  await routes.get(`GET ${P.list}`)(withPrincipal({ body: {}, headers: {}, params: {}, query: {} }), res);
  assert.equal(captured.status, 500);
  assert.equal(captured.body.code, CODES.internal);
  assert.doesNotMatch(JSON.stringify(captured.body), /secret detail/);
  assert.deepEqual(warnings, ['[pipelines] list failed: SQLITE_BUSY']);
});

test('over a real Express router, /api/pipelines/schema and /check never reach the read handler', async () => {
  const express = (await import('express')).default;
  const { service } = setup();
  const reads = [];
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { withPrincipal(req); next(); });
  registerPipelineRoutes(app, {
    auth: (_req, _res, next) => next(),
    service: () => ({ ...service, read: (ref) => { reads.push(ref); return service.read(ref); } }),
  });
  const server = http.createServer(app);
  await listenOnFetchablePort(server, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const schema = await (await fetch(`${base}/api/pipelines/schema`)).json();
    assert.equal(schema.ok, true);
    assert.deepEqual(schema.segmentTypes, [...SEGMENT_TYPES]);
    const check = await (await fetch(`${base}/api/pipelines/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: TEXT }) })).json();
    assert.equal(check.usable, true);
    assert.deepEqual(reads, [], 'the read handler was not called');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('mirror overwrite takes the version read: a stale editor is a conflict', async () => {
  const { call } = setup();
  await call('POST', P.list, { body: { text: TEXT } });
  await call('PATCH', P.one, { params: { pipelineId: 'demo' }, body: { text: TEXT.replace('title: Demo', 'title: Two'), version: 1 } });
  const stale = await call('POST', P.mirrorOverwrite, { params: { pipelineId: 'demo' }, body: { version: 1 } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, E.conflict);
  assert.equal(stale.body.details.version, 2);
});

test('controls: the owner sets a switch (one, or several at once); a refusal names the code; agents and peers never reach it', async () => {
  const { call, changes } = setup();
  const text = TEXT.replace('version: 1\n', 'version: 1\ncontrols:\n  window: { type: switch, title: Maintenance window }\n');
  await call('POST', P.list, { body: { text } });
  const one = await call('POST', P.controls, { params: { pipelineId: 'demo' }, body: { key: 'window', value: 'on' } });
  assert.equal(one.status, 200, JSON.stringify(one.body));
  assert.deepEqual(one.body.changed, [{ key: 'window', title: 'Maintenance window', from: 'off', to: 'on', changed: true }]);
  assert.deepEqual(changes.at(-1).flips.map(({ key, to, by }) => [key, to, by]), [['window', 'on', 'person']]);
  const many = await call('POST', P.controls, { params: { pipelineId: 'demo' }, body: { controls: { window: false } } });
  assert.equal(many.body.controls[0].value, 'off');
  const unknown = await call('POST', P.controls, { params: { pipelineId: 'demo' }, body: { controls: { nobody: 'on' } } });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, E.controlUnknown);
  const agent = await call('POST', P.controls, { params: { pipelineId: 'demo' }, body: { key: 'window', value: 'on' }, principal: agentPrincipal('conv-a') });
  assert.equal(agent.status, 403);
  const policy = routePolicyFor('POST', P.controls);
  assert.deepEqual([policy.agent, policy.peer], [ROUTE_ACCESS.deny, ROUTE_ACCESS.deny]);
});

test('agents may run: the owner turns it on and off; the answer and the change carry it; agents and peers never reach it', async () => {
  const { call, changes } = setup();
  await call('POST', P.list, { body: { text: TEXT } });
  const on = await call('POST', P.agentsMayRun, { params: { pipelineId: 'demo' }, body: { on: true } });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.agentsMayRun, true);
  assert.equal(on.body.changed, true);
  assert.equal(on.body.agentsMayRunChange.reason, 'owner');
  assert.equal(changes.at(-1).action, 'agents_may_run');
  assert.equal(changes.at(-1).agentsMayRun, true);
  assert.equal((await call('GET', P.one, { params: { pipelineId: 'demo' } })).body.pipeline.agentsMayRun, true);
  const bad = await call('POST', P.agentsMayRun, { params: { pipelineId: 'demo' }, body: { on: 'yes' } });
  assert.equal(bad.status, 400);
  const agent = await call('POST', P.agentsMayRun, { params: { pipelineId: 'demo' }, body: { on: false }, principal: agentPrincipal('conv-a') });
  assert.equal(agent.status, 403);
  assert.equal((await call('POST', P.agentsMayRun, { params: { pipelineId: 'demo' }, body: { on: false } })).body.agentsMayRun, false);
  const policy = routePolicyFor('POST', P.agentsMayRun);
  assert.deepEqual([policy.listed, policy.agent, policy.peer], [true, ROUTE_ACCESS.deny, ROUTE_ACCESS.deny]);
});

test('agent edits keep: off by default; only the owner turns it on and off; read shows it; agents and peers never reach it', async () => {
  const { call, changes } = setup();
  await call('POST', P.list, { body: { text: TEXT } });
  assert.equal((await call('GET', P.one, { params: { pipelineId: 'demo' } })).body.pipeline.agentEditsKeep, false);
  const on = await call('POST', P.agentEditsKeep, { params: { pipelineId: 'demo' }, body: { on: true } });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.agentEditsKeep, true);
  assert.equal(on.body.changed, true);
  assert.equal(on.body.agentEditsKeepChange.by.kind, 'person');
  assert.equal(changes.at(-1).agentEditsKeep, true);
  assert.equal((await call('GET', P.one, { params: { pipelineId: 'demo' } })).body.pipeline.agentEditsKeep, true);
  const again = await call('POST', P.agentEditsKeep, { params: { pipelineId: 'demo' }, body: { on: true } });
  assert.equal(again.body.changed, false);
  const bad = await call('POST', P.agentEditsKeep, { params: { pipelineId: 'demo' }, body: { on: 'yes' } });
  assert.equal(bad.status, 400);
  const agent = await call('POST', P.agentEditsKeep, { params: { pipelineId: 'demo' }, body: { on: false }, principal: agentPrincipal('conv-a') });
  assert.equal(agent.status, 403);
  assert.equal((await call('GET', P.one, { params: { pipelineId: 'demo' } })).body.pipeline.agentEditsKeep, true);
  assert.equal((await call('POST', P.agentEditsKeep, { params: { pipelineId: 'demo' }, body: { on: false } })).body.agentEditsKeep, false);
  const policy = routePolicyFor('POST', P.agentEditsKeep);
  assert.deepEqual([policy.listed, policy.agent, policy.peer], [true, ROUTE_ACCESS.deny, ROUTE_ACCESS.deny]);
});
