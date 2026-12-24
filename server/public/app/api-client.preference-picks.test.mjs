import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const { loadConversation, refreshConversationHistory } = await import('./api-client.js');
const { notePreferencePicks } = await import('./conversation-preferences.mjs');

// The relay answers with the values it held when asked; a pick made on the
// page while the request is out comes in between. The chat ids are invented.
async function answeredWithPickBetween(conversationId, call) {
  const original = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    notePreferencePicks(conversationId, { preferredReasoningEffort: 'high' }, { preferredReasoningEffort: 'low' });
    return { ok: true, status: 200, json: async () => ({ id: conversationId, preferredReasoningEffort: 'low', preferredModel: 'claude-opus-5', messages: [] }) };
  };
  try {
    return { answer: await call(), urls };
  } finally {
    globalThis.fetch = original;
  }
}

test('a transcript load keeps a pick made while it was asked', async () => {
  const { answer, urls } = await answeredWithPickBetween('vase-1', () => loadConversation('vase-1'));
  assert.match(urls[0], /\/api\/conversation\/vase-1\?/);
  assert.equal(answer.preferredReasoningEffort, 'high');
  assert.equal(answer.preferredModel, 'claude-opus-5');
});

test('a history refresh keeps a pick made while it was asked', async () => {
  const { answer, urls } = await answeredWithPickBetween('vase-2', () => refreshConversationHistory('vase-2', { limit: 40 }));
  assert.match(urls[0], /\/api\/conversation\/vase-2\/refresh-history\?limit=40$/);
  assert.equal(answer.preferredReasoningEffort, 'high');
  assert.equal(answer.preferredModel, 'claude-opus-5');
});

// A load ends (answered or failed) and gives back its mark: what was kept
// for it is freed, so an old answer is the relay's again.
async function releasedAfter(conversationId, call, fails) {
  const { noteTakenPreferences, withPreferencePicks } = await import('./conversation-preferences.mjs');
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    noteTakenPreferences(conversationId, { preferredModel: 'clay-7' });
    if (fails) throw new Error('offline');
    return { ok: true, status: 200, json: async () => ({ id: conversationId, preferredModel: 'clay-7', messages: [] }) };
  };
  try {
    await call().catch(() => null);
  } finally {
    globalThis.fetch = original;
  }
  const old = { preferredModel: 'clay-1' };
  return withPreferencePicks(conversationId, old, 0) === old;
}

test('a transcript load or history refresh gives back its mark, also when it fails', async () => {
  assert.equal(await releasedAfter('kiln-mark-1', () => loadConversation('kiln-mark-1'), false), true);
  assert.equal(await releasedAfter('kiln-mark-2', () => loadConversation('kiln-mark-2'), true), true);
  assert.equal(await releasedAfter('kiln-mark-3', () => refreshConversationHistory('kiln-mark-3'), false), true);
  assert.equal(await releasedAfter('kiln-mark-4', () => refreshConversationHistory('kiln-mark-4'), true), true);
});
