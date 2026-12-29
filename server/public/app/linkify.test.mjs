import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

import {
  CARD_LINK_CLASS,
  MAX_URL_CHARS,
  appendLinkedText,
  buildLink,
  fillLinkSlots,
  linkSlotsHtml,
  safeHttpHref,
  splitLinks,
} from './linkify.mjs';
import { buildAskCard, buildCardItem } from './inbox-view.mjs';

// Links in card text (linkify.mjs): what becomes a link, what stays text,
// where a URL ends, the work a long text costs, and that the Inbox's cards
// and the session's question cards both go through this one module. Every
// address is made up.

const doc = new JSDOM('<!doctype html><html><head></head><body></body></html>').window.document;

/** `text` drawn into a fresh <pre>: the node, its links as [text, href], and the text nodes' texts. */
function draw(text) {
  const node = appendLinkedText(doc, doc.createElement('pre'), text);
  return {
    node,
    links: [...node.querySelectorAll('a')].map((link) => [link.textContent, link.getAttribute('href')]),
    plain: [...node.childNodes].filter((child) => child.nodeType === 3).map((child) => child.nodeValue),
  };
}

test('a plain URL becomes a link that opens in a new tab', () => {
  const { node, links } = draw('https://example.com/preview/42');
  assert.deepEqual(links, [['https://example.com/preview/42', 'https://example.com/preview/42']]);
  const link = node.querySelector('a');
  assert.equal(link.getAttribute('target'), '_blank');
  assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(link.className, CARD_LINK_CLASS);
  assert.equal(node.childNodes.length, 1, 'nothing beside the link');
  assert.deepEqual(draw('See http://example.com now').links, [['http://example.com', 'http://example.com/']]);
});

test('trailing punctuation stays outside the link', () => {
  for (const tail of ['.', ',', ';', ':', '!', '?', ')', ']', '}', '"', '\'', '\u201d', '\u2019', '...', '?!', ').', '\'.']) {
    const { links, plain, node } = draw(`Look at https://example.com/a/b${tail} then go on`);
    assert.deepEqual(links, [['https://example.com/a/b', 'https://example.com/a/b']], `tail ${tail}`);
    assert.deepEqual(plain, ['Look at ', `${tail} then go on`], `tail ${tail}`);
    assert.equal(node.textContent, `Look at https://example.com/a/b${tail} then go on`);
  }
  // Punctuation inside a URL is the URL's.
  assert.deepEqual(draw('https://example.com/a.b,c;d:e!f?g=1.').links, [['https://example.com/a.b,c;d:e!f?g=1', 'https://example.com/a.b,c;d:e!f?g=1']]);
});

test('two URLs in one text are two links, the text between them kept', () => {
  const { links, plain, node } = draw('First https://example.com/one, then http://example.org/two?x=1&y=2.');
  assert.deepEqual(links, [
    ['https://example.com/one', 'https://example.com/one'],
    ['http://example.org/two?x=1&y=2', 'http://example.org/two?x=1&y=2'],
  ]);
  assert.deepEqual(plain, ['First ', ', then ', '.']);
  assert.equal(node.textContent, 'First https://example.com/one, then http://example.org/two?x=1&y=2.');
});

test('a URL in brackets: the closing bracket is the text\'s unless the URL opened it', () => {
  assert.deepEqual(draw('(see https://example.com/a)').links, [['https://example.com/a', 'https://example.com/a']]);
  assert.deepEqual(draw('[https://example.com/a]').links, [['https://example.com/a', 'https://example.com/a']]);
  assert.deepEqual(draw('{https://example.com/a}').links, [['https://example.com/a', 'https://example.com/a']]);
  assert.deepEqual(draw('<https://example.com/a>').links, [['https://example.com/a', 'https://example.com/a']]);
  assert.deepEqual(draw('[link](https://example.com/a)').links, [['https://example.com/a', 'https://example.com/a']]);
  // A bracket the URL opened stays in it; one more than it opened does not.
  assert.deepEqual(draw('https://example.com/wiki/Lock_(computing)').links.map(([text]) => text), ['https://example.com/wiki/Lock_(computing)']);
  assert.deepEqual(draw('(https://example.com/wiki/Lock_(computing))').links.map(([text]) => text), ['https://example.com/wiki/Lock_(computing)']);
  assert.deepEqual(draw('(https://example.com/wiki/Lock_(computing)).').links.map(([text]) => text), ['https://example.com/wiki/Lock_(computing)']);
});

test('a javascript: URL stays text', () => {
  for (const text of ['javascript:alert(1)', 'JavaScript:alert(document.cookie)', 'javascript://example.com/%0aalert(1)', 'click javascript:void(0) here']) {
    const { node, links } = draw(text);
    assert.deepEqual(links, [], text);
    assert.equal(node.querySelector('a'), null, text);
    assert.equal(node.textContent, text);
  }
  assert.equal(safeHttpHref('javascript:alert(1)'), '');
  assert.equal(safeHttpHref('javascript://example.com/%0aalert(1)'), '');
});

test('data:, file: and every other scheme stay text', () => {
  for (const text of [
    'data:text/html,<script>alert(1)</script>',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'file:///home/dev/notes.txt',
    'ftp://example.com/file',
    'vbscript:msgbox(1)',
    'blob:https-not-a-link',
    'xhttp://example.com/',
    'shttps://example.com/',
    'http://',
    'https:// example.com',
    'http:/example.com',
    '://example.com',
  ]) {
    const { node, links } = draw(text);
    assert.deepEqual(links, [], text);
    assert.equal(node.textContent, text);
  }
  for (const raw of ['data:text/html,x', 'file:///home/dev/a', 'ftp://example.com/', 'blob:https://example.com/1', '', 'example.com']) {
    assert.equal(safeHttpHref(raw), '', raw);
  }
});

test('the scheme check decides, not the scan: only http: and https: get an href', () => {
  assert.equal(safeHttpHref('https://example.com/a'), 'https://example.com/a');
  assert.equal(safeHttpHref('http://example.com'), 'http://example.com/');
  // A part handed in with another scheme never becomes an href by itself.
  for (const part of splitLinks('javascript:alert(1) data:text/html,x file:///home/dev/a https://example.com/ok')) {
    if (part.href) assert.match(part.href, /^https?:\/\//);
  }
});

test('a mixed-case scheme is a link, its text as written', () => {
  const { links } = draw('Open HtTpS://Example.COM/Path and HTTP://example.org/x');
  assert.deepEqual(links, [
    ['HtTpS://Example.COM/Path', 'https://example.com/Path'],
    ['HTTP://example.org/x', 'http://example.org/x'],
  ]);
});

test('a string that looks like HTML stays text: no element is made from it', () => {
  const text = '<img src=x onerror="alert(1)"><script>alert(2)</script><a href="https://example.com/evil" onclick="alert(3)">go</a><b>bold</b>';
  const { node, links } = draw(text);
  assert.equal(node.textContent, text);
  assert.equal(node.querySelectorAll('img, script, b').length, 0);
  // The one element is the link of the URL run, which ends at the quote.
  assert.equal(node.querySelectorAll('*').length, 1);
  assert.deepEqual(links, [['https://example.com/evil', 'https://example.com/evil']]);
  const link = node.querySelector('a');
  assert.deepEqual(link.getAttributeNames().sort(), ['class', 'href', 'rel', 'target']);
  // An attribute cannot ride in on the URL either.
  const sneaky = draw('https://example.com/"onmouseover="alert(1)').node;
  assert.deepEqual(sneaky.querySelector('a').getAttributeNames().sort(), ['class', 'href', 'rel', 'target']);
  assert.equal(sneaky.querySelector('a').textContent, 'https://example.com/');
});

test('white space and line breaks are kept exactly', () => {
  const text = '  Preview:\n\thttps://example.com/p/1  \r\n\n    second line   with   gaps\n  http://example.org/q \n';
  const { node, links, plain } = draw(text);
  assert.equal(node.textContent, text);
  assert.deepEqual(links.map(([shown]) => shown), ['https://example.com/p/1', 'http://example.org/q']);
  assert.deepEqual(plain, ['  Preview:\n\t', '  \r\n\n    second line   with   gaps\n  ', ' \n']);
  // The parts always join to the text again.
  for (const sample of [text, '', ' ', 'no link here', 'https://example.com', '((https://example.com/a))..', 'a://b https://']) {
    assert.equal(splitLinks(sample).map((part) => part.text).join(''), sample);
  }
});

test('a very long text costs work in proportion to its length', () => {
  // Counted in characters looked at (work.steps), not in time.
  const cases = {
    'many links': 'see https://example.com/a/b?c=d, '.repeat(20_000),
    'one endless run after a scheme': `https://example.com/${'a'.repeat(600_000)}`,
    'schemes back to back': 'http://'.repeat(100_000),
    'separators alone': '://'.repeat(200_000),
    'closing brackets': `https://example.com/${')'.repeat(2000)} `.repeat(300),
    'opening and closing brackets': `https://example.com/${'('.repeat(1000)}${')'.repeat(1000)}. `.repeat(300),
    'dots': `https://example.com/${'.'.repeat(2000)} `.repeat(300),
    'no link at all': 'plain words and nothing else. '.repeat(20_000),
    'almost schemes': 'http:/ https:/x ttp://y '.repeat(25_000),
  };
  for (const [name, text] of Object.entries(cases)) {
    const work = { steps: 0 };
    const parts = splitLinks(text, work);
    assert.ok(work.steps <= 4 * text.length, `${name}: ${work.steps} steps for ${text.length} characters`);
    assert.equal(parts.map((part) => part.text).join(''), text, name);
  }
  // Twice the text, twice the work at most (plus the odd character).
  const once = { steps: 0 };
  const twice = { steps: 0 };
  splitLinks(cases['many links'], once);
  splitLinks(cases['many links'].repeat(2), twice);
  assert.ok(twice.steps <= 2 * once.steps + 8, `${twice.steps} against ${once.steps}`);
  assert.equal(splitLinks(cases['many links']).filter((part) => part.href).length, 20_000);
});

test('a run longer than the limit stays text, and the scan goes on behind it', () => {
  const long = `https://example.com/${'a'.repeat(MAX_URL_CHARS)}`;
  const { links, node } = draw(`${long} https://example.com/after`);
  assert.deepEqual(links, [['https://example.com/after', 'https://example.com/after']]);
  assert.equal(node.textContent, `${long} https://example.com/after`);
  const fits = `https://example.com/${'a'.repeat(MAX_URL_CHARS - 'https://example.com/'.length)}`;
  assert.equal(draw(fits).links.length, 1);
});

test('the module uses no regular expression and no HTML sink', () => {
  const source = fs.readFileSync(new URL('./linkify.mjs', import.meta.url), 'utf8');
  const code = source.split('\n').filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*') && !line.trim().startsWith('/*')).join('\n');
  // Every way a pattern meets a string, and every way a string becomes markup.
  for (const banned of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'DOMParser', 'RegExp', '.match(', '.matchAll(', '.search(', '.replace(', '.replaceAll(', '.test(', '.exec(', '.split(']) {
    assert.equal(code.includes(banned), false, banned);
  }
});

test('a view that writes HTML gets a slot per URL, filled with the same link', () => {
  const links = [];
  const escape = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const host = doc.createElement('div');
  // The view's own sink: the slots carry an index and nothing of the text.
  const html = linkSlotsHtml('Read <b>https://example.com/a?x=1&y=2</b>, not javascript:alert(1).', escape, links);
  assert.equal(html, 'Read &lt;b&gt;<span data-card-link-slot="0"></span>&lt;/b&gt;, not javascript:alert(1).');
  host.innerHTML = html;
  fillLinkSlots(host, links, doc);
  assert.equal(host.textContent, 'Read <b>https://example.com/a?x=1&y=2</b>, not javascript:alert(1).');
  assert.equal(host.querySelectorAll('*').length, 1);
  const link = host.querySelector('a');
  assert.equal(link.getAttribute('href'), 'https://example.com/a?x=1&y=2');
  assert.equal(link.getAttribute('target'), '_blank');
  assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
  // A slot without its part is dropped, not left as an element.
  host.innerHTML = '<span data-card-link-slot="7"></span>';
  fillLinkSlots(host, links, doc);
  assert.equal(host.childNodes.length, 0);
  assert.equal(buildLink(doc, { text: 'shown', href: 'https://example.com/' }).textContent, 'shown');
});

// ─── The two views use this module ──────────────────────────────────────────

const NOW = Date.parse('2026-03-02T12:00:00.000Z');
const SELF = { id: 'self', name: 'relay A', self: true, reachable: true };
const PAIRED = { id: 'r-b', name: 'relay B', url: 'https://relay-b.example.test', reachable: true };
const DETAIL = 'Preview: https://example.com/preview/7.\nNot a link: javascript:alert(1)\n  indented   line';

function askItem(extra = {}) {
  return {
    id: 'ask_1',
    kind: 'ask',
    session: { id: 'conv-1', title: 'Harbour survey', startedBy: 'owner' },
    question: 'Look at https://example.com/q?',
    options: ['Yes', 'No'],
    recommendation: 'Read https://example.org/why first',
    detail: DETAIL,
    status: 'pending',
    createdAt: new Date(NOW - 60_000).toISOString(),
    ...extra,
  };
}

function linksOf(node) {
  return [...node.querySelectorAll('a')].map((link) => [link.textContent, link.getAttribute('href'), link.getAttribute('target'), link.getAttribute('rel'), link.className]);
}

test('the Inbox\'s ask card links the URLs of its question, recommendation and Details, here and for a paired relay', () => {
  for (const [relay, mode] of [[SELF, 'inbox'], [PAIRED, 'inbox'], [SELF, 'panel'], [SELF, 'session']]) {
    const card = buildAskCard(doc, askItem(), { relay, mode, now: NOW, answerable: true });
    const question = card.querySelector('.inbox-item-question');
    assert.equal(question.textContent, 'Look at https://example.com/q?');
    assert.deepEqual(linksOf(question), [['https://example.com/q', 'https://example.com/q', '_blank', 'noopener noreferrer', CARD_LINK_CLASS]]);
    assert.deepEqual(linksOf(card.querySelector('.inbox-item-recommendation')), [['https://example.org/why', 'https://example.org/why', '_blank', 'noopener noreferrer', CARD_LINK_CLASS]]);
    const detail = card.querySelector('.inbox-item-detail-text');
    assert.equal(detail.tagName, 'PRE', 'still the pre-wrapped block');
    assert.equal(detail.textContent, DETAIL, 'line breaks and spaces as written');
    assert.deepEqual(linksOf(detail), [['https://example.com/preview/7', 'https://example.com/preview/7', '_blank', 'noopener noreferrer', CARD_LINK_CLASS]]);
    assert.equal(detail.querySelectorAll('*').length, 1, 'the javascript: text made no element');
    // The choices stay buttons with their text.
    assert.equal(card.querySelectorAll('.inbox-choice a').length, 0);
  }
});

test('a card a turn waits on links the URLs of its question in the Inbox, a paired relay\'s too', () => {
  const item = { id: 'q_1', kind: 'ask_user', session: { id: 'conv-2', title: 'Tide tables' }, question: 'Use https://example.com/tides, or javascript:alert(1)?', options: ['Yes'], status: 'pending', createdAt: new Date(NOW - 60_000).toISOString() };
  for (const [relay, paired] of [[SELF, false], [PAIRED, true], [PAIRED, false]]) {
    const card = buildCardItem(doc, item, { relay, now: NOW, paired });
    const question = card.querySelector('.inbox-item-question');
    assert.equal(question.textContent, item.question);
    assert.deepEqual(linksOf(question), [['https://example.com/tides', 'https://example.com/tides', '_blank', 'noopener noreferrer', CARD_LINK_CLASS]]);
  }
});

test('both views take their links from linkify.mjs, and neither finds URLs itself', () => {
  const read = (name) => fs.readFileSync(new URL(name, import.meta.url), 'utf8');
  const inbox = read('./inbox-view.mjs');
  const cards = read('./ask-user-view.js');
  assert.match(inbox, /import \{ appendLinkedText \} from '\.\/linkify\.mjs';/);
  assert.match(cards, /import \{ fillLinkSlots, linkSlotsHtml \} from '\.\/linkify\.mjs';/);
  // The session's question card: its prompt, its context and its fields' notes go through the slots, and the slots are filled.
  assert.equal(cards.split('linkSlotsHtml(').length - 1, 3);
  assert.match(cards, /<div class="relay-question-body">\$\{linkSlotsHtml\(question\.prompt \|\| '', renderLinkedPlainText, cardLinks\)\}<\/div>/);
  assert.match(cards, /<div class="relay-question-context">\$\{linkSlotsHtml\(contextText, renderLinkedPlainText, cardLinks\)\}<\/div>/);
  assert.match(cards, /<div class="relay-field-desc">\$\{linkSlotsHtml\(field\.description, escHtml, cardLinks\)\}<\/div>/);
  assert.match(cards, /fillLinkSlots\(wrapper, cardLinks, document\);/);
  // No second copy: only linkify.mjs knows a scheme or makes the link.
  for (const [name, source] of [['inbox-view.mjs', inbox], ['ask-user-view.js', cards]]) {
    for (const own of ['https?', 'http://', 'https://', '\'://\'']) {
      assert.equal(source.includes(own), false, `${name} holds ${own}`);
    }
  }
});
