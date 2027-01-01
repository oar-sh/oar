// The project page nested by release group (project-page-view.mjs draws it):
// each group holds its milestones, in the project's order, and its single
// slices (put into the group on their own); the milestones in no group
// follow below. A slice whose own group is not its milestone's shows under
// its group, and in its milestone as a greyed row that names that group.
// No DOM here, only the model and the section's CSS.
import { t } from './i18n-core.mjs';
import { progressView } from './projects-view.mjs';
import { itemUsageText, sumsOf } from './project-usage-modal.mjs';

const toText = (value) => (typeof value === 'string' ? value.trim() : '');
const obj = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const list = (value) => (Array.isArray(value) ? value : []);
const droppedText = (count) => t('project.release.dropped', '{count} dropped', { count });

/**
 * "2 of 3 merged · 1 pending · 1 dropped": a group's merged counts
 * (`{ merged, pending, dropped, total }`); the dropped ones count out.
 */
export function releaseMergedText(merged) {
  const m = obj(merged);
  const count = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);
  const total = count(m.total) - count(m.dropped);
  if (!count(m.total)) return t('project.release.noSlices', 'No slices yet.');
  return [
    t('project.release.mergedOf', '{count} of {total} merged', { count: count(m.merged), total: Math.max(total, 0) }),
    count(m.pending) ? t('project.release.pending', '{count} pending', { count: count(m.pending) }) : '',
    count(m.dropped) ? droppedText(count(m.dropped)) : '',
  ].filter(Boolean).join(' · ');
}

/**
 * A released group's headline from its record: "3 shipped · 1 dropped".
 * Later work on its slices goes to `sinceText`.
 */
export function releaseShippedText(release) {
  const r = obj(release);
  return [
    t('project.release.shipped', '{count} shipped', { count: list(r.shipped).length }),
    list(r.dropped).length ? droppedText(list(r.dropped).length) : '',
  ].filter(Boolean).join(' · ');
}

// Single slices' bar (as the server's progressOf), dropped count and usage.
function singlesSummary(slices, usage) {
  const kept = slices.filter((s) => s.state !== 'dropped');
  const verified = kept.filter((s) => s.state === 'verified' && ['ok', 'pending', 'none'].includes(s.commitCheck || 'none')).length;
  return {
    progress: progressView({ verified, total: kept.length }),
    droppedText: slices.length > kept.length ? droppedText(slices.length - kept.length) : '',
    usageText: itemUsageText(sumsOf(slices.map((s) => usage?.slices.get(s.id))), usage?.measure),
  };
}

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
 * a greyed copy in its place (`elsewhere`: the group's key) or, if grouped,
 * counts it in `away` (key → n) only. `hidden`: the ids of the groups the page funnel
 * leaves out (`hidden` true on theirs): their milestones and singles stay in
 * them, out of view with them. `loose`: a released group's milestones'
 * slices in no group (added since); a milestone they empty is left out (its
 * bar counts them). `summary`, `looseSummary`: singlesSummary. Call it
 * once the slice models are complete.
 */
export function releaseNesting(milestones, releases, hidden = null, usage) {
  const groups = Array.isArray(releases?.groups) ? releases.groups.filter((group) => toText(group?.id)) : [];
  if (!groups.length) return null;
  const out = new Set(hidden || []);
  const nests = new Map(groups.map((group) => [group.id, { group, milestones: [], singles: [], open: !group.released, hidden: out.has(group.id) }]));
  const homeOf = new Map();
  for (const group of groups) for (const id of group.milestones || []) if (!homeOf.has(id)) homeOf.set(id, group.id);
  const ungrouped = [];
  const loose = [];
  for (const milestone of Array.isArray(milestones) ? milestones : []) {
    const home = homeOf.get(milestone.id) || '';
    const had = (milestone.slices || []).length;
    const away = new Map();
    milestone.slices = (milestone.slices || []).flatMap((slice) => {
      const own = nests.get(toText(slice?.releaseGroupId));
      if (!own && nests.get(home)?.group.released) return loose.push(slice) && [];
      if (!own || own.group.id === home) return slice;
      own.singles.push(slice);
      const key = own.group.key || own.group.id;
      return home ? away.set(key, (away.get(key) || 0) + 1) && [] : { ...slice, elsewhere: key };
    });
    if (away.size) Object.assign(milestone, { away, progress: singlesSummary(milestone.slices).progress });
    if (!had || milestone.slices.length || away.size) (nests.get(home)?.milestones || ungrouped).push(milestone);
  }
  for (const nest of nests.values()) nest.summary = singlesSummary(nest.singles, usage);
  return { groups: [...nests.values()], ungrouped, loose, looseSummary: singlesSummary(loose, usage) };
}

/** Open milestones in view: their funnels show (`block`: pageModel's). */
export function funnelMilestoneIds(block, folds) {
  const out = new Set((block.nest?.groups || []).filter((n) => n.hidden || !(folds.get(n.group.id) ?? n.open)).flatMap((n) => n.milestones.map((m) => m.id)));
  return block.milestones.filter((m) => !m.closed && !m.hidden && !out.has(m.id)).map((m) => m.id);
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
  .project-release-singles-head { display: flex; align-items: center; flex-wrap: wrap; gap: calc(6px * var(--ui-scale)); cursor: pointer; font-weight: 600; font-size: var(--fs-meta-sm); }
  .project-release-singles-head > * + * { font-weight: 400; }
  .project-releases-head { display: flex; align-items: center; justify-content: space-between; gap: calc(8px * var(--ui-scale)); margin-bottom: calc(4px * var(--ui-scale)); }
  .project-releases-head .project-releases-title { margin: 0; }
  .project-release-add { flex: none; background: none; border: 1px dashed var(--border); border-radius: calc(6px * var(--ui-scale)); color: var(--muted); padding: calc(2px * var(--ui-scale)) calc(8px * var(--ui-scale)); font-size: var(--fs-meta-sm); cursor: pointer; }
  .project-release-add:hover { border-color: var(--accent); color: var(--accent); }
  .project-slice-release { padding: 0 calc(5px * var(--ui-scale)); border: 1px dashed var(--border); border-radius: 999px; font-size: var(--fs-meta-xs); color: var(--muted); white-space: nowrap; }
  /* A slice worked on under another group: greyed in its milestone, with that group's key. */
  .project-slice.is-elsewhere { opacity: 0.55; }
`;
