import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeRe, tEn } from './i18n-test-helper.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.HTMLInputElement = dom.window.HTMLInputElement;
globalThis.HTMLDetailsElement = dom.window.HTMLDetailsElement;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const { renderSuspendHostModalBody, withStrong } = await import('./action-confirmations.js');

// The relay's own detail line for a running turn (data, not OAR's chrome).
const TURN_DETAIL = 'turn running'; // i18n-ignore: relay data

test('idle: plain confirm with the 30 second note', () => {
  const html = renderSuspendHostModalBody({ state: { status: 'idle', pending: false }, blockers: [] });
  assert.ok(html.includes(`<strong>${tEn('bots.suspend.delay')}</strong>`));
  assert.match(html, /onclick="confirmSuspendHost\(\)"/);
  assert.ok(html.includes(`💤 ${tEn('bots.suspend.menu')}<`));
  assert.doesNotMatch(html, /suspend-host-blockers/);
});

test('busy: per-session list and the "when idle" button', () => {
  const html = renderSuspendHostModalBody({
    state: { status: 'idle', pending: false },
    blockers: [
      { kind: 'turn', title: 'sidebar polish', detail: TURN_DETAIL },
      { kind: 'background', title: 'report builder', detail: '1 background agent: export the PDF' },
      { kind: 'ci', title: 'example-org/demo', detail: 'CI on feature/export (in_progress)' },
    ],
  });
  assert.ok(html.includes(tEn('bots.suspend.busyLead')));
  assert.ok(html.includes(`<li>sidebar polish — ${TURN_DETAIL}</li>`));
  assert.match(html, /<li>report builder — 1 background agent: export the PDF<\/li>/);
  assert.ok(html.includes(tEn('bots.suspend.ciIn', { repo: 'example-org/demo' })));
  assert.ok(html.includes(tEn('bots.suspend.busyHelp')));
  assert.ok(html.includes(`💤 ${tEn('bots.suspend.whenIdle')}<`));
});

test('already queued: shows blockers and a cancel button instead of confirm', () => {
  const html = renderSuspendHostModalBody({
    state: { status: 'queued', pending: true, blockers: [] },
    blockers: [{ kind: 'turn', title: 'report builder', detail: TURN_DETAIL }],
  });
  assert.ok(html.includes(tEn('bots.suspend.alreadyQueued')));
  assert.match(html, /onclick="cancelQueuedHostSuspend\(\)"/);
  assert.doesNotMatch(html, /confirmSuspendHost/);
});

test('countdown: shows the remaining time', () => {
  const html = renderSuspendHostModalBody({
    state: { status: 'countdown', pending: true, fireAt: new Date(Date.now() + 20_000).toISOString() },
    blockers: [],
  });
  const [lead] = tEn('bots.suspend.countdownModal').split('{countdown}');
  assert.match(html, new RegExp(`${escapeRe(lead)}<strong>0:(19|20)</strong>`));
});

test('unsupported platform: no confirm at all', () => {
  const html = renderSuspendHostModalBody({ supported: false });
  assert.ok(html.includes(tEn('bots.suspend.unsupported')));
  assert.doesNotMatch(html, /confirmSuspendHost/);
});

test('escapes blocker text', () => {
  const html = renderSuspendHostModalBody({ blockers: [{ kind: 'turn', title: '<img src=x>', detail: TURN_DETAIL }] });
  assert.doesNotMatch(html, /<img src=x>/);
  assert.match(html, /&lt;img src=x&gt;/);
});

test('withStrong keeps $ patterns in the value as typed', () => {
  for (const title of ['cost $$ fix', 'run $& now', 'a $` b', "c $' d", 'e $1 f']) {
    const template = tEn('bots.kill.question');
    assert.equal(withStrong(template, 'title', title), template.split('{title}').join(`<strong>${title.replace(/&/g, '&amp;')}</strong>`));
  }
  assert.equal(withStrong('{title}', 'title', '<b>&</b>'), '<strong>&lt;b&gt;&amp;&lt;/b&gt;</strong>');
});
