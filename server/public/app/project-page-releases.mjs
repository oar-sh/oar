// The project page nested by release group (project-page-view.mjs draws it):
// each group holds its milestones, in the project's order, and its single
// slices (put into the group on their own); the milestones in no group
// follow below. A slice whose own group is not its milestone's shows under
// its group, and in its milestone as a greyed row that names that group.
// No DOM here, only the model and the section's CSS.

const toText = (value) => (typeof value === 'string' ? value.trim() : '');

/** The fold id of a group's Single slices (a group's own fold is its id). */
export function singlesFoldId(groupId) {
  return `singles:${toText(groupId)}`;
}

/**
 * `{ groups, ungrouped }` from the page's milestone models and its release
 * models (releasesModel), or null while there is no group. Each group
 * `{ group, milestones, singles, open }`: `open` its fold's default (a
 * released group starts folded). A slice in another group than its
 * milestone's goes into that group's `singles` as it is; its milestone keeps
 * a greyed copy in its place (`elsewhere`: the group's key), so nothing is
 * shown twice as active. `hidden`: the ids of the groups the page funnel
 * leaves out (`hidden` true on theirs): their milestones and singles stay in
 * them, out of view with them. Call it once the slice models are complete.
 */
export function releaseNesting(milestones, releases, hidden = null) {
  const groups = Array.isArray(releases?.groups) ? releases.groups.filter((group) => toText(group?.id)) : [];
  if (!groups.length) return null;
  const out = new Set(hidden || []);
  const nests = new Map(groups.map((group) => [group.id, { group, milestones: [], singles: [], open: !group.released, hidden: out.has(group.id) }]));
  const homeOf = new Map();
  for (const group of groups) for (const id of group.milestones || []) if (!homeOf.has(id)) homeOf.set(id, group.id);
  const ungrouped = [];
  for (const milestone of Array.isArray(milestones) ? milestones : []) {
    const home = homeOf.get(milestone.id) || '';
    milestone.slices = (milestone.slices || []).map((slice) => {
      const own = nests.get(toText(slice?.releaseGroupId));
      if (!own || own.group.id === home) return slice;
      own.singles.push(slice);
      return { ...slice, elsewhere: own.group.key || own.group.id };
    });
    (nests.get(home)?.milestones || ungrouped).push(milestone);
  }
  return { groups: [...nests.values()], ungrouped };
}

/**
 * The ids of the milestones a milestone is dragged among, in the project's
 * order: its group's, or the ones in no group. `milestones` and `groups` as
 * the page has them (ids, each group's `milestones`).
 */
export function milestoneListOf(milestones, groups, milestoneId) {
  const id = toText(milestoneId);
  const homeOf = new Map();
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const member of Array.isArray(group?.milestones) ? group.milestones : []) if (!homeOf.has(toText(member))) homeOf.set(toText(member), toText(group?.id));
  }
  const home = homeOf.get(id) || '';
  return (Array.isArray(milestones) ? milestones : []).map((milestone) => toText(milestone?.id)).filter((each) => each && (homeOf.get(each) || '') === home);
}

/**
 * `allIds` with the ids of one list (`listIds`, a part of it) in their new
 * order (`listOrder`): the other ids keep their places.
 */
export function withListOrder(allIds, listIds, listOrder) {
  const inList = new Set(listIds);
  let next = 0;
  return allIds.map((id) => (inList.has(id) ? listOrder[next++] : id));
}

export const RELEASES_CSS = `
  /* Release groups, above the milestones: each a fold holding its milestones and its single slices. */
  .project-releases { margin: 0 0 calc(10px * var(--ui-scale)); }
  .project-releases-title, .project-ungrouped-title { margin: 0 0 calc(4px * var(--ui-scale)); font-size: var(--fs-meta-sm); color: var(--muted); font-weight: 600; }
  .project-ungrouped-title { margin-top: calc(10px * var(--ui-scale)); }
  /* Sorted by version (Settings → General → Projects): why the heads do not drag. */
  .project-releases-order-hint { margin: 0 0 calc(4px * var(--ui-scale)); color: var(--muted); font-size: var(--fs-meta-xs); }
  .project-release-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: calc(6px * var(--ui-scale)); }
  .project-release { position: relative; border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale)); padding: calc(6px * var(--ui-scale)) calc(8px * var(--ui-scale)); }
  .project-release.is-released > .project-release-fold > .project-release-head { opacity: 0.85; }
  .project-release-head { display: flex; align-items: center; flex-wrap: wrap; gap: calc(6px * var(--ui-scale)); cursor: pointer; }
  /* A head that drags (project-release-order.mjs): a finger still scrolls the page up and down. */
  .project-release-head[data-release-drag="on"] { touch-action: pan-y; }
  .project-release.has-menu > .project-release-fold > .project-release-head { margin-right: calc(36px * var(--ui-scale)); }
  .project-release-tools { padding: calc(5px * var(--ui-scale)) calc(6px * var(--ui-scale)) 0 0; }
  .project-release-key, .project-slice-release { font-family: var(--font-mono, monospace); font-size: var(--fs-meta-sm); }
  .project-release-title { font-weight: 600; }
  .project-release-state { padding: 0 calc(6px * var(--ui-scale)); border: 1px solid var(--border); border-radius: 999px; font-size: var(--fs-meta-xs); color: var(--muted); }
  .project-release-progress .project-bar { flex: 0 0 calc(80px * var(--ui-scale)); }
  .project-release-menu {
    display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box;
    min-width: calc(28px * var(--ui-scale)); height: calc(24px * var(--ui-scale)); line-height: 1;
    background: var(--bg3); color: var(--text); border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale));
    padding: calc(3px * var(--ui-scale)) calc(8px * var(--ui-scale)); font-size: var(--fs-meta-sm); cursor: pointer;
  }
  .project-release-menu:hover { border-color: var(--accent); color: var(--accent); }
  .project-release-menu:focus-visible, .project-release-add:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .project-release-goal { margin: calc(2px * var(--ui-scale)) 0; color: var(--muted); font-size: var(--fs-meta-sm); }
  .project-release-merged, .project-release-open, .project-release-record { color: var(--muted); font-size: var(--fs-meta-xs); }
  .project-release-notes { margin: calc(4px * var(--ui-scale)) 0 0; white-space: pre-wrap; font-size: var(--fs-meta-xs); max-height: calc(160px * var(--ui-scale)); overflow: auto; }
  .project-release-milestones { display: flex; flex-direction: column; gap: calc(6px * var(--ui-scale)); margin-top: calc(6px * var(--ui-scale)); }
  .project-release-singles { margin-top: calc(6px * var(--ui-scale)); border: 1px dashed var(--border); border-radius: calc(8px * var(--ui-scale)); padding: calc(6px * var(--ui-scale)) calc(8px * var(--ui-scale)); }
  .project-release-singles-head { display: flex; cursor: pointer; font-weight: 600; font-size: var(--fs-meta-sm); }
  .project-releases-head { display: flex; align-items: center; justify-content: space-between; gap: calc(8px * var(--ui-scale)); margin-bottom: calc(4px * var(--ui-scale)); }
  .project-releases-head .project-releases-title { margin: 0; }
  .project-release-add { flex: none; background: none; border: 1px dashed var(--border); border-radius: calc(6px * var(--ui-scale)); color: var(--muted); padding: calc(2px * var(--ui-scale)) calc(8px * var(--ui-scale)); font-size: var(--fs-meta-sm); cursor: pointer; }
  .project-release-add:hover { border-color: var(--accent); color: var(--accent); }
  .project-slice-release { padding: 0 calc(5px * var(--ui-scale)); border: 1px dashed var(--border); border-radius: 999px; font-size: var(--fs-meta-xs); color: var(--muted); white-space: nowrap; }
  /* A slice worked on under another group: greyed in its milestone, with that group's key. */
  .project-slice.is-elsewhere { opacity: 0.55; }
`;
