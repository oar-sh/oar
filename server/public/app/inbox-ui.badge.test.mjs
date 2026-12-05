import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// The Inbox badge's data-loaded (the sidebar's width waits for it, store.js):
// set once the relay answered, an error answer included.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
window.openConversation = async () => {};
window.renderConvList = () => {};

let status = 500;
let reads = 0;
globalThis.fetch = async (rawUrl) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  if (!url.pathname.endsWith('/api/inbox')) return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  reads += 1;
  const body = status === 200
    ? { relays: [{ id: 'self', name: 'Relay A', self: true, reachable: true, items: [] }] }
    : { error: 'The inbox could not be read' };
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
};

const quietError = console.error;
const ui = await import('./inbox-ui.js');
const badge = () => document.getElementById('inbox-count');
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test('the Inbox badge: no data-loaded before an answer; a 500 answer sets it, and the Inbox still loads after', async () => {
  console.error = () => {};
  try {
    assert.equal(badge().hasAttribute('data-loaded'), false, 'nothing answered yet');
    ui.startInbox();
    for (let i = 0; i < 50 && !reads; i += 1) await wait(5);
    await wait(10);
    assert.equal(reads, 1);
    assert.equal(badge().hasAttribute('data-loaded'), true, 'the relay answered 500: the count is as known as it gets');
    status = 200;
    await ui.refreshInbox();
    assert.equal(reads, 2);
    assert.equal(badge().hasAttribute('data-loaded'), true);
  } finally {
    console.error = quietError;
  }
});
