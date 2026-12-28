import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// A view drawn in the transcript's place (Pipelines, Projects, the Inbox,
// Media, Status), left with no conversation open: the next render of the
// empty transcript clears it, though that render is the same as the last.
// The real index.html and the real transcript renderer.
const read = (relative) => readFile(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const dom = new JSDOM(await read('../index.html'), { url: 'http://localhost/' });
for (const name of ['document', 'Element', 'HTMLElement', 'Node', 'MutationObserver', 'NodeFilter', 'getComputedStyle', 'localStorage', 'sessionStorage']) {
  globalThis[name] = dom.window[name];
}
globalThis.window = dom.window;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });

const store = await import('./store.js');
const { renderMessages } = await import('./conversation-view.js');
const messages = document.getElementById('messages');

for (const name of store.TRANSCRIPT_VIEWS) {
  test(`${name}: left with no conversation open, the next empty render clears it`, () => {
    store.setCurrentConv(null);
    renderMessages([]);
    // The view takes the transcript's place, as its module draws it.
    document.body.classList.add(`${name}-view-active`);
    messages.replaceChildren(Object.assign(document.createElement('section'), { className: `${name}-view` }));
    // While it is up, a refresh leaves it alone.
    renderMessages([]);
    assert.ok(messages.querySelector(`.${name}-view`));
    // Left (clearOpenConversation renders the empty transcript again).
    document.body.classList.remove(`${name}-view-active`);
    renderMessages([]);
    assert.equal(messages.querySelector(`.${name}-view`), null);
  });
}
