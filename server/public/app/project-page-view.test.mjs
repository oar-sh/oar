import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  HIDE_FINISHED_MAX,
  HIDE_FINISHED_PREFIX,
  LAST_SEEN_MAX,
  LAST_SEEN_PREFIX,
  MILESTONE_FOLDS_MAX,
  MILESTONE_FOLDS_PREFIX,
  PROJECT_PAGE_BLOCKS,
  PROJECT_PAGE_CSS,
  SLICE_FOLDS_MAX,
  SLICE_FOLDS_PREFIX,
  USAGE_GROK_NOTE,
  fillMovePositions,
  finishedFilter,
  milestoneOfSlice,
  moveDialogNode,
  moveProjectEntries,
  moveTargets,
  pageModel,
  pruneMilestoneFolds,
  pruneUnfoldedSlices,
  readHideFinished,
  readLastSeen,
  readMilestoneFolds,
  readUnfoldedSlices,
  renderProjectPage,
  reopenDialogNode,
  sliceMenuItems,
  sliceBodyId,
  usageCostText,
  usageTimeText,
  usageTokenText,
  writeHideFinished,
  writeLastSeen,
  writeMilestoneFold,
  writeSliceUnfolded,
} from './project-page-view.mjs';

const { window } = new JSDOM('<!doctype html><body></body>');
const doc = window.document;
const SELF = 'instance-bench';
const NOW = Date.parse('2026-12-03T12:00:00.000Z');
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
    links: [{ id: 'lnk_1', kind: 'url', ref: 'https://example.com/spec', title: 'Spec', sliceId: null }],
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

test('the blocks in their order: milestones, what waits on the owner, what runs now, the usage, the changes', () => {
  const root = render();
  assert.deepEqual([...root.querySelectorAll('[data-block]')].map((node) => node.dataset.block), [...PROJECT_PAGE_BLOCKS]);
  assert.deepEqual(PROJECT_PAGE_BLOCKS, ['milestones', 'waiting', 'running', 'usage', 'changes']);
  assert.equal(root.dataset.projectId, 'prj_walnut');
  assert.equal(root.querySelector('.project-progress-label').textContent, '1 of 3 verified');
});

test('the current milestone is open, the others folded; a slice shows its state, owner session, commit and check', () => {
  const root = render();
  const folds = [...root.querySelectorAll('.project-milestone-fold')];
  assert.deepEqual(folds.map((fold) => [fold.dataset.milestoneId, fold.open]), [['mil_1', false], ['mil_2', true]]);
  assert.ok(folds[0].classList.contains('is-closed'));
  const s1 = root.querySelector('[data-slice-id="slc_s1"]');
  assert.equal(s1.querySelector('.project-slice-chip').textContent, 'Verified');
  assert.equal(s1.querySelector('.project-slice-commit').textContent, 'Commit abc1234');
  assert.match(s1.querySelector('.project-slice-check').textContent, /^Commit check: the commit is not on origin yet/);
  const again = s1.querySelector('[data-page-action="check-again"]');
  assert.deepEqual({ ...again.dataset }, { pageAction: 'check-again', projectId: 'prj_walnut', sliceId: 'slc_s1' });
  const s2 = root.querySelector('[data-slice-id="slc_s2"]');
  assert.equal(s2.querySelector('[data-page-action="open"]').dataset.sessionId, 'c-soil');
  const s3 = root.querySelector('[data-slice-id="slc_s3"]');
  assert.equal(s3.querySelector('.project-slice-owner').textContent, 'Owner session: lab-relay · c-far-aw');
  assert.equal(s3.querySelector('.project-slice-waits').textContent, 'waits on you');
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
    { id: 'lnk_1', kind: 'url', ref: 'https://example.com/spec', title: marked('Spec'), sliceId: null },
    { id: 'lnk_2', kind: 'file', ref: 'docs/plan.md', title: marked('Notes'), sliceId: 'slc_s2' },
  ];
  const root = render(data);
  assert.equal(root.querySelector('img'), null);
  const texts = (selector) => [...root.querySelectorAll(selector)].map((node) => node.textContent);
  assert.ok(texts('.project-milestone-title').includes(marked('Beds')));
  assert.ok(texts('.project-slice-title').includes(marked('Soil')));
  assert.deepEqual(texts('.project-page-card-text'), [marked('Which spade?')]);
  assert.ok(texts('.project-page-link').includes(`url: ${marked('Spec')}`));
  assert.ok(texts('.project-page-link').includes(`file: ${marked('Notes')}`));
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

test('the changes: newest first, by whom, and how many since the last visit; older ones on request', () => {
  const first = pageModel(page(), { now: NOW });
  assert.equal(first.blocks.changes.headText, 'Recent changes');
  assert.deepEqual(first.blocks.changes.rows.map((row) => [row.seq, row.text, row.who, row.queued]), [
    [12, 's3: In progress → Implemented', 'An agent on a paired relay', true],
    [11, 's2: Ready → In progress', 'An agent here', false],
    [10, 'Slice s3 added', 'You', false],
  ]);
  assert.equal(first.blocks.changes.maxSeq, 12);
  const seen = pageModel(page(), { now: NOW, lastSeen: 10 });
  assert.equal(seen.blocks.changes.headText, '2 changes since your last visit');
  assert.deepEqual(seen.blocks.changes.rows.map((row) => row.isNew), [true, true, false]);
  assert.equal(pageModel(page(), { now: NOW, lastSeen: 12 }).blocks.changes.headText, 'Nothing new since your last visit');
  const root = render(page(), { lastSeen: 10 });
  assert.equal(root.querySelectorAll('.project-page-change.is-new').length, 2);
  assert.equal(root.querySelector('[data-page-action="older"]').dataset.before, '10');
  assert.equal(render(page({ history: { ...page().history, more: false } })).querySelector('[data-page-action="older"]'), null);
});

test('archiving and moving a project read as words in the changes', () => {
  const rows = ['project.archive', 'project.unarchive', 'project.move_start', 'project.move_end', 'project.move_in']
    .map((action, i) => ({ seq: 20 + i, at: NOW, action, who: 'owner', before: null, after: action === 'project.move_end' ? { moveId: true, toRelayId: 'instance-far' } : null }));
  const texts = pageModel(page({ history: { entries: rows, before: 20, more: false } }), { now: NOW }).blocks.changes.rows.map((row) => row.text);
  assert.deepEqual(texts, [
    'Project moved here from another relay',
    'Move to another relay did not happen',
    'Move to another relay started',
    'Project taken out of the archive',
    'Project archived',
  ]);
});

test('an import\'s slice state and its hand-over to the owner read as words in the changes', () => {
  const rows = [
    { seq: 50, at: NOW, action: 'slice.import', who: 'home_agent', sliceId: 'slc_s1', before: { state: 'ready' }, after: { state: 'in_progress' } },
    { seq: 51, at: NOW, action: 'slice.import', who: 'home_agent', sliceId: 'slc_s1', before: null, after: null },
    { seq: 52, at: NOW, action: 'project.propose', who: 'home_agent', before: null, after: { proposed: true } },
  ];
  const texts = pageModel(page({ history: { entries: rows, before: 50, more: false } }), { now: NOW }).blocks.changes.rows.map((row) => row.text);
  assert.deepEqual(texts, ['Import handed to the owner to confirm', 'Slice s1 changed by the import', 's1: Ready → In progress (from the import)']);
});

test('a repository proposal, its dismissal and its end read as words in the changes', () => {
  const rows = ['repo.propose', 'repo.dismiss', 'repo.supersede']
    .map((action, i) => ({ seq: 40 + i, at: NOW, action, who: 'owner', before: null, after: { proposalId: 'rp_1', url: 'https://example.com/demo.git', branch: 'main' } }));
  const texts = pageModel(page({ history: { entries: rows, before: 40, more: false } }), { now: NOW }).blocks.changes.rows.map((row) => row.text);
  assert.deepEqual(texts, ['A repository proposal ended without a change', 'A proposed repository dismissed', 'A repository proposed']);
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
  progress: { verified: 0, total: 0, dropped: 0, pendingChecks: 0, label: 'no slices' },
  currentMilestoneId: null,
  milestones: [
    { id: 'mil_1', key: 'm1', title: 'Roots', state: 'closed', progress: { verified: 1, total: 1, dropped: 0, label: '1 of 1 verified' }, slices: [slice('s1', { state: 'verified' })] },
    { id: 'mil_2', key: 'm2', title: 'Hedge', state: 'parked', progress: { verified: 1, total: 2, dropped: 0, label: '1 of 2 verified' }, slices: [slice('s2', { state: 'verified' }), slice('s3', { state: 'ready' })] },
  ],
});

test('a project with only parked slices: the head\'s bar is 0 of 0 at 0 %, no NaN and no full bar', () => {
  assert.deepEqual(pageModel(allParked(), { now: NOW }).progress, { verified: 0, total: 0, percent: 0, label: 'no slices' });
  const head = render(allParked()).querySelector('.project-page-head');
  const bar = head.querySelector('[role="progressbar"]');
  assert.deepEqual(['aria-valuemax', 'aria-valuenow', 'aria-valuetext'].map((name) => bar.getAttribute(name)), ['0', '0', 'no slices']);
  assert.equal(bar.querySelector('.project-bar-fill').style.width, '0%');
  assert.equal(head.querySelector('.project-progress-label').textContent, 'no slices');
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
    'Move cancelled here while the other relay could not be asked',
    'Move to another relay withdrawn',
    'Move refused by the other relay\'s owner',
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
  assert.deepEqual(sliceMenuItems({ state: 'verified' }).map((item) => item.label), ['Edit…', 'Reopen…']);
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
  assert.equal(dialog.querySelector(`label[for="${note.id}"]`).textContent, 'Why');
  assert.equal(dialog.querySelector('[role="alert"]').hidden, true);
  assert.deepEqual([...dialog.querySelectorAll('button')].map((button) => [button.textContent, button.type]), [['Cancel', 'button'], ['Reopen', 'submit']]);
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
  assert.deepEqual(sliceMenuItems({ state: 'planned', move: true }).map((item) => item.label), ['Edit…', 'Move to milestone…', 'Drop…']);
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
  assert.equal(dialog.querySelector(`label[for="${milestone.id}"]`).textContent, 'Milestone');
  const after = dialog.querySelector('select[name="after"]');
  assert.deepEqual([...after.options].map((option) => [option.value, option.textContent]), [['', 'At the end'], ['s2', 'After s2'], ['s3', 'After s3']]);
  assert.equal(after.value, '');
  assert.equal(dialog.querySelector(`label[for="${after.id}"]`).textContent, 'Position');
  fillMovePositions(doc, after, targets[1]);
  assert.deepEqual([...after.options].map((option) => option.textContent), ['At the end']);
  assert.equal(dialog.querySelector('[role="alert"]').hidden, true);
  assert.deepEqual([...dialog.querySelectorAll('button')].map((button) => [button.textContent, button.type]), [['Cancel', 'button'], ['Move', 'submit']]);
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
  assert.deepEqual(marks(head('slc_s2')), [['project-activity-spinner', 'img', 'Active now', '']]);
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
  assert.deepEqual(marks(render(far).querySelector('[data-slice-id="slc_s2"] .project-slice-head')), [['project-activity-spinner', 'img', 'Active now', '']]);
  // Working, but on a slice that is not in progress: no spinner.
  const done = page();
  done.activity[0].sessions[0] = { ...done.activity[0].sessions[0], sliceId: 'slc_s3', sliceKey: 's3' };
  assert.equal(render(done).querySelector('.project-slice .project-activity-spinner'), null);
});

test('activity: a milestone\'s summary has a spinner while a slice of it is active, else a check once done, else neither; and its own bar', () => {
  const root = render();
  const summary = (id) => root.querySelector(`[data-milestone-id="${id}"] > summary`);
  assert.deepEqual(marks(summary('mil_1')), [['project-activity-done', 'img', 'Done', '✓']], 'closed');
  assert.deepEqual(marks(summary('mil_2')), [['project-activity-spinner', 'img', 'Work running', '']]);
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
  assert.deepEqual(open('mil_2'), [['project-activity-done', 'img', 'Done', '✓']]);
  // Only dropped slices: none verified, so not done.
  data.milestones[1].slices = [slice('s3', { state: 'dropped' })];
  assert.deepEqual(open('mil_2'), []);
  data.milestones[1].slices = [];
  assert.deepEqual(open('mil_2'), []);
  // Active beats done: a closed milestone with a slice active again shows the spinner.
  const busy = page();
  busy.milestones[0].slices = [slice('s1', { state: 'in_progress' })];
  busy.activity[0].sessions[0] = { ...busy.activity[0].sessions[0], sliceId: 'slc_s1', sliceKey: 's1' };
  assert.deepEqual(marks(render(busy).querySelector('[data-milestone-id="mil_1"] > summary')), [['project-activity-spinner', 'img', 'Work running', '']]);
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
    'No milestones yet.', 'Nothing waits on you.', 'No session carries this project.', 'No changes yet.',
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
    ['Confirm', 'import-confirm', data.project.id], ['Discard', 'import-discard', data.project.id],
  ]);
  assert.match(root.querySelector('.project-page-import-state').textContent, /^The import proposed this draft: confirm or discard it\./);
  for (const [state, note] of [
    ['working', 'The import session is still working.'],
    ['asking', 'The import session asks you a question: open the session to answer it.'],
    ['stopped', 'The import session stopped before it proposed the draft: open the session and tell it to go on, or discard the draft.'],
  ]) {
    const unproposed = render(page({ readOnly: true, readOnlyReason: 'draft', importPending: true, importState: state, importConversationId: 'conv-import' }));
    assert.deepEqual([...unproposed.querySelectorAll('.project-page-import button')].map((node) => node.textContent), ['Discard'], `${state}: no Confirm`);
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
  assert.equal(renderProjectPage(doc, null).querySelector('.projects-message').textContent, 'Loading the project…');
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

// ─── Usage ──────────────────────────────────────────────────────────────────

function sums(extra = {}) {
  return { turns: 0, inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null, estimateUsd: null, noCostTurns: 0, costIncomplete: false, ...extra };
}

function usage(extra = {}) {
  // Counted since Wednesday 18 November: three weeks, the oldest in part.
  const weeks = ['2026-11-30', '2026-11-23', '2026-11-16']
    .map((week, i) => ({ week, ...(i === 2 ? { from: '2026-11-18' } : {}), ...sums(i === 0 ? { turns: 3, inputTokens: 1200, outputTokens: 300, cacheTokens: 4_500_000, costUsd: 1.2, estimateUsd: 3.4, noCostTurns: 1 } : { turns: i === 2 ? 2 : 0 }) }));
  return {
    measure: 'tokens+cost',
    since: '2026-11-18',
    currentWeek: '2026-11-30',
    totals: sums({ turns: 5, inputTokens: 12_500, outputTokens: 980, cacheTokens: 4_500_000, costUsd: 1.2, estimateUsd: 3.4, noCostTurns: 2, costIncomplete: true }),
    noSlice: sums({ turns: 2, inputTokens: 800, noCostTurns: 2 }),
    milestones: [{ milestoneId: 'mil_2', key: 'm2', ...sums({ turns: 3, inputTokens: 11_700, outputTokens: 980, cacheTokens: 4_500_000, costUsd: 1.2, estimateUsd: 3.4 }) }],
    slices: [{ sliceId: 'slc_s2', key: 's2', milestoneId: 'mil_2', ...sums({ turns: 3, inputTokens: 11_700, outputTokens: 980, cacheTokens: 4_500_000, costUsd: 1.2, estimateUsd: 3.4 }) }],
    weeks,
    ...extra,
  };
}

const share = (extra = {}) => ({ since: '2026-11-30', ...sums({ turns: 2, inputTokens: 900, outputTokens: 40, costUsd: 0.4 }), ...extra });

function usagePage(extra = {}, activity = null) {
  const data = page({ usage: usage(extra) });
  data.activity[0].usage = share({ turns: 3 });
  data.activity[1] = { ...data.activity[1], usage: share(), usageAt: new Date(2026, 11, 3, 10, 42).toISOString() };
  if (activity) data.activity = activity(data.activity);
  return data;
}

test('usage: counts and costs read short, an estimate says so, and no cost reads as a dash', () => {
  assert.deepEqual([null, 0, 980, 12_500, 999_999, 4_500_000, 2_000_000_000].map(usageTokenText), ['—', '0', '980', '12.5k', '1000k', '4.5M', '2B']);
  assert.equal(usageCostText(sums({ costUsd: 1.2 })), '$1.20');
  assert.equal(usageCostText(sums({ estimateUsd: 3.4 })), '$3.40 estimate');
  assert.equal(usageCostText(sums({ costUsd: 1.2, estimateUsd: 3.4 })), '$1.20 + $3.40 estimate');
  assert.equal(usageCostText(sums({ costUsd: 0 })), '$0.00');
  assert.equal(usageCostText(sums({ costUsd: 0.004 })), 'under $0.01');
  assert.equal(usageCostText(sums()), '—');
});

test('usage: the totals, per milestone, per slice with the turns without a slice, and per week', () => {
  const model = pageModel(usagePage(), { now: NOW }).blocks.usage;
  assert.equal(model.totalsText, 'In all: 5 turns · 12.5k input · 980 output · 4.5M cache · $1.20 + $3.40 estimate (2 turns without a cost · part of the cost not known)');
  assert.equal(model.sinceText, 'Counted since 18 Nov 2026; earlier turns are not counted.');
  assert.deepEqual(model.columns.map((column) => column.title), ['Turns', 'Input', 'Output', 'Cache', 'Cost']);
  const [milestones, slices, weeks] = model.tables;
  assert.deepEqual(milestones.rows.map((row) => [row.label, row.turns, row.input, row.cost]), [['Beds', '3', '11.7k', '$1.20 + $3.40 estimate']]);
  assert.deepEqual(slices.rows.map((row) => [row.label, row.sub || '', row.turns, row.output, row.cost, row.costNote]), [
    ['s2', 'Slice s2', '3', '980', '$1.20 + $3.40 estimate', ''],
    // Only turns without a cost: the dash, and how many they are.
    ['Without a slice', '', '2', '—', '—', '2 turns without a cost'],
  ]);
  assert.deepEqual(weeks.rows.map((row) => [row.label, row.sub, row.current, row.turns, row.cost, row.costNote]), [
    ['Week of 30 Nov', 'this week', true, '3', '$1.20 + $3.40 estimate', '1 turn without a cost'],
    ['Week of 23 Nov', '', false, '0', '—', ''],
    ['Week of 16 Nov', 'from 18 Nov', false, '2', '—', ''],
  ]);
  const root = render(usagePage());
  const block = root.querySelector('[data-block="usage"]');
  assert.deepEqual([...block.querySelectorAll('caption')].map((node) => node.textContent), ['By milestone', 'By slice', 'By week']);
  const cell = block.querySelector('.project-usage-weeks tbody tr.is-current .project-usage-cost');
  assert.equal(cell.dataset.label, 'Cost');
  assert.equal(cell.textContent, '$1.20 + $3.40 estimate1 turn without a cost');
  assert.ok(block.querySelector('.project-usage-slices tr.is-loose'));
  assert.equal(block.querySelector('.project-usage-weeks tbody tr:last-child .project-usage-sub').textContent, 'from 18 Nov');
});

test('usage: the week counting began in reads "from" that day, this week too', () => {
  const started = usage({ since: '2026-12-01', weeks: [{ week: '2026-11-30', from: '2026-12-01', ...sums({ turns: 1 }) }] });
  const [row] = pageModel(page({ usage: started }), { now: NOW }).blocks.usage.tables.find((table) => table.id === 'weeks').rows;
  assert.deepEqual([row.label, row.sub, row.current], ['Week of 30 Nov', 'this week · from 1 Dec', true]);
});

test('usage: a Grok cost carries its note; without one there is none', () => {
  assert.deepEqual(pageModel(usagePage({ grokEstimate: true }), { now: NOW }).blocks.usage.notes, [USAGE_GROK_NOTE]);
  assert.match(USAGE_GROK_NOTE, /API key can't be told apart/);
  assert.deepEqual(pageModel(usagePage(), { now: NOW }).blocks.usage.notes, []);
  const root = render(usagePage({ grokEstimate: true }));
  assert.equal(root.querySelector('.project-usage-note').textContent, USAGE_GROK_NOTE);
});

test('usage: each relay\'s share; a sleeping one with its last known values and their time, an older one needing a newer OAR', () => {
  const fixed = (value) => (value ? 'at 10:42' : '');
  const model = pageModel(usagePage(), { now: NOW, formatTime: fixed }).blocks.usage;
  assert.deepEqual(model.relays, [
    'This relay: 3 turns · 900 input · 40 output · — cache · $0.40.',
    'lab-relay: asleep, last known values from at 10:42: 2 turns · 900 input · 40 output · — cache · $0.40.',
  ]);
  const older = usagePage({}, (relays) => [relays[0], { ...relays[1], reachable: true, error: undefined, usage: null, usageAt: null, usageMissing: true }]);
  assert.equal(pageModel(older, { now: NOW }).blocks.usage.relays[1], 'lab-relay: usage needs a newer OAR there.');
  const unknown = usagePage({}, (relays) => [relays[0], { ...relays[1], usage: null, usageAt: null }]);
  assert.equal(pageModel(unknown, { now: NOW }).blocks.usage.relays[1], 'lab-relay: asleep, no usage known yet.');
  const cut = usagePage({}, (relays) => [relays[0], { ...relays[1], reachable: true, usage: share({ truncated: true }) }]);
  assert.equal(pageModel(cut, { now: NOW }).blocks.usage.relays[1], 'lab-relay: 2 turns · 900 input · 40 output · — cache · $0.40. Its oldest turns without a slice are left out.');
  // This relay alone: no share lines.
  assert.deepEqual(pageModel(usagePage({}, (relays) => [relays[0]]), { now: NOW }).blocks.usage.relays, []);
  const root = render(usagePage(), { formatTime: fixed });
  assert.equal(root.querySelectorAll('.project-usage-relay').length, 2);
});

test('usage: the time a sleeping relay was last known reads as this browser\'s clock time, with the day once it is not today', () => {
  const at = new Date(2026, 11, 3, 10, 42);
  assert.equal(usageTimeText(at.toISOString(), new Date(2026, 11, 3, 18, 0).getTime()), '10:42');
  assert.equal(usageTimeText(at.toISOString(), new Date(2026, 11, 5, 9, 0).getTime()), '3 Dec, 10:42');
  assert.equal(usageTimeText('', NOW), '');
  assert.equal(usageTimeText('not a time', NOW), '');
});

test('usage: each measure shows only its columns', () => {
  const tokens = pageModel(usagePage({ measure: 'tokens' }), { now: NOW }).blocks.usage;
  assert.deepEqual(tokens.columns.map((column) => column.id), ['turns', 'input', 'output', 'cache']);
  assert.equal(tokens.totalsText, 'In all: 5 turns · 12.5k input · 980 output · 4.5M cache');
  const cost = pageModel(usagePage({ measure: 'cost' }), { now: NOW }).blocks.usage;
  assert.deepEqual(cost.columns.map((column) => column.id), ['turns', 'cost']);
  assert.equal(cost.totalsText, 'In all: 5 turns · $1.20 + $3.40 estimate (2 turns without a cost · part of the cost not known)');
  const root = render(usagePage({ measure: 'cost' }));
  assert.deepEqual([...root.querySelectorAll('.project-usage-slices thead th')].map((node) => node.textContent), ['Slice', 'Turns', 'Cost']);
  const both = pageModel(usagePage(), { now: NOW }).blocks.usage;
  assert.deepEqual(both.columns.map((column) => column.id), ['turns', 'input', 'output', 'cache', 'cost']);
});

test('usage: nothing counted yet says counting starts now; a relay that cannot count says so', () => {
  const none = usage({ since: null, totals: sums(), noSlice: null, milestones: [], slices: [] });
  const model = pageModel(page({ usage: none }), { now: NOW }).blocks.usage;
  assert.equal(model.emptyText, 'No turns counted yet. Counting starts with this version of OAR; earlier turns are not counted.');
  assert.deepEqual([model.totalsText, model.sinceText, model.tables.length], ['', '', 0]);
  assert.equal(pageModel(page({ usage: null }), { now: NOW }).blocks.usage.emptyText, 'Usage is not counted on this relay yet.');
  assert.equal(render(page({ usage: null })).querySelector('[data-block="usage"] .project-usage-empty').textContent, 'Usage is not counted on this relay yet.');
});

test('usage: slice and milestone titles and relay names are text', () => {
  const data = usagePage();
  data.milestones[1].title = HOSTILE;
  data.milestones[1].slices[0].title = HOSTILE;
  data.activity[1].name = HOSTILE;
  const root = render(data, { formatTime: () => '10:42' });
  const block = root.querySelector('[data-block="usage"]');
  assert.equal(block.querySelector('img'), null);
  assert.equal(block.querySelector('.project-usage-milestones .project-usage-label').textContent, HOSTILE);
  assert.equal(block.querySelector('.project-usage-slices .project-usage-sub').textContent, HOSTILE);
  assert.ok([...block.querySelectorAll('.project-usage-relay')].some((node) => node.textContent.startsWith(`${HOSTILE}: asleep`)));
});

test('usage: the tables stack at phone width', async () => {
  const { PROJECT_PAGE_CSS } = await import('./project-page-view.mjs');
  const phone = PROJECT_PAGE_CSS.slice(PROJECT_PAGE_CSS.indexOf('@media (max-width: 640px)'));
  assert.match(phone, /\.project-usage-table thead \{ display: none; \}/);
  assert.match(phone, /\.project-usage-table td::before \{ content: attr\(data-label\)/);
  // A caption left as table-caption would be as narrow as a letter.
  assert.match(phone, /\.project-usage-table caption \{ display: block; \}/);
});

test('usage: on a wide screen the columns line up from table to table', async () => {
  const { PROJECT_PAGE_CSS } = await import('./project-page-view.mjs');
  const wide = PROJECT_PAGE_CSS.slice(0, PROJECT_PAGE_CSS.indexOf('@media'));
  assert.match(wide, /\.project-usage-table \{[^}]*table-layout: fixed;/);
  assert.match(wide, /\.project-usage-table th:first-child \{ width: \d+%; \}/);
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
    // The order: head, its "…", owner line, then what folds.
    assert.deepEqual([...row.children].map((node) => node.className.split(' ')[0]).filter((name) => name !== 'project-slice-owner'), ['project-slice-head', 'project-slice-menu', 'project-slice-body'], key);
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
  assert.ok(row.querySelector(':scope > [data-page-action="slice-menu"]'), 'its "…" still');
  assert.equal(row.querySelector('.project-slice-body, [data-slice-fold], [aria-expanded], .project-slice-fold-warn'), null);
  assert.ok(!row.classList.contains('has-fold'));
  assert.equal(row.querySelector('.project-slice-waits').textContent, 'waits on you');
  assert.equal(row.querySelector('.project-slice-owner [data-page-action="open"]').dataset.sessionId, 'c-soil');
});

test('folded, the head shows the activity mark, state, warning count, key, title and "waits on you"; the owner line and its Open stay outside the head, which holds nothing to click', () => {
  const root = render(foldPage());
  const head = rowOf(root, 's-progress').querySelector('.project-slice-head');
  assert.deepEqual([...head.children].map((node) => node.className), ['project-activity-slot', 'project-slice-chip', 'project-slice-warn', 'project-slice-key', 'project-slice-title']);
  assert.ok(head.querySelector('.project-activity-spinner[aria-label="Active now"]'));
  assert.equal(head.querySelector('.project-slice-warn').textContent, '⚠ 1');
  assert.equal(rowOf(root, 's-implemented').querySelector('.project-slice-head .project-slice-waits').textContent, 'waits on you');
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
  assert.equal(mark('s-implemented').getAttribute('aria-label'), 'Waits on you');
  for (const key of ['s-planned', 's-ready', 's-progress', 's-ok', 's-pending', 's-dropped']) assert.equal(mark(key), null, key);
  assert.match(PROJECT_PAGE_CSS, /button\.project-slice-head\[aria-expanded="true"\] \.project-slice-fold-warn \{ display: none; \}/);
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
  assert.deepEqual([...readUnfoldedSlices(store, 'instance-lab', 'prj_walnut')], [], 'another relay');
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
  assert.deepEqual(kept('prj_walnut', 'instance-lab'), {}, 'another relay');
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

// ─── Finished milestones hidden ─────────────────────────────────────────────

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
const hideButton = (root) => root.querySelector('.project-page-head > button.project-page-hide-finished');

test('hide finished: off by default, every milestone shown; on, the closed ones go, an open one with every slice verified stays, and the button counts them', () => {
  const off = renderProjectPage(doc, finishedPage(), { now: NOW });
  assert.deepEqual(shownMilestones(off), ['mil_1', 'mil_2', 'mil_3', 'mil_4']);
  const offButton = hideButton(off);
  assert.ok(offButton, 'the button sits in the head');
  assert.equal(offButton.type, 'button');
  assert.equal(offButton.getAttribute('aria-pressed'), 'false');
  assert.equal(offButton.dataset.pageAction, 'hide-finished');
  assert.equal(offButton.textContent, 'Hide finished');

  const on = renderProjectPage(doc, finishedPage(), { now: NOW, hideFinished: true });
  assert.deepEqual(shownMilestones(on), ['mil_2', 'mil_3'], 'Paths stays: open, though all its slices are verified');
  const onButton = hideButton(on);
  assert.equal(onButton.getAttribute('aria-pressed'), 'true');
  assert.equal(onButton.textContent, 'Hide finished · 2 hidden');
  assert.match(onButton.title, /\(2\)/);

  // View only: the project's and the milestones' figures are the same.
  const offModel = pageModel(finishedPage(), { now: NOW });
  const onModel = pageModel(finishedPage(), { now: NOW, hideFinished: true });
  assert.deepEqual(onModel.progress, offModel.progress);
  assert.deepEqual(onModel.blocks.usage, offModel.blocks.usage);
  assert.deepEqual(onModel.blocks.milestones.milestones.map((m) => [m.id, m.progress, m.hidden]),
    offModel.blocks.milestones.milestones.map((m) => [m.id, m.progress, m.id === 'mil_1' || m.id === 'mil_4']));
  assert.equal(on.querySelector('.project-page-head .project-progress-label').textContent, off.querySelector('.project-page-head .project-progress-label').textContent);
});

test('hide finished: a milestone shown anyway (a slice in it was asked for) stays and is not counted; a parked one is not finished', () => {
  const filter = finishedFilter(finishedPage().milestones, { hideFinished: true, shownAnyway: ['mil_1'] });
  assert.deepEqual([...filter.hidden], ['mil_4']);
  assert.equal(filter.count, 1);
  assert.equal(filter.countText, '1 hidden');
  const root = renderProjectPage(doc, finishedPage(), { now: NOW, hideFinished: true, shownAnyway: new Set(['mil_1']) });
  assert.deepEqual(shownMilestones(root), ['mil_1', 'mil_2', 'mil_3']);
  assert.equal(hideButton(root).textContent, 'Hide finished · 1 hidden');

  const parked = { ...finishedPage() };
  parked.milestones = parked.milestones.map((m) => (m.id === 'mil_3' ? { ...m, state: 'parked' } : m));
  assert.deepEqual(shownMilestones(renderProjectPage(doc, parked, { now: NOW, hideFinished: true })), ['mil_2', 'mil_3']);
  assert.deepEqual([...finishedFilter(parked.milestones, { hideFinished: false }).hidden], [], 'off hides nothing');
  assert.equal(finishedFilter(parked.milestones).countText, '');
});

test('hide finished: the slice asked for finds its milestone by id or key', () => {
  assert.equal(milestoneOfSlice(finishedPage(), 'slc_s1'), 'mil_1');
  assert.equal(milestoneOfSlice(finishedPage(), 's4'), 'mil_3');
  assert.equal(milestoneOfSlice(finishedPage(), 'slc_nope'), '');
  assert.equal(milestoneOfSlice(finishedPage(), ''), '');
  assert.equal(milestoneOfSlice(null, 'slc_s1'), '');
});

test('hide finished: no button while no milestone is closed and it is off; on, it stays to be turned off; every milestone hidden says so', () => {
  const open = page();
  open.milestones = open.milestones.filter((m) => m.state !== 'closed');
  assert.equal(hideButton(renderProjectPage(doc, open, { now: NOW })), null);
  const onOpen = renderProjectPage(doc, open, { now: NOW, hideFinished: true });
  assert.equal(hideButton(onOpen).textContent, 'Hide finished · 0 hidden');

  const closed = page();
  closed.milestones = closed.milestones.filter((m) => m.state === 'closed');
  const all = renderProjectPage(doc, closed, { now: NOW, hideFinished: true });
  assert.deepEqual(shownMilestones(all), []);
  assert.equal(all.querySelector('.project-page-milestones .project-page-empty').textContent, 'Every milestone is finished and hidden.');
  assert.equal(pageModel(closed, { now: NOW }).blocks.milestones.emptyText, '');
});

test('hide finished: its look is a pressed toggle with a focus ring, a finger\'s size on a phone', () => {
  assert.match(PROJECT_PAGE_CSS, /\.project-page-hide-finished\[aria-pressed="true"\]/);
  assert.match(PROJECT_PAGE_CSS, /\.project-page-hide-finished:focus-visible/);
  assert.match(PROJECT_PAGE_CSS, /\.project-page-hide-finished \{ min-height: 44px; \}/);
});

test('hide finished: the choice is off by default, kept per relay and project, off drops the entry, the least recent projects dropped past the limit', () => {
  const store = memoryStorage();
  const key = (projectId, relayId = SELF) => `${HIDE_FINISHED_PREFIX}${relayId}.${projectId}`;
  assert.equal(readHideFinished(store, SELF, 'prj_walnut'), false, 'off by default');
  writeHideFinished(store, SELF, 'prj_walnut', true, 1000);
  assert.equal(readHideFinished(store, SELF, 'prj_walnut'), true);
  assert.deepEqual(JSON.parse(store.getItem(key('prj_walnut'))), { on: true, at: 1000 });
  assert.equal(readHideFinished(store, SELF, 'prj_other'), false, 'another project');
  assert.equal(readHideFinished(store, 'instance-lab', 'prj_walnut'), false, 'another relay');
  assert.equal(readHideFinished(store, '', 'prj_walnut'), false, 'no relay id is not this one');
  assert.deepEqual([...readMilestoneFolds(store, SELF, 'prj_walnut')], [], 'apart from the folds');
  writeHideFinished(store, SELF, 'prj_walnut', false, 1001);
  assert.equal(store.getItem(key('prj_walnut')), null, 'off: no entry');

  writeHideFinished(store, SELF, 'prj_walnut', true, 2000);
  writeMilestoneFold(store, SELF, 'prj_walnut', 'mil_1', true, 1);
  for (let i = 0; i < HIDE_FINISHED_MAX + 10; i += 1) writeHideFinished(store, SELF, `prj_${i}`, true, 3000 + i);
  assert.equal([...store.map.keys()].filter((name) => name.startsWith(HIDE_FINISHED_PREFIX)).length, HIDE_FINISHED_MAX);
  assert.equal(readHideFinished(store, SELF, 'prj_walnut'), false, 'the least recent went first');
  assert.deepEqual(Object.fromEntries(readMilestoneFolds(store, SELF, 'prj_walnut')), { mil_1: true }, 'the folds are not counted');

  store.setItem(key('prj_bad'), '{not json');
  assert.equal(readHideFinished(store, SELF, 'prj_bad'), false);
  store.setItem(key('prj_odd'), JSON.stringify({ on: 'yes' }));
  assert.equal(readHideFinished(store, SELF, 'prj_odd'), false, 'only true is on');
});

test('hide finished: storage that throws keeps nothing and throws nothing; a key\'s choice moves to the id', () => {
  const refuse = () => { throw new Error('quota'); };
  const broken = { get length() { return refuse(); }, key: refuse, getItem: refuse, setItem: refuse, removeItem: refuse };
  assert.equal(readHideFinished(broken, SELF, 'prj_walnut'), false);
  assert.doesNotThrow(() => writeHideFinished(broken, SELF, 'prj_walnut', true));
  assert.equal(readHideFinished(null, SELF, 'prj_walnut'), false);
  assert.doesNotThrow(() => writeHideFinished(null, SELF, 'prj_walnut', true));

  const store = memoryStorage();
  writeHideFinished(store, SELF, 'walnut', true, 1000);
  moveProjectEntries(store, SELF, 'walnut', 'prj_walnut');
  assert.equal(readHideFinished(store, SELF, 'prj_walnut'), true);
  assert.equal(readHideFinished(store, SELF, 'walnut'), false, 'the key entry is gone');
  assert.deepEqual(JSON.parse(store.getItem(`${HIDE_FINISHED_PREFIX}${SELF}.prj_walnut`)), { on: true, at: 1000 });
  writeHideFinished(store, SELF, 'walnut', true, 500);
  moveProjectEntries(store, SELF, 'walnut', 'prj_walnut');
  assert.deepEqual(JSON.parse(store.getItem(`${HIDE_FINISHED_PREFIX}${SELF}.prj_walnut`)), { on: true, at: 1000 }, 'the id\'s own entry stays as it was');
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
  assert.equal(pending.textContent, 'merged?');
  assert.match(pending.getAttribute('aria-label'), /check pending/);
  assert.equal(rowOf(root, 's-pending').querySelector('.project-slice-merged'), null);
});
