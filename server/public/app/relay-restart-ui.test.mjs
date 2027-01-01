import test from 'node:test';
import assert from 'node:assert/strict';

import { tEn, escapeRe } from './i18n-test-helper.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// Renders against the real index.html, like host-suspend-ui.test.mjs.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const ui = await import('./relay-restart-ui.js');

test.beforeEach(() => ui.__resetRelayRestartUiForTests());

const min = (minutes) => tEn('relays.restart.minutes', { minutes });
const waitedOf = (waited, limit) => tEn('relays.restart.waitedOf', { waited: min(waited), limit: min(limit) });
const sessions = (count) => tEn('relays.restart.sessions', { count });
const re = (text) => new RegExp(escapeRe(text));

const NOW = Date.parse('2026-10-19T08:12:00Z');
const QUEUED = {
  status: 'queued',
  action: 'restart', // i18n-ignore: protocol values, not shown
  restart: true,
  requestedAt: '2026-10-19T08:00:00Z',
  waitingSince: '2026-10-19T08:00:00Z',
  maxWaitMs: 30 * 60_000,
  holdsNewTurns: true,
  question: null,
  queue: { pendingCount: 2, processingCount: 3, parkedCount: 0 },
  waitingFor: [
    { conversationId: 'c1', title: 'sidebar polish', turns: 1 },
    { conversationId: 'c2', title: 'report builder', turns: 2 },
  ],
  held: { count: 2, conversations: [{ conversationId: 'c3', title: 'notes', count: 2 }] },
  backgroundTasks: [
    { conversationId: 'c4', title: 'nightly export', count: 1, detail: '1 background agent: export', survives: true },
  ],
  survival: { action: 'restart', workersSurvive: true, summary: 'Session workers are separate processes and keep running through a relay restart.' }, // i18n-ignore: protocol values, not shown
};

test('formatWaited and the waited line', () => {
  assert.equal(ui.formatWaited(20_000), tEn('relays.restart.lessThanMinute'));
  assert.equal(ui.formatWaited(12 * 60_000), min(12));
  assert.equal(ui.formatWaited(65 * 60_000), tEn('relays.restart.hoursMinutes', { hours: 1, minutes: 5 }));
  assert.equal(ui.formatWaited(120 * 60_000), tEn('relays.restart.hours', { hours: 2 }));
  assert.equal(ui.formatMaxWait(0), tEn('relays.restart.noLimit'));
  assert.equal(ui.relayRestartWaitedText(QUEUED, NOW), waitedOf(12, 30));
  assert.equal(ui.relayRestartWaitedText({ ...QUEUED, maxWaitMs: 0 }, NOW), tEn('relays.restart.waitedNoLimit', { waited: min(12) }));
  assert.equal(ui.relayRestartWaitedText({ status: 'idle' }, NOW), '');
});

test('the row links the sessions it waits for, says new messages are held and lists background tasks', () => {
  const opened = [];
  const row = ui.renderRelayRestartRow(QUEUED, { nowMs: NOW, handlers: { onOpen: (id) => opened.push(id) } });
  assert.equal(row.dataset.pending, 'relay-shutdown');
  assert.equal(row.querySelector('.pending-action-text').textContent, `🌄 ${tEn('relays.restart.queuedWaiting', { what: sessions(2) })}`);
  assert.equal(row.querySelector('.relay-restart-waited').textContent, `· ${waitedOf(12, 30)}`);
  const links = [...row.querySelectorAll('.relay-restart-waiting-for .relay-restart-session-link')];
  assert.deepEqual(links.map((link) => link.textContent), ['sidebar polish', 'report builder']);
  assert.match(row.querySelector('.relay-restart-waiting-for').textContent, re(`report builder ${tEn('relays.restart.turnsSuffix', { count: 2 })}`));
  links[1].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.deepEqual(opened, ['c2']);
  assert.equal(row.querySelector('.relay-restart-held').textContent, tEn('relays.restart.heldWaiting', { messages: tEn('relays.restart.messages', { count: 2 }) }));
  assert.match(row.querySelector('.relay-restart-background').textContent, re(`nightly export — 1 background agent: export (${tEn('relays.restart.taskKeepsRunning')})`));
  const buttons = [...row.querySelectorAll('button')].map((btn) => btn.textContent);
  assert.deepEqual(buttons, [tEn('relays.restart.restartNow'), tEn('relays.restart.cancelRestart')]);
});

test('the question: Restart now, Keep waiting (another period) and Cancel', () => {
  const calls = [];
  const asking = { ...QUEUED, question: { askedAt: '2026-10-19T08:30:00Z' } };
  const row = ui.renderRelayRestartRow(asking, {
    nowMs: NOW,
    handlers: {
      onRestartNow: () => calls.push('now'),
      onKeepWaiting: () => calls.push('keep'),
      onCancel: () => calls.push('cancel'),
    },
  });
  assert.equal(row.dataset.asking, '1');
  assert.match(row.querySelector('.pending-action-text').textContent, re(tEn('relays.restart.askRestartFor', { waited: min(30), what: sessions(2) })));
  const buttons = [...row.querySelectorAll('button')];
  assert.deepEqual(buttons.map((btn) => btn.textContent), [tEn('relays.restart.restartNow'), tEn('relays.restart.keepWaiting', { wait: min(30) }), tEn('relays.restart.cancelRestart')]);
  for (const btn of buttons) btn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.deepEqual(calls, ['now', 'keep', 'cancel']);
});

test('a restarting row has no buttons', () => {
  const row = ui.renderRelayRestartRow({ status: 'shutting_down', action: 'restart' }, { nowMs: NOW }); // i18n-ignore: protocol values, not shown
  assert.equal(row.querySelectorAll('button').length, 0);
  assert.equal(row.textContent, `🌄 ${tEn('relays.restart.restartingNow')}`);
});

test('waited labels update in place', () => {
  const root = document.createElement('div');
  root.appendChild(ui.renderRelayRestartRow(QUEUED, { nowMs: NOW }));
  ui.refreshRelayRestartWaitedLabels(QUEUED, NOW + 5 * 60_000, root);
  assert.equal(root.querySelector('.relay-restart-waited').textContent, `· ${waitedOf(17, 30)}`);
});

test('the confirmation: running turns get "when idle" and "now", background tasks say whether they survive', () => {
  const html = ui.renderRestartConfirmBody(QUEUED, { maxWaitMs: 30 * 60_000 });
  assert.match(html, re(tEn('relays.restart.confirmWaits')));
  assert.match(html, /<strong>sidebar polish<\/strong>/);
  assert.match(html, re(`<strong>report builder</strong> ${tEn('relays.restart.turnsSuffix', { count: 2 })}`));
  assert.match(html, re(tEn('relays.restart.confirmHeldCount', { messages: tEn('relays.restart.messages', { count: 2 }) })));
  assert.match(html, re(tEn('relays.restart.confirmAsksAfter', { wait: min(30) })));
  assert.match(html, re(tEn('relays.restart.tasksKeepRunning')));
  assert.match(html, /nightly export<\/strong> — 1 background agent: export/);
  assert.match(html, re(`onclick="confirmRestartWebRelay()">🌄 ${tEn('relays.restart.whenIdle')}<`));
  assert.match(html, re(`onclick="confirmRestartRelayNow()">${tEn('relays.restart.restartNow')}<`));

  const idle = ui.renderRestartConfirmBody({ waitingFor: [], held: { count: 0 }, backgroundTasks: [] });
  assert.match(idle, re(tEn('relays.restart.confirmIdle')));
  assert.match(idle, re(`🌄 ${tEn('relays.restart.restartWebRelay')}<`));
  assert.doesNotMatch(idle, /confirmRestartRelayNow/);
});

test('restart now names the sessions it does not wait for; tasks that stop are listed first', () => {
  const html = ui.renderRestartNowBody(QUEUED);
  assert.match(html, re(tEn('relays.restart.nowWithoutWaiting', { sessions: sessions(2) })));
  assert.match(html, re(tEn('relays.restart.workersKeepRunning')));
  const stopping = ui.renderRestartNowBody({
    ...QUEUED,
    survival: { workersSurvive: false, summary: 'The relay runs as a systemd service' },
    backgroundTasks: [
      { title: 'nightly export', detail: '1 background agent: export', survives: false },
      { title: 'cloud chat', detail: '1 background agent: build', survives: true },
    ],
  }, { action: 'shutdown' });
  assert.match(stopping, re(tEn('relays.restart.shutdownNowMayCutOff', { sessions: sessions(2) })));
  assert.match(stopping, new RegExp(`${escapeRe(tEn('relays.restart.tasksMayStop'))}[\\s\\S]*nightly export[\\s\\S]*${escapeRe(tEn('relays.restart.tasksKeepRunning'))}[\\s\\S]*cloud chat`));
  assert.match(stopping, /systemd service/);
  const queued = ui.renderRestartNowBody(QUEUED, { offerCancel: true });
  assert.match(queued, re(`onclick="cancelQueuedRelayRestart()">${tEn('relays.restart.cancelRestart')}<`));
});

test('describeRestartBackgroundTask reads as a session line with its fate', () => {
  assert.equal(ui.describeRestartBackgroundTask({ title: 'a', detail: '2 background agents: x; y', survives: true }), tEn('relays.restart.taskLine', { title: 'a', detail: '2 background agents: x; y', fate: tEn('relays.restart.taskKeepsRunning') }));
  assert.equal(ui.describeRestartBackgroundTask({ title: 'b', count: 1, survives: false }), tEn('relays.restart.taskLine', { title: 'b', detail: tEn('relays.restart.backgroundTasks', { count: 1 }), fate: tEn('relays.restart.taskMayStop') }));
});

test('a task held since the last restart reads as not yet confirmed', () => {
  const held = { title: 'soak', detail: '1 task not yet confirmed since the last relay restart: npm run soak', survives: null };
  assert.equal(ui.describeRestartBackgroundTask(held), tEn('relays.restart.taskLine', { title: 'soak', detail: held.detail, fate: tEn('relays.restart.taskUnconfirmed') }));
  const row = ui.renderRelayRestartRow({ ...QUEUED, backgroundTasks: [held] }, { nowMs: NOW });
  assert.match(row.querySelector('.relay-restart-background').textContent, re(`(${tEn('relays.restart.taskUnconfirmed')})`));
  const html = ui.renderRestartConfirmBody({ ...QUEUED, backgroundTasks: [held] });
  assert.match(html, re(tEn('relays.restart.tasksUnconfirmed')));
  assert.doesNotMatch(html, re(tEn('relays.restart.tasksKeepRunning')));
});

test('restart now on a queued shutdown sends a shutdown, naming the request it was shown', async () => {
  const sent = [];
  globalThis.fetch = async (url, opts = {}) => {
    sent.push({ url: String(url), body: opts.body ? JSON.parse(opts.body) : null });
    return { ok: true, status: 200, json: async () => ({ ok: true, accepted: true, status: 'shutting_down' }) };
  };
  const shutdown = { ...QUEUED, action: 'shutdown', restart: false };
  ui.openRestartNowConfirmation(shutdown);
  assert.match(document.getElementById('summary-modal-body').innerHTML, re(tEn('relays.restart.shutDownNow')));
  await ui.confirmRestartRelayNow();
  const post = sent.find((entry) => entry.body?.immediate);
  assert.ok(post, 'an immediate request went out');
  assert.equal(post.body.restart, false);
  assert.equal(post.body.expectRequestedAt, QUEUED.requestedAt);
  assert.equal(post.body.reason, 'manual-shutdown-now');
});

test('a dialog shown for a queued request closes once that request is gone', () => {
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, ...QUEUED }) });
  ui.openRestartNowConfirmation(QUEUED);
  const modal = document.getElementById('summary-modal');
  assert.ok(modal.classList.contains('visible'));
  ui.noteRelayRestartStateForDialogs(QUEUED);
  assert.ok(modal.classList.contains('visible'), 'the same request: stays');
  ui.noteRelayRestartStateForDialogs({ status: 'idle' });
  assert.equal(modal.classList.contains('visible'), false);
});
