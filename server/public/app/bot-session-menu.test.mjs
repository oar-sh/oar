import test from 'node:test';
import assert from 'node:assert/strict';
import { tEn } from './i18n-test-helper.mjs';

// The menu's English, read from the catalog: a bot's line and its entries.
const st = (bot, ...parts) => tEn('bots.menu.botState', { bot, state: parts.map((key) => tEn(key)).join(', ') });
const entry = (key) => (bot) => (bot ? tEn(`bots.menu.${key}Named`, { bot }) : tEn(`bots.menu.${key}`));
const L = Object.fromEntries(['isDefault', 'makeDefault', 'modeAll', 'modeAgent', 'unlink', 'link'].map((key) => [key, entry(key)]));
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// The module's app instance wires the ︙ entry when it loads and reads
// GET /api/bots only when a menu opens: the page is index.html in JSDOM and
// the relay a fake fetch.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Event = dom.window.Event;
globalThis.CustomEvent = dom.window.CustomEvent;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const nativeSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
  const timer = nativeSetInterval(...args);
  timer?.unref?.();
  return timer;
};

const bot = (id, name, sessions = []) => ({ id, name, username: `${id}_test_bot`, sessions });
let relayBots = [bot('bot_a', 'Phone', [{ conversationId: 'conv-1', isDefault: true }])];
const requests = [];
globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = String(opts.method || 'GET').toUpperCase();
  requests.push({ method, path: url.pathname });
  const reply = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body), headers: new Headers() });
  if (url.pathname === '/api/bots' && method === 'GET') return reply(200, { bots: relayBots });
  return reply(404, { error: 'not faked' });
};

const menu = await import('./bot-session-menu.mjs');
const { MENU_SEPARATOR } = await import('./context-menu.mjs');
const {
  BOT_ACTIONS_MENU_ENTRY_ID,
  BOT_SESSIONS_MENU_ENTRY_ID,
  BOT_SESSIONS_MENU_LABEL,
  REFRESH_AFTER_MS,
  botEntries,
  botLinkState,
  botListMenuItems,
  botSessionRequest,
  createBotSessionMenu,
  describeBotForConversation,
  rowMenuBotEntries,
} = menu;

const labels = (items) => items.map((item) => (item === MENU_SEPARATOR ? '—' : item.label));
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('botLinkState and the second menu\'s line', () => {
  const linked = bot('bot_a', 'Phone', [{ conversationId: 'conv-1', isDefault: true }, { conversationId: 'conv-2', isDefault: false }]);
  assert.deepEqual(botLinkState(linked, 'conv-1'), { linked: true, isDefault: true, mode: 'all' });
  assert.deepEqual(botLinkState(linked, 'conv-2'), { linked: true, isDefault: false, mode: 'all' });
  assert.deepEqual(botLinkState(linked, 'conv-3'), { linked: false, isDefault: false, mode: 'all' });
  assert.deepEqual(botLinkState({}, 'conv-1'), { linked: false, isDefault: false, mode: 'all' });
  assert.equal(describeBotForConversation(linked, 'conv-1'), st('Phone', 'bots.menu.linked', 'bots.menu.defaultSession'));
  assert.equal(describeBotForConversation(linked, 'conv-2'), st('Phone', 'bots.menu.linked'));
  assert.equal(describeBotForConversation({ id: 'bot_x', username: 'x_bot' }, 'conv-2'), st('@x_bot', 'bots.menu.notLinked'));
  // Skip while archived: a link it keeps says so; no link, nothing to skip.
  assert.equal(describeBotForConversation(linked, 'conv-1', { archived: true }), st('Phone', 'bots.menu.linked', 'bots.menu.defaultSession', 'bots.menu.skippedArchived'));
  assert.equal(describeBotForConversation(linked, 'conv-2', { archived: true }), st('Phone', 'bots.menu.linked', 'bots.menu.skippedArchived'));
  assert.equal(describeBotForConversation(linked, 'conv-3', { archived: true }), st('Phone', 'bots.menu.notLinked'));
  assert.deepEqual(labels(botEntries(linked, { id: 'conv-1', archived: true }, () => {})), [`${L.isDefault('Phone')} ${tEn('bots.menu.skippedArchivedNote')}`, L.modeAgent('Phone'), L.unlink('Phone')]);
  assert.deepEqual(labels(botListMenuItems([linked], { id: 'conv-2', archived: true }, () => {})), [st('Phone', 'bots.menu.linked', 'bots.menu.skippedArchived'), L.makeDefault(), L.modeAgent(), L.unlink()]);
});

test('botEntries: link; default note or make default; unlink; archived conversations are not linked', () => {
  const calls = [];
  const act = (kind, b) => calls.push(`${kind}:${b.id}`);
  const b = bot('bot_a', 'Phone', [{ conversationId: 'conv-1', isDefault: true }, { conversationId: 'conv-2', isDefault: false }]);

  const notLinked = botEntries(b, { id: 'conv-3' }, act);
  assert.deepEqual(labels(notLinked), [L.link('Phone')]);
  notLinked[0].onSelect();
  assert.deepEqual(botEntries(b, { id: 'conv-3', archived: true }, act), []);

  const isDefault = botEntries(b, { id: 'conv-1' }, act);
  assert.deepEqual(labels(isDefault), [L.isDefault('Phone'), L.modeAgent('Phone'), L.unlink('Phone')]);
  assert.equal(isDefault[0].note, true);
  isDefault[2].onSelect();

  const other = botEntries(b, { id: 'conv-2' }, act, { named: false });
  assert.deepEqual(labels(other), [L.makeDefault(), L.modeAgent(), L.unlink()]);
  assert.equal(other[0].disabled, false);
  other[0].onSelect();
  assert.equal(botEntries(b, { id: 'conv-2', archived: true }, act)[0].disabled, true);
  assert.deepEqual(calls, ['link:bot_a', 'unlink:bot_a', 'default:bot_a']);
});

test('rowMenuBotEntries: none without bots, one bot inline, several behind "Telegram bots…"', () => {
  const act = () => {};
  let opened = 0;
  const openList = () => { opened += 1; };
  assert.deepEqual(rowMenuBotEntries([], { id: 'conv-1' }, { act, openList }), []);
  assert.deepEqual(rowMenuBotEntries(null, { id: 'conv-1' }, { act, openList }), []);
  assert.deepEqual(labels(rowMenuBotEntries([bot('bot_a', 'Phone')], { id: 'conv-1' }, { act, openList })), [L.link('Phone'), '—']);
  // An archived conversation with one bot it is not linked to: nothing, not a lone separator.
  assert.deepEqual(rowMenuBotEntries([bot('bot_a', 'Phone')], { id: 'conv-1', archived: true }, { act, openList }), []);
  const several = rowMenuBotEntries([bot('bot_a', 'Phone'), bot('bot_b', 'Tablet')], { id: 'conv-1' }, { act, openList });
  assert.deepEqual(labels(several), [BOT_SESSIONS_MENU_LABEL, '—']);
  assert.equal(several[0].id, BOT_SESSIONS_MENU_ENTRY_ID);
  several[0].onSelect();
  assert.equal(opened, 1);
});

test('botListMenuItems: per bot its line and its entries, separated', () => {
  const items = botListMenuItems([
    bot('bot_a', 'Phone', [{ conversationId: 'conv-1', isDefault: true }]),
    bot('bot_b', 'Tablet', [{ conversationId: 'conv-1', isDefault: false }]),
    bot('bot_c', 'Watch'),
  ], { id: 'conv-1' }, () => {});
  assert.deepEqual(labels(items), [
    st('Phone', 'bots.menu.linked', 'bots.menu.defaultSession'), L.modeAgent(), L.unlink(),
    '—',
    st('Tablet', 'bots.menu.linked'), L.makeDefault(), L.modeAgent(), L.unlink(),
    '—',
    st('Watch', 'bots.menu.notLinked'), L.link(),
  ]);
});

// platform-agnostic: these are URL routes, never file paths.
test('botSessionRequest: the three routes, ids encoded', () => {
  assert.deepEqual(botSessionRequest('link', 'bot_a', 'conv 1'), { method: 'POST', url: '/api/bots/bot_a/sessions/conv%201', body: '{}' });
  assert.deepEqual(botSessionRequest('unlink', 'bot_a', 'conv-1'), { method: 'DELETE', url: '/api/bots/bot_a/sessions/conv-1', body: undefined });
  assert.deepEqual(botSessionRequest('default', 'bot_a', 'conv-1'), { method: 'POST', url: '/api/bots/bot_a/sessions/conv-1/default', body: '{}' });
  assert.deepEqual(botSessionRequest('mode-agent', 'bot_a', 'conv-1'), { method: 'POST', url: '/api/bots/bot_a/sessions/conv-1/mode', body: '{"mode":"agent"}' });
  assert.deepEqual(botSessionRequest('mode-all', 'bot_a', 'conv-1'), { method: 'POST', url: '/api/bots/bot_a/sessions/conv-1/mode', body: '{"mode":"all"}' });
  assert.throws(() => botSessionRequest('drop', 'bot_a', 'conv-1'), /unknown bot action/);
});

function fakes(initial) {
  const state = { bots: initial, calls: [], menus: [], notices: [], fail: null, clock: 1_000_000 };
  const instance = createBotSessionMenu({
    fetchJson: async (url, init = {}) => {
      state.calls.push(`${init.method || 'GET'} ${url}`);
      if (state.fail) throw new Error(state.fail);
      if (url === '/api/bots') return { bots: state.bots };
      const match = /^\/api\/bots\/([^/]+)\/sessions\/([^/]+)(\/default)?$/.exec(url);
      const target = state.bots.find((b) => b.id === match[1]);
      const conv = decodeURIComponent(match[2]);
      if (init.method === 'DELETE') target.sessions = target.sessions.filter((s) => s.conversationId !== conv);
      else if (match[3]) target.sessions = target.sessions.map((s) => ({ ...s, isDefault: s.conversationId === conv }));
      else target.sessions = [...target.sessions, { conversationId: conv, isDefault: !target.sessions.length }];
      return { bot: structuredClone(target) };
    },
    openMenu: (x, y, items, options) => { state.menus.push({ x, y, items, options }); return { x, y }; },
    notify: (text) => state.notices.push(text),
    getConversation: (id) => (id === 'conv-old' ? { id, archived: true } : { id }),
    now: () => state.clock,
  });
  return { state, instance };
}

test('the factory: row entries after a read; a link changes the next menu; failures are told', async () => {
  const { state, instance } = fakes([bot('bot_a', 'Phone')]);
  assert.deepEqual(instance.rowItems('conv-1', { id: 'conv-1' }), [], 'nothing read yet');
  await settle();
  assert.deepEqual(state.calls, ['GET /api/bots']);
  const row = instance.rowItems('conv-1', { id: 'conv-1' });
  assert.deepEqual(labels(row), [L.link('Phone'), '—']);
  row[0].onSelect();
  await settle();
  assert.equal(state.calls.at(-1), 'POST /api/bots/bot_a/sessions/conv-1');
  assert.deepEqual(labels(instance.rowItems('conv-1', { id: 'conv-1' })), [L.isDefault('Phone'), L.modeAgent('Phone'), L.unlink('Phone'), '—']);

  // Fresh enough: no second read inside REFRESH_AFTER_MS; after it one.
  const reads = () => state.calls.filter((c) => c === 'GET /api/bots').length;
  assert.equal(reads(), 1);
  state.clock += REFRESH_AFTER_MS;
  instance.rowItems('conv-1', { id: 'conv-1' });
  await settle();
  assert.equal(reads(), 2);

  state.fail = 'This conversation is not linked to the bot.';
  assert.equal(await instance.act('default', state.bots[0], 'conv-9'), null);
  assert.deepEqual(state.notices, ['This conversation is not linked to the bot.']);
});

test('a read that started before a link and answers after it does not undo the link', async () => {
  const held = [];
  const linked = bot('bot_a', 'Phone', [{ conversationId: 'conv-1', isDefault: true }]);
  const instance = createBotSessionMenu({
    fetchJson: async (url, init = {}) => {
      if (url === '/api/bots') return new Promise((resolve) => held.push(resolve));
      assert.equal(`${init.method} ${url}`, 'POST /api/bots/bot_a/sessions/conv-1');
      return { bot: linked };
    },
    openMenu: () => null,
    getConversation: (id) => ({ id }),
    now: () => 1_000_000,
  });
  const read = instance.refresh();
  assert.equal(held.length, 1);
  await instance.act('link', bot('bot_a', 'Phone'), 'conv-1');
  // The read answers with the list as the relay had it before the link.
  held[0]({ bots: [bot('bot_a', 'Phone')] });
  await read;
  assert.deepEqual(labels(instance.rowItems('conv-1', { id: 'conv-1' })), [L.isDefault('Phone'), L.modeAgent('Phone'), L.unlink('Phone'), '—']);

  // A read that starts after the link still lands.
  const next = instance.refresh();
  held.at(-1)({ bots: [linked, bot('bot_b', 'Tablet')] });
  await next;
  assert.deepEqual(instance.bots().map((entry) => entry.id), ['bot_a', 'bot_b']);
});

test('several bots: the second menu opens where the pointer went down, read fresh', async () => {
  const { state, instance } = fakes([bot('bot_a', 'Phone', [{ conversationId: 'conv-1', isDefault: true }]), bot('bot_b', 'Tablet')]);
  await instance.refresh();
  instance.notePoint(120, 340);
  const row = instance.rowItems('conv-1', { id: 'conv-1' });
  assert.deepEqual(labels(row), [BOT_SESSIONS_MENU_LABEL, '—']);
  state.bots[1].sessions = [{ conversationId: 'conv-1', isDefault: true }];
  row[0].onSelect();
  await settle();
  await settle();
  const opened = state.menus.at(-1);
  assert.deepEqual([opened.x, opened.y, opened.options.label], [120, 340, tEn('bots.menu.title')]);
  assert.deepEqual(labels(opened.items), [
    st('Phone', 'bots.menu.linked', 'bots.menu.defaultSession'), L.modeAgent(), L.unlink(), '—',
    st('Tablet', 'bots.menu.linked', 'bots.menu.defaultSession'), L.modeAgent(), L.unlink(),
  ]);
  opened.items.at(-1).onSelect();
  await settle();
  assert.equal(state.calls.at(-1), 'DELETE /api/bots/bot_b/sessions/conv-1');
});

test('the ︙ path: hidden without bots or a conversation; opens under its trigger', async () => {
  const { state, instance } = fakes([]);
  await instance.refresh();
  assert.deepEqual(instance.actionsEntry('conv-1'), { id: BOT_ACTIONS_MENU_ENTRY_ID, label: BOT_SESSIONS_MENU_LABEL, hidden: true });
  assert.equal(await instance.openAtElement('conv-1', null), null);
  assert.deepEqual(state.notices, [tEn('bots.menu.noBots')]);

  state.bots = [bot('bot_a', 'Phone')];
  await instance.refresh();
  assert.equal(instance.actionsEntry('conv-1').hidden, false);
  assert.equal(instance.actionsEntry('').hidden, true);
  const trigger = { getBoundingClientRect: () => ({ left: 300, bottom: 48 }) };
  await instance.openAtElement('conv-old', trigger);
  const opened = state.menus.at(-1);
  assert.deepEqual([opened.x, opened.y], [300, 52]);
  // conv-old is archived (getConversation): the bot is listed, not offered.
  assert.deepEqual(labels(opened.items), [st('Phone', 'bots.menu.notLinked')]);
});

test('the ︙ entry in the markup: after "Session group…", hidden until decided', () => {
  const entries = [...document.querySelectorAll('#chat-actions-menu .chat-actions-menu-item')].map((node) => node.id);
  assert.equal(entries[entries.indexOf(BOT_ACTIONS_MENU_ENTRY_ID) - 1], 'chat-menu-group');
  const entry = document.getElementById(BOT_ACTIONS_MENU_ENTRY_ID);
  assert.equal(entry.textContent, `🤖 ${BOT_SESSIONS_MENU_LABEL}`);
  assert.equal(entry.hasAttribute('hidden'), true);
});

test('the ︙ entry: kept in step with the conversation, the bots and the menu opening; a tap opens the bots under ︙', async () => {
  const page = new JSDOM(indexHtml, { url: 'http://localhost/' }).window;
  const doc = page.document;
  const { state, instance } = fakes([]);
  let convId = '';
  let convListener = null;
  const bound = [];
  const wired = menu.wireBotActionsMenu(instance, {
    documentRef: doc,
    conversationId: () => convId,
    conversationOf: (id) => ({ id }),
    bind: (element, handler) => bound.push({ element, handler }),
    onConversationChange: (listener) => { convListener = listener; },
    MutationObserverImpl: page.MutationObserver,
  });
  const entry = doc.getElementById(BOT_ACTIONS_MENU_ENTRY_ID);
  const actions = doc.getElementById('chat-actions-menu');
  assert.ok(wired);
  assert.equal(bound[0].element, entry);
  assert.equal(entry.hidden, true, 'no conversation open');

  // Wiring reads nothing; a read lands as an open ︙ would start it.
  await instance.refresh();
  convId = 'conv-1';
  convListener('conv-1');
  assert.equal(entry.hidden, true, 'no bots');
  state.bots = [bot('bot_a', 'Phone')];
  await instance.refresh();
  assert.deepEqual([entry.hidden, entry.disabled, entry.tabIndex, entry.getAttribute('aria-hidden')], [false, false, 0, null]);

  convId = '';
  convListener('');
  assert.deepEqual([entry.hidden, entry.disabled, entry.getAttribute('aria-hidden')], [true, true, 'true']);

  // Opening ︙ decides again from the conversation of that moment.
  convId = 'conv-1';
  actions.hidden = true;
  await settle();
  actions.hidden = false;
  await settle();
  assert.equal(entry.hidden, false);

  doc.getElementById('chat-actions-menu-btn').getBoundingClientRect = () => ({ left: 200, bottom: 40 });
  bound[0].handler(new page.Event('click'));
  assert.equal(actions.hidden, true, 'the tap closes ︙');
  await settle();
  await settle();
  const opened = state.menus.at(-1);
  assert.deepEqual([opened.x, opened.y, opened.options.label], [200, 44, tEn('bots.menu.title')]);
  assert.deepEqual(labels(opened.items), [st('Phone', 'bots.menu.notLinked'), L.link()]);

  // Missing markup: nothing is wired.
  assert.equal(menu.wireBotActionsMenu(instance, { documentRef: new JSDOM('<p></p>').window.document }), null);
  page.close();
});

test('the ︙ entry, lazily: no markup or an entry without a dataset wires nothing and reads no bots', () => {
  let created = 0;
  const factory = () => { created += 1; return fakes([]).instance; };
  const noop = () => {};
  assert.equal(menu.wireBotActionsMenu(factory, { documentRef: new JSDOM('<p></p>').window.document, onConversationChange: noop }), null);
  assert.equal(created, 0, 'no menu: no instance, so no GET /api/bots');
  const bare = { getElementById: (id) => (id === BOT_ACTIONS_MENU_ENTRY_ID ? {} : id === 'chat-actions-menu' ? { hidden: true } : null) };
  assert.equal(menu.wireBotActionsMenu(factory, { documentRef: bare, onConversationChange: noop, MutationObserverImpl: null }), null, 'no dataset: no throw');
  assert.equal(created, 0);
  const page = new JSDOM(indexHtml, { url: 'http://localhost/' }).window;
  assert.ok(menu.wireBotActionsMenu(factory, { documentRef: page.document, bind: noop, onConversationChange: noop, MutationObserverImpl: null }));
  assert.equal(created, 1, 'the entry is there: the instance is made');
  page.close();
});

test('the app instance: wired on load without a read; the first menu reads the relay and the next is filled', async () => {
  await settle();
  await settle();
  const botReads = () => requests.filter((r) => r.method === 'GET' && r.path === '/api/bots').length;
  assert.equal(botReads(), 0, 'no menu opened: no GET /api/bots');
  menu.botSessionMenuItems('conv-1', { id: 'conv-1' });
  await settle();
  await settle();
  assert.equal(botReads(), 1);
  assert.deepEqual(labels(menu.botSessionMenuItems('conv-1', { id: 'conv-1' })), [L.isDefault('Phone'), L.modeAgent('Phone'), L.unlink('Phone'), '—']);
  assert.equal(menu.botActionsMenuEntry('conv-1').hidden, false);
  // The app's ︙ entry is wired; with no conversation open it stays hidden.
  const entry = document.getElementById(BOT_ACTIONS_MENU_ENTRY_ID);
  assert.equal(entry.dataset.menuTapBound, '1');
  assert.equal(entry.hidden, true);
  relayBots = [];
});

test('the mode entry: agent decides or every reply, by the link\'s mode; the line says agent decides', () => {
  const calls = [];
  const act = (kind, b) => calls.push(`${kind}:${b.id}`);
  const b = bot('bot_a', 'Phone', [{ conversationId: 'conv-1', isDefault: true, mode: 'agent' }, { conversationId: 'conv-2', isDefault: false, mode: 'all' }]);
  assert.equal(botLinkState(b, 'conv-1').mode, 'agent');
  assert.equal(describeBotForConversation(b, 'conv-1'), st('Phone', 'bots.menu.linked', 'bots.menu.defaultSession', 'bots.menu.agentDecides'));
  const agent = botEntries(b, { id: 'conv-1' }, act);
  assert.deepEqual(labels(agent), [L.isDefault('Phone'), L.modeAll('Phone'), L.unlink('Phone')]);
  agent[1].onSelect();
  botEntries(b, { id: 'conv-2' }, act)[1].onSelect();
  assert.deepEqual(calls, ['mode-all:bot_a', 'mode-agent:bot_a']);
});
