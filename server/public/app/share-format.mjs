// Text for Settings → Sharing: a share row's detail line and an access log
// entry. DOM-free so it is unit-testable.

import { fmtAgo, fmtDate, t, tp } from './i18n-core.mjs';

/**
 * A browser's or a secret's "last used": RC3's formatRelativeTime steps
 * (fmtAgo 'round').
 */
export function relayAgo(value, now = Date.now()) {
  return fmtAgo(value, 'round', { now });
}

// A share's ages: the steps of a preview's age (fmtAgo 'floor').
const age = (iso, now) => fmtAgo(iso, 'floor', { now });

/** "shared 3 d ago · new link 2 h ago · last opened 5 min ago · 4 opens · 2 viewers" */
export function describeShare(share, now = Date.now()) {
  const parts = [];
  const since = age(share?.sharedSince, now);
  if (since) parts.push(t('security.share.shared', 'shared {when}', { when: since }));
  const renewed = age(share?.renewedAt, now);
  if (renewed) parts.push(t('security.share.renewed', 'new link {when}', { when: renewed }));
  const opened = age(share?.lastOpenedAt, now);
  parts.push(opened
    ? t('security.share.lastOpened', 'last opened {when}', { when: opened })
    : t('security.share.neverOpened', 'never opened'));
  const opens = Math.max(0, Math.trunc(Number(share?.openCount) || 0));
  const viewers = Math.max(0, Math.trunc(Number(share?.viewerCount) || 0));
  parts.push(tp('security.share.opens', { one: '{count} open', other: '{count} opens' }, { count: opens }));
  parts.push(tp('security.share.viewers', { one: '{count} viewer', other: '{count} viewers' }, { count: viewers }));
  if (share?.archived) parts.push(t('security.share.archived', 'archived'));
  return parts.join(' · ');
}

/** "16 Oct 2026, 14:05 · DE · 203.0.113.7 · viewer 1a2b3c4d" */
export function describeShareOpen(open, { locale } = {}) {
  const parts = [];
  const at = Date.parse(String(open?.openedAt || ''));
  if (Number.isFinite(at)) {
    // The format locale: an English UI keeps the browser's (RC3's toLocaleString()).
    parts.push(locale ? new Date(at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) : fmtDate(at, 'dateTime'));
  }
  if (open?.country) parts.push(String(open.country));
  parts.push(open?.ip ? String(open.ip) : t('security.share.noIp', 'IP not stored'));
  if (open?.viewer) parts.push(t('security.share.viewer', 'viewer {id}', { id: open.viewer }));
  return parts.join(' · ');
}
