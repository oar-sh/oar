import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { setActiveLocale } from './i18n-core.mjs';
import { tEn } from './i18n-test-helper.mjs';

// The panel module reads the page's config through store.js on load.
const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const { deepseekUsageImportSummaryText } = await import('./deepseek-settings-ui.js');

test('the import answer lists three models through common.sep.list before "and", as RC3 wrote them', (t) => {
  const summary = { rows: 3, days: ['2026-10-01'], models: ['model-a', 'model-b', 'model-c'] };
  const list = (a, b) => tEn('common.sep.list', { a, b });
  const models = tEn('providers.deepseek.listAnd', { list: list('model-a', 'model-b'), last: 'model-c' });
  assert.equal(models, 'model-a, model-b and model-c');
  // The answer goes on with what the saved key says; only its first sentence is the list.
  const first = (text) => text.slice(0, text.indexOf('.') + 1);
  assert.equal(first(deepseekUsageImportSummaryText(summary)), tEn('providers.deepseek.importedSpanModels', { count: 3, span: '2026-10-01', models }));
  // One or two models need no list separator.
  assert.equal(
    first(deepseekUsageImportSummaryText({ ...summary, models: ['model-a', 'model-b'] })),
    tEn('providers.deepseek.importedSpanModels', { count: 3, span: '2026-10-01', models: tEn('providers.deepseek.listAnd', { list: 'model-a', last: 'model-b' }) }),
  );
  t.after(() => setActiveLocale('en'));
  setActiveLocale('ja', { 'common.sep.list': '{a}、{b}', 'providers.deepseek.listAnd': '{list}、{last}' });
  assert.ok(deepseekUsageImportSummaryText(summary).includes('model-a、model-b、model-c'));
});
