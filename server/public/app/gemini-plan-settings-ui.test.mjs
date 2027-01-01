import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';
import { setActiveLocale } from './i18n-core.mjs';

// Settings → Providers → Gemini → Google AI plan, against the real
// index.html. The relay is a fake fetch; codes and links are made up.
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
globalThis.confirm = () => true;
window.confirm = globalThis.confirm;

const FAKE_CODE = '4/0Afake-page-code-ZXCV';
let flow = { state: 'idle', url: null };
const payload = () => ({
  enabled: true, agyPath: '', pinCopy: false,
  agy: { state: 'ok', version: '1.6.4', path: '/opt/agy/agy', supported: ['1.6.4'] },
  install: { docsUrl: 'https://antigravity.google/docs/install.md', releasesUrl: 'https://github.com/google-antigravity/antigravity-cli/releases', commands: { posix: 'curl -fsSL https://antigravity.google/cli/install.sh | bash' } },
  login: { state: 'signed_out', account: null, flow },
  models: [], configured: true,
});
const requests = [];
globalThis.fetch = async (url, opts = {}) => {
  const method = String(opts.method || 'GET');
  const body = opts.body ? JSON.parse(opts.body) : null;
  requests.push({ url: String(url), method, body });
  let answer = payload();
  if (String(url).endsWith('/auth/login/start')) { flow = { state: 'awaiting_code', url: 'https://accounts.google.com/o/oauth2/auth?fake=1' }; answer = { ok: true, login: flow }; }
  if (String(url).endsWith('/auth/login/code')) { flow = { state: 'exchanging', url: null }; answer = { ok: true, login: flow }; }
  if (String(url).endsWith('/auth/status')) answer = { login: flow };
  return { ok: true, status: 200, json: async () => answer };
};

const ui = await import('./gemini-plan-settings-ui.js');
const { selectSettingsTab } = await import('./settings-tabs.js');
const el = (id) => document.getElementById(id);
const {
  geminiPlanAgyStatus,
  geminiPlanLoginStatus,
  geminiPlanLoginView,
  safeGoogleSignInLink,
  safeLink,
  GEMINI_PLAN_INSTALL_HOSTS,
} = ui;

test('the Gemini tab: the Google AI plan section, then the API key section', () => {
  assert.equal(selectSettingsTab('providers', 'gemini').providerTab, 'gemini');
  assert.equal(el('settings-provider-panel-gemini').hidden, false);
  assert.equal(el('gemini-plan-section-title').textContent.trim(), tEn('shell.settings.gemini.googleAiPlanAgy'));
  const api = el('gemini-api-section');
  assert.ok(api && api.closest('#settings-provider-panel-gemini'));
  assert.equal(el('gemini-api-section-title').textContent.trim(), 'API key'); // i18n-ignore: index.html markup, not this module's text
  assert.ok(el('gemini-plan-section').compareDocumentPosition(api) & 4, 'the plan section comes first');
  const code = el('gemini-plan-login-code');
  assert.equal(code.tagName, 'TEXTAREA');
  for (const [name, value] of [['autocapitalize', 'off'], ['autocomplete', 'off'], ['spellcheck', 'false']]) assert.equal(code.getAttribute(name), value, name);
});

test('the sign-in from the page: Google\'s link shown, the code sent once and the field cleared', async () => {
  await ui.refreshGeminiPlanSection();
  assert.ok(el('gemini-plan-agy-status').textContent.includes(tEn('providers.geminiPlan.agyFoundAt', { version: '1.6.4', path: '/opt/agy/agy' })));
  assert.equal(el('gemini-plan-install').hidden, true, 'no install links once agy is verified');
  assert.equal(el('gemini-plan-signin-btn').hidden, false);
  await ui.startGeminiPlanSignIn();
  assert.equal(el('gemini-plan-login-flow').hidden, false);
  assert.equal(el('gemini-plan-login-link').getAttribute('href'), 'https://accounts.google.com/o/oauth2/auth?fake=1');
  el('gemini-plan-login-code').value = `  ${FAKE_CODE}\n`;
  await ui.sendGeminiPlanSignInCode();
  const sent = requests.filter((entry) => entry.url.endsWith('/auth/login/code'));
  assert.deepEqual(sent.map((entry) => entry.body), [{ code: FAKE_CODE }]);
  assert.equal(el('gemini-plan-login-code').value, '');
  assert.equal(requests.filter((entry) => entry.url.endsWith('/auth/login/code') === false).some((entry) => JSON.stringify(entry).includes(FAKE_CODE)), false);
  ui.closeGeminiPlanSection();
});

test('only Google\'s install page and the official release page are linked', () => {
  assert.equal(safeLink('https://antigravity.google/docs/install.md', GEMINI_PLAN_INSTALL_HOSTS), 'https://antigravity.google/docs/install.md');
  assert.equal(safeLink('https://github.com/google-antigravity/antigravity-cli/releases', GEMINI_PLAN_INSTALL_HOSTS), 'https://github.com/google-antigravity/antigravity-cli/releases');
  for (const bad of ['http://antigravity.google/x', 'https://antigravity.google.example.com/x', 'https://github.com/someone-else/agy/releases', 'javascript:alert(1)', '']) {
    assert.equal(safeLink(bad, GEMINI_PLAN_INSTALL_HOSTS), '', bad);
  }
});

test('the sign-in box: Google\'s link only, polling while the flow runs, a new link after an error', () => {
  const awaiting = geminiPlanLoginView({ state: 'awaiting_code', url: 'https://accounts.google.com/o/oauth2/auth?x=1' });
  assert.equal(awaiting.link, 'https://accounts.google.com/o/oauth2/auth?x=1');
  assert.equal(awaiting.canSend, true);
  assert.equal(awaiting.poll, true);
  assert.equal(awaiting.canRetry, true);
  const foreign = geminiPlanLoginView({ state: 'awaiting_code', url: 'https://accounts.google.com.example.com/x' });
  assert.equal(foreign.link, '');
  assert.equal(foreign.canSend, false);
  assert.equal(safeGoogleSignInLink('https://evil.example.com/?next=https://accounts.google.com'), '');
  assert.deepEqual([geminiPlanLoginView({ state: 'exchanging' }).poll, geminiPlanLoginView({ state: 'exchanging' }).canSend], [true, false]);
  const failed = geminiPlanLoginView({ state: 'error', error: 'agy printed no sign-in link' });
  assert.equal(failed.open, true);
  assert.equal(failed.poll, false);
  assert.equal(failed.canRetry, true);
  assert.match(failed.text, /agy printed no sign-in link/);
  assert.equal(geminiPlanLoginView({ state: 'idle' }).open, false);
});

test('the status lines', () => {
  assert.equal(geminiPlanAgyStatus({ state: 'ok', version: '1.6.4', path: '/opt/agy/agy' }).state, 'active');
  assert.equal(geminiPlanAgyStatus({ state: 'missing', supported: ['1.6.4'] }).text, tEn('providers.geminiPlan.withSupported', { text: tEn('providers.geminiPlan.agyMissing'), versions: '1.6.4' }));
  assert.equal(geminiPlanAgyStatus({ state: 'hash', message: 'checksum differs' }).text, 'checksum differs');
  // A CPU without the instructions agy needs: said as such, never "not installed".
  const cpu = geminiPlanAgyStatus({ state: 'cpu_unsupported', message: 'this agy build needs CPU instructions (PCLMUL)', supported: ['1.6.4'] });
  assert.deepEqual(cpu, { text: 'this agy build needs CPU instructions (PCLMUL)', state: 'error' });
  assert.ok(geminiPlanAgyStatus({ state: 'cpu_unsupported' }).text.includes(tEn('providers.geminiPlan.agyCpuUnsupported')));
  assert.ok(!geminiPlanAgyStatus({ state: 'cpu_unsupported' }).text.includes(tEn('providers.geminiPlan.agyMissing')));
  assert.equal(geminiPlanLoginStatus({ agy: { state: 'ok' }, login: { state: 'signed_in' } }).state, 'active');
  assert.equal(geminiPlanLoginStatus({ agy: { state: 'missing' }, login: { state: 'signed_in' } }).state, 'unconfigured');
  assert.equal(geminiPlanLoginStatus({ agy: { state: 'ok' }, login: { state: 'signed_out' } }).text, tEn('providers.geminiPlan.loginSignedOut'));
});

// The common.sep.* separators as the ja catalog has them, nothing else translated.
const SEP_JA = { 'common.sep.list': '{a}、{b}', 'common.sep.clauses': '{a}；{b}', 'common.sep.label': '{label}：{value}' };

test('the supported agy versions join through common.sep.list, RC3\'s \', \' in en', (t) => {
  t.after(() => setActiveLocale('en'));
  const agy = { state: 'missing', supported: ['1.6.4', '1.7.0'] };
  assert.equal(geminiPlanAgyStatus(agy).text, tEn('providers.geminiPlan.withSupported', { text: tEn('providers.geminiPlan.agyMissing'), versions: '1.6.4, 1.7.0' }));
  setActiveLocale('ja', SEP_JA);
  assert.equal(geminiPlanAgyStatus(agy).text, tEn('providers.geminiPlan.withSupported', { text: tEn('providers.geminiPlan.agyMissing'), versions: '1.6.4、1.7.0' }));
});
