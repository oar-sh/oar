'use strict';

// How a project's page shows its release groups (Settings → General →
// Projects, project-placement.mjs `releaseOrder`): 'manual' keeps their
// stored order (the one drags and Move up / Move down change); 'newest' and
// 'oldest' sort them by release order. A group's version is its release's
// release_version once released, else its key, read as a version
// (shared/update-semver.mjs: 0.9.53, v0.9.53, 0.9.53-RC2). Groups whose
// version can't be read keep their stored order after the others; equal
// versions keep theirs too. Only the page's order: the stored positions stay
// as they are, and next_slice always takes the open groups 'oldest' first.

import { compareSemverIsh, parseSemverIsh } from '../../shared/update-semver.mjs';

const text = (value) => (typeof value === 'string' ? value.trim() : '');

/** The version a group sorts by, parsed, or null. */
export function releaseGroupVersion(group) {
  return parseSemverIsh(text(group?.release?.releaseVersion)) || parseSemverIsh(text(group?.key));
}

/** `groups` in the page's order for `order` ('manual', 'newest' or 'oldest'); a new array. */
export function releaseGroupsInOrder(groups, order) {
  const list = Array.isArray(groups) ? [...groups] : [];
  if (order !== 'newest' && order !== 'oldest') return list;
  const sign = order === 'newest' ? -1 : 1;
  const rows = list.map((group, index) => ({ group, index, version: releaseGroupVersion(group) }));
  rows.sort((a, b) => {
    if (!a.version || !b.version) return (a.version ? 0 : 1) - (b.version ? 0 : 1) || a.index - b.index;
    return sign * compareSemverIsh(a.version, b.version) || a.index - b.index;
  });
  return rows.map((row) => row.group);
}
