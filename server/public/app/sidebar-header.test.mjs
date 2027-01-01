import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import { tEn } from './i18n-test-helper.mjs';

// The sidebar's head against the real index.html: Status and Inbox each an
// icon and a word, named by their label and title (📁 Projects went to the
// chat header's actions); icons only (a
// phone, or a list too narrow for the words) the icon alone, at least 44 px,
// the Inbox count on the icon's corner; New Chat says New there, and + New
// where only that is short. The Inbox count from a faked /api/inbox.
const read = (relative) => readFile(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const indexHtml = await read('../index.html');
const storeSource = await read('./store.js');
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

const ask = (id, extra = {}) => ({ id, kind: 'ask', status: 'pending', question: `Water the ${id}?`, conversationId: `conv-${id}`, createdAt: new Date().toISOString(), ...extra });
let items = [ask('fern'), ask('ivy'), ask('moss')];
globalThis.fetch = async (rawUrl) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const body = url.pathname.endsWith('/api/inbox')
    ? { relays: [{ id: 'self', name: 'bench-relay', self: true, reachable: true, items }] }
    : {};
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const ui = await import('./inbox-ui.js');
const button = (id) => document.getElementById(id);
const parts = (id) => ({
  title: button(id).getAttribute('title'),
  label: button(id).getAttribute('aria-label'),
  icon: button(id).querySelector(':scope > .head-icon')?.textContent,
  iconHidden: button(id).querySelector(':scope > .head-icon')?.getAttribute('aria-hidden'),
  word: button(id).querySelector(':scope > .head-word')?.textContent,
});

const rule = (css, selector) => {
  const at = css.indexOf(`${selector} {`);
  return at < 0 ? '' : css.slice(at, css.indexOf('}', at));
};

test('Status and Inbox: an icon and a word, the name as label and title; Projects is no longer in the head', () => {
  const status = tEn('shell.sidebar.status');
  const inbox = tEn('shell.sidebar.inbox');
  assert.deepEqual(parts('status-btn'), { title: status, label: status, icon: '📋', iconHidden: 'true', word: status });
  assert.deepEqual(parts('inbox-btn'), { title: inbox, label: inbox, icon: '📥', iconHidden: 'true', word: inbox });
  assert.equal(button('inbox-btn').getAttribute('aria-pressed'), 'false');
  assert.equal(document.querySelector('.sidebar-header #projects-btn'), null, '📁 left the sidebar\'s head');
  assert.equal(button('projects-btn').closest('#chat-header-actions')?.id, 'chat-header-actions', 'it is one of the chat header\'s actions');
  assert.equal(button('projects-btn').getAttribute('aria-pressed'), 'false');
  assert.equal(button('new-conv-btn').querySelector('.head-word')?.textContent, '+ New Chat');
  assert.equal(button('new-conv-btn').querySelector('.head-word > .head-word-wide')?.textContent, ' Chat');
  assert.equal(button('new-conv-btn').querySelector('.head-word-phone')?.textContent, 'New');
  // 📊 stays Check usage's.
  assert.equal(button('usage-btn').textContent, '📊');
});

test('the Inbox count is a badge in the button, after the word; the label says it', async () => {
  ui.startInbox();
  await ui.refreshInbox();
  const badge = document.getElementById('inbox-count');
  assert.equal(badge.parentElement, button('inbox-btn'));
  assert.equal(badge.previousElementSibling, button('inbox-btn').querySelector('.head-word'));
  assert.equal(badge.textContent, '3');
  assert.equal(badge.classList.contains('is-urgent'), false);
  assert.equal(button('inbox-btn').getAttribute('aria-label'), 'Inbox, 3 questions waiting');
  assert.equal(parts('inbox-btn').title, tEn('shell.sidebar.inbox'), 'the title keeps the name');
  assert.equal(parts('inbox-btn').icon, '📥', 'the count leaves the icon');

  items = [ask('fern', { urgency: 'now' }), ask('ivy')];
  await ui.refreshInbox();
  assert.equal(badge.textContent, '1');
  assert.ok(badge.classList.contains('is-urgent'));
  assert.equal(button('inbox-btn').getAttribute('aria-label'), 'Inbox, 1 urgent of 2 waiting');
});

test('icons only (a phone, or a list too narrow for the words): the icon alone, 44 px targets, the count on the icon', () => {
  const css = [...document.querySelectorAll('style')].map((node) => node.textContent).join('\n');
  const only = '.sidebar-header.head-icons-only';
  assert.match(rule(css, `${only} .head-word`), /display: none/);
  assert.match(rule(css, `${only} .head-word-phone`), /display: inline/);
  const target = rule(css, `${only} #status-btn,\n  ${only} #inbox-btn`);
  assert.match(target, /min-width: 44px/);
  assert.match(target, /min-height: 44px/);
  assert.match(target, /position: relative/);
  assert.match(rule(css, `${only} #new-conv-btn`), /min-width: 44px; min-height: 44px/);
  // ⬇ (shown while the app can be installed) is a target as large as theirs.
  assert.match(rule(css, `${only} #install-btn`), /min-width: 44px; min-height: 44px/);
  assert.match(rule(css, `${only} #inbox-btn .inbox-count`), /position: absolute/);
  // Otherwise the word shows, and New Chat keeps its name.
  assert.match(rule(css, '.head-word-phone'), /display: none/);
  // A phone is icons only: the query that makes the sidebar an overlay.
  assert.match(storeSource, /function isOverlaySidebarViewport\(\) \{\n\s*return window\.matchMedia\('\(max-width: 680px\)'\)\.matches;/);
  assert.match(storeSource, /const form = isOverlaySidebarViewport\(\) \? 'I' : /);
  // The short form: + New, the words stay.
  assert.match(rule(css, '.sidebar-header.head-short .head-word-wide'), /display: none/);
  assert.match(rule(css, '.sidebar-header.head-short #new-conv-btn'), /min-width: 44px/);
});

test('the list widens for both buttons; Projects counts no more', () => {
  assert.match(storeSource, /for \(const id of \['status-btn', 'inbox-btn'\]\)/);
  assert.match(storeSource, /for \(const id of \['status-btn', 'inbox-btn', 'inbox-count'\]\)/);
  assert.doesNotMatch(storeSource, /'projects-btn'/);
});
