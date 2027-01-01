import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeRe, tEn } from './i18n-test-helper.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// Settings → Bots draws into the panel index.html has for it, so this runs
// against the real file. The relay is a fake fetch; no token is real.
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

const TOKEN = '123456:TEST-not-a-real-token';
const ROTATED = '123456:TEST-not-a-real-token-rotated';
const MINUTE = 60_000;
const baseBot = () => ({
  id: 'bot_aaaaaaaaaaaa',
  name: 'Home',
  username: 'home_test_bot',
  mode: 'polling',
  flags: { forwardUrgent: true, forwardAllAsks: false, forwardErrors: false, skipWhileUiOpen: false },
  chatLinked: false,
  hasToken: true,
  poll: { state: 'unauthorized', error: 'unauthorized', since: new Date(Date.now() - 3 * MINUTE).toISOString() },
  linkCode: null,
});

let bots = [];
let refuseLocale = false;
const requests = [];
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });

globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = String(opts.method || 'GET').toUpperCase();
  const body = opts.body ? JSON.parse(opts.body) : null;
  requests.push({ method, path: url.pathname, body });
  const bot = bots[0];
  if (url.pathname === '/api/bots' && method === 'GET') return reply(200, { bots });
  if (url.pathname === '/api/bots' && method === 'POST') {
    if (body.token !== TOKEN) return reply(400, { error: 'Telegram did not accept this token.', code: 'BOT_TOKEN_REJECTED' });
    bots = [{ ...baseBot(), name: body.name || 'home_test_bot', poll: { state: 'polling', error: null, since: new Date().toISOString() } }];
    return reply(201, { bot: bots[0] });
  }
  if (!bot) return reply(404, { error: 'No such bot', code: 'BOT_NOT_FOUND' });
  const base = `/api/bots/${bot.id}`;
  if (url.pathname === `${base}/link-code`) {
    if (bot.chatLinked) return reply(409, { error: 'This bot is linked to a chat already; unlink it first.', code: 'BOT_CHAT_LINKED' });
    return reply(200, { code: 'ABCD2345', expiresAt: new Date(Date.now() + 10 * MINUTE).toISOString(), username: bot.username, link: 'https://t.me/home_test_bot?start=ABCD2345' });
  }
  if (url.pathname === `${base}/unlink-chat`) { bot.chatLinked = false; return reply(200, { bot }); }
  if (url.pathname === `${base}/restart-poll`) { bot.poll = { state: 'idle', error: null, since: null }; return reply(200, { bot }); }
  if (url.pathname === `${base}/token`) {
    if (body.token !== ROTATED) return reply(409, { error: 'This token belongs to another Telegram bot; add that one as a new bot.', code: 'BOT_TOKEN_OTHER_BOT' });
    return reply(200, { bot });
  }
  const modeMatch = url.pathname.match(new RegExp(`^${base}/sessions/([^/]+)/mode$`));
  if (modeMatch && method === 'POST') {
    bot.sessions = bot.sessions.map((link) => (link.conversationId === decodeURIComponent(modeMatch[1]) ? { ...link, mode: body.mode } : link));
    return reply(200, { bot });
  }
  if (url.pathname === base && method === 'PATCH') {
    if ('locale' in body && refuseLocale) return reply(400, { error: 'Unknown language', code: 'BOT_LOCALE_INVALID' });
    if (body.flags) bot.flags = { ...bot.flags, ...body.flags };
    if ('locale' in body) bot.locale = body.locale;
    return reply(200, { bot });
  }
  if (url.pathname === base && method === 'DELETE') { bots = []; return reply(200, { ok: true }); }
  return reply(404, {});
};

const { SETTINGS_TABS } = await import('./settings-tabs.js');
const settings = await import('./bots-settings.js');

const el = (id) => document.getElementById(id);
const card = () => document.querySelector('#bots-list .bots-bot');
const action = (name) => card()?.querySelector(`[data-bot-action="${name}"]`);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const storageText = () => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });

test('the Bots tab is in the strip, its panel in the page', () => {
  assert.ok(SETTINGS_TABS.includes('bots'));
  assert.equal(el('settings-tab-bots').getAttribute('aria-controls'), 'settings-panel-bots');
  assert.equal(el('settings-panel-bots').dataset.settingsPanel, 'bots');
  assert.ok(el('bots-settings-root'));
});

test('add: the token field is a password field, emptied at once, never in storage or the page', async () => {
  settings.resetBotsSettingsForTest();
  bots = [];
  await settings.refreshBotsSection();
  assert.equal(el('bots-status').textContent, tEn('bots.list.empty'));
  const token = el('bots-add-token');
  assert.equal(token.type, 'password');
  assert.equal(token.getAttribute('autocomplete'), 'new-password');

  token.value = 'not-a-token';
  await settings.addBot();
  assert.equal(token.value, '', 'emptied after a refused form too');
  assert.match(el('bots-add-status').textContent, /not a bot token/);
  assert.equal(requests.some((request) => request.method === 'POST'), false);

  el('bots-add-name').value = 'Home';
  token.value = TOKEN;
  const added = await settings.addBot();
  assert.equal(added.id, 'bot_aaaaaaaaaaaa');
  assert.equal(token.value, '');
  assert.equal(el('bots-add-name').value, '');
  assert.deepEqual(requests.at(-1), { method: 'POST', path: '/api/bots', body: { name: 'Home', token: TOKEN } });
  assert.equal(document.body.innerHTML.includes('TEST-not-a-real'), false);
  assert.equal(storageText().includes('TEST-not-a-real'), false);
  assert.match(card().querySelector('.bots-poll-state').textContent, /Running/);
});

test('add: the token alone is enough; the name field is optional and comes after it', async () => {
  settings.resetBotsSettingsForTest();
  bots = [];
  await settings.refreshBotsSection();
  const token = el('bots-add-token');
  const name = el('bots-add-name');
  assert.ok(token.compareDocumentPosition(name) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING, 'the token field comes first');
  assert.equal(name.required, false);
  assert.match(document.querySelector('label[for="bots-add-name"]').textContent, /optional/);

  name.value = '';
  token.value = TOKEN;
  const added = await settings.addBot();
  assert.equal(added.name, 'home_test_bot');
  assert.deepEqual(requests.at(-1), { method: 'POST', path: '/api/bots', body: { token: TOKEN } });
  assert.equal(el('bots-add-status').hidden, true);
});

test('a stopped poll shows why and since when, with a Restart that calls restart-poll', async () => {
  settings.resetBotsSettingsForTest();
  bots = [baseBot()];
  await settings.refreshBotsSection();
  const state = card().querySelector('.bots-poll-state').textContent;
  assert.ok(state.startsWith(tEn('bots.poll.unauthorized')));
  assert.match(state, new RegExp(escapeRe(tEn('bots.poll.since', { ago: tEn('bots.ago.minutes', { count: 3 }) }))));
  action('restart').click();
  await settle();
  await settle();
  assert.deepEqual(requests.at(-1), { method: 'POST', path: '/api/bots/bot_aaaaaaaaaaaa/restart-poll', body: {} });
});

test('start code: the command, the t.me link and the expiry; a linked bot says "unlink first"', async () => {
  settings.resetBotsSettingsForTest();
  bots = [baseBot()];
  await settings.refreshBotsSection();
  await settings.makeStartCode(bots[0]);
  assert.equal(card().querySelector('.bots-code-input').value, '/start ABCD2345');
  const link = card().querySelector('.bots-code-link');
  assert.equal(link.getAttribute('href'), 'https://t.me/home_test_bot?start=ABCD2345');
  assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
  assert.match(card().querySelector('.bots-code-expiry').textContent, new RegExp(`^${escapeRe(tEn('bots.code.expiryMinutes', { minutes: 'X' }).split('X')[0])}`));

  // The chat links: the next read takes the code away.
  bots[0].chatLinked = true;
  await settings.refreshBotsSection();
  assert.equal(card().querySelector('.bots-code'), null);
  assert.equal(action('code'), null, 'no code button while linked');
  assert.match(card().querySelector('.bots-chat-state').textContent, /unlink this one first/);
  action('unlink').click();
  await settle();
  await settle();
  assert.deepEqual(requests.at(-1), { method: 'POST', path: '/api/bots/bot_aaaaaaaaaaaa/unlink-chat', body: {} });
  assert.ok(action('code'));
});

test('Settings closing takes the start code away', async () => {
  settings.resetBotsSettingsForTest();
  bots = [baseBot()];
  await settings.refreshBotsSection();
  await settings.makeStartCode(bots[0]);
  assert.ok(card().querySelector('.bots-code'));
  settings.clearBotStartCodes();
  assert.equal(card().querySelector('.bots-code'), null);
});

test('flags: five checkboxes, urgent on; a change sends one flag', async () => {
  settings.resetBotsSettingsForTest();
  bots = [baseBot()];
  await settings.refreshBotsSection();
  const boxes = [...card().querySelectorAll('input[type="checkbox"][data-flag]')];
  assert.deepEqual(boxes.map((box) => [box.dataset.flag, box.checked]), [
    ['forwardUrgent', true], ['forwardAllAsks', false], ['forwardApprovals', false], ['forwardErrors', false], ['skipWhileUiOpen', false],
  ]);
  boxes[1].checked = true;
  boxes[1].dispatchEvent(new window.Event('change'));
  await settle();
  await settle();
  assert.deepEqual(requests.at(-1), { method: 'PATCH', path: '/api/bots/bot_aaaaaaaaaaaa', body: { flags: { forwardAllAsks: true } } });
  assert.equal(card().querySelector('[data-flag="forwardAllAsks"]').checked, true);
});

test('language: last active device by default, then the seven languages by their own names; a change sends the locale', async () => {
  settings.resetBotsSettingsForTest();
  bots = [baseBot()];
  await settings.refreshBotsSection();
  const select = card().querySelector('select[data-bot-locale]');
  assert.equal(select.value, '');
  assert.equal(card().querySelector(`label[for="${select.id}"]`).textContent, tEn('bots.locale.label'));
  assert.deepEqual([...select.options].map((option) => [option.value, option.textContent]), [
    ['', tEn('bots.locale.lastDevice')],
    ['en', 'English'], ['de', 'Deutsch'], ['es', 'Español'], ['fr', 'Français'], ['ja', '日本語'], ['zh-CN', '简体中文'], ['zh-TW', '繁體中文'],
  ]);
  assert.equal(select.options[5].lang, 'ja');
  select.value = 'ja';
  select.dispatchEvent(new window.Event('change'));
  await settle();
  await settle();
  assert.deepEqual(requests.at(-1), { method: 'PATCH', path: '/api/bots/bot_aaaaaaaaaaaa', body: { locale: 'ja' } });
  assert.equal(card().querySelector('select[data-bot-locale]').value, 'ja');
  await settings.setLocale(bots[0], '');
  assert.deepEqual(requests.at(-1).body, { locale: '' });
  assert.equal(card().querySelector('select[data-bot-locale]').value, '');
});

test('language: a choice that is not offered sends nothing; a refused one shows the stored value again', async () => {
  settings.resetBotsSettingsForTest();
  bots = [{ ...baseBot(), locale: 'de' }];
  await settings.refreshBotsSection();
  assert.equal(card().querySelector('select[data-bot-locale]').value, 'de');
  const before = requests.length;
  assert.equal(await settings.setLocale(bots[0], 'xx'), null);
  assert.equal(requests.length, before);
  refuseLocale = true;
  try {
    assert.equal(await settings.setLocale(bots[0], 'fr'), null);
  } finally {
    refuseLocale = false;
  }
  assert.deepEqual(requests.at(-1).body, { locale: 'fr' });
  assert.equal(card().querySelector('select[data-bot-locale]').value, 'de');
});

test('linked sessions: each with its mode, every reply or agent decides; a change sends the owner\'s mode', async () => {
  settings.resetBotsSettingsForTest();
  bots = [{ ...baseBot(), sessions: [{ conversationId: 'conv-1', isDefault: true, archived: false, mode: 'all' }, { conversationId: 'conv-2', isDefault: false, archived: false, mode: 'agent' }] }];
  await settings.refreshBotsSection();
  const selects = [...card().querySelectorAll('fieldset.bots-sessions select[data-session-mode]')];
  assert.deepEqual(selects.map((select) => [select.dataset.sessionMode, select.value]), [['conv-1', 'all'], ['conv-2', 'agent']]);
  assert.deepEqual([...selects[0].options].map((option) => option.textContent), [tEn('bots.linkMode.all'), tEn('bots.linkMode.agent')]);
  selects[0].value = 'agent';
  selects[0].dispatchEvent(new window.Event('change'));
  await settle();
  await settle();
  assert.deepEqual(requests.at(-1), { method: 'POST', path: '/api/bots/bot_aaaaaaaaaaaa/sessions/conv-1/mode', body: { mode: 'agent' } });
  assert.equal(card().querySelector('[data-session-mode="conv-1"]').value, 'agent');
});

test('linked sessions: a bot without links shows none', async () => {
  settings.resetBotsSettingsForTest();
  bots = [baseBot()];
  await settings.refreshBotsSection();
  assert.equal(card().querySelectorAll('[data-session-mode]').length, 0);
});

test('replace token: write only, the field emptied on success and on a refusal', async () => {
  settings.resetBotsSettingsForTest();
  bots = [baseBot()];
  await settings.refreshBotsSection();
  let input = card().querySelector('.bots-replace-token input');
  assert.equal(input.type, 'password');
  input.value = '777777:TEST-not-a-real-token-other';
  await settings.replaceToken(bots[0], input);
  assert.equal(input.value, '');
  input = card().querySelector('.bots-replace-token input');
  input.value = ROTATED;
  await settings.replaceToken(bots[0], input);
  assert.equal(input.value, '');
  assert.deepEqual(requests.at(-1), { method: 'POST', path: '/api/bots/bot_aaaaaaaaaaaa/token', body: { token: ROTATED } });
  assert.equal(card().querySelector('.bots-replace-token input').value, '');
  assert.equal(document.body.innerHTML.includes('TEST-not-a-real'), false);
  assert.equal(storageText().includes('TEST-not-a-real'), false);
});

test('remove asks first, then deletes', async () => {
  settings.resetBotsSettingsForTest();
  bots = [baseBot()];
  await settings.refreshBotsSection();
  globalThis.confirm = () => false;
  assert.equal(await settings.removeBot(bots[0]), false);
  assert.ok(card());
  globalThis.confirm = () => true;
  assert.equal(await settings.removeBot(bots[0]), true);
  assert.equal(card(), null);
  assert.equal(el('bots-status').textContent, tEn('bots.list.empty'));
});

test('opened before the sign-in is done: the refused read is made again once the relay is connected', async () => {
  settings.resetBotsSettingsForTest();
  bots = [];
  const signedIn = globalThis.fetch;
  globalThis.fetch = async (rawUrl, opts = {}) => {
    if (new URL(String(rawUrl), 'http://localhost/').pathname === '/api/bots') {
      return reply(403, { error: 'This browser is not signed in here (the session\'s key is missing).', code: 'AUTH_SESSION_PROOF' });
    }
    return signedIn(rawUrl, opts);
  };
  try {
    await settings.refreshBotsSection();
    assert.match(el('bots-status').textContent, new RegExp(`^${escapeRe(tEn('bots.list.loadFailed', { error: '' }))}`));
  } finally {
    globalThis.fetch = signedIn;
  }
  const before = requests.length;
  window.dispatchEvent(new window.CustomEvent('oar:relay-connected'));
  for (let i = 0; i < 5 && el('bots-status').textContent !== tEn('bots.list.empty'); i += 1) await settle();
  assert.equal(el('bots-status').textContent, tEn('bots.list.empty'));
  assert.equal(requests.slice(before).filter((request) => request.path === '/api/bots').length, 1);

  // Read once and fine: a later connect reads nothing more.
  const after = requests.length;
  window.dispatchEvent(new window.CustomEvent('oar:relay-connected'));
  await settle();
  assert.equal(requests.length, after);
});

test('a connect before Settings → Bots was opened reads no bots', async () => {
  settings.resetBotsSettingsForTest();
  const before = requests.length;
  window.dispatchEvent(new window.CustomEvent('oar:relay-connected'));
  await settle();
  assert.equal(requests.length, before);
});

// The value index.html's own rules give `node` for `prop`: the last matching
// declaration in source order (the rules below come after the ones they
// override and are at least as specific, so source order decides here).
function declared(node, prop) {
  let value = '';
  const walk = (rules) => {
    for (const rule of rules) {
      if (rule.cssRules && !rule.selectorText) { walk(rule.cssRules); continue; }
      if (!rule.selectorText) continue;
      let hit = false;
      try { hit = node.matches(rule.selectorText); } catch { hit = false; }
      const set = hit ? rule.style.getPropertyValue(prop) : '';
      if (set) value = set;
    }
  };
  for (const sheet of document.styleSheets) walk(sheet.cssRules);
  return value.trim();
}

async function linkedBot() {
  settings.resetBotsSettingsForTest();
  bots = [{ ...baseBot(), chatLinked: true }];
  await settings.refreshBotsSection();
}

test('layout: the name line takes no extra height', async () => {
  await linkedBot();
  // In the column card a 14em flex basis is a 14em tall gap under the name.
  assert.equal(declared(card().querySelector('.security-session-info'), 'flex'), '0 0 auto');
});

test('layout: the add form\'s token field looks like its name field', async () => {
  await linkedBot();
  const name = el('bots-add-name');
  const token = el('bots-add-token');
  for (const prop of ['background', 'color', 'border', 'border-radius', 'padding', 'width']) {
    assert.ok(declared(name, prop), `the name field has ${prop}`);
    assert.equal(declared(token, prop), declared(name, prop), `the add form's token field ${prop}`);
  }
  // The replace field keeps its own row's look, not the 260px width.
  assert.equal(declared(card().querySelector('.bots-replace-token input'), 'width'), '');
});

test('layout: "Send to Telegram" is no boxed fieldset', async () => {
  await linkedBot();
  const flags = card().querySelector('fieldset.bots-flags');
  assert.match(declared(flags, 'border'), /^(0|0px|none)\b/);
  assert.equal(declared(flags, 'padding'), '0px');
  assert.equal(declared(flags, 'width'), '100%');
});
