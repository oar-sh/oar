import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  LAST_SEEN_MAX,
  LAST_SEEN_PREFIX,
  PROJECT_PAGE_BLOCKS,
  pageModel,
  readLastSeen,
  renderProjectPage,
  writeLastSeen,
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
    assert.equal(root.querySelector('[data-inbox-action], [data-page-action="check-again"], textarea, input'), null, reason);
    assert.ok(root.querySelector('[data-item-id="ver_1"]'), 'the verification is still listed, as text');
  }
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
