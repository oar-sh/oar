import test from 'node:test';
import assert from 'node:assert/strict';
import { tEn } from './i18n-test-helper.mjs';

import { archiveConfirmationFor } from './archive-confirm.mjs';

test('an offline chat archives at once', () => {
  assert.equal(archiveConfirmationFor({ visualState: 'offline' }), null);
  assert.equal(archiveConfirmationFor({}), null);
  assert.equal(archiveConfirmationFor(), null);
});

test('a green chat with an idle process asks first', () => {
  const confirmation = archiveConfirmationFor({ visualState: 'ready' });
  assert.equal(confirmation.reason, 'active');
  assert.equal(confirmation.message, tEn('sidebar.archive.activeMessage'));
  assert.equal(archiveConfirmationFor({ visualState: ' Ready ' })?.reason, 'active');
});

test('a chat with a running turn asks first, whatever its row shows', () => {
  for (const visualState of ['ready', 'offline', 'question', 'error', '']) {
    assert.equal(archiveConfirmationFor({ visualState, running: true })?.reason, 'running');
  }
  assert.equal(archiveConfirmationFor({ running: true }).message, tEn('sidebar.archive.runningMessage'));
});

test('the other row states are not green and archive at once', () => {
  assert.equal(archiveConfirmationFor({ visualState: 'question' }), null);
  assert.equal(archiveConfirmationFor({ visualState: 'error' }), null);
});

test('an archived chat never asks (unarchive is not guarded)', () => {
  assert.equal(archiveConfirmationFor({ archived: true, visualState: 'ready', running: true }), null);
});

test('only a real true counts as running', () => {
  assert.equal(archiveConfirmationFor({ running: 'yes' }), null);
  assert.equal(archiveConfirmationFor({ running: 1 }), null);
});

test('unanswered cards: counted from the session\'s asks, worded for one or many, and the archive\'s body for the choice', async () => {
  const { archiveCardsBody, archiveCardsWarning, openCardCount } = await import('./archive-confirm.mjs');
  const payload = { asks: [
    { status: 'pending', conversationId: 'conv-a' },
    { status: 'pending', conversationId: 'conv-other' },
    { status: 'answered', conversationId: 'conv-a' },
  ] };
  assert.equal(openCardCount(payload, 'conv-a'), 1);
  assert.equal(openCardCount(null, 'conv-a'), 0);
  assert.equal(archiveCardsWarning({ count: 0 }), null);
  const one = archiveCardsWarning({ count: 1 });
  assert.equal(one.message, tEn('sidebar.archive.cardsMessage', { count: 1 }));
  assert.deepEqual([one.keepLabel, one.withdrawLabel], [tEn('sidebar.archive.keep', { count: 1 }), tEn('sidebar.archive.withdraw', { count: 1 })]);
  const many = archiveCardsWarning({ count: 3, confirmation: archiveConfirmationFor({ visualState: 'ready' }) });
  assert.equal(many.message, tEn('sidebar.archive.cardsMessage', { count: 3 }));
  assert.equal(many.details[0], tEn('sidebar.archive.activeMessage'));
  assert.equal(many.details.at(-1), tEn('sidebar.archive.cardsChoice', { count: 3 }));
  assert.notEqual(one.details.at(-1), many.details.at(-1), 'one card and many read differently');
  assert.deepEqual(archiveCardsBody('withdraw'), { asks: 'withdraw' });
  assert.deepEqual(archiveCardsBody('keep'), { asks: 'keep' });
  assert.deepEqual(archiveCardsBody(''), {});
});
