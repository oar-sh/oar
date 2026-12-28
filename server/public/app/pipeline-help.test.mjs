import test from 'node:test';
import assert from 'node:assert/strict';
import { pipelineSchema } from '../../routes/pipeline-routes.mjs';
import { FIELD_HELP, SEGMENT_HELP, fieldHelp, segmentHelp } from './pipeline-help.mjs';

// The panel does not show these: the canvas edits segments and the layout,
// the palette sets the type, and triggers have their own tab.
const NOT_SHOWN = new Set(['pipeline.segments', 'pipeline.layout', 'segment.type']);
const shownScope = (scope) => !scope.startsWith('trigger_');

test('every segment type has a help text', () => {
  for (const type of pipelineSchema().segmentTypes) assert.ok(segmentHelp(type), `${type} has help`);
  assert.equal(segmentHelp('nope'), '');
});

test('every property the panel shows has a help text, and no help names an unknown one', () => {
  const schema = pipelineSchema();
  const known = new Set(['pipeline.intro', 'segment.prompt']);
  for (const [scope, { properties }] of Object.entries(schema.scopes)) {
    if (!shownScope(scope)) continue;
    for (const key of Object.keys(properties)) known.add(`${scope}.${key}`);
  }
  for (const [type, { properties }] of Object.entries(schema.segmentTypeProperties)) {
    for (const key of Object.keys(properties)) known.add(`segment.${type}.${key}`);
  }
  for (const id of known) {
    if (NOT_SHOWN.has(id)) continue;
    const dot = id.lastIndexOf('.');
    assert.ok(fieldHelp(id.slice(0, dot), id.slice(dot + 1)), `${id} has help`);
  }
  for (const id of Object.keys(FIELD_HELP)) assert.ok(known.has(id), `${id} is a known property`);
  for (const type of Object.keys(SEGMENT_HELP)) assert.ok(schema.segmentTypes.includes(type), `${type} is a known type`);
});

test('executor.mcp help: only these servers, the allow-list form, the segment list replaces, [] is none', () => {
  const help = fieldHelp('executor', 'mcp');
  assert.match(help, /and no others/);
  assert.match(help, /\{ server, tools: \[\.\.\.\] \}/);
  assert.match(help, /replaces the pipeline's; \[\] is none/);
});
