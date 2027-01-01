import test from 'node:test';
import assert from 'node:assert/strict';

import { tEn } from './i18n-test-helper.mjs';
import { setActiveLocale } from './i18n-core.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// Renders against the real index.html so the banner id stays honest.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const ui = await import('./usage-limit-ui.js');

const CONV = 'conv-usage-limit-ui';
const OTHER = 'conv-usage-limit-other';
const inMinutes = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
const banner = () => document.getElementById('usage-limit-banner');
const bannerText = () => banner().querySelector('.usage-limit-text')?.textContent || '';
const buttons = () => [...banner().querySelectorAll('button')].map((btn) => btn.textContent);

const pauseFor = (conversationId, overrides = {}) => ({
  conversationId,
  messageId: 'q-held-1',
  rateLimitType: 'five_hour',
  label: '5-hour limit',
  resetsAt: inMinutes(60),
  resumeAt: inMinutes(61),
  auto: true,
  pausedAt: inMinutes(-1),
  ...overrides,
});

const warning = (overrides = {}) => ({
  status: 'allowed_warning',
  rateLimitType: 'five_hour',
  label: '5-hour limit',
  utilization: 0.96,
  resetsAt: inMinutes(90),
  isUsingOverage: false,
  ...overrides,
});

test.beforeEach(() => ui.__resetUsageLimitUiForTests());

test('the banner is in the composer area and hidden with nothing to say', () => {
  assert.equal(banner().parentElement.id, 'input-area');
  ui.setUsageLimitConversation(CONV, { pause: null, providerType: 'claude' });
  assert.equal(banner().hidden, true);
  assert.equal(banner().classList.contains('visible'), false);
});

test('a paused turn says when it carries on, with Resume now and Cancel', () => {
  const pause = pauseFor(CONV);
  ui.setUsageLimitConversation(CONV, { pause, providerType: 'claude' });
  assert.equal(banner().hidden, false);
  assert.equal(banner().dataset.state, 'paused');
  assert.equal(bannerText(), `⏸ Paused at the Claude 5-hour limit — carries on at ${ui.formatUsageLimitTime(pause.resumeAt)}`);
  assert.deepEqual(buttons(), [tEn('usage.limit.resumeNow'), tEn('common.action.cancel')]);
});

test('a pause of another conversation does not show here', () => {
  ui.setUsageLimitConversation(CONV, { pause: null, providerType: 'claude' });
  ui.applyUsageLimitPause({ conversationId: OTHER, pause: pauseFor(OTHER) });
  assert.equal(banner().hidden, true);
  ui.setUsageLimitConversation(OTHER, { providerType: 'claude' });
  assert.equal(banner().dataset.state, 'paused');
});

test('the socket ends a pause', () => {
  ui.setUsageLimitConversation(CONV, { pause: pauseFor(CONV), providerType: 'claude' });
  ui.applyUsageLimitPause({ conversationId: CONV, pause: null });
  assert.equal(banner().hidden, true);
});

test('a pause that resumes by itself is over once its time has come', () => {
  ui.setUsageLimitConversation(CONV, { pause: pauseFor(CONV, { resetsAt: inMinutes(-2), resumeAt: inMinutes(-1) }), providerType: 'claude' });
  assert.equal(banner().hidden, true);
});

test('a pause that waits for the user stays after the reset', () => {
  const pause = pauseFor(CONV, { rateLimitType: 'seven_day', label: 'weekly limit', auto: false, resumeAt: null, resetsAt: inMinutes(3 * 24 * 60) });
  ui.setUsageLimitConversation(CONV, { pause, providerType: 'claude' });
  assert.equal(bannerText(), `⏸ Paused at the Claude weekly limit — resets ${ui.formatUsageLimitTime(pause.resetsAt)}`);
  ui.setUsageLimitConversation(CONV, { pause: { ...pause, resetsAt: inMinutes(-5) }, providerType: 'claude' });
  assert.equal(bannerText(), '⏸ Paused at the Claude weekly limit — the limit has reset');
  assert.deepEqual(buttons(), [tEn('usage.limit.resumeNow'), tEn('common.action.cancel')]);
});

test('a warning before the limit shows in a Claude conversation, on one line', () => {
  const state = warning();
  ui.setUsageLimitConversation(CONV, { pause: null, providerType: 'claude' });
  ui.applyClaudeUsageLimit(state);
  const full = `Claude usage at 96 % of the 5-hour limit — resets ${ui.formatUsageLimitTime(state.resetsAt)}`;
  assert.equal(banner().dataset.state, 'warning');
  assert.equal(banner().classList.contains('usage-limit-compact'), true);
  assert.equal(bannerText(), `⚠ Claude 96 % 5-hour · resets ${ui.formatUsageLimitShortTime(state.resetsAt)}`);
  assert.equal(banner().querySelector('.usage-limit-text').title, full);
  assert.deepEqual(buttons(), ['✕']);
  assert.equal(banner().querySelector('.usage-limit-dismiss').getAttribute('aria-label'), tEn('common.action.hide'));
});

test('a tap on the one-line warning opens the full sentence, and another closes it', () => {
  const state = warning();
  ui.setUsageLimitConversation(CONV, { pause: null, providerType: 'claude' });
  ui.applyClaudeUsageLimit(state);
  const full = `Claude usage at 96 % of the 5-hour limit — resets ${ui.formatUsageLimitTime(state.resetsAt)}`;
  banner().querySelector('.usage-limit-text').click();
  assert.equal(bannerText(), full);
  assert.equal(banner().classList.contains('usage-limit-expanded'), true);
  assert.equal(banner().querySelector('.usage-limit-text').getAttribute('aria-expanded'), 'true');
  // A new report of the same window keeps it open; a new window closes it.
  ui.applyClaudeUsageLimit({ ...state });
  assert.equal(bannerText(), full);
  banner().querySelector('.usage-limit-text').click();
  assert.match(bannerText(), /^⚠ Claude 96 % 5-hour · resets /);
  assert.equal(banner().classList.contains('usage-limit-expanded'), false);
  banner().querySelector('.usage-limit-text').click();
  ui.applyClaudeUsageLimit(warning({ rateLimitType: 'seven_day', label: 'weekly limit', resetsAt: inMinutes(3 * 24 * 60) }));
  assert.match(bannerText(), /^⚠ Claude 96 % weekly · resets /);
});

test('the one-line toggle keeps the keyboard focus when the banner is drawn anew', () => {
  ui.setUsageLimitConversation(CONV, { pause: null, providerType: 'claude' });
  ui.applyClaudeUsageLimit(warning());
  const toggle = banner().querySelector('.usage-limit-text');
  toggle.focus();
  toggle.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  const redrawn = banner().querySelector('.usage-limit-text');
  assert.notEqual(redrawn, toggle, 'a new node');
  assert.equal(redrawn.getAttribute('aria-expanded'), 'true');
  assert.equal(document.activeElement, redrawn);
  // A report coming in while it has the focus keeps it there too.
  ui.applyClaudeUsageLimit(warning());
  assert.equal(document.activeElement, banner().querySelector('.usage-limit-text'));
});

test('the paused form is not the one-line form', () => {
  ui.setUsageLimitConversation(CONV, { pause: pauseFor(CONV), providerType: 'claude' });
  assert.equal(banner().classList.contains('usage-limit-compact'), false);
});

test('the short line names the window, the percentage and the reset', () => {
  const now = new Date(2026, 8, 28, 21, 0, 0).getTime();
  const tomorrow = new Date(2026, 8, 29, 4, 0, 0).toISOString();
  // An English UI formats in the browser's locale, as RC3's toLocale* did: en-US here, de-DE below.
  setActiveLocale('en', {}, 'en-US');
  const clock = '04:00 AM';
  const day = 'Tue';
  const weekly = { ...warning(), rateLimitType: 'seven_day', label: 'weekly limit', utilization: 0.94, resetsAt: tomorrow };
  assert.equal(ui.usageLimitAccountShortText(weekly, now), `⚠ Claude 94 % weekly · resets ${day} ${clock}`);
  assert.equal(
    ui.usageLimitAccountShortText({ ...weekly, status: 'rejected', utilization: 1 }, now),
    `⚠ Claude weekly limit reached · resets ${day} ${clock}`,
  );
  assert.equal(ui.usageLimitAccountShortText({ ...weekly, utilization: 0.5 }, now), '');
  const today = new Date(2026, 8, 28, 22, 1, 0).toISOString();
  assert.equal(ui.formatUsageLimitShortTime(today, now), '10:01 PM');
  assert.equal(ui.formatUsageLimitShortTime(tomorrow, now), 'Tue 04:00 AM');
  setActiveLocale('en', {}, 'de-DE');
  try {
    assert.equal(ui.formatUsageLimitShortTime(today, now), '22:01');
    assert.equal(ui.formatUsageLimitShortTime(tomorrow, now), 'Di 04:00');
  } finally {
    setActiveLocale('en');
  }
});

test('a warning does not show in a conversation of another provider', () => {
  ui.applyClaudeUsageLimit(warning());
  ui.setUsageLimitConversation(CONV, { pause: null, providerType: 'github' });
  assert.equal(banner().hidden, true);
});

test('a hidden warning stays hidden until the report changes', () => {
  const state = warning();
  ui.setUsageLimitConversation(CONV, { pause: null, providerType: 'claude' });
  ui.applyClaudeUsageLimit(state);
  banner().querySelector('.usage-limit-dismiss').click();
  assert.equal(banner().hidden, true);
  ui.applyClaudeUsageLimit({ ...state, utilization: 0.98 });
  assert.equal(banner().hidden, true, 'the same window, still a warning');
  ui.applyClaudeUsageLimit({ ...state, status: 'rejected', utilization: 1 });
  assert.equal(banner().dataset.state, 'reached');
  assert.match(bannerText(), /^⚠ Claude 5-hour limit reached · resets .+$/);
  assert.match(banner().querySelector('.usage-limit-text').title, /^Claude 5-hour limit reached — resets .+\. A turn sent before that is paused until then\.$/);
});

test('an allowed report, one past its reset or one covered by extra usage says nothing', () => {
  assert.equal(ui.usageLimitAccountText(warning({ status: 'allowed', utilization: 0.4 })), '');
  assert.equal(ui.usageLimitAccountText(warning({ utilization: 0.5 })), '');
  assert.equal(ui.usageLimitAccountText(warning({ resetsAt: inMinutes(-1) })), '');
  assert.equal(ui.usageLimitAccountText(warning({ status: 'rejected', isUsingOverage: true })), '');
  assert.equal(ui.usageLimitAccountText(null), '');
});

test('the pause wins over the account line', () => {
  ui.applyClaudeUsageLimit(warning({ status: 'rejected', utilization: 1 }));
  ui.setUsageLimitConversation(CONV, { pause: pauseFor(CONV), providerType: 'claude' });
  assert.equal(banner().dataset.state, 'paused');
});

test('a status poll replaces what is known', () => {
  ui.setUsageLimitConversation(CONV, { pause: pauseFor(CONV), providerType: 'claude' });
  ui.applyUsageLimitFromStatus({ usageLimit: { account: null, pauses: [] } });
  assert.equal(banner().hidden, true);
  ui.applyUsageLimitFromStatus({ usageLimit: { account: warning(), pauses: [pauseFor(CONV)] } });
  assert.equal(banner().dataset.state, 'paused');
  // An older relay's status has no such field and changes nothing.
  ui.applyUsageLimitFromStatus({ pendingCount: 0 });
  assert.equal(banner().dataset.state, 'paused');
});

test('a time on another day names the day', () => {
  const now = new Date(2026, 8, 28, 21, 0, 0).getTime();
  const today = new Date(2026, 8, 28, 22, 1, 0).toISOString();
  const later = new Date(2026, 9, 1, 9, 0, 0).toISOString();
  // What RC3's toLocale* printed in an en-US and a de-DE browser.
  setActiveLocale('en', {}, 'en-US');
  assert.equal(ui.formatUsageLimitTime(today, now), '10:01 PM');
  assert.equal(ui.formatUsageLimitTime(later, now), 'Thu, Oct 1, 09:00 AM');
  setActiveLocale('en', {}, 'de-DE');
  try {
    assert.equal(ui.formatUsageLimitTime(today, now), '22:01');
    assert.equal(ui.formatUsageLimitTime(later, now), 'Do., 1. Okt., 09:00');
  } finally {
    setActiveLocale('en');
  }
  assert.equal(ui.formatUsageLimitTime('', now), '');
});

const billing = (overrides = {}) => ({
  provider: 'claude',
  pending: null,
  switchable: { to: 'claude-api', allowed: true, code: null, reason: null },
  ...overrides,
});

test('a paused subscription chat that may move to the key offers Switch this chat to API key', () => {
  ui.setUsageLimitConversation(CONV, { pause: pauseFor(CONV), providerType: 'claude', billing: billing() });
  assert.deepEqual(buttons(), [tEn('usage.limit.resumeNow'), tEn('usage.limit.switchToKey'), tEn('common.action.cancel')]);
  assert.equal(ui.usageLimitSwitchOffered(CONV), true);
});

test('no switch button when the relay says the switch is not allowed, or the chat is a cloud one', () => {
  ui.setUsageLimitConversation(CONV, {
    pause: pauseFor(CONV),
    providerType: 'claude',
    billing: billing({ switchable: { to: 'claude-api', allowed: false, code: 'CLAUDE_API_CAP_REACHED', reason: 'cap' } }),
  });
  assert.deepEqual(buttons(), [tEn('usage.limit.resumeNow'), tEn('common.action.cancel')]);
  ui.setUsageLimitConversation(CONV, { pause: pauseFor(CONV), providerType: 'claude-cloud', billing: billing() });
  assert.deepEqual(buttons(), [tEn('usage.limit.resumeNow'), tEn('common.action.cancel')]);
  // An older relay sends no billing: no button.
  ui.setUsageLimitConversation(OTHER, { pause: pauseFor(OTHER), providerType: 'claude' });
  assert.deepEqual(buttons(), [tEn('usage.limit.resumeNow'), tEn('common.action.cancel')]);
});

test('the socket\'s billing turns the offer on and off; a refused send teaches the page the new billing', () => {
  ui.setUsageLimitConversation(CONV, { pause: pauseFor(CONV), providerType: 'claude', billing: null });
  assert.deepEqual(buttons(), [tEn('usage.limit.resumeNow'), tEn('common.action.cancel')]);
  ui.applyConversationBilling({ conversationId: CONV, billing: billing() });
  assert.deepEqual(buttons(), [tEn('usage.limit.resumeNow'), tEn('usage.limit.switchToKey'), tEn('common.action.cancel')]);
  assert.equal(ui.knownConversationBilling(CONV), 'claude');
  ui.noteConversationBilling(CONV, 'claude-api');
  assert.equal(ui.knownConversationBilling(CONV), 'claude-api');
  assert.equal(ui.usageLimitSwitchOffered(CONV), false);
  ui.noteConversationBilling(CONV, 'deepseek');
  assert.equal(ui.knownConversationBilling(CONV), 'claude-api');
});

test('at the Claude API cap the paused chat says why it cannot move to the key', () => {
  ui.setUsageLimitConversation(CONV, {
    pause: pauseFor(CONV),
    providerType: 'claude',
    billing: billing({ switchable: { to: 'claude-api', allowed: false, code: 'CLAUDE_API_CAP_REACHED', reason: 'cap' } }),
  });
  assert.deepEqual(buttons(), [tEn('usage.limit.resumeNow'), tEn('common.action.cancel')]);
  assert.match(banner().querySelector('.usage-limit-switch-blocked').textContent, /monthly|cap is reached/);
  assert.match(ui.usageLimitSwitchBlockedText(CONV), /Claude API cap is reached/);
  // Claude API off or without a key: no line, as before.
  ui.setUsageLimitConversation(CONV, {
    pause: pauseFor(CONV),
    providerType: 'claude',
    billing: billing({ switchable: { to: 'claude-api', allowed: false, code: 'CLAUDE_API_NOT_CONFIGURED', reason: 'off' } }),
  });
  assert.equal(banner().querySelector('.usage-limit-switch-blocked'), null);
  assert.equal(ui.usageLimitSwitchBlockedText(CONV), '');
});

test('a gemini-plan pause asks rather than states, names a reset only when one is ahead, and offers Resume now', () => {
  const pause = pauseFor(CONV, { provider: 'gemini-plan', providerLabel: 'Antigravity', label: 'limit', rateLimitType: null, auto: false, resumeAt: null, resetsAt: null }); // i18n-ignore: protocol values, not shown
  ui.setUsageLimitConversation(CONV, { pause, providerType: 'gemini-plan' });
  assert.equal(banner().dataset.state, 'paused');
  assert.equal(bannerText(), '⏸ Antigravity limit reached? — resume once it has reset');
  assert.deepEqual(buttons(), [tEn('usage.limit.resumeNow'), tEn('common.action.cancel')]);
  const resetsAt = inMinutes(3 * 24 * 60);
  assert.equal(ui.usageLimitPauseText({ ...pause, resetsAt }), `⏸ Antigravity limit reached? — the last quota check named the reset: ${ui.formatUsageLimitTime(resetsAt)}`);
  assert.doesNotMatch(ui.usageLimitPauseText({ ...pause, resetsAt }), /Claude/);
});

test('a codex-plan pause says Codex, the window and when it carries on', () => {
  const resumeAt = inMinutes(90);
  const pause = pauseFor(CONV, { provider: 'codex-plan', providerLabel: 'Codex', label: '5-hour limit', rateLimitType: null, auto: true, resumeAt, resetsAt: inMinutes(89) });
  assert.equal(ui.usageLimitPauseText(pause), `⏸ Paused at the Codex 5-hour limit — carries on at ${ui.formatUsageLimitTime(resumeAt)}`);
  const weekly = { ...pause, label: 'weekly limit', auto: false, resumeAt: null, resetsAt: inMinutes(3 * 24 * 60) };
  assert.equal(ui.usageLimitPauseText(weekly), `⏸ Paused at the Codex weekly limit — resets ${ui.formatUsageLimitTime(weekly.resetsAt)}`);
  assert.doesNotMatch(ui.usageLimitPauseText(weekly), /Claude|OpenAI/);
});

test('a refused Switch says why: the relay\'s text, or its errors.* translation by code', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; setActiveLocale('en', {}); });
  const english = 'The billing switch is unavailable';
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: english, code: 'CLAUDE_BILLING_UNAVAILABLE' }), { status: 501, headers: { 'Content-Type': 'application/json' } });
  const toast = () => document.getElementById('relay-toast')?.textContent || document.getElementById('model-banner')?.textContent || '';
  const clickSwitch = async () => {
    ui.setUsageLimitConversation(CONV, { pause: pauseFor(CONV), providerType: 'claude', billing: billing() });
    [...banner().querySelectorAll('button')].find((btn) => btn.textContent === tEn('usage.limit.switchToKey')).click();
    for (let i = 0; i < 20 && !toast().trim(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  await clickSwitch();
  assert.ok(toast().includes(tEn('usage.limit.notSwitched', { reason: english })), toast());
  ui.__resetUsageLimitUiForTests();
  for (const id of ['relay-toast', 'model-banner']) { const el = document.getElementById(id); if (el) el.textContent = ''; }
  setActiveLocale('de', { 'errors.claudeBillingUnavailable': 'fixture-de', 'usage.limit.notSwitched': 'Nicht gewechselt: {reason}' });
  await clickSwitch();
  assert.ok(toast().includes('Nicht gewechselt: fixture-de'), toast());
});
