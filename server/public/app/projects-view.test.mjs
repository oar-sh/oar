import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { PROJECTS_CHANGED_EVENT as SHARED_PROJECTS_CHANGED_EVENT } from '../../../shared/relay-asks.mjs';
import {
  attachChoices,
  forgetLastProject,
  groupProjectLines,
  isProjectGone,
  LAST_PROJECT_KEY,
  LIST_SCROLL_KEY,
  movePageScroll,
  openThereUrl,
  PAGE_SCROLL_MAX,
  PAGE_SCROLL_PREFIX,
  PROJECTS_CHANGED_EVENT,
  projectsModel,
  projectStateText,
  readLastProject,
  readListScroll,
  readPageScroll,
  relayStatusView,
  renderGroupProjectLine,
  renderProjects,
  writeLastProject,
  writeListScroll,
  writePageScroll,
} from './projects-view.mjs';
import { tEn } from './i18n-test-helper.mjs';
import { setActiveLocale } from './i18n-core.mjs';

const { document: doc } = new JSDOM('<!doctype html><body></body>').window;
const SELF = 'instance-bench';
const HOSTILE = `<img src=x onerror="window.hit=1">${'walnut '.repeat(40)}`;

function project(key, extra = {}) {
  return {
    id: `p-${key}`,
    key,
    name: key[0].toUpperCase() + key.slice(1),
    state: 'active',
    pausedUntil: null,
    archived: false,
    currentMilestone: { id: 'm-1', key: 'beds', title: 'Raised beds' },
    progress: { verified: 1, total: 4, dropped: 0, pendingChecks: 0, label: '1 of 4 verified' },
    groups: [],
    ...extra,
  };
}

test('the browser\'s copy of the socket event matches the relay\'s', () => {
  assert.equal(PROJECTS_CHANGED_EVENT, SHARED_PROJECTS_CHANGED_EVENT);
});

test('a row: its state, milestone, bar and label, and the pending commit checks', () => {
  const formatDate = (value) => `[${value}]`;
  const { sections } = projectsModel({
    relays: [{ id: 'self', name: 'bench-relay', self: true, reachable: true, projects: [
      project('walnut', { progress: { verified: 2, total: 4, dropped: 1, pendingChecks: 2, label: '2 of 4 verified' } }),
      project('sketch', { state: 'paused', pausedUntil: '2026-12-24T08:00:00.000Z', currentMilestone: null, progress: null }),
    ], totals: { verified: 2, total: 4 } }],
    formatDate,
  });
  const [walnut, sketch] = sections[0].rows;
  assert.equal(walnut.stateText, tEn('projects.state.active'));
  assert.equal(walnut.milestone, 'Raised beds');
  assert.deepEqual(walnut.progress, { verified: 2, total: 4, percent: 50, label: tEn('projects.progress.verifiedOf', { verified: 2, total: 4 }) });
  assert.equal(walnut.pendingText, '2 commit checks pending');
  assert.equal(sketch.stateText, 'Paused until [2026-12-24T08:00:00.000Z]');
  assert.equal(sketch.progress, null);
  assert.equal(sketch.pendingText, '');
  assert.equal(sections[0].totalsText, '2 of 4 verified');
  assert.equal(projectStateText({ state: 'done', archived: true }), 'Done · archived');
});

test('a project\'s text is drawn as text: a huge name with markup stays words', () => {
  const root = renderProjects(doc, { relays: [{ id: 'self', name: HOSTILE, self: true, reachable: true, projects: [
    project('walnut', { name: HOSTILE, currentMilestone: { key: 'k', title: HOSTILE }, progress: { verified: 1, dropped: 0, pendingChecks: 1, label: HOSTILE } }),
  ] }] });
  assert.equal(root.querySelector('img'), null);
  assert.equal(root.querySelector('.project-name').textContent, HOSTILE.trim());
  assert.equal(root.querySelector('.projects-section-name').textContent, HOSTILE.trim());
  assert.equal(root.querySelector('.project-milestone').textContent, `Milestone: ${HOSTILE.trim()}`);
  assert.equal(root.querySelector('.project-progress-label').textContent, HOSTILE.trim());
  assert.equal(root.querySelector('.project-checks').textContent, '1 commit check pending');
});

test('a non-number progress draws no NaN: the counts fall to zero and the label is made', () => {
  const { sections } = projectsModel({ relays: [{ self: true, projects: [
    project('walnut', { progress: { verified: 'many', total: Infinity, pendingChecks: '3' } }),
    project('hedge', { progress: { verified: 1, total: 3 } }),
  ] }] });
  const [row, made] = sections[0].rows;
  assert.deepEqual(row.progress, { verified: 0, total: 0, percent: 0, label: tEn('projects.progress.noSlices') });
  assert.equal(row.pendingText, '');
  assert.equal(made.progress.label, tEn('projects.progress.verifiedOf', { verified: 1, total: 3 }));
});

test('the progress words are built from the counts in the UI language, not taken from the relay\'s English label', (t) => {
  t.after(() => setActiveLocale('en'));
  const rows = () => projectsModel({ relays: [{ self: true, projects: [
    project('walnut', { progress: { verified: 1, total: 2, label: '1 of 2 verified' } }),
    project('hedge', { progress: { verified: 0, total: 0, label: 'no slices' } }), // i18n-ignore: the relay's English label is data
  ] }] }).sections[0].rows;
  assert.deepEqual(rows().map((row) => row.progress.label), [tEn('projects.progress.verifiedOf', { verified: 1, total: 2 }), tEn('projects.progress.noSlices')]);
  setActiveLocale('ja', { 'projects.progress.verifiedOf': '{total} 件中 {verified} 件検証済み', 'projects.progress.noSlices': 'スライスなし' });
  assert.deepEqual(rows().map((row) => row.progress.label), ['2 件中 1 件検証済み', 'スライスなし']);
});

test('a paired relay\'s project without slices reads "no slices"', () => {
  const { sections } = projectsModel({ relays: [{ id: 'r-lab', name: 'lab-relay', reachable: true, projects: [
    project('hedge', { progress: { verified: 0, total: 0, dropped: 0, pendingChecks: 0 } }),
  ] }] });
  assert.equal(sections[0].rows[0].progress.label, tEn('projects.progress.noSlices'));
});

test('each row has the empty slot for open cards and warnings; a paired relay\'s rows are read-only', () => {
  const root = renderProjects(doc, { focusProjectId: 'p-walnut', relays: [
    { id: 'self', name: 'bench-relay', self: true, reachable: true, projects: [project('walnut')] },
    { id: 'r-lab', name: 'lab-relay', url: 'https://relay-b.example.test/', reachable: true, projects: [project('hedge')] },
  ] });
  const rows = [...root.querySelectorAll('.project-row')];
  assert.deepEqual(rows.map((row) => row.dataset.projectId), ['p-walnut', 'p-hedge']);
  assert.ok(rows.every((row) => row.querySelector('.project-row-extra[data-slot="cards"]')?.hidden === true));
  assert.ok(rows[0].classList.contains('is-focused'));
  assert.ok(!rows[0].classList.contains('is-read-only'));
  assert.ok(rows[1].classList.contains('is-read-only'));
  const sections = root.querySelectorAll('.projects-section');
  assert.equal(sections[0].querySelector('.projects-open-there'), null);
  const open = sections[1].querySelector('.projects-open-there');
  assert.equal(open.closest('.project-row'), rows[1], 'on the row, to that project there');
  assert.equal(open.href, 'https://relay-b.example.test/?project=p-hedge');
  assert.equal(open.rel, 'noopener noreferrer');
  assert.equal(root.querySelector('[data-projects-archived]').checked, false);
});

test('a row with warnings shows their count as a badge in the slot, here and on a paired relay', () => {
  const root = renderProjects(doc, { relays: [
    { id: 'self', name: 'bench-relay', self: true, reachable: true, projects: [project('walnut', { warnings: 2 }), project('sketch', { warnings: 0 })] },
    { id: 'r-lab', name: 'lab-relay', reachable: true, projects: [project('hedge', { warnings: 1 }), project('fern', { warnings: 'many' })] },
  ] });
  const badges = Object.fromEntries([...root.querySelectorAll('.project-row')].map((row) => {
    const slot = row.querySelector('.project-row-extra[data-slot="cards"]');
    return [row.dataset.projectId, slot.hidden ? null : slot.querySelector('.project-warn-badge')?.textContent];
  }));
  assert.deepEqual(badges, { 'p-walnut': '⚠ 2 warnings', 'p-sketch': null, 'p-hedge': '⚠ 1 warning', 'p-fern': null });
});

test('a paired relay\'s state: online, or its state and when it was seen last; an unknown one reads "Not checked yet"', () => {
  const formatSeen = (value) => `<${value}>`;
  const seen = '2026-12-01T07:00:00.000Z';
  assert.deepEqual(relayStatusView({ status: 'online', lastSeenAt: seen }, { formatSeen }), { status: 'online', text: tEn('common.status.online'), seenText: '' });
  assert.deepEqual(relayStatusView({ status: 'offline', lastSeenAt: seen }, { formatSeen }), { status: 'offline', text: `Offline · last seen <${seen}>`, seenText: `last seen <${seen}>` });
  assert.deepEqual(relayStatusView({ status: 'unauthorized', lastSeenAt: seen }, { formatSeen }).text, `Token not accepted · last seen <${seen}>`);
  assert.deepEqual(relayStatusView({ status: 'error', lastSeenAt: null }, { formatSeen }), { status: 'error', text: tEn('common.status.error'), seenText: '' });
  assert.deepEqual(relayStatusView({ status: '<b>odd</b>' }), { status: 'unknown', text: tEn('projects.relay.unknown'), seenText: '' });
  assert.deepEqual(relayStatusView(null), { status: 'unknown', text: tEn('projects.relay.unknown'), seenText: '' });
  // Without a formatter the time is the locale's date and time, never the raw string.
  assert.notEqual(relayStatusView({ status: 'offline', lastSeenAt: seen }).seenText, `last seen ${seen}`);
});

test('a paired section\'s head: the dot and words of its relay\'s state; this relay\'s section has none', () => {
  const formatSeen = () => '5 min ago';
  const root = renderProjects(doc, { formatSeen, relays: [
    { id: 'self', name: 'bench-relay', self: true, reachable: true, projects: [project('walnut')] },
    { id: 'r-b', name: 'relay B', url: 'https://relay-b.example.com/', reachable: true, status: 'online', lastSeenAt: '2026-12-17T09:00:00.000Z', projects: [project('hedge')] },
    { id: 'r-c', name: 'relay C', url: 'https://relay-c.example.com/', reachable: false, status: 'offline', lastSeenAt: '2026-12-17T08:55:00.000Z', error: 'timed out', projects: [] },
  ] });
  const [self, b, c] = root.querySelectorAll('.projects-section');
  assert.equal(self.querySelector('.projects-section-status, .remote-relay-dot'), null);
  const state = (section) => {
    const node = section.querySelector('.projects-section-head .projects-section-status');
    return [node.dataset.status, node.querySelector('.remote-relay-dot').dataset.status, node.querySelector('.remote-relay-dot').getAttribute('aria-hidden'), node.textContent];
  };
  assert.deepEqual(state(b), ['online', 'online', 'true', tEn('common.status.online')]);
  assert.deepEqual(state(c), ['offline', 'offline', 'true', 'Offline · last seen 5 min ago']);
  assert.equal(b.querySelector('.projects-section-name').textContent, 'relay B', 'the name stays the heading\'s only text');
  assert.equal(c.querySelector('.projects-problem').textContent, 'Not reachable: timed out · last seen 5 min ago');
});

test('a paired row names its home, says edits open there, and offers no control that writes', () => {
  const root = renderProjects(doc, { relays: [
    { id: 'self', name: 'bench-relay', self: true, reachable: true, projects: [project('walnut')] },
    { id: 'r-b', name: HOSTILE, url: 'https://relay-b.example.com/', reachable: true, status: 'online', projects: [project('hedge', { version: 4 })] },
  ] });
  const walnut = root.querySelector('.project-row[data-project-id="p-walnut"]');
  const hedge = root.querySelector('.project-row[data-project-id="p-hedge"]');
  assert.equal(walnut.querySelector('.project-home'), null);
  assert.equal(walnut.title, '');
  assert.equal(root.querySelector('img'), null);
  assert.equal(hedge.querySelector('.project-row-head .project-home').textContent, `Home: ${HOSTILE.trim()}`);
  assert.equal(hedge.title, `Hedge is homed on ${HOSTILE.trim()}; edits open there.`);
  const open = hedge.querySelector('a.projects-open-there');
  assert.equal(open.getAttribute('aria-label'), `Open Hedge on ${HOSTILE.trim()}, its home, to edit it`);
  assert.equal(open.href, 'https://relay-b.example.com/?project=p-hedge');
  assert.ok(hedge.classList.contains('is-read-only'));
  // Read-only: the link there is its one control; nothing to move, drag or change here.
  assert.deepEqual([...hedge.querySelectorAll('a, button, input, select, textarea, [draggable="true"], [contenteditable], [data-action], [data-page-action]')], [open]);
});

test('"Open there" only for an http(s) address', () => {
  assert.equal(openThereUrl('javascript:alert(1)'), '');
  assert.equal(openThereUrl('not a url'), '');
  assert.equal(openThereUrl('http://relay-c.example.test'), 'http://relay-c.example.test/');
});

test('loading, a failure, an unreachable or older relay, a one-way pairing and no projects say so', () => {
  assert.equal(projectsModel({ loading: true }).message, tEn('projects.list.loading'));
  assert.equal(projectsModel({ failed: 'HTTP 500' }).message, 'Projects could not be loaded: HTTP 500');
  const { sections } = projectsModel({ formatSeen: (value) => `[${value}]`, relays: [
    { id: 'self', self: true, reachable: true, projects: [] },
    { id: 'r-a', name: 'relay A', reachable: false, error: 'timed out', projects: [] },
    { id: 'r-e', name: 'relay E', reachable: false, status: 'offline', lastSeenAt: '2026-12-01T07:00:00.000Z', error: 'connect ECONNREFUSED', projects: [] },
    { id: 'r-b', name: 'relay B', reachable: true, error: 'unavailable (OAR too old)', projects: [] },
    { id: 'r-c', name: 'relay C', reachable: true, oneWay: true, note: 'Added one way: …', projects: [] },
    { id: 'r-d', name: 'relay D', reachable: true, projects: [] },
  ] });
  assert.deepEqual(sections.map((section) => section.problem || section.emptyText), [
    tEn('projects.list.emptyHere'),
    'Not reachable: timed out',
    'Not reachable: connect ECONNREFUSED · last seen [2026-12-01T07:00:00.000Z]',
    'unavailable (OAR too old)',
    'Added one way: …',
    tEn('projects.list.emptyThere'),
  ]);
});

test('the sidebar line: the first project attached to a group of this relay, "+n" for the others', () => {
  const selfRelay = { id: 'self', relayId: SELF, self: true, projects: [
    project('walnut', { groups: [{ relayId: SELF, groupId: 'g-beds', addedAt: '2026-12-02T10:00:00.000Z' }] }),
    project('sketch', { progress: null, groups: [{ relayId: SELF, groupId: 'g-beds', addedAt: '2026-12-01T10:00:00.000Z' }] }),
    project('attic', { archived: true, groups: [{ relayId: SELF, groupId: 'g-shed', addedAt: '2026-12-01T10:00:00.000Z' }] }),
    project('hedge', { groups: [{ relayId: 'instance-lab', groupId: 'g-lab', addedAt: '2026-12-01T10:00:00.000Z' }] }),
    project('plan', { state: 'draft', groups: [
      { relayId: SELF, groupId: 'g-beds', addedAt: '2026-11-30T10:00:00.000Z' },
      { relayId: SELF, groupId: 'g-loft', addedAt: '2026-11-30T10:00:00.000Z' },
    ] }),
  ] };
  const lines = groupProjectLines(selfRelay);
  assert.deepEqual([...lines.keys()], ['g-beds'], 'a group on a draft only gets no line');
  const { projects, line } = lines.get('g-beds');
  assert.deepEqual(projects.map((entry) => entry.id), ['p-sketch', 'p-walnut']);
  assert.deepEqual({ ...line, progress: line.progress && 'bar' }, { projectId: 'p-sketch', name: 'Sketch', text: tEn('projects.state.active'), progress: null, more: 1 });
  const node = renderGroupProjectLine(doc, 'g-beds', lines.get('g-beds').line);
  assert.equal(node.dataset.projectId, 'p-sketch');
  assert.equal(node.querySelector('.conv-project-more').textContent, '+1');
  assert.equal(node.querySelector('.conv-project-bar'), null);
  const withBar = renderGroupProjectLine(doc, 'g-x', { projectId: 'p-walnut', name: 'Walnut', text: '1 of 4 verified', progress: { percent: 25 }, more: 0 });
  assert.equal(withBar.querySelector('.conv-project-bar-fill').style.width, '25%');
  assert.equal(withBar.querySelector('.conv-project-more'), null);
});

test('a group can be attached to this relay\'s projects that are not drafts, not archived and do not have it yet', () => {
  const selfRelay = { self: true, relayId: SELF, projects: [
    project('walnut', { groups: [{ relayId: SELF, groupId: 'g-beds' }] }),
    project('sketch'),
    project('attic', { archived: true }),
    project('plan', { state: 'draft' }),
  ] };
  assert.deepEqual(attachChoices(selfRelay, 'g-beds').map((choice) => choice.id), ['p-sketch'], 'no draft, no archived');
  assert.deepEqual(attachChoices(selfRelay, 'g-shed').map((choice) => choice.id), ['p-walnut', 'p-sketch']);
  assert.deepEqual(attachChoices(null, 'g-beds'), []);
});

test('the sidebar line names a paired relay\'s project the group is attached to; greyed once that relay is no longer paired', () => {
  const link = (extra) => ({ homeRelayId: 'instance-lab', homeName: 'lab-relay', projectId: 'prj_pear', projectKey: 'pear', projectName: 'Pear', groupId: 'g-beds', greyed: false, ...extra });
  const selfRelay = { id: 'self', relayId: SELF, self: true, projects: [
    project('walnut', { groups: [{ relayId: SELF, groupId: 'g-beds', addedAt: '2026-12-02T10:00:00.000Z' }] }),
  ], remoteGroupLinks: [
    link(),
    link({ groupId: 'g-shed', homeRelayId: 'instance-old', homeName: null, projectId: 'prj_fig', projectName: '', projectKey: 'fig', greyed: true }),
    link({ groupId: 'g-bad', homeRelayId: '' }),
  ] };
  const lines = groupProjectLines(selfRelay);
  assert.deepEqual([...lines.keys()], ['g-beds', 'g-shed']);
  // This relay's project first; the paired relay's after it, with its home.
  assert.deepEqual(lines.get('g-beds').projects, [
    { id: 'p-walnut', name: 'Walnut' },
    { id: 'prj_pear', name: 'Pear', homeRelayId: 'instance-lab', homeName: 'lab-relay', remote: true },
  ]);
  assert.equal(lines.get('g-beds').line.projectId, 'p-walnut');
  assert.equal(lines.get('g-beds').line.remote, undefined);
  const shed = lines.get('g-shed');
  assert.deepEqual(shed.line, { projectId: 'prj_fig', name: 'fig', text: tEn('projects.line.notPaired'), progress: null, more: 0, homeRelayId: 'instance-old', homeName: '', remote: true, greyed: true });
  const greyed = renderGroupProjectLine(doc, 'g-shed', shed.line);
  assert.equal(greyed.className, 'conv-project-line is-greyed');
  assert.equal(greyed.dataset.homeRelayId, 'instance-old');
  assert.equal(greyed.querySelector('.conv-project-home').textContent, tEn('projects.line.notPaired'));
  const only = groupProjectLines({ ...selfRelay, projects: [] }).get('g-beds').line;
  assert.deepEqual([only.projectId, only.text, only.greyed], ['prj_pear', 'on lab-relay', undefined]);
  const plain = renderGroupProjectLine(doc, 'g-beds', lines.get('g-beds').line);
  assert.equal(plain.className, 'conv-project-line');
  assert.equal('homeRelayId' in plain.dataset, false);
});

test('a group can be attached to a paired relay\'s project at level 5 that lets this relay attach, once', () => {
  const selfRelay = { self: true, relayId: SELF, projects: [project('sketch')], remoteGroupLinks: [
    { homeRelayId: 'instance-lab', projectId: 'prj_pear', groupId: 'g-beds', greyed: false },
  ] };
  const paired = (extra) => ({ id: 'r-lab', relayId: 'instance-lab', name: 'lab-relay', reachable: true, projectsLevel: 5, remoteAllowed: { ops: ['group.attach', 'group.detach'] },
    projects: [{ id: 'prj_pear', key: 'pear', name: 'Pear', state: 'active' }, { id: 'prj_plum', key: 'plum', name: 'Plum', state: 'active' }], ...extra });
  const relays = [selfRelay, paired()];
  assert.deepEqual(attachChoices(selfRelay, 'g-beds', relays), [
    { id: 'p-sketch', name: 'Sketch', stateText: tEn('projects.state.active') },
    { id: 'prj_plum', name: 'Plum', stateText: tEn('projects.state.active'), relayId: 'instance-lab', relayName: 'lab-relay' },
  ]);
  assert.deepEqual(attachChoices(selfRelay, 'g-shed', relays).map((choice) => choice.id), ['p-sketch', 'prj_pear', 'prj_plum']);
  for (const extra of [{ projectsLevel: 4 }, { remoteAllowed: { ops: ['group.detach'] } }, { remoteAllowed: null }, { reachable: false }, { relayId: '' }]) {
    assert.deepEqual(attachChoices(selfRelay, 'g-beds', [selfRelay, paired(extra)]).map((choice) => choice.id), ['p-sketch'], JSON.stringify(extra));
  }
});

test('the project open last: one entry with its relay; broken data, an empty id or storage that throws read as none', () => {
  const map = new Map();
  const store = { getItem: (key) => (map.has(key) ? map.get(key) : null), setItem: (key, value) => { map.set(key, String(value)); }, removeItem: (key) => { map.delete(key); } };
  assert.equal(readLastProject(store), null);
  writeLastProject(store, SELF, ' p-walnut ', 1000);
  assert.deepEqual(JSON.parse(map.get(LAST_PROJECT_KEY)), { relayId: SELF, projectId: 'p-walnut', at: 1000 });
  assert.deepEqual(readLastProject(store), { relayId: SELF, projectId: 'p-walnut' });
  writeLastProject(store, SELF, 'p-hedge', 2000);
  assert.deepEqual(readLastProject(store), { relayId: SELF, projectId: 'p-hedge' }, 'one entry: the newest');
  assert.deepEqual([...map.keys()], [LAST_PROJECT_KEY]);
  writeLastProject(store, SELF, '  ', 3000);
  assert.equal(readLastProject(store).projectId, 'p-hedge', 'no id: nothing written');
  forgetLastProject(store);
  assert.equal(map.has(LAST_PROJECT_KEY), false);
  assert.equal(readLastProject(store), null);
  for (const bad of ['{not json', '"p-walnut"', '[]', 'null', JSON.stringify({ projectId: 7 }), JSON.stringify({ projectId: ' ' })]) {
    map.set(LAST_PROJECT_KEY, bad);
    assert.equal(readLastProject(store), null, bad);
  }
  map.set(LAST_PROJECT_KEY, JSON.stringify({ projectId: 'p-walnut', relayId: 9 }));
  assert.deepEqual(readLastProject(store), { relayId: '', projectId: 'p-walnut' }, 'an odd relay id reads as none');
  const refuse = () => { throw new Error('quota'); };
  const broken = { getItem: refuse, setItem: refuse, removeItem: refuse };
  assert.equal(readLastProject(broken), null);
  assert.doesNotThrow(() => writeLastProject(broken, SELF, 'p-walnut'));
  assert.doesNotThrow(() => forgetLastProject(broken));
  assert.equal(readLastProject(null), null);
  assert.doesNotThrow(() => writeLastProject(null, SELF, 'p-walnut'));
  assert.doesNotThrow(() => forgetLastProject(null));
});

test('a paired relay\'s page read here is kept as the project open last with remote: true; one with no relay id is not remote', () => {
  const map = new Map();
  const store = { getItem: (key) => (map.has(key) ? map.get(key) : null), setItem: (key, value) => { map.set(key, String(value)); }, removeItem: (key) => { map.delete(key); } };
  writeLastProject(store, 'inst-b', 'p-pond', 1000, { remote: true });
  assert.deepEqual(JSON.parse(map.get(LAST_PROJECT_KEY)), { relayId: 'inst-b', projectId: 'p-pond', at: 1000, remote: true });
  assert.deepEqual(readLastProject(store), { relayId: 'inst-b', projectId: 'p-pond', remote: true });
  writeLastProject(store, '', 'p-pond', 2000, { remote: true });
  assert.deepEqual(readLastProject(store), { relayId: '', projectId: 'p-pond' });
  map.set(LAST_PROJECT_KEY, JSON.stringify({ relayId: 'inst-b', projectId: 'p-pond', remote: 'yes' }));
  assert.deepEqual(readLastProject(store), { relayId: 'inst-b', projectId: 'p-pond' });
});

test('a paired relay at tracker level 4 or more: its rows open their page here, "Open there" beside; below 4, there only', () => {
  const relays = [
    { id: 'self', name: 'bench-relay', self: true, reachable: true, projects: [project('walnut')] },
    { id: 'r-b', relayId: 'inst-b', name: 'relay B', url: 'https://relay-b.example.com/', reachable: true, status: 'online', projectsLevel: 4, projects: [project('hedge')] },
    { id: 'r-c', relayId: 'inst-c', name: 'relay C', url: 'https://relay-c.example.com/', reachable: true, status: 'online', projectsLevel: 3, projects: [project('fern')] },
  ];
  const model = projectsModel({ relays });
  assert.deepEqual(model.sections.map((section) => section.rows.map((row) => row.openRelayId)), [[''], ['inst-b'], ['']]);
  const root = renderProjects(doc, { relays });
  const hedge = root.querySelector('.project-row[data-project-id="p-hedge"]');
  const fern = root.querySelector('.project-row[data-project-id="p-fern"]');
  assert.equal(hedge.dataset.openRelayId, 'inst-b');
  assert.equal(hedge.dataset.openRelayName, 'relay B');
  assert.equal(hedge.classList.contains('is-read-only'), false);
  assert.equal(hedge.title, 'Hedge is homed on relay B; its page opens here, read from there.');
  assert.equal(hedge.querySelector('a.projects-open-there').href, 'https://relay-b.example.com/?project=p-hedge');
  assert.equal(fern.dataset.openRelayId, undefined);
  assert.ok(fern.classList.contains('is-read-only'));
  assert.equal(fern.title, 'Fern is homed on relay C; edits open there.');
});

test('the scroll positions: per relay and project, the top drops the entry, capped, a key\'s moves to the id; broken data reads as the top', () => {
  const map = new Map();
  const store = {
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
  };
  const pageKey = (relay, id) => `${PAGE_SCROLL_PREFIX}${relay}.${id}`;
  assert.equal(readPageScroll(store, SELF, 'p-walnut'), 0);
  writePageScroll(store, SELF, 'p-walnut', 640.4, 1000);
  assert.deepEqual(JSON.parse(map.get(pageKey(SELF, 'p-walnut'))), { top: 640, at: 1000 });
  assert.equal(readPageScroll(store, SELF, 'p-walnut'), 640);
  assert.equal(readPageScroll(store, 'instance-elsewhere', 'p-walnut'), 0, 'per relay');
  writePageScroll(store, '', 'p-walnut', 50, 1000);
  assert.ok(map.has(pageKey('self', 'p-walnut')), 'no relay id: "self"');
  writePageScroll(store, '', 'p-walnut', 0, 1000);
  assert.equal(map.has(pageKey('self', 'p-walnut')), false, 'at the top: the entry goes');
  writePageScroll(store, SELF, '  ', 10);
  assert.equal(map.size, 1, 'no id: nothing written');

  // Opened by its key: the key's position goes to the id, unless the id has one.
  writePageScroll(store, SELF, 'walnut', 90, 500);
  movePageScroll(store, SELF, 'walnut', 'p-walnut');
  assert.equal(map.has(pageKey(SELF, 'walnut')), false);
  assert.equal(readPageScroll(store, SELF, 'p-walnut'), 640, 'the id\'s own stays');
  writePageScroll(store, SELF, 'hedge', 90, 500);
  movePageScroll(store, SELF, 'hedge', 'p-hedge');
  assert.deepEqual(JSON.parse(map.get(pageKey(SELF, 'p-hedge'))), { top: 90, at: 500 });

  for (let i = 0; i < PAGE_SCROLL_MAX + 3; i += 1) writePageScroll(store, SELF, `p-${i}`, 10, 2000 + i);
  const pages = [...map.keys()].filter((key) => key.startsWith(PAGE_SCROLL_PREFIX));
  assert.equal(pages.length, PAGE_SCROLL_MAX, 'capped');
  assert.equal(map.has(pageKey(SELF, 'p-hedge')), false, 'the least recently kept go first');
  assert.ok(map.has(pageKey(SELF, `p-${PAGE_SCROLL_MAX + 2}`)));

  assert.equal(readListScroll(store), 0);
  writeListScroll(store, 220, 3000);
  assert.deepEqual(JSON.parse(map.get(LIST_SCROLL_KEY)), { top: 220, at: 3000 });
  assert.equal(readListScroll(store), 220);
  writeListScroll(store, 0);
  assert.equal(map.has(LIST_SCROLL_KEY), false);

  for (const bad of ['{not json', '"12"', '[]', 'null', JSON.stringify({ top: -5 }), JSON.stringify({ top: 'x' })]) {
    map.set(LIST_SCROLL_KEY, bad);
    assert.equal(readListScroll(store), 0, bad);
  }
  const refuse = () => { throw new Error('quota'); };
  const broken = { length: 0, key: refuse, getItem: refuse, setItem: refuse, removeItem: refuse };
  assert.equal(readPageScroll(broken, SELF, 'p-walnut'), 0);
  assert.doesNotThrow(() => writePageScroll(broken, SELF, 'p-walnut', 10));
  assert.doesNotThrow(() => movePageScroll(broken, SELF, 'walnut', 'p-walnut'));
  assert.doesNotThrow(() => writeListScroll(broken, 10));
  assert.equal(readListScroll(null), 0);
  assert.doesNotThrow(() => writeListScroll(null, 10));
});

test('a failed project load is gone for good only on a definite answer', () => {
  for (const gone of [{ status: 404 }, { status: 404, code: 'PROJECT_DELETED' }, { status: 409, code: 'PROJECT_MOVED' }, { status: 0, code: 'PROJECT_NOT_FOUND' }, { status: 409, code: 'REMOTE_RELAY_UNKNOWN' }]) {
    assert.equal(isProjectGone(gone), true, JSON.stringify(gone));
  }
  for (const unanswered of [null, {}, { status: 0, code: '' }, { status: 500 }, { status: 502 }, { status: 503, code: 'REMOTE_RELAY_OFFLINE' }, { status: 504 }, { status: 401 }, { status: 429, code: 'REMOTE_RELAY_RATE_LIMITED' }]) {
    assert.equal(isProjectGone(unanswered), false, JSON.stringify(unanswered));
  }
});
