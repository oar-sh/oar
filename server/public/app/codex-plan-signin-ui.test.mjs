import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// Settings → Codex, the sign-in part (openai-codex-settings-ui.js): its texts,
// what it shows per state, the links it opens, and its controls built into a
// `#codex-plan-signin` element (the Codex tab's, which a page without the tab
// does not have). The relay is a fake fetch; the code and links are made up.
const dom = new JSDOM('<!doctype html><body><div id="codex-plan-signin"></div></body>', { url: 'http://localhost/' });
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

const FAKE_CODE = 'FAKE-0000';
let account = { state: 'signed_out' };
const posted = [];
globalThis.fetch = async (url, options = {}) => {
  const target = String(url);
  if (options.method === 'POST') {
    posted.push([target.replace(/^.*\/api\//, '/api/'), options.body ? JSON.parse(options.body) : null]);
    if (target.endsWith('/login/start')) account = { state: 'login_pending', loginId: 'login-1', variant: 'device', userCode: FAKE_CODE, verificationUrl: 'https://auth.openai.com/codex/device', expiresAt: 1 };
    else account = { state: 'signed_out' };
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response(JSON.stringify({ account, browserSignIn: false }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const ui = await import('./openai-codex-settings-ui.js');

test('the status line: the plan texts, signed in with the plan name, pending, a refresh that failed', () => {
  assert.deepEqual(ui.codexPlanStatusText({ state: 'signed_out' }), { text: 'Not signed in. Sign in with your ChatGPT account to use Codex on your plan.', state: 'unconfigured' });
  assert.equal(ui.codexPlanStatusText({ state: 'signed_in', email: 'user@example.com', planType: 'plus' }).text, 'Signed in as user@example.com (ChatGPT Plus).');
  assert.equal(ui.codexPlanStatusText({ state: 'signed_in', email: 'user@example.com', plan: 'Pro' }).text, 'Signed in as user@example.com (ChatGPT Pro).');
  // The plan id wins over the server's name, through the one formatter.
  assert.equal(ui.codexPlanStatusText({ state: 'signed_in', email: 'user@example.com', planType: 'edu_plus', plan: 'Edu_plus' }).text, 'Signed in as user@example.com (ChatGPT Edu Plus).');
  assert.equal(ui.codexPlanStatusText({ state: 'signed_in', planType: 'enterprise_cbp_usage_based' }).text, 'Signed in (ChatGPT Enterprise).');
  assert.equal(ui.codexPlanStatusText({ state: 'signed_in', planType: 'unknown' }).text, 'Signed in.');
  assert.match(ui.codexPlanStatusText({ state: 'signed_out', code: 'codex-plan.refresh_failed' }).text, /Sign in to Codex again/);
  assert.equal(ui.codexPlanStatusText({ state: 'login_pending', variant: 'device' }).state, 'pending');
  assert.equal(ui.codexPlanStatusText(null).state, 'error');
});

test('the view per state; links only to openai.com or chatgpt.com over https', () => {
  const pending = ui.codexPlanSignInView({ state: 'login_pending', variant: 'device', userCode: FAKE_CODE, verificationUrl: 'https://auth.openai.com/codex/device' });
  assert.deepEqual([pending.signIn, pending.cancel, pending.signOut, pending.code, pending.link], [false, true, false, FAKE_CODE, 'https://auth.openai.com/codex/device']);
  const out = ui.codexPlanSignInView({ state: 'signed_out' }, { browserSignIn: true });
  assert.deepEqual([out.signIn, out.signInHere, out.cancel, out.signOut, out.code], [true, true, false, false, '']);
  assert.equal(ui.codexPlanSignInView({ state: 'signed_out' }).signInHere, false, 'not from another machine');
  assert.equal(ui.codexPlanSignInView({ state: 'signed_in' }).signOut, true);
  for (const bad of ['http://auth.openai.com/x', 'https://openai.com.example.com/x', 'https://example.com/?openai.com', 'javascript:alert(1)']) {
    assert.equal(ui.safeCodexSignInLink(bad), '', bad);
  }
  assert.equal(ui.safeCodexSignInLink('https://chatgpt.com/auth'), 'https://chatgpt.com/auth');
});

test('device code sign-in: the hint shows beside Sign in, and a refusal says to switch it on in ChatGPT', () => {
  assert.equal(ui.CODEX_DEVICE_AUTH_SETTINGS_URL, 'https://chatgpt.com/#settings/Security');
  assert.equal(ui.safeCodexSignInLink(ui.CODEX_DEVICE_AUTH_SETTINGS_URL), ui.CODEX_DEVICE_AUTH_SETTINGS_URL);
  assert.equal(ui.CODEX_PLAN_DEVICE_AUTH_HINT_TEXT, 'Sign-in with a code needs device code sign-in switched on in ChatGPT first:');
  assert.deepEqual([true, false, false], [
    ui.codexPlanSignInView({ state: 'signed_out' }).hint,
    ui.codexPlanSignInView({ state: 'login_pending', variant: 'device', userCode: FAKE_CODE, verificationUrl: 'https://auth.openai.com/codex/device' }).hint,
    ui.codexPlanSignInView({ state: 'signed_in' }).hint,
  ]);
  const message = 'ChatGPT refused the sign-in with a code. Switch on device code sign-in in ChatGPT → Settings → Security, then sign in again.';
  const refused = { state: 'signed_out', code: 'codex-plan.device_auth_off', message };
  assert.deepEqual(ui.codexPlanStatusText(refused), { text: `Not signed in: ${message}`, state: 'error' });
  const view = ui.codexPlanSignInView(refused);
  assert.deepEqual([view.signIn, view.hint, view.deviceAuthOff], [true, true, true]);
  assert.equal(ui.codexPlanSignInView({ state: 'signed_out', code: 'codex-plan.login_failed', message: 'x' }).deviceAuthOff, false);
});

test('mounted into #codex-plan-signin: Sign in shows the code and link, Cancel clears them; closing leaves none in the page', async () => {
  const root = document.getElementById('codex-plan-signin');
  assert.equal(ui.mountCodexPlanSignIn(document.createElement('div').querySelector('#none') || null), false, 'no element, nothing built');
  await ui.refreshCodexPlanSignIn();
  assert.equal(root.querySelector('#codex-plan-signin-status').textContent, 'Not signed in. Sign in with your ChatGPT account to use Codex on your plan.');
  assert.equal(root.querySelector('#codex-plan-signin-here-btn').hidden, true);
  const hint = root.querySelector('#codex-plan-signin-hint');
  assert.equal(hint.hidden, false, 'the device-code hint shows before the sign-in');
  assert.equal(hint.textContent, 'Sign-in with a code needs device code sign-in switched on in ChatGPT first: ChatGPT → Settings → Security.');
  const hintLink = root.querySelector('#codex-plan-signin-hint-link');
  assert.equal(hintLink.getAttribute('href'), 'https://chatgpt.com/#settings/Security');
  assert.equal(hintLink.rel, 'noopener noreferrer');
  assert.equal(hintLink.target, '_blank');
  assert.equal(hint.nextElementSibling.id, 'codex-plan-signin-pending');
  assert.ok(hint.parentElement.querySelector('.settings-actions #codex-plan-signin-btn'), 'beside the sign-in button');
  root.querySelector('#codex-plan-signin-btn').click();
  const started = Date.now();
  while (root.querySelector('#codex-plan-signin-code').textContent !== FAKE_CODE && Date.now() - started < 2_000) await new Promise((resolve) => nativeSetTimeout(resolve, 10));
  assert.equal(root.querySelector('#codex-plan-signin-code').textContent, FAKE_CODE);
  assert.equal(root.querySelector('#codex-plan-signin-link').getAttribute('href'), 'https://auth.openai.com/codex/device');
  assert.equal(root.querySelector('#codex-plan-signin-link').rel, 'noopener noreferrer');
  assert.equal(root.querySelector('#codex-plan-signin-cancel-btn').hidden, false);
  assert.equal(hint.hidden, true, 'no hint while the code waits');
  ui.closeCodexPlanSignIn();
  assert.equal(root.querySelector('#codex-plan-signin-code').textContent, '');
  assert.equal(root.querySelector('#codex-plan-signin-link').hasAttribute('href'), false);
  root.querySelector('#codex-plan-signin-cancel-btn').click();
  while (root.querySelector('#codex-plan-signin-cancel-btn').hidden === false && Date.now() - started < 4_000) await new Promise((resolve) => nativeSetTimeout(resolve, 10));
  assert.deepEqual(posted.map(([route, body]) => [route, body]), [['/api/codex-plan/auth/login/start', { variant: 'device' }], ['/api/codex-plan/auth/login/cancel', { loginId: 'login-1' }]]);
  assert.equal(root.querySelector('#codex-plan-signin-btn').hidden, false);
  // The relay reports the refusal: the line says it, the hint and its link stay beside it.
  ui.applyCodexPlanSignInState({ account: { state: 'signed_out', code: 'codex-plan.device_auth_off', message: 'ChatGPT refused the sign-in with a code. Switch on device code sign-in in ChatGPT → Settings → Security, then sign in again.' } });
  assert.match(root.querySelector('#codex-plan-signin-status').textContent, /^Not signed in: ChatGPT refused the sign-in with a code\. Switch on device code sign-in/);
  assert.equal(root.querySelector('#codex-plan-signin-status').dataset.state, 'error');
  assert.equal(hint.hidden, false);
  assert.equal(hint.dataset.state, 'error');
  ui.__resetCodexPlanSignInForTests();
});
