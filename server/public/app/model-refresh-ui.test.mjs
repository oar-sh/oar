import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import { escapeRe, tEn } from './i18n-test-helper.mjs';
import { setActiveLocale } from './i18n-core.mjs';

import {
  MODEL_REFRESH_INTERVAL_CHOICES,
  applyUnsavedModelTicks,
  buildNewModelsToastText,
  buildOpenAIModelRows,
  collectUnsavedModelTicks,
  formatModelRefreshIntervalLabel,
  formatModelRefreshLastChecked,
  isUnseenModelRow,
  mergeUnseenByTab,
  modelCheckboxSelection,
  modelRefreshBlockFields,
  modelRowSdkModelId,
  modelSelectionSignature,
  modelTabAutoEnableNew,
  modelTabFellBack,
  newModelsToastFor,
  newModelsToastTab,
  nextModelRefreshExcluded,
  normalizeCopilotModelState,
  normalizeModelRefreshSettings,
  renderModelAutoEnableRowHtml,
  renderModelFallbackWarningHtml,
  renderModelVariantCheckboxHtml,
  renderNewModelChipHtml,
} from './model-refresh-ui.mjs';

// New models in the browser: the Select Models switch row, "New" tags and
// fallback line, the toast of a refresh that found models, and the texts of
// Settings › General › Models. The model ids are invented.

const fragment = (html) => JSDOM.fragment(html);

// A slice of GET /api/model-variants after applyModelVariantCatalogState.
const CATALOG = {
  copilotModelState: normalizeCopilotModelState({ autoEnableNew: false, unseen: ['GPT-9-Nova'] }),
  cursorModels: {
    availableModels: ['composer-3', 'cursor-fable-2'],
    enabledModels: ['composer-3'],
    ...modelRefreshBlockFields({ autoEnableNew: true, unseen: ['Cursor-Fable-2'], fallback: true }),
  },
  openaiModels: {
    availableModels: ['gpt-9-mini', 'gpt-9-pro'],
    enabledModels: ['gpt-9-mini'],
    ...modelRefreshBlockFields({ autoEnableNew: true, unseen: ['gpt-9-pro'], fallback: false }),
  },
  // From a relay before the switch: no fields.
  grokModels: { availableModels: ['grok-9'], enabledModels: [], ...modelRefreshBlockFields({}) },
};

const GEMINI_PLAN_LABEL = tEn('planUsage.tokens.provider.geminiPlan');
const OPENAI_API_CLAUDE_LABEL = tEn('newChat.bridge.engineLabel', { provider: 'OpenAI API', engine: 'Claude Code' });
const OPENAI_API_CODEX_LABEL = tEn('newChat.bridge.engineLabel', { provider: 'OpenAI API', engine: 'Codex' });
const toastOn = (count, provider) => tEn('newChat.models.newModelsOn', { count, provider });
const toastOff = (count, provider) => tEn('newChat.models.newModelsOff', { count, provider });
const discoveryFailed = (provider, error) => tEn('newChat.models.discoveryFailed', { provider, error });

test('a provider block\'s new-model fields are read defensively', () => {
  assert.deepEqual(modelRefreshBlockFields({ autoEnableNew: false, unseen: [' a ', '', null, 'b'], fallback: 'yes' }), {
    autoEnableNew: false,
    unseen: ['a', 'b'],
    fallback: false,
  });
  assert.deepEqual(modelRefreshBlockFields(null), { autoEnableNew: null, unseen: [], fallback: false });
  assert.equal(normalizeCopilotModelState(null), null);
  assert.deepEqual(normalizeCopilotModelState({ unseen: 'x' }), { autoEnableNew: null, unseen: [] });
});

test('each tab reads its own switch and fallback; a block without them has none', () => {
  assert.equal(modelTabAutoEnableNew(CATALOG, 'copilot'), false);
  assert.equal(modelTabAutoEnableNew(CATALOG, 'cursor'), true);
  assert.equal(modelTabAutoEnableNew(CATALOG, 'openai'), true);
  assert.equal(modelTabAutoEnableNew(CATALOG, 'grok'), null);
  assert.equal(modelTabAutoEnableNew(CATALOG, 'deepseek'), null, 'a provider that is off has no block');
  assert.equal(modelTabFellBack(CATALOG, 'cursor'), true);
  assert.equal(modelTabFellBack(CATALOG, 'openai'), false);
  assert.equal(modelTabFellBack(CATALOG, 'grok'), false);
  assert.equal(modelTabFellBack(CATALOG, 'copilot'), false);
});

test('the switch row carries its tab and state, and says what it does', () => {
  const on = fragment(renderModelAutoEnableRowHtml('cursor', true));
  const input = on.querySelector('input.model-auto-enable-toggle');
  assert.equal(input.type, 'checkbox');
  assert.equal(input.getAttribute('data-auto-enable-tab'), 'cursor');
  assert.equal(input.checked, true);
  assert.equal(input.classList.contains('model-variant-checkbox'), false, 'never counted as a model row by Save');
  assert.match(on.textContent, new RegExp(escapeRe(tEn('newChat.models.autoEnableTitle'))));
  assert.match(on.textContent, new RegExp(escapeRe(tEn('newChat.models.autoEnableHelp', { provider: 'Cursor' }))));
  const off = fragment(renderModelAutoEnableRowHtml('anthropic', false));
  assert.equal(off.querySelector('input').checked, false);
  assert.match(off.textContent, new RegExp(escapeRe(tEn('newChat.models.autoEnableHelp', { provider: 'Claude' }))));
});

test('the fallback line asks for other models and names no default model; none while the tab has not fallen back', () => {
  const html = renderModelFallbackWarningHtml(true);
  assert.equal(fragment(html).textContent, `⚠️ ${tEn('newChat.models.fallbackWarning')}`);
  assert.equal(renderModelFallbackWarningHtml(false), '');
  assert.equal(renderModelFallbackWarningHtml('composer-3'), '', 'a model id is not a verdict');
});

test('"New" tags the unseen rows, by base model and case-insensitively', () => {
  const held = mergeUnseenByTab(new Map(), CATALOG);
  const copilot = held.get('copilot');
  assert.equal(isUnseenModelRow({ variantId: 'gpt-9-nova', baseModelId: 'gpt-9-nova' }, copilot), true);
  assert.equal(isUnseenModelRow({ variantId: 'gpt-9-nova--effort-high', baseModelId: 'gpt-9-nova' }, copilot), true, 'every reasoning row of a new model');
  assert.equal(isUnseenModelRow({ variantId: 'gpt-8', baseModelId: 'gpt-8' }, copilot), false);
  assert.equal(isUnseenModelRow({ baseModelId: 'cursor-fable-2' }, held.get('cursor')), true);
  assert.equal(isUnseenModelRow({ baseModelId: 'gpt-9-pro' }, held.get('openai')), true);
  assert.equal(held.has('grok'), false);
  assert.equal(isUnseenModelRow({ baseModelId: 'grok-9' }, undefined), false);
  assert.match(fragment(renderNewModelChipHtml()).textContent, new RegExp(`^\\s*${escapeRe(tEn('newChat.models.newTag'))}$`));
});

test('tags already shown stay while the modal is open, after the relay marked them seen', () => {
  const held = mergeUnseenByTab(new Map(), CATALOG);
  const seen = { ...CATALOG, copilotModelState: { autoEnableNew: false, unseen: [] }, cursorModels: { ...CATALOG.cursorModels, unseen: [] } };
  const after = mergeUnseenByTab(held, seen);
  assert.deepEqual([...after.get('copilot')], ['gpt-9-nova']);
  assert.deepEqual([...after.get('cursor')], ['cursor-fable-2']);
  // And a model found meanwhile joins them, without touching the input.
  const found = mergeUnseenByTab(after, { ...seen, cursorModels: { ...seen.cursorModels, unseen: ['composer-4'] } });
  assert.deepEqual([...found.get('cursor')].sort(), ['composer-4', 'cursor-fable-2']);
  assert.deepEqual([...after.get('cursor')], ['cursor-fable-2']);
});

test('the toast joins its providers with the locale\'s list separator (common.sep.list)', (t) => {
  setActiveLocale('ja', { 'common.sep.list': '{a}、{b}', 'common.sep.label': '{label}：{value}' });
  t.after(() => setActiveLocale('en'));
  const both = [{ provider: 'cursor', tab: 'cursor', label: 'Cursor', ids: ['a'], on: true }, { provider: 'grok', tab: 'grok', label: 'Grok', ids: ['b', 'c'], on: false }];
  assert.equal(buildNewModelsToastText(both), `${toastOn(1, 'Cursor')}、${toastOff(2, 'Grok')}`);
});

test('the toast counts each provider\'s new models and says whether they start on', () => {
  assert.equal(buildNewModelsToastText([{ provider: 'cursor', tab: 'cursor', label: 'Cursor', ids: ['a', 'b'], on: true }]), toastOn(2, 'Cursor'));
  assert.equal(buildNewModelsToastText([{ provider: 'github', tab: 'copilot', label: 'Copilot', ids: ['a'], on: false }]), toastOff(1, 'Copilot'));
  const several = [
    { provider: 'claude', ids: ['a'], on: true },
    { provider: 'grok', tab: 'grok', label: 'Grok', ids: [], on: true },
    { provider: 'openai', tab: 'openai', label: 'OpenAI', ids: ['x', 'y', 'z'], on: false },
  ];
  assert.equal(buildNewModelsToastText(several), tEn('common.sep.list', { a: toastOn(1, 'Claude'), b: toastOff(3, 'OpenAI') }));
  assert.equal(newModelsToastTab(several), 'anthropic', 'Show opens the first provider\'s tab');
  assert.equal(newModelsToastTab([{ provider: 'github', ids: ['a'] }]), 'copilot');
  for (const none of [undefined, null, [], [{ provider: 'cursor', ids: [] }], 'cursor']) {
    assert.equal(buildNewModelsToastText(none), '', JSON.stringify(none));
  }
});

test('interval labels and the last-check line', () => {
  assert.deepEqual(MODEL_REFRESH_INTERVAL_CHOICES.map(formatModelRefreshIntervalLabel), [
    ...[6, 12, 24].map((count) => tEn('newChat.models.everyHours', { count })),
    ...[3, 7].map((count) => tEn('newChat.models.everyDays', { count })),
  ]);
  const now = Date.parse('2026-03-01T12:00:00Z');
  assert.equal(formatModelRefreshLastChecked(null, now), tEn('newChat.models.notChecked'));
  assert.equal(formatModelRefreshLastChecked({ at: null, ok: false }, now), tEn('newChat.models.notChecked'));
  assert.equal(formatModelRefreshLastChecked({ at: '2026-03-01T09:00:00Z', ok: true }, now), tEn('newChat.models.lastChecked', { when: tEn('newChat.models.hoursAgo', { count: 3 }) }));
  assert.equal(formatModelRefreshLastChecked({ at: '2026-03-01T11:59:40Z', ok: true }, now), tEn('newChat.models.lastChecked', { when: tEn('common.time.justNow') }));
  assert.equal(
    formatModelRefreshLastChecked({ at: '2026-02-26T12:00:00Z', ok: false, error: 'HTTP 401\n  key refused' }, now),
    tEn('newChat.models.lastCheckFailedWhy', { when: tEn('newChat.models.daysAgo', { count: 3 }), error: 'HTTP 401 key refused' }),
  );
  const long = formatModelRefreshLastChecked({ at: '2026-03-01T11:30:00Z', ok: false, error: 'x'.repeat(400) }, now);
  assert.ok(long.length < 200 && long.endsWith('…'), long);
});

test('the settings answer is read with the relay\'s defaults for a missing field', () => {
  assert.deepEqual(normalizeModelRefreshSettings(null), {
    auto: true,
    intervalHours: 24,
    intervalChoices: [6, 12, 24, 72, 168],
    excluded: [],
    providers: [],
  });
  const read = normalizeModelRefreshSettings({
    auto: false,
    intervalHours: 72,
    intervalChoices: [12, 72],
    excluded: ['grok'],
    providers: [{ id: 'cursor', label: 'Cursor', last: { at: '2026-03-01T09:00:00Z', ok: true } }, { id: '' }, { id: 'grok' }],
  });
  assert.equal(read.auto, false);
  assert.equal(read.intervalHours, 72);
  assert.deepEqual(read.intervalChoices, [12, 72]);
  assert.deepEqual(read.providers.map((provider) => [provider.id, provider.label, !!provider.last]), [['cursor', 'Cursor', true], ['grok', 'grok', false]]);
});

test('a provider\'s checkbox adds it to or takes it out of the excluded list', () => {
  assert.deepEqual(nextModelRefreshExcluded(['grok'], 'cursor', false), ['grok', 'cursor']);
  assert.deepEqual(nextModelRefreshExcluded(['grok', 'cursor'], 'cursor', true), ['grok']);
  assert.deepEqual(nextModelRefreshExcluded(['cursor'], 'cursor', false), ['cursor'], 'never twice');
});

test('the settings answer marks a provider not set up only when it says so', () => {
  const read = normalizeModelRefreshSettings({ providers: [{ id: 'cursor', setUp: false }, { id: 'grok', setUp: true }, { id: 'deepseek' }] });
  assert.deepEqual(read.providers.map((provider) => [provider.id, provider.setUp]), [['cursor', false], ['grok', true], ['deepseek', true]]);
});

// A checkbox as Select Models renders it, for the helpers that read the DOM.
function box(attributes = {}, { checked = false, defaultChecked = checked, disabled = false } = {}) {
  return { checked, defaultChecked, disabled, getAttribute: (name) => attributes[name] ?? null };
}

test('a save reads the ticked and the shown ids of the rendered rows only', () => {
  const inputs = [
    box({ 'data-cursor-model': 'composer-3' }, { checked: true, disabled: true }), // a disabled row counts too
    box({ 'data-cursor-model': 'cursor-fable-2' }, { checked: false }),
    box({ 'data-cursor-model': ' cursor-nova ' }, { checked: true }),
    box({ 'data-cursor-model': '' }, { checked: true }),
  ];
  // A models_updated already put a newer model in the state; it is not rendered.
  const state = { ...CATALOG.cursorModels, availableModels: [...CATALOG.cursorModels.availableModels, 'cursor-nova', 'composer-4'] };
  const selection = modelCheckboxSelection(inputs, 'data-cursor-model');
  assert.deepEqual(selection, { enabled: ['composer-3', 'cursor-nova'], shown: ['composer-3', 'cursor-fable-2', 'cursor-nova'] });
  assert.ok(state.availableModels.includes('composer-4'));
  assert.equal(selection.shown.includes('composer-4'), false, 'a model not rendered is never sent as shown');
  // Plain { checked, value } objects work without an attribute.
  assert.deepEqual(modelCheckboxSelection([{ checked: false, value: 'gpt-9' }, { checked: true, value: 'gpt-9-pro' }, { checked: true, value: 'gpt-9' }]), {
    enabled: ['gpt-9-pro'],
    shown: ['gpt-9', 'gpt-9-pro'],
  });
  assert.deepEqual(modelCheckboxSelection(null), { enabled: [], shown: [] });
});

test('the selection signature changes with what the modal shows, and only with that', () => {
  const state = {
    variants: [{ variantId: 'gpt-9', label: 'GPT 9' }, { variantId: 'gpt-9--effort-high', label: 'GPT 9' }],
    enabledVariantIds: ['gpt-9'],
    refreshedAt: '2026-03-01T09:00:00Z',
    ...CATALOG,
  };
  const signature = modelSelectionSignature(state);
  assert.equal(modelSelectionSignature({ ...state, refreshedAt: '2026-03-01T10:00:00Z', warning: 'slow' }), signature, 'a later refresh time alone');
  assert.equal(modelSelectionSignature(structuredClone(state)), signature);
  // A default model a relay of before still sends is no part of what the modal shows.
  assert.equal(modelSelectionSignature({ ...state, cursorModels: { ...state.cursorModels, defaultModel: 'composer-3' } }), signature);
  const changed = [
    { ...state, enabledVariantIds: ['gpt-9', 'gpt-9--effort-high'] },
    { ...state, variants: [...state.variants, { variantId: 'gpt-10' }] },
    { ...state, copilotModelState: { autoEnableNew: true, unseen: ['gpt-9-nova'] } },
    { ...state, copilotModelState: { autoEnableNew: false, unseen: [] } },
    { ...state, cursorModels: { ...state.cursorModels, availableModels: [...state.cursorModels.availableModels, 'composer-4'] } },
    { ...state, cursorModels: { ...state.cursorModels, enabledModels: ['composer-3', 'cursor-fable-2'] } },
    { ...state, cursorModels: { ...state.cursorModels, autoEnableNew: false } },
    { ...state, cursorModels: { ...state.cursorModels, unseen: [] } },
    { ...state, cursorModels: { ...state.cursorModels, fallback: false } },
    { ...state, openaiModels: null },
    { ...state, deepseekModels: { availableModels: ['deepseek-9'], enabledModels: [] } },
  ];
  for (const next of changed) assert.notEqual(modelSelectionSignature(next), signature, JSON.stringify(next).slice(0, 80));
  assert.equal(typeof modelSelectionSignature(null), 'string');
});

test('unsaved ticks are carried across a re-render onto the same rows and switch', () => {
  const before = [
    box({ 'data-variant-id': 'gpt-9' }, { checked: false, defaultChecked: true }), // unticked, not saved
    box({ 'data-variant-id': 'gpt-9--effort-high' }, { checked: true, defaultChecked: false }), // ticked, not saved
    box({ 'data-variant-id': 'gpt-8' }, { checked: true }), // as rendered
    box({ 'data-variant-id': 'composer-3--provider-cursor' }, { checked: true, disabled: true }),
    box({ 'data-auto-enable-tab': 'copilot' }, { checked: false, defaultChecked: true }),
    box({ 'data-variant-id': 'gpt-7' }, { checked: true, defaultChecked: false }), // gone after the re-render
  ];
  const ticks = collectUnsavedModelTicks(before);
  assert.deepEqual([...ticks], [['variant:gpt-9', false], ['variant:gpt-9--effort-high', true], ['auto:copilot', false], ['variant:gpt-7', true]]);

  // The re-render: rows from the relay's state, plus a model found meanwhile.
  const after = [
    box({ 'data-variant-id': 'gpt-9' }, { checked: true }),
    box({ 'data-variant-id': 'gpt-9--effort-high' }, { checked: false }),
    box({ 'data-variant-id': 'gpt-8' }, { checked: false }), // turned off on the other device
    box({ 'data-variant-id': 'gpt-10' }, { checked: true }),
    box({ 'data-auto-enable-tab': 'copilot' }, { checked: true }),
  ];
  assert.equal(applyUnsavedModelTicks(after, ticks), 3);
  assert.deepEqual(after.map((input) => input.checked), [false, true, false, true, false]);
  // Still unsaved after the carry-over: a second update carries them again.
  assert.equal(collectUnsavedModelTicks(after).size, 3);
  assert.equal(applyUnsavedModelTicks(after, new Map()), 0);
  // A row locked by the re-render takes none.
  const locked = [box({ 'data-variant-id': 'gpt-9' }, { checked: true, disabled: true })];
  assert.equal(applyUnsavedModelTicks(locked, ticks), 0);
  assert.equal(locked[0].checked, true);
});

test('the OpenAI tab lists its models as checkboxes, none locked on', () => {
  // A relay of before may still name a default model: it is not locked on.
  const rows = buildOpenAIModelRows(
    { defaultModel: 'gpt-9-mini', availableModels: ['gpt-9-mini', 'gpt-9-pro', 'gpt-9-nano'], enabledModels: ['gpt-9-pro'] },
    (id) => id.toUpperCase(),
  );
  assert.deepEqual(rows.map((row) => [row.openaiModelId, row.label, row.selectable, row.enabled, row.provider]), [
    ['gpt-9-mini', 'GPT-9-MINI', true, false, 'openai-byok'],
    ['gpt-9-pro', 'GPT-9-PRO', true, true, 'openai-byok'],
    ['gpt-9-nano', 'GPT-9-NANO', true, false, 'openai-byok'],
  ]);
  const inputs = [...fragment(rows.map((row) => renderModelVariantCheckboxHtml(row, new Set())).join('')).querySelectorAll('input')];
  assert.deepEqual(inputs.map((input) => [input.getAttribute('data-openai-model'), input.checked, input.disabled]), [
    ['gpt-9-mini', false, false],
    ['gpt-9-pro', true, false],
    ['gpt-9-nano', false, false],
  ]);
  assert.ok(inputs.every((input) => input.classList.contains('model-variant-checkbox') && input.type === 'checkbox'));
  assert.deepEqual(inputs.map((input) => input.getAttribute('data-selectable')), ['1', '1', '1']);
  // And Save reads them back: the ticked ones, every shown one.
  assert.deepEqual(modelCheckboxSelection(inputs, 'data-openai-model'), {
    enabled: ['gpt-9-pro'],
    shown: ['gpt-9-mini', 'gpt-9-pro', 'gpt-9-nano'],
  });
  assert.deepEqual(buildOpenAIModelRows(null), []);
});

test('a Copilot row reads the selection; a provider row its own flag and attribute', () => {
  const copilot = fragment(renderModelVariantCheckboxHtml({ variantId: 'gpt-9', baseModelId: 'gpt-9' }, new Set(['gpt-9']))).querySelector('input');
  assert.equal(copilot.checked, true);
  assert.equal(copilot.getAttribute('data-variant-id'), 'gpt-9');
  assert.equal(modelRowSdkModelId({ variantId: 'gpt-9' }), '');
  const managed = fragment(renderModelVariantCheckboxHtml({ variantId: 'gpt-9', selectable: false }, new Set(['gpt-9']))).querySelector('input');
  assert.equal(managed.checked, false, 'a row managed in settings is never ticked');
  assert.equal(managed.disabled, true);
  const cursor = { variantId: 'composer-3--provider-cursor', cursorModelId: 'composer-"3"', enabled: true };
  const input = fragment(renderModelVariantCheckboxHtml(cursor, new Set())).querySelector('input');
  assert.equal(input.getAttribute('data-cursor-model'), 'composer-"3"', 'escaped in the attribute');
  assert.equal(input.checked, true);
  assert.equal(modelRowSdkModelId(cursor), 'composer-"3"');
});

test('one toast per models_updated that found models; none without, or on a shared view', () => {
  const payload = { unseenNewModelCount: 2, newModels: [{ provider: 'cursor', tab: 'cursor', label: 'Cursor', ids: ['a', 'b'], on: true }] };
  assert.deepEqual(newModelsToastFor(payload), { text: toastOn(2, 'Cursor'), tab: 'cursor' });
  assert.equal(newModelsToastFor(payload, { sharedView: true }), null);
  for (const none of [undefined, null, {}, { unseenNewModelCount: 3 }, { newModels: [] }, { newModels: [{ provider: 'grok', ids: [] }] }]) {
    assert.equal(newModelsToastFor(none), null, JSON.stringify(none));
  }
  // The socket handler shows what each event answers: two events, two toasts.
  const toasts = [];
  const onModelsUpdated = (event) => {
    const toast = newModelsToastFor(event, { sharedView: false });
    if (toast) toasts.push(toast.text);
  };
  onModelsUpdated(payload);
  onModelsUpdated({ newModels: [] });
  onModelsUpdated({ unseenNewModelCount: 0 });
  onModelsUpdated({ newModels: [{ provider: 'github', ids: ['gpt-9-nova'], on: false }] });
  assert.deepEqual(toasts, [toastOn(2, 'Cursor'), toastOff(1, 'Copilot')]);
});

// The modal itself lives in bootstrap.js, which cannot load outside the page:
// its wiring is checked in the source.
const bootstrapSource = await readFile(fileURLToPath(new URL('./bootstrap.js', import.meta.url)), 'utf8');

test('Select Models builds the OpenAI rows and checkboxes with the tested helpers', () => {
  assert.match(bootstrapSource, /grouped\.set\('openai-byok', buildOpenAIModelRows\(openaiCatalog, humanizeModelLabel\)\);/);
  assert.match(bootstrapSource, /\$\{renderModelVariantCheckboxHtml\(row, selected\)\}/);
  // No provider row is locked on as a default model; the fallback line names none.
  assert.doesNotMatch(bootstrapSource, /isDefaultModel|catalog\.defaultModel|Models\.defaultModel/);
  assert.match(bootstrapSource, /renderModelFallbackWarningHtml\(\s*modelTabFellBack\(modelVariantCatalogState, modelVariantCatalogProviderTab\),\s*\)/);
});

test('Save leaves the OpenAI rows out of Copilot\'s and sends what each tab showed', () => {
  assert.match(bootstrapSource, /:not\(\[data-claude-api-model\]\):not\(\[data-openai-model\]\)\$\{NEW_PROVIDER_MODEL_TABS\.map\(\(entry\) => `:not\(\[\$\{entry\.attribute\}\]\)`\)\.join\(''\)\}`\)\)/);
  // Read from the rendered rows, never the catalog state.
  assert.match(bootstrapSource, /const inputs = Array\.from\(body\.querySelectorAll\(`\.model-variant-checkbox\[\$\{attribute\}\]`\)\);\n\s*return \{ inputs, \.\.\.modelCheckboxSelection\(inputs, attribute\) \};/);
  assert.match(bootstrapSource, /modelCheckboxSelection\(renderedVariantCheckboxes, 'data-variant-id'\)/);
  assert.match(bootstrapSource, /shownVariantIds: hasVariantRows \? shownVariantIds : undefined,/);
  // The OpenAI save names no model.
  assert.match(bootstrapSource, /updateOpenAISettings\(\{\s*enabledModels: openaiSelection\.enabled,\s*shownModels: openaiSelection\.shown,\s*autoEnableNew: autoEnableNewFor\('openai'\),\s*\}\)/);
});

test('Save sends the rendered tab\'s switch, and opening the modal or its Refresh marks the models seen', () => {
  for (const [call, selection, tab] of [
    ['updateClaudeSettings', 'claudeSelection', 'anthropic'],
    ['updateCursorSettings', 'cursorSelection', 'cursor'],
    ['updateGrokSettings', 'grokSelection', 'grok'],
    ['updateDeepSeekSettings', 'deepseekSelection', 'deepseek'],
    ['updateClaudeApiSettings', 'claudeApiSelection', 'claude-api'],
  ]) {
    assert.match(
      bootstrapSource,
      new RegExp(`${call}\\(\\{\\s*enabledModels: ${selection}\\.enabled,\\s*shownModels: ${selection}\\.shown,\\s*autoEnableNew: autoEnableNewFor\\('${tab}'\\)`),
      call,
    );
  }
  assert.match(bootstrapSource, /saveEnabledModelVariants\(hasVariantRows \? selectedVariantIds : null, \{\s*autoEnableNew: copilotAutoEnableNew,/);
  const open = bootstrapSource.slice(bootstrapSource.indexOf('async function openSelectModelsModal('));
  const firstRender = open.indexOf('renderModelVariantCatalogBody();');
  assert.ok(firstRender > 0 && open.indexOf('markSelectModelsSeen();') > firstRender, 'seen after the first render');
  // The in-modal Refresh renders first (the render holds its unseen ids with
  // the tags already shown), then marks them seen.
  const render = bootstrapSource.slice(bootstrapSource.indexOf('function renderModelVariantCatalogBody('));
  const refresh = render.slice(render.indexOf('refresh: async () => {'));
  const handler = refresh.slice(0, refresh.indexOf("kind: 'select-models'"));
  const refreshRender = handler.indexOf('renderModelVariantCatalogBody();');
  assert.ok(refreshRender > 0 && handler.indexOf('markSelectModelsSeen();') > refreshRender, 'seen after the refresh render');
  assert.ok(render.indexOf('mergeUnseenByTab(selectModelsHeldUnseen, modelVariantCatalogState)') < render.indexOf('refresh: async () => {'));
});

test('the models_updated handler takes its toast from newModelsToastFor, once per event', async () => {
  const socketSource = await readFile(fileURLToPath(new URL('./socket-handlers.js', import.meta.url)), 'utf8');
  const handler = socketSource.slice(socketSource.indexOf("socket.on('models_updated'"));
  const body = handler.slice(0, handler.indexOf('\n  });\n'));
  assert.match(body, /const toast = newModelsToastFor\(payload, \{ sharedView: IS_SHARED_VIEW \}\);\n\s*if \(toast\) \{/);
  assert.equal(body.match(/showTransientRelayNotice\(/g)?.length, 1);
});

test('a models_updated re-renders an open modal only when what it shows changed, keeping unsaved ticks', () => {
  const reconcile = bootstrapSource.slice(bootstrapSource.indexOf('async function reconcileOpenModelVariantModal('));
  const body = reconcile.slice(0, reconcile.indexOf('\n}\n'));
  assert.match(body, /if \(modelSelectionSignature\(modelVariantCatalogState\) === selectModelsRenderedSignature\) return;/);
  const render = body.indexOf('renderModelVariantCatalogBody();');
  assert.ok(body.indexOf('collectUnsavedModelTicks(') > 0 && body.indexOf('collectUnsavedModelTicks(') < render);
  assert.ok(body.indexOf('applyUnsavedModelTicks(') > render);
  // The signature of each render is what the next update compares with.
  assert.match(bootstrapSource, /selectModelsRenderedSignature = modelSelectionSignature\(modelVariantCatalogState\);\n\s*renderSummaryModalContent\(\{\n\s*title: `🤗 \$\{t\('app\.selectModels\.title', /);
});

test('the 0.9.49 providers\' tabs: blocks read defensively, rows of their own, checkboxes with their own attribute', async () => {
  const { NEW_PROVIDER_MODEL_TABS, normalizeNewProviderModelBlock, buildNewProviderModelRows, modelTabLabel } = await import('./model-refresh-ui.mjs');
  assert.deepEqual(NEW_PROVIDER_MODEL_TABS.map((entry) => entry.tab), ['gemini-plan', 'gemini', 'openai-api', 'openai-codex', 'codex-plan']);
  assert.deepEqual(NEW_PROVIDER_MODEL_TABS.map((entry) => modelTabLabel(entry.tab)), [GEMINI_PLAN_LABEL, 'Gemini API', OPENAI_API_CLAUDE_LABEL, OPENAI_API_CODEX_LABEL, 'Codex']);
  assert.equal(normalizeNewProviderModelBlock(null), null, 'off: no block, the tab is disabled');
  const block = normalizeNewProviderModelBlock({ availableModels: ['m-a', ' m-b ', ''], enabledModels: ['m-b'], modelNames: { 'm-a': 'Model A', 'm-b': '' } });
  assert.deepEqual(block, { availableModels: ['m-a', 'm-b'], enabledModels: ['m-b'], modelNames: { 'm-a': 'Model A' }, autoEnableNew: null, unseen: [], fallback: false });
  // No switch: modelTabAutoEnableNew answers null, so no switch row.
  assert.equal(modelTabAutoEnableNew({ geminiApiModels: block }, 'gemini'), null);
  const entry = NEW_PROVIDER_MODEL_TABS.find((candidate) => candidate.tab === 'gemini');
  const rows = buildNewProviderModelRows(entry, block);
  assert.deepEqual(rows.map((row) => [row.variantId, row.provider, row.label, row.enabled, row.geminiApiModelId]), [
    ['m-a--provider-gemini', 'gemini', 'Model A', false, 'm-a'],
    ['m-b--provider-gemini', 'gemini', 'm-b', true, 'm-b'],
  ]);
  assert.equal(modelRowSdkModelId(rows[1]), 'm-b');
  const html = renderModelVariantCheckboxHtml(rows[1], new Set());
  assert.match(html, /data-gemini-api-model="m-b"/);
  assert.match(html, / checked /);
  // An unseen id would still be tagged "New" in that tab.
  assert.equal(mergeUnseenByTab(new Map(), { geminiApiModels: { ...block, unseen: ['M-A'] } }).get('gemini').has('m-a'), true);
  // An open modal re-renders when such a block changes.
  assert.notEqual(modelSelectionSignature({ openaiCodexModels: block }), modelSelectionSignature({ openaiCodexModels: { ...block, enabledModels: [] } }));
});

test('Select Models wires the four tabs: rows, tab buttons, Save through each provider\'s own route', () => {
  assert.match(bootstrapSource, /for \(const entry of NEW_PROVIDER_MODEL_TABS\) \{\n\s*const block = modelVariantCatalogState\[entry\.block\];\n\s*if \(block\?\.availableModels\?\.length\) grouped\.set\(entry\.tab, buildNewProviderModelRows\(entry, block\)\);/);
  assert.match(bootstrapSource, /if \(NEW_PROVIDER_TAB_IDS\.includes\(activeTab\) \|\| NEW_PROVIDER_TAB_IDS\.includes\(entryProvider\)\) return entryProvider === activeTab;/);
  assert.match(bootstrapSource, /\.\.\.Object\.fromEntries\(NEW_PROVIDER_MODEL_TABS\.map\(\(entry\) => \[entry\.tab, providerOrder\.some/);
  assert.match(bootstrapSource, /\$\{renderModelProviderTabsHtml\(tabHas, modelVariantCatalogProviderTab\)\}/);
  assert.match(bootstrapSource, /'gemini-plan': \(ids\) => updateGeminiPlanSettings\(\{ enabledModels: ids \}\),/);
  assert.match(bootstrapSource, /gemini: \(ids\) => updateGeminiApiSettings\(\{ enabledModels: ids \}\),/);
  assert.match(bootstrapSource, /'openai-api': \(ids\) => updateOpenAIApiSettings\(\{ enabledModels: ids \}\),/);
  assert.match(bootstrapSource, /'openai-codex': \(ids\) => updateOpenAICodexEnabledModels\(ids\),/);
  assert.match(bootstrapSource, /'codex-plan': \(ids\) => updateCodexPlanSettings\(\{ enabledModels: ids \}\),/);
});

test('Select Models\' provider tabs go A to Z by caption; a tab without models is greyed out', async () => {
  const { modelProviderTabs, renderModelProviderTabsHtml } = await import('./model-refresh-ui.mjs');
  const { sortTabsByLabel } = await import('./tab-strip-fade.mjs');
  const tabs = modelProviderTabs();
  assert.deepEqual(tabs, sortTabsByLabel(tabs));
  assert.deepEqual(tabs.map((entry) => entry.label), [
    GEMINI_PLAN_LABEL, 'Claude API', 'Claude SDK', 'Codex', 'Copilot', 'Cursor SDK', 'DeepSeek', 'Gemini API', 'Grok',
    'OpenAI', OPENAI_API_CLAUDE_LABEL, OPENAI_API_CODEX_LABEL,
  ]);
  const html = renderModelProviderTabsHtml({ grok: true, 'openai-codex': true }, 'grok');
  const buttons = [...html.matchAll(/<button [^>]*data-model-provider-tab="([^"]+)"([^>]*)>([^<]*)</g)];
  assert.deepEqual(buttons.map((match) => match[1]), tabs.map((entry) => entry.tab));
  assert.deepEqual(buttons.filter((match) => !/disabled/.test(match[2])).map((match) => match[1]), ['grok', 'openai-codex']);
  assert.match(html, /class="summary-btn model-provider-tab active" data-model-provider-tab="grok" >Grok</);
  // With Copilot's tab empty, the open tab falls back to the first one with models in that order.
  assert.match(bootstrapSource, /if \(modelVariantCatalogProviderTab === 'copilot' && !hasCopilotTab\) modelVariantCatalogProviderTab = modelProviderTabs\(\)\.find\(\(\{ tab \}\) => tabHas\[tab\]\)\?\.tab \|\| 'copilot';/);
});

test('buildSelectionModelRows: one row per offered model, on when turned on, its id in the named field', async () => {
  const { buildSelectionModelRows } = await import('./model-refresh-ui.mjs');
  const rows = buildSelectionModelRows('cursor', 'cursorModelId', { availableModels: ['a-1', 'b-2'], enabledModels: ['b-2'] }, (id) => id.toUpperCase());
  assert.deepEqual(rows, [
    { variantId: 'a-1--provider-cursor', baseModelId: 'a-1', provider: 'cursor', label: 'A-1', releaseStatus: null, reasoningEffort: null, selectable: true, enabled: false, cursorModelId: 'a-1', sortOrder: 0 },
    { variantId: 'b-2--provider-cursor', baseModelId: 'b-2', provider: 'cursor', label: 'B-2', releaseStatus: null, reasoningEffort: null, selectable: true, enabled: true, cursorModelId: 'b-2', sortOrder: 1 },
  ]);
  assert.deepEqual(buildSelectionModelRows('grok', 'grokModelId', null), []);
  assert.match(bootstrapSource, /grouped\.set\('claude-api', buildSelectionModelRows\('claude-api', 'claudeApiModelId', claudeApiCatalog, \(id\) => claudeApiLabels\.get\(id\) \|\| id\)\);/);
});

test('modelDiscoveryFailureNotices: one notice per failed refresh, the 0.9.49 providers included; skipped and ok ones none', async () => {
  const { modelDiscoveryFailureNotices } = await import('./model-refresh-ui.mjs');
  assert.deepEqual(modelDiscoveryFailureNotices({
    openAIModelDiscovery: { ok: false, error: 'HTTP 500' },
    claudeModelDiscovery: { ok: false, skipped: true },
    cursorModelDiscovery: { ok: true },
    geminiPlanModelDiscovery: { ok: false, error: 'agy did not start' },
    geminiApiModelDiscovery: { ok: false, error: null },
    openaiApiModelDiscovery: { ok: false, error: 'HTTP 401' },
  }), [
    tEn('newChat.models.openaiDiscoveryFailed', { error: 'HTTP 500' }),
    discoveryFailed(GEMINI_PLAN_LABEL, 'agy did not start'),
    discoveryFailed('Gemini API', tEn('common.error.unknown')),
    discoveryFailed('OpenAI API', 'HTTP 401'),
  ]);
  assert.deepEqual(modelDiscoveryFailureNotices(null), []);
  assert.deepEqual(modelDiscoveryFailureNotices({ claudeApiModelDiscovery: { ok: false, error: 'x' } }), [discoveryFailed('Claude API', 'x')]);
  assert.match(bootstrapSource, /for \(const notice of modelDiscoveryFailureNotices\(payload\)\) showTransientRelayNotice\(notice, 8000\);/);
});

test('in de and es the picker\'s Antigravity tab reads the Usage label of the glossary', async (t) => {
  t.after(() => setActiveLocale('en'));
  for (const locale of ['de', 'es']) {
    const catalog = JSON.parse(await readFile(fileURLToPath(new URL(`./i18n/dist/${locale}.json`, import.meta.url)), 'utf8'));
    setActiveLocale(locale, catalog);
    // The tab labels are read when the module loads: a fresh copy per locale.
    const { modelTabLabel } = await import(`./model-refresh-ui.mjs?locale=${locale}`);
    assert.equal(modelTabLabel('gemini-plan'), catalog['planUsage.tokens.provider.geminiPlan'], locale);
  }
});
