import test from 'node:test';
import assert from 'node:assert/strict';
import { tEn } from './i18n-test-helper.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// Settings → Bots, the inbound mode switch (slice 7), against the real
// index.html. The relay is a fake fetch; no token is real.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.HTMLInputElement = dom.window.HTMLInputElement;
globalThis.Event = dom.window.Event;
globalThis.CustomEvent = dom.window.CustomEvent;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
globalThis.confirm = () => true;

const nativeSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
  const timer = nativeSetInterval(...args);
  timer?.unref?.();
  return timer;
};

const baseBot = () => ({
  id: 'bot_aaaaaaaaaaaa',
  name: 'Home',
  username: 'home_test_bot',
  mode: 'polling',
  flags: { forwardUrgent: true, forwardAllAsks: false, forwardErrors: false, skipWhileUiOpen: false },
  chatLinked: true,
  hasToken: true,
  poll: { state: 'polling', error: null, since: new Date().toISOString() },
  linkCode: null,
});

let bots = [];
let refuseMode = null;
const requests = [];
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });

globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = String(opts.method || 'GET').toUpperCase();
  const body = opts.body ? JSON.parse(opts.body) : null;
  requests.push({ method, path: url.pathname, body });
  if (url.pathname === '/api/bots' && method === 'GET') return reply(200, { bots });
  const bot = bots[0];
  if (bot && url.pathname === `/api/bots/${bot.id}/mode` && method === 'POST') {
    if (refuseMode) return reply(refuseMode.status, refuseMode.body);
    bot.mode = body.mode;
    bot.poll = body.mode === 'webhook' ? { state: 'stopped', error: 'webhook_mode', since: null } : { state: 'idle', error: null, since: null };
    return reply(200, { bot });
  }
  return reply(404, {});
};

const view = await import('./bots-settings-view.mjs');
const settings = await import('./bots-settings.js');

const card = () => document.querySelector('#bots-list .bots-bot');
const action = (name) => card()?.querySelector(`[data-bot-action="${name}"]`);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('describeInboundMode: polling by default, webhook says so; a bot without a token cannot switch', () => {
  assert.deepEqual(
    (({ mode, switchTo, switchLabel, canSwitch }) => ({ mode, switchTo, switchLabel, canSwitch }))(view.describeInboundMode(baseBot())),
    { mode: 'polling', switchTo: 'webhook', switchLabel: tEn('bots.mode.switchToWebhook'), canSwitch: true },
  );
  const hook = view.describeInboundMode({ ...baseBot(), mode: 'webhook' });
  assert.equal(hook.mode, 'webhook');
  assert.equal(hook.switchTo, 'polling');
  assert.match(hook.text, /Webhook/);
  assert.equal(view.describeInboundMode({ mode: 'odd' }).mode, 'polling');
  assert.equal(view.describeInboundMode(null).canSwitch, false);
  assert.equal(view.describeInboundMode({ ...baseBot(), hasToken: false }).canSwitch, false);
});

test('modeRequest: polling or webhook, nothing else', () => {
  assert.deepEqual(view.modeRequest('webhook'), { mode: 'webhook' });
  assert.deepEqual(view.modeRequest('polling'), { mode: 'polling' });
  for (const mode of ['', 'push', null, undefined, 'WEBHOOK']) assert.equal(view.modeRequest(mode), null);
});

test('the switch posts the mode, and the card then shows webhook mode with a way back', async () => {
  settings.resetBotsSettingsForTest();
  bots = [baseBot()];
  await settings.refreshBotsSection();
  assert.equal(card().querySelector('.bots-mode').dataset.mode, 'polling');
  assert.equal(action('mode').textContent, tEn('bots.mode.switchToWebhook'));
  action('mode').click();
  await settle();
  await settle();
  assert.deepEqual(requests.at(-1), { method: 'POST', path: '/api/bots/bot_aaaaaaaaaaaa/mode', body: { mode: 'webhook' } });
  assert.equal(card().querySelector('.bots-poll').dataset.pollKind, 'webhook');
  assert.match(card().querySelector('.bots-poll-state').textContent, /Webhook/);
  assert.equal(action('restart'), null, 'no poll restart in webhook mode');
  assert.equal(action('mode').textContent, tEn('bots.mode.switchToPolling'));
  action('mode').click();
  await settle();
  await settle();
  assert.deepEqual(requests.at(-1).body, { mode: 'polling' });
  assert.equal(card().querySelector('.bots-mode').dataset.mode, 'polling');
});

test('a refused switch leaves the card as it was; a bot without a token shows no switch', async () => {
  settings.resetBotsSettingsForTest();
  bots = [baseBot()];
  await settings.refreshBotsSection();
  refuseMode = { status: 409, body: { error: 'Webhook mode needs the relay\'s public https address.', code: 'BOT_WEBHOOK_URL_NOT_HTTPS' } };
  try {
    assert.equal(await settings.setMode(bots[0], 'webhook'), null);
  } finally {
    refuseMode = null;
  }
  assert.equal(card().querySelector('.bots-mode').dataset.mode, 'polling');
  assert.equal(action('mode').disabled, false);
  assert.equal(await settings.setMode(bots[0], 'push'), null);
  assert.notEqual(requests.at(-1).body?.mode, 'push');

  settings.resetBotsSettingsForTest();
  bots = [{ ...baseBot(), hasToken: false }];
  await settings.refreshBotsSection();
  assert.equal(action('mode'), null);
});
