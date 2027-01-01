import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';
import { REMOTE_RELAY_PROVIDERS } from '../../../shared/remote-relay-contract.mjs';
import {
  PIPELINE_DEFAULT_PROVIDER,
  PIPELINE_PROVIDER_FOR_PICKER,
  fillPickerSelect,
  modelMatchesPickerProvider,
  normalizePickerProvider,
  pickerEffortChoices,
  pickerModelChoices,
  pickerModelIds,
  pickerProviderForPipeline,
  pickerProviderOptions,
  pipelineExecutorChoices,
  pipelineExecutorWithProvider,
  createPickerSourceHold,
  pipelineProviderFor,
  wordChoices,
} from './provider-model-picker.mjs';

// A catalog as GET /api/models answers it, with every runtime's rows.
const CATALOG = {
  models: ['auto', 'gpt-9-mini', 'sonnet-x', 'opus-x', 'cursor-one', 'grok-z', 'deep-chat', 'gpt-image-9', 'gpt-9-byok', 'gpt-sol'],
  providersByModel: {
    'gpt-9-mini': ['github-copilot'],
    'sonnet-x': ['claude', 'claude-api'],
    'opus-x': ['claude'],
    'cursor-one': ['cursor'],
    'grok-z': ['grok'],
    'deep-chat': ['deepseek'],
    'gpt-image-9': ['openai-byok'],
    // Native OpenAI serves OpenAI ids, some of them the Copilot-key provider's too.
    'gpt-9-byok': ['openai-byok', 'openai-api'],
    'gpt-sol': ['openai-api'],
  },
  reasoningByModel: { auto: ['low', 'medium', 'high'], 'gpt-9-mini': ['low', 'medium', 'high'] },
  reasoningByProvider: {
    claude: { 'opus-x': ['low', 'high', 'xhigh', 'ultracode'], 'sonnet-x': ['low', 'high'] },
    'claude-api': { 'sonnet-x': ['low', 'medium'] },
    deepseek: { 'deep-chat': ['high', 'max'] },
    'openai-api': { 'gpt-sol': ['low', 'medium', 'high', 'xhigh', 'max'] },
  },
};
const ALL_ON = {
  copilot: { enabled: true },
  openai: { enabled: true },
  claude: { enabled: true },
  claudeApi: { enabled: true },
  claudeCloud: { enabled: true, models: ['cloud-model-a', 'auto', 'cloud-model-a'] },
  cursor: { enabled: true },
  grok: { enabled: true },
  deepseek: { enabled: true },
  openaiApi: { enabled: true },
  openaiCodex: { ready: true, enabled: true, bridgeChats: true, models: ['gpt-sol'] },
};
const SOURCE = { catalog: CATALOG, settings: ALL_ON };
const values = (entries) => entries.map((entry) => entry.value);

test('normalizePickerProvider: the BYOK spellings fold, unknown words read as Copilot', () => {
  assert.equal(normalizePickerProvider('openai-byok'), 'openai');
  assert.equal(normalizePickerProvider('OpenAI-Image-BYOK'), 'openai-image');
  assert.equal(normalizePickerProvider(' claude-cloud '), 'claude-cloud');
  assert.equal(normalizePickerProvider('copilot'), 'github');
  // Native OpenAI is its own provider, never the Copilot-key one.
  assert.equal(normalizePickerProvider('openai-api'), 'openai-api');
  assert.equal(normalizePickerProvider(''), 'github');
});

test('providers: New Chat\'s list and order', () => {
  // A to Z by name: Claude API, Claude Cloud, Claude SDK, Copilot, Cursor SDK,
  // DeepSeek, Grok, OpenAI (BYOK), OpenAI API, OpenAI API (Claude Code engine),
  // OpenAI Image (BYOK).
  assert.deepEqual(values(pickerProviderOptions(ALL_ON)), ['claude-api', 'claude-cloud', 'claude', 'github', 'cursor', 'deepseek', 'grok', 'openai', 'openai-codex', 'openai-api', 'openai-image']);
  // The bridge (openai-api) only with the Features flag openai_bridge_chats on.
  assert.deepEqual(values(pickerProviderOptions({ ...ALL_ON, openaiCodex: { ...ALL_ON.openaiCodex, bridgeChats: false } })), ['claude-api', 'claude-cloud', 'claude', 'github', 'cursor', 'deepseek', 'grok', 'openai', 'openai-codex', 'openai-image']);
  assert.deepEqual(values(pickerProviderOptions({ copilot: { enabled: false }, grok: { enabled: true } })), ['grok']);
  assert.deepEqual(values(pickerProviderOptions(null)), ['github']);
});

test('models per provider: each runtime its own rows, Copilot none of theirs', () => {
  assert.deepEqual(pickerModelIds(SOURCE, 'github'), ['auto', 'gpt-9-mini']);
  assert.deepEqual(pickerModelIds(SOURCE, 'claude'), ['sonnet-x', 'opus-x']);
  assert.deepEqual(pickerModelIds(SOURCE, 'claude-api'), ['sonnet-x']);
  assert.deepEqual(pickerModelIds(SOURCE, 'cursor'), ['cursor-one']);
  assert.deepEqual(pickerModelIds(SOURCE, 'grok'), ['grok-z']);
  assert.deepEqual(pickerModelIds(SOURCE, 'deepseek'), ['deep-chat']);
  assert.deepEqual(pickerModelIds(SOURCE, 'openai'), ['gpt-image-9', 'gpt-9-byok']);
  assert.deepEqual(pickerModelIds(SOURCE, 'openai-image'), ['gpt-image-9']);
  // Native OpenAI: its own rows only; the Copilot-key provider never gets its
  // rows alone, however OpenAI-like the id.
  assert.deepEqual(pickerModelIds(SOURCE, 'openai-api'), ['gpt-9-byok', 'gpt-sol']);
  // Codex: the models its Settings state lists (the openai-api catalog's).
  assert.deepEqual(pickerModelIds(SOURCE, 'openai-codex'), ['gpt-sol']);
  assert.ok(!pickerModelIds(SOURCE, 'openai').includes('gpt-sol'));
  // Claude Cloud: the tab's list, no auto, no repeats.
  assert.deepEqual(pickerModelIds(SOURCE, 'claude-cloud'), ['cloud-model-a']);
  assert.deepEqual(pickerModelIds({}, 'github'), []);
});

test('a model the settings list counts for its runtime without a catalog tag', () => {
  const catalog = { models: ['untagged-1'], providersByModel: {} };
  assert.equal(modelMatchesPickerProvider(catalog, 'untagged-1', 'grok', {}), false);
  assert.equal(modelMatchesPickerProvider(catalog, 'untagged-1', 'grok', { grok: { models: ['untagged-1'] } }), true);
  // Native OpenAI's settings name its offered models.
  assert.equal(modelMatchesPickerProvider(catalog, 'untagged-1', 'openai-api', { openaiApi: { offeredModels: ['untagged-1'] } }), true);
  assert.equal(modelMatchesPickerProvider(catalog, 'untagged-1', 'openai-api', {}), false);
  // Untagged gpt-* reads as OpenAI while the tags are stale.
  assert.equal(modelMatchesPickerProvider({ models: ['gpt-7'], providersByModel: {} }, 'gpt-7', 'openai', {}), true);
});

test('model choices: labels from the catalog builder; auto only where the provider has it', () => {
  const copilot = pickerModelChoices(SOURCE, 'github');
  assert.deepEqual(values(copilot), ['auto', 'gpt-9-mini']);
  assert.ok(copilot.every((choice) => typeof choice.label === 'string' && choice.label));
  assert.ok(!values(pickerModelChoices(SOURCE, 'claude')).includes('auto'));
});

test('efforts: per provider and model; none for Claude Cloud or without a model', () => {
  assert.deepEqual(pickerEffortChoices(SOURCE, 'claude', 'opus-x'), ['low', 'high', 'xhigh', 'ultracode']);
  assert.deepEqual(pickerEffortChoices(SOURCE, 'claude-api', 'Sonnet-X'), ['low', 'medium']);
  assert.deepEqual(pickerEffortChoices(SOURCE, 'github', 'gpt-9-mini'), ['low', 'medium', 'high']);
  assert.deepEqual(pickerEffortChoices(SOURCE, 'openai-api', 'gpt-sol'), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(pickerEffortChoices(SOURCE, 'claude-cloud', 'cloud-model-a'), []);
  assert.deepEqual(pickerEffortChoices(SOURCE, 'claude', ''), []);
});

test('pipeline providers: the mapping lands on create_session\'s provider words', () => {
  for (const word of Object.values(PIPELINE_PROVIDER_FOR_PICKER)) assert.ok(REMOTE_RELAY_PROVIDERS.includes(word), word);
  assert.ok(REMOTE_RELAY_PROVIDERS.includes(PIPELINE_DEFAULT_PROVIDER));
  // Every create_session provider but the cloud one and Qwen Image (image steps stay OpenAI's) is offered.
  assert.deepEqual([...Object.values(PIPELINE_PROVIDER_FOR_PICKER)].sort(), REMOTE_RELAY_PROVIDERS.filter((word) => word !== 'claude-cloud' && word !== 'qwen').sort());
  assert.equal(pipelineProviderFor('qwen-image'), '', 'no Qwen Image executor');
  assert.equal(pipelineProviderFor('github'), 'github');
  assert.equal(pipelineProviderFor('claude-api'), 'claude-api');
  assert.equal(pipelineProviderFor('openai-api'), 'openai-api');
  assert.equal(pipelineProviderFor('openai-codex'), 'openai-codex');
  assert.equal(pipelineProviderFor('openai-image'), '', 'a step is a text turn');
  assert.equal(pipelineProviderFor('claude-cloud'), '', 'the executor has no repo');
  assert.equal(pickerProviderForPipeline('github'), 'github');
  assert.equal(pickerProviderForPipeline('copilot'), '', 'not a provider word of create_session');
  assert.equal(pickerProviderForPipeline(' deepseek '), 'deepseek');
});

test('executor choices: not set first, the providers a step can use, the provider\'s models and efforts', () => {
  const lists = pipelineExecutorChoices(SOURCE, { value: { provider: 'claude', model: 'opus-x', effort: 'high' } });
  assert.deepEqual(values(lists.provider.entries), [undefined, 'claude-api', 'claude', 'github', 'cursor', 'deepseek', 'grok', 'openai', 'openai-codex', 'openai-api']);
  assert.equal(lists.provider.entries[0].label, tEn('settingsPickers.pipeline.notSet'));
  assert.deepEqual(values(lists.model.entries), [undefined, 'opus-x', 'sonnet-x']);
  assert.deepEqual(values(lists.effort.entries), [undefined, 'low', 'high', 'xhigh', 'ultracode']);
  assert.equal(lists.effort.entries.find((entry) => entry.value === 'ultracode').label, tEn('settingsPickers.effort.ultracode'));
  assert.ok(lists.effort.entries.find((entry) => entry.value === 'ultracode').title);
  assert.equal(lists.model.note, '');
  assert.equal(lists.effort.note, '');
  assert.ok(Object.values(lists).every((list) => list.entries.every((entry) => !entry.unavailable)));
});

test('executor choices: nothing set lists the default provider\'s models and says so', () => {
  const lists = pipelineExecutorChoices(SOURCE, { value: {} });
  assert.deepEqual(values(lists.model.entries), [undefined, 'auto', 'gpt-9-mini']);
  assert.equal(lists.model.note, tEn('settingsPickers.pipeline.defaultProviderModels', { provider: 'Copilot' }));
  assert.deepEqual(values(lists.effort.entries), [undefined]);
  assert.equal(lists.effort.note, tEn('settingsPickers.pipeline.pickModel'));
});

test('executor choices: a segment inherits the pipeline\'s provider and model, and its (not set) says which', () => {
  const lists = pipelineExecutorChoices(SOURCE, { value: {}, inherited: { provider: 'deepseek', model: 'deep-chat' } });
  assert.equal(lists.provider.entries[0].label, tEn('settingsPickers.pipeline.notSetInherited', { inherited: 'DeepSeek' }));
  assert.equal(lists.model.entries[0].label, tEn('settingsPickers.pipeline.notSetInherited', { inherited: 'deep-chat' }));
  assert.deepEqual(values(lists.model.entries), [undefined, 'deep-chat']);
  assert.deepEqual(values(lists.effort.entries), [undefined, 'high', 'max']);
  assert.equal(lists.model.note, '');
});

test('executor choices: unknown values stay, selected and marked, never rewritten', () => {
  const off = { ...ALL_ON, cursor: { enabled: false } };
  const lists = pipelineExecutorChoices({ catalog: CATALOG, settings: off }, { value: { provider: 'cursor', model: 'cursor-one', effort: 'turbo' } });
  const provider = lists.provider.entries.at(-1);
  assert.deepEqual(provider, { value: 'cursor', label: tEn('settingsPickers.pipeline.unavailable', { value: 'cursor' }), unavailable: true });
  assert.ok(!lists.provider.entries.slice(0, -1).some((entry) => entry.value === 'cursor'));
  assert.equal(lists.model.note, tEn('settingsPickers.pipeline.unknownProvider', { provider: 'cursor' }));
  assert.deepEqual(lists.model.entries.at(-1), { value: 'cursor-one', label: tEn('settingsPickers.pipeline.unavailable', { value: 'cursor-one' }), unavailable: true });
  assert.deepEqual(lists.effort.entries.at(-1), { value: 'turbo', label: tEn('settingsPickers.pipeline.unavailable', { value: 'turbo' }), unavailable: true });

  const old = pipelineExecutorChoices(SOURCE, { value: { provider: 'copilot', model: 'retired-1' } });
  assert.equal(old.provider.entries.at(-1).label, tEn('settingsPickers.pipeline.unavailable', { value: 'copilot' }));
  assert.equal(old.model.entries.at(-1).value, 'retired-1');

  const cloud = pipelineExecutorChoices(SOURCE, { value: { provider: 'claude-cloud' } });
  assert.deepEqual(cloud.provider.entries.at(-1), { value: 'claude-cloud', label: tEn('settingsPickers.pipeline.unavailable', { value: 'claude-cloud' }), unavailable: true });
});

test('executor choices: a model or effort written in another case is the listed one, kept as written', () => {
  const lists = pipelineExecutorChoices(SOURCE, { value: { provider: 'claude', model: 'Opus-X', effort: 'HIGH' } });
  assert.deepEqual(values(lists.model.entries), [undefined, 'Opus-X', 'sonnet-x']);
  assert.ok(!lists.model.entries.some((entry) => entry.unavailable));
  assert.deepEqual(values(lists.effort.entries), [undefined, 'low', 'HIGH', 'xhigh', 'ultracode']);
});

test('executor choices: the default provider switched off has no models to pick', () => {
  const lists = pipelineExecutorChoices({ catalog: CATALOG, settings: { ...ALL_ON, copilot: { enabled: false } } }, { value: {} });
  assert.deepEqual(values(lists.model.entries), [undefined]);
  assert.equal(lists.model.note, tEn('settingsPickers.pipeline.defaultProviderOff', { provider: 'github' }));
});

test('wordChoices: not set first, an unknown word kept and marked', () => {
  assert.deepEqual(values(wordChoices(['plan', 'agent'], 'agent')), [undefined, 'plan', 'agent']);
  assert.deepEqual(wordChoices(['plan'], 'Plan').at(-1), { value: 'Plan', label: tEn('settingsPickers.pipeline.unavailable', { value: 'Plan' }), unavailable: true });
});

test('fillPickerSelect: options, selection, and the value back', () => {
  const { window } = new JSDOM('<!doctype html><select id="s"></select>');
  const select = window.document.getElementById('s');
  select.append(window.document.createElement('option'));
  const entries = [{ value: undefined, label: tEn('settingsPickers.pipeline.notSet') }, { value: 'a', label: 'A', title: 'first' }, { value: 'old', label: tEn('settingsPickers.pipeline.unavailable', { value: 'old' }), unavailable: true }];
  const back = fillPickerSelect(select, entries, 'old');
  assert.equal(select.options.length, 3);
  assert.equal(select.value, 'old');
  assert.equal(select.options[2].dataset.unavailable, 'true');
  assert.equal(select.options[1].title, 'first');
  assert.equal(back(''), undefined);
  assert.equal(back('a'), 'a');
  fillPickerSelect(select, entries, undefined);
  assert.equal(select.value, '');
});

test('a provider in another case is not a provider (a step\'s create_session takes it as written); models and efforts match in any case', () => {
  assert.equal(pickerProviderForPipeline(' Claude '), '');
  assert.equal(pickerProviderForPipeline(' claude '), 'claude');
  const lists = pipelineExecutorChoices(SOURCE, { value: { provider: 'Claude', model: 'OPUS-X' } });
  assert.deepEqual(lists.provider.entries.at(-1), { value: 'Claude', label: tEn('settingsPickers.pipeline.unavailable', { value: 'Claude' }), unavailable: true });
  assert.equal(lists.model.note, tEn('settingsPickers.pipeline.unknownProvider', { provider: 'Claude' }));
  assert.equal(lists.model.entries.at(-1).label, tEn('settingsPickers.pipeline.unavailable', { value: 'OPUS-X' }));
  const inherited = pipelineExecutorChoices(SOURCE, { value: {}, inherited: { provider: 'DeepSeek' } });
  assert.equal(inherited.provider.entries[0].label, tEn('settingsPickers.pipeline.notSetInherited', { inherited: 'DeepSeek' }));
  assert.deepEqual(values(inherited.model.entries), [undefined]);
  const right = pipelineExecutorChoices(SOURCE, { value: { provider: 'claude', model: 'OPUS-X', effort: 'High' } });
  assert.ok(!Object.values(right).some((list) => list.entries.some((entry) => entry.unavailable)));
});

test('an empty value is not set, not an unknown entry', () => {
  const lists = pipelineExecutorChoices(SOURCE, { value: { provider: '', model: '', effort: '' } });
  for (const list of Object.values(lists)) {
    assert.ok(!list.entries.some((entry) => entry.unavailable));
    assert.equal(list.entries.filter((entry) => entry.value === undefined).length, 1);
  }
  assert.deepEqual(values(wordChoices(['plan'], '')), [undefined, 'plan']);
});

test('a provider pick: the model follows it, only where the lists are known', () => {
  const pick = (value, provider, inherited = {}, source = SOURCE) => pipelineExecutorWithProvider(source, { value, inherited }, provider);
  // Listed by the new provider: kept (any case), with its effort.
  assert.deepEqual(pick({ provider: 'claude', model: 'Sonnet-X', effort: 'low' }, 'claude-api'), { provider: 'claude-api', model: 'Sonnet-X', effort: 'low' });
  // Model kept, effort the model does not take there: cleared.
  assert.deepEqual(pick({ provider: 'claude', model: 'sonnet-x', effort: 'high' }, 'claude-api'), { provider: 'claude-api', model: 'sonnet-x' });
  // Neither listed: both go; other keys stay.
  assert.deepEqual(pick({ provider: 'claude', model: 'opus-x', effort: 'xhigh', cwd: 'w' }, 'github'), { provider: 'github', cwd: 'w' });
  // Not set: the inherited provider's list decides, the inherited model the efforts.
  assert.deepEqual(pick({ provider: 'github', model: 'gpt-9-mini', effort: 'high' }, undefined, { provider: 'claude', model: 'opus-x' }), { effort: 'high' });
  // The new provider off on this relay (its list unknown): nothing cleared.
  const off = { catalog: CATALOG, settings: { ...ALL_ON, copilot: { enabled: false } } };
  assert.deepEqual(pick({ provider: 'claude', model: 'opus-x', effort: 'xhigh' }, undefined, {}, off), { model: 'opus-x', effort: 'xhigh' });
  // No model anywhere and none cleared: an effort stays.
  assert.deepEqual(pick({ provider: 'claude', effort: 'high' }, 'grok'), { provider: 'grok', effort: 'high' });
  // An empty list is not knowing: a provider with no models loaded keeps the model, a model with no efforts its effort.
  const empty = { catalog: { models: [], providersByModel: {}, reasoningByModel: {}, reasoningByProvider: {} }, settings: ALL_ON };
  assert.deepEqual(pick({ provider: 'claude', model: 'opus-x', effort: 'xhigh' }, 'grok', {}, empty), { provider: 'grok', model: 'opus-x', effort: 'xhigh' });
  assert.deepEqual(pick({ provider: 'claude', model: 'grok-z', effort: 'high' }, 'grok'), { provider: 'grok', model: 'grok-z', effort: 'high' });
  // (not set) with nothing else in the map: no executor map at all.
  assert.equal(pick({ provider: 'claude' }, undefined), undefined);
  assert.equal(pick({}, undefined), undefined);
  assert.deepEqual(pick({ provider: 'claude', cwd: 'w' }, undefined), { cwd: 'w' });
  const value = { provider: 'claude', model: 'opus-x' };
  pick(value, 'github');
  assert.deepEqual(value, { provider: 'claude', model: 'opus-x' }, 'the map given is not changed');
});

test('lists held back: taken once nothing is busy, an older load dropped', () => {
  const hold = createPickerSourceHold();
  assert.equal(hold.take({ latest: 1 }), null);
  hold.hold('lists-1', 1);
  assert.equal(hold.holds(1), true);
  // Typing or a drag: kept for the next repaint.
  assert.equal(hold.take({ latest: 1, busy: true }), null);
  assert.equal(hold.holds(1), true);
  assert.equal(hold.take({ latest: 1 }), 'lists-1');
  assert.equal(hold.holds(1), false);
  assert.equal(hold.take({ latest: 1 }), null);
  // A newer load started meanwhile: these go, busy or not.
  hold.hold('lists-2', 2);
  assert.equal(hold.take({ latest: 3, busy: true }), null);
  assert.equal(hold.holds(2), false);
});

test('New Chat: a bridge provider lists the models Select Models has on, Codex its own list, never Copilot a Codex row', () => {
  const catalog = { models: ['gpt-on', 'gpt-off'], providersByModel: { 'gpt-off': ['openai-codex'] } };
  const settings = { openaiApi: { offeredModels: ['gpt-on', 'gpt-off'], pickerModels: ['gpt-on'] } };
  assert.equal(modelMatchesPickerProvider(catalog, 'gpt-on', 'openai-api', settings), true);
  assert.equal(modelMatchesPickerProvider(catalog, 'gpt-off', 'openai-api', settings), false);
  // A row tagged for Codex alone is not Copilot's.
  assert.equal(modelMatchesPickerProvider(catalog, 'gpt-off', 'github', settings), false);
  // Codex: the state's `models`, the ones its tab has on.
  assert.deepEqual(pickerModelIds({ catalog, settings: { openaiCodex: { models: ['gpt-off'] } } }, 'openai-codex'), ['gpt-off']);
});

test('Qwen Image in New Chat: its own model list (the catalog has none), no efforts, no pipeline step', () => {
  assert.equal(normalizePickerProvider('qwen'), 'qwen-image');
  assert.equal(normalizePickerProvider('Qwen-Image'), 'qwen-image');
  const source = { catalog: CATALOG, settings: { qwen: { enabled: true } } };
  assert.deepEqual(pickerModelIds(source, 'qwen-image'), ['qwen-image-3.5']);
  assert.deepEqual(pickerModelChoices(source, 'qwen-image'), [{ value: 'qwen-image-3.5', label: 'Qwen Image 3.5' }]);
  assert.deepEqual(pickerEffortChoices(source, 'qwen-image', 'qwen-image-3.5'), []);
  // OpenAI Image lists no Qwen model, Qwen lists no OpenAI one.
  assert.ok(!pickerModelIds(source, 'openai-image').includes('qwen-image-3.5'));
  assert.equal(pipelineProviderFor('qwen-image'), '');
  assert.ok(pickerProviderOptions({ copilot: { enabled: false }, qwen: { enabled: true } }).some((option) => option.value === 'qwen-image'));
});
