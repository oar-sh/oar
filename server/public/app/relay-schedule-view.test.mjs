import test from 'node:test';
import assert from 'node:assert/strict';

import { tEn, escapeRe } from './i18n-test-helper.mjs';

import {
  RELAY_SCHEDULE_MESSAGE_KIND as SHARED_KIND,
  RELAY_SCHEDULE_SOCKET_EVENT as SHARED_EVENT,
  describeRelayScheduleInterval,
} from '../../../shared/relay-schedules.mjs';
import {
  RELAY_SCHEDULE_MESSAGE_KIND,
  RELAY_SCHEDULE_SOCKET_EVENT,
  describeScheduleInterval,
  describeScheduleWhen,
  nextScheduledAt,
  renderScheduleChipHtml,
  renderSchedulePanelHtml,
  scheduleChipShortText,
  scheduleChipText,
  scheduledInfoText,
  schedulesInto,
  schedulesOf,
} from './relay-schedule-view.mjs';

const AGENT = 'conv-fixture-agent';
const WORKER = 'conv-fixture-worker';
const formatTime = (iso) => iso.slice(11, 16);

const SCHEDULES = [
  { id: 'sch_a', session: { id: AGENT, title: 'Coordinator' }, title: 'Sweep', text: 'Run the sweep.', everyMinutes: 30, once: false, nextFireAt: '2026-03-02T10:30:00.000Z' },
  { id: 'sch_b', session: { id: WORKER, title: 'Night review' }, setBy: { id: AGENT, title: 'Coordinator' }, title: '', text: 'Review <runs>\nmore', everyMinutes: 1440, once: false, nextFireAt: '2026-03-03T02:00:00.000Z', skippedCount: 2 },
  { id: 'sch_c', session: { id: WORKER, title: 'Night review' }, title: 'Once', text: 'x', everyMinutes: null, once: true, nextFireAt: '2026-03-02T12:00:00.000Z' },
  { id: 'sch_d', session: { id: AGENT }, title: 'ended', text: 'x', once: true, endedAt: '2026-03-02T09:00:00.000Z' },
];

test('the browser\'s copies match the shared module', () => {
  assert.equal(RELAY_SCHEDULE_SOCKET_EVENT, SHARED_EVENT);
  assert.equal(RELAY_SCHEDULE_MESSAGE_KIND, SHARED_KIND);
  for (const minutes of [5, 45, 60, 90, 120, 1440, 2880, 10080]) {
    assert.equal(describeScheduleInterval(minutes), describeRelayScheduleInterval(minutes), String(minutes));
  }
});

test('a conversation\'s schedules: the ones into it, and the ones it set for others; ended ones are left out', () => {
  assert.deepEqual(schedulesInto(SCHEDULES, AGENT).map((schedule) => schedule.id), ['sch_a']);
  assert.deepEqual(schedulesOf(SCHEDULES, AGENT).map((schedule) => schedule.id), ['sch_a', 'sch_b']);
  assert.deepEqual(schedulesOf(SCHEDULES, WORKER).map((schedule) => schedule.id), ['sch_b', 'sch_c']);
  assert.deepEqual(schedulesOf(SCHEDULES, ''), []);
  assert.equal(scheduleChipText(schedulesOf(SCHEDULES, AGENT)), tEn('relays.schedule.chip', { count: 2 }));
  assert.equal(scheduleChipText([]), '');
  assert.equal(nextScheduledAt(schedulesInto(SCHEDULES, WORKER)), '2026-03-02T12:00:00.000Z');
  assert.equal(nextScheduledAt([]), null);
});

test('when a schedule fires, in words', () => {
  assert.equal(describeScheduleWhen(SCHEDULES[0], { formatTime }), tEn('relays.schedule.everyNext', { every: tEn('relays.schedule.everyMinutes', { count: 30 }), next: '10:30' }));
  assert.equal(describeScheduleWhen(SCHEDULES[2], { formatTime }), tEn('relays.schedule.onceAt', { next: '12:00' }));
  assert.equal(describeScheduleWhen({ once: true }, { formatTime }), tEn('relays.schedule.once'));
  assert.equal(describeScheduleWhen({ once: true, everyMinutes: 30, nextFireAt: '2026-03-02T10:30:00.000Z' }, { formatTime }), tEn('relays.schedule.onceAt', { next: '10:30' }));
});

test('the sidebar ⓘ line shows only on a conversation a schedule fires into', () => {
  assert.equal(scheduledInfoText(SCHEDULES, WORKER, { formatTime }), tEn('relays.schedule.whatNext', { what: tEn('relays.schedule.count', { count: 2 }), next: '12:00' }));
  assert.equal(scheduledInfoText(SCHEDULES, AGENT, { formatTime }), tEn('relays.schedule.whatNext', { what: tEn('relays.schedule.scheduled'), next: '10:30' }));
  assert.equal(scheduledInfoText([{ id: 'sch_e', session: { id: AGENT }, once: true }], AGENT, { formatTime }), tEn('relays.schedule.scheduled'));
  assert.equal(scheduledInfoText(SCHEDULES, 'conv-fixture-none', { formatTime }), '');
});

test('the list names each schedule, where it goes or who set it, and has a Cancel each; text is escaped', () => {
  const agentPanel = renderSchedulePanelHtml(SCHEDULES, AGENT, { formatTime, conversations: { [WORKER]: { title: 'Night review' } } });
  assert.equal((agentPanel.match(/relay-schedule-cancel/g) || []).length, 2);
  assert.match(agentPanel, new RegExp(`<span class="relay-watch-what" title="Run the sweep\\.">Sweep</span><span class="relay-watch-events">${escapeRe(tEn('relays.schedule.everyNext', { every: tEn('relays.schedule.everyMinutes', { count: 30 }), next: '10:30' }))}</span>`));
  assert.match(agentPanel, new RegExp(`>Review &lt;runs&gt;</span><span class="relay-watch-events">${escapeRe([tEn('relays.schedule.everyNext', { every: tEn('relays.schedule.everyDay'), next: '02:00' }), tEn('relays.schedule.for', { title: 'Night review' }), tEn('relays.schedule.skipped', { count: 2 })].join(' · '))}</span>`));
  assert.match(agentPanel, /data-schedule-id="sch_b"/);
  const workerPanel = renderSchedulePanelHtml(SCHEDULES, WORKER, { formatTime });
  assert.match(workerPanel, new RegExp(escapeRe(`${tEn('relays.schedule.everyNext', { every: tEn('relays.schedule.everyDay'), next: '02:00' })} · ${tEn('relays.schedule.setBy', { title: 'Coordinator' })}`)));
  assert.match(workerPanel, new RegExp(`>Once</span><span class="relay-watch-events">${escapeRe(tEn('relays.schedule.onceAt', { next: '12:00' }))}</span>`));
  assert.equal(renderSchedulePanelHtml(SCHEDULES, 'conv-fixture-none'), '<ul class="relay-watch-list"></ul>');
});

test('a held firing says it waits for the user to write in the conversation that set it', () => {
  const held = [{ ...SCHEDULES[1], heldForApproval: true, heldSince: '2026-03-03T02:00:00.000Z' }];
  assert.match(renderSchedulePanelHtml(held, WORKER, { formatTime }), new RegExp(escapeRe(`${tEn('relays.schedule.held', { title: 'Coordinator' })} · ${tEn('relays.schedule.setBy', { title: 'Coordinator' })}`)));
});

test('the header chip carries the long label with the next time and the phone\'s short one', () => {
  const mine = schedulesOf(SCHEDULES, AGENT);
  const html = renderScheduleChipHtml(mine, { nextText: '04:15', panelOpen: false });
  assert.match(html, /^<button type="button" class="relay-watch-chip relay-schedule-chip" aria-expanded="false" aria-controls="relay-schedule-panel" title="[^"]+">/);
  assert.match(html, new RegExp(`<span class="chat-meta-long">⏰ ${escapeRe(tEn('relays.schedule.chip', { count: 2 }))} <span class="relay-watch-hint">${escapeRe(tEn('relays.schedule.chipNext', { next: '04:15' }))}</span></span><span class="chat-meta-short">⏰ 04:15</span></button>$`));
  assert.match(renderScheduleChipHtml(mine, { panelOpen: true }), /aria-expanded="true"/);
  assert.equal(renderScheduleChipHtml([], { nextText: '04:15' }), '');
  // Escaped like the rest of the chip.
  assert.match(renderScheduleChipHtml(mine, { nextText: '<4>' }), /⏰ &lt;4&gt;<\/span><\/button>$/);
});

test('the short chip text: the next time, else the count', () => {
  const mine = schedulesOf(SCHEDULES, WORKER);
  assert.equal(scheduleChipShortText(mine, { nextText: '02:00' }), '02:00');
  assert.equal(scheduleChipShortText(mine), '2');
  assert.equal(scheduleChipShortText(mine, { nextText: '  ' }), '2');
  assert.equal(scheduleChipShortText([], { nextText: '02:00' }), '');
  assert.match(renderScheduleChipHtml(mine), new RegExp(`<span class="chat-meta-long">⏰ ${escapeRe(tEn('relays.schedule.chip', { count: 2 }))}</span><span class="chat-meta-short">⏰ 2</span>`));
});
