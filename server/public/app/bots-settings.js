// Settings → Bots (docs/plans/bot-interface.md, slice 3): the relay's
// Telegram bots. Add one (its token; the name from Telegram unless one is
// typed), make a start code and its t.me
// link, see whether the bot polls and restart a stopped poll, set its four
// notice flags and what each linked session sends (every reply, or what its
// agent decides), replace its token, unlink its chat, remove it.
//
// Every route here is the person's. A token is typed into a password field,
// read once when the form is sent, and the field is emptied at that moment:
// it is not kept in this module, not stored in the browser, and the relay
// never sends one back. A start code is kept only while it can be used: it
// goes when it expires, when the chat is linked, and when Settings closes.
// What the bots show (names, usernames, errors) goes into the page as text.

import { IS_SHARED_VIEW, conversations, showTransientRelayNotice } from './store.js';
import { apiFetchOrThrow } from './api-client.js';
import { SETTINGS_TAB_SHOWN_EVENT } from './settings-tabs.js';
import { t } from './i18n-core.mjs';
import {
  BOT_LINK_MODE_HELP,
  BOT_LINK_MODE_OPTIONS,
  botFlagValues,
  botLocaleOptions,
  botLocaleValue,
  chatLinkAction,
  describeBot,
  describeCodeExpiry,
  describeInboundMode,
  describePoll,
  flagRequest,
  linkedSessionRows,
  localeRequest,
  modeRequest,
  newBotRequest,
  sessionModeRequest,
  startCodeFrom,
  validateBotToken,
} from './bots-settings-view.mjs';

const TICK_MS = 1_000;
// While a start code is up, the list is read again this often to see the link.
const LINKED_CHECK_EVERY_TICKS = 5;

let bots = [];
let loaded = false;
let loadError = '';
// botId → { code, link, expiresAt }
const codes = new Map();
const busy = new Set();
let tickTimer = null;
let ticks = 0;
let formBound = false;

function el(id) {
  return document.getElementById(id);
}

function toText(value) {
  return String(value ?? '').trim();
}

function make(tag, { className = '', text = '', attrs = {} } = {}) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

function button(label, onClick, { disabled = false, className = '', action = '' } = {}) {
  const node = make('button', { className: `summary-btn${className ? ` ${className}` : ''}`, text: label, attrs: { type: 'button' } });
  node.disabled = disabled;
  if (action) node.dataset.botAction = action;
  node.addEventListener('click', (event) => {
    event.preventDefault();
    void onClick();
  });
  return node;
}

// A token field: a password input the browser does not offer to save or fill.
function tokenInput(id, label) {
  const input = make('input', {
    className: 'bots-token-input',
    attrs: { id, type: 'password', autocomplete: 'new-password', spellcheck: 'false', 'aria-label': label, placeholder: '123456:ABC…' },
  });
  input.dataset.lpignore = 'true';
  return input;
}

/** Reads a token field once and empties it, so the value is not left in the page. */
function takeToken(input) {
  const value = String(input?.value ?? '');
  if (input) input.value = '';
  return value;
}

function setStatus(node, state, text) {
  if (!node) return;
  node.textContent = text || '';
  node.hidden = !text;
  if (state) node.dataset.state = state;
  else delete node.dataset.state;
}

// ─── The add form (drawn once, kept between renders) ─────────────────────────

function buildAddForm() {
  const section = make('section', { className: 'settings-section', attrs: { id: 'bots-add-section', 'aria-labelledby': 'bots-add-title' } });
  section.append(
    make('h3', { className: 'settings-section-title', text: t('bots.add.title', 'Add a Telegram bot'), attrs: { id: 'bots-add-title' } }),
    make('div', { className: 'settings-help', text: t('bots.add.help', 'Make a bot with @BotFather in Telegram and paste its token here. The relay checks it with Telegram, names the bot as Telegram does, and keeps the token in its secrets file; it is never shown again.') }),
  );
  const tokenRow = make('div', { className: 'settings-row settings-gap' });
  tokenRow.append(make('label', { text: t('bots.add.token', 'Bot token'), attrs: { for: 'bots-add-token' } }), tokenInput('bots-add-token', t('bots.add.token', 'Bot token')));
  const nameRow = make('div', { className: 'settings-row settings-gap-sm' });
  nameRow.append(
    make('label', { text: t('bots.add.name', 'Name (optional)'), attrs: { for: 'bots-add-name' } }),
    make('input', { attrs: { id: 'bots-add-name', type: 'text', maxlength: '60', autocomplete: 'off', spellcheck: 'false', placeholder: t('bots.add.namePlaceholder', 'The name in Telegram') } }),
  );
  const actions = make('div', { className: 'security-actions settings-gap' });
  actions.append(button(t('bots.add.button', 'Add bot'), () => addBot(), { action: 'add' }));
  const status = make('div', { className: 'settings-help settings-provider-status', attrs: { id: 'bots-add-status', role: 'status', 'aria-live': 'polite' } });
  status.hidden = true;
  section.append(tokenRow, nameRow, actions, status);
  return section;
}

function ensureLayout() {
  const root = el('bots-settings-root');
  if (!root) return null;
  if (!formBound) {
    root.textContent = '';
    const listSection = make('section', { className: 'settings-section', attrs: { id: 'bots-list-section', 'aria-labelledby': 'bots-list-title' } });
    listSection.append(
      make('h3', { className: 'settings-section-title', text: t('bots.list.title', 'Bots'), attrs: { id: 'bots-list-title' } }),
      make('div', { attrs: { id: 'bots-list' } }),
      make('div', { className: 'settings-help settings-provider-status', attrs: { id: 'bots-status', role: 'status', 'aria-live': 'polite' } }),
    );
    root.append(buildAddForm(), listSection);
    formBound = true;
  }
  return root;
}

// ─── One bot ────────────────────────────────────────────────────────────────

function buildPollPart(bot, now) {
  if (describeInboundMode(bot).mode === 'webhook') return buildWebhookPart(bot);
  const poll = describePoll(bot, now);
  const part = make('div', { className: 'bots-poll settings-gap-xs' });
  part.dataset.pollKind = poll.kind;
  const line = make('div', { className: 'settings-help bots-poll-state', text: poll.text });
  part.append(line);
  if (poll.canRestart) {
    const key = `restart:${bot.id}`;
    part.append(button(busy.has(key) ? t('bots.poll.restarting', 'Restarting…') : t('bots.poll.restart', 'Restart polling'), () => restartPoll(bot), { disabled: busy.has(key), action: 'restart' }));
  }
  part.append(buildModeSwitch(bot));
  return part;
}

// ─── Inbound mode (slice 7) ─────────────────────────────────────────────────

function buildModeSwitch(bot) {
  const mode = describeInboundMode(bot);
  const row = make('div', { className: 'security-actions bots-mode' });
  row.dataset.mode = mode.mode;
  if (mode.canSwitch) {
    const key = `mode:${bot.id}`;
    const control = button(busy.has(key) ? t('bots.mode.switching', 'Switching…') : mode.switchLabel, () => setMode(bot, mode.switchTo), { disabled: busy.has(key), action: 'mode' });
    control.title = mode.help;
    row.append(control);
  }
  return row;
}

// In webhook mode the bot does not poll: this stands in for the poll's line.
function buildWebhookPart(bot) {
  const part = make('div', { className: 'bots-poll settings-gap-xs' });
  part.dataset.pollKind = 'webhook';
  part.append(make('div', { className: 'settings-help bots-poll-state', text: describeInboundMode(bot).text }), buildModeSwitch(bot));
  return part;
}

export async function setMode(bot, mode) {
  const body = modeRequest(mode);
  if (!body) return null;
  return run(`mode:${bot.id}`, async () => {
    const payload = await apiFetchOrThrow(`/api/bots/${encodeURIComponent(bot.id)}/mode`, { method: 'POST', body: JSON.stringify(body) });
    replaceBot(payload?.bot);
    return payload?.bot || null;
  }, t('bots.mode.failed', 'The mode could not be switched.'));
}

function buildChatPart(bot, now) {
  const action = chatLinkAction(bot);
  const part = make('div', { className: 'bots-chat settings-gap-sm' });
  part.dataset.chat = action.kind;
  part.append(make('div', { className: 'settings-help bots-chat-state', text: action.text }));
  const row = make('div', { className: 'security-actions' });
  const shown = codes.get(bot.id);
  if (action.canCode) {
    const key = `code:${bot.id}`;
    row.append(button(busy.has(key) ? t('bots.code.making', 'Making…') : (shown ? t('bots.code.makeNew', 'Make a new start code') : t('bots.code.make', 'Make a start code')), () => makeStartCode(bot), { disabled: busy.has(key), action: 'code' }));
  }
  if (action.canUnlink) {
    const key = `unlink:${bot.id}`;
    row.append(button(busy.has(key) ? t('bots.chat.unlinking', 'Unlinking…') : t('bots.chat.unlink', 'Unlink chat'), () => unlinkChat(bot), { disabled: busy.has(key), action: 'unlink' }));
  }
  if (row.childElementCount) part.append(row);
  const expiry = shown ? describeCodeExpiry(shown.expiresAt, now) : '';
  if (shown && expiry && action.canCode) {
    const box = make('div', { className: 'security-signin-code bots-code settings-gap-sm' });
    const code = make('input', { className: 'bots-code-input', attrs: { type: 'text', readonly: '', autocomplete: 'off', spellcheck: 'false', 'aria-label': t('bots.code.label', 'Start code') } });
    box.append(make('div', { className: 'settings-help', text: shown.link ? t('bots.code.openLink', 'Open the link on the phone with Telegram and press Start, or send the bot:') : t('bots.code.send', 'Send the bot:') }));
    const commandRow = make('div', { className: 'security-copy-row' });
    commandRow.append(code);
    box.append(commandRow);
    code.value = `/start ${shown.code}`;
    if (shown.link) {
      const link = make('a', { className: 'bots-code-link', text: shown.link, attrs: { href: shown.link, target: '_blank', rel: 'noopener noreferrer' } });
      box.append(link);
    }
    const left = make('div', { className: 'settings-help bots-code-expiry', text: expiry });
    left.dataset.expiresAt = shown.expiresAt;
    box.append(left);
    part.append(box);
  }
  return part;
}

function buildFlagsPart(bot) {
  const part = make('fieldset', { className: 'bots-flags settings-gap-sm' });
  part.append(make('legend', { className: 'settings-help', text: t('bots.flags.legend', 'Send to Telegram') }));
  for (const flag of botFlagValues(bot)) {
    const id = `bots-flag-${bot.id}-${flag.key}`;
    const row = make('div', { className: 'settings-row settings-row-full settings-gap-xs' });
    const label = make('label', { text: flag.label, attrs: { for: id, title: flag.help } });
    const input = make('input', { attrs: { id, type: 'checkbox' } });
    input.dataset.flag = flag.key;
    input.checked = flag.checked;
    input.disabled = busy.has(`flags:${bot.id}`);
    input.addEventListener('change', () => { void setFlag(bot, flag.key, input.checked); });
    row.append(label, input);
    part.append(row);
  }
  return part;
}

// The language of the bot's own texts (cards, buttons, notices); what an
// agent writes is sent as written.
function buildLocalePart(bot) {
  const id = `bots-locale-${bot.id}`;
  const help = t('bots.locale.help', 'The language of the bot\'s own messages and buttons. What an agent writes is sent as written.');
  const part = make('div', { className: 'settings-row settings-row-full settings-gap-sm bots-locale' });
  const label = make('label', { text: t('bots.locale.label', 'Language'), attrs: { for: id, title: help } });
  const select = make('select', { attrs: { id, title: help } });
  select.dataset.botLocale = toText(bot.id);
  const current = botLocaleValue(bot);
  for (const option of botLocaleOptions()) {
    const node = make('option', { text: option.label, attrs: { value: option.value } });
    if (option.value) node.lang = option.value;
    node.selected = option.value === current;
    select.append(node);
  }
  select.disabled = busy.has(`locale:${bot.id}`);
  select.addEventListener('change', () => { void setLocale(bot, select.value); });
  part.append(label, select);
  return part;
}

// Each linked session and what it sends: the owner's choice, never an agent's.
function buildSessionsPart(bot) {
  const rows = linkedSessionRows(bot, (id) => conversations[id]?.title);
  const part = make('fieldset', { className: 'bots-sessions settings-gap-sm' });
  if (!rows.length) return part;
  part.append(make('legend', { className: 'settings-help', text: t('bots.sessions.legend', 'Linked sessions'), attrs: { title: BOT_LINK_MODE_HELP } }));
  for (const row of rows) {
    const id = `bots-session-${bot.id}-${row.conversationId}`;
    const line = make('div', { className: 'settings-row settings-row-full settings-gap-xs' });
    const label = make('label', { text: `${row.title}${row.isDefault ? ` ${t('bots.sessions.default', '(default)')}` : ''}${row.archived ? ` ${t('bots.sessions.archived', '(archived)')}` : ''}`, attrs: { for: id, title: BOT_LINK_MODE_HELP } });
    const select = make('select', { attrs: { id } });
    select.dataset.sessionMode = row.conversationId;
    for (const option of BOT_LINK_MODE_OPTIONS) {
      const node = make('option', { text: option.label, attrs: { value: option.value } });
      node.selected = option.value === row.mode;
      select.append(node);
    }
    select.disabled = busy.has(`session-mode:${bot.id}`);
    select.addEventListener('change', () => { void setSessionMode(bot, row.conversationId, select.value); });
    line.append(label, select);
    part.append(line);
  }
  return part;
}

export async function setSessionMode(bot, conversationId, mode) {
  const body = sessionModeRequest(mode);
  if (!body) return null;
  const result = await run(`session-mode:${bot.id}`, async () => {
    const payload = await apiFetchOrThrow(`/api/bots/${encodeURIComponent(bot.id)}/sessions/${encodeURIComponent(conversationId)}/mode`, { method: 'POST', body: JSON.stringify(body) });
    replaceBot(payload?.bot);
    return payload?.bot || null;
  }, t('common.error.settingNotSaved', 'The setting could not be saved.'));
  // A refused change shows the stored value again.
  if (!result) renderBotsSection();
  return result;
}

function buildTokenPart(bot) {
  const part = make('div', { className: 'bots-replace-token settings-gap-sm' });
  const id = `bots-token-${bot.id}`;
  const row = make('div', { className: 'security-copy-row' });
  const input = tokenInput(id, t('bots.token.newFor', 'New token for {bot}', { bot: describeBot(bot) }));
  const key = `token:${bot.id}`;
  row.append(input, button(busy.has(key) ? t('bots.token.saving', 'Saving…') : t('bots.token.replace', 'Replace token'), () => replaceToken(bot, input), { disabled: busy.has(key), action: 'token' }));
  part.append(
    make('label', { className: 'settings-help', text: t('bots.token.newHelp', 'New token (after a revoke in BotFather); the chat stays linked'), attrs: { for: id } }),
    row,
  );
  return part;
}

function buildBot(bot, now) {
  const card = make('div', { className: 'push-device-row settings-row settings-row-column bots-bot' });
  card.dataset.botId = toText(bot.id);
  const head = make('div', { className: 'security-session-info' });
  head.append(make('div', { className: 'security-session-name bots-bot-name', text: describeBot(bot) }));
  card.append(head, buildPollPart(bot, now), buildChatPart(bot, now), buildFlagsPart(bot), buildLocalePart(bot), buildSessionsPart(bot), buildTokenPart(bot));
  const key = `remove:${bot.id}`;
  const actions = make('div', { className: 'security-actions settings-gap-sm' });
  actions.append(button(busy.has(key) ? t('bots.bot.removing', 'Removing…') : t('bots.bot.remove', 'Remove bot'), () => removeBot(bot), { disabled: busy.has(key), className: 'danger', action: 'remove' }));
  card.append(actions);
  return card;
}

export function renderBotsSection(now = Date.now()) {
  if (!ensureLayout()) return;
  const list = el('bots-list');
  if (list) {
    list.textContent = '';
    for (const bot of bots) list.append(buildBot(bot, now));
  }
  const status = el('bots-status');
  if (loadError) setStatus(status, 'error', loadError);
  else if (!loaded) setStatus(status, '', t('bots.list.loading', 'Loading the bots…'));
  else if (!bots.length) setStatus(status, '', t('bots.list.empty', 'No bot is added.'));
  else setStatus(status, '', '');
  const add = document.querySelector('#bots-add-section [data-bot-action="add"]');
  if (add) {
    add.disabled = busy.has('add');
    add.textContent = busy.has('add') ? t('bots.add.checking', 'Checking with Telegram…') : t('bots.add.button', 'Add bot');
  }
}

// ─── The code's clock ───────────────────────────────────────────────────────

function stopTick() {
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = null;
}

function tick() {
  const now = Date.now();
  let expired = false;
  for (const [botId, shown] of codes) {
    if (!describeCodeExpiry(shown.expiresAt, now)) {
      codes.delete(botId);
      expired = true;
    }
  }
  if (!codes.size) stopTick();
  if (expired) {
    renderBotsSection(now);
    return;
  }
  for (const line of document.querySelectorAll('#bots-settings-root .bots-code-expiry')) {
    line.textContent = describeCodeExpiry(line.dataset.expiresAt, now);
  }
  ticks += 1;
  if (codes.size && ticks % LINKED_CHECK_EVERY_TICKS === 0) void loadBots().then(() => renderBotsSection());
}

function startTick() {
  if (tickTimer) return;
  ticks = 0;
  tickTimer = setInterval(tick, TICK_MS);
  tickTimer?.unref?.();
}

/** The start codes leave the page (Settings closed). */
export function clearBotStartCodes() {
  codes.clear();
  stopTick();
  if (el('bots-settings-root')) renderBotsSection();
}

// ─── Actions ────────────────────────────────────────────────────────────────

function replaceBot(next) {
  if (!next || !toText(next.id)) return;
  const index = bots.findIndex((bot) => bot.id === next.id);
  if (index >= 0) bots[index] = next;
  else bots.push(next);
}

async function loadBots() {
  try {
    const payload = await apiFetchOrThrow('/api/bots');
    if (!payload) return;
    bots = Array.isArray(payload.bots) ? payload.bots.filter((bot) => bot && toText(bot.id)) : [];
    loaded = true;
    loadError = '';
    // A code whose chat got linked is used up.
    for (const bot of bots) {
      if (bot.chatLinked === true && codes.has(bot.id)) {
        codes.delete(bot.id);
        showTransientRelayNotice(t('bots.chat.linkedNotice', '{bot} is linked to your Telegram chat.', { bot: describeBot(bot) }));
      }
    }
    for (const botId of [...codes.keys()]) if (!bots.some((bot) => bot.id === botId)) codes.delete(botId);
    if (!codes.size) stopTick();
  } catch (error) {
    loadError = t('bots.list.loadFailed', 'Could not load the bots: {error}', { error: error?.message || t('common.error.unknown', 'unknown error') });
  }
}

async function run(key, work, failText) {
  if (busy.has(key)) return null;
  busy.add(key);
  renderBotsSection();
  try {
    return await work();
  } catch (error) {
    showTransientRelayNotice(error?.message || failText);
    return null;
  } finally {
    busy.delete(key);
    renderBotsSection();
  }
}

export async function addBot() {
  const nameInput = el('bots-add-name');
  const status = el('bots-add-status');
  if (busy.has('add')) return null;
  const token = takeToken(el('bots-add-token'));
  const request = newBotRequest({ name: nameInput?.value || '', token });
  if (request.error) {
    setStatus(status, 'error', request.error);
    return null;
  }
  setStatus(status, '', '');
  busy.add('add');
  renderBotsSection();
  try {
    const payload = await apiFetchOrThrow('/api/bots', { method: 'POST', body: JSON.stringify(request.body) });
    request.body.token = '';
    replaceBot(payload?.bot);
    if (nameInput) nameInput.value = '';
    showTransientRelayNotice(t('bots.add.added', '{bot} is added. Make a start code to link your chat.', { bot: describeBot(payload?.bot) }));
    return payload?.bot || null;
  } catch (error) {
    request.body.token = '';
    setStatus(status, 'error', error?.message || t('bots.add.failed', 'The bot could not be added.'));
    return null;
  } finally {
    busy.delete('add');
    renderBotsSection();
  }
}

export async function makeStartCode(bot) {
  return run(`code:${bot.id}`, async () => {
    const payload = await apiFetchOrThrow(`/api/bots/${encodeURIComponent(bot.id)}/link-code`, { method: 'POST', body: '{}' });
    const shown = startCodeFrom(payload, bot);
    if (!shown) throw new Error(t('bots.code.none', 'The relay sent no code.'));
    codes.set(bot.id, shown);
    startTick();
    return shown;
  }, t('bots.code.failed', 'The start code could not be made.'));
}

export async function unlinkChat(bot) {
  if (typeof confirm === 'function' && !confirm(t('bots.chat.unlinkConfirm', 'Unlink the Telegram chat from {bot}? The bot ignores that chat until you link it again with a new start code.', { bot: describeBot(bot) }))) return null;
  return run(`unlink:${bot.id}`, async () => {
    const payload = await apiFetchOrThrow(`/api/bots/${encodeURIComponent(bot.id)}/unlink-chat`, { method: 'POST', body: '{}' });
    replaceBot(payload?.bot);
    return payload?.bot || null;
  }, t('bots.chat.unlinkFailed', 'The chat could not be unlinked.'));
}

export async function restartPoll(bot) {
  return run(`restart:${bot.id}`, async () => {
    const payload = await apiFetchOrThrow(`/api/bots/${encodeURIComponent(bot.id)}/restart-poll`, { method: 'POST', body: '{}' });
    replaceBot(payload?.bot);
    return payload?.bot || null;
  }, t('bots.poll.restartFailed', 'Polling could not be restarted.'));
}

export async function setFlag(bot, key, value) {
  const body = flagRequest(key, value);
  if (!body) return null;
  const result = await run(`flags:${bot.id}`, async () => {
    const payload = await apiFetchOrThrow(`/api/bots/${encodeURIComponent(bot.id)}`, { method: 'PATCH', body: JSON.stringify(body) });
    replaceBot(payload?.bot);
    return payload?.bot || null;
  }, t('common.error.settingNotSaved', 'The setting could not be saved.'));
  // A refused change shows the stored value again.
  if (!result) renderBotsSection();
  return result;
}

export async function setLocale(bot, locale) {
  const body = localeRequest(locale);
  if (!body) return null;
  const result = await run(`locale:${bot.id}`, async () => {
    const payload = await apiFetchOrThrow(`/api/bots/${encodeURIComponent(bot.id)}`, { method: 'PATCH', body: JSON.stringify(body) });
    replaceBot(payload?.bot);
    return payload?.bot || null;
  }, t('common.error.settingNotSaved', 'The setting could not be saved.'));
  // A refused change shows the stored value again.
  if (!result) renderBotsSection();
  return result;
}

export async function replaceToken(bot, input) {
  const key = `token:${bot.id}`;
  if (busy.has(key)) return null;
  const token = takeToken(input);
  const error = validateBotToken(token);
  if (error) {
    showTransientRelayNotice(error);
    return null;
  }
  return run(key, async () => {
    const payload = await apiFetchOrThrow(`/api/bots/${encodeURIComponent(bot.id)}/token`, { method: 'POST', body: JSON.stringify({ token: token.trim() }) });
    replaceBot(payload?.bot);
    showTransientRelayNotice(t('bots.token.replaced', '{bot} has its new token.', { bot: describeBot(payload?.bot || bot) }));
    return payload?.bot || null;
  }, t('bots.token.replaceFailed', 'The token could not be replaced.'));
}

export async function removeBot(bot) {
  if (typeof confirm === 'function' && !confirm(t('bots.bot.removeConfirm', 'Remove {bot} from this relay? Its token, its chat link and its session links are deleted.', { bot: describeBot(bot) }))) return false;
  const done = await run(`remove:${bot.id}`, async () => {
    await apiFetchOrThrow(`/api/bots/${encodeURIComponent(bot.id)}`, { method: 'DELETE' });
    bots = bots.filter((row) => row.id !== bot.id);
    codes.delete(bot.id);
    return true;
  }, t('bots.bot.removeFailed', 'The bot could not be removed.'));
  return done === true;
}

// ─── The section ────────────────────────────────────────────────────────────

/** Called when Settings opens and when the Bots tab comes into view. */
export async function refreshBotsSection() {
  if (IS_SHARED_VIEW) return;
  renderBotsSection();
  await loadBots();
  renderBotsSection();
}

/** Test seam: the module's state as a fresh page has it. */
export function resetBotsSettingsForTest() {
  bots = [];
  loaded = false;
  loadError = '';
  codes.clear();
  busy.clear();
  stopTick();
  formBound = false;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(SETTINGS_TAB_SHOWN_EVENT, (event) => {
    if (event?.detail?.tab === 'bots') void refreshBotsSection();
  });
  // Opened before the page's sign-in was done, the read was refused: once
  // the relay is connected (signed in), it is made again. A page that never
  // opened Settings → Bots reads nothing here.
  window.addEventListener('oar:relay-connected', () => {
    if (loadError) void refreshBotsSection();
  });
}
