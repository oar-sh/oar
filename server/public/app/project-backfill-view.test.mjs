import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { BACKFILL_KIND } from '../../services/project-backfill-card.mjs';
import { BACKFILL_DONE_TEXT, INBOX_BACKFILL_KIND, backfillDoneText, backfillSummary, buildBackfillItem } from './project-backfill-view.mjs';
import { buildInboxCard, canAnswerThere, inboxItemLine } from './inbox-view.mjs';
import { tEn } from './i18n-test-helper.mjs';

const NOW = Date.parse('2026-03-02T12:00:00.000Z');
const doc = new JSDOM('<!doctype html><body></body>').window.document;
const SELF = { id: 'self', name: 'bench-relay', self: true, reachable: true };
const OTHER = { id: 'relay-b', name: 'relay B', self: false, reachable: true };
const SHA = 'a'.repeat(40);

function backfill(extra = {}) {
  return {
    id: 'bkf_walnut01',
    kind: 'project_backfill',
    status: 'pending',
    session: { id: 'conv-bf', title: 'History pass', startedBy: 'agent' },
    question: 'Book 2 shipped slices in Walnut?',
    projectId: 'prj_walnut',
    projectKey: 'walnut',
    projectName: 'Walnut',
    version: 2,
    slices: [
      { milestone: 'm1', key: 'parser', title: 'Split the parser', state: 'merged', commit: SHA, branch: 'feat/parser', note: 'shipped in 0.1' },
      { milestone: 'm2', key: 'cache', title: 'Cache the index', state: 'implemented', commit: 'b'.repeat(40), branch: null, note: null },
    ],
    proposedBy: { relayId: 'relay-self', relayName: 'bench-relay', conversationId: 'conv-bf' },
    proposedByText: 'History pass',
    createdAt: new Date(NOW - 120_000).toISOString(),
    ...extra,
  };
}

test('the backfill card lists every slice with its commit, who proposed it, Confirm and Discard', () => {
  assert.equal(INBOX_BACKFILL_KIND, BACKFILL_KIND);
  const card = buildInboxCard(doc, backfill(), { relay: SELF, now: NOW });
  assert.deepEqual({ ...card.dataset }, { itemId: 'bkf_walnut01', kind: 'project_backfill', relayId: 'self', status: 'pending' });
  assert.equal(card.querySelector('.inbox-item-kind').textContent, tEn('inbox.backfill.label'));
  assert.equal(card.querySelector('.inbox-item-header').textContent, 'Project Walnut');
  assert.equal(card.querySelector('p.inbox-item-question').textContent, 'Book 2 shipped slices in Walnut?');
  assert.match(card.querySelector('.inbox-backfill-summary').textContent, /^2 slices in 2 milestones, 1 merged\. Nothing counts until you confirm/);
  const rows = [...card.querySelectorAll('li.inbox-backfill-slice')];
  assert.deepEqual(rows.map((row) => [
    row.dataset.key,
    row.querySelector('.inbox-backfill-key').textContent,
    row.querySelector('.inbox-backfill-title').textContent,
    row.querySelector('.inbox-backfill-state').textContent,
    row.querySelector('.inbox-backfill-sha').textContent,
    row.querySelector('.inbox-backfill-sha').title,
    row.querySelector('.inbox-backfill-branch')?.textContent ?? null,
    row.querySelector('.inbox-backfill-note')?.textContent ?? null,
  ]), [
    ['parser', 'm1 / parser', 'Split the parser', 'merged', 'aaaaaaaaaaaa', SHA, 'feat/parser', 'shipped in 0.1'],
    ['cache', 'm2 / cache', 'Cache the index', 'implemented', 'bbbbbbbbbbbb', 'b'.repeat(40), null, null],
  ]);
  assert.equal(card.querySelector('.inbox-item-session').textContent, 'Proposed by History pass on this relay');
  assert.deepEqual([...card.querySelectorAll('.inbox-backfill-actions button')].map((node) => [node.textContent, node.dataset.inboxAction, node.dataset.itemId, node.dataset.projectId, node.dataset.version]), [
    [tEn('common.action.confirm'), 'backfill-confirm', 'bkf_walnut01', 'prj_walnut', '2'],
    [tEn('common.action.discard'), 'backfill-discard', 'bkf_walnut01', 'prj_walnut', '2'],
  ]);
  assert.equal(inboxItemLine(backfill()), 'Book 2 shipped slices in Walnut?');
  assert.equal(canAnswerThere(backfill(), OTHER), false);
  assert.deepEqual(Object.keys(BACKFILL_DONE_TEXT), ['confirm', 'discard']);
});

test('the toast after an answer says what the commit checks found, never "checked" for a pending one', () => {
  const done = (slices) => backfillDoneText('confirm', { ok: true, slices });
  const s = (filed, check, merged = check === 'ok') => ({ key: 'k', state: 'implemented', filed, merged, ...(check ? { check } : {}) });
  assert.equal(backfillDoneText('discard', { ok: true, count: 3 }), tEn('projects.backfill.discarded'));
  assert.equal(done([s('merged', 'ok'), s('merged', 'ok')]), 'Confirmed: 2 slices booked; 2 commits found on the target branch.');
  assert.equal(done([s('merged', 'pending', true)]), 'Confirmed: 1 slice booked; 1 check still pending.');
  assert.equal(done([s('merged', 'ok'), s('merged', 'pending', true), s('merged', 'pending', true), s('merged', 'missing'), s('merged', 'not_on_target'), s('merged', null), s('implemented', null)]),
    'Confirmed: 7 slices booked; 1 commit found on the target branch, 2 checks still pending, 2 commits not found on the target branch, 1 commit not checked.');
  assert.equal(done([s('implemented', null), s('implemented', null)]), 'Confirmed: 2 slices booked; none was merged, so no commit was checked.');
  for (const text of [done([s('merged', 'pending', true)]), done([s('merged', 'missing')]), done([s('merged', null)])]) {
    assert.doesNotMatch(text, /commits? checked|\d+ commits? found on the target/, text);
  }
  // An answer without its slices (an older relay): no claim about checks.
  assert.equal(backfillDoneText('confirm', { ok: true }), tEn('projects.backfill.confirmed'));
  assert.equal(backfillDoneText('confirm', null), BACKFILL_DONE_TEXT.confirm);
});

test("the agent's titles, notes and branches go into the card as text only", () => {
  const evil = '<img src=x onerror="alert(1)"><b>bold</b>';
  const card = buildBackfillItem(doc, backfill({
    projectName: evil,
    question: evil,
    session: { id: 'conv-bf', title: evil },
    slices: [{ milestone: evil, key: 'k1', title: evil, state: 'merged', commit: SHA, branch: evil, note: `${evil}\u202Eflip` }],
  }), { relay: SELF });
  assert.equal(card.querySelector('img'), null);
  assert.equal(card.querySelector('b'), null);
  assert.equal(card.querySelector('a'), null, 'no link anywhere on the card');
  assert.equal(card.querySelector('.inbox-backfill-title').textContent, evil);
  assert.equal(card.querySelector('.inbox-backfill-branch').textContent, evil);
  assert.equal(card.querySelector('.inbox-backfill-note').textContent, `${evil}flip`);
});

test("a backfill card that is not this relay's own, or no longer pending, has no buttons", () => {
  const there = buildBackfillItem(doc, backfill(), { relay: OTHER });
  assert.equal(there.querySelector('.inbox-backfill-actions'), null);
  assert.equal(there.querySelector('.inbox-item-session').textContent, 'Proposed by History pass');
  const done = buildBackfillItem(doc, backfill({ status: 'answered' }), { relay: SELF });
  assert.equal(done.querySelector('.inbox-backfill-actions'), null);
});

test('the summary counts slices, milestones and merged ones', () => {
  assert.equal(backfillSummary([]), '0 slices in 0 milestones');
  assert.equal(backfillSummary([{ milestone: 'm1', state: 'implemented' }]), '1 slice in 1 milestone');
  assert.equal(backfillSummary([{ milestone: 'm1', state: 'merged' }, { milestone: 'm1', state: 'merged' }]), '2 slices in 1 milestone, 2 merged');
});
