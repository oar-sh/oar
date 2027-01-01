import test from 'node:test';
import assert from 'node:assert/strict';

import { escapeRe, tEn } from './i18n-test-helper.mjs';
import { describeShare, describeShareOpen, relayAgo } from './share-format.mjs';
import { setActiveLocale } from './i18n-core.mjs';

const minAgo = (count) => tEn('common.ago.floor.min', { count });
const hAgo = (count) => tEn('common.ago.floor.h', { count });
const dAgo = (count) => tEn('common.ago.floor.d', { count });
const JUST_NOW = tEn('common.ago.floor.justNow');
const roundMin = (count) => tEn('common.ago.round.min', { count });
const roundH = (count) => tEn('common.ago.round.h', { count });
const roundD = (count) => tEn('common.ago.round.d', { count });
const ROUND_JUST_NOW = tEn('common.ago.round.justNow');

const NOW = Date.parse('2026-10-16T12:00:00.000Z');

test('a share row says when it was shared, renewed and opened, and how often', () => {
  assert.equal(describeShare({
    sharedSince: '2026-10-13T12:00:00.000Z',
    renewedAt: '2026-10-16T10:00:00.000Z',
    lastOpenedAt: '2026-10-16T11:55:00.000Z',
    openCount: 4,
    viewerCount: 1,
  }, NOW), [
    tEn('security.share.shared', { when: dAgo(3) }),
    tEn('security.share.renewed', { when: hAgo(2) }),
    tEn('security.share.lastOpened', { when: minAgo(5) }),
    tEn('security.share.opens', { count: 4 }),
    tEn('security.share.viewers', { count: 1 }),
  ].join(' · '));
  assert.equal(describeShare({ sharedSince: '2026-10-16T11:59:30.000Z', openCount: 1, viewerCount: 0, archived: true }, NOW),
    [
      tEn('security.share.shared', { when: JUST_NOW }),
      tEn('security.share.neverOpened'),
      tEn('security.share.opens', { count: 1 }),
      tEn('security.share.viewers', { count: 0 }),
      tEn('security.share.archived'),
    ].join(' · '));
});

test('a share row keeps its own steps: floored, hours up to 48 h, then days', () => {
  const ago = (ms) => describeShare({ sharedSince: new Date(NOW - ms).toISOString() }, NOW).split(' · ')[0];
  assert.equal(ago(59_000), tEn('security.share.shared', { when: JUST_NOW }));
  assert.equal(ago(59 * 60_000 + 59_000), tEn('security.share.shared', { when: minAgo(59) }));
  assert.equal(ago(47 * 3_600_000 + 59 * 60_000), tEn('security.share.shared', { when: hAgo(47) }));
  assert.equal(ago(71 * 3_600_000), tEn('security.share.shared', { when: dAgo(2) }));
});

test('a browser\'s or secret\'s time keeps the rounded steps: just now under 45 s, min, h under 24, then d', () => {
  const at = (ms) => relayAgo(new Date(NOW - ms).toISOString(), NOW);
  assert.equal(at(44_000), ROUND_JUST_NOW);
  assert.equal(at(45_000), roundMin(1));
  assert.equal(at(45 * 60_000), roundMin(45));
  assert.equal(at(3 * 3_600_000), roundH(3));
  assert.equal(at(36 * 3_600_000), roundD(2));
  assert.equal(relayAgo(null, NOW), tEn('common.ago.round.never'));
  assert.equal(relayAgo('not a date', NOW), tEn('common.ago.round.unknown'));
});

test('an access log entry names time, country, address and viewer', () => {
  const text = describeShareOpen({ openedAt: '2026-10-16T11:55:00.000Z', country: 'DE', ip: '203.0.113.10', viewer: '1a2b3c4d' }, { locale: 'en-GB' });
  assert.match(text, /2026/);
  assert.match(text, new RegExp(`${escapeRe(` · DE · 203.0.113.10 · ${tEn('security.share.viewer', { id: '1a2b3c4d' })}`)}$`));
  assert.match(describeShareOpen({ openedAt: '2026-10-16T11:55:00.000Z', ip: null }), new RegExp(`${escapeRe(` · ${tEn('security.share.noIp')}`)}$`));
});

test('an access log time follows the browser locale in an English UI, as in RC3, and the UI locale otherwise', (t) => {
  t.after(() => setActiveLocale('en'));
  const day = () => describeShareOpen({ openedAt: '2026-10-16T11:55:00.000Z' }).split(' · ')[0];
  setActiveLocale('en', {}, 'de-DE');
  assert.match(day(), /^16\.10\.2026, /);
  setActiveLocale('en', {}, 'en-US');
  assert.match(day(), /^Oct 16, 2026, /);
  setActiveLocale('de', {}, 'en-US');
  assert.match(day(), /^16\.10\.2026, /);
});
