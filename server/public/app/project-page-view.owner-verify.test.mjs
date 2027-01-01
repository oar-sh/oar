import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { pageModel, renderProjectPage, sliceMenuItems, verifyDialogNode } from './project-page-view.mjs';
import { tEn } from './i18n-test-helper.mjs';

// The owner's "Mark verified…": the slice menu's item, its dialog, the
// slice's line and the history line, without the page.
const { document: doc } = new JSDOM('<!doctype html><body></body>').window;
const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const AT = '2026-12-03T11:00:00.000Z';
const HOSTILE = '<img src=x onerror="window.hit=1">Looked at it';

function slice(key, extra = {}) {
  return { id: `slc_${key}`, key, title: `Slice ${key}`, state: 'planned', version: 1, claimed: null, verified: null, commitCheck: 'none', awaitingOwner: false, ...extra };
}

function page(slices, entries = []) {
  return {
    relay: { id: 'instance-bench' },
    project: { id: 'prj_walnut', key: 'walnut', name: 'Walnut', state: 'active', pausedUntil: null, archived: false },
    readOnly: false,
    readOnlyReason: null,
    progress: { verified: 0, total: slices.length, dropped: 0, pendingChecks: 0, label: '' },
    currentMilestoneId: 'mil_1',
    milestones: [{ id: 'mil_1', key: 'm1', title: 'Beds', state: 'open', progress: { verified: 0, total: slices.length, dropped: 0, label: '' }, slices }],
    links: [],
    groups: [],
    verifications: [],
    activity: [],
    history: { entries, before: null, more: false },
    moveStuck: null,
  };
}

test('the slice menu offers "Mark verified…" for an implemented, in-progress or ready slice, when the page may write it', () => {
  const labels = (state, verify = true) => sliceMenuItems({ state, verify }).map((item) => item.label);
  for (const state of ['implemented', 'in_progress', 'ready']) assert.ok(labels(state).includes(tEn('project.sliceMenu.verify')), state);
  for (const state of ['planned', 'verified', 'dropped']) assert.equal(labels(state).includes(tEn('project.sliceMenu.verify')), false, state);
  assert.equal(labels('implemented', false).includes(tEn('project.sliceMenu.verify')), false, 'not without verify');
  assert.deepEqual(labels('implemented').slice(0, 2), [tEn('project.sliceMenu.edit'), tEn('project.sliceMenu.verify')]);
});

test('the dialog: an optional note up to 4000 characters, the commit filled in and editable; the key is text', () => {
  const dialog = verifyDialogNode(doc, { sliceKey: '<b>s1</b>', state: 'implemented', commit: 'abc1234', repo: true });
  assert.equal(dialog.tagName, 'DIALOG');
  assert.equal(dialog.querySelector('b'), null);
  assert.equal(dialog.querySelector('#project-verify-title').textContent, 'Mark <b>s1</b> verified');
  const note = dialog.querySelector('textarea[name="note"]');
  assert.deepEqual([note.required, note.maxLength], [false, 4000]);
  const commit = dialog.querySelector('input[name="commit"]');
  assert.deepEqual([commit.value, commit.readOnly, commit.disabled], ['abc1234', false, false]);
  assert.match(dialog.textContent, /checked on the slice's target branch first/);
  assert.doesNotMatch(dialog.textContent, /no implementer handed it in/);
  assert.ok([...dialog.querySelectorAll('button')].some((button) => button.textContent === tEn('project.verifyDialog.submit') && button.type === 'submit'));
  const early = verifyDialogNode(doc, { sliceKey: 's2', state: 'in_progress', repo: false });
  assert.match(early.textContent, /no implementer handed it in/);
  assert.match(early.textContent, /no commit check runs/);
});

test('a slice verified by the owner says so on its own line, and past a failed check; an agent\'s verify does not', () => {
  const data = page([
    slice('s1', { state: 'verified', verified: { byOwner: true, commit: 'abc1234', note: HOSTILE } }),
    slice('s2', { state: 'verified', verified: { byOwner: true, overridden: true, commit: 'def5678', note: '', check: { result: 'missing', evidence: 'the commit is not in the repository' } }, commitCheck: 'missing' }),
    slice('s3', { state: 'verified', verified: { by: { kind: 'agent' }, commit: 'aaa1111', note: 'ran it' } }),
  ]);
  const root = renderProjectPage(doc, data, { now: NOW });
  const line = (key) => root.querySelector(`[data-slice-id="slc_${key}"] .project-slice-verified-by`)?.textContent ?? null;
  assert.equal(line('s1'), tEn('project.slice.verifiedByOwner'));
  assert.equal(line('s2'), tEn('project.slice.verifiedByOwnerPast'));
  assert.equal(line('s3'), null);
  assert.equal(root.querySelector('img'), null, 'the note makes no element');
});

test('the history line: verified by the owner, the check it went past, and the note as text', () => {
  const entries = [
    { seq: 1, at: AT, action: 'slice.state', who: 'owner', sliceId: 'slc_s1', before: { state: 'implemented' }, after: { state: 'verified', byOwner: true, note: HOSTILE } },
    { seq: 2, at: AT, action: 'slice.state', who: 'owner', sliceId: 'slc_s2', before: { state: 'implemented' }, after: { state: 'verified', byOwner: true, checkOverridden: 'missing', note: true } },
    { seq: 3, at: AT, action: 'slice.state', who: 'home_agent', sliceId: 'slc_s3', before: { state: 'implemented' }, after: { state: 'verified', note: true } },
  ];
  const data = page([slice('s1', { state: 'verified' }), slice('s2', { state: 'verified' }), slice('s3', { state: 'verified' })], entries);
  const texts = pageModel(data, { now: NOW }).blocks.changes.rows.map((row) => row.text);
  assert.equal(texts.length, 3);
  assert.equal(texts[2], `s1: Implemented → Verified, verified by the owner: ${HOSTILE}`);
  assert.match(texts[1], /^s2: Implemented → Verified, verified by the owner, verified anyway \(its commit was [^)]+\)$/);
  assert.equal(texts[0], 's3: Implemented → Verified');
  const root = renderProjectPage(doc, data, { now: NOW });
  assert.equal(root.querySelector('img'), null);
  assert.ok([...root.querySelectorAll('.project-page-change-text')].some((node) => node.textContent.endsWith(HOSTILE)));
});
