import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  HIDE_FINISHED_MAX,
  HIDE_FINISHED_PREFIX,
  LAST_SEEN_MAX,
  LAST_SEEN_PREFIX,
  MENU_MARK,
  MILESTONE_FILTER_POPOVER_ID,
  MILESTONE_FOLDS_MAX,
  MILESTONE_FOLDS_PREFIX,
  NO_SLICE_MATCHES_TEXT,
  PAGE_FILTER_MODES,
  PAGE_FILTER_POPOVER_ID,
  PROJECT_PAGE_BLOCKS,
  PROJECT_PAGE_CSS,
  SLICE_FOLDS_MAX,
  SLICE_FOLDS_PREFIX,
  SLICE_STATES,
  SLICE_STATES_MAX,
  SLICE_STATES_PREFIX,
  VERIFYING_MARK,
  claimHolderText,
  dismissWarningDialogNode,
  fillMovePositions,
  filterPopoverNode,
  finishedFilter,
  milestoneOfSlice,
  milestoneSliceFilter,
  modeHides,
  moveDialogNode,
  moveProjectEntries,
  moveTargets,
  pageModel,
  pageSearch,
  pruneMilestoneFolds,
  pruneSliceStateFilters,
  pruneUnfoldedSlices,
  readFilterMode,
  readLastSeen,
  readMilestoneFolds,
  readReleaseFilter,
  readSliceStateFilters,
  readUnfoldedSlices,
  renderProjectPage,
  reopenDialogNode,
  searchHidesSlice,
  setFoldAllButton,
  sliceMenuItems,
  sliceBodyId,
  updateFilterPopover,
  writeFilterMode,
  writeLastSeen,
  writeMilestoneFold,
  writeReleaseFilter,
  writeSliceStateFilter,
  writeSlicesUnfolded,
  writeSliceUnfolded,
} from './project-page-view.mjs';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

const { window } = new JSDOM('<!doctype html><body></body>');
const doc = window.document;
const SELF = 'instance-bench';
const NOW = Date.parse('2026-12-03T12:00:00.000Z');
// A funnel's name and tooltip end with how to reset it.
const HINT = ` · ${tEn('common.filter.resetHint')}`;
const HOSTILE = '<img src=x onerror="window.hit=1">Walnut';
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();

function slice(key, extra = {}) {
  return { id: `slc_${key}`, key, title: `Slice ${key}`, state: 'planned', version: 1, claimed: null, verified: null, commitCheck: 'none', awaitingOwner: false, ...extra };
}

function page(extra = {}) {
  return {
    relay: { id: SELF },
    project: { id: 'prj_walnut', key: 'walnut', name: HOSTILE, state: 'active', pausedUntil: null, archived: false },
    readOnly: false,
    readOnlyReason: null,
    progress: { verified: 1, total: 3, dropped: 0, pendingChecks: 1, label: '1 of 3 verified' },
    currentMilestoneId: 'mil_2',
    milestones: [
      { id: 'mil_1', key: 'm1', title: 'Roots', state: 'closed', progress: { verified: 1, total: 1, dropped: 0, label: '1 of 1 verified' }, slices: [
        slice('s1', { state: 'verified', commitCheck: 'pending', verified: { commit: 'abc1234', note: HOSTILE, check: { result: 'pending', evidence: 'the commit is not on origin yet' } } }),
      ] },
      { id: 'mil_2', key: 'm2', title: 'Beds', state: 'open', progress: { verified: 0, total: 2, dropped: 0, label: '0 of 2 verified' }, slices: [
        slice('s2', { state: 'in_progress', claimed: { relayId: SELF, conversationId: 'c-soil', at: ago(30), local: true, title: HOSTILE, relayName: '' } }),
        slice('s3', { state: 'implemented', awaitingOwner: true, claimed: { relayId: 'instance-lab', conversationId: 'c-far-away-0001', at: ago(20), local: false, title: null, relayName: 'lab-relay' } }),
      ] },
    ],
    links: [{ id: 'lnk_1', kind: 'url', ref: 'https://example.com/spec', title: tEn('project.sliceDialog.spec'), sliceId: null }],
    groups: [],
    verifications: [{ id: 'ver_1', status: 'pending', projectId: 'prj_walnut', projectKey: 'walnut', sliceId: 'slc_s3', sliceKey: 's3', sliceTitle: 'Slice s3', version: 2, evidence: { note: 'done', commit: 'def5678', check: null }, session: { id: 'c-far', title: 'Far' }, createdAt: ago(5) }],
    activity: [
      { id: 'self', self: true, reachable: true, sessions: [{ id: 'c-soil', title: HOSTILE, sliceId: 'slc_s2', sliceKey: 's2', working: true, lastActivityAt: ago(2) }], cards: [{ kind: 'ask', id: 'ask_1', conversationId: 'c-soil', sliceId: 'slc_s2', sliceKey: 's2', status: 'pending', filedAt: ago(3), title: 'Which spade?' }] },
      { id: 'r-lab', relayId: 'instance-lab', name: 'lab-relay', url: 'https://relay-b.example.test', self: false, reachable: false, error: 'timed out', seenAt: ago(40), sessions: [{ id: 'c-far', title: 'Far ‮away', sliceId: 'slc_s3', sliceKey: 's3', working: false, lastActivityAt: ago(45) }], cards: [{ kind: 'question', id: 'q_9', conversationId: 'c-far', sliceKey: 's3', status: 'pending', filedAt: ago(41) }] },
    ],
    history: {
      entries: [
        { seq: 10, at: ago(60), action: 'slice.add', who: 'owner', sliceId: 'slc_s3', before: null, after: { key: 's3' } },
        { seq: 11, at: ago(30), action: 'slice.state', who: 'home_agent', sliceId: 'slc_s2', before: { state: 'ready' }, after: { state: 'in_progress' } },
        { seq: 12, at: ago(20), action: 'slice.state', who: 'paired_agent', sliceId: 'slc_s3', before: { state: 'in_progress' }, after: { state: 'implemented' }, queuedAt: ago(25) },
      ],
      before: 10,
      more: true,
    },
    moveStuck: null,
    ...extra,
  };
}

const render = (data = page(), options = {}) => renderProjectPage(doc, data, { now: NOW, ...options });

test('the blocks in their order: milestones, what waits on the owner, what runs now, the changes', () => {
  const root = render();
  assert.deepEqual([...root.querySelectorAll('[data-block]')].map((node) => node.dataset.block), [...PROJECT_PAGE_BLOCKS]);
  assert.deepEqual(PROJECT_PAGE_BLOCKS, ['milestones', 'waiting', 'running', 'changes']);
  assert.equal(root.dataset.projectId, 'prj_walnut');
  assert.equal(root.querySelector('.project-progress-label').textContent, '1 of 3 verified');
});

test('the current milestone is open, the others folded; a slice shows its state, owner session, commit and check', () => {
  const root = render();
  const folds = [...root.querySelectorAll('.project-milestone-fold')];
  assert.deepEqual(folds.map((fold) => [fold.dataset.milestoneId, fold.open]), [['mil_1', false], ['mil_2', true]]);
  assert.ok(folds[0].classList.contains('is-closed'));
  const s1 = root.querySelector('[data-slice-id="slc_s1"]');
  assert.equal(s1.querySelector('.project-slice-chip').textContent, tEn('project.state.verified'));
  assert.equal(s1.querySelector('.project-slice-commit').textContent, 'Commit abc1234');
  assert.match(s1.querySelector('.project-slice-check').textContent, /^Commit check: the commit is not on origin yet/);
  const again = s1.querySelector('[data-page-action="check-again"]');
  assert.deepEqual({ ...again.dataset }, { pageAction: 'check-again', projectId: 'prj_walnut', sliceId: 'slc_s1' });
  const s2 = root.querySelector('[data-slice-id="slc_s2"]');
  assert.equal(s2.querySelector('[data-page-action="open"]').dataset.sessionId, 'c-soil');
  const s3 = root.querySelector('[data-slice-id="slc_s3"]');
  assert.equal(s3.querySelector('.project-slice-owner').textContent, 'Owner session: lab-relay · c-far-aw');
  assert.equal(s3.querySelector('.project-slice-waits').textContent, tEn('project.slice.waitsOnYou'));
  assert.equal(s3.querySelector('[data-page-action="open"]'), null, 'another relay\'s session is not opened here');
});

test('warnings: a count on the head with their lines, and on a slice a badge right after its state chip with its lines under it', () => {
  const stale = { kind: 'stale_in_progress', sliceId: 'slc_s2', sliceKey: 's2', since: ago(10), text: HOSTILE };
  const paused = { kind: 'working_while_paused', since: ago(5), text: 'A session works on it while it is paused.' };
  const data = page({ warnings: [stale, paused] });
  data.milestones[1].slices[0] = { ...data.milestones[1].slices[0], warnings: [stale] };
  const root = render(data);
  assert.equal(root.querySelector('img'), null);
  const head = root.querySelector('.project-page-head');
  assert.equal(head.querySelector('.project-warn-badge').textContent, '⚠ 2 warnings');
  const lines = head.querySelector('[data-slot="warnings"]');
  assert.equal(lines.hidden, false);
  assert.equal(lines.textContent, `s2: ${HOSTILE} · A session works on it while it is paused.`);
  const s2 = root.querySelector('[data-slice-id="slc_s2"]');
  const chips = [...s2.querySelector('.project-slice-head').children].map((node) => node.className);
  assert.deepEqual(chips.slice(0, 4), ['project-activity-slot', 'project-slice-chip', 'project-slice-warn', 'project-slice-key']);
  const badge = s2.querySelector('.project-slice-warn');
  assert.equal(badge.textContent, '⚠ 1');
  assert.equal(badge.getAttribute('aria-label'), '1 warning');
  assert.deepEqual([...s2.querySelectorAll('.project-slice-warning')].map((node) => node.textContent), [HOSTILE]);
  const s3 = root.querySelector('[data-slice-id="slc_s3"]');
  assert.equal(s3.querySelector('.project-slice-warn, .project-slice-warnings'), null);
  const none = render();
  assert.equal(none.querySelector('.project-warn-badge, .project-slice-warn'), null);
  assert.equal(none.querySelector('[data-slot="warnings"]').hidden, true);
});

test('a verified commit that drifted: its ok check says it held when verified, under the drift warning', () => {
  const drift = { kind: 'commit_drift', sliceId: 'slc_s1', sliceKey: 's1', since: ago(5), text: 'The verified commit is no longer on the target branch.' };
  const data = page({ warnings: [drift] });
  const verified = { commit: 'abc1234', note: 'checked', check: { result: 'ok' } };
  data.milestones[0].slices[0] = slice('s1', { state: 'verified', commitCheck: 'ok', verified: { ...verified, drift: { result: 'not_on_target', checkedAt: ago(5) } }, warnings: [drift] });
  const s1 = render(data).querySelector('[data-slice-id="slc_s1"]');
  assert.equal(s1.querySelector('.project-slice-check').textContent, 'Commit check: on the target branch when verified');
  assert.deepEqual([...s1.querySelectorAll('.project-slice-warning')].map((node) => node.textContent), [drift.text]);
  data.milestones[0].slices[0] = slice('s1', { state: 'verified', commitCheck: 'ok', verified });
  assert.equal(render(data).querySelector('[data-slice-id="slc_s1"] .project-slice-check').textContent, 'Commit check: on the target branch');
});

test('a commit-check warning has Dismiss… beside its text; a dismissal shows muted with Undo; read-only or an op the home does not allow shows neither button', () => {
  const pending = { kind: 'commit_pending', sliceId: 'slc_s1', sliceKey: 's1', since: ago(5), text: 'Verified, but the commit check is still pending.' };
  const stale = { kind: 'stale_in_progress', sliceId: 'slc_s2', sliceKey: 's2', since: ago(5), text: 'In progress with no activity.' };
  const data = page({ warnings: [pending, stale] });
  data.milestones[0].slices[0] = { ...data.milestones[0].slices[0], warnings: [pending] };
  data.milestones[1].slices[0] = { ...data.milestones[1].slices[0], warnings: [stale] };
  let root = render(data);
  const s1 = root.querySelector('[data-slice-id="slc_s1"]');
  assert.deepEqual([...s1.querySelectorAll('.project-slice-warning')].map((node) => node.textContent), [pending.text]);
  const dismiss = s1.querySelector('[data-page-action="warning-dismiss"]');
  assert.deepEqual({ ...dismiss.dataset }, { pageAction: 'warning-dismiss', projectId: 'prj_walnut', sliceId: 'slc_s1', kind: 'commit_pending' });
  assert.equal(dismiss.textContent, tEn('project.warning.dismiss'));
  assert.equal(root.querySelector('[data-slice-id="slc_s2"] [data-page-action="warning-dismiss"]'), null, 'not for another kind');

  const note = `${HOSTILE} lives in another repository`;
  data.milestones[0].slices[0] = { ...data.milestones[0].slices[0], warnings: undefined, dismissedWarnings: [{ kind: 'commit_pending', commit: 'abc1234', mode: 'dismissed', note, at: ago(1), by: { kind: 'person' } }] };
  root = render(data);
  const row = root.querySelector('[data-slice-id="slc_s1"]');
  assert.equal(row.querySelector('img'), null);
  assert.equal(row.querySelector('.project-slice-dismissed-item').textContent, `Dismissed by the owner (commit check pending): ${note}`);
  assert.deepEqual({ ...row.querySelector('[data-page-action="warning-undismiss"]').dataset }, { pageAction: 'warning-undismiss', projectId: 'prj_walnut', sliceId: 'slc_s1', kind: 'commit_pending' });
  data.milestones[0].slices[0].dismissedWarnings[0].mode = 'confirmed';
  assert.match(render(data).querySelector('.project-slice-dismissed-item').textContent, /^Confirmed by the owner/);

  const readOnly = render({ ...data, readOnly: true });
  assert.equal(readOnly.querySelector('[data-page-action="warning-undismiss"], [data-page-action="warning-dismiss"]'), null);
  assert.ok(readOnly.querySelector('.project-slice-dismissed-item'), 'still shown');
  data.milestones[0].slices[0] = { ...data.milestones[0].slices[0], warnings: [pending], dismissedWarnings: undefined };
  const remote = render(data, { allowed: new Set(['slice.check_again']) });
  assert.equal(remote.querySelector('[data-page-action="warning-dismiss"]'), null, 'the home does not allow it');
});

test('the dismiss dialog: Dismiss or Mark confirmed, and a note that is required', () => {
  const dialog = dismissWarningDialogNode(doc, { sliceKey: HOSTILE, warningText: 'The commit check is still pending.' });
  assert.equal(dialog.querySelector('img'), null);
  assert.equal(dialog.querySelector('.project-reopen-title').textContent, `Dismiss a warning on ${HOSTILE}`);
  assert.deepEqual([...dialog.querySelectorAll('input[name="mode"]')].map((node) => [node.value, node.checked]), [['dismissed', true], ['confirmed', false]]);
  const note = dialog.querySelector('textarea[name="note"]');
  assert.equal(note.required, true);
  assert.equal(note.maxLength, 500);
});

test('the history names a dismissal and its undo', () => {
  const entries = [
    { seq: 20, at: ago(3), action: 'slice.warning_dismiss', who: 'owner', sliceId: 'slc_s1', before: null, after: { kind: 'commit_pending', commit: 'abc', mode: 'confirmed', note: 'checked by hand' } },
    { seq: 21, at: ago(2), action: 'slice.warning_undismiss', who: 'owner', sliceId: 'slc_s1', before: { kind: 'commit_pending' }, after: null },
  ];
  const root = render(page({ history: { entries, before: null, more: false } }));
  const text = root.querySelector('[data-block="changes"]').textContent;
  assert.match(text, /s1: warning marked confirmed by the owner \(commit check pending\): checked by hand/);
  assert.match(text, /s1: warning dismissal undone \(commit check pending\)/);
});

test('every project and card text is text: no element made from a name, a title or a note', () => {
  const root = render();
  assert.equal(root.querySelector('img'), null);
  assert.equal(root.querySelector('.project-page-name').textContent, HOSTILE);
  assert.equal(root.querySelector('.project-slice-note').textContent, HOSTILE);
  assert.equal(root.querySelector('.project-page-session').textContent, HOSTILE);
  assert.ok([...root.querySelectorAll('.project-page-session-title')].some((node) => node.textContent === 'Far ‮away'));
});

test('a slice title, a milestone title, this relay\'s card line and a link title are text too, bidi and control characters kept as written', () => {
  const marked = (field) => `\u202e<img src=x onerror="window.hit=1">\u200f${field}\u0007`;
  const data = page();
  data.milestones[1].title = marked('Beds');
  data.milestones[1].slices[0].title = marked('Soil');
  data.activity[0].cards[0].title = marked('Which spade?');
  data.links = [
    { id: 'lnk_1', kind: 'url', ref: 'https://example.com/spec', title: marked(tEn('project.sliceDialog.spec')), sliceId: null },
    { id: 'lnk_2', kind: 'file', ref: 'docs/plan.md', title: marked(tEn('project.sliceDialog.notes')), sliceId: 'slc_s2' },
  ];
  const root = render(data);
  assert.equal(root.querySelector('img'), null);
  const texts = (selector) => [...root.querySelectorAll(selector)].map((node) => node.textContent);
  assert.ok(texts('.project-milestone-title').includes(marked('Beds')));
  assert.ok(texts('.project-slice-title').includes(marked('Soil')));
  assert.deepEqual(texts('.project-page-card-text'), [marked('Which spade?')]);
  assert.ok(texts('.project-page-link').includes(`url: ${marked(tEn('project.sliceDialog.spec'))}`));
  assert.ok(texts('.project-page-link').includes(`file: ${marked(tEn('project.sliceDialog.notes'))}`));
});

test('waiting on you: the Verify card with its buttons, this relay\'s card with its line, a paired relay\'s card without text', () => {
  const root = render();
  const waiting = root.querySelector('[data-block="waiting"]');
  const verify = waiting.querySelector('[data-inbox-action="verify"]');
  assert.deepEqual([verify.dataset.projectId, verify.dataset.itemId, verify.dataset.version], ['prj_walnut', 'ver_1', '2']);
  assert.ok(waiting.querySelector('[data-inbox-action="reject"]'));
  const cards = [...waiting.querySelectorAll('.project-page-cards [data-card-id]')];
  assert.deepEqual(cards.map((card) => card.dataset.cardId), ['ask_1', 'q_9']);
  assert.equal(cards[0].querySelector('.project-page-card-text').textContent, 'Which spade?');
  assert.equal(cards[0].querySelector('[data-page-action="open"]').dataset.sessionId, 'c-soil');
  assert.equal(cards[1].querySelector('.project-page-card-text'), null);
  assert.equal(new URL(cards[1].querySelector('a.project-page-open-there').href).host, 'relay-b.example.test');
});

test('running now: working sessions first, a paired relay that did not answer shown as it was, with when', () => {
  const model = pageModel(page(), { now: NOW });
  assert.deepEqual(model.blocks.running.sessions.map((row) => [row.id, row.stateText, row.relayName]), [['c-soil', 'working', ''], ['c-far', 'idle', 'lab-relay']]);
  assert.deepEqual(model.blocks.running.notes, ['lab-relay: timed out; shown as it was 40 min ago.']);
  const oneWay = page({ activity: [{ id: 'r-one', name: 'one-relay', self: false, reachable: true, note: 'Added one way: add it there too.', sessions: [], cards: [] }] });
  assert.deepEqual(pageModel(oneWay, { now: NOW }).blocks.running.notes, ['one-relay: Added one way: add it there too.']);
});

test('running now: a session that waits on a background task says what it waits on; an idle one never does', () => {
  const data = page();
  data.activity[0].sessions[0] = { ...data.activity[0].sessions[0], working: true, waitingOn: 'fire the kiln' };
  data.activity[1].sessions[0] = { ...data.activity[1].sessions[0], working: false, waitingOn: 'mix the glaze' };
  const model = pageModel(data, { now: NOW });
  assert.deepEqual(model.blocks.running.sessions.map((row) => [row.id, row.stateText]), [['c-soil', 'working: waiting on fire the kiln'], ['c-far', 'idle']]);
  const row = [...render(data).querySelectorAll('.project-page-session-row')].find((node) => node.dataset.sessionId === 'c-soil');
  assert.equal(row.querySelector('.project-page-session-state').textContent, 'working: waiting on fire the kiln');
  data.activity[1].sessions[0] = { ...data.activity[1].sessions[0], working: true };
  const far = pageModel(data, { now: NOW }).blocks.running.sessions.find((r) => r.id === 'c-far');
  assert.equal(far.stateText, 'was working: waiting on mix the glaze');
});

test('running now: a relay that did not answer greys its rows, "working" reads "was working" with when it was last seen; a live one keeps its look', () => {
  const data = page();
  data.activity[1].sessions[0] = { ...data.activity[1].sessions[0], working: true };
  const model = pageModel(data, { now: NOW });
  const far = model.blocks.running.sessions.find((row) => row.id === 'c-far');
  assert.deepEqual([far.stateText, far.stale, far.seenText, far.lastText], [tEn('project.session.wasWorking'), true, 'last seen 40 min ago', 'last activity 45 min ago']);
  const soil = model.blocks.running.sessions.find((row) => row.id === 'c-soil');
  assert.deepEqual([soil.stateText, 'stale' in soil, 'seenText' in soil], ['working', false, false]);
  const rows = render(data).querySelectorAll('.project-page-session-row');
  const row = [...rows].find((node) => node.dataset.sessionId === 'c-far');
  assert.equal(row.className, 'project-page-session-row is-stale');
  assert.equal(row.querySelector('.project-page-session-state').textContent, tEn('project.session.wasWorking'));
  assert.equal(row.querySelector('.project-page-seen').textContent, 'last seen 40 min ago');
  assert.equal([...rows].find((node) => node.dataset.sessionId === 'c-soil').className, 'project-page-session-row is-working');
  // Its last answer too old to show (stale): no rows, and since when.
  const hidden = page();
  hidden.activity[1] = { ...hidden.activity[1], sessions: [], cards: [], stale: true, seenAt: new Date(NOW - 26 * 3_600_000).toISOString() };
  assert.deepEqual(pageModel(hidden, { now: NOW }).blocks.running.notes, ['lab-relay: not reachable since 26 h ago (timed out).']);
  hidden.activity[1] = { ...hidden.activity[1], reachable: true, error: undefined };
  assert.deepEqual(pageModel(hidden, { now: NOW }).blocks.running.notes, ['lab-relay: not reachable since 26 h ago.']);
});

test('running now: a session of an attached group carries the group\'s name as a label, where its relay named it; a ref\'d one none', () => {
  const data = page();
  data.activity[0].groupNames = { grp_orchard: HOSTILE };
  data.activity[0].sessions.push({ id: 'c-group', title: 'Grouped', working: false, lastActivityAt: ago(5), via: 'group', groupId: 'grp_orchard' });
  data.activity[1].sessions.push({ id: 'c-third', title: 'Unnamed', working: false, lastActivityAt: ago(5), via: 'group', groupId: 'grp_far' });
  data.activity[1].groupNames = { grp_other: 'Other' };
  const by = Object.fromEntries(pageModel(data, { now: NOW }).blocks.running.sessions.map((row) => [row.id, row]));
  assert.equal(by['c-group'].groupName, HOSTILE);
  assert.equal('groupName' in by['c-soil'], false, 'a ref\'d session');
  assert.equal('groupName' in by['c-third'], false, 'a group its relay did not name');
  const root = render(data);
  const label = [...root.querySelectorAll('.project-page-session-row')].find((node) => node.dataset.sessionId === 'c-group').querySelector('.project-page-session-group');
  assert.equal(label.textContent, HOSTILE, 'as text');
  assert.equal(label.children.length, 0);
});

test('running now on a paired relay\'s page: the home\'s rows age by its clock, this relay\'s own rows and cards by this relay\'s', () => {
  const at = new Date(NOW - 10 * 60_000).toISOString();
  const data = page({
    activity: [
      { id: 'self', self: true, sessions: [{ id: 'c-mine', title: 'Mine', lastActivityAt: at }], cards: [{ kind: 'ask', id: 'ask-1', filedAt: at }] },
      { id: 'r-home', name: 'lab-relay', home: true, self: false, reachable: true, sessions: [{ id: 'c-home', title: 'Home', lastActivityAt: at }], cards: [{ kind: 'ask', id: 'ask-2', conversationId: 'c-home', filedAt: at }] },
    ],
  });
  // The home's clock runs an hour ahead of this relay's.
  const model = pageModel(data, { now: NOW + 3_600_000, selfNow: NOW });
  assert.deepEqual(model.blocks.running.sessions.map((row) => [row.id, row.lastText]), [['c-mine', 'last activity 10 min ago'], ['c-home', 'last activity 1 h ago']]);
  assert.deepEqual(model.blocks.waiting.cards.map((card) => [card.id, card.age]), [['ask-1', '10 min'], ['ask-2', '1 h']]);
  // Without selfNow every row goes by `now`, as on this relay's own page.
  assert.deepEqual(pageModel(data, { now: NOW }).blocks.running.sessions.map((row) => row.lastText), ['last activity 10 min ago', 'last activity 10 min ago']);
});

test('the changes: newest first, by whom, and how many since the last visit; older ones on request', () => {
  const first = pageModel(page(), { now: NOW });
  assert.equal(first.blocks.changes.headText, tEn('project.changes.recent'));
  assert.deepEqual(first.blocks.changes.rows.map((row) => [row.seq, row.text, row.who, row.queued]), [
    [12, 's3: In progress → Implemented', tEn('project.who.pairedAgent'), true],
    [11, 's2: Ready → In progress', tEn('project.who.homeAgent'), false],
    [10, 'Slice s3 added', tEn('project.who.owner'), false],
  ]);
  assert.equal(first.blocks.changes.maxSeq, 12);
  const seen = pageModel(page(), { now: NOW, lastSeen: 10 });
  assert.equal(seen.blocks.changes.headText, '2 changes since your last visit');
  assert.deepEqual(seen.blocks.changes.rows.map((row) => row.isNew), [true, true, false]);
  assert.equal(pageModel(page(), { now: NOW, lastSeen: 12 }).blocks.changes.headText, tEn('project.changes.nothingNew'));
  const root = render(page(), { lastSeen: 10 });
  assert.equal(root.querySelectorAll('.project-page-change.is-new').length, 2);
  assert.equal(root.querySelector('[data-page-action="older"]').dataset.before, '10');
  assert.equal(render(page({ history: { ...page().history, more: false } })).querySelector('[data-page-action="older"]'), null);
});

test('the owner writing from a paired relay\'s page reads "You, from <relay>" in the changes; without via plain "You"', () => {
  const rows = [
    { seq: 30, at: NOW, action: 'slice.add', who: 'owner', sliceId: 'slc_s3', before: null, after: { key: 's3' } },
    { seq: 31, at: NOW, action: 'slice.add', who: 'owner', via: 'instance-lab', viaRelayName: 'lab-relay', sliceId: 'slc_s3', before: null, after: { key: 's3' } },
    { seq: 32, at: NOW, action: 'slice.add', who: 'owner', via: 'instance-lab', viaRelayName: null, sliceId: 'slc_s3', before: null, after: { key: 's3' } },
    // via goes with the owner only: an agent's row keeps its own words.
    { seq: 33, at: NOW, action: 'slice.add', who: 'paired_agent', via: 'instance-lab', viaRelayName: 'lab-relay', sliceId: 'slc_s3', before: null, after: { key: 's3' } },
  ];
  const data = page({ history: { entries: rows, before: 30, more: false } });
  assert.deepEqual(pageModel(data, { now: NOW }).blocks.changes.rows.map((row) => [row.seq, row.who]), [
    [33, tEn('project.who.pairedAgent')],
    [32, 'You, from a paired relay'],
    [31, 'You, from lab-relay'],
    [30, tEn('project.who.owner')],
  ]);
  const who = [...render(data).querySelectorAll('.project-page-change-who')].map((node) => node.textContent);
  assert.deepEqual(who, [tEn('project.who.pairedAgent'), 'You, from a paired relay', 'You, from lab-relay', tEn('project.who.owner')]);
});

test('archiving and moving a project read as words in the changes', () => {
  const rows = ['project.archive', 'project.unarchive', 'project.move_start', 'project.move_end', 'project.move_in']
    .map((action, i) => ({ seq: 20 + i, at: NOW, action, who: 'owner', before: null, after: action === 'project.move_end' ? { moveId: true, toRelayId: 'instance-far' } : null }));
  const texts = pageModel(page({ history: { entries: rows, before: 20, more: false } }), { now: NOW }).blocks.changes.rows.map((row) => row.text);
  assert.deepEqual(texts, [
    tEn('project.history.moveIn'),
    tEn('project.history.moveFailed'),
    tEn('project.history.moveStart'),
    tEn('project.history.projectUnarchive'),
    tEn('project.history.projectArchive'),
  ]);
});

test('an import\'s slice state and its hand-over to the owner read as words in the changes', () => {
  const rows = [
    { seq: 50, at: NOW, action: 'slice.import', who: 'home_agent', sliceId: 'slc_s1', before: { state: 'ready' }, after: { state: 'in_progress' } },
    { seq: 51, at: NOW, action: 'slice.import', who: 'home_agent', sliceId: 'slc_s1', before: null, after: null },
    { seq: 52, at: NOW, action: 'project.propose', who: 'home_agent', before: null, after: { proposed: true } },
  ];
  const texts = pageModel(page({ history: { entries: rows, before: 50, more: false } }), { now: NOW }).blocks.changes.rows.map((row) => row.text);
  assert.deepEqual(texts, [tEn('project.history.propose'), 'Slice s1 changed by the import', 's1: Ready → In progress (from the import)']);
});

test('a repository proposal, its dismissal and its end read as words in the changes', () => {
  const rows = ['repo.propose', 'repo.dismiss', 'repo.supersede']
    .map((action, i) => ({ seq: 40 + i, at: NOW, action, who: 'owner', before: null, after: { proposalId: 'rp_1', url: 'https://example.com/demo.git', branch: 'main' } }));
  const texts = pageModel(page({ history: { entries: rows, before: 40, more: false } }), { now: NOW }).blocks.changes.rows.map((row) => row.text);
  assert.deepEqual(texts, [tEn('project.history.repoSupersede'), tEn('project.history.repoDismiss'), tEn('project.history.repoPropose')]);
});

test('a backfill proposed, confirmed and discarded, and its booked slices, read as words in the changes', () => {
  // As the page's history rows carry them (project-page.mjs): ids named only, counts kept.
  const rows = [
    { action: 'backfill.propose', after: { backfillId: true, added: 3, count: 3 } },
    { action: 'backfill.confirm', after: { backfillId: true, count: 3, merged: 2, checks: true } },
    { action: 'backfill.discard', after: { backfillId: true, count: 1 } },
    { action: 'slice.state', sliceId: 'slc_s1', before: { state: 'planned' }, after: { state: 'implemented', backfill: true, merged: true, check: true } },
    { action: 'slice.state', sliceId: 'slc_s1', before: { state: 'planned' }, after: { state: 'implemented', backfill: true } },
  ].map((row, i) => ({ seq: 70 + i, at: NOW, who: 'owner', before: null, ...row }));
  const texts = pageModel(page({ history: { entries: rows, before: 70, more: false } }), { now: NOW }).blocks.changes.rows.map((row) => row.text);
  assert.deepEqual(texts, [
    's1: Planned → Implemented (backfill)',
    's1: Planned → Implemented (backfill, merged)',
    'A backfill of 1 slice discarded by the owner',
    'A backfill of 3 slices confirmed by the owner (2 merged)',
    'A backfill of 3 slices proposed by an agent',
  ]);
});

test('a backfilled slice\'s added row names the proposing agent as who added it and the owner as who confirmed it', () => {
  // As project-page.mjs carries the Confirm's slice.add rows: the proposer's actor class, the backfill and confirmer named only.
  const rows = [
    { seq: 80, at: NOW, action: 'slice.add', who: 'home_agent', sliceId: 'slc_s1', before: null, after: { key: 's1', backfill: true, confirmedBy: true } },
    { seq: 81, at: NOW, action: 'slice.add', who: 'paired_agent', sliceId: 'slc_s3', before: null, after: { key: 's3', backfill: true, confirmedBy: true } },
    { seq: 82, at: NOW, action: 'slice.add', who: 'owner', sliceId: 'slc_s3', before: null, after: { key: 's3' } },
  ];
  const changes = pageModel(page({ history: { entries: rows, before: 80, more: false } }), { now: NOW }).blocks.changes.rows.map((row) => [row.text, row.who]);
  assert.deepEqual(changes, [
    ['Slice s3 added', tEn('project.who.owner')],
    ['Slice s3 added by a backfill, confirmed by the owner', tEn('project.who.pairedAgent')],
    ['Slice s1 added by a backfill, confirmed by the owner', tEn('project.who.homeAgent')],
  ]);
});

test('a plan stub filed, answered and dismissed reads as words in the changes', () => {
  const rows = [
    { action: 'slice.stub', after: { key: 'ps-0007', number: 7, askId: 'ask_1' } },
    { action: 'slice.stub_answer', after: { answer: 'yes' } },
    { action: 'slice.stub_answer', after: { dismissed: true } },
  ].map((row, i) => ({ seq: 60 + i, at: NOW, who: 'owner', before: null, sliceId: 'slc_a', ...row }));
  const texts = pageModel(page({ history: { entries: rows, before: 60, more: false } }), { now: NOW }).blocks.changes.rows.map((row) => row.text);
  assert.equal(texts.length, 3);
  assert.match(texts[2], /filed as plan stub no\. 7$/);
  assert.match(texts[1], /plan stub answered by the owner$/);
  assert.match(texts[0], /plan stub dismissed by the owner$/);
});

test('no history action the server writes reads as its raw name in the changes', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../../services/project-service.mjs', import.meta.url), 'utf8');
  const actions = [...new Set(source.match(/'(?:project|milestone|slice|link|group|rule|repo)\.[a-z_]+'/g).map((quoted) => quoted.slice(1, -1)))];
  assert.ok(actions.length >= 30, `found ${actions.length} actions`);
  for (const action of ['repo.propose', 'repo.dismiss', 'repo.supersede', 'project.propose', 'slice.import']) assert.ok(actions.includes(action), action);
  const rows = actions.map((action, i) => ({ seq: 100 + i, at: NOW, action, who: 'owner', milestoneId: 'mil_1', sliceId: 'slc_a', before: { state: 'ready' }, after: { state: 'in_progress' } }));
  const texts = pageModel(page({ history: { entries: rows, before: 100, more: false } }), { now: NOW }).blocks.changes.rows.map((row) => row.text);
  assert.equal(texts.length, actions.length);
  const raw = texts.filter((text) => actions.includes(text) || /^[a-z]+\.[a-z_]+$/.test(text));
  assert.deepEqual(raw, []);
});

test('parking and unparking a milestone read as words in the changes', () => {
  const rows = ['milestone.park', 'milestone.unpark']
    .map((action, i) => ({ seq: 30 + i, at: NOW, action, who: 'owner', milestoneId: 'mil_2', before: null, after: null }));
  const texts = pageModel(page({ history: { entries: rows, before: 30, more: false } }), { now: NOW }).blocks.changes.rows.map((row) => row.text);
  assert.deepEqual(texts, ['Milestone m2 unparked', 'Milestone m2 parked']);
});

test('a parked milestone carries the label "parked" in its head, folded like the others; an open one has none', () => {
  const parked = page({
    milestones: [...page().milestones, { id: 'mil_3', key: 'm3', title: 'Hedge', state: 'parked', progress: { verified: 0, total: 1, dropped: 0, label: '0 of 1 verified' }, slices: [slice('s4', { state: 'ready' })] }],
  });
  assert.deepEqual(pageModel(parked, { now: NOW }).blocks.milestones.milestones.map((item) => [item.key, item.closed, item.parked]),
    [['m1', true, false], ['m2', false, false], ['m3', false, true]]);
  const root = render(parked);
  const labels = [...root.querySelectorAll('.project-milestone-fold')].map((fold) => [fold.dataset.milestoneId, fold.open,
    [...fold.querySelectorAll('.project-milestone-head .project-milestone-closed')].map((node) => node.textContent)]);
  assert.deepEqual(labels, [['mil_1', false, ['closed']], ['mil_2', true, []], ['mil_3', false, ['parked']]]);
  assert.equal(root.querySelector('[data-milestone-id="mil_3"] .project-milestone-progress').textContent, '0 of 1 verified');
});

// Every slice in a parked milestone, a verified one too: the service counts 0 of 0.
const allParked = () => page({
  progress: { verified: 0, total: 0, dropped: 0, pendingChecks: 0, label: tEn('projects.progress.noSlices') },
  currentMilestoneId: null,
  milestones: [
    { id: 'mil_1', key: 'm1', title: 'Roots', state: 'closed', progress: { verified: 1, total: 1, dropped: 0, label: '1 of 1 verified' }, slices: [slice('s1', { state: 'verified' })] },
    { id: 'mil_2', key: 'm2', title: 'Hedge', state: 'parked', progress: { verified: 1, total: 2, dropped: 0, label: '1 of 2 verified' }, slices: [slice('s2', { state: 'verified' }), slice('s3', { state: 'ready' })] },
  ],
});

test('a project with only parked slices: the head\'s bar is 0 of 0 at 0 %, no NaN and no full bar', () => {
  assert.deepEqual(pageModel(allParked(), { now: NOW }).progress, { verified: 0, total: 0, percent: 0, label: tEn('projects.progress.noSlices') });
  const head = render(allParked()).querySelector('.project-page-head');
  const bar = head.querySelector('[role="progressbar"]');
  assert.deepEqual(['aria-valuemax', 'aria-valuenow', 'aria-valuetext'].map((name) => bar.getAttribute(name)), ['0', '0', tEn('projects.progress.noSlices')]);
  assert.equal(bar.querySelector('.project-bar-fill').style.width, '0%');
  assert.equal(head.querySelector('.project-progress-label').textContent, tEn('projects.progress.noSlices'));
  assert.doesNotMatch(head.textContent, /NaN|100 ?%/);
});

test('every milestone closed or parked: no current milestone, so none unfolds, and the head names none', () => {
  const model = pageModel(allParked(), { now: NOW });
  assert.deepEqual(model.blocks.milestones.milestones.map((item) => [item.key, item.open, item.closed, item.parked]), [['m1', false, true, false], ['m2', false, false, true]]);
  const root = render(allParked());
  assert.deepEqual([...root.querySelectorAll('.project-milestone-fold')].map((fold) => [fold.dataset.milestoneId, fold.open]), [['mil_1', false], ['mil_2', false]]);
  const head = root.querySelector('.project-page-head');
  assert.doesNotMatch(head.textContent, /null|undefined|Roots|Hedge/);
});

test('a move refused by the other relay\'s owner reads with the reason; a withdrawn and a forced one say so', () => {
  const end = (after, seq) => ({ seq, at: NOW, action: 'project.move_end', who: 'owner', before: null, after });
  const rows = [
    end({ moveId: true, code: 'PROJECT_MOVE_REFUSED', note: 'Wrong relay' }, 30),
    end({ moveId: true, code: 'PROJECT_MOVE_REFUSED', note: '' }, 31),
    end({ moveId: true, code: 'PROJECT_MOVE_WITHDRAWN' }, 32),
    end({ moveId: true, code: 'PROJECT_MOVE_WITHDRAWN', forced: true, case: 'unpaired' }, 33),
  ];
  const texts = pageModel(page({ history: { entries: rows, before: 30, more: false } }), { now: NOW }).blocks.changes.rows.map((row) => row.text);
  assert.deepEqual(texts, [
    tEn('project.history.moveForced'),
    tEn('project.history.moveWithdrawn'),
    tEn('project.history.moveRefused'),
    'Move refused by the other relay\'s owner: Wrong relay',
  ]);
});

test('every slice has a "…" menu for the owner, beside its head, carrying the version shown (Reopen and Move open from it); a verified one offers Reopen', () => {
  const root = render();
  const buttons = [...root.querySelectorAll('[data-page-action="slice-menu"]')];
  assert.deepEqual(buttons.map((button) => button.closest('.project-slice').dataset.sliceId), ['slc_s1', 'slc_s2', 'slc_s3']);
  assert.deepEqual({ ...buttons[0].dataset }, { pageAction: 'slice-menu', projectId: 'prj_walnut', sliceId: 'slc_s1', sliceKey: 's1', version: '1' });
  assert.equal(buttons[0].type, 'button');
  assert.equal(buttons[0].getAttribute('aria-haspopup'), 'menu');
  assert.equal(buttons[0].closest('.project-slice-body, .project-slice-head'), null, 'outside the fold and its button');
  assert.equal(root.querySelector('[data-page-action="reopen"], [data-page-action="move"]'), null, 'Reopen and Move are in the menu');
  assert.deepEqual(sliceMenuItems({ state: 'verified' }).map((item) => item.label), [tEn('project.sliceMenu.edit'), tEn('project.sliceMenu.reopen')]);
});

test('a reopen reads in the changes with the check it set aside and the owner\'s reason, as text; an agent\'s row has no reason', () => {
  const NOTE = '<img src=x onerror="window.hit=1">The import drops a row';
  const rows = [
    { seq: 40, at: NOW, action: 'slice.state', who: 'owner', sliceId: 'slc_s1', before: { state: 'verified', commitCheck: 'ok', verified: true }, after: { state: 'in_progress', commitCheck: 'none', verified: true, note: NOTE } },
    { seq: 41, at: NOW, action: 'slice.state', who: 'owner', sliceId: 'slc_s2', before: { state: 'verified' }, after: { state: 'implemented', note: true } },
    { seq: 42, at: NOW, action: 'slice.state', who: 'home_agent', sliceId: 'slc_s3', before: { state: 'implemented' }, after: { state: 'in_progress', note: true } },
  ];
  const data = page({ history: { entries: rows, before: 40, more: false } });
  assert.deepEqual(pageModel(data, { now: NOW }).blocks.changes.rows.map((row) => row.text), [
    's3: Implemented → In progress',
    's2: Verified → Implemented',
    `s1: Verified → In progress (its commit was on the target branch): ${NOTE}`,
  ]);
  const root = render(data);
  assert.equal(root.querySelector('img'), null, 'the reason makes no element');
  assert.ok([...root.querySelectorAll('.project-page-change-text')].some((node) => node.textContent.endsWith(NOTE)));
});

test('the Reopen dialog: a native dialog, in progress or implemented, a reason needed up to 4000 characters, Cancel and Reopen', () => {
  const dialog = reopenDialogNode(doc, { sliceKey: '<b>s1</b>' });
  assert.equal(dialog.tagName, 'DIALOG');
  assert.equal(dialog.querySelector('b'), null, 'the key is text');
  assert.equal(dialog.querySelector('#project-reopen-title').textContent, 'Reopen <b>s1</b>');
  assert.equal(dialog.getAttribute('aria-labelledby'), 'project-reopen-title');
  const states = [...dialog.querySelectorAll('input[type="radio"][name="state"]')];
  assert.deepEqual(states.map((input) => [input.value, input.checked]), [['in_progress', true], ['implemented', false]]);
  const note = dialog.querySelector('textarea');
  assert.deepEqual([note.name, note.required, note.maxLength], ['note', true, 4000]);
  assert.equal(dialog.querySelector(`label[for="${note.id}"]`).textContent, tEn('project.dialog.why'));
  assert.equal(dialog.querySelector('[role="alert"]').hidden, true);
  assert.deepEqual([...dialog.querySelectorAll('button')].map((button) => [button.textContent, button.type]), [[tEn('common.action.cancel'), 'button'], [tEn('common.action.reopen'), 'submit']]);
});

test('the Reopen dialog fits a phone: centred, never wider than the screen, its buttons a finger\'s size', async () => {
  const { PROJECT_PAGE_CSS } = await import('./project-page-view.mjs');
  assert.match(PROJECT_PAGE_CSS, /\.project-reopen-dialog \{\s*margin: auto;/);
  assert.match(PROJECT_PAGE_CSS, /\.project-reopen-dialog \{[^}]*width: min\([^;]*100vw - 24px\)\);/);
  assert.match(PROJECT_PAGE_CSS, /\.project-reopen-dialog \{[^}]*background: var\(--bg2\); color: var\(--text\);/);
  // From 680 px down, with the toolbar's phone offsets (not only from 640).
  const phone = PROJECT_PAGE_CSS.slice(PROJECT_PAGE_CSS.indexOf('@media (max-width: 680px)'), PROJECT_PAGE_CSS.indexOf('@media (max-width: 640px)'));
  assert.match(phone, /\.project-page-toolbar button, \.project-reopen-actions button \{ min-height: 44px;/);
  // Reopen and Move live in the slice's "…" menu: no page button styles are left for them.
  assert.doesNotMatch(PROJECT_PAGE_CSS, /\.project-page-(?:reopen|move)\b/);
});

// ─── Move to milestone… ─────────────────────────────────────────────────────

const LATER = { id: 'mil_3', key: 'later', title: 'Later', state: 'parked', version: 4, progress: { verified: 0, total: 1, dropped: 0, label: '0 of 1 verified' }, slices: [slice('p1')] };
const movable = (data) => pageModel(data).blocks.milestones.milestones.flatMap((m) => m.slices).filter((s) => s.move).map((s) => s.id);
const menus = (root) => [...root.querySelectorAll('[data-page-action="slice-menu"]')];

test('Move to milestone… is offered for each slice of an open or parked milestone once another such milestone exists; never in a closed one', () => {
  const data = page();
  data.milestones.push(structuredClone(LATER));
  assert.deepEqual(movable(data), ['slc_s2', 'slc_s3', 'slc_p1']);
  assert.deepEqual(sliceMenuItems({ state: 'planned', move: true }).map((item) => item.label), [tEn('project.sliceMenu.edit'), tEn('project.sliceMenu.move'), tEn('project.sliceMenu.drop')]);
  // p1 has nothing to fold: its head and its "…" alone.
  const root = render(data);
  assert.equal(root.querySelector('[data-slice-id="slc_p1"]').classList.contains('has-fold'), false);
  assert.ok(root.querySelector('[data-slice-id="slc_p1"] [data-page-action="slice-menu"]'));
});

test('no Move without another open or parked milestone, and no "…" at all on a read-only page', () => {
  assert.deepEqual(movable(page()), [], 'the only other milestone is closed');
  const data = page();
  data.milestones.push(structuredClone(LATER));
  for (const reason of ['archived', 'moving', 'draft']) {
    const root = render({ ...data, readOnly: true, readOnlyReason: reason });
    assert.deepEqual(menus(root), [], reason);
    assert.deepEqual(movable({ ...data, readOnly: true, readOnlyReason: reason }), [], reason);
  }
});

test('sliceMenuItems: Edit always; Reopen for verified; Drop while planned, ready, in progress or implemented; Restore for dropped', () => {
  const ids = (state) => sliceMenuItems({ state }).map((item) => item.id);
  assert.deepEqual(ids('planned'), ['edit', 'drop']);
  assert.deepEqual(ids('ready'), ['edit', 'drop']);
  assert.deepEqual(ids('in_progress'), ['edit', 'drop']);
  assert.deepEqual(ids('implemented'), ['edit', 'drop']);
  assert.deepEqual(ids('verified'), ['edit', 'reopen']);
  assert.deepEqual(ids('dropped'), ['edit', 'restore']);
});

test('sliceMenuItems: Release claim… for a slice in progress that a session holds, before Drop; none without a holder or in another state', () => {
  const labels = (options) => sliceMenuItems(options).map((item) => item.label);
  assert.deepEqual(labels({ state: 'in_progress', claimed: true }), [tEn('project.sliceMenu.edit'), tEn('project.sliceMenu.release'), tEn('project.sliceMenu.drop')]);
  assert.deepEqual(labels({ state: 'in_progress', claimed: true, move: true }), [tEn('project.sliceMenu.edit'), tEn('project.sliceMenu.move'), tEn('project.sliceMenu.release'), tEn('project.sliceMenu.drop')]);
  assert.deepEqual(labels({ state: 'in_progress', claimed: false }), [tEn('project.sliceMenu.edit'), tEn('project.sliceMenu.drop')]);
  for (const state of ['planned', 'ready', 'implemented', 'verified', 'dropped']) {
    assert.equal(sliceMenuItems({ state, claimed: true }).some((item) => item.id === 'release'), false, state);
  }
});

test('claimHolderText names the holder as the owner line does: this relay\'s session by title, another relay\'s by relay and short id; none without a claim', () => {
  const [, beds] = page().milestones;
  assert.equal(claimHolderText(beds.slices[0].claimed), HOSTILE);
  assert.equal(claimHolderText(beds.slices[1].claimed), 'lab-relay · c-far-aw');
  assert.equal(claimHolderText({ relayId: SELF, conversationId: 'c-old', local: true, title: null }), tEn('common.label.untitledSession'));
  for (const none of [null, undefined, {}, { conversationId: '' }]) assert.equal(claimHolderText(none), '', JSON.stringify(none));
});

test('a read-only page has no "…" on a claimed slice in progress, so no Release claim', () => {
  for (const reason of ['archived', 'moving', 'draft']) {
    const data = page({ readOnly: true, readOnlyReason: reason });
    const s2 = pageModel(data, { now: NOW }).blocks.milestones.milestones.flatMap((m) => m.slices).find((s) => s.id === 'slc_s2');
    assert.deepEqual([s2.state, s2.menu, !!s2.owner], ['in_progress', false, true], reason);
    assert.equal(render(data).querySelector('[data-slice-id="slc_s2"] [data-page-action="slice-menu"]'), null, reason);
  }
  assert.ok(render().querySelector('[data-slice-id="slc_s2"] [data-page-action="slice-menu"]'), 'the owner\'s page has it');
});

test('a released claim reads in the changes with its note, as text: the owner\'s, with or without a reason, and a session\'s end', () => {
  const REASON = '<img src=x onerror="window.hit=1">stuck on a dead branch';
  const rows = [
    { seq: 50, at: NOW, action: 'slice.state', who: 'owner', sliceId: 'slc_s2', before: { state: 'in_progress' }, after: { state: 'ready', note: `claim released by the owner: ${REASON}` } },
    { seq: 51, at: NOW, action: 'slice.state', who: 'owner', sliceId: 'slc_s3', before: { state: 'in_progress' }, after: { state: 'ready', note: 'claim released by the owner' } },
    { seq: 52, at: NOW, action: 'slice.state', who: 'home_agent', sliceId: 'slc_s1', before: { state: 'in_progress' }, after: { state: 'ready', note: 'claim released: session archived' } },
    { seq: 53, at: NOW, action: 'slice.state', who: 'home_agent', sliceId: 'slc_s2', before: { state: 'in_progress' }, after: { state: 'ready', note: true } },
    { seq: 54, at: NOW, action: 'slice.state', who: 'owner', sliceId: 'slc_s3', before: { state: 'ready' }, after: { state: 'planned', note: 'not the release' } },
  ];
  const data = page({ history: { entries: rows, before: 50, more: false } });
  assert.deepEqual(pageModel(data, { now: NOW }).blocks.changes.rows.map((row) => row.text), [
    's3: Ready → Planned',
    's2: In progress → Ready',
    's1: In progress → Ready: claim released: session archived',
    's3: In progress → Ready: claim released by the owner',
    `s2: In progress → Ready: claim released by the owner: ${REASON}`,
  ]);
  const root = render(data);
  assert.equal(root.querySelector('img'), null, 'the reason makes no element');
  assert.ok([...root.querySelectorAll('.project-page-change-text')].some((node) => node.textContent.endsWith(REASON)));
});

test('moveTargets: the other open and parked milestones in order, with the version shown and their slice keys; none from a closed milestone', () => {
  const data = page();
  data.milestones[1].version = 7;
  data.milestones.push(structuredClone(LATER));
  assert.deepEqual(moveTargets(data, 'slc_s2'), [
    { id: 'mil_3', key: 'later', title: 'Later', parked: true, version: 4, slices: ['p1'] },
  ]);
  assert.deepEqual(moveTargets(data, 'slc_p1'), [
    { id: 'mil_2', key: 'm2', title: 'Beds', parked: false, version: 7, slices: ['s2', 's3'] },
  ]);
  assert.deepEqual(moveTargets(data, 'slc_s1'), [], 'a closed milestone');
  assert.deepEqual(moveTargets(data, 'slc_gone'), []);
  assert.deepEqual(moveTargets(null, 'slc_s2'), []);
});

test('the Move dialog: a native dialog with the milestones (a parked one counts nowhere) and the place in it, Cancel and Move', () => {
  const targets = [
    { id: 'mil_2', key: 'm2', title: '<b>Beds</b>', parked: false, version: 7, slices: ['s2', 's3'] },
    { id: 'mil_3', key: 'later', title: 'Later', parked: true, version: 4, slices: [] },
  ];
  const dialog = moveDialogNode(doc, { sliceKey: '<i>p1</i>', targets });
  assert.equal(dialog.tagName, 'DIALOG');
  assert.equal(dialog.querySelector('b, i'), null, 'keys and titles are text');
  assert.equal(dialog.querySelector('#project-move-title').textContent, 'Move <i>p1</i> to milestone');
  assert.equal(dialog.getAttribute('aria-labelledby'), 'project-move-title');
  const milestone = dialog.querySelector('select[name="milestone"]');
  assert.deepEqual([...milestone.options].map((option) => [option.value, option.textContent]), [['mil_2', '<b>Beds</b>'], ['mil_3', 'Later (parked: counts nowhere)']]);
  assert.equal(dialog.querySelector(`label[for="${milestone.id}"]`).textContent, tEn('project.move.milestone'));
  const after = dialog.querySelector('select[name="after"]');
  assert.deepEqual([...after.options].map((option) => [option.value, option.textContent]), [['', tEn('project.move.atEnd')], ['s2', 'After s2'], ['s3', 'After s3']]);
  assert.equal(after.value, '');
  assert.equal(dialog.querySelector(`label[for="${after.id}"]`).textContent, tEn('project.move.position'));
  fillMovePositions(doc, after, targets[1]);
  assert.deepEqual([...after.options].map((option) => option.textContent), [tEn('project.move.atEnd')]);
  assert.equal(dialog.querySelector('[role="alert"]').hidden, true);
  assert.deepEqual([...dialog.querySelectorAll('button')].map((button) => [button.textContent, button.type]), [[tEn('common.action.cancel'), 'button'], [tEn('project.move.submit'), 'submit']]);
  // The Reopen dialog's frame: centred, within a phone's width.
  assert.ok(dialog.classList.contains('project-reopen-dialog'));
  const phone = PROJECT_PAGE_CSS.slice(PROJECT_PAGE_CSS.indexOf('@media (max-width: 680px)'), PROJECT_PAGE_CSS.indexOf('@media (max-width: 640px)'));
  assert.match(phone, /\.project-move-select \{ min-height: 44px; \}/);
});

test('a move reads in the changes: from one milestone to another, within one, and an older row with no source', () => {
  const data = page();
  data.milestones.push(structuredClone(LATER));
  const rows = [
    { seq: 50, at: NOW, action: 'slice.move', who: 'owner', sliceId: 'slc_s2', before: { milestoneId: 'mil_2', position: 0 }, after: { milestoneId: 'mil_3', position: 1 } },
    { seq: 51, at: NOW, action: 'slice.move', who: 'home_agent', sliceId: 'slc_s3', before: { milestoneId: 'mil_2', position: 1 }, after: { milestoneId: 'mil_2', position: 0 } },
    { seq: 52, at: NOW, action: 'slice.move', who: 'home_agent', sliceId: 'slc_s3', before: null, after: { milestoneId: 'mil_3' } },
    { seq: 53, at: NOW, action: 'slice.move', who: 'owner', sliceId: 'slc_s3', before: { milestoneId: 'mil_gone' }, after: { milestoneId: 'mil_2' } },
  ];
  assert.deepEqual(pageModel({ ...data, history: { entries: rows, before: 50, more: false } }, { now: NOW }).blocks.changes.rows.map((row) => row.text), [
    'Slice s3 moved from another milestone to m2',
    'Slice s3 moved to later',
    'Slice s3 moved within m2',
    'Slice s2 moved from m2 to later',
  ]);
});

const marks = (node) => [...node.querySelectorAll(':scope > .project-activity-slot > *')].map((mark) => [mark.className, mark.getAttribute('role'), mark.getAttribute('aria-label'), mark.textContent]);

test('activity: a spinner on an in-progress slice a working session carries now, on any relay; none without one', () => {
  const root = render();
  const head = (id) => root.querySelector(`[data-slice-id="${id}"] .project-slice-head`);
  assert.deepEqual(marks(head('slc_s2')), [['project-activity-spinner', 'img', tEn('project.mark.active'), '']]);
  // Every row keeps its slot, empty or not: nothing moves when a mark comes or goes.
  for (const id of ['slc_s1', 'slc_s3']) {
    assert.equal(head(id).firstElementChild.className, 'project-activity-slot');
    assert.deepEqual(marks(head(id)), []);
  }
  const quiet = page();
  quiet.activity[0].sessions[0] = { ...quiet.activity[0].sessions[0], working: false };
  assert.deepEqual(marks(render(quiet).querySelector('[data-slice-id="slc_s2"] .project-slice-head')), [], 'in progress, its session idle');
  // A paired relay's working session counts the same (by the slice's key there).
  const far = page();
  far.activity[0].sessions = [];
  far.activity[1].sessions[0] = { id: 'c-far', title: 'Far', sliceKey: 's2', working: true, lastActivityAt: ago(1) };
  assert.deepEqual(marks(render(far).querySelector('[data-slice-id="slc_s2"] .project-slice-head')), [['project-activity-spinner', 'img', tEn('project.mark.active'), '']]);
  // Working, but on a slice that is not in progress: no spinner.
  const done = page();
  done.activity[0].sessions[0] = { ...done.activity[0].sessions[0], sliceId: 'slc_s3', sliceKey: 's3' };
  assert.equal(render(done).querySelector('.project-slice .project-activity-spinner'), null);
});

test('activity: a milestone\'s summary has a spinner while a slice of it is active, else a check once done, else neither; and its own bar', () => {
  const root = render();
  const summary = (id) => root.querySelector(`[data-milestone-id="${id}"] > summary`);
  assert.deepEqual(marks(summary('mil_1')), [['project-activity-done', 'img', tEn('project.mark.done'), '✓']], 'closed');
  assert.deepEqual(marks(summary('mil_2')), [['project-activity-spinner', 'img', tEn('project.mark.running'), '']]);
  for (const [id, now, max, text] of [['mil_1', '1', '1', '1 of 1 verified'], ['mil_2', '0', '2', '0 of 2 verified']]) {
    const bar = summary(id).querySelector('.project-milestone-progress [role="progressbar"]');
    assert.equal(bar.tagName, 'SPAN', 'phrasing content in a summary');
    assert.deepEqual(['aria-valuemin', 'aria-valuemax', 'aria-valuenow', 'aria-valuetext'].map((name) => bar.getAttribute(name)), ['0', max, now, text]);
    assert.equal(summary(id).querySelector('.project-progress-label').textContent, text);
  }
  assert.equal(root.querySelector('.project-page-head [role="progressbar"]').getAttribute('aria-valuetext'), '1 of 3 verified');

  const data = page();
  data.activity[0].sessions = [];
  const open = (milestone) => marks(render(data).querySelector(`[data-milestone-id="${milestone}"] > summary`));
  assert.deepEqual(open('mil_2'), [], 'nothing active, not all verified: neither');
  // All its slices verified but the dropped one: done, though not closed.
  data.milestones[1].slices = [slice('s2', { state: 'verified' }), slice('s3', { state: 'dropped' })];
  assert.deepEqual(open('mil_2'), [['project-activity-done', 'img', tEn('project.mark.done'), '✓']]);
  // Only dropped slices: none verified, so not done.
  data.milestones[1].slices = [slice('s3', { state: 'dropped' })];
  assert.deepEqual(open('mil_2'), []);
  data.milestones[1].slices = [];
  assert.deepEqual(open('mil_2'), []);
  // Active beats done: a closed milestone with a slice active again shows the spinner.
  const busy = page();
  busy.milestones[0].slices = [slice('s1', { state: 'in_progress' })];
  busy.activity[0].sessions[0] = { ...busy.activity[0].sessions[0], sliceId: 'slc_s1', sliceKey: 's1' };
  assert.deepEqual(marks(render(busy).querySelector('[data-milestone-id="mil_1"] > summary')), [['project-activity-spinner', 'img', tEn('project.mark.running'), '']]);
});

// An implemented slice its implementer (and claimer) took there, with no session on it yet.
function checkPage() {
  const data = page();
  data.milestones[1].slices[1] = slice('s3', {
    state: 'implemented',
    awaitingOwner: false,
    claimed: { relayId: 'instance-lab', conversationId: 'c-maker', at: ago(20), local: false, title: null, relayName: 'lab-relay' },
    implementers: [{ relayId: 'instance-lab', conversationId: 'c-maker' }, { relayId: SELF, conversationId: 'c-fixer' }],
  });
  data.activity[0].sessions = [];
  data.activity[1].sessions = [];
  return data;
}
const s3Head = (data) => render(data).querySelector('[data-slice-id="slc_s3"] .project-slice-head');
const s3Model = (data) => pageModel(data, { now: NOW }).blocks.milestones.milestones[1].slices[1];

test('activity: an implemented slice a working session that neither implemented nor claimed it carries spins "Being verified", on this relay or a paired one, by id or by key', () => {
  assert.equal(VERIFYING_MARK.label, tEn('project.mark.verifying'));
  assert.equal(VERIFYING_MARK.className, 'project-activity-spinner', 'the same spinner');
  assert.deepEqual(marks(s3Head(checkPage())), [], 'no session on it: none');
  assert.equal(s3Model(checkPage()).verifying, false);

  const here = checkPage();
  here.activity[0].sessions = [{ id: 'c-checker', title: 'Checker', sliceId: 'slc_s3', sliceKey: 's3', working: true, lastActivityAt: ago(1) }];
  assert.deepEqual(marks(s3Head(here)), [['project-activity-spinner', 'img', tEn('project.mark.verifying'), '']]);
  assert.equal(s3Model(here).verifying, true);
  assert.equal(s3Model(here).active, false, 'not "Active now"');

  const far = checkPage();
  far.activity[1].sessions = [{ id: 'c-far-checker', title: 'Far checker', sliceId: 'slc_s3', sliceKey: 's3', working: true, lastActivityAt: ago(1) }];
  assert.deepEqual(marks(s3Head(far)), [['project-activity-spinner', 'img', tEn('project.mark.verifying'), '']], 'a paired relay\'s checker');

  const byKey = checkPage();
  byKey.activity[1].sessions = [{ id: 'c-far-checker', title: 'Far checker', sliceKey: 's3', working: true, lastActivityAt: ago(1) }];
  assert.deepEqual(marks(s3Head(byKey)), [['project-activity-spinner', 'img', tEn('project.mark.verifying'), '']], 'by its key alone');
});

test('activity: no "Being verified" for an implementer or the claimer at work, an idle checker, a slice waiting on the owner\'s Verify, or a slice in another state', () => {
  for (const [relay, id, why] of [[1, 'c-maker', 'the claimer and first implementer'], [0, 'c-fixer', 'a later implementer']]) {
    const data = checkPage();
    data.activity[relay].sessions = [{ id, title: 'Maker', sliceId: 'slc_s3', sliceKey: 's3', working: true, lastActivityAt: ago(1) }];
    assert.deepEqual(marks(s3Head(data)), [], why);
  }
  const claimer = checkPage();
  claimer.milestones[1].slices[1].implementers = [];
  claimer.activity[1].sessions = [{ id: 'c-maker', title: 'Maker', sliceId: 'slc_s3', working: true, lastActivityAt: ago(1) }];
  assert.deepEqual(marks(s3Head(claimer)), [], 'the claimer alone');

  const idle = checkPage();
  idle.activity[0].sessions = [{ id: 'c-checker', title: 'Checker', sliceId: 'slc_s3', sliceKey: 's3', working: false, lastActivityAt: ago(1) }];
  assert.deepEqual(marks(s3Head(idle)), [], 'a checker between turns');

  const waits = checkPage();
  waits.milestones[1].slices[1].awaitingOwner = true;
  waits.activity[0].sessions = [{ id: 'c-checker', title: 'Checker', sliceId: 'slc_s3', sliceKey: 's3', working: true, lastActivityAt: ago(1) }];
  assert.deepEqual(marks(s3Head(waits)), [], 'waiting on the owner\'s Verify');

  for (const state of ['verified', 'ready', 'planned', 'dropped']) {
    const other = checkPage();
    other.milestones[1].slices[1].state = state;
    other.activity[0].sessions = [{ id: 'c-checker', title: 'Checker', sliceId: 'slc_s3', sliceKey: 's3', working: true, lastActivityAt: ago(1) }];
    assert.deepEqual(marks(s3Head(other)), [], state);
    assert.equal(s3Model(other).verifying, false);
  }
  // In progress: "Active now" as before, whoever carries it.
  const busy = checkPage();
  busy.milestones[1].slices[1].state = 'in_progress';
  busy.activity[0].sessions = [{ id: 'c-checker', title: 'Checker', sliceId: 'slc_s3', sliceKey: 's3', working: true, lastActivityAt: ago(1) }];
  assert.deepEqual(marks(s3Head(busy)), [['project-activity-spinner', 'img', tEn('project.mark.active'), '']]);
});

test('activity: a milestone whose only running work is a slice being verified shows "Work running"; it stays under Implemented in its funnel', () => {
  const data = checkPage();
  data.activity[0].sessions = [{ id: 'c-checker', title: 'Checker', sliceId: 'slc_s3', sliceKey: 's3', working: true, lastActivityAt: ago(1) }];
  const summary = render(data).querySelector('[data-milestone-id="mil_2"] > summary');
  assert.deepEqual(marks(summary), [['project-activity-spinner', 'img', tEn('project.mark.running'), '']]);
  assert.equal(s3Model(data).verifying && s3Model(data).active === false, true, 's3 is being verified, not active: the spinner comes from the check alone');
  const options = milestoneSliceFilter(data.milestones[1].slices).options;
  assert.equal(options.length, 6, 'no seventh state');
  assert.equal(options.find((option) => option.value === 'implemented').count, 1);
});

test('activity: the slot is one width with a mark or none, the spinner spins, and with reduced motion it is a still dot', async () => {
  const { PROJECT_PAGE_CSS } = await import('./project-page-view.mjs');
  assert.match(PROJECT_PAGE_CSS, /\.project-activity-slot \{[^}]*flex: 0 0 auto;[^}]*width: calc\(14px \* var\(--ui-scale\)\); height: calc\(14px/);
  assert.match(PROJECT_PAGE_CSS, /\.project-activity-spinner \{[^}]*animation: project-activity-spin [^;]*infinite;/);
  assert.match(PROJECT_PAGE_CSS, /@keyframes project-activity-spin \{ to \{ transform: rotate\(360deg\); \} \}/);
  const still = PROJECT_PAGE_CSS.slice(PROJECT_PAGE_CSS.indexOf('@media (prefers-reduced-motion: reduce)'));
  assert.match(still, /^@media \(prefers-reduced-motion: reduce\) \{\s*\.project-activity-spinner \{ animation: none; border: 0; background: var\(--accent\);/);
  assert.match(PROJECT_PAGE_CSS, /\.project-activity-done \{ color: var\(--success\);/);
});

test('empty states', () => {
  const root = render(page({ milestones: [], verifications: [], activity: [{ id: 'self', self: true, reachable: true, sessions: [], cards: [] }], history: { entries: [], before: null, more: false } }));
  assert.deepEqual([...root.querySelectorAll('.project-page-empty')].map((node) => node.textContent), [
    tEn('project.milestones.none'), tEn('project.waiting.none'), tEn('project.running.none'), tEn('project.changes.none'),
  ]);
});

test('a read-only page (a draft, archived) has no Verify, Reject, Check again or other write control', () => {
  for (const reason of ['draft', 'archived', 'moving']) {
    const data = page({ readOnly: true, readOnlyReason: reason });
    const model = pageModel(data, { now: NOW });
    assert.equal(model.readOnly, true, reason);
    assert.ok(model.blocks.milestones.milestones.every((milestone) => milestone.slices.every((row) => !row.checkAgain)), reason);
    const root = render(data);
    assert.ok(root.querySelector('.project-page-read-only').textContent, reason);
    assert.equal(root.querySelector('[data-inbox-action], [data-page-action="check-again"], [data-page-action="reopen"], textarea, input'), null, reason);
    assert.ok(model.blocks.milestones.milestones.every((milestone) => milestone.slices.every((row) => !row.reopen)), reason);
    assert.ok(root.querySelector('[data-item-id="ver_1"]'), 'the verification is still listed, as text');
  }
});

test('an import\'s draft has Confirm (once proposed) and Discard, and says where the import stands; another draft has neither', () => {
  const data = page({ readOnly: true, readOnlyReason: 'draft', importPending: true, importState: 'proposed', importConversationId: 'conv-import' });
  const root = render(data);
  const buttons = [...root.querySelectorAll('.project-page-import button')];
  assert.deepEqual(buttons.map((node) => [node.textContent, node.dataset.pageAction, node.dataset.projectId]), [
    [tEn('common.action.confirm'), 'import-confirm', data.project.id], [tEn('common.action.discard'), 'import-discard', data.project.id],
  ]);
  assert.match(root.querySelector('.project-page-import-state').textContent, new RegExp('^' + escapeRe(tEn('project.import.proposedNote'))));
  for (const [state, note] of [
    ['working', tEn('projects.import.stillWorking')],
    ['asking', tEn('projects.import.asking')],
    ['stopped', tEn('projects.import.stopped')],
  ]) {
    const unproposed = render(page({ readOnly: true, readOnlyReason: 'draft', importPending: true, importState: state, importConversationId: 'conv-import' }));
    assert.deepEqual([...unproposed.querySelectorAll('.project-page-import button')].map((node) => node.textContent), [tEn('common.action.discard')], `${state}: no Confirm`);
    const line = unproposed.querySelector('.project-page-import-state');
    assert.equal(line.firstChild.textContent, note, state);
    assert.equal(line.querySelector('button').dataset.sessionId, 'conv-import');
    assert.equal(unproposed.querySelector('.project-page-empty'), null, `${state}: not "Nothing waits on you"`);
  }
  const other = render(page({ readOnly: true, readOnlyReason: 'draft' }));
  assert.equal(other.querySelector('.project-page-import'), null);
  assert.equal(other.querySelector('.project-page-import-state'), null);
});

test('loading, and a refusal with the relay a moved project went to', () => {
  assert.equal(renderProjectPage(doc, null).querySelector('.projects-message').textContent, tEn('project.page.loading'));
  const moved = renderProjectPage(doc, null, { failed: 'The project moved.', openThere: 'https://relay-b.example.test' });
  assert.equal(moved.querySelector('.projects-message').textContent, 'The project moved.');
  assert.equal(new URL(moved.querySelector('a').href).host, 'relay-b.example.test');
  assert.ok(moved.querySelector('[data-page-action="back"]'));
});

function memoryStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
    map,
  };
}

test('the last visit: kept per relay and project, only ever higher, the oldest dropped past 200', () => {
  const store = memoryStorage();
  assert.equal(readLastSeen(store, SELF, 'prj_walnut'), null);
  writeLastSeen(store, SELF, 'prj_walnut', 12, 1000);
  writeLastSeen(store, SELF, 'prj_walnut', 9, 2000);
  assert.equal(readLastSeen(store, SELF, 'prj_walnut'), 12);
  assert.equal(readLastSeen(store, 'instance-lab', 'prj_walnut'), null);
  store.setItem('unrelated', 'x');
  for (let i = 0; i < LAST_SEEN_MAX + 10; i += 1) writeLastSeen(store, SELF, `prj_${i}`, 1, 3000 + i);
  const kept = [...store.map.keys()].filter((key) => key.startsWith(LAST_SEEN_PREFIX));
  assert.equal(kept.length, LAST_SEEN_MAX);
  assert.equal(readLastSeen(store, SELF, 'prj_walnut'), null, 'the oldest visit went first');
  assert.equal(store.getItem('unrelated'), 'x');
  store.setItem(`${LAST_SEEN_PREFIX}${SELF}.prj_bad`, '{not json');
  assert.equal(readLastSeen(store, SELF, 'prj_bad'), null);
});

// ─── Usage: the 📈 button, and each unfolded item's own sums ─────────────────

function sums(extra = {}) {
  return { turns: 0, inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null, estimateUsd: null, noCostTurns: 0, costIncomplete: false, ...extra };
}

const counted = (extra = {}) => ({
  measure: 'tokens+cost',
  slices: { slc_s2: sums({ turns: 3, inputTokens: 11_700, outputTokens: 980, cacheTokens: 4_500_000, costUsd: 1.2 }) },
  milestones: { mil_2: sums({ turns: 4, inputTokens: 12_000, outputTokens: 1000, cacheTokens: 0, costUsd: 1.5 }) },
  releaseGroups: {},
  ...extra,
});

test('usage: the page carries no usage block; 📈 sits between the settings and Refresh and opens the usage dialog', () => {
  const root = render(page({ usageSums: counted() }), { settings: () => ({ gear: { label: 'Settings' } }) });
  assert.equal(root.querySelector('[data-block="usage"]'), null);
  assert.equal(root.querySelector('.project-usage-table'), null);
  const actions = [...root.querySelectorAll('.project-page-toolbar-actions > *')].map((node) => node.dataset.pageAction || node.className);
  const at = actions.indexOf('usage');
  assert.ok(at > 0, 'the 📈 button is there');
  assert.equal(actions[at + 1], 'refresh');
  assert.ok(actions.slice(0, at).includes('settings'), 'after the settings');
  const button = root.querySelector('[data-page-action="usage"]');
  assert.equal(button.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(button.getAttribute('aria-label'), tEn('projects.usage.button'));
  assert.match(button.textContent, /📈/);
});

test('usage: an unfolded slice and a milestone show their own sums; an item without turns shows none', () => {
  const unfolded = new Set(['slc_s2', 'slc_s3']);
  const root = render(page({ usageSums: counted() }), { unfolded });
  const model = pageModel(page({ usageSums: counted() }), { now: NOW });
  const [roots, beds] = model.blocks.milestones.milestones;
  assert.equal(beds.usageText, 'Usage: 4 turns · 12k input · 1k output · 0 cache · $1.50');
  assert.equal(roots.usageText, '');
  assert.equal(beds.slices[0].usageText, 'Usage: 3 turns · 11.7k input · 980 output · 4.5M cache · $1.20');
  assert.equal(beds.slices[1].usageText, '');
  const s2 = root.querySelector('[data-slice-id="slc_s2"] .project-slice-usage');
  assert.equal(s2.textContent, beds.slices[0].usageText);
  assert.equal(root.querySelector('[data-slice-id="slc_s3"] .project-slice-usage'), null);
  assert.equal(root.querySelector('.project-milestone-fold[data-milestone-id="mil_2"] .project-milestone-usage').textContent, beds.usageText);
  assert.equal(root.querySelector('.project-milestone-fold[data-milestone-id="mil_1"] .project-milestone-usage'), null);
  // The relay's measure: cost alone.
  const cost = pageModel(page({ usageSums: counted({ measure: 'cost' }) }), { now: NOW });
  assert.equal(cost.blocks.milestones.milestones[1].slices[0].usageText, 'Usage: 3 turns · $1.20');
});

test('usage: an older home sends the whole usage block; its rows give the same sums, and nothing breaks', () => {
  const block = {
    measure: 'tokens', since: '2026-11-18', currentWeek: '2026-11-30', totals: sums({ turns: 3 }), noSlice: null,
    milestones: [{ milestoneId: 'mil_2', key: 'm2', ...sums({ turns: 3, inputTokens: 10 }) }],
    slices: [{ sliceId: 'slc_s2', key: 's2', milestoneId: 'mil_2', ...sums({ turns: 3, inputTokens: 10 }) }],
    weeks: [],
  };
  const root = render(page({ usage: block }), { unfolded: new Set(['slc_s2']) });
  assert.equal(root.querySelector('[data-block="usage"]'), null);
  assert.equal(root.querySelector('[data-slice-id="slc_s2"] .project-slice-usage').textContent, 'Usage: 3 turns · 10 input · — output · — cache');
  assert.equal(root.querySelector('.project-milestone-fold[data-milestone-id="mil_2"] .project-milestone-usage').textContent, 'Usage: 3 turns · 10 input · — output · — cache');
  // Neither: no lines.
  assert.equal(render(page(), { unfolded: new Set(['slc_s2']) }).querySelector('.project-item-usage'), null);
});

test('usage: an item\'s sums are text', () => {
  const root = render(page({ usageSums: counted({ slices: { slc_s2: sums({ turns: 1, inputTokens: HOSTILE }) } }) }), { unfolded: new Set(['slc_s2']) });
  assert.equal(root.querySelector('img'), null);
  assert.equal(root.querySelector('[data-slice-id="slc_s2"] .project-slice-usage').textContent, 'Usage: 1 turn · — input · — output · — cache · —');
});


// ─── A slice folds to its head and owner line ───────────────────────────────

// One slice per state, each with something to fold; s-plain has nothing to fold.
function foldPage() {
  const verified = (result, extra = {}) => ({ state: 'verified', commitCheck: result, verified: { commit: 'abc1234', note: 'checked by hand', check: { result } }, ...extra });
  const owner = { relayId: SELF, conversationId: 'c-soil', at: ago(30), local: true, title: 'Soil', relayName: '' };
  const data = page();
  data.milestones = [{ id: 'mil_f', key: 'mf', title: 'Folds', state: 'open', progress: { verified: 0, total: 0, dropped: 0, label: '' }, slices: [
    slice('s-planned', { state: 'planned', warnings: [{ text: 'Depends on slices not verified: s-ready' }] }),
    slice('s-ready', { state: 'ready', commitCheck: 'pending' }),
    slice('s-progress', { state: 'in_progress', claimed: owner, warnings: [{ text: 'No activity for 3 days.' }] }),
    slice('s-implemented', { state: 'implemented', awaitingOwner: true, claimed: owner, commitCheck: 'pending' }),
    slice('s-ok', verified('ok', { claimed: owner })),
    slice('s-pending', verified('pending')),
    slice('s-missing', verified('missing')),
    slice('s-off', verified('not_on_target', { awaitingOwner: true })),
    slice('s-dropped', { state: 'dropped' }),
    slice('s-plain', { state: 'planned', claimed: owner, awaitingOwner: true }),
  ] }];
  data.links = [{ id: 'lnk_d', kind: 'url', ref: 'https://example.com/why', title: 'Why', sliceId: 'slc_s-dropped' }];
  data.activity[0].sessions[0] = { ...data.activity[0].sessions[0], sliceId: 'slc_s-progress', sliceKey: 's-progress' };
  return data;
}
const FOLDING = ['s-planned', 's-ready', 's-progress', 's-implemented', 's-ok', 's-pending', 's-missing', 's-off', 's-dropped'];
const rowOf = (root, key) => root.querySelector(`[data-slice-id="slc_${key}"]`);

test('activity: an implementer or claimer whose session was compacted is still the maker, by the root of its chain on both sides; a compacted checker still verifies', () => {
  const working = (id, rootId) => ({ id, title: 'At work', sliceId: 'slc_s3', sliceKey: 's3', working: true, lastActivityAt: ago(1), ...(rootId ? { rootId } : {}) });
  // The slice names the root (c-fixer); the session it became works on.
  const later = checkPage();
  later.activity[0].sessions = [working('c-fixer-3', 'c-fixer')];
  assert.equal(s3Model(later).verifying, false);
  assert.deepEqual(marks(s3Head(later)), [], 'the implementer after a compaction is not its own checker');
  // The claimer on a paired relay, compacted there.
  const far = checkPage();
  far.activity[1].sessions = [working('c-maker-2', 'c-maker')];
  assert.deepEqual(marks(s3Head(far)), [], 'the claimer after a compaction on its relay');
  // The slice names a later session of the chain, the working one is later still: one root on both sides.
  const both = checkPage();
  both.milestones[1].slices[1].implementers = [{ relayId: SELF, conversationId: 'c-fixer-2' }];
  both.activity[0].sessions = [{ ...working('c-fixer-2', 'c-fixer'), working: false }, working('c-fixer-3', 'c-fixer')];
  assert.equal(s3Model(both).verifying, false);
  // Without the root the same session reads as a checker: what the root is for.
  const blind = checkPage();
  blind.activity[0].sessions = [working('c-fixer-3')];
  assert.equal(s3Model(blind).verifying, true);
  // A checker that was compacted is a checker still.
  const checker = checkPage();
  checker.activity[0].sessions = [working('c-checker-2', 'c-checker')];
  assert.deepEqual(marks(s3Head(checker)), [['project-activity-spinner', 'img', tEn('project.mark.verifying'), '']]);
});

test('activity: a session the slice names that no activity row is maps to its chain root from the live entries, for the check and for the contributors', () => {
  const live = (session, root) => ({ session, root, relayId: SELF, here: true, role: 'implementer', model: null, state: 'stale', lastActivityAt: ago(9) });
  const working = (id, rootId) => ({ id, title: 'At work', sliceId: 'slc_s3', sliceKey: 's3', working: true, lastActivityAt: ago(1), ...(rootId ? { rootId } : {}) });
  // The slice names c-fixer-2 (no row), the working c-fixer-3 is of the same chain.
  const maker = checkPage();
  maker.milestones[1].slices[1].implementers = [{ relayId: SELF, conversationId: 'c-fixer-2' }];
  maker.milestones[1].slices[1].claimed = null;
  maker.milestones[1].slices[1].activity = [live('c-fixer-2', 'c-fixer')];
  maker.activity[0].sessions = [working('c-fixer-3', 'c-fixer')];
  assert.equal(s3Model(maker).verifying, false, 'the implementer after a compaction, by the slice\'s live entry');
  // The same root known from the milestone's live entries.
  maker.milestones[1].slices[1].activity = [];
  maker.milestones[1].activity = [live('c-fixer-2', 'c-fixer')];
  assert.equal(s3Model(maker).verifying, false, 'by the milestone\'s live entry');
  // A checker of another chain still verifies.
  maker.activity[0].sessions = [working('c-checker-2', 'c-checker')];
  assert.equal(s3Model(maker).verifying, true);
  // The claim names c-soil-2 (no row); the contributors name its root c-soil: the owner, hidden.
  const data = page();
  const s2 = data.milestones[1].slices[0];
  s2.links = [];
  s2.claimed = { ...s2.claimed, conversationId: 'c-soil-2' };
  s2.contributors = [CONTRIBUTORS[0]];
  s2.activity = [live('c-soil-2', 'c-soil')];
  data.activity[0].sessions = [];
  assert.deepEqual(pageModel(data, { now: NOW }).blocks.milestones.milestones[1].slices[0].contributors, []);
});

const CONTRIBUTORS = [
  { relayId: SELF, conversationId: 'c-soil', role: 'implement', local: true, here: true, title: HOSTILE, relayName: '' },
  { relayId: 'instance-lab', conversationId: 'c-far-away-0001', role: 'check', local: false, title: null, relayName: 'lab-relay' },
  { relayId: SELF, conversationId: 'c-gone-away-0002', role: 'helper', local: false, here: true, title: null, relayName: '' },
  { relayId: 'instance-shed', conversationId: null, role: 'implementer', local: false, title: null, relayName: 'shed-relay' },
  { relayId: 'instance-nameless', conversationId: 'c-nameless-0003', role: '', local: false, title: null, relayName: '' },
];

test('a slice lists its contributors in its fold: the role, then the session by its title here, by relay and short id elsewhere; names are text', () => {
  const data = page();
  data.milestones[1].slices[0].contributors = CONTRIBUTORS;
  data.milestones[1].slices[0].note = 'A note';
  data.milestones[1].slices[0].links = [];
  const model = pageModel(data, { now: NOW }).blocks.milestones.milestones[1].slices;
  assert.deepEqual(model[0].contributors, [
    { role: 'implement', text: HOSTILE, sessionId: 'c-soil' },
    { role: 'check', text: 'lab-relay · c-far-aw', sessionId: '' },
    { role: 'helper', text: 'this relay · c-gone-a', sessionId: '' },
    { role: 'implementer', text: 'shed-relay', sessionId: '' },
    { role: 'helper', text: 'another relay · c-namele', sessionId: '' },
  ]);
  assert.deepEqual(model[1].contributors, []);

  const root = render(data);
  const row = root.querySelector('[data-slice-id="slc_s2"]');
  const body = row.querySelector(':scope > .project-slice-body');
  // Last in the part that folds.
  assert.equal([...body.children].at(-1).className.split(' ')[0], 'project-slice-contributors');
  const box = body.querySelector('.project-slice-contributors');
  assert.equal(box.querySelector('.project-slice-contributors-title').textContent, tEn('project.contributors.title'));
  const lines = [...box.querySelectorAll('ul.project-slice-contributor-list > li.project-slice-contributor')];
  assert.deepEqual(lines.map((line) => [...line.children].map((node) => node.textContent)), model[0].contributors.map((who) => [who.role, who.text]));
  assert.deepEqual(lines.map((line) => line.children[0].className), Array(5).fill('project-slice-contributor-role'));
  // A session of this relay opens; one elsewhere is text.
  const open = lines[0].querySelector('button[data-page-action="open"]');
  assert.equal(open.dataset.sessionId, 'c-soil');
  assert.equal(open.textContent, HOSTILE);
  assert.equal(box.querySelectorAll('button').length, 1);
  assert.equal(box.querySelector('img'), null, 'a title is text');
  // A slice with contributors alone still folds; one without any has no list.
  const bare = page();
  bare.milestones[1].slices[0].contributors = CONTRIBUTORS.slice(1, 2);
  const only = render(bare).querySelector('[data-slice-id="slc_s2"]');
  assert.ok(only.classList.contains('has-fold'));
  assert.deepEqual([...only.querySelector(':scope > .project-slice-body').children].map((node) => node.className), ['project-slice-contributors']);
  assert.equal(render(page()).querySelector('.project-slice-contributors'), null);
});

test('a Contributors list that names only the owner session is hidden and gives no fold; with anyone else it shows, the owner in it', () => {
  // slc_s2 is claimed by c-soil (CONTRIBUTORS[0]).
  const OWNER = CONTRIBUTORS[0];
  const OTHER = CONTRIBUTORS[1];
  const rowOf = (contributors, edit = () => {}) => {
    const data = page();
    const s2 = data.milestones[1].slices[0];
    s2.links = [];
    if (contributors) s2.contributors = contributors;
    edit(s2, data);
    return { model: pageModel(data, { now: NOW }).blocks.milestones.milestones[1].slices[0], row: render(data).querySelector('[data-slice-id="slc_s2"]') };
  };
  const owner = rowOf([OWNER]);
  assert.deepEqual(owner.model.contributors, []);
  assert.equal(owner.row.querySelector('.project-slice-contributors'), null);
  assert.equal(owner.row.classList.contains('has-fold'), false, 'the owner alone gives the slice no fold');
  assert.equal(owner.row.querySelector(':scope > .project-slice-body'), null);
  // The owner after a compaction (the chain root) is the owner still.
  const compacted = rowOf([{ ...OWNER, conversationId: 'c-soil-root' }], (_s2, data) => {
    data.activity[0].sessions = [{ ...data.activity[0].sessions[0], rootId: 'c-soil-root' }];
  });
  assert.deepEqual(compacted.model.contributors, []);
  assert.equal(compacted.row.querySelector('.project-slice-contributors'), null);
  const both = rowOf([OWNER, OTHER]);
  assert.deepEqual(both.model.contributors.map((who) => who.role), ['implement', 'check']);
  assert.ok(both.row.classList.contains('has-fold'));
  assert.equal(both.row.querySelectorAll('.project-slice-contributors li.project-slice-contributor').length, 2);
  const other = rowOf([OTHER]);
  assert.deepEqual(other.model.contributors.map((who) => who.text), ['lab-relay · c-far-aw']);
  assert.ok(other.row.classList.contains('has-fold'));
  assert.equal(other.row.querySelectorAll('.project-slice-contributors li.project-slice-contributor').length, 1);
  // The same session id on another relay is not the owner.
  const elsewhere = rowOf([{ ...OWNER, relayId: 'instance-lab', local: false, here: undefined }]);
  assert.equal(elsewhere.model.contributors.length, 1);
  // No claim: the list shows as it is.
  const unclaimed = rowOf([OWNER], (s2) => { s2.claimed = null; });
  assert.equal(unclaimed.model.contributors.length, 1);
  assert.ok(unclaimed.row.querySelector('.project-slice-contributors'));
  // No contributors: no list, as before.
  const none = rowOf(null);
  assert.deepEqual(none.model.contributors, []);
  assert.equal(none.row.querySelector('.project-slice-contributors'), null);
});

test('the contributors\' look: a wrapping line per session, the role on a chip, a long name breaks instead of widening the page', () => {
  for (const rule of [
    '.project-slice-contributor { display: flex; flex-wrap: wrap;',
    '.project-slice-contributor-role { padding: 0 calc(6px * var(--ui-scale)); border: 1px solid var(--border); border-radius: 999px;',
    '.project-slice-contributor-who { min-width: 0; overflow-wrap: anywhere; }',
    '.project-slice-contributor-list { list-style: none; margin: 0; padding: 0;',
  ]) assert.ok(PROJECT_PAGE_CSS.includes(rule), rule);
});

test('a slice folds: folded by default in every state, its head the button that unfolds it, the rest in a hidden body', () => {
  const root = render(foldPage());
  for (const key of FOLDING) {
    const row = rowOf(root, key);
    const head = row.querySelector(':scope > .project-slice-head');
    assert.equal(head.tagName, 'BUTTON', key);
    assert.equal(head.type, 'button', key);
    assert.equal(head.dataset.sliceFold, `slc_${key}`, key);
    assert.equal(head.getAttribute('aria-expanded'), 'false', key);
    const body = row.querySelector(':scope > .project-slice-body');
    assert.equal(body.hidden, true, key);
    assert.equal(head.getAttribute('aria-controls'), body.id, key);
    assert.ok(row.classList.contains('has-fold'), key);
    // The order: head, the strip with its ⋮, owner line, then what folds.
    assert.deepEqual([...row.children].map((node) => node.classList[node.classList.contains('project-head-tools') ? 1 : 0]).filter((name) => name !== 'project-slice-owner'), ['project-slice-head', 'project-slice-tools', 'project-slice-body'], key);
  }
  // What folds: commit, check with Check again, warnings, note and links (Reopen is in the "…").
  const ok = rowOf(root, 's-ok').querySelector('.project-slice-body');
  assert.deepEqual([...ok.children].map((node) => node.className.split(' ')[0]), ['project-slice-commit', 'project-slice-check', 'project-slice-note']);
  assert.ok(rowOf(root, 's-pending').querySelector('.project-slice-body .project-slice-check [data-page-action="check-again"]'));
  assert.ok(rowOf(root, 's-ready').querySelector('.project-slice-body > [data-page-action="check-again"]'));
  assert.ok(rowOf(root, 's-planned').querySelector('.project-slice-body > .project-slice-warnings'));
  assert.ok(rowOf(root, 's-dropped').querySelector('.project-slice-body > .project-page-links'));
});

test('a slice with nothing to fold shows its head and owner line as before: no button, no body, no mark', () => {
  const row = rowOf(render(foldPage()), 's-plain');
  assert.equal(row.querySelector('.project-slice-head').tagName, 'DIV');
  assert.ok(row.querySelector(':scope > .project-slice-tools > [data-page-action="slice-menu"]'), 'its ⋮ still, in its strip');
  assert.equal(row.querySelector('.project-slice-body, [data-slice-fold], [aria-expanded], .project-slice-fold-warn'), null);
  assert.ok(!row.classList.contains('has-fold'));
  assert.equal(row.querySelector('.project-slice-waits').textContent, tEn('project.slice.waitsOnYou'));
  assert.equal(row.querySelector('.project-slice-owner [data-page-action="open"]').dataset.sessionId, 'c-soil');
});

test('folded, the head shows the activity mark, state, warning count, key, title and "waits on you"; the owner line and its Open stay outside the head, which holds nothing to click', () => {
  const root = render(foldPage());
  const head = rowOf(root, 's-progress').querySelector('.project-slice-head');
  assert.deepEqual([...head.children].map((node) => node.className), ['project-activity-slot', 'project-slice-chip', 'project-slice-warn', 'project-slice-key', 'project-slice-title']);
  assert.ok(head.querySelector('.project-activity-spinner[aria-label="Active now"]'));
  assert.equal(head.querySelector('.project-slice-warn').textContent, '⚠ 1');
  assert.equal(rowOf(root, 's-implemented').querySelector('.project-slice-head .project-slice-waits').textContent, tEn('project.slice.waitsOnYou'));
  for (const key of FOLDING) {
    const row = rowOf(root, key);
    assert.equal(row.querySelector('.project-slice-head').querySelector('a, button, input, select, textarea, details, summary, [tabindex], [href], [contenteditable]'), null, key);
  }
  const owner = rowOf(root, 's-ok').querySelector(':scope > .project-slice-owner');
  assert.equal(owner.textContent, 'Owner session: Soil');
  assert.equal(owner.querySelector('[data-page-action="open"]').closest('.project-slice-head, .project-slice-body'), null);
});

test('a folded slice whose commit check failed, or that waits on the owner, has a mark in its head; a pending or ok check has none; the mark hides once unfolded', () => {
  const root = render(foldPage());
  const mark = (key) => rowOf(root, key).querySelector('.project-slice-head .project-slice-fold-warn');
  assert.equal(mark('s-missing').getAttribute('aria-label'), 'Commit check: not found in the checkout');
  assert.equal(mark('s-missing').getAttribute('role'), 'img');
  assert.equal(mark('s-off').title, 'Commit check: not on the target branch · Waits on you');
  assert.equal(mark('s-implemented').getAttribute('aria-label'), tEn('project.slice.waitsOnYouFold'));
  for (const key of ['s-planned', 's-ready', 's-progress', 's-ok', 's-pending', 's-dropped']) assert.equal(mark(key), null, key);
  assert.match(PROJECT_PAGE_CSS, /button\.project-slice-head\[aria-expanded="true"\] \.project-slice-fold-warn \{ display: none; \}/);
});

test('a failed check whose warnings the owner all dismissed has no fold mark; one still raised keeps it, and "waits on you" stays', () => {
  const data = foldPage();
  const slices = data.milestones[0].slices;
  const at = (key) => slices.findIndex((item) => item.key === key);
  const seen = { kind: 'commit_check', commit: 'abc1234', mode: 'dismissed', note: 'checked by hand', at: ago(1), by: { kind: 'person' } };
  slices[at('s-missing')] = { ...slices[at('s-missing')], warnings: [], dismissedWarnings: [seen] };
  slices[at('s-off')] = { ...slices[at('s-off')], warnings: [], dismissedWarnings: [{ ...seen, mode: 'confirmed' }] };
  const raised = { kind: 'commit_drift', text: 'The commit left the target branch.' };
  slices.push({ ...slices[at('s-missing')], id: 'slc_s-both', key: 's-both', warnings: [raised], dismissedWarnings: [seen] });
  const root = render(data);
  const mark = (key) => rowOf(root, key).querySelector('.project-slice-head .project-slice-fold-warn');
  assert.equal(mark('s-missing'), null, 'dismissed: seen');
  assert.equal(mark('s-off').getAttribute('aria-label'), tEn('project.slice.waitsOnYouFold'));
  assert.equal(mark('s-both').getAttribute('aria-label'), 'Commit check: not found in the checkout', 'another kind still raised');
});

test('the slices named unfolded draw unfolded, the rest folded; the body ids are unique, stable and one to one with project and slice', () => {
  const root = render(foldPage(), { unfolded: new Set(['slc_s-ok', 'slc_s-plain', 'slc_unknown']) });
  for (const key of FOLDING) {
    const open = key === 's-ok';
    const row = rowOf(root, key);
    assert.equal(row.querySelector('.project-slice-head').getAttribute('aria-expanded'), String(open), key);
    assert.equal(row.querySelector('.project-slice-body').hidden, !open, key);
  }
  const ids = [...root.querySelectorAll('.project-slice-body')].map((node) => node.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual([...render(foldPage()).querySelectorAll('.project-slice-body')].map((node) => node.id), ids, 'the same on the next render');
  for (const id of ids) assert.match(id, /^[A-Za-z0-9_-]+$/);
  assert.notEqual(sliceBodyId('prj_a', 'slc_1'), sliceBodyId('prj_b', 'slc_1'));
  assert.notEqual(sliceBodyId('p', 'a.b'), sliceBodyId('p', 'a_2e_b'));
  assert.notEqual(sliceBodyId('p-', '-x'), sliceBodyId('p', '--x'));
  assert.match(sliceBodyId('p', '"><img src=x>'), /^[A-Za-z0-9_-]+$/);
});

test('the fold\'s look: the chevron turns, a focus ring, a hidden body takes no room and no focus', () => {
  assert.match(PROJECT_PAGE_CSS, /button\.project-slice-head\[aria-expanded="true"\]::before \{ transform: rotate\(90deg\); \}/); // platform-agnostic: a CSS selector, no path
  assert.match(PROJECT_PAGE_CSS, /button\.project-slice-head:focus-visible \{ outline: 2px solid var\(--accent\);/);
  assert.match(PROJECT_PAGE_CSS, /\.project-slice-body\[hidden\] \{ display: none; \}/);
  assert.match(PROJECT_PAGE_CSS, /button\.project-slice-head \{[^}]*cursor: pointer;/);
});

test('the slices unfolded by hand: kept per relay and project, folded again removes them, gone slices pruned, the least recent projects dropped past the limit', () => {
  const store = memoryStorage();
  assert.deepEqual([...readUnfoldedSlices(store, SELF, 'prj_walnut')], []);
  writeSliceUnfolded(store, SELF, 'prj_walnut', 'slc_a', true, 1000);
  writeSliceUnfolded(store, SELF, 'prj_walnut', 'slc_b', true, 1001);
  writeSliceUnfolded(store, SELF, 'prj_walnut', 'slc_a', true, 1002);
  assert.deepEqual([...readUnfoldedSlices(store, SELF, 'prj_walnut')], ['slc_b', 'slc_a']);
  assert.deepEqual([...readUnfoldedSlices(store, SELF, 'prj_other')], [], 'another project');
  assert.deepEqual([...readUnfoldedSlices(store, 'instance-lab', 'prj_walnut')], [], tEn('project.relay.another'));
  assert.deepEqual([...readUnfoldedSlices(store, '', 'prj_walnut')], [], 'no relay id is not this one');
  writeSliceUnfolded(store, SELF, 'prj_walnut', 'slc_b', false, 1003);
  assert.deepEqual([...readUnfoldedSlices(store, SELF, 'prj_walnut')], ['slc_a']);
  writeSliceUnfolded(store, SELF, 'prj_walnut', 'slc_a', false, 1004);
  assert.equal(store.getItem(`${SLICE_FOLDS_PREFIX}${SELF}.prj_walnut`), null, 'nothing unfolded: no entry');

  writeSliceUnfolded(store, SELF, 'prj_walnut', 'slc_a', true, 2000);
  writeSliceUnfolded(store, SELF, 'prj_walnut', 'slc_gone', true, 2001);
  pruneUnfoldedSlices(store, SELF, 'prj_walnut', ['slc_a', 'slc_c']);
  assert.deepEqual(JSON.parse(store.getItem(`${SLICE_FOLDS_PREFIX}${SELF}.prj_walnut`)), { open: ['slc_a'], at: 2001 }, 'pruned, its time kept');
  pruneUnfoldedSlices(store, SELF, 'prj_walnut', []);
  assert.equal(store.getItem(`${SLICE_FOLDS_PREFIX}${SELF}.prj_walnut`), null, 'all gone: no entry');

  writeSliceUnfolded(store, SELF, 'prj_walnut', 'slc_a', true, 3000);
  store.setItem('unrelated', 'x');
  writeLastSeen(store, SELF, 'prj_walnut', 7, 1);
  for (let i = 0; i < SLICE_FOLDS_MAX + 10; i += 1) writeSliceUnfolded(store, SELF, `prj_${i}`, 'slc_a', true, 4000 + i);
  const kept = [...store.map.keys()].filter((key) => key.startsWith(SLICE_FOLDS_PREFIX));
  assert.equal(kept.length, SLICE_FOLDS_MAX);
  assert.deepEqual([...readUnfoldedSlices(store, SELF, 'prj_walnut')], [], 'the least recent went first');
  assert.equal(store.getItem('unrelated'), 'x');
  assert.equal(readLastSeen(store, SELF, 'prj_walnut'), 7, 'the last visits are not counted');

  store.setItem(`${SLICE_FOLDS_PREFIX}${SELF}.prj_bad`, '{not json');
  assert.deepEqual([...readUnfoldedSlices(store, SELF, 'prj_bad')], []);
  store.setItem(`${SLICE_FOLDS_PREFIX}${SELF}.prj_odd`, JSON.stringify({ open: ['slc_a', 7, '', null, 'slc_a'] }));
  assert.deepEqual([...readUnfoldedSlices(store, SELF, 'prj_odd')], ['slc_a']);
});

test('the slices unfolded by hand: storage that throws keeps nothing and throws nothing', () => {
  const refuse = () => { throw new Error('quota'); };
  const broken = { get length() { return refuse(); }, key: refuse, getItem: refuse, setItem: refuse, removeItem: refuse };
  assert.deepEqual([...readUnfoldedSlices(broken, SELF, 'prj_walnut')], []);
  assert.doesNotThrow(() => writeSliceUnfolded(broken, SELF, 'prj_walnut', 'slc_a', true));
  assert.doesNotThrow(() => pruneUnfoldedSlices(broken, SELF, 'prj_walnut', ['slc_a']));
  assert.deepEqual([...readUnfoldedSlices(null, SELF, 'prj_walnut')], []);
});

// ─── Fold all in a milestone's head ─────────────────────────────────────────

const foldAllOf = (root, milestoneId) => root.querySelector(`[data-page-action="milestone-fold-all"][data-milestone-id="${milestoneId}"]`);
const foldAllState = (button) => [button.getAttribute('aria-expanded'), button.getAttribute('aria-label'), button.title];

test('Fold all: in the head\'s strip before the funnel, while the milestone shows a slice that folds; it names every body it folds, and says Unfold all while all are folded, Fold all while one is unfolded', () => {
  const root = render(foldPage());
  const button = foldAllOf(root, 'mil_f');
  assert.equal(button.type, 'button');
  assert.equal(button.closest('summary, details'), null, 'outside the summary');
  assert.deepEqual([...button.parentElement.children].map((node) => node.dataset.pageAction), ['milestone-fold-all', 'milestone-filter', 'milestone-menu']);
  assert.ok(button.closest('.project-milestone').classList.contains('has-three-tools'));
  assert.deepEqual(button.getAttribute('aria-controls').split(' '), FOLDING.map((key) => rowOf(root, key).querySelector('.project-slice-body').id), 'not the slice with nothing to fold');
  assert.deepEqual(foldAllState(button), ['false', 'Milestone Folds: unfold all slices', tEn('project.milestone.unfoldAll')]);
  const unfoldFace = button.querySelector('svg path').getAttribute('d');

  const one = foldAllOf(render(foldPage(), { unfolded: new Set(['slc_s-ok']) }), 'mil_f');
  assert.deepEqual(foldAllState(one), ['true', 'Milestone Folds: fold all slices', tEn('project.milestone.foldAll')]);
  assert.notEqual(one.querySelector('svg path').getAttribute('d'), unfoldFace, 'its face follows too');
  assert.equal(one.querySelector('svg').getAttribute('aria-hidden'), 'true');

  // The view's own setter, used after a click: the same words and face.
  setFoldAllButton(one, false);
  assert.deepEqual(foldAllState(one), foldAllState(button));
  assert.equal(one.querySelectorAll('svg').length, 1);
  assert.equal(one.querySelector('svg path').getAttribute('d'), unfoldFace);

  const plain = foldPage();
  plain.milestones[0].slices = plain.milestones[0].slices.filter((item) => item.key === 's-plain');
  assert.equal(foldAllOf(render(plain), 'mil_f'), null, 'nothing that folds, no Fold all');
  assert.ok(render(plain).querySelector('.project-milestone.has-two-tools'), 'the funnel and ⋮ as before');
  const empty = foldPage();
  empty.milestones[0].slices = [];
  assert.equal(foldAllOf(render(empty), 'mil_f'), null, 'no slices, no Fold all');
});

test('Fold all: on a read-only page too, folding being this browser\'s; on a phone a finger\'s size; three tools leave the head room for three', () => {
  const readOnly = render({ ...foldPage(), readOnly: true, readOnlyReason: 'archived' });
  assert.ok(foldAllOf(readOnly, 'mil_f'));
  assert.match(PROJECT_PAGE_CSS, /\.project-milestone\.has-three-tools \{ --milestone-tools: calc\(108px \* var\(--ui-scale\)\); \}/);
  const phone = PROJECT_PAGE_CSS.slice(PROJECT_PAGE_CSS.indexOf('@media (max-width: 680px)'), PROJECT_PAGE_CSS.indexOf('@media (max-width: 640px)'));
  assert.match(phone, /\.project-milestone\.has-three-tools \{ --milestone-tools: 130px; \}/);
  assert.match(PROJECT_PAGE_CSS, /\.project-milestone-fold-all:focus-visible/);
});

test('the slices unfolded or folded by Fold all: one write for them all, the others kept as they are; all folded leaves no entry', () => {
  const store = memoryStorage();
  const writes = [];
  const counted = {
    get length() { return store.length; },
    key: (i) => store.key(i),
    getItem: (key) => store.getItem(key),
    setItem: (key, value) => { writes.push(key); store.setItem(key, value); },
    removeItem: (key) => { writes.push(key); store.removeItem(key); },
  };
  const key = `${SLICE_FOLDS_PREFIX}${SELF}.prj_walnut`;
  writeSliceUnfolded(store, SELF, 'prj_walnut', 'slc_other', true, 1000);
  writeSlicesUnfolded(counted, SELF, 'prj_walnut', ['slc_a', 'slc_b', 'slc_c'], true, 2000);
  assert.deepEqual(writes, [key], 'one write');
  assert.deepEqual(JSON.parse(store.getItem(key)), { open: ['slc_other', 'slc_a', 'slc_b', 'slc_c'], at: 2000 });
  writes.length = 0;
  writeSlicesUnfolded(counted, SELF, 'prj_walnut', ['slc_a', 'slc_b', 'slc_c', 'slc_a'], true, 2001);
  assert.deepEqual([...readUnfoldedSlices(store, SELF, 'prj_walnut')], ['slc_other', 'slc_a', 'slc_b', 'slc_c'], 'no doubles');
  writes.length = 0;
  writeSlicesUnfolded(counted, SELF, 'prj_walnut', ['slc_a', 'slc_b', 'slc_c'], false, 3000);
  assert.deepEqual(writes, [key]);
  assert.deepEqual([...readUnfoldedSlices(store, SELF, 'prj_walnut')], ['slc_other'], 'another milestone\'s slice stays unfolded');
  writes.length = 0;
  writeSlicesUnfolded(counted, SELF, 'prj_walnut', ['slc_other'], false, 4000);
  assert.deepEqual(writes, [key]);
  assert.equal(store.getItem(key), null, 'all folded: no entry');
  writes.length = 0;
  writeSlicesUnfolded(counted, SELF, 'prj_walnut', [], true);
  writeSlicesUnfolded(counted, SELF, '', ['slc_a'], true);
  assert.deepEqual(writes, [], 'nothing to keep, nothing written');

  const refuse = () => { throw new Error('quota'); };
  const broken = { get length() { return refuse(); }, key: refuse, getItem: refuse, setItem: refuse, removeItem: refuse };
  assert.doesNotThrow(() => writeSlicesUnfolded(broken, SELF, 'prj_walnut', ['slc_a'], true));
  assert.doesNotThrow(() => writeSlicesUnfolded(null, SELF, 'prj_walnut', ['slc_a'], true));
});

test('the milestones opened or closed by hand: kept per relay and project, the last choice wins, gone milestones pruned, the least recent projects dropped past the limit', () => {
  const store = memoryStorage();
  const key = (projectId, relayId = SELF) => `${MILESTONE_FOLDS_PREFIX}${relayId}.${projectId}`;
  const kept = (projectId, relayId = SELF) => Object.fromEntries(readMilestoneFolds(store, relayId, projectId));
  assert.deepEqual(kept('prj_walnut'), {});
  writeMilestoneFold(store, SELF, 'prj_walnut', 'mil_1', false, 1000);
  writeMilestoneFold(store, SELF, 'prj_walnut', 'mil_2', true, 1001);
  assert.deepEqual(kept('prj_walnut'), { mil_1: false, mil_2: true });
  assert.deepEqual(JSON.parse(store.getItem(key('prj_walnut'))), { open: ['mil_2'], closed: ['mil_1'], at: 1001 });
  writeMilestoneFold(store, SELF, 'prj_walnut', 'mil_1', true, 1002);
  writeMilestoneFold(store, SELF, 'prj_walnut', 'mil_2', false, 1003);
  assert.deepEqual(kept('prj_walnut'), { mil_1: true, mil_2: false }, 'the last choice wins');
  assert.deepEqual(kept('prj_other'), {}, 'another project');
  assert.deepEqual(kept('prj_walnut', 'instance-lab'), {}, tEn('project.relay.another'));
  assert.deepEqual(Object.fromEntries(readMilestoneFolds(store, '', 'prj_walnut')), {}, 'no relay id is not this one');
  assert.deepEqual([...readUnfoldedSlices(store, SELF, 'prj_walnut')], [], 'apart from the slices');

  writeMilestoneFold(store, SELF, 'prj_walnut', 'mil_gone', true, 2000);
  pruneMilestoneFolds(store, SELF, 'prj_walnut', ['mil_1', 'mil_2', 'mil_3']);
  assert.deepEqual(JSON.parse(store.getItem(key('prj_walnut'))), { open: ['mil_1'], closed: ['mil_2'], at: 2000 }, 'pruned, its time kept');
  pruneMilestoneFolds(store, SELF, 'prj_walnut', []);
  assert.equal(store.getItem(key('prj_walnut')), null, 'all gone: no entry');

  writeMilestoneFold(store, SELF, 'prj_walnut', 'mil_1', false, 3000);
  writeSliceUnfolded(store, SELF, 'prj_walnut', 'slc_a', true, 1);
  store.setItem('unrelated', 'x');
  for (let i = 0; i < MILESTONE_FOLDS_MAX + 10; i += 1) writeMilestoneFold(store, SELF, `prj_${i}`, 'mil_1', true, 4000 + i);
  assert.equal([...store.map.keys()].filter((name) => name.startsWith(MILESTONE_FOLDS_PREFIX)).length, MILESTONE_FOLDS_MAX);
  assert.deepEqual(kept('prj_walnut'), {}, 'the least recent went first');
  assert.equal(store.getItem('unrelated'), 'x');
  assert.deepEqual([...readUnfoldedSlices(store, SELF, 'prj_walnut')], ['slc_a'], 'the slices are not counted');

  store.setItem(key('prj_bad'), '{not json');
  assert.deepEqual(kept('prj_bad'), {});
  store.setItem(key('prj_list'), '["mil_1"]');
  assert.deepEqual(kept('prj_list'), {});
  store.setItem(key('prj_odd'), JSON.stringify({ open: ['mil_1', 7, '', null, 'mil_1'], closed: ['mil_1', 'mil_2', {}], at: 'x' }));
  assert.deepEqual(kept('prj_odd'), { mil_1: true, mil_2: false }, 'odd ids dropped; in both lists counts as open');
  writeMilestoneFold(store, SELF, 'prj_bad', 'mil_1', false, 5000);
  assert.deepEqual(kept('prj_bad'), { mil_1: false }, 'broken data is written over');
});

test('the milestones opened or closed by hand: storage that throws keeps nothing and throws nothing', () => {
  const refuse = () => { throw new Error('quota'); };
  const broken = { get length() { return refuse(); }, key: refuse, getItem: refuse, setItem: refuse, removeItem: refuse };
  assert.deepEqual([...readMilestoneFolds(broken, SELF, 'prj_walnut')], []);
  assert.doesNotThrow(() => writeMilestoneFold(broken, SELF, 'prj_walnut', 'mil_1', true));
  assert.doesNotThrow(() => pruneMilestoneFolds(broken, SELF, 'prj_walnut', ['mil_1']));
  assert.deepEqual([...readMilestoneFolds(null, SELF, 'prj_walnut')], []);
  assert.doesNotThrow(() => writeMilestoneFold(null, SELF, 'prj_walnut', 'mil_1', true));
});

// ─── The page funnel ─────────────────────────────────────────────────────────

// Roots closed, Beds open and current, Paths open with every slice verified, Old closed with no slices.
function finishedPage() {
  const base = page();
  return {
    ...base,
    milestones: [
      ...base.milestones,
      { id: 'mil_3', key: 'm3', title: 'Paths', state: 'open', progress: { verified: 1, total: 1, dropped: 0, label: '1 of 1 verified' }, slices: [
        slice('s4', { state: 'verified', verified: { commit: 'def5678', note: '', check: { result: 'ok' } } }),
      ] },
      { id: 'mil_4', key: 'm4', title: 'Old', state: 'closed', progress: { verified: 0, total: 0, dropped: 0, label: '0 of 0 verified' }, slices: [] },
    ],
  };
}
const shownMilestones = (root) => [...root.querySelectorAll('.project-milestone-fold')].map((fold) => fold.dataset.milestoneId);
const shownSlices = (root) => [...root.querySelectorAll('.project-slice[data-slice-id]')].map((row) => row.dataset.sliceId);
const funnelOf = (root) => root.querySelector('.project-page-toolbar [data-page-action="page-filter"]');
const optionsOf = (filter) => filter.options.map((option) => [option.value, option.count, option.checked]);

test('page funnel: All shows every milestone; Unfinished leaves out the closed ones (an open one with every slice verified stays); Finished keeps only the closed ones; each choice counts its milestones', () => {
  const all = renderProjectPage(doc, finishedPage(), { now: NOW });
  assert.deepEqual(shownMilestones(all), ['mil_1', 'mil_2', 'mil_3', 'mil_4']);
  assert.deepEqual(PAGE_FILTER_MODES, ['all', 'unfinished', 'finished']);

  const unfinished = renderProjectPage(doc, finishedPage(), { now: NOW, filterMode: 'unfinished' });
  assert.deepEqual(shownMilestones(unfinished), ['mil_2', 'mil_3'], 'Paths stays: open, though all its slices are verified');
  const finished = renderProjectPage(doc, finishedPage(), { now: NOW, filterMode: 'finished' });
  assert.deepEqual(shownMilestones(finished), ['mil_1', 'mil_4']);

  assert.deepEqual(optionsOf(finishedFilter(finishedPage().milestones)), [['all', 4, true], ['unfinished', 2, false], ['finished', 2, false]]);
  const chosen = finishedFilter(finishedPage().milestones, { mode: 'finished' });
  assert.deepEqual(optionsOf(chosen), [['all', 4, false], ['unfinished', 2, false], ['finished', 2, true]]);
  assert.deepEqual(chosen.options.map((option) => [option.label, option.hint || '']), [[tEn('project.filter.all'), ''], [tEn('project.filter.unfinished'), tEn('project.filter.unfinishedHint')], [tEn('project.filter.finished'), 'closed']]);
  assert.deepEqual([...chosen.hidden], ['mil_2', 'mil_3']);
  assert.equal(finishedFilter(finishedPage().milestones, { mode: 'nonsense' }).mode, 'all', 'an unknown choice shows everything');

  // View only: the project's and the milestones' figures are the same.
  const allModel = pageModel(finishedPage(), { now: NOW });
  const onModel = pageModel(finishedPage(), { now: NOW, filterMode: 'unfinished' });
  assert.deepEqual(onModel.progress, allModel.progress);
  assert.deepEqual(onModel.blocks.milestones.milestones.map((m) => [m.id, m.progress, m.hidden]),
    allModel.blocks.milestones.milestones.map((m) => [m.id, m.progress, m.id === 'mil_1' || m.id === 'mil_4']));
  assert.equal(unfinished.querySelector('.project-page-head .project-progress-label').textContent, all.querySelector('.project-page-head .project-progress-label').textContent);
});

test('page funnel: a milestone shown anyway (a slice in it was asked for) stays and is not counted; a parked one is unfinished', () => {
  const filter = finishedFilter(finishedPage().milestones, { mode: 'unfinished', shownAnyway: ['mil_1'] });
  assert.deepEqual([...filter.hidden], ['mil_4']);
  assert.equal(filter.count, 1);
  const root = renderProjectPage(doc, finishedPage(), { now: NOW, filterMode: 'unfinished', shownAnyway: new Set(['mil_1']) });
  assert.deepEqual(shownMilestones(root), ['mil_1', 'mil_2', 'mil_3']);
  assert.equal(funnelOf(root).querySelector('.project-funnel-count').textContent, '1');
  const inFinished = finishedFilter(finishedPage().milestones, { mode: 'finished', shownAnyway: ['mil_2'] });
  assert.deepEqual([...inFinished.hidden], ['mil_3'], 'an open milestone asked for shows under Finished too');

  const parked = { ...finishedPage() };
  parked.milestones = parked.milestones.map((m) => (m.id === 'mil_3' ? { ...m, state: 'parked' } : m));
  assert.deepEqual(shownMilestones(renderProjectPage(doc, parked, { now: NOW, filterMode: 'unfinished' })), ['mil_2', 'mil_3']);
  assert.deepEqual(shownMilestones(renderProjectPage(doc, parked, { now: NOW, filterMode: 'finished' })), ['mil_1', 'mil_4']);
  assert.deepEqual([...finishedFilter(parked.milestones).hidden], [], 'All hides nothing');
  assert.equal(modeHides('unfinished', 'parked'), false);
  assert.equal(modeHides('finished', 'parked'), true);
  assert.equal(modeHides('all', 'closed'), false);
});

test('page search: milestone titles and keys, slice keys, titles and owner sessions, in any case; a milestone found by a slice shows only the slices found, one found by its title all of them', () => {
  const found = pageSearch(finishedPage().milestones, 'ROOTS');
  assert.deepEqual([...found].map(([id, hit]) => [id, hit.self, [...hit.slices]]), [['mil_1', true, []], ['mil_2', false, []], ['mil_3', false, []], ['mil_4', false, []]]);
  assert.deepEqual([...pageSearch(finishedPage().milestones, 'm3').get('mil_3').slices], [], 'a milestone key');
  assert.equal(pageSearch(finishedPage().milestones, 'm3').get('mil_3').self, true);
  assert.deepEqual([...pageSearch(finishedPage().milestones, 'lab-relay').get('mil_2').slices], ['slc_s3'], 'a paired relay\'s owner');
  assert.deepEqual([...pageSearch(finishedPage().milestones, 'onerror').get('mil_2').slices], ['slc_s2'], 'a local owner session\'s title');
  assert.equal(pageSearch(finishedPage().milestones, '   '), null, 'no query, no search');

  const bySlice = renderProjectPage(doc, finishedPage(), { now: NOW, search: 'slice s2' });
  assert.deepEqual(shownMilestones(bySlice), ['mil_2']);
  assert.deepEqual(shownSlices(bySlice), ['slc_s2'], 'the slice that does not match is left out');
  const byKey = renderProjectPage(doc, finishedPage(), { now: NOW, search: 's4' });
  assert.deepEqual([shownMilestones(byKey), shownSlices(byKey)], [['mil_3'], ['slc_s4']]);
  const byTitle = renderProjectPage(doc, finishedPage(), { now: NOW, search: 'beds' });
  assert.deepEqual([shownMilestones(byTitle), shownSlices(byTitle)], [['mil_2'], ['slc_s2', 'slc_s3']]);

  const none = renderProjectPage(doc, finishedPage(), { now: NOW, search: 'zzz' });
  assert.deepEqual(shownMilestones(none), []);
  assert.equal(none.querySelector('.project-page-milestones .project-page-empty').textContent, tEn('project.milestones.noMatch'));

  // With the funnel's choice: both apply.
  const both = renderProjectPage(doc, finishedPage(), { now: NOW, search: 'slice', filterMode: 'unfinished' });
  assert.deepEqual(shownMilestones(both), ['mil_2', 'mil_3']);
  // Only the milestone list: the other blocks are the same.
  const model = pageModel(finishedPage(), { now: NOW, search: 'zzz' });
  assert.deepEqual(model.blocks.waiting, pageModel(finishedPage(), { now: NOW }).blocks.waiting);
  assert.deepEqual(model.blocks.running, pageModel(finishedPage(), { now: NOW }).blocks.running);
});

test('page search: whether it leaves a slice out, by the slice\'s id or key', () => {
  assert.equal(searchHidesSlice(finishedPage(), 'slice s2', 'slc_s3'), true);
  assert.equal(searchHidesSlice(finishedPage(), 'slice s2', 's2'), false);
  assert.equal(searchHidesSlice(finishedPage(), 'beds', 's3'), false, 'its milestone\'s title holds it');
  assert.equal(searchHidesSlice(finishedPage(), '', 's3'), false, 'no search');
  assert.equal(searchHidesSlice(finishedPage(), 'beds', 'slc_nope'), false, 'not on the page');
});

test('the pinned bar: ← Projects on the left; Add milestone, the funnel, 📈 and 🔄 on the right, the last three square icon buttons with their names; nothing of the filter in the head; only ← Projects while the page loads', () => {
  const root = renderProjectPage(doc, finishedPage(), { now: NOW });
  const bar = root.querySelector(':scope > .project-page-toolbar');
  assert.deepEqual([...bar.children].map((node) => node.className), ['project-page-back', 'project-page-toolbar-actions']);
  const buttons = [...bar.querySelectorAll('.project-page-toolbar-actions > button')];
  assert.deepEqual(buttons.map((node) => [node.dataset.pageAction, node.getAttribute('aria-label'), node.type]), [['add-milestone', tEn('project.milestoneDialog.addTitle'), 'button'], ['page-filter', tEn('project.filter.button') + HINT, 'button'], ['usage', tEn('projects.usage.button'), 'button'], ['refresh', tEn('common.action.refresh'), 'button']]);
  const [add, ...icons] = buttons;
  assert.ok(icons.every((node) => node.classList.contains('project-page-icon')));
  assert.equal(icons[1].textContent, '📈');
  assert.equal(icons[2].textContent, '🔄');
  assert.equal(icons[2].title, tEn('common.action.refresh'));
  // A + and its words; the + is not read out, the words are its name.
  assert.equal(add.textContent, '+Add milestone');
  assert.equal(add.querySelector('.project-page-add-icon').getAttribute('aria-hidden'), 'true');
  assert.equal(add.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(root.querySelector('.project-page-milestones [data-page-action="add-milestone"]'), null, 'not under the list');
  // On a phone the + alone, the bar's 44 px applies to it.
  const phone = PROJECT_PAGE_CSS.slice(PROJECT_PAGE_CSS.indexOf('@media (max-width: 680px)'));
  assert.match(phone, /\.project-page-add-text \{ display: none; \}/);
  assert.match(phone, /\.project-page-toolbar button, \.project-reopen-actions button \{ min-height: 44px; min-width: 44px; \}/);
  // Read-only: none.
  const shut = renderProjectPage(doc, { ...finishedPage(), readOnly: true, readOnlyReason: 'archived' }, { now: NOW });
  assert.equal(shut.querySelector('[data-page-action="add-milestone"]'), null);
  const funnel = funnelOf(root);
  assert.equal(funnel.querySelector('svg').getAttribute('aria-hidden'), 'true', 'a drawn funnel, no emoji');
  assert.deepEqual([funnel.getAttribute('aria-haspopup'), funnel.getAttribute('aria-expanded'), funnel.getAttribute('aria-controls')], ['dialog', 'false', PAGE_FILTER_POPOVER_ID]);
  assert.equal(funnel.title, 'Filter: All' + HINT);
  assert.equal(funnel.classList.contains('is-filtered'), false);
  assert.equal(funnel.querySelector('.project-funnel-count'), null);
  assert.equal(root.querySelector('.project-page-head button'), null, 'no Hide finished in the head');
  assert.equal(funnelOf(renderProjectPage(doc, finishedPage(), { now: NOW, filterOpen: true })).getAttribute('aria-expanded'), 'true');

  const loading = renderProjectPage(doc, null, { now: NOW });
  assert.deepEqual([...loading.querySelectorAll('.project-page-toolbar button')].map((node) => node.dataset.pageAction), ['back']);
});

test('the ⚙ sits between the funnel and 🔄 when the project has settings here; the move shows under the head; a dot on the ⚙ while it moves', () => {
  const status = doc.createElement('section');
  status.className = 'project-move-status';
  const calls = [];
  const settings = (d, p) => { calls.push(p); return { gear: { moving: false }, status: null }; };
  const root = renderProjectPage(doc, finishedPage(), { now: NOW, settings });
  assert.equal(calls.length, 1);
  const icons = [...root.querySelectorAll('.project-page-toolbar-actions > button.project-page-icon')];
  assert.deepEqual(icons.map((node) => node.dataset.pageAction), ['page-filter', 'settings', 'usage', 'refresh']);
  const gear = icons[1];
  assert.deepEqual([gear.getAttribute('aria-label'), gear.getAttribute('aria-haspopup'), gear.type], [tEn('project.toolbar.settings'), 'dialog', 'button']);
  assert.ok(gear.classList.contains('project-page-icon'));
  assert.equal(gear.querySelector('.project-page-gear-dot'), null);
  assert.equal(root.querySelector('.project-move-status'), null);

  const moving = renderProjectPage(doc, finishedPage(), { now: NOW, settings: () => ({ gear: { moving: true }, status }) });
  const dotted = moving.querySelector('[data-page-action="settings"]');
  assert.ok(dotted.querySelector('.project-page-gear-dot'));
  assert.ok(dotted.classList.contains('is-moving'));
  assert.match(dotted.title, /moving/);
  assert.equal(dotted.getAttribute('aria-label'), 'Project settings (the project is moving)');
  assert.equal(moving.querySelector('.project-page-head').nextElementSibling, status, 'the move right under the head');

  const none = renderProjectPage(doc, finishedPage(), { now: NOW, settings: () => null });
  assert.equal(none.querySelector('[data-page-action="settings"]'), null, 'no gear without settings');
  assert.match(PROJECT_PAGE_CSS, /\.project-page-gear-dot \{[^}]*background: var\(--warn\)/);
});
test('the funnel lights up while the list is filtered, with how many milestones it leaves out; its name and title say so', () => {
  const unfinished = funnelOf(renderProjectPage(doc, finishedPage(), { now: NOW, filterMode: 'unfinished' }));
  assert.equal(unfinished.classList.contains('is-filtered'), true);
  assert.equal(unfinished.querySelector('.project-funnel-count').textContent, '2');
  assert.equal(unfinished.getAttribute('aria-label'), 'Filter (filtered)' + HINT);
  assert.equal(unfinished.title, 'Filter: Unfinished · 2 milestones hidden' + HINT);

  const searched = funnelOf(renderProjectPage(doc, finishedPage(), { now: NOW, search: 'slice s2' }));
  assert.equal(searched.classList.contains('is-filtered'), true);
  assert.equal(searched.querySelector('.project-funnel-count').textContent, '3');
  assert.equal(searched.title, 'Filter: All · search “slice s2” · 3 milestones and 1 slice hidden' + HINT);

  // Filtered with nothing left out: lit, no count.
  const open = page();
  open.milestones = open.milestones.filter((m) => m.state !== 'closed');
  const none = funnelOf(renderProjectPage(doc, open, { now: NOW, filterMode: 'unfinished' }));
  assert.equal(none.classList.contains('is-filtered'), true);
  assert.equal(none.querySelector('.project-funnel-count'), null);
});

test('page funnel: every milestone left out says why', () => {
  const closed = page();
  closed.milestones = closed.milestones.filter((m) => m.state === 'closed');
  const all = renderProjectPage(doc, closed, { now: NOW, filterMode: 'unfinished' });
  assert.deepEqual(shownMilestones(all), []);
  assert.equal(all.querySelector('.project-page-milestones .project-page-empty').textContent, tEn('project.milestones.allFinishedHidden'));
  const open = page();
  open.milestones = open.milestones.filter((m) => m.state !== 'closed');
  assert.equal(pageModel(open, { now: NOW, filterMode: 'finished' }).blocks.milestones.emptyText, tEn('project.milestones.noneFinished'));
  assert.equal(pageModel(closed, { now: NOW }).blocks.milestones.emptyText, '');
});

test('a filter popover: a search field on top, then the choices with their counts; updated in place; checkboxes and action buttons for a milestone\'s', () => {
  const options = finishedFilter(finishedPage().milestones, { mode: 'unfinished' }).options;
  const node = filterPopoverNode(doc, { id: 'pop-1', label: tEn('project.filter.milestonesLabel'), searchLabel: 'Search', placeholder: 'Key', search: '<b>s2</b>', name: 'mode', legend: tEn('project.filter.milestonesLegend'), options });
  assert.deepEqual([node.id, node.getAttribute('role'), node.getAttribute('aria-label')], ['pop-1', 'dialog', tEn('project.filter.milestonesLabel')]);
  const field = node.firstElementChild;
  assert.deepEqual([field.tagName, field.type, field.value, field.getAttribute('aria-label'), field.placeholder], ['INPUT', 'search', '<b>s2</b>', 'Search', 'Key']);
  assert.equal(node.querySelector('legend').textContent, tEn('project.filter.milestonesLegend'));
  const radios = () => [...node.querySelectorAll('.project-filter-option > input')].map((input) => [input.type, input.name, input.value, input.checked]);
  assert.deepEqual(radios(), [['radio', 'mode', 'all', false], ['radio', 'mode', 'unfinished', true], ['radio', 'mode', 'finished', false]]);
  const counts = () => [...node.querySelectorAll('.project-filter-option-count')].map((count) => count.textContent);
  assert.deepEqual(counts(), ['4', '2', '2']);

  const before = node.querySelectorAll('.project-filter-option > input')[0];
  updateFilterPopover(node, [{ value: 'all', count: 5, checked: true }, { value: 'unfinished', count: 3, checked: false }]);
  assert.deepEqual(radios().map((row) => row[3]), [true, false, false]);
  assert.deepEqual(counts(), ['5', '3', '2']);
  assert.equal(node.querySelectorAll('.project-filter-option > input')[0], before, 'in place');

  const boxes = filterPopoverNode(doc, { id: 'pop-2', label: 'Filter slices', searchLabel: tEn('project.filter.searchSlices'), type: 'checkbox', name: 'state', options: [{ value: 'ready', label: tEn('project.state.ready'), count: 1, checked: true }], actions: [{ id: 'all', label: 'All' }, { id: 'none', label: tEn('project.filter.none') }] });
  assert.equal(boxes.querySelector('.project-filter-option > input').type, 'checkbox');
  assert.deepEqual([...boxes.querySelectorAll('.project-filter-actions > button')].map((button) => [button.dataset.filterAction, button.textContent, button.type]), [['all', 'All', 'button'], ['none', tEn('project.filter.none'), 'button']]);
});

test('the funnel and its popover: lit with the accent, square in the bar, a finger\'s size on a phone, its field big enough not to zoom', () => {
  assert.match(PROJECT_PAGE_CSS, /\.project-funnel\.is-filtered \{ border-color: var\(--accent\);/);
  assert.match(PROJECT_PAGE_CSS, /\.project-page-toolbar \.project-page-icon \{[^}]*width: calc\(32px \* var\(--ui-scale\)\); height: calc\(32px \* var\(--ui-scale\)\);/);
  assert.match(PROJECT_PAGE_CSS, /\.project-filter-popover \{[^}]*position: fixed;/);
  const phone = PROJECT_PAGE_CSS.slice(PROJECT_PAGE_CSS.indexOf('@media (max-width: 680px)'), PROJECT_PAGE_CSS.indexOf('@media (max-width: 640px)'));
  assert.match(phone, /\.project-page-toolbar button, \.project-reopen-actions button \{ min-height: 44px; min-width: 44px; \}/);
  assert.match(phone, /\.project-filter-search \{ min-height: 44px; font-size: 16px; \}/);
  assert.match(phone, /\.project-filter-option, \.project-filter-action \{ min-height: 44px; \}/);
  assert.doesNotMatch(PROJECT_PAGE_CSS, /hide-finished/);
});

test('page funnel: the slice asked for finds its milestone by id or key', () => {
  assert.equal(milestoneOfSlice(finishedPage(), 'slc_s1'), 'mil_1');
  assert.equal(milestoneOfSlice(finishedPage(), 's4'), 'mil_3');
  assert.equal(milestoneOfSlice(finishedPage(), 'slc_nope'), '');
  assert.equal(milestoneOfSlice(finishedPage(), ''), '');
  assert.equal(milestoneOfSlice(null, 'slc_s1'), '');
});

test('page funnel: the choice is All by default, kept per relay and project, All drops the entry, a Hide finished that was on reads as Unfinished, the least recent projects dropped past the limit', () => {
  const store = memoryStorage();
  const key = (projectId, relayId = SELF) => `${HIDE_FINISHED_PREFIX}${relayId}.${projectId}`;
  assert.equal(readFilterMode(store, SELF, 'prj_walnut'), 'all', 'All by default');
  writeFilterMode(store, SELF, 'prj_walnut', 'finished', 1000);
  assert.equal(readFilterMode(store, SELF, 'prj_walnut'), 'finished');
  assert.deepEqual(JSON.parse(store.getItem(key('prj_walnut'))), { mode: 'finished', at: 1000 });
  assert.equal(readFilterMode(store, SELF, 'prj_other'), 'all', 'another project');
  assert.equal(readFilterMode(store, 'instance-lab', 'prj_walnut'), 'all', tEn('project.relay.another'));
  assert.equal(readFilterMode(store, '', 'prj_walnut'), 'all', 'no relay id is not this one');
  assert.deepEqual([...readMilestoneFolds(store, SELF, 'prj_walnut')], [], 'apart from the folds');
  writeFilterMode(store, SELF, 'prj_walnut', 'all', 1001);
  assert.equal(store.getItem(key('prj_walnut')), null, 'All: no entry');
  writeFilterMode(store, SELF, 'prj_walnut', 'sideways', 1002);
  assert.equal(store.getItem(key('prj_walnut')), null, 'an unknown choice: no entry');

  store.setItem(key('prj_old'), JSON.stringify({ on: true, at: 5 }));
  assert.equal(readFilterMode(store, SELF, 'prj_old'), 'unfinished', 'the old Hide finished, on');

  writeFilterMode(store, SELF, 'prj_walnut', 'unfinished', 2000);
  writeMilestoneFold(store, SELF, 'prj_walnut', 'mil_1', true, 1);
  for (let i = 0; i < HIDE_FINISHED_MAX + 10; i += 1) writeFilterMode(store, SELF, `prj_${i}`, 'unfinished', 3000 + i);
  assert.equal([...store.map.keys()].filter((name) => name.startsWith(HIDE_FINISHED_PREFIX)).length, HIDE_FINISHED_MAX);
  assert.equal(readFilterMode(store, SELF, 'prj_walnut'), 'all', 'the least recent went first');
  assert.deepEqual(Object.fromEntries(readMilestoneFolds(store, SELF, 'prj_walnut')), { mil_1: true }, 'the folds are not counted');

  store.setItem(key('prj_bad'), '{not json');
  assert.equal(readFilterMode(store, SELF, 'prj_bad'), 'all');
  store.setItem(key('prj_odd'), JSON.stringify({ on: 'yes' }));
  assert.equal(readFilterMode(store, SELF, 'prj_odd'), 'all', 'only true was on');
  store.setItem(key('prj_odd'), JSON.stringify({ mode: 'sideways' }));
  assert.equal(readFilterMode(store, SELF, 'prj_odd'), 'all');
});

test('page funnel: storage that throws keeps nothing and throws nothing; a key\'s choice moves to the id', () => {
  const refuse = () => { throw new Error('quota'); };
  const broken = { get length() { return refuse(); }, key: refuse, getItem: refuse, setItem: refuse, removeItem: refuse };
  assert.equal(readFilterMode(broken, SELF, 'prj_walnut'), 'all');
  assert.doesNotThrow(() => writeFilterMode(broken, SELF, 'prj_walnut', 'unfinished'));
  assert.equal(readFilterMode(null, SELF, 'prj_walnut'), 'all');
  assert.doesNotThrow(() => writeFilterMode(null, SELF, 'prj_walnut', 'unfinished'));

  const store = memoryStorage();
  store.setItem(`${HIDE_FINISHED_PREFIX}${SELF}.walnut`, JSON.stringify({ on: true, at: 1000 }));
  moveProjectEntries(store, SELF, 'walnut', 'prj_walnut');
  assert.equal(readFilterMode(store, SELF, 'prj_walnut'), 'unfinished', 'an old entry moves as Unfinished');
  assert.equal(readFilterMode(store, SELF, 'walnut'), 'all', 'the key entry is gone');
  assert.deepEqual(JSON.parse(store.getItem(`${HIDE_FINISHED_PREFIX}${SELF}.prj_walnut`)), { mode: 'unfinished', at: 1000 });
  writeFilterMode(store, SELF, 'walnut', 'finished', 500);
  moveProjectEntries(store, SELF, 'walnut', 'prj_walnut');
  assert.deepEqual(JSON.parse(store.getItem(`${HIDE_FINISHED_PREFIX}${SELF}.prj_walnut`)), { mode: 'unfinished', at: 1000 }, 'the id\'s own entry stays as it was');
});

test('page funnel: the Releases choice is All by default, kept beside the milestones\' in the one entry; All and All drop it; it moves to the id with them', () => {
  const store = memoryStorage();
  const key = (projectId) => `${HIDE_FINISHED_PREFIX}${SELF}.${projectId}`;
  assert.equal(readReleaseFilter(store, SELF, 'prj_walnut'), 'all', 'All by default');
  writeReleaseFilter(store, SELF, 'prj_walnut', 'open', 1000);
  assert.equal(readReleaseFilter(store, SELF, 'prj_walnut'), 'open');
  assert.equal(readFilterMode(store, SELF, 'prj_walnut'), 'all', 'the milestones stay All');
  assert.deepEqual(JSON.parse(store.getItem(key('prj_walnut'))), { mode: 'all', releases: 'open', at: 1000 });
  assert.equal(readReleaseFilter(store, SELF, 'prj_other'), 'all', 'another project');
  assert.equal(readReleaseFilter(store, 'instance-lab', 'prj_walnut'), 'all', tEn('project.relay.another'));
  writeFilterMode(store, SELF, 'prj_walnut', 'finished', 1001);
  assert.deepEqual(JSON.parse(store.getItem(key('prj_walnut'))), { mode: 'finished', releases: 'open', at: 1001 }, 'the milestones\' choice keeps the Releases\'');
  writeReleaseFilter(store, SELF, 'prj_walnut', 'released', 1002);
  assert.deepEqual(JSON.parse(store.getItem(key('prj_walnut'))), { mode: 'finished', releases: 'released', at: 1002 }, 'and the other way round');
  writeReleaseFilter(store, SELF, 'prj_walnut', 'sideways', 1003);
  assert.deepEqual(JSON.parse(store.getItem(key('prj_walnut'))), { mode: 'finished', at: 1003 }, 'an unknown choice is All: not kept');
  writeFilterMode(store, SELF, 'prj_walnut', 'all', 1004);
  assert.equal(store.getItem(key('prj_walnut')), null, 'All and All: no entry');

  store.setItem(key('prj_odd'), JSON.stringify({ releases: 'sideways', at: 5 }));
  assert.equal(readReleaseFilter(store, SELF, 'prj_odd'), 'all');
  store.setItem(key('prj_old'), JSON.stringify({ on: true, at: 5 }));
  assert.equal(readReleaseFilter(store, SELF, 'prj_old'), 'all', 'the old Hide finished had no Releases');

  const refuse = () => { throw new Error('quota'); };
  const broken = { get length() { return refuse(); }, key: refuse, getItem: refuse, setItem: refuse, removeItem: refuse };
  assert.equal(readReleaseFilter(broken, SELF, 'prj_walnut'), 'all');
  assert.doesNotThrow(() => writeReleaseFilter(broken, SELF, 'prj_walnut', 'open'));
  assert.equal(readReleaseFilter(null, SELF, 'prj_walnut'), 'all');

  writeReleaseFilter(store, SELF, 'walnut', 'released', 700);
  moveProjectEntries(store, SELF, 'walnut', 'prj_walnut');
  assert.deepEqual(JSON.parse(store.getItem(key('prj_walnut'))), { mode: 'all', releases: 'released', at: 700 }, 'the key\'s choice moves to the id');
  assert.equal(store.getItem(key('walnut')), null);
});

// ─── A page opened by the project's key ─────────────────────────────────────

const entryOf = (store, prefix, projectId, relayId = SELF) => JSON.parse(store.getItem(`${prefix}${relayId}.${projectId}`));

test('a page opened by its key: what was kept under the key moves to the id when the id has nothing, and the key entries go', () => {
  const store = memoryStorage();
  writeMilestoneFold(store, SELF, 'walnut', 'mil_1', false, 1000);
  writeMilestoneFold(store, SELF, 'walnut', 'mil_2', true, 1001);
  writeSliceUnfolded(store, SELF, 'walnut', 'slc_a', true, 1002);
  writeLastSeen(store, SELF, 'walnut', 7, 1003);
  moveProjectEntries(store, SELF, 'walnut', 'prj_walnut');
  assert.deepEqual(entryOf(store, MILESTONE_FOLDS_PREFIX, 'prj_walnut'), { open: ['mil_2'], closed: ['mil_1'], at: 1001 });
  assert.deepEqual(entryOf(store, SLICE_FOLDS_PREFIX, 'prj_walnut'), { open: ['slc_a'], at: 1002 });
  assert.deepEqual(entryOf(store, LAST_SEEN_PREFIX, 'prj_walnut'), { seq: 7, at: 1003 });
  assert.deepEqual([...store.map.keys()].filter((name) => name.endsWith('.walnut')), [], 'the key entries are gone');
  const before = [...store.map.entries()];
  moveProjectEntries(store, SELF, 'walnut', 'prj_walnut');
  assert.deepEqual([...store.map.entries()], before, 'once: a second move finds nothing');
});

test('a page opened by its key, the id having its own entries: the id\'s choice wins on a milestone, the unfolded slices join, the later visit counts, the later time stays', () => {
  const store = memoryStorage();
  writeMilestoneFold(store, SELF, 'prj_walnut', 'mil_1', true, 2000);
  writeMilestoneFold(store, SELF, 'prj_walnut', 'mil_3', false, 2001);
  writeMilestoneFold(store, SELF, 'walnut', 'mil_1', false, 3000);
  writeMilestoneFold(store, SELF, 'walnut', 'mil_2', true, 3001);
  writeMilestoneFold(store, SELF, 'walnut', 'mil_3', true, 3002);
  writeSliceUnfolded(store, SELF, 'prj_walnut', 'slc_a', true, 2000);
  writeSliceUnfolded(store, SELF, 'walnut', 'slc_b', true, 1000);
  writeSliceUnfolded(store, SELF, 'walnut', 'slc_a', true, 1001);
  writeLastSeen(store, SELF, 'prj_walnut', 5, 2000);
  writeLastSeen(store, SELF, 'walnut', 9, 1000);
  moveProjectEntries(store, SELF, 'walnut', 'prj_walnut');
  assert.deepEqual(Object.fromEntries(readMilestoneFolds(store, SELF, 'prj_walnut')), { mil_1: true, mil_2: true, mil_3: false }, 'the id entry wins on mil_1 and mil_3');
  assert.equal(entryOf(store, MILESTONE_FOLDS_PREFIX, 'prj_walnut').at, 3002);
  assert.deepEqual(entryOf(store, SLICE_FOLDS_PREFIX, 'prj_walnut'), { open: ['slc_a', 'slc_b'], at: 2000 });
  assert.deepEqual(entryOf(store, LAST_SEEN_PREFIX, 'prj_walnut'), { seq: 9, at: 2000 }, 'the later visit, the higher change number');
  assert.equal(store.getItem(`${MILESTONE_FOLDS_PREFIX}${SELF}.walnut`), null);
  assert.equal(store.getItem(`${SLICE_FOLDS_PREFIX}${SELF}.walnut`), null);
  assert.equal(store.getItem(`${LAST_SEEN_PREFIX}${SELF}.walnut`), null);

  writeLastSeen(store, SELF, 'walnut', 4, 9000);
  moveProjectEntries(store, SELF, 'walnut', 'prj_walnut');
  assert.equal(readLastSeen(store, SELF, 'prj_walnut'), 9, 'an earlier visit under the key does not lower it');
});

test('the last visit merge compares change numbers, not strings: 10 stays over 9', () => {
  const store = memoryStorage();
  writeLastSeen(store, SELF, 'prj_walnut', 10, 2000);
  writeLastSeen(store, SELF, 'walnut', 9, 1000);
  moveProjectEntries(store, SELF, 'walnut', 'prj_walnut');
  assert.equal(readLastSeen(store, SELF, 'prj_walnut'), 10);
});

test('the last visit merge compares change numbers, not strings: 100 stays over 99', () => {
  const store = memoryStorage();
  writeLastSeen(store, SELF, 'prj_walnut', 100, 2000);
  writeLastSeen(store, SELF, 'walnut', 99, 1000);
  moveProjectEntries(store, SELF, 'walnut', 'prj_walnut');
  assert.equal(readLastSeen(store, SELF, 'prj_walnut'), 100);
});

test('the last visit compares change numbers past three digits: 1000 stays over 999, both ways round', () => {
  const store = memoryStorage();
  writeLastSeen(store, SELF, 'prj_walnut', 1000, 2000);
  writeLastSeen(store, SELF, 'walnut', 999, 1000);
  moveProjectEntries(store, SELF, 'walnut', 'prj_walnut');
  assert.equal(readLastSeen(store, SELF, 'prj_walnut'), 1000);
  writeLastSeen(store, SELF, 'prj_hazel', 999, 1000);
  writeLastSeen(store, SELF, 'prj_hazel', 1000, 2000);
  assert.equal(readLastSeen(store, SELF, 'prj_hazel'), 1000);
});

test('the last visit merge with the answer\'s newest change: the key\'s counts at most up to it; the id\'s own higher one still wins; without it, as before', () => {
  const capped = memoryStorage();
  writeLastSeen(capped, SELF, 'walnut', 9, 1000);
  moveProjectEntries(capped, SELF, 'walnut', 'prj_walnut', 6);
  assert.equal(readLastSeen(capped, SELF, 'prj_walnut'), 6);
  assert.equal(readLastSeen(capped, SELF, 'walnut'), null);

  const below = memoryStorage();
  writeLastSeen(below, SELF, 'walnut', 5, 1000);
  moveProjectEntries(below, SELF, 'walnut', 'prj_walnut', 6);
  assert.equal(readLastSeen(below, SELF, 'prj_walnut'), 5);

  const own = memoryStorage();
  writeLastSeen(own, SELF, 'prj_walnut', 8, 2000);
  writeLastSeen(own, SELF, 'walnut', 9, 1000);
  moveProjectEntries(own, SELF, 'walnut', 'prj_walnut', 6);
  assert.equal(readLastSeen(own, SELF, 'prj_walnut'), 8);

  for (const newest of [undefined, null, 0]) {
    const plain = memoryStorage();
    writeLastSeen(plain, SELF, 'walnut', 9, 1000);
    moveProjectEntries(plain, SELF, 'walnut', 'prj_walnut', newest);
    assert.equal(readLastSeen(plain, SELF, 'prj_walnut'), 9, String(newest));
  }
});

test('a page opened by its key: per relay, never another project\'s entries, and within the caps', () => {
  const store = memoryStorage();
  writeSliceUnfolded(store, SELF, 'walnut', 'slc_a', true, 1000);
  writeSliceUnfolded(store, 'instance-lab', 'walnut', 'slc_b', true, 1000);
  writeSliceUnfolded(store, SELF, 'prj_hazel', 'slc_c', true, 1000);
  moveProjectEntries(store, SELF, 'walnut', 'prj_walnut');
  assert.deepEqual([...readUnfoldedSlices(store, SELF, 'prj_walnut')], ['slc_a']);
  assert.deepEqual([...readUnfoldedSlices(store, 'instance-lab', 'walnut')], ['slc_b'], 'another relay\'s entry under the key stays');
  assert.deepEqual([...readUnfoldedSlices(store, 'instance-lab', 'prj_walnut')], []);
  assert.deepEqual([...readUnfoldedSlices(store, SELF, 'prj_hazel')], ['slc_c'], 'another project stays');

  // A key equal to the id (a page opened by its id): nothing to move. A key
  // equal to another project's id cannot be: no key starts with prj_.
  const before = [...store.map.entries()];
  moveProjectEntries(store, SELF, 'prj_hazel', 'prj_hazel');
  moveProjectEntries(store, SELF, '', 'prj_hazel');
  moveProjectEntries(store, SELF, 'walnut', '');
  moveProjectEntries(null, SELF, 'walnut', 'prj_walnut');
  assert.deepEqual([...store.map.entries()], before);

  // At the cap, with both entries kept: the merge counts one project, not two.
  const full = memoryStorage();
  for (let i = 0; i < SLICE_FOLDS_MAX - 1; i += 1) writeSliceUnfolded(full, SELF, `prj_${i}`, 'slc_a', true, 100 + i);
  writeSliceUnfolded(full, SELF, 'walnut', 'slc_a', true, 50);
  assert.equal([...full.map.keys()].filter((name) => name.startsWith(SLICE_FOLDS_PREFIX)).length, SLICE_FOLDS_MAX);
  moveProjectEntries(full, SELF, 'walnut', 'prj_walnut');
  assert.equal([...full.map.keys()].filter((name) => name.startsWith(SLICE_FOLDS_PREFIX)).length, SLICE_FOLDS_MAX);
  assert.deepEqual([...readUnfoldedSlices(full, SELF, 'prj_walnut')], ['slc_a']);
  assert.deepEqual([...readUnfoldedSlices(full, SELF, 'prj_0')], ['slc_a'], 'no other project pushed out');
});

test('a page opened by its key: storage that throws moves nothing and throws nothing; a key entry that cannot go stays where it is', () => {
  const refuse = () => { throw new Error('quota'); };
  const broken = { get length() { return refuse(); }, key: refuse, getItem: refuse, setItem: refuse, removeItem: refuse };
  assert.doesNotThrow(() => moveProjectEntries(broken, SELF, 'walnut', 'prj_walnut'));
  const store = memoryStorage();
  writeSliceUnfolded(store, SELF, 'walnut', 'slc_a', true, 1000);
  const stuck = { ...store, get length() { return store.length; }, removeItem: refuse, setItem: refuse };
  assert.doesNotThrow(() => moveProjectEntries(stuck, SELF, 'walnut', 'prj_walnut'));
  assert.deepEqual([...readUnfoldedSlices(store, SELF, 'walnut')], ['slc_a']);
  assert.equal(store.getItem(`${SLICE_FOLDS_PREFIX}${SELF}.prj_walnut`), null);
});

test('a merged mark shows next to the state: "merged" when checked, "merged?" while its check is pending', () => {
  const data = foldPage();
  const slices = data.milestones[0].slices;
  const at = (key) => slices.find((item) => item.key === key);
  at('s-ok').merged = { commit: 'a'.repeat(40), branch: 'main', at: ago(5), by: { kind: 'relay', relayId: SELF }, check: { result: 'ok' } };
  at('s-implemented').merged = { commit: 'b'.repeat(40), branch: 'main', at: ago(5), by: { kind: 'agent' }, check: { result: 'pending', reason: 'ref_missing' } };
  const root = render(data);
  const ok = rowOf(root, 's-ok').querySelector('.project-slice-head .project-slice-chip + .project-slice-merged');
  assert.equal(ok.textContent, 'merged');
  assert.equal(ok.title, `Merged: ${'a'.repeat(12)} on main`);
  const pending = rowOf(root, 's-implemented').querySelector('.project-slice-head .project-slice-merged.is-pending');
  assert.equal(pending.textContent, tEn('project.merged.pendingMark'));
  assert.match(pending.getAttribute('aria-label'), /check pending/);
  assert.equal(rowOf(root, 's-pending').querySelector('.project-slice-merged'), null);
});

test('a stale merged mark shows no "merged" on the slice row, as the release card counts it not merged', () => {
  const first = 'a'.repeat(39) + '1';
  const rework = 'b'.repeat(39) + '2';
  const merge = 'c'.repeat(39) + '3';
  const evidence = (commit) => ({ commit, branch: 'work', at: ago(60) });
  const mark = { commit: merge, implemented: evidence(first), branch: 'main', at: ago(30), by: { kind: 'relay', relayId: SELF }, check: { result: 'ok' } };
  const data = foldPage();
  const slices = data.milestones[0].slices;
  const at = (key) => slices.find((item) => item.key === key);
  // Implemented again with another commit since the mark.
  Object.assign(at('s-implemented'), { implemented: { ...evidence(rework), at: ago(10) }, merged: mark });
  // Sent back after the mark.
  Object.assign(at('s-progress'), { implemented: evidence(first), merged: mark });
  // The mark of the work as it stands still shows.
  Object.assign(at('s-ok'), { implemented: evidence(first), merged: mark });
  const root = render(data);
  assert.equal(rowOf(root, 's-implemented').querySelector('.project-slice-merged'), null, 'implemented again');
  assert.equal(rowOf(root, 's-progress').querySelector('.project-slice-merged'), null, 'sent back');
  assert.equal(rowOf(root, 's-ok').querySelector('.project-slice-merged').textContent, 'merged');
});

test('a slice\'s own target branch shows in its details when it differs from the project\'s, never when it is the same', () => {
  const data = foldPage();
  data.project.repo = { url: 'https://example.com/demo.git', branch: 'main' };
  const slices = data.milestones[0].slices;
  const at = (key) => slices.find((item) => item.key === key);
  at('s-ok').targetBranch = 'side/keep';
  at('s-pending').targetBranch = 'main';
  at('s-plain').targetBranch = 'side/keep';
  const model = pageModel(data, { now: NOW });
  const shown = Object.fromEntries(model.blocks.milestones.milestones.flatMap((m) => m.slices).map((slice) => [slice.key, slice.targetBranch]));
  assert.deepEqual([shown['s-ok'], shown['s-pending'], shown['s-plain'], shown['s-ready']], ['side/keep', '', 'side/keep', '']);
  const root = render(data);
  assert.equal(rowOf(root, 's-ok').querySelector('.project-slice-body > .project-slice-target').textContent, 'Target branch side/keep');
  assert.equal(rowOf(root, 's-pending').querySelector('.project-slice-target'), null);
  // A slice with nothing else to show folds for it.
  assert.equal(rowOf(root, 's-plain').querySelector(':scope > .project-slice-head').tagName, 'BUTTON');
  assert.match(PROJECT_PAGE_CSS, /\.project-slice-owner, \.project-slice-target, \.project-slice-commit/);
});

// ─── A milestone's own funnel ───────────────────────────────────────────────

const sliceIdsOf = (root, milestoneId) => [...root.querySelectorAll(`details[data-milestone-id="${milestoneId}"] .project-slice[data-slice-id]`)].map((row) => row.dataset.sliceId);
const milestoneFunnelOf = (root, milestoneId) => root.querySelector(`[data-page-action="milestone-filter"][data-milestone-id="${milestoneId}"]`);
const FOLD_IDS = ['s-planned', 's-ready', 's-progress', 's-implemented', 's-ok', 's-pending', 's-missing', 's-off', 's-dropped', 's-plain'].map((key) => `slc_${key}`);
const shownBy = (filter) => FOLD_IDS.filter((id) => !filter.hidden.has(id));

test('both menus show ⋮, at the same size; their names stay', () => {
  assert.equal(MENU_MARK, '⋮');
  const root = render();
  const slice = root.querySelector('[data-page-action="slice-menu"]');
  const milestone = root.querySelector('[data-page-action="milestone-menu"]');
  assert.deepEqual([slice.textContent, milestone.textContent], [MENU_MARK, MENU_MARK]);
  assert.deepEqual([slice.getAttribute('aria-label'), milestone.getAttribute('aria-label')], ['Slice s1: actions', 'Milestone Roots: actions']);
  // One rule sizes both ⋮, one draws them; the slice's has no size of its own
  // (the phone's larger targets apart).
  assert.match(PROJECT_PAGE_CSS, /\.project-milestone-menu, \.project-milestone-filter, \.project-milestone-fold-all, \.project-slice-menu \{[^}]*min-width: calc\(28px \* var\(--ui-scale\)\);[^}]*height: calc\(24px \* var\(--ui-scale\)\);/);
  assert.match(PROJECT_PAGE_CSS, /\.project-milestone-menu, \.project-milestone-filter, \.project-milestone-fold-all, \.project-slice-menu \{[^}]*padding: calc\(3px \* var\(--ui-scale\)\) calc\(8px \* var\(--ui-scale\)\);[^}]*font-size: var\(--fs-meta-sm\);/);
  const desktop = PROJECT_PAGE_CSS.split('@media')[0];
  assert.doesNotMatch(desktop, /(^|\})\s*\.project-slice-menu \{/);
});

test('a milestone\'s funnel: only while it has slices, left of its ⋮, both in a strip of their own outside the summary; on a read-only page the funnel alone', () => {
  const root = renderProjectPage(doc, finishedPage(), { now: NOW });
  for (const [id, title] of [['mil_1', 'Roots'], ['mil_2', 'Beds'], ['mil_3', 'Paths']]) {
    const funnel = milestoneFunnelOf(root, id);
    const strip = funnel.parentElement;
    // Fold all comes first where the milestone shows a slice that folds.
    const folds = !!root.querySelector(`.project-milestone-fold[data-milestone-id="${id}"] button.project-slice-head`);
    assert.deepEqual([...strip.classList], ['project-head-tools', 'project-milestone-tools'], id);
    assert.deepEqual([...strip.children].map((button) => button.dataset.pageAction), [...(folds ? ['milestone-fold-all'] : []), 'milestone-filter', 'milestone-menu'], id);
    assert.equal(funnel.closest('summary, details, .project-slice-head'), null, `${id}: not in the summary`);
    assert.equal(strip.previousElementSibling.dataset.milestoneId, id, `${id}: beside its fold`);
    assert.ok(strip.parentElement.classList.contains(folds ? 'has-three-tools' : 'has-two-tools'), id);
    assert.deepEqual([funnel.getAttribute('aria-haspopup'), funnel.getAttribute('aria-expanded'), funnel.getAttribute('aria-controls')], ['dialog', 'false', MILESTONE_FILTER_POPOVER_ID], id);
    assert.equal(funnel.getAttribute('aria-label'), `Milestone ${title}: filter slices` + HINT);
    assert.equal(funnel.title, 'Filter slices: every state' + HINT);
    assert.equal(funnel.classList.contains('is-filtered'), false);
    assert.ok(funnel.querySelector('svg'), 'the same drawn funnel');
  }
  assert.equal(milestoneFunnelOf(root, 'mil_4'), null, 'no slices, no funnel');
  const menuOnly = root.querySelector('[data-page-action="milestone-menu"][data-milestone-id="mil_4"]').parentElement;
  assert.deepEqual([...menuOnly.children].map((button) => button.dataset.pageAction), ['milestone-menu']);
  assert.equal(menuOnly.parentElement.classList.contains('has-two-tools'), false);
  // The slice's ⋮ in a strip of its own too, outside its head.
  const sliceStrip = root.querySelector('[data-page-action="slice-menu"]').parentElement;
  assert.deepEqual([...sliceStrip.classList], ['project-head-tools', 'project-slice-tools']);
  assert.equal(sliceStrip.closest('.project-slice-head'), null);

  const open = renderProjectPage(doc, finishedPage(), { now: NOW, milestoneFilterOpen: 'mil_2' });
  assert.equal(milestoneFunnelOf(open, 'mil_2').getAttribute('aria-expanded'), 'true');
  assert.equal(milestoneFunnelOf(open, 'mil_1').getAttribute('aria-expanded'), 'false');

  const readOnly = renderProjectPage(doc, { ...finishedPage(), readOnly: true, readOnlyReason: 'archived' }, { now: NOW });
  // Folding is this browser's own business, so Fold all stays; the ⋮ goes.
  for (const strip of readOnly.querySelectorAll('.project-milestone-tools')) {
    assert.deepEqual([...strip.children].map((button) => button.dataset.pageAction).filter((action) => action !== 'milestone-fold-all'), ['milestone-filter']);
  }
});

test('the head\'s strip: the summary ends where it starts (a margin, no padding under it), one head line high; on a phone a finger\'s size', () => {
  assert.match(PROJECT_PAGE_CSS, /\.project-head-tools \{[^}]*position: absolute; top: 0; right: 0;/);
  assert.match(PROJECT_PAGE_CSS, /\.project-milestone\.has-tools > \.project-milestone-fold > \.project-milestone-head \{ margin-right: var\(--milestone-tools\); \}/);
  assert.match(PROJECT_PAGE_CSS, /\.project-slice-tools \{ bottom: 0;/);
  const phone = PROJECT_PAGE_CSS.slice(PROJECT_PAGE_CSS.indexOf('@media (max-width: 680px)'), PROJECT_PAGE_CSS.indexOf('@media (max-width: 640px)'));
  assert.match(phone, /\.project-milestone-filter, \.project-milestone-fold-all \{ min-height: 24px; min-width: 38px; \}/);
});

test('a milestone\'s filter: by state, by search over key, title and owner in any case, both together, nothing left, and a slice asked for stays', () => {
  const slices = foldPage().milestones[0].slices;
  const all = milestoneSliceFilter(slices);
  assert.deepEqual([all.active, all.count, all.states, all.title], [false, 0, [...SLICE_STATES], 'Filter slices: every state']);
  assert.deepEqual(all.options.map((option) => [option.value, option.label, option.count, option.checked]), [
    ['planned', tEn('project.state.planned'), 2, true], ['ready', tEn('project.state.ready'), 1, true], ['in_progress', tEn('project.state.inProgress'), 1, true],
    ['implemented', tEn('project.state.implemented'), 1, true], ['verified', tEn('project.state.verified'), 4, true], ['dropped', tEn('project.state.dropped'), 1, true],
  ]);
  assert.equal(milestoneSliceFilter(slices, { states: [...SLICE_STATES] }).active, false, 'every state filters nothing');

  const states = milestoneSliceFilter(slices, { states: ['verified', 'ready', 'sideways'] });
  assert.deepEqual(states.states, ['ready', 'verified'], 'in the funnel\'s order, unknown ones left out');
  assert.deepEqual(shownBy(states), ['slc_s-ready', 'slc_s-ok', 'slc_s-pending', 'slc_s-missing', 'slc_s-off']);
  assert.deepEqual([states.active, states.count, states.title], [true, 5, 'Filter slices: 2 of 6 states · 5 slices hidden']);
  assert.deepEqual(states.options.map((option) => [option.count, option.checked]), [[2, false], [1, true], [1, false], [1, false], [4, true], [1, false]], 'the counts count every slice');

  const byKey = milestoneSliceFilter(slices, { search: 'S-P' });
  assert.deepEqual(shownBy(byKey), ['slc_s-planned', 'slc_s-progress', 'slc_s-pending', 'slc_s-plain']);
  assert.equal(byKey.title, 'Filter slices: every state · search “S-P” · 6 slices hidden');
  assert.deepEqual(shownBy(milestoneSliceFilter(slices, { search: 'slice s-ok' })), ['slc_s-ok'], 'its title');
  assert.deepEqual(shownBy(milestoneSliceFilter(slices, { search: 'soil' })), ['slc_s-progress', 'slc_s-implemented', 'slc_s-ok', 'slc_s-plain'], 'its owner session');
  assert.equal(milestoneSliceFilter(slices, { search: '   ' }).active, false, 'blanks search nothing');

  const both = milestoneSliceFilter(slices, { states: ['planned', 'in_progress'], search: 'soil' });
  assert.deepEqual(shownBy(both), ['slc_s-progress', 'slc_s-plain']);

  const none = milestoneSliceFilter(slices, { states: [] });
  assert.deepEqual([none.active, none.count, shownBy(none)], [true, 10, []]);
  assert.deepEqual(none.options.map((option) => option.checked), [false, false, false, false, false, false]);
  assert.deepEqual(shownBy(milestoneSliceFilter(slices, { states: ['dropped'], search: 'zzz' })), []);

  const asked = milestoneSliceFilter(slices, { states: ['dropped'], shownAnyway: new Set(['slc_s-ok']) });
  assert.deepEqual(shownBy(asked), ['slc_s-ok', 'slc_s-dropped']);
  assert.equal(asked.count, 8, 'the slice asked for is not counted as hidden');
});

test('a milestone filtered: only its slices that pass, its funnel lit with how many it leaves out; the progress, the counts and the page funnel as before; none left says so', () => {
  const data = foldPage();
  const filters = new Map([['mil_f', { states: ['verified'] }]]);
  const root = render(data, { sliceFilters: filters });
  assert.deepEqual(sliceIdsOf(root, 'mil_f'), ['slc_s-ok', 'slc_s-pending', 'slc_s-missing', 'slc_s-off']);
  const funnel = milestoneFunnelOf(root, 'mil_f');
  assert.ok(funnel.classList.contains('is-filtered'));
  assert.equal(funnel.querySelector('.project-funnel-count').textContent, '6');
  assert.equal(funnel.getAttribute('aria-label'), 'Milestone Folds: filter slices (filtered)' + HINT);
  assert.equal(funnel.title, 'Filter slices: 1 of 6 states · 6 slices hidden' + HINT);
  assert.equal(root.querySelector('.project-milestone-no-match'), null);
  assert.equal(funnelOf(root).classList.contains('is-filtered'), false, 'the page funnel is its own');

  const plain = render(data);
  const model = pageModel(data, { now: NOW, sliceFilters: filters });
  const base = pageModel(data, { now: NOW });
  assert.deepEqual(model.progress, base.progress);
  const figures = (m) => m.blocks.milestones.milestones.map((milestone) => [milestone.id, milestone.progress, milestone.running, milestone.done, milestone.slices.length, milestone.hidden]);
  assert.deepEqual(figures(model), figures(base));
  assert.equal(root.querySelector('details[data-milestone-id="mil_f"] .project-milestone-progress').textContent, plain.querySelector('details[data-milestone-id="mil_f"] .project-milestone-progress').textContent);
  assert.deepEqual(model.blocks.milestones.milestones[0].sliceFilter.options.map((option) => option.count), [2, 1, 1, 1, 4, 1]);

  const none = render(data, { sliceFilters: new Map([['mil_f', { states: [] }]]) });
  assert.deepEqual(sliceIdsOf(none, 'mil_f'), []);
  assert.equal(NO_SLICE_MATCHES_TEXT, tEn('project.slices.noMatch'));
  assert.equal(none.querySelector('details[data-milestone-id="mil_f"] .project-milestone-no-match').textContent, NO_SLICE_MATCHES_TEXT);
  assert.ok(none.querySelector('details[data-milestone-id="mil_f"]'), 'the milestone stays');
  assert.equal(render(data, { sliceFilters: new Map([['mil_f', { search: 'zzz' }]]) }).querySelector('.project-milestone-no-match').textContent, NO_SLICE_MATCHES_TEXT);

  // The page search and the milestone's filter both apply.
  const searched = render(data, { search: 's-p', sliceFilters: filters });
  assert.deepEqual(sliceIdsOf(searched, 'mil_f'), ['slc_s-pending']);
  // A slice asked for (the Inbox opened it) shows though the filter leaves it out.
  const asked = render(data, { sliceFilters: filters, shownSlices: new Set(['slc_s-dropped']) });
  assert.deepEqual(sliceIdsOf(asked, 'mil_f'), ['slc_s-ok', 'slc_s-pending', 'slc_s-missing', 'slc_s-off', 'slc_s-dropped']);
});

test('a milestone\'s chosen states: kept per relay, project and milestone, every state drops it, gone milestones pruned, the least recent projects dropped past the limit', () => {
  const store = memoryStorage();
  assert.deepEqual([...readSliceStateFilters(store, SELF, 'prj_walnut')], []);
  writeSliceStateFilter(store, SELF, 'prj_walnut', 'mil_2', ['verified', 'ready', 'sideways'], 1000);
  assert.deepEqual(Object.fromEntries(readSliceStateFilters(store, SELF, 'prj_walnut')), { mil_2: ['ready', 'verified'] });
  assert.deepEqual(entryOf(store, SLICE_STATES_PREFIX, 'prj_walnut'), { milestones: { mil_2: ['ready', 'verified'] }, at: 1000 });
  writeSliceStateFilter(store, SELF, 'prj_walnut', 'mil_3', [], 1001);
  assert.deepEqual(Object.fromEntries(readSliceStateFilters(store, SELF, 'prj_walnut')), { mil_2: ['ready', 'verified'], mil_3: [] }, 'None is kept too');
  assert.equal(readSliceStateFilters(store, 'instance-lab', 'prj_walnut').size, 0, tEn('project.relay.another'));
  assert.equal(readSliceStateFilters(store, SELF, 'prj_other').size, 0, 'another project');
  writeSliceStateFilter(store, SELF, 'prj_walnut', 'mil_3', [...SLICE_STATES], 1002);
  assert.deepEqual([...readSliceStateFilters(store, SELF, 'prj_walnut').keys()], ['mil_2'], 'every state: no entry');

  pruneSliceStateFilters(store, SELF, 'prj_walnut', ['mil_2', 'mil_9']);
  assert.deepEqual([...readSliceStateFilters(store, SELF, 'prj_walnut').keys()], ['mil_2'], 'a known one stays');
  pruneSliceStateFilters(store, SELF, 'prj_walnut', ['mil_1']);
  assert.equal(store.getItem(`${SLICE_STATES_PREFIX}${SELF}.prj_walnut`), null, 'a gone milestone goes, and its project with it');

  writeSliceStateFilter(store, SELF, 'prj_walnut', 'mil_2', ['ready'], 2000);
  for (let i = 0; i < SLICE_STATES_MAX + 10; i += 1) writeSliceStateFilter(store, SELF, `prj_${i}`, 'mil_1', ['ready'], 3000 + i);
  assert.equal([...store.map.keys()].filter((name) => name.startsWith(SLICE_STATES_PREFIX)).length, SLICE_STATES_MAX);
  assert.equal(readSliceStateFilters(store, SELF, 'prj_walnut').size, 0, 'the least recent went first');

  store.setItem(`${SLICE_STATES_PREFIX}${SELF}.prj_bad`, '{not json');
  assert.equal(readSliceStateFilters(store, SELF, 'prj_bad').size, 0);
  const refuse = () => { throw new Error('quota'); };
  const broken = { get length() { return refuse(); }, key: refuse, getItem: refuse, setItem: refuse, removeItem: refuse };
  assert.equal(readSliceStateFilters(broken, SELF, 'prj_walnut').size, 0);
  assert.doesNotThrow(() => writeSliceStateFilter(broken, SELF, 'prj_walnut', 'mil_2', ['ready']));
  assert.doesNotThrow(() => pruneSliceStateFilters(broken, SELF, 'prj_walnut', []));
});

test('a page opened by its key: the milestones\' chosen states move to the id, the id\'s own choice winning on a milestone', () => {
  const store = memoryStorage();
  writeSliceStateFilter(store, SELF, 'walnut', 'mil_1', ['ready'], 500);
  writeSliceStateFilter(store, SELF, 'walnut', 'mil_2', ['verified'], 501);
  writeSliceStateFilter(store, SELF, 'prj_walnut', 'mil_2', ['dropped'], 400);
  moveProjectEntries(store, SELF, 'walnut', 'prj_walnut');
  assert.deepEqual(entryOf(store, SLICE_STATES_PREFIX, 'prj_walnut'), { milestones: { mil_1: ['ready'], mil_2: ['dropped'] }, at: 501 });
  assert.equal(store.getItem(`${SLICE_STATES_PREFIX}${SELF}.walnut`), null, 'the key entry is gone');
});

test('external evidence: one line in the slice body with repo, short commit and checked or unchecked; a verified external slice reads live in its own repo', () => {
  const commit = 'e'.repeat(39) + '7';
  const external = { repo: 'https://example.com/acme/tool.git', branch: 'main', note: 'ran its tests', checked: 'unchecked' };
  const data = page();
  data.milestones[1].slices.push(
    slice('s4', { state: 'verified', verified: { commit, note: 'ran its tests', external } }),
    slice('s5', { state: 'implemented', implemented: { commit, external: { ...external, repo: 'acme-tool', checked: 'ok' } } }),
  );
  const root = render(data, { unfolded: new Set(['slc_s4', 'slc_s5']) });
  const s4 = root.querySelector('[data-slice-id="slc_s4"]');
  assert.equal(s4.querySelector('.project-slice-external').textContent, `External: https://example.com/acme/tool.git @ ${commit.slice(0, 12)} on main (unchecked)`);
  assert.equal(s4.querySelector('.project-slice-merged').title, `Live in its own repo https://example.com/acme/tool.git: ${commit.slice(0, 12)} on main`);
  const s5 = root.querySelector('[data-slice-id="slc_s5"]');
  assert.equal(s5.querySelector('.project-slice-external').textContent, `External: acme-tool @ ${commit.slice(0, 12)} on main (checked)`);
  assert.equal(s5.querySelector('.project-slice-merged'), null, 'implemented is not live anywhere yet');
  const s1 = root.querySelector('[data-slice-id="slc_s1"]');
  assert.equal(s1.querySelector('.project-slice-external'), null, 'a slice without external evidence has no such line');
});

test('every slice state has its row class and its own chip rule; the chip keeps its label', () => {
  const data = page();
  data.milestones[1].slices = SLICE_STATES.map((state) => slice(`c-${state}`, { state }));
  const root = render(data);
  const labels = { planned: tEn('project.state.planned'), ready: tEn('project.state.ready'), in_progress: tEn('project.state.inProgress'), implemented: tEn('project.state.implemented'), verified: tEn('project.state.verified'), dropped: tEn('project.state.dropped') };
  assert.deepEqual(SLICE_STATES, Object.keys(labels));
  for (const state of SLICE_STATES) {
    const row = root.querySelector(`[data-slice-id="slc_c-${state}"]`);
    assert.ok(row.classList.contains(`is-${state}`), state);
    assert.equal(row.querySelector('.project-slice-chip').textContent, labels[state]);
    assert.ok(PROJECT_PAGE_CSS.includes(`.project-slice.is-${state} .project-slice-chip {`), `${state} has a chip rule`);
  }
  for (const state of ['planned', 'ready', 'in-progress', 'implemented', 'verified']) {
    assert.match(PROJECT_PAGE_CSS, new RegExp(`:root \\{[^}]*--chip-${state}: #[0-9a-f]{6};`), `${state} dark`);
    assert.match(PROJECT_PAGE_CSS, new RegExp(`:root\\[data-theme="light"\\] \\{[^}]*--chip-${state}: #[0-9a-f]{6};`), `${state} light`);
  }
  assert.doesNotMatch(PROJECT_PAGE_CSS, /is-verified \.project-slice-chip \{[^}]*--accent/, 'verified is no longer the accent blue');
});
