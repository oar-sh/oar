import test from 'node:test';
import assert from 'node:assert/strict';
import { tEn } from './i18n-test-helper.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// Settings → Providers → Qwen Image (provider `qwen`): the card lives in
// index.html's own Qwen Image tab, so this runs against the real file.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const nativeSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (...args) => {
  const timer = nativeSetTimeout(...args);
  timer?.unref?.();
  return timer;
};

// Obviously fake.
const TEST_KEY = 'fake-qwen-key-ui-test-0000000000';
const WORKSPACE = 'ws-example0001';
const D2_SENTENCE = tEn('settingsPickers.qwen.frankfurtNote');

// The relay's own region and scope names (shared/qwen-image.mjs): data.
const REGIONS = [
  { id: 'ap-southeast-1', label: 'Singapore', scopes: ['international', 'global'] }, // i18n-ignore: the relay's payload
  { id: 'us-east-1', label: 'US (Virginia)', scopes: ['global'] }, // i18n-ignore: the relay's payload
  { id: 'cn-beijing', label: 'China (Beijing)', scopes: ['china'] }, // i18n-ignore: the relay's payload
  { id: 'cn-hongkong', label: 'Hong Kong (China)', scopes: ['global'] }, // i18n-ignore: the relay's payload
  { id: 'eu-central-1', label: 'Germany (Frankfurt)', scopes: ['global'] }, // i18n-ignore: the relay's payload
  { id: 'ap-northeast-1', label: 'Japan (Tokyo)', scopes: ['global'] }, // i18n-ignore: the relay's payload
];

// What GET /api/settings/qwen answers (qwen-settings-routes.mjs).
const SETTINGS = Object.freeze({
  provider: 'qwen',
  label: 'Qwen Image',
  configured: true,
  keyStatus: 'configured',
  ready: true,
  enabled: false,
  workspaceId: WORKSPACE,
  region: 'ap-southeast-1',
  scope: 'international',
  host: `https://${WORKSPACE}.ap-southeast-1.maas.aliyuncs.com`,
  regions: REGIONS,
  scopes: [{ id: 'international', label: 'International' }, { id: 'global', label: 'Global' }, { id: 'china', label: 'China Elastic Zone' }], // i18n-ignore: the relay's payload
  defaultRegion: 'ap-southeast-1',
  defaultScope: 'international',
  frankfurtNote: D2_SENTENCE,
});

const requests = [];
const okPost = async (_url, body) => ({ ok: true, ...SETTINGS, ...body, apiKey: undefined, configured: body?.remove ? false : true });
let getResponder = async () => SETTINGS;
let postResponder = okPost;
globalThis.fetch = async (url, opts = {}) => {
  const method = String(opts.method || 'GET');
  const body = opts.body ? JSON.parse(opts.body) : null;
  requests.push({ url: String(url), method, body });
  const answer = method === 'POST' ? await postResponder(String(url), body) : await getResponder(String(url));
  const status = answer && typeof answer.status === 'number' ? answer.status : 200;
  const payload = answer && typeof answer.status === 'number' ? answer.body : answer;
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
};
const alerts = [];
globalThis.alert = (text) => alerts.push(String(text));
window.alert = globalThis.alert;
let confirmAnswer = true;
globalThis.confirm = () => confirmAnswer;

const ui = await import('./qwen-image-settings-ui.js');
const costUi = await import('./openai-image-cost-ui.js');

const el = (id) => document.getElementById(id);

// GET /api/image-usage: none unless a test names one.
const noUsage = { status: 404, body: { error: 'not found' } };
const settingsOrUsage = (usage = noUsage) => async (url) => (url.startsWith('/api/image-usage') ? usage : SETTINGS_WITH_CAP);
const SETTINGS_WITH_CAP = Object.freeze({ ...SETTINGS, imageDailyCapUsd: 5, imagesAllowedToday: false, imagesAllowedAt: null });

function reset() {
  ui.__resetQwenImageSettingsUiForTests();
  costUi.__resetOpenAIImageCostUiForTests();
  requests.length = 0;
  alerts.length = 0;
  confirmAnswer = true;
  getResponder = settingsOrUsage();
  postResponder = okPost;
}

test('the card is the Qwen Image provider tab, with the key, workspace, region, scope, switch and Test key', () => {
  const tab = document.querySelector('[data-settings-provider-tab="qwen"]');
  assert.ok(tab);
  assert.equal(tab.textContent.trim(), 'Qwen Image');
  const section = el('qwen-image-section');
  assert.ok(section.closest('#settings-provider-panel-qwen'));
  for (const id of ['qwen-image-key-input', 'qwen-image-workspace-input', 'qwen-image-region-select', 'qwen-image-scope-select', 'qwen-image-enabled-toggle', 'qwen-image-save-btn', 'qwen-image-test-btn', 'qwen-image-remove-btn']) {
    assert.ok(el(id), id);
  }
  assert.equal(el('qwen-image-key-input').type, 'password');
});

test('the card shows the D2 sentence, in the page and after a load', async () => {
  assert.equal(el('qwen-image-frankfurt-note').textContent.trim(), D2_SENTENCE);
  reset();
  await ui.syncQwenImageSettingsInputs();
  assert.equal(el('qwen-image-frankfurt-note').textContent, D2_SENTENCE);
  assert.equal(ui.QWEN_FRANKFURT_NOTE, D2_SENTENCE);
});

test('a saved key is only reported, never shown back; the region and scope come from the relay', async () => {
  reset();
  await ui.syncQwenImageSettingsInputs();
  // The settings, and today's spend for the cap's line.
  assert.deepEqual(requests.map((r) => r.url).sort(), ['/api/image-usage', '/api/settings/qwen']);
  assert.equal(el('qwen-image-key-input').value, '');
  assert.equal(el('qwen-image-key-note').textContent, tEn('settingsPickers.qwen.key.saved'));
  assert.equal(el('qwen-image-workspace-input').value, WORKSPACE);
  assert.deepEqual([...el('qwen-image-region-select').options].map((option) => option.value), REGIONS.map((region) => region.id));
  assert.equal(el('qwen-image-region-select').value, 'ap-southeast-1');
  assert.deepEqual([...el('qwen-image-scope-select').options].map((option) => option.value), ['international', 'global']);
  assert.equal(el('qwen-image-scope-select').value, 'international');
  assert.equal(el('qwen-image-enabled-toggle').disabled, false);
  assert.equal(el('qwen-image-test-btn').disabled, false);
});

test('a new region offers only its own scopes', async () => {
  reset();
  await ui.syncQwenImageSettingsInputs();
  const region = el('qwen-image-region-select');
  region.value = 'eu-central-1';
  region.dispatchEvent(new dom.window.Event('change'));
  assert.deepEqual([...el('qwen-image-scope-select').options].map((option) => option.value), ['global']);
  region.value = 'cn-beijing';
  region.dispatchEvent(new dom.window.Event('change'));
  assert.deepEqual([...el('qwen-image-scope-select').options].map((option) => option.textContent), [tEn('settingsPickers.qwen.scope.china')]);
});

test('without a key: the note asks for one, Save refuses, the switch and Test key stay off', async () => {
  reset();
  getResponder = async () => ({ ...SETTINGS, configured: false, keyStatus: 'not set', workspaceId: '', ready: false });
  await ui.syncQwenImageSettingsInputs();
  assert.equal(el('qwen-image-key-note').textContent, tEn('settingsPickers.qwen.key.none'));
  assert.equal(el('qwen-image-enabled-toggle').disabled, true);
  assert.equal(el('qwen-image-test-btn').disabled, true);
  assert.equal(await ui.saveQwenImageSettings(), null);
  assert.deepEqual(alerts, [tEn('settingsPickers.qwen.key.enter')]);
  assert.equal(await ui.toggleQwenImageProvider(true), null);
  assert.equal(requests.filter((r) => r.method === 'POST').length, 0);
});

test('Save sends the key, workspace, region and scope, then clears the key field', async () => {
  reset();
  getResponder = async () => ({ ...SETTINGS, configured: false, workspaceId: '' });
  await ui.syncQwenImageSettingsInputs();
  el('qwen-image-key-input').value = TEST_KEY;
  el('qwen-image-workspace-input').value = WORKSPACE;
  el('qwen-image-region-select').value = 'us-east-1';
  el('qwen-image-region-select').dispatchEvent(new dom.window.Event('change'));
  assert.ok(await ui.saveQwenImageSettings());
  const post = requests.find((r) => r.method === 'POST');
  assert.equal(post.url, '/api/settings/qwen');
  assert.deepEqual(post.body, { apiKey: TEST_KEY, workspaceId: WORKSPACE, region: 'us-east-1', scope: 'global' });
  assert.equal(el('qwen-image-key-input').value, '');
  assert.ok(!document.body.innerHTML.includes(TEST_KEY), 'the key is nowhere in the page');
});

test('a refused save shows the relay\'s reason, never the key', async () => {
  reset();
  await ui.syncQwenImageSettingsInputs();
  postResponder = async () => ({ status: 400, body: { error: 'Unknown Qwen region. Use one of: ap-southeast-1, us-east-1, cn-beijing, cn-hongkong, eu-central-1, ap-northeast-1.' } });
  el('qwen-image-key-input').value = TEST_KEY;
  assert.equal(await ui.saveQwenImageSettings(), null);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /Unknown Qwen region/);
  assert.ok(!alerts[0].includes(TEST_KEY));
});

test('the switch, Test key and Remove key each send their own request', async () => {
  reset();
  await ui.syncQwenImageSettingsInputs();
  await ui.toggleQwenImageProvider(true);
  assert.equal(ui.qwenImageSettingsState().enabled, true);
  postResponder = async (url, body) => (url.endsWith('/test') ? { ok: true, verdict: 'accepted', code: 'InvalidParameter' } : okPost(url, body));
  await ui.testQwenImageSettings();
  assert.equal(el('qwen-image-settings-status').textContent, tEn('settingsPickers.qwen.test.ok'));
  await ui.removeQwenImageKey();
  assert.deepEqual(requests.filter((r) => r.method === 'POST').map((r) => [r.url, r.body]), [
    ['/api/settings/qwen', { enabled: true }],
    ['/api/settings/qwen/test', {}],
    ['/api/settings/qwen', { remove: true }],
  ]);
});

test('a refused key test says why', async () => {
  reset();
  await ui.syncQwenImageSettingsInputs();
  postResponder = async () => ({ ok: false, verdict: 'invalid-key', error: 'Model Studio refused the key (InvalidApiKey).' });
  await ui.testQwenImageSettings();
  assert.match(el('qwen-image-settings-status').textContent, /InvalidApiKey/);
  assert.equal(el('qwen-image-settings-status').dataset.state, 'error');
});

test('an unclear key test says so, not that it failed or passed', () => {
  const error = 'Model Studio answered HTTP 503; the key could not be checked. Try again later.';
  const text = ui.qwenImageTestText({ ok: false, verdict: 'unclear', error });
  assert.equal(text, tEn('settingsPickers.qwen.test.unclear', { reason: error }));
});

test('a relay without the provider reads as unavailable', async () => {
  reset();
  getResponder = async () => ({ status: 404, body: { error: 'not found' } });
  await ui.syncQwenImageSettingsInputs();
  assert.ok(el('qwen-image-settings-status').textContent.includes(tEn('settingsPickers.qwen.loadFailed')));
});

test('the Qwen cap: its own section in the Qwen Image tab, filled from the settings answer', async () => {
  reset();
  const panel = document.getElementById('settings-provider-panel-qwen');
  for (const id of ['qwen-image-cap-input', 'qwen-image-cap-save-btn', 'qwen-image-spend-line', 'qwen-image-allow-today-btn', 'qwen-image-stop-allowing-btn']) {
    assert.ok(panel.querySelector(`#${id}`), id);
  }
  getResponder = settingsOrUsage();
  await ui.syncQwenImageSettingsInputs();
  assert.equal(el('qwen-image-cap-input').value, '5');
  // A cap and no override: Allow past the cap for today.
  assert.equal(el('qwen-image-allow-today-btn').hidden, false);
  assert.equal(el('qwen-image-stop-allowing-btn').hidden, true);
  assert.equal(el('qwen-image-spend-line').textContent, tEn('settingsPickers.qwen.spend.unknown'));
});

test('the Qwen cap: Save cap and Allow / Stop allowing send QWEN-5\'s fields to /api/settings/qwen, never OpenAI\'s route', async () => {
  reset();
  let capState = { capUsd: 5, allowedToday: false, allowedAt: null };
  postResponder = async (_url, body) => {
    if (body.imageDailyCapUsd !== undefined) capState = { ...capState, capUsd: body.imageDailyCapUsd };
    if (body.allowImagesToday !== undefined) capState = { ...capState, allowedToday: body.allowImagesToday, allowedAt: body.allowImagesToday ? '2026-12-31T10:00:00.000Z' : null };
    return { ok: true, ...SETTINGS, imageDailyCapUsd: capState.capUsd, imagesAllowedToday: capState.allowedToday, imagesAllowedAt: capState.allowedAt };
  };
  getResponder = async (url) => (url.startsWith('/api/image-usage')
    ? { capUsd: 5, spentUsd: 0, qwen: { day: '2026-12-31', capUsd: capState.capUsd, spentUsd: 6, reached: true, allowedToday: capState.allowedToday, allowedAt: capState.allowedAt } }
    : SETTINGS_WITH_CAP);
  await ui.syncQwenImageSettingsInputs();
  el('qwen-image-cap-input').value = '12.5';
  el('qwen-image-cap-input').dispatchEvent(new window.Event('input'));
  await ui.saveQwenImageCap();
  assert.equal(el('qwen-image-cap-input').value, '12.5');
  await ui.setQwenImagesAllowedToday(true);
  assert.equal(el('qwen-image-allow-today-btn').hidden, true);
  assert.equal(el('qwen-image-stop-allowing-btn').hidden, false);
  assert.ok(el('qwen-image-spend-line').textContent.includes(tEn('images.spend.line.allowed')));
  await ui.setQwenImagesAllowedToday(false);
  assert.equal(el('qwen-image-allow-today-btn').hidden, false);
  assert.equal(el('qwen-image-allow-today-btn').textContent, tEn('images.cap.allowToday'));
  const posts = requests.filter((r) => r.method === 'POST');
  assert.deepEqual(posts.map((r) => [r.url, r.body]), [
    ['/api/settings/qwen', { imageDailyCapUsd: 12.5 }],
    ['/api/settings/qwen', { allowImagesToday: true }],
    ['/api/settings/qwen', { allowImagesToday: false }],
  ]);
});

test('the Qwen cap: a bad amount is refused in the page, said under the field, and nothing is sent', async () => {
  reset();
  await ui.syncQwenImageSettingsInputs();
  el('qwen-image-cap-input').value = '-3';
  assert.equal(await ui.saveQwenImageCap(), null);
  assert.equal(el('qwen-image-spend-error').hidden, false);
  assert.equal(el('qwen-image-spend-error').textContent, tEn('images.cap.invalid', { max: 10_000 }));
  assert.equal(el('qwen-image-cap-input').getAttribute('aria-invalid'), 'true');
  assert.equal(requests.filter((r) => r.method === 'POST').length, 0);
  // The relay's refusal is said there too.
  el('qwen-image-cap-input').value = '7';
  postResponder = async () => ({ status: 400, body: { error: 'imageDailyCapUsd must be a number of USD from 0 (no cap) to 10000' } });
  await ui.saveQwenImageCap();
  assert.match(el('qwen-image-spend-error').textContent, /imageDailyCapUsd/);
});

test('the Qwen cap: no cap leaves no override buttons; the spend line is the Qwen state, not OpenAI\'s', async () => {
  reset();
  getResponder = settingsOrUsage({ capUsd: 5, spentUsd: 4.5, warning: true, qwen: { capUsd: 2, spentUsd: 1.5, monthUsd: 3 } });
  await ui.syncQwenImageSettingsInputs();
  await costUi.refreshOpenAIImageSpendState();
  ui.applyQwenImageSettingsState(SETTINGS_WITH_CAP);
  assert.equal(el('qwen-image-spend-line').textContent, [
    tEn('images.spend.line.today', { amount: tEn('images.spend.ofCap', { today: 'USD 1.50', cap: '2.00' }) }),
    tEn('images.spend.line.month', { amount: 'USD 3.00' }),
  ].join(' · '));
  assert.equal(ui.qwenImageSpendForSettings({ imageDailyCapUsd: 0 }, null).capUsd, null);
  assert.deepEqual(
    [el('qwen-image-allow-today-btn').hidden, el('qwen-image-stop-allowing-btn').hidden],
    [false, true],
  );
  ui.applyQwenImageSettingsState({ ...SETTINGS, imageDailyCapUsd: 0 });
  costUi.__resetOpenAIImageCostUiForTests();
  ui.applyQwenImageSettingsState({ ...SETTINGS, imageDailyCapUsd: 0 });
  assert.equal(el('qwen-image-allow-today-btn').hidden, true);
  assert.equal(el('qwen-image-cap-input').value, '0');
});
