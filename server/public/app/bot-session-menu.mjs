// A conversation's Telegram bots in its menus (docs/plans/bot-interface.md,
// slice 4): link it to a bot or unlink it, and make it the bot's default
// session (where a plain Telegram message goes; a bot's first link is its
// default, and when the default is unlinked the oldest link left takes over,
// both decided by the relay).
//
// A linked conversation also sets what the bot sends of it (the owner's
// choice, which agents cannot change): every reply (mode `all`, the
// default) or what its agent decides (mode `agent`: the reply of a turn
// started from Telegram, urgent cards, and what the agent sends itself).
//
// The row menu (right-click, long press) holds the entries itself when the
// relay has one bot; with several it holds one entry, "Telegram bots…", which
// opens a second menu listing each bot with what it is to this conversation.
// The header's ︙ menu gets that entry too (wireBotActionsMenu, on
// #chat-menu-bots). No bot, no entry. An archived
// conversation is not offered for linking or as a default (the relay refuses
// both); a link it still has stays, skipped by the bot while it is archived,
// and can be undone.
//
// The bots are read from GET /api/bots (each with `sessions`) when the module
// starts, again in the background when a menu asks and the list is older than
// REFRESH_AFTER_MS, before the second menu opens, and after each change. What
// the bots are named goes into the menu as text (context-menu.mjs escapes it).

import { IS_SHARED_VIEW, conversations, currentConvId, onCurrentConvChange, showTransientRelayNotice } from './store.js';
import { apiFetchOrThrow } from './api-client.js';
import { MENU_SEPARATOR, openContextMenu } from './context-menu.mjs';
import { bindMenuAction } from './tap-actions.js';
import { t } from './i18n-core.mjs';

// common.sep.*: a language sets its own list, clause and label punctuation
// ("a, b", "label: value"); English keeps RC3's.
const sepList = (items) => (items.length ? items.map((item) => String(item ?? '')).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })) : '');

export const REFRESH_AFTER_MS = 5_000;
export const BOT_SESSIONS_MENU_ENTRY_ID = 'bot-sessions';
export const BOT_ACTIONS_MENU_ENTRY_ID = 'chat-menu-bots';
export const BOT_SESSIONS_MENU_LABEL = t('bots.menu.entry', 'Telegram bots…');

function toText(value) {
  return String(value ?? '').trim();
}

/** What the bot is to the conversation: `{ linked, isDefault, mode }`. */
export function botLinkState(bot, conversationId) {
  const id = toText(conversationId);
  const link = (Array.isArray(bot?.sessions) ? bot.sessions : []).find((entry) => entry?.conversationId === id);
  return { linked: !!link, isDefault: link?.isDefault === true, mode: link?.mode === 'agent' ? 'agent' : 'all' };
}

function botName(bot) {
  return toText(bot?.name) || (bot?.username ? `@${bot.username}` : t('bots.bot.unnamed', 'Telegram bot'));
}

/** One line for the second menu: the bot and what it is to this conversation. */
export function describeBotForConversation(bot, conversationId, { archived = false } = {}) {
  const { linked, isDefault, mode } = botLinkState(bot, conversationId);
  const parts = !linked ? [t('bots.menu.notLinked', 'not linked')] : [t('bots.menu.linked', 'linked')];
  if (linked && isDefault) parts.push(t('bots.menu.defaultSession', 'default session'));
  if (linked && mode === 'agent') parts.push(t('bots.menu.agentDecides', 'agent decides'));
  if (linked && archived) parts.push(t('bots.menu.skippedArchived', 'skipped while archived'));
  return t('bots.menu.botState', '{bot}: {state}', { bot: botName(bot), state: sepList(parts) });
}

/**
 * The entries one bot has for a conversation. `act(kind, bot)` runs one of
 * `link`, `unlink`, `default`, `mode-all`, `mode-agent`. `named` puts the bot's name into the labels
 * (the row menu, where they stand among the conversation's other entries).
 */
export function botEntries(bot, conversation, act, { named = true } = {}) {
  const conversationId = toText(conversation?.id);
  const { linked, isDefault, mode } = botLinkState(bot, conversationId);
  // With the bot's name (the row menu) or without (the bot's own menu): one key each.
  const botParams = { bot: botName(bot) };
  const key = toText(bot?.id);
  if (!linked) {
    if (conversation?.archived === true) return [];
    return [{ id: `bot-link-${key}`, label: (named ? t('bots.menu.linkNamed', 'Link to bot “{bot}”', botParams) : t('bots.menu.link', 'Link to bot')), onSelect: () => act('link', bot) }];
  }
  return [
    isDefault
      ? { id: `bot-default-${key}`, label: `${(named ? t('bots.menu.isDefaultNamed', 'Default session of bot “{bot}”', botParams) : t('bots.menu.isDefault', 'Default session of bot'))}${conversation?.archived === true ? ` ${t('bots.menu.skippedArchivedNote', '(skipped while archived)')}` : ''}`, note: true }
      : { id: `bot-default-${key}`, label: (named ? t('bots.menu.makeDefaultNamed', 'Make default for bot “{bot}”', botParams) : t('bots.menu.makeDefault', 'Make default for bot')), disabled: conversation?.archived === true, onSelect: () => act('default', bot) },
    mode === 'agent'
      ? { id: `bot-mode-${key}`, label: (named ? t('bots.menu.modeAllNamed', 'Send every reply to bot “{bot}”', botParams) : t('bots.menu.modeAll', 'Send every reply to bot')), onSelect: () => act('mode-all', bot) }
      : { id: `bot-mode-${key}`, label: (named ? t('bots.menu.modeAgentNamed', 'Let the agent decide for bot “{bot}”', botParams) : t('bots.menu.modeAgent', 'Let the agent decide for bot')), onSelect: () => act('mode-agent', bot) },
    { id: `bot-unlink-${key}`, label: (named ? t('bots.menu.unlinkNamed', 'Unlink from bot “{bot}”', botParams) : t('bots.menu.unlink', 'Unlink from bot')), onSelect: () => act('unlink', bot) },
  ];
}

/**
 * The row menu's bot entries: none without bots, the one bot's entries
 * inline, or the "Telegram bots…" entry that opens the second menu. A
 * separator follows them, so they stand as their own group.
 */
export function rowMenuBotEntries(bots, conversation, { act, openList }) {
  const list = Array.isArray(bots) ? bots : [];
  if (!list.length || !conversation) return [];
  if (list.length === 1) {
    const entries = botEntries(list[0], conversation, act);
    return entries.length ? [...entries, MENU_SEPARATOR] : [];
  }
  return [{ id: BOT_SESSIONS_MENU_ENTRY_ID, label: BOT_SESSIONS_MENU_LABEL, onSelect: () => openList() }, MENU_SEPARATOR];
}

/** The second menu: per bot a line saying what it is here, then its entries. */
export function botListMenuItems(bots, conversation, act) {
  const items = [];
  for (const bot of Array.isArray(bots) ? bots : []) {
    if (items.length) items.push(MENU_SEPARATOR);
    items.push({ id: `bot-state-${toText(bot?.id)}`, label: describeBotForConversation(bot, conversation?.id, { archived: conversation?.archived === true }), note: true });
    items.push(...botEntries(bot, conversation, act, { named: false }).filter((entry) => !entry.note));
  }
  return items;
}

const ROUTE_OF = Object.freeze({
  link: { method: 'POST', suffix: '' },
  unlink: { method: 'DELETE', suffix: '' },
  default: { method: 'POST', suffix: '/default' },
  'mode-all': { method: 'POST', suffix: '/mode', body: { mode: 'all' } },
  'mode-agent': { method: 'POST', suffix: '/mode', body: { mode: 'agent' } },
});

/** The relay call for one action: `{ method, url, body }` (body: the JSON text, undefined for a DELETE). */
export function botSessionRequest(kind, botId, conversationId) {
  const route = ROUTE_OF[kind];
  if (!route) throw new Error(`unknown bot action: ${kind}`);
  return {
    method: route.method,
    url: `/api/bots/${encodeURIComponent(toText(botId))}/sessions/${encodeURIComponent(toText(conversationId))}${route.suffix}`,
    body: route.method === 'DELETE' ? undefined : JSON.stringify(route.body || {}),
  };
}

const FAILED_TEXT = Object.freeze({
  link: () => t('bots.menu.linkFailed', 'The conversation could not be linked to the bot.'),
  unlink: () => t('bots.menu.unlinkFailed', 'The conversation could not be unlinked from the bot.'),
  default: () => t('bots.menu.defaultFailed', 'The bot\'s default session could not be changed.'),
  'mode-all': () => t('bots.menu.modeFailed', 'What the bot sends of this conversation could not be changed.'),
  'mode-agent': () => t('bots.menu.modeFailed', 'What the bot sends of this conversation could not be changed.'),
});

/**
 * The menus over a relay. `fetchJson(url, init)` resolves the answer's JSON
 * (null when the app is not signed in yet) or throws an error with a message;
 * `openMenu(x, y, items, options)` opens a menu; `notify(text)` shows a short
 * notice; `getConversation(id)` the conversation record.
 */
export function createBotSessionMenu({
  fetchJson,
  openMenu,
  notify = () => {},
  getConversation = () => null,
  now = () => Date.now(),
} = {}) {
  let bots = [];
  let loadedAt = 0;
  let inFlight = null;
  // Counts replaceBot() calls: a read that started before one answers with an older list.
  let generation = 0;
  let lastPoint = { x: 16, y: 16 };
  const listeners = new Set();

  function changed() {
    for (const listener of [...listeners]) {
      try { listener(bots); } catch {}
    }
  }

  function refresh() {
    if (inFlight) return inFlight;
    const startedAt = generation;
    inFlight = (async () => {
      try {
        const payload = await fetchJson('/api/bots');
        // Dropped when the list changed meanwhile; loadedAt stays, so the next menu asks again.
        if (payload && Array.isArray(payload.bots) && startedAt === generation) {
          bots = payload.bots;
          loadedAt = now();
          changed();
        }
      } catch {
        // Kept as it was; the next menu asks again.
      } finally {
        inFlight = null;
      }
      return bots;
    })();
    return inFlight;
  }

  function refreshIfStale() {
    if (!loadedAt || now() - loadedAt >= REFRESH_AFTER_MS) void refresh();
  }

  function replaceBot(bot) {
    if (!bot || !bot.id) return;
    const at = bots.findIndex((entry) => entry.id === bot.id);
    bots = at >= 0 ? [...bots.slice(0, at), bot, ...bots.slice(at + 1)] : [...bots, bot];
    generation += 1;
    changed();
  }

  async function act(kind, bot, conversationId) {
    const { method, url, body } = botSessionRequest(kind, bot?.id, conversationId);
    try {
      const payload = await fetchJson(url, { method, body });
      if (payload?.bot) replaceBot(payload.bot);
      return payload?.bot || null;
    } catch (error) {
      notify(toText(error?.message) || FAILED_TEXT[kind]());
      void refresh();
      return null;
    }
  }

  function actFor(conversationId) {
    return (kind, bot) => { void act(kind, bot, conversationId); };
  }

  /** The second menu at a point, with the bots read fresh first. */
  async function openListAt(conversationId, x, y, conversation = null) {
    await refresh();
    const record = conversation || getConversation(conversationId) || {};
    const items = botListMenuItems(bots, { ...record, id: conversationId }, actFor(conversationId));
    if (!items.length) {
      notify(t('bots.menu.noBots', 'This relay has no Telegram bots; add one in Settings → Bots.'));
      return null;
    }
    return openMenu(x, y, items, { label: t('bots.menu.title', 'Telegram bots') });
  }

  return {
    refresh,
    act,
    openListAt,
    bots: () => bots,
    /** `listener(bots)` after each read or change of the list; returns the unsubscribe. */
    onChange(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Where the pointer last went down: the second menu opens there. */
    notePoint(x, y) {
      if (Number.isFinite(x) && Number.isFinite(y)) lastPoint = { x, y };
    },
    /** The row menu's entries for a conversation (journal-view.js). */
    rowItems(conversationId, conversation) {
      refreshIfStale();
      const id = toText(conversationId);
      return rowMenuBotEntries(bots, { ...(conversation || {}), id }, {
        act: actFor(id),
        openList: () => { void openListAt(id, lastPoint.x, lastPoint.y, conversation); },
      });
    },
    /** The ︙ menu's entry: `{ id, label, hidden }`; hidden without bots or a conversation. */
    actionsEntry(conversationId) {
      refreshIfStale();
      return { id: BOT_ACTIONS_MENU_ENTRY_ID, label: BOT_SESSIONS_MENU_LABEL, hidden: !toText(conversationId) || !bots.length };
    },
    /** The second menu under the ︙ menu's trigger (or any element). */
    openAtElement(conversationId, element, conversation = null) {
      const rect = element?.getBoundingClientRect?.();
      return openListAt(toText(conversationId), rect ? rect.left : lastPoint.x, rect ? rect.bottom + 4 : lastPoint.y, conversation);
    },
  };
}

/**
 * The ︙ menu's "Telegram bots…" entry (#chat-menu-bots). The menu's own
 * resolver leaves it alone; it is decided here: shown with a conversation
 * open and at least one bot, kept in step when the menu opens, when the open
 * conversation changes and when the bots change. A tap closes ︙ and opens
 * the bots' menu under its trigger. `instanceOrFactory` may be a function:
 * it is called (and the bots read) only once the entry is there to wire.
 */
export function wireBotActionsMenu(instanceOrFactory, {
  documentRef = globalThis.document,
  conversationId = () => currentConvId,
  conversationOf = (id) => conversations[id] || null,
  bind = bindMenuAction,
  onConversationChange = onCurrentConvChange,
  MutationObserverImpl = globalThis.MutationObserver,
} = {}) {
  const entry = documentRef?.getElementById?.(BOT_ACTIONS_MENU_ENTRY_ID);
  const menu = documentRef?.getElementById?.('chat-actions-menu');
  if (!entry?.dataset || !menu) return null;
  const instance = typeof instanceOrFactory === 'function' ? instanceOrFactory() : instanceOrFactory;
  if (!instance) return null;

  // Decided from the bots known; only an opened ︙ reads them (when stale).
  function sync(read = false) {
    const id = toText(conversationId());
    const hidden = read ? instance.actionsEntry(id).hidden : !id || !instance.bots().length;
    entry.hidden = hidden;
    entry.disabled = hidden;
    entry.tabIndex = hidden ? -1 : 0;
    if (hidden) entry.setAttribute('aria-hidden', 'true');
    else entry.removeAttribute('aria-hidden');
  }

  bind(entry, (event) => {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    menu.hidden = true;
    const trigger = documentRef.getElementById('chat-actions-menu-btn');
    trigger?.setAttribute('aria-expanded', 'false');
    const backdrop = documentRef.getElementById('chat-actions-menu-backdrop');
    if (backdrop && !globalThis.window?.__chatActionsMenuShieldTimer) backdrop.classList.remove('visible');
    const id = toText(conversationId());
    if (id) void instance.openAtElement(id, trigger, conversationOf(id));
  });
  instance.onChange(() => sync());
  onConversationChange(() => sync());
  if (MutationObserverImpl) {
    new MutationObserverImpl(() => { if (!menu.hidden) sync(true); })
      .observe(menu, { attributes: true, attributeFilter: ['hidden'] });
  }
  sync();
  return { sync };
}

// The app's instance. Nothing runs in the shared read-only view.
let appMenu = null;

function appInstance() {
  if (appMenu) return appMenu;
  appMenu = createBotSessionMenu({
    fetchJson: (url, init) => apiFetchOrThrow(url, init),
    openMenu: (x, y, items, options) => openContextMenu(x, y, items, options),
    notify: (text) => showTransientRelayNotice(text),
  });
  globalThis.document?.addEventListener?.('pointerdown', (event) => appMenu.notePoint(event.clientX, event.clientY), true);
  globalThis.document?.addEventListener?.('contextmenu', (event) => appMenu.notePoint(event.clientX, event.clientY), true);
  return appMenu;
}

/** journal-view.js's row menu: the bot entries of conversation `id`. */
export function botSessionMenuItems(id, conversation) {
  if (IS_SHARED_VIEW) return [];
  return appInstance().rowItems(id, conversation);
}

/** The ︙ menu's entry for the open conversation (wired with the header's menu). */
export function botActionsMenuEntry(conversationId) {
  if (IS_SHARED_VIEW) return { id: BOT_ACTIONS_MENU_ENTRY_ID, label: BOT_SESSIONS_MENU_LABEL, hidden: true };
  return appInstance().actionsEntry(conversationId);
}

/** Opens the bots' menu for the conversation under `element` (the ︙ trigger). */
export function openBotSessionMenuAt(conversationId, element, conversation = null) {
  if (IS_SHARED_VIEW) return Promise.resolve(null);
  return appInstance().openAtElement(conversationId, element, conversation);
}

// Wires the ︙ entry where the page has it. Nothing is read here: the bots
// are read when a menu opens (a row menu, ︙ or the bots' own menu).
if (!IS_SHARED_VIEW && globalThis.document) queueMicrotask(() => { wireBotActionsMenu(appInstance); });
