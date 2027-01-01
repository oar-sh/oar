import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';

// Renders against the real index.html so the ids and the panel's place stay honest.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.MutationObserver = dom.window.MutationObserver;
// jsdom lays nothing out: a node counts as rendered unless it, or a parent, is hidden.
dom.window.Element.prototype.getClientRects = function getClientRects() {
  for (let node = this; node; node = node.parentElement) {
    if (node.hidden) return [];
  }
  return [{}];
};

const ui = await import('./composer-settings-ui.js');

const el = (id) => document.getElementById(id);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
let contextOpened = 0;
let contextOptions = [];
let toolsOff = 0;
let shared = false;

function setOptions(id, options, value) {
  const select = el(id);
  select.replaceChildren(...options.map(([optionValue, label]) => {
    const option = document.createElement('option');
    option.value = optionValue;
    option.textContent = label;
    return option;
  }));
  select.value = value;
  select.disabled = false;
}

function fillComposer() {
  setOptions('mode-select', [['agent', 'Agent'], ['autopilot', 'Autopilot']], 'autopilot');
  setOptions('model-select', [['claude-opus-5-5', 'Opus 5.5'], ['claude-sonnet-5', 'Sonnet 5']], 'claude-opus-5-5');
  setOptions('reasoning-effort-select', [['medium', 'medium'], ['high', 'high']], 'high');
  setOptions('context-tier-select', [['default', '200K'], ['long_context', '1M']], 'default');
  el('model-lock-note').hidden = true;
  el('model-lock-note').textContent = '';
  el('claude-billing-toggle').hidden = true;
  delete el('claude-billing-toggle').dataset.billing;
  document.body.classList.remove('claude-cloud-conversation', 'shared-reader-mode');
}

const label = () => el('composer-settings-label').textContent;
const panel = () => el('composer-settings');

test.before(() => {
  fillComposer();
  ui.initComposerSettings({
    isSharedReaderMode: () => shared,
    showContext: (options) => { contextOpened += 1; contextOptions.push(options); },
    readToolsOff: () => toolsOff,
  });
});

test.beforeEach(async () => {
  ui.closeComposerSettings();
  shared = false;
  toolsOff = 0;
  fillComposer();
  ui.syncComposerSettings();
  await flush();
});

test('the selects sit in the panel, inside the composer area, with their ids', () => {
  for (const id of ['mode-select', 'model-select', 'reasoning-effort-select', 'context-tier-select', 'claude-billing-toggle', 'model-lock-note']) {
    assert.ok(panel().contains(el(id)), `${id} is in the panel`);
  }
  assert.ok(el('input-area').contains(panel()));
  assert.equal(document.querySelectorAll('#mode-select').length, 1);
  assert.equal(panel().hidden, true);
});

test('the label reads the shown option texts', () => {
  assert.equal(label(), 'Opus 5.5 · high · Auto');
  const parts = [...el('composer-settings-label').querySelectorAll('.composer-settings-part')];
  assert.deepEqual(parts.map((part) => part.dataset.field), ['model', 'effort', 'mode']);
});

test('the label follows a change, an option rebuild and the lock note', async () => {
  el('context-tier-select').value = 'long_context';
  el('context-tier-select').dispatchEvent(new window.Event('change', { bubbles: true }));
  await flush();
  assert.equal(label(), 'Opus 5.5 · high · Auto · 1M');

  setOptions('reasoning-effort-select', [['', 'Unavailable']], '');
  await flush();
  assert.equal(label(), 'Opus 5.5 · Auto · 1M');

  el('model-lock-note').textContent = '🔒 Session locked to Claude SDK models.';
  el('model-lock-note').hidden = false;
  await flush();
  assert.equal(label(), '🔒 Opus 5.5 · Auto · 1M');
});

test('a cloud chat shows only the model', async () => {
  document.body.classList.add('claude-cloud-conversation');
  await flush();
  assert.equal(label(), 'Opus 5.5');
});

test('the context-window field is named Image size for an image model', async () => {
  const expectFields = (size, quality) => {
    assert.equal(el('context-tier-label').textContent, tEn(size ? 'composer.settings.imageSize' : 'composer.settings.contextWindow'));
    assert.equal(el('reasoning-effort-label').textContent, tEn(quality ? 'composer.settings.quality' : 'composer.settings.effort'));
  };
  // The image chat's size options (image-composer-ui.js), whatever the titles say.
  el('context-tier-select').dataset.imageOptions = '[]';
  await flush();
  expectFields(true, true);
  delete el('context-tier-select').dataset.imageOptions;
  await flush();
  expectFields(false, false);
  // bootstrap.js's English Quality title still counts; the size select's
  // title does not (its data-image-options alone names the image size).
  el('context-tier-select').title = tEn('images.composer.sizeTitle');
  el('reasoning-effort-select').title = tEn('app.model.quality');
  await flush();
  expectFields(false, true);
  el('context-tier-select').title = tEn('common.label.contextWindow');
  el('reasoning-effort-select').title = tEn('common.label.reasoningEffort');
  await flush();
  expectFields(false, false);
});

test('the ⚙ opens and closes the panel and keeps aria-expanded in step', () => {
  el('composer-settings-btn').click();
  assert.equal(panel().hidden, false);
  assert.equal(el('composer-settings-btn').getAttribute('aria-expanded'), 'true');
  assert.equal(document.activeElement, el('mode-select'), 'desktop focuses the first field');
  el('composer-settings-btn').click();
  assert.equal(panel().hidden, true);
  assert.equal(el('composer-settings-btn').getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, el('composer-settings-btn'));
});

test('a tap on a part of the label opens the panel at that field', () => {
  el('composer-settings-label').querySelector('[data-field="effort"]').click();
  assert.equal(panel().hidden, false);
  assert.equal(document.activeElement, el('reasoning-effort-select'));
  el('composer-settings-label').querySelector('[data-field="model"]').click();
  assert.equal(panel().hidden, false, 'a second tap keeps it open');
  assert.equal(document.activeElement, el('model-select'));
});

test('Escape and a press outside close the panel; a press inside does not', () => {
  ui.openComposerSettings();
  el('model-select').dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  assert.equal(panel().hidden, false);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(panel().hidden, true);
  assert.equal(document.activeElement, el('composer-settings-btn'));

  ui.openComposerSettings();
  el('messages').dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  assert.equal(panel().hidden, true);
});

test('Context usage closes the panel and opens the context view', () => {
  const before = contextOpened;
  ui.openComposerSettings();
  el('composer-settings-context-btn').click();
  assert.equal(panel().hidden, true);
  assert.equal(contextOpened, before + 1);
});

const billingWord = () => el('composer-settings-label').querySelector('[data-field="billing"]');

test('the billing word follows the toggle and opens the panel at Billing', async () => {
  assert.equal(el('composer-billing-pill'), null, 'no pill any more');
  assert.equal(billingWord(), null);
  const toggle = el('claude-billing-toggle');
  const option = document.createElement('button');
  option.className = 'claude-billing-option';
  option.dataset.billing = 'claude';
  option.setAttribute('aria-pressed', 'true');
  toggle.replaceChildren(option);
  toggle.dataset.billing = 'claude';
  toggle.hidden = false;
  await flush();
  assert.equal(label(), 'Opus 5.5 · high · Auto · Code');
  assert.equal(billingWord().dataset.billing, 'claude');
  assert.equal(billingWord().title, tEn('composer.billing.codeTitle'));
  assert.equal(el('composer-settings-label').title, tEn('composer.settings.titleWith', { settings: 'Opus 5.5 · high · Auto · Code' }));

  toggle.dataset.billing = 'claude-api';
  await flush();
  assert.equal(label(), 'Opus 5.5 · high · Auto · API');
  assert.equal(billingWord().dataset.billing, 'claude-api');
  assert.equal(billingWord().title, tEn('composer.billing.apiTitle'));

  billingWord().click();
  assert.equal(panel().hidden, false);
  assert.equal(document.activeElement, option);

  toggle.hidden = true;
  await flush();
  assert.equal(billingWord(), null);
  assert.equal(label(), 'Opus 5.5 · high · Auto');
});

test('the label holds the model line and the rest line, one separator between', async () => {
  el('claude-billing-toggle').dataset.billing = 'claude';
  el('claude-billing-toggle').hidden = false;
  await flush();
  const inner = el('composer-settings-label').querySelector('.composer-settings-label-inner');
  const kids = [...inner.children].map((node) => node.className);
  assert.deepEqual(kids, [
    'composer-settings-line composer-settings-line-model',
    'composer-settings-sep composer-settings-sep-lines',
    'composer-settings-line composer-settings-line-rest',
  ]);
  assert.equal(inner.querySelector('.composer-settings-line-model').textContent, 'Opus 5.5');
  assert.equal(inner.querySelector('.composer-settings-line-rest').textContent, 'high · Auto · Code');
  // A cloud chat has the model alone: no rest line, no separator.
  document.body.classList.add('claude-cloud-conversation');
  el('claude-billing-toggle').hidden = true;
  await flush();
  assert.equal(el('composer-settings-label').querySelector('.composer-settings-sep-lines'), null);
  assert.equal(el('composer-settings-label').querySelector('.composer-settings-line-rest'), null);
});

test('a tight label stacks its two lines (container query), a wide one keeps one line', () => {
  const css = indexHtml.replace(/\s+/g, ' ');
  assert.match(css, /#composer-settings-label \{[^}]*container: composer-label \/ inline-size;/);
  const query = css.match(/@container composer-label \(max-width: [\d.]+em\) \{(.*?\}) \}/)?.[1] || '';
  assert.match(query, /\.composer-settings-label-inner \{[^}]*flex-direction: column;/);
  assert.match(query, /\.composer-settings-line-rest \{ font-size: 0\.82em; \}/);
  assert.match(query, /\.composer-settings-sep-lines \{ display: none; \}/);
  // A phone stacks them whatever the label's width (300-340 px is wider than 24em).
  assert.match(css, /#composer-settings-label \{ container-type: normal; \} \.composer-settings-label-inner \{[^}]*flex-direction: column;/);
  assert.match(css, /\.composer-settings-part\[data-billing="claude"\] \{ color: var\(--provider-claude\); \}/);
  assert.match(css, /\.composer-settings-part\[data-billing="claude-api"\] \{ color: var\(--provider-claude-api\); \}/);
  assert.doesNotMatch(css, /composer-billing-pill/);
});

test('a shared reader gets no panel and no billing word', async () => {
  shared = true;
  document.body.classList.add('shared-reader-mode');
  el('claude-billing-toggle').dataset.billing = 'claude';
  el('claude-billing-toggle').hidden = false;
  await flush();
  assert.equal(billingWord(), null);
  ui.openComposerSettings();
  assert.equal(panel().hidden, true);
});

test('in typing mode ✕ hands the focus to the message box, not the folded-away ⚙', () => {
  document.body.classList.add('phone-typing');
  try {
    ui.openComposerSettings();
    el('composer-settings-close').click();
    assert.equal(panel().hidden, true);
    assert.equal(document.activeElement, el('msg-input'));
  } finally {
    document.body.classList.remove('phone-typing');
  }
});

test('the popover is no wider than the room right of where it starts', () => {
  const box = panel();
  const realRect = box.getBoundingClientRect;
  const realWidth = Object.getOwnPropertyDescriptor(document.documentElement, 'clientWidth');
  Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, get: () => 844 });
  // Zoomed: the label row starts at 379 and the CSS width says 510.
  box.getBoundingClientRect = () => ({ left: 379, right: 889, width: 510, top: 0, bottom: 300, height: 300 });
  try {
    ui.openComposerSettings();
    assert.equal(box.style.maxWidth, `${844 - 379 - 8}px`);
    ui.closeComposerSettings();
    // With room enough, no cap.
    box.getBoundingClientRect = () => ({ left: 20, right: 360, width: 340, top: 0, bottom: 300, height: 300 });
    ui.openComposerSettings();
    assert.equal(box.style.maxWidth, '');
  } finally {
    box.getBoundingClientRect = realRect;
    if (realWidth) Object.defineProperty(document.documentElement, 'clientWidth', realWidth);
    else delete document.documentElement.clientWidth;
  }
});

test('a session with tools off shows "🧰 N off"; a tap on it opens the 🧠 modal on Tools, not the panel', async () => {
  assert.doesNotMatch(label(), /🧰/, 'nothing off: no count');
  toolsOff = 2;
  ui.syncComposerSettings();
  assert.match(label(), /· 🧰 2 off$/);
  const part = el('composer-settings-label').querySelector('[data-field="tools"]');
  assert.equal(part.title, tEn('tasks.tools.composerOffTitle', { count: 2 }));
  const before = contextOpened;
  part.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(contextOpened, before + 1);
  assert.deepEqual(contextOptions.at(-1), { tab: 'tools' });
  assert.equal(ui.isComposerSettingsOpen(), false);
});
