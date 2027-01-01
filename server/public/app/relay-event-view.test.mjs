import test from 'node:test';
import assert from 'node:assert/strict';

import { escapeRe, tEn } from './i18n-test-helper.mjs';

import * as shared from '../../../shared/relay-events.mjs';
import {
  RELAY_EVENT_LEAD,
  RELAY_EVENT_MESSAGE_KIND,
  isRelayEventMessage,
  parseRelayEventMessageText,
  relayEventSummaryText,
  renderRelayEventRowHtml,
  renderWatchedBadgeHtml,
  renderWatchingChipHtml,
  renderWatchingPanelHtml,
  watchedInfoText,
  watchersOf,
  watchingChipHint,
  watchingChipShortText,
  watchingChipText,
  watchingSummary,
} from './relay-event-view.mjs';

const event = (type, detail = {}, session = { id: 'conv-fixture-orbit', title: 'Orbit camera' }) => ({ v: 1, relay: { id: 'self', name: 'bench-relay' }, session, type, at: '2026-01-01T10:00:00.000Z', detail });

test('the browser copy matches shared/relay-events.mjs', () => {
  assert.equal(RELAY_EVENT_LEAD, shared.RELAY_EVENT_LEAD);
  assert.equal(RELAY_EVENT_MESSAGE_KIND, shared.RELAY_EVENT_MESSAGE_KIND);
  const samples = [
    shared.buildRelayEventMessageText([event('question_asked', { prompt: 'Ship?', options: ['Yes'] }), event('turn_end', { preview: 'done' })]),
    shared.buildRelayEventMessageText(Array.from({ length: 45 }, () => event('task_finished', { kind: 'shell', description: 'npm test', status: 'completed' })), { digest: true }),
    shared.buildRelayEventMessageText([{ type: 'all_idle', detail: { scope: 'all' } }, { type: 'heartbeat', detail: { scope: 'sessions', sessionCount: 1 } }]), // i18n-ignore: protocol values, not shown
    shared.buildRelayEventMessageText([{ ...event('turn_end', { preview: 'ok' }), relay: { id: 'rr_fixture', name: 'lab-relay' } }]),
    shared.buildRelayEventMessageText([
      { type: 'link_lost', relay: { id: 'rr_fixture', name: 'lab-relay' }, at: '2026-01-01T10:30:00.000Z', detail: { since: '2026-01-01T10:00:00.000Z' } },
      { ...event('question_asked', { prompt: 'Ship?' }), relay: { id: 'rr_fixture', name: 'lab-relay' }, replayed: true },
      { type: 'link_restored', relay: { id: 'rr_fixture', name: 'lab-relay' }, at: '2026-01-01T10:31:00.000Z', detail: { since: '2026-01-01T10:00:00.000Z', kept: 1 } },
    ]),
    shared.buildRelayEventMessageText([{ type: 'relay_restarted', session: null, relay: { id: 'self', name: 'bench-relay' }, detail: { stop: 'unknown' } }]), // i18n-ignore: protocol values, not shown
    shared.buildRelayEventMessageText([{ type: 'bot_message_received', session: null, relay: { id: 'self', name: 'bench-relay' }, detail: { botId: 'bot_a', botName: 'Night bot', botKind: 'telegram', sessionId: 'conv-fixture-orbit', input: 'button', text: 'Yes', preview: 'Yes' } }]),
    shared.buildRelayEventMessageText([
      { ...event('turn_end', { preview: 'held' }), held: { reason: 'quiet', from: '23:00', to: '06:00', tz: 'Europe/Berlin' } },
      { ...event('task_failed', { kind: 'shell', description: 'npm test', exitCode: 1 }), held: { reason: 'digest', minutes: 30, subscriptionId: 'sub_fixture' } },
    ]),
    shared.buildRelayEventMessageText([
      event('question_answered', { questionId: 'ask_fixture01', prompt: 'Which?', answer: 'A' }),
      event('board_settled', { boardId: 'brd_fixture01', action: 'exit_only', actionLabel: 'Stop here', title: 'Plan B' }),
    ]),
    'a stray text',
  ];
  for (const text of samples) assert.deepEqual(parseRelayEventMessageText(text), shared.parseRelayEventMessageText(text));
});

test('an event row folds to a summary and opens for a question', () => {
  const text = shared.buildRelayEventMessageText([event('question_asked', { prompt: 'Merge <now>?', options: ['Yes', 'No'] }), event('turn_end', { preview: 'ok' })]);
  const message = { role: 'user', kind: RELAY_EVENT_MESSAGE_KIND, text };
  assert.ok(isRelayEventMessage(message));
  assert.ok(!isRelayEventMessage({ role: 'user', text }));
  const html = renderRelayEventRowHtml(message, { timeText: '10:00' });
  assert.match(html, /^<details class="relay-event-row relay-event-urgent" open>/);
  assert.match(html, new RegExp(`${escapeRe(tEn('relays.event.rowTag'))}</span><span class="relay-event-text">${escapeRe(`${tEn('relays.event.count', { count: 2 })} · ${tEn('relays.eventType.questionAsked')}, ${tEn('relays.eventType.turnEnd')}`)}</span><span class="relay-event-time">10:00`));
  assert.match(html, /Merge &lt;now&gt;\?/);
  assert.doesNotMatch(html, /\[relay event\] session/, 'the line prefix is not repeated on every line');
  const quiet = renderRelayEventRowHtml({ role: 'user', kind: RELAY_EVENT_MESSAGE_KIND, text: shared.buildRelayEventMessageText([event('turn_end', { preview: 'ok' })]) });
  assert.match(quiet, /^<details class="relay-event-row">/);
  assert.equal(relayEventSummaryText({ count: 45, types: ['task_finished'], digest: true }), `${tEn('relays.event.digest')} · ${tEn('relays.event.count', { count: 45 })} · ${tEn('relays.eventType.taskFinished')}`);
});

test('a storage hold row carries the urgent style, open, as a question or an error does', () => {
  const text = shared.buildRelayEventMessageText([{ type: 'storage_hold', session: null, relay: { id: 'self', name: 'bench-relay' }, detail: { state: 'entered', cause: 'low-space', freeBytes: 0, since: '2026-01-01T10:00:00.000Z' } }]);
  assert.deepEqual(parseRelayEventMessageText(text).types, ['storage_hold']);
  assert.match(renderRelayEventRowHtml({ role: 'user', kind: RELAY_EVENT_MESSAGE_KIND, text }), /^<details class="relay-event-row relay-event-urgent" open>/);
  assert.ok(shared.RELAY_EVENT_URGENT_TYPES.includes('storage_hold'), 'urgent on the relay as well');
});

test('a chip with no session says what it watches: the storage hold, a project, several things', () => {
  const sub = (events) => ({ id: `sub_${events.join('_')}`, watcher: 'conv-w', relay: 'self', scope: 'sessions', sessions: [], events });
  const chip = (subs) => [watchingChipText(watchingSummary(subs, 'conv-w')), watchingChipShortText(watchingSummary(subs, 'conv-w'))];
  assert.deepEqual(chip([sub(['storage_hold'])]), [tEn('relays.watch.watchingWhat', { what: tEn('relays.watch.what.hold') }), tEn('relays.watch.short.hold')]);
  assert.deepEqual(chip([sub(['project_changed'])]), [tEn('relays.watch.watchingWhat', { what: tEn('relays.watch.what.project') }), tEn('relays.watch.short.project')]);
  assert.deepEqual(chip([sub(['relay_restarted'])]), [tEn('relays.watch.waitingRestart'), tEn('relays.watch.short.restart')]);
  assert.deepEqual(chip([sub(['relay_restarted']), sub(['storage_hold'])]), [tEn('relays.watch.watchingWhat', { what: `${tEn('relays.watch.what.restart')}, ${tEn('relays.watch.what.hold')}` }), tEn('relays.watch.short.events')]);
});

test('bot_message_received: its row is labelled, and a subscription to it alone says so on the chip', () => {
  const text = shared.buildRelayEventMessageText([{ type: 'bot_message_received', session: null, relay: { id: 'self', name: 'bench-relay' }, detail: { botId: 'bot_a', botName: 'Night bot', botKind: 'telegram', input: 'text', text: 'Ship it', preview: 'Ship it' } }]);
  assert.deepEqual(parseRelayEventMessageText(text).types, ['bot_message_received']);
  assert.equal(relayEventSummaryText(parseRelayEventMessageText(text)), `${tEn('relays.event.count', { count: 1 })} · ${tEn('relays.eventType.botMessageReceived')}`);
  assert.match(renderRelayEventRowHtml({ role: 'user', kind: RELAY_EVENT_MESSAGE_KIND, text }), /relay-event-line relay-event-bot-message-received/);
  const summary = watchingSummary([{ id: 'sub_bot', watcher: 'conv-w', relay: 'self', scope: 'sessions', sessions: [], events: ['bot_message_received'] }], 'conv-w');
  assert.deepEqual([watchingChipText(summary), watchingChipShortText(summary)], [tEn('relays.watch.watchingWhat', { what: tEn('relays.watch.what.bot') }), tEn('relays.watch.short.bot')]);
});

test('a replayed row carries its tag and keeps the paired relay\'s name on each line', () => {
  const remote = { id: 'rr_fixture', name: 'lab-relay' };
  const text = shared.buildRelayEventMessageText([
    { type: 'link_lost', relay: remote, at: '2026-01-01T10:30:00.000Z', detail: { since: '2026-01-01T10:00:00.000Z' } },
    { ...event('turn_end', { preview: 'ok' }), relay: remote, replayed: true },
    { type: 'link_restored', relay: remote, at: '2026-01-01T10:31:00.000Z', detail: { since: '2026-01-01T10:00:00.000Z', kept: 1 } },
  ]);
  const html = renderRelayEventRowHtml({ role: 'user', kind: RELAY_EVENT_MESSAGE_KIND, text });
  assert.match(html, new RegExp(`<span class="relay-event-tag relay-event-replayed"[^>]*>${escapeRe(tEn('relays.event.replayed'))}</span>`));
  assert.match(html, new RegExp(`<span class="relay-event-text">${escapeRe(`${tEn('relays.event.count', { count: 3 })} · ${tEn('relays.eventType.linkLost')}, ${tEn('relays.eventType.turnEnd')}, ${tEn('relays.eventType.linkRestored')}`)}</span>`));
  assert.match(html, /<li class="relay-event-line relay-event-turn-end">lab-relay · session/);
  assert.doesNotMatch(html, /Replayed: 1 event/, 'the replay header is the tag, not a line');
});

test('question_answered and board_settled rows are known types with their labels', () => {
  const text = shared.buildRelayEventMessageText([
    event('question_answered', { questionId: 'ask_fixture01', prompt: 'Which?', answer: 'A' }),
    event('board_settled', { boardId: 'brd_fixture01', action: 'approve', actionLabel: 'Approve plan', title: 'Plan A', queuedMessageId: 'msg-fixture-1' }),
  ]);
  const parsed = parseRelayEventMessageText(text);
  assert.deepEqual(parsed.types, ['question_answered', 'board_settled']);
  assert.equal(relayEventSummaryText(parsed), `${tEn('relays.event.count', { count: 2 })} · ${tEn('relays.eventType.questionAnswered')}, ${tEn('relays.eventType.boardSettled')}`);
  const html = renderRelayEventRowHtml({ role: 'user', kind: RELAY_EVENT_MESSAGE_KIND, text });
  assert.match(html, /relay-event-line relay-event-question-answered/);
  assert.match(html, /relay-event-line relay-event-board-settled/);
});

const SUBS = [
  { id: 'sub_a', watcher: 'conv-watcher', scope: 'sessions', sessions: [{ id: 'conv-1' }, { id: 'conv-2' }], events: ['turn_end'] },
  { id: 'sub_b', watcher: 'conv-watcher', scope: 'sessions', sessions: [{ id: 'conv-2' }], events: ['error'], once: true }, // i18n-ignore: protocol values, not shown
  { id: 'sub_c', watcher: 'conv-other', scope: 'all', sessions: 'all', events: ['all_idle'], heartbeatMinutes: 60 },
  { id: 'sub_d', watcher: 'conv-gone', scope: 'sessions', sessions: [{ id: 'conv-1' }], endedAt: '2026-01-01T00:00:00.000Z' },
];

test('relay_restarted: its row is labelled, and a subscription to it alone waits for a restart', () => {
  const text = shared.buildRelayEventMessageText([{ type: 'relay_restarted', session: null, relay: { id: 'self', name: 'bench-relay' }, detail: { stop: 'unknown' } }]); // i18n-ignore: protocol values, not shown
  assert.equal(relayEventSummaryText(parseRelayEventMessageText(text)), `${tEn('relays.event.count', { count: 1 })} · ${tEn('relays.eventType.relayRestarted')}`);
  assert.match(renderRelayEventRowHtml({ role: 'user', kind: RELAY_EVENT_MESSAGE_KIND, text }), /relay-event-line relay-event-relay-restarted/);
  const subscriptions = [{ id: 'sub_fixture1', watcher: 'conv-w', relay: 'self', scope: 'sessions', sessions: [], events: ['relay_restarted'], once: true }];
  const summary = watchingSummary(subscriptions, 'conv-w');
  assert.equal(watchingChipText(summary), tEn('relays.watch.waitingRestart'));
  assert.match(renderWatchingPanelHtml(summary), new RegExp(`<span class="relay-watch-what">${escapeRe(tEn('relays.watch.thisRelay'))}</span><span class="relay-watch-events">relay_restarted · ${escapeRe(tEn('relays.watch.once'))}</span>`));
  assert.deepEqual(watchersOf(subscriptions, 'conv-other'), [], 'no session is watched');
  subscriptions.push({ id: 'sub_fixture2', watcher: 'conv-w', relay: 'self', scope: 'sessions', sessions: [{ id: 'conv-a' }], events: ['turn_end'] });
  assert.equal(watchingChipText(watchingSummary(subscriptions, 'conv-w')), tEn('relays.watch.sessions', { count: 1 }));
});

test('a watcher counts the distinct sessions it watches', () => {
  const summary = watchingSummary(SUBS, 'conv-watcher');
  assert.equal(summary.count, 2);
  assert.equal(summary.all, false);
  assert.equal(watchingChipText(summary), tEn('relays.watch.sessions', { count: 2 }));
  assert.equal(watchingChipText(watchingSummary(SUBS, 'conv-other')), tEn('relays.watch.all'));
  assert.equal(watchingChipText(watchingSummary(SUBS, 'conv-1')), '');
});

test('watchers of a session: listed always, all-subscriptions only where asked', () => {
  assert.deepEqual(watchersOf(SUBS, 'conv-1', { includeAll: false }), ['conv-watcher']);
  assert.deepEqual(watchersOf(SUBS, 'conv-1'), ['conv-watcher', 'conv-other']);
  assert.deepEqual(watchersOf(SUBS, 'conv-other'), [], 'a watcher never watches itself');
  assert.deepEqual(watchersOf(SUBS, 'conv-3', { includeAll: false }), []);
  const badge = renderWatchedBadgeHtml(['conv-watcher'], { conversations: { 'conv-watcher': { title: 'Relay assistant' } } });
  assert.equal(badge, `<span class="conv-watched-badge" title="${tEn('relays.watched.by', { names: 'Relay assistant' })}">${tEn('relays.watched.badge')}</span>`);
});

test('the chip list names each subscription with its Unsubscribe button', () => {
  const html = renderWatchingPanelHtml(watchingSummary(SUBS, 'conv-watcher'), { conversations: { 'conv-1': { title: 'Orbit camera' } } });
  assert.match(html, new RegExp(`Orbit camera, ${escapeRe(tEn('relays.session.fallback', { id: 'conv-2' }))}`));
  assert.match(html, new RegExp(`error · ${escapeRe(tEn('relays.watch.once'))}`));
  assert.equal((html.match(/data-subscription-id="/g) || []).length, 2);
});

test('subscriptions on a paired relay count for the chip, name the relay, and badge none of this relay\'s sessions', () => {
  const subs = [
    ...SUBS,
    { id: 'sub_e', watcher: 'conv-watcher', relay: 'rr_fixture', relayName: 'lab-relay', remoteId: 'sub_there', scope: 'sessions', sessions: [{ id: 'conv-1', title: 'Report builder' }], events: ['turn_end'] },
    { id: 'sub_f', watcher: 'conv-watcher', relay: 'rr_fixture', relayName: 'lab-relay', remoteId: 'sub_there2', scope: 'all', sessions: 'all', events: ['error'] }, // i18n-ignore: protocol values, not shown
  ];
  const summary = watchingSummary(subs, 'conv-watcher');
  assert.equal(summary.count, 3, 'the same id on another relay is another session');
  assert.deepEqual(summary.relays, ['lab-relay']);
  const html = renderWatchingPanelHtml(summary, { conversations: { 'conv-1': { title: 'Orbit camera' } } });
  assert.match(html, /lab-relay · Report builder/);
  assert.match(html, new RegExp(escapeRe(tEn('relays.watch.allOf', { relay: 'lab-relay' }))));
  assert.deepEqual(watchersOf(subs, 'conv-1'), ['conv-watcher', 'conv-other'], 'a paired relay\'s "all" badges nothing here');
});

test('subscription options: a small hint on the chip, named in the list, and exclude respected by the badge', () => {
  const quiet = { from: '23:00', to: '06:00', tz: 'Europe/Berlin' };
  const subs = [
    { id: 'sub_h', watcher: 'conv-w', relay: 'self', scope: 'all', sessions: 'all', events: ['turn_end'], digestMinutes: 30, quietHours: quiet, exclude: ['conv-1'] },
    { id: 'sub_i', watcher: 'conv-w', relay: 'self', scope: 'sessions', sessions: [{ id: 'conv-2' }], events: ['error'], digestMinutes: 30 }, // i18n-ignore: protocol values, not shown
  ];
  const summary = watchingSummary(subs, 'conv-w');
  assert.equal(watchingChipText(summary), tEn('relays.watch.allListed', { count: 1 }));
  assert.equal(watchingChipHint(summary), `${tEn('relays.watch.digestMinutes', { minutes: 30 })} · ${tEn('relays.watch.quietHours', { from: '23:00', to: '06:00' })}`, 'each named once');
  assert.equal(watchingChipHint(watchingSummary(SUBS, 'conv-watcher')), '');
  assert.match(renderWatchingPanelHtml(summary), new RegExp(`turn_end · ${escapeRe([tEn('relays.watch.digestMinutes', { minutes: 30 }), tEn('relays.watch.quietHoursTz', { from: '23:00', to: '06:00', tz: 'Europe/Berlin' }), tEn('relays.watch.leftOut', { count: 1 })].join(' · '))}`));
  assert.deepEqual(watchersOf(subs, 'conv-1'), [], 'left out of the "all" subscription');
  assert.deepEqual(watchersOf(subs, 'conv-3'), ['conv-w']);
});

test('a row held through quiet hours says so in its summary', () => {
  const text = shared.buildRelayEventMessageText([
    { ...event('turn_end', { preview: 'one' }), held: { reason: 'quiet', from: '23:00', to: '06:00', tz: 'UTC' } },
    { ...event('turn_end', { preview: 'two' }), held: { reason: 'quiet', from: '23:00', to: '06:00', tz: 'UTC' } },
  ]);
  const html = renderRelayEventRowHtml({ role: 'user', kind: RELAY_EVENT_MESSAGE_KIND, text });
  assert.match(html, new RegExp(`<span class="relay-event-text">${escapeRe(`${tEn('relays.event.afterQuiet')} · ${tEn('relays.event.count', { count: 2 })} · ${tEn('relays.eventType.turnEnd')}`)}</span>`));
  assert.doesNotMatch(html, /Held during quiet hours/, 'the header is the summary, not a line');
});

test('a paired relay\'s watcher is named with its relay on the badge', () => {
  const subs = [{ id: 'sub_g', watcher: 'remote:relay-fixture-a', relay: 'self', subscriber: { relayId: 'relay-fixture-a', name: 'win-test', watcherId: 'conv-far', watcherTitle: 'Relay assistant' }, scope: 'sessions', sessions: [{ id: 'conv-1' }], events: ['turn_end'] }];
  const watchers = watchersOf(subs, 'conv-1', { includeAll: false });
  assert.deepEqual(watchers, ['remote:relay-fixture-a:conv-far']);
  assert.equal(
    renderWatchedBadgeHtml(watchers, { subscriptions: subs }),
    `<span class="conv-watched-badge" title="${tEn('relays.watched.by', { names: tEn('relays.watch.titleOnRelay', { title: 'Relay assistant', relay: 'win-test' }) })}">${tEn('relays.watched.badge')}</span>`,
  );
  assert.equal(watchedInfoText(watchers, { subscriptions: subs }), tEn('relays.watched.by', { names: tEn('relays.watch.titleOnRelay', { title: 'Relay assistant', relay: 'win-test' }) }));
});

test('the sidebar ⓘ line names one watcher, and counts and names more', () => {
  const conversations = { 'conv-watcher': { title: 'Relay assistant' }, 'conv-other': { title: 'Moss garden log' } };
  assert.equal(watchedInfoText(['conv-watcher'], { conversations }), tEn('relays.watched.by', { names: 'Relay assistant' }));
  assert.equal(watchedInfoText(['conv-watcher', 'conv-other'], { conversations }), tEn('relays.watched.bySessions', { count: 2, names: 'Relay assistant, Moss garden log' }));
  // A paired relay's watcher among them carries its relay's name.
  const subs = [{ id: 'sub_h', watcher: 'remote:relay-fixture-b', relay: 'self', subscriber: { relayId: 'relay-fixture-b', name: 'tide-box', watcherId: 'conv-far', watcherTitle: 'Tide tables' }, scope: 'sessions', sessions: [{ id: 'conv-1' }], events: ['turn_end'] }];
  assert.equal(
    watchedInfoText(['conv-watcher', 'remote:relay-fixture-b:conv-far'], { conversations, subscriptions: subs }),
    tEn('relays.watched.bySessions', { count: 2, names: `Relay assistant, ${tEn('relays.watch.titleOnRelay', { title: 'Tide tables', relay: 'tide-box' })}` }),
  );
  assert.equal(watchedInfoText([], { conversations }), '');
  assert.equal(watchedInfoText(null), '');
});

test('the header chip carries the long label with its hint and the phone\'s short one', () => {
  const html = renderWatchingChipHtml(watchingSummary(SUBS, 'conv-watcher'), { panelOpen: true });
  assert.match(html, new RegExp(`^<button type="button" class="relay-watch-chip" aria-expanded="true" aria-controls="relay-watch-panel" title="${escapeRe(tEn('relays.watch.chipTitle'))}">`));
  assert.match(html, new RegExp(`<span class="chat-meta-long">👁 ${escapeRe(tEn('relays.watch.sessions', { count: 2 }))}</span><span class="chat-meta-short">👁 2</span></button>$`));
  assert.equal(renderWatchingChipHtml(watchingSummary(SUBS, 'conv-1')), '', 'no subscription, no chip');
  assert.match(renderWatchingChipHtml(watchingSummary(SUBS, 'conv-watcher')), /aria-expanded="false"/);
});

test('the short chip text: the count, "all", "all +N", or "restart"', () => {
  assert.equal(watchingChipShortText(watchingSummary(SUBS, 'conv-watcher')), '2');
  assert.equal(watchingChipShortText(watchingSummary(SUBS, 'conv-other')), tEn('relays.watch.short.all'));
  assert.equal(watchingChipShortText(watchingSummary(SUBS, 'conv-1')), '');
  assert.equal(watchingChipShortText(null), '');
  const subs = [
    { id: 'sub_j', watcher: 'conv-w', relay: 'self', scope: 'all', sessions: 'all', events: ['turn_end'], digestMinutes: 30 },
    { id: 'sub_k', watcher: 'conv-w', relay: 'self', scope: 'sessions', sessions: [{ id: 'conv-2' }], events: ['error'] }, // i18n-ignore: protocol values, not shown
  ];
  assert.equal(watchingChipShortText(watchingSummary(subs, 'conv-w')), tEn('relays.watch.short.allPlus', { count: 1 }));
  // The hint and a paired relay stay with the long label and the tooltip.
  const html = renderWatchingChipHtml(watchingSummary(subs, 'conv-w'));
  assert.match(html, new RegExp(`<span class="chat-meta-long">👁 ${escapeRe(tEn('relays.watch.allListed', { count: 1 }))} <span class="relay-watch-hint">${escapeRe(tEn('relays.watch.digestMinutes', { minutes: 30 }))}</span></span>`));
  assert.match(html, new RegExp(`<span class="chat-meta-short">👁 ${escapeRe(tEn('relays.watch.short.allPlus', { count: 1 }))}</span>`));
  const restart = [{ id: 'sub_l', watcher: 'conv-w', relay: 'self', scope: 'sessions', sessions: [], events: ['relay_restarted'], once: true }];
  assert.equal(watchingChipShortText(watchingSummary(restart, 'conv-w')), tEn('relays.watch.short.restart'));
  const paired = [{ id: 'sub_m', watcher: 'conv-w', relay: 'rr_fixture', relayName: 'lab-relay', remoteId: 'sub_x', scope: 'sessions', sessions: [{ id: 'conv-9', title: '<b>' }], events: ['turn_end'] }];
  assert.match(renderWatchingChipHtml(watchingSummary(paired, 'conv-w')), new RegExp(`title="${escapeRe(tEn('relays.watch.chipTitleAlso', { relays: 'lab-relay' }))}"`));
});

test('a late reply row says whose it is, with the title escaped; mixed rows keep the generic summary', () => {
  const late = (title, detail = {}) => ({ ...event('late_reply', { messageId: 'msg-fixture', status: 'done', reply: 'Done <b>now</b>', ...detail }, { id: 'conv-fixture-lane', title }) });
  const one = shared.buildRelayEventMessageText([late('Lane <14>')]);
  assert.deepEqual(parseRelayEventMessageText(one), shared.parseRelayEventMessageText(one));
  assert.equal(relayEventSummaryText(parseRelayEventMessageText(one)), tEn('relays.event.lateRepliesFrom', { count: 1, names: 'Lane <14>' }));
  const html = renderRelayEventRowHtml({ role: 'user', kind: RELAY_EVENT_MESSAGE_KIND, text: one });
  assert.match(html, new RegExp(`<span class="relay-event-text">${escapeRe(tEn('relays.event.lateRepliesFrom', { count: 1, names: 'Lane &lt;14&gt;' }))}</span>`));
  assert.match(html, /<li class="relay-event-line">&gt; Done &lt;b&gt;now&lt;\/b&gt;<\/li>/);
  assert.doesNotMatch(html, / open>/, 'folded: the same text is open in the replier\'s transcript');
  const two = shared.buildRelayEventMessageText([late('Lane A'), late('Lane B'), late('Lane A', { ack: true, reply: 'ok' })]);
  assert.equal(relayEventSummaryText(parseRelayEventMessageText(two)), tEn('relays.event.lateRepliesFrom', { count: 2, names: 'Lane A, Lane B' }));
  const mixed = shared.buildRelayEventMessageText([late('Lane A'), event('turn_end', { preview: 'ok' })]);
  assert.equal(relayEventSummaryText(parseRelayEventMessageText(mixed)), `${tEn('relays.event.count', { count: 2 })} · ${tEn('relays.eventType.turnEnd')}, ${tEn('relays.eventType.lateReply')}`);
  const undelivered = shared.buildRelayEventMessageText([event('reply_undelivered', { watcherId: 'conv-fixture-lead', watcherTitle: 'Lead' })]);
  assert.equal(relayEventSummaryText(parseRelayEventMessageText(undelivered)), `${tEn('relays.event.count', { count: 1 })} · ${tEn('relays.eventType.replyUndelivered')}`);
});
