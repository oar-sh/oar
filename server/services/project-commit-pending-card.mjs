'use strict';

// The owner's card for verified slices whose commit check is still pending
// (the warning commit_pending, project-warnings.mjs): one Inbox item per
// project of this relay, listing those slices. It is the warnings' view: it
// comes and goes with them, and nothing dismisses it. Each slice offers
// Check again (the project page's route) and Reopen (the page's dialog). A
// paired relay's Inbox shows it read-only, to open here.
//
// Every text is the project's or an agent's: it goes out as data, clipped to
// the service's limits, and the browser shows it as plain text.

import { PROJECT_LIMITS } from './project-service.mjs';
import { PROJECT_OUTBOX_LIMITS } from './project-outbox.mjs';

export const COMMIT_PENDING_KIND = 'commit_pending';
// The slices one item lists; the rest are counted.
export const COMMIT_PENDING_SLICES_MAX = 20;
// At most this many projects' items in one Inbox.
export const COMMIT_PENDING_ITEMS_MAX = 100;
// Why the item's Check again is off for a slice (Reopen stays).
export const CHECK_AGAIN_OFF = Object.freeze({
  expired: 'The re-check ran its week and ended.',
  no_checkout: 'The relay that checked has no checkout of the repo, so a check cannot answer.',
  no_relay: 'No relay is named for the check, so it cannot run again.',
});
const SHORT_TEXT = 200;

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function clip(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function toText(value) {
  return String(value ?? '').trim();
}

function ms(value) {
  const parsed = Date.parse(value ?? '');
  return Number.isNaN(parsed) ? null : parsed;
}

/** Why Check again is off for a verified slice with a pending check, or null. */
export function checkAgainOff(slice, { now = Date.now(), keepMs = PROJECT_OUTBOX_LIMITS.recheckKeepMs } = {}) {
  const verified = asObject(slice?.verified);
  const check = asObject(verified.check);
  const at = ms(verified.at);
  if (at != null && now - at >= keepMs) return 'expired';
  if (toText(check.reason) === 'no_checkout') return 'no_checkout';
  if (!toText(check.relayId)) return 'no_relay';
  return null;
}

/**
 * The Inbox item of a project (a read view with its warnings attached), or
 * null when no slice has commit_pending. `createdAt` is the newest
 * warning's start, so a slice that joins brings the item up again.
 * `forRemote`: what a paired relay's Inbox shows, to open here: the
 * project and the slices' keys, never ids, the check's details or anything
 * that acts.
 */
export function commitPendingItem(view, { forRemote = false, now = Date.now() } = {}) {
  const project = asObject(view?.project);
  const pending = [];
  for (const milestone of Array.isArray(view?.milestones) ? view.milestones : []) {
    for (const slice of Array.isArray(milestone?.slices) ? milestone.slices : []) {
      const warning = (Array.isArray(slice?.warnings) ? slice.warnings : []).find((item) => item?.kind === COMMIT_PENDING_KIND);
      if (warning) pending.push({ slice, since: toText(warning.since) || null });
    }
  }
  if (!pending.length) return null;
  pending.sort((a, b) => String(b.since || '').localeCompare(String(a.since || '')));
  const shown = pending.slice(0, COMMIT_PENDING_SLICES_MAX);
  const projectKey = clip(project.key, PROJECT_LIMITS.key);
  const count = pending.length;
  const base = {
    id: `${COMMIT_PENDING_KIND}:${toText(project.id)}`,
    kind: COMMIT_PENDING_KIND,
    status: 'pending',
    question: `Commit check still pending on ${count} verified slice${count === 1 ? '' : 's'}`,
    projectKey,
    projectName: clip(project.name, PROJECT_LIMITS.name),
    slices: shown.map(({ slice, since }) => ({
      sliceKey: clip(slice.key, PROJECT_LIMITS.key),
      sliceTitle: clip(slice.title, PROJECT_LIMITS.title),
      since,
    })),
    more: count - shown.length,
    createdAt: shown[0].since,
  };
  if (forRemote) return base;
  return {
    ...base,
    projectId: toText(project.id),
    slices: base.slices.map((entry, index) => {
      const slice = shown[index].slice;
      const off = checkAgainOff(slice, { now });
      const reason = clip(slice.verified?.check?.reason, SHORT_TEXT);
      return {
        ...entry,
        ...(reason ? { reason } : {}),
        sliceId: toText(slice.id),
        version: Number.isInteger(slice.version) ? slice.version : null,
        commit: clip(slice.verified?.commit, SHORT_TEXT) || null,
        checkAgain: off ? { off, text: CHECK_AGAIN_OFF[off] } : { off: null },
      };
    }),
  };
}

/** `parts` from createProjectParts: its service and warnings. */
export function createProjectCommitPendingCard({ parts, now = () => Date.now() } = {}) {
  /** The projects' items, newest first; none when projects are not ready. */
  function items({ forRemote = false } = {}) {
    let service;
    let warnings;
    let rows;
    try {
      service = parts.service();
      warnings = parts.warnings?.();
      rows = warnings ? service.listProjects().projects : [];
    } catch {
      return [];
    }
    const out = [];
    for (const row of rows) {
      if (row.state === 'draft' || row.archived || row.moving) continue;
      if (!warnings.countOf(row.id)) continue;
      let item = null;
      try {
        item = commitPendingItem(warnings.attach(service.readProject(row.id, { historyLimit: 0 })), { forRemote, now: now() });
      } catch {
        item = null;
      }
      if (item) out.push(item);
    }
    return out.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).slice(0, COMMIT_PENDING_ITEMS_MAX);
  }

  return { items };
}
