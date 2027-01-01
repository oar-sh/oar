import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeRe, tEn } from './i18n-test-helper.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// Renders against the real index.html so the banner/menu ids stay honest.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const ui = await import('./host-suspend-ui.js');
const { formatUsageLimitTime } = await import('./usage-limit-ui.js');
const { setActiveLocale } = await import('./i18n-core.mjs');
const { blockersFromActivity } = await import('../../services/host-suspend-service.mjs');

// The relay's own detail line for a running turn (data, not OAR's chrome).
const TURN_DETAIL = 'turn running'; // i18n-ignore: relay data

test.beforeEach(() => ui.__resetHostSuspendUiForTests());

test('formatCountdown renders m:ss and clamps at zero', () => {
  const now = Date.parse('2026-09-27T00:00:00Z');
  assert.equal(ui.formatCountdown('2026-09-27T00:00:27Z', now), '0:27');
  assert.equal(ui.formatCountdown('2026-09-27T00:02:00Z', now), '2:00');
  assert.equal(ui.formatCountdown('2026-09-26T23:59:00Z', now), '0:00');
  assert.equal(ui.formatCountdown(null, now), null);
});

test('describeHostSuspendBlocker reads as a session line', () => {
  assert.equal(ui.describeHostSuspendBlocker({ kind: 'turn', title: 'sidebar polish', detail: TURN_DETAIL }), `sidebar polish — ${TURN_DETAIL}`);
  assert.equal(ui.describeHostSuspendBlocker({ kind: 'background', title: 'report builder', detail: '1 background agent: export' }), 'report builder — 1 background agent: export');
  assert.match(ui.describeHostSuspendBlocker({ kind: 'ci', title: 'example-org/demo', detail: 'CI on main (in_progress)' }), new RegExp(`^${escapeRe(tEn('bots.suspend.ciIn', { repo: 'example-org/demo' }))} — CI on main`));
  assert.equal(ui.describeHostSuspendBlocker({ kind: 'ci-checking', detail: 'Checking CI state of 1 workspace' }), 'Checking CI state of 1 workspace');
});

// Blockers as the relay sends them now: structured fields next to its English
// detail (services/host-activity.mjs, background-work-view.mjs,
// github-ci-activity-service.mjs). The details are the relay's own text.
const RESUME_AT = '2026-09-27T05:00:00.000Z';
const STRUCTURED = [
  { kind: 'turn', title: 'sidebar polish', count: 1, detail: 'turn running' }, // i18n-ignore: relay data
  { kind: 'turn', title: 'sidebar polish', count: 3, detail: '3 turns running' },
  { kind: 'background', title: 'report builder', count: 1, what: 'export', detail: '1 background agent: export' },
  { kind: 'background', title: 'report builder', count: 2, what: 'export; lint', detail: '2 background agents: export; lint' },
  { kind: 'boot', detail: 'the relay just started, sessions are still reporting' }, // i18n-ignore: relay data
  { kind: 'ci-unknown', title: 'example-org/demo', error: 'gh-missing', detail: 'CI state of example-org/demo unknown (gh-missing)' },
  { kind: 'ci-checking', count: 1, detail: 'Checking CI state of 1 workspace' },
  { kind: 'ci-checking', count: 4, detail: 'Checking CI state of 4 workspaces' },
];

test('describeHostSuspendBlocker in English: the line worded from the fields equals the relay\'s own detail', () => {
  for (const blocker of STRUCTURED) {
    const expected = blocker.title && ['turn', 'background'].includes(blocker.kind) ? `${blocker.title} — ${blocker.detail}` : blocker.detail;
    assert.equal(ui.describeHostSuspendBlocker(blocker), expected, JSON.stringify(blocker));
  }
  // A paused turn: the relay's ISO time becomes this page's clock time.
  const paused = ui.describeHostSuspendBlocker({ kind: 'turn', title: 'a', count: 1, pauseLabel: '5-hour limit', resumeAt: RESUME_AT, detail: `turn paused at the Claude 5-hour limit until ${RESUME_AT}` });
  assert.equal(paused, `a — ${tEn('bots.suspend.turnPaused', { label: '5-hour limit', time: formatUsageLimitTime(RESUME_AT) })}`);
  assert.doesNotMatch(paused, /T05:00:00/);
  // A kind this page does not know: the relay's detail, as today.
  assert.equal(ui.describeHostSuspendBlocker({ kind: 'later-kind', title: 'x', count: 2, detail: 'relay text' }), 'x — relay text');
  // An older relay's turn (count and detail, no other field), and a paused
  // turn whose time this page cannot read: the detail as sent.
  const olderPause = 'turn paused at the Claude weekly limit until 2026-09-27T05:00:00.000Z'; // i18n-ignore: relay data
  assert.equal(ui.describeHostSuspendBlocker({ kind: 'turn', title: 'a', count: 1, detail: olderPause }), `a — ${olderPause}`);
  assert.equal(ui.describeHostSuspendBlocker({ kind: 'turn', title: 'a', count: 1, pauseLabel: 'weekly limit', resumeAt: 'soon', detail: olderPause }), `a — ${olderPause}`);
  // The CI error as sent, a trailing newline included, like the detail.
  const ci = { kind: 'ci-unknown', title: 'example-org/demo', error: 'Command failed\n', detail: 'CI state of example-org/demo unknown (Command failed\n)' };
  assert.equal(ui.describeHostSuspendBlocker({ ...ci, detail: '' }), ci.detail);
});

test('the lines of a queued suspend\'s state (the relay\'s normalised blockers) are worded from their fields', (t) => {
  const paused = { kind: 'turn', conversationId: 'c1', title: 'a', count: 1, pauseLabel: '5-hour limit', resumeAt: RESUME_AT, detail: `turn paused at the Claude 5-hour limit until ${RESUME_AT}` };
  const blockers = blockersFromActivity({ blockers: [...STRUCTURED, paused] });
  const english = blockers.map(ui.describeHostSuspendBlocker);
  assert.equal(english.at(-1), `a — ${tEn('bots.suspend.turnPaused', { label: '5-hour limit', time: formatUsageLimitTime(RESUME_AT) })}`);
  assert.deepEqual(english.slice(0, -1), STRUCTURED.map(ui.describeHostSuspendBlocker));
  t.after(() => setActiveLocale('en'));
  setActiveLocale('ja', {
    'bots.suspend.turnPaused': '{label}で一時停止中（{time} まで）',
    'bots.suspend.backgroundAgents_other': 'バックグラウンドエージェント {count} 件: {what}',
    'bots.suspend.ciUnknownWhy': '{repo} の CI 状態は不明です（{error}）',
  });
  const ja = blockers.map(ui.describeHostSuspendBlocker);
  assert.equal(ja[2], 'report builder — バックグラウンドエージェント 1 件: export');
  assert.equal(ja[5], 'example-org/demo の CI 状態は不明です（gh-missing）');
  assert.equal(ja.at(-1), `a — 5-hour limitで一時停止中（${formatUsageLimitTime(RESUME_AT)} まで）`);
});

test('describeHostSuspendBlocker in Japanese: each kind from the catalog, no English detail', (t) => {
  t.after(() => setActiveLocale('en'));
  setActiveLocale('ja', {
    'bots.suspend.turnRunning': '実行中のターン',
    'bots.suspend.turnsRunning_other': '実行中のターン {count} 件',
    'bots.suspend.turnPaused': 'Claude の{label}で一時停止中（{time} まで）',
    'bots.suspend.backgroundAgents_other': 'バックグラウンドエージェント {count} 件: {what}',
    'bots.suspend.booting': 'リレーが起動したばかりで、セッションがまだ報告中です',
    'bots.suspend.ciUnknownWhy': '{repo} の CI 状態は不明です（{error}）',
    'bots.suspend.ciCheckingCount_other': '{count} 個のワークスペースの CI 状態を確認中',
  });
  const lines = [...STRUCTURED, { kind: 'turn', title: 'a', count: 1, pauseLabel: '5-hour limit', resumeAt: RESUME_AT, detail: `turn paused at the Claude 5-hour limit until ${RESUME_AT}` }]
    .map((blocker) => [blocker, ui.describeHostSuspendBlocker(blocker)]);
  for (const [blocker, line] of lines) {
    assert.ok(!line.includes(blocker.detail), `${blocker.kind}: ${line}`);
    assert.match(line, /[\u3040-\u30ff\u4e00-\u9fff]/, `${blocker.kind}: ${line}`);
  }
  assert.deepEqual(lines.map(([, line]) => line), [
    'sidebar polish — 実行中のターン',
    'sidebar polish — 実行中のターン 3 件',
    'report builder — バックグラウンドエージェント 1 件: export',
    'report builder — バックグラウンドエージェント 2 件: export; lint',
    'リレーが起動したばかりで、セッションがまだ報告中です',
    'example-org/demo の CI 状態は不明です（gh-missing）',
    '1 個のワークスペースの CI 状態を確認中',
    '4 個のワークスペースの CI 状態を確認中',
    `a — Claude の5-hour limitで一時停止中（${formatUsageLimitTime(RESUME_AT)} まで）`,
  ]);
});

test('banner text: queued lists the first two blockers, countdown shows the clock', () => {
  const queued = { status: 'queued', blockers: [
    { kind: 'turn', title: 'a', detail: TURN_DETAIL },
    { kind: 'turn', title: 'b', detail: TURN_DETAIL },
    { kind: 'turn', title: 'c', detail: TURN_DETAIL },
  ] };
  assert.equal(ui.hostSuspendBannerText(queued), `💤 ${tEn('bots.suspend.queuedFor', { summary: `a — ${TURN_DETAIL}; b — ${TURN_DETAIL}; ${tEn('bots.suspend.more', { count: 1 })}` })}`);
  const now = Date.parse('2026-09-27T00:00:00Z');
  assert.equal(ui.hostSuspendBannerText({ status: 'countdown', fireAt: '2026-09-27T00:00:30Z' }, now), `💤 ${tEn('bots.suspend.countdown', { countdown: '0:30' })}`);
  assert.equal(ui.hostSuspendBannerText({ status: 'idle' }), '');
});

test('relay shutdown banner text names how many sessions it waits for', () => {
  const sessions = [{ conversationId: 'c1', title: 'a', turns: 1 }, { conversationId: 'c2', title: 'b', turns: 2 }];
  assert.equal(
    ui.relayShutdownBannerText({ status: 'queued', action: 'restart', waitingFor: sessions, queue: { pendingCount: 1, processingCount: 3, parkedCount: 0 } }),
    '🌄 Relay restart queued — waiting for 2 sessions',
  );
  // A state without the list (an older relay) still counts the turns.
  assert.equal(
    ui.relayShutdownBannerText({ status: 'queued', action: 'restart', queue: { pendingCount: 0, processingCount: 1, parkedCount: 0 } }),
    '🌄 Relay restart queued — waiting for 1 running turn',
  );
  assert.equal(
    ui.relayShutdownBannerText({ status: 'queued', action: 'shutdown', queue: { pendingCount: 2, processingCount: 0, parkedCount: 1 } }),
    '⏻ Relay shutdown queued — nothing is running, going ahead now',
  );
  assert.equal(
    ui.relayShutdownBannerText({ status: 'queued', action: 'restart', waitingFor: sessions, maxWaitMs: 30 * 60_000, question: { askedAt: '2026-10-19T08:30:00Z' } }),
    '🌄 The relay restart has waited 30 min for 2 sessions — restart now, keep waiting or cancel?',
  );
  assert.equal(ui.relayShutdownBannerText({ status: 'shutting_down', action: 'restart' }), '🌄 Relay restarting now…');
  assert.equal(ui.relayShutdownBannerText({ status: 'idle' }), '');
});

test('applyHostSuspendState shows the banner with a Cancel button and flips the menu label', () => {
  ui.applyHostSuspendState({ status: 'queued', blockers: [{ kind: 'turn', title: 'report builder', detail: TURN_DETAIL }] });
  const banner = document.getElementById('pending-action-banner');
  assert.ok(banner.classList.contains('visible'));
  assert.equal(banner.hidden, false);
  assert.ok(banner.textContent.includes(tEn('bots.suspend.queuedFor', { summary: `report builder — ${TURN_DETAIL}` })));
  assert.ok(banner.querySelector('.pending-action-cancel'));
  assert.equal(document.getElementById('chat-menu-suspend-host').textContent, `💤 ${tEn('bots.suspend.menuPending')}`);

  ui.applyHostSuspendState({ status: 'idle', blockers: [] });
  assert.equal(banner.classList.contains('visible'), false);
  assert.equal(banner.hidden, true);
  assert.equal(document.getElementById('chat-menu-suspend-host').textContent, `💤 ${tEn('bots.suspend.menu')}`);
});

test('a queued relay restart gets its own row and menu label; both rows coexist', () => {
  ui.applyHostSuspendState({ status: 'countdown', fireAt: new Date(Date.now() + 25_000).toISOString(), blockers: [] });
  ui.applyRelayShutdownState({ status: 'queued', action: 'restart', queue: { pendingCount: 0, processingCount: 1, parkedCount: 0 } });
  const rows = document.querySelectorAll('#pending-action-banner .pending-action-row');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].dataset.pending, 'host-suspend');
  assert.equal(rows[1].dataset.pending, 'relay-shutdown');
  assert.equal(document.getElementById('chat-menu-restart-relay').textContent, `🌄 ${tEn('bots.restart.menuPending')}`);
  ui.applyRelayShutdownState({ status: 'idle' });
  assert.equal(document.getElementById('chat-menu-restart-relay').textContent, `🌄 ${tEn('bots.restart.menu')}`);
});

test('applyPendingActionsFromStatus reads both states off a /api/status payload', () => {
  ui.applyPendingActionsFromStatus({
    pendingCount: 0, processingCount: 2, parkedCount: 0,
    hostSuspend: { status: 'queued', blockers: [] },
    relayShutdown: { status: 'queued', action: 'restart' },
  });
  assert.equal(ui.isHostSuspendPending(), true);
  assert.equal(ui.isRelayShutdownPending(), true);
  assert.equal(ui.getRelayShutdownState().queue.processingCount, 2);
});
