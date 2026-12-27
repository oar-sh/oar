import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

// A chat's preferences changed on another device: the real
// conversation_preferences_updated handler on a fake socket.io client, over
// the app's index.html in JSDOM (harness as in socket-handlers.unarchive.test.mjs).
// News with a preference field asks the relay for its values; news without
// one (a tool or compaction change) does not. Ids and values are invented.
const nativeSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
  const timer = nativeSetInterval(...args);
  timer?.unref?.();
  return timer;
};
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const dom = new JSDOM(html, { url: 'http://localhost/' });
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
globalThis.Element = window.Element;
globalThis.Node = window.Node;
globalThis.HTMLElement = window.HTMLElement;
globalThis.HTMLDetailsElement = window.HTMLDetailsElement;
globalThis.NodeFilter = window.NodeFilter;
globalThis.localStorage = window.localStorage;
globalThis.sessionStorage = window.sessionStorage;
globalThis.CSS = { escape: (value) => String(value).replace(/["\\]/g, '\\$&') };
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
window.scrollTo = () => {};
window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });

const { conversations, CLIENT_ID } = await import('./store.js');
const socketHandlers = new Map();
globalThis.io = () => ({
  connected: true,
  on: (event, handler) => socketHandlers.set(event, handler),
  emit() {},
  connect() {},
});
const readBacks = [];
const { connectSocket } = await import('./socket-handlers.js');
await connectSocket({
  refreshCurrentView: async () => {},
  refreshSessionWorkerStatus: async () => {},
  refreshModelCatalog: async () => {},
  updateModelCatalogState: () => {},
  applyConversationWorkspaceRootUpdate: () => {},
  applyConversationTitleUpdate: () => {},
  syncChatTitleControls: () => {},
  applyConversationPreferencesForConversation: () => {},
  askRelayForPreferences: (id) => readBacks.push(id),
});
const fire = (payload) => socketHandlers.get('conversation_preferences_updated')({ senderClientId: 'other-device', ...payload });

test('news from another device with a preference field: the record takes it and the relay is read back once', () => {
  conversations['kiln-news-1'] = { id: 'kiln-news-1', preferredRelayMode: 'agent', preferredModel: 'clay-1', preferredReasoningEffort: 'low' };
  readBacks.length = 0;
  fire({ conversationId: 'kiln-news-1', preferredReasoningEffort: 'high' });
  assert.deepEqual(readBacks, ['kiln-news-1']);
  assert.equal(conversations['kiln-news-1'].preferredReasoningEffort, 'high');
  assert.equal(conversations['kiln-news-1'].preferredModel, 'clay-1');
});

test('news from another device without any preference field sends no read-back', () => {
  conversations['kiln-news-2'] = { id: 'kiln-news-2', preferredRelayMode: 'plan', preferredModel: 'clay-2', preferredReasoningEffort: 'medium' };
  readBacks.length = 0;
  fire({ conversationId: 'kiln-news-2', autoCompactWindow: 120000 });
  fire({ conversationId: 'kiln-news-2', preferredModel: '', planOnly: true });
  assert.deepEqual(readBacks, []);
  assert.equal(conversations['kiln-news-2'].autoCompactWindow, 120000);
  assert.equal(conversations['kiln-news-2'].planOnly, true);
  assert.equal(conversations['kiln-news-2'].preferredModel, 'clay-2');
  assert.equal(conversations['kiln-news-2'].preferredRelayMode, 'plan');
});

test('news this page sent itself, or of a chat it does not know, sends no read-back', () => {
  conversations['kiln-news-3'] = { id: 'kiln-news-3', preferredRelayMode: 'agent' };
  readBacks.length = 0;
  socketHandlers.get('conversation_preferences_updated')({ conversationId: 'kiln-news-3', preferredModel: 'clay-3', senderClientId: CLIENT_ID });
  assert.equal(conversations['kiln-news-3'].preferredModel, undefined);
  socketHandlers.get('conversation_preferences_updated')({ conversationId: 'kiln-news-unknown', preferredModel: 'clay-3', senderClientId: 'other-device' });
  assert.deepEqual(readBacks, []);
  assert.equal(conversations['kiln-news-unknown'], undefined);
});

test('news of a field with a write of this page still out keeps the pick and asks nothing yet', async () => {
  const { notePreferencePicks } = await import('./conversation-preferences.mjs');
  conversations['kiln-news-4'] = { id: 'kiln-news-4', preferredRelayMode: 'agent', preferredModel: 'clay-4', preferredReasoningEffort: 'xhigh' };
  notePreferencePicks('kiln-news-4', { preferredReasoningEffort: 'xhigh' }, { preferredReasoningEffort: 'low' });
  readBacks.length = 0;
  fire({ conversationId: 'kiln-news-4', preferredReasoningEffort: 'max', preferredModel: 'clay-5' });
  assert.deepEqual(readBacks, []);
  assert.equal(conversations['kiln-news-4'].preferredReasoningEffort, 'xhigh');
  assert.equal(conversations['kiln-news-4'].preferredModel, 'clay-5');
});

// Codex's switch needs keyConfigured: a key saved on the OpenAI API tab, here
// or on another device, and a Settings opened later both read Codex's state
// again, so the switch does not stay greyed out with "Set the API key".
async function withCodexReads(run) {
  const reads = [];
  const before = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('/api/settings/openai-codex')) reads.push(target);
    const body = target.includes('/api/settings/openai-codex')
      ? { keyConfigured: true, enabled: false, bridgeChats: false }
      : {};
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    globalThis.fetch = before;
  }
  return reads;
}

test('an OpenAI key saved (openai_settings_updated) reads Codex\'s state again: its switch can be turned on', async () => {
  const toggle = document.getElementById('openai-codex-enabled-toggle');
  toggle.disabled = true;
  const reads = await withCodexReads(() => socketHandlers.get('openai_settings_updated')({ configured: true, enabled: true }));
  assert.equal(reads.length, 1);
  assert.equal(toggle.disabled, false);
});

test('opening Settings reads Codex\'s state again', async () => {
  for (const name of Object.getOwnPropertyNames(window).filter((key) => /^HTML\w*Element$/.test(key))) globalThis[name] ??= window[name];
  const { openSettingsModal, closeSettingsModal } = await import('./settings-modal.js');
  const reads = await withCodexReads(() => openSettingsModal('providers', 'openai'));
  closeSettingsModal?.();
  assert.ok(reads.length >= 1, 'the Codex state is read on open');
});
