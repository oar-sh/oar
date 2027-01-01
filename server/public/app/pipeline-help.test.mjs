import test from 'node:test';
import assert from 'node:assert/strict';
import { pipelineSchema } from '../../routes/pipeline-routes.mjs';
import { FIELD_HELP, FIELD_LABELS, SEGMENT_HELP, SEGMENT_TYPE_LABELS, fieldHelp, fieldLabel, humanizeKey, segmentHelp, segmentTypeLabel } from './pipeline-help.mjs';
import { setActiveLocale } from './i18n-core.mjs';
import { tEn } from './i18n-test-helper.mjs';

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

// The catalog key of a label entry: the file's key in camelCase.
const camel = (key) => key.replace(/[_-]+([a-z0-9])/g, (_, c) => c.toUpperCase());

test('every property key has a label entry whose English is humanizeKey(key), and no entry names an unknown key', () => {
  const schema = pipelineSchema();
  const keys = new Set(['intro', 'prompt']);
  for (const { properties } of Object.values(schema.scopes)) for (const key of Object.keys(properties)) keys.add(key);
  for (const { properties } of Object.values(schema.segmentTypeProperties)) for (const key of Object.keys(properties)) keys.add(key);
  for (const key of keys) {
    assert.ok(Object.hasOwn(FIELD_LABELS, key), `${key} has a label entry in FIELD_LABELS (pipeline-help.mjs)`);
    assert.equal(FIELD_LABELS[key](), humanizeKey(key), `${key}: the label's English is humanizeKey(key)`);
    assert.equal(tEn(`pipelineEditor.fieldLabel.${camel(key)}`), humanizeKey(key), `${key}: the catalog has it`);
  }
  assert.deepEqual(Object.keys(FIELD_LABELS).filter((key) => !keys.has(key)), [], 'no label for a key the table does not have');
  assert.equal(fieldLabel('timeout_minutes'), tEn('pipelineEditor.fieldLabel.timeoutMinutes'));
  assert.equal(fieldLabel('some_new-key'), 'Some new key', 'a key not in the map falls back to humanizeKey');
});

test('every segment type has a shown name: the type with its first _ as a space', () => {
  const { segmentTypes } = pipelineSchema();
  assert.deepEqual(Object.keys(SEGMENT_TYPE_LABELS), segmentTypes);
  for (const type of segmentTypes) {
    assert.equal(segmentTypeLabel(type), type.replace('_', ' '));
    assert.equal(tEn(`pipelineEditor.segmentType.${camel(type)}`), type.replace('_', ' '));
  }
  assert.equal(segmentTypeLabel('new_kind_x'), 'new kind_x', 'an unknown type keeps the old form');
});

test('the labels follow the active locale; the keys stay the file\'s', () => {
  try {
    setActiveLocale('de', { 'pipelineEditor.fieldLabel.timeoutMinutes': 'Zeitlimit (Minuten)', 'pipelineEditor.segmentType.ownerGate': 'Freigabe' });
    assert.equal(fieldLabel('timeout_minutes'), 'Zeitlimit (Minuten)');
    assert.equal(segmentTypeLabel('owner_gate'), 'Freigabe');
    assert.equal(fieldLabel('retries'), tEn('pipelineEditor.fieldLabel.retries'), 'an untranslated label stays English');
  } finally {
    setActiveLocale('en');
  }
});
