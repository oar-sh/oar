// The pipelines overview's organizer: search, tag chips, Needs attention,
// sort, pins, Group by (the owner's groups, the call families), the Quick switches bar, Agents may run on each row and the
// owner's pause switch (server/services/pipeline-organizer.mjs, its routes in
// pipeline-organizer-routes.mjs). All of it is the owner's view: it changes
// no pipeline text and makes no revision.
//
// Search, the chosen chips and Needs attention are view state of the tab
// (sessionStorage), Group by is the browser's (localStorage, so it outlives a
// reload or an app relaunch); the sort and the groups are stored on the relay. With no pins,
// no tags and no Quick switches the list is today's, plus the search box and
// the sort menu above it and the small row tools (🏷 📌 ⚡, Agents may run).

import { t } from './i18n-core.mjs';
import { bindFilterReset, filterResetHint } from './context-menu.mjs';

const toText = (value) => (typeof value === 'string' ? value.trim() : '');
const VIEW_KEY = 'oar-pipelines-organizer-view';
const GROUP_BY_KEY = 'oar-pipelines-group-by';
const groupByOf = (value) => (value === 'group' || value === 'family' ? value : 'none');
// [value, label]: the label is read when the menu is drawn.
export const ORG_SORTS = Object.freeze([
  ['name', () => t('common.label.name', 'Name')],
  ['last_run', () => t('pipelines.org.sortLastRun', 'Last run')],
  ['last_change', () => t('pipelines.org.sortLastChange', 'Last change')],
]);
export const ORG_GROUP_BY = Object.freeze([
  ['none', () => t('pipelines.org.groupByNone', 'No grouping')],
  ['group', () => t('pipelines.org.groupByGroup', 'Group by: group')],
  ['family', () => t('pipelines.org.groupByFamily', 'Group by: family')],
]);
export const ATTENTION_TEXT = Object.freeze({
  get problems() { return t('pipelines.org.attentionProblems', 'problems'); },
  get last_run_failed() { return t('pipelines.org.attentionLastRunFailed', 'last run failed'); },
  get queued() { return t('pipelines.org.attentionQueued', 'runs queued'); },
  get mirror() { return t('pipelines.shared.mirrorChanged', 'mirror file changed'); },
  get agents_off_by_edit() { return t('pipelines.org.attentionAgentsOff', 'agents off after an edit'); },
});
// The badges the row adds: the other reasons have theirs among the facts already.
const ROW_BADGES = Object.freeze(['last_run_failed', 'agents_off_by_edit']);

function el(doc, tag, className = '', text = null) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function button(doc, className, text, data = {}, label = '') {
  const node = el(doc, 'button', className, text);
  node.type = 'button';
  for (const [key, value] of Object.entries(data)) node.dataset[key] = value;
  if (label) {
    node.setAttribute('aria-label', label);
    node.title = label;
  }
  return node;
}

function toggle(doc, label, on, data, { disabled = false, title = '' } = {}) {
  const item = button(doc, 'pipeline-switch', '', data);
  item.setAttribute('role', 'switch');
  item.setAttribute('aria-checked', on ? 'true' : 'false');
  item.disabled = !!disabled;
  if (title) item.title = title;
  const track = el(doc, 'span', 'pipeline-switch-track');
  track.setAttribute('aria-hidden', 'true');
  track.append(el(doc, 'span', 'pipeline-switch-thumb'));
  item.append(track, el(doc, 'span', 'pipeline-switch-label', label));
  return item;
}

/** A tag as the relay stores it (pipeline-organizer.mjs normalizeTag): '' for none, null when it cannot be one. */
export function normalizeTag(value) {
  const tag = String(value ?? '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!tag) return '';
  return /^[\p{L}\p{N}_.-]+$/u.test(tag) ? tag : null;
}

const nameOf = (pipeline) => toText(pipeline?.title) || toText(pipeline?.key);
const tagsOf = (pipeline) => (Array.isArray(pipeline?.org?.tags) ? pipeline.org.tags : []);
const pinOf = (pipeline) => (Number.isInteger(pipeline?.org?.pinned) ? pipeline.org.pinned : null);
const attentionOf = (pipeline) => (Array.isArray(pipeline?.attention) ? pipeline.attention : []);
const groupOf = (pipeline) => (typeof pipeline?.org?.group === 'string' ? pipeline.org.group : null);
const groupsOf = (organizer) => (Array.isArray(organizer?.groups) ? organizer.groups : []);
const switchesOf = (pipeline) => (Array.isArray(pipeline?.controls) ? pipeline.controls.filter((control) => control?.type === 'switch' && toText(control.key)) : []);

/** Whether a pipeline matches the search: its key, title or use line, case-insensitive. */
export function matchesSearch(pipeline, search) {
  const wanted = toText(search).toLowerCase();
  if (!wanted) return true;
  return [pipeline?.key, pipeline?.title, pipeline?.use].some((value) => toText(value).toLowerCase().includes(wanted));
}

const timeOf = (iso) => {
  const ms = Date.parse(iso || '');
  return Number.isFinite(ms) ? ms : null;
};

/** The pipelines in the chosen order: name keeps the relay's (by key); last run puts never-run ones last. */
export function sortPipelines(pipelines, sort = 'name') {
  const list = [...pipelines];
  if (sort === 'name') return list;
  const at = sort === 'last_run' ? (pipeline) => timeOf(pipeline?.runs?.last?.at) : (pipeline) => timeOf(pipeline?.updatedAt);
  return list
    .map((pipeline, index) => ({ pipeline, index, at: at(pipeline) }))
    .sort((a, b) => {
      if (a.at === null && b.at === null) return a.index - b.index;
      if (a.at === null) return 1;
      if (b.at === null) return -1;
      return b.at - a.at || a.index - b.index;
    })
    .map((entry) => entry.pipeline);
}

/**
 * The list as it shows: the filters (search, every chosen tag, Needs
 * attention) over all of it, pinned ones first in pin order (never sorted),
 * the others in the chosen sort. `hasPins` says whether any pin exists at
 * all (the headings show then).
 */
export function arrangePipelines(pipelines = [], { search = '', tags = [], attention = false } = {}, sort = 'name') {
  const shown = pipelines.filter((pipeline) => matchesSearch(pipeline, search)
    && tags.every((tag) => tagsOf(pipeline).includes(tag))
    && (!attention || attentionOf(pipeline).length > 0));
  const pinned = shown.filter((pipeline) => pinOf(pipeline) !== null).sort((a, b) => pinOf(a) - pinOf(b));
  const rest = sortPipelines(shown.filter((pipeline) => pinOf(pipeline) === null), sort);
  return {
    pinned,
    rest,
    hasPins: pipelines.some((pipeline) => pinOf(pipeline) !== null),
    attentionCount: pipelines.filter((pipeline) => attentionOf(pipeline).length > 0).length,
    filtered: !!toText(search) || tags.length > 0 || attention,
  };
}

/** `text` with the search's matches marked (<mark>), as nodes for `parent`. */
export function markMatches(doc, parent, text, search) {
  const wanted = toText(search).toLowerCase();
  const value = String(text ?? '');
  if (!wanted) {
    parent.textContent = value;
    return parent;
  }
  const lower = value.toLowerCase();
  let from = 0;
  for (let at = lower.indexOf(wanted); at !== -1; at = lower.indexOf(wanted, from)) {
    if (at > from) parent.append(doc.createTextNode(value.slice(from, at)));
    parent.append(el(doc, 'mark', 'pipeline-org-mark', value.slice(at, at + wanted.length)));
    from = at + wanted.length;
  }
  if (from < value.length) parent.append(doc.createTextNode(value.slice(from)));
  return parent;
}

// ─── The header: search, sort, chips ──────────────────────────────────────────

function select(doc, label, data, options, value) {
  const node = el(doc, 'select', 'pipelines-input pipelines-org-sort');
  node.setAttribute('aria-label', label);
  node.dataset[data] = '1';
  for (const [key, text] of options) {
    const option = el(doc, 'option', '', typeof text === 'function' ? text() : text);
    option.value = key;
    option.selected = key === value;
    node.append(option);
  }
  return node;
}

export function renderOrgHeader(doc, { view, organizer, arranged }) {
  const head = el(doc, 'div', 'pipelines-org-head');
  const line = el(doc, 'div', 'pipelines-org-line');
  const search = el(doc, 'input', 'pipelines-input pipelines-org-search');
  search.type = 'search';
  search.placeholder = t('pipelines.org.searchPlaceholder', 'Search key, title, use line  ( / )');
  search.setAttribute('aria-label', t('pipelines.org.searchLabel', 'Search pipelines'));
  search.value = view.search || '';
  search.dataset.pipelineOrgSearch = '1';
  line.append(search, select(doc, t('pipelines.org.sortLabel', 'Sort pipelines'), 'pipelineOrgSort', ORG_SORTS, organizer?.sort || 'name'), select(doc, t('pipelines.org.groupByLabel', 'Group pipelines'), 'pipelineOrgGroupBy', ORG_GROUP_BY, view.groupBy || 'none'));
  if (view.groupBy === 'group' && Array.isArray(organizer?.groups)) line.append(button(doc, 'chat-title-action-btn', t('pipelines.org.newGroup', '+ Group'), { pipelineOrgGroupNew: '1' }));
  head.append(line);
  const counts = organizer?.tagCounts && typeof organizer.tagCounts === 'object' ? organizer.tagCounts : {};
  const tags = Object.keys(counts).sort();
  if (tags.length || arranged.attentionCount > 0) {
    const chips = el(doc, 'div', 'pipelines-org-chips');
    chips.setAttribute('role', 'group');
    chips.setAttribute('aria-label', t('pipelines.org.filterLabel', 'Filter pipelines'));
    if (arranged.attentionCount > 0) {
      const text = t('pipelines.org.needsAttention', 'Needs attention {count}', { count: arranged.attentionCount });
      const chip = button(doc, 'pipeline-org-chip is-attention', text, { pipelineOrgAttention: '1' }, filterResetHint(text));
      chip.setAttribute('aria-pressed', view.attention ? 'true' : 'false');
      chips.append(chip);
    }
    for (const tag of tags) {
      const text = `${tag} ${counts[tag]}`;
      const chip = button(doc, 'pipeline-org-chip', text, { pipelineOrgChip: tag }, filterResetHint(text));
      chip.setAttribute('aria-pressed', view.tags.includes(tag) ? 'true' : 'false');
      chips.append(chip);
    }
    // A right click (or Shift+Delete) on a chip that filters lets it go, by the chip's own click.
    bindFilterReset(chips, '[data-pipeline-org-chip], [data-pipeline-org-attention]', { isDefault: (chip) => chip.getAttribute('aria-pressed') !== 'true', reset: (chip) => chip.click() });
    head.append(chips);
  }
  return head;
}

// ─── The Quick switches bar ───────────────────────────────────────────────────

function quickLabel(entry, pipeline) {
  if (entry.kind === 'agents_may_run') return agentsMayRunText();
  if (entry.kind === 'pause') return pausedText();
  const control = switchesOf(pipeline).find((item) => item.key === entry.controlKey);
  return toText(control?.title) || entry.controlKey;
}

const agentsMayRunText = () => t('pipelines.org.agentsMayRun', 'Agents may run');
const pausedText = () => t('pipelines.org.paused', 'Paused');
const pausedInFileText = () => t('pipelines.org.pausedInFile', 'Paused in the pipeline file (run.paused): edit the file to resume.');
const doneText = () => t('pipelines.org.done', 'Done');
const closeText = () => t('common.action.close', 'Close');
const notInGroupText = () => t('pipelines.org.notInGroup', 'Not in a group');

/** The bar above the list, or null when it has no entries. */
export function renderQuickBar(doc, { organizer, pipelines = [], editing = false, menu = false }) {
  const entries = Array.isArray(organizer?.quick) ? organizer.quick : [];
  const byId = new Map(pipelines.map((pipeline) => [pipeline.id, pipeline]));
  const shown = entries.filter((entry) => byId.has(entry.pipelineId));
  if (!shown.length) return null;
  const bar = el(doc, 'div', `pipelines-quick-bar${editing ? ' is-editing' : ''}`);
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', t('common.label.quickSwitches', 'Quick switches'));
  const title = el(doc, 'div', 'pipelines-quick-title');
  title.append(el(doc, 'span', '', t('common.label.quickSwitches', 'Quick switches')));
  const edit = button(doc, 'pipeline-org-tool', editing ? doneText() : '✎', { pipelineQuickEdit: '1' }, editing ? t('pipelines.org.doneArranging', 'Done arranging') : t('pipelines.org.arrangeQuick', 'Arrange or remove Quick switches'));
  if (!menu) title.append(edit);
  bar.append(title);
  const list = el(doc, 'div', 'pipelines-quick-list');
  for (const entry of shown) {
    const pipeline = byId.get(entry.pipelineId);
    const draft = pipeline.state !== 'active';
    const item = el(doc, 'span', `pipelines-quick-entry${draft ? ' is-draft' : ''}`);
    item.dataset.pipelineQuickEntry = entry.id;
    if (editing) {
      item.tabIndex = 0;
      item.draggable = true;
    }
    const label = draft
      ? t('pipelines.org.quickLabelDraft', '{name} · {switch} (draft)', { name: nameOf(pipeline), switch: quickLabel(entry, pipeline) })
      : t('pipelines.org.quickLabel', '{name} · {switch}', { name: nameOf(pipeline), switch: quickLabel(entry, pipeline) });
    let node;
    if (entry.kind === 'control') {
      const control = switchesOf(pipeline).find((one) => one.key === entry.controlKey);
      node = toggle(doc, label, control?.value === 'on', { pipelineQuickControl: entry.controlKey, pipelineQuickOf: pipeline.id });
    } else if (entry.kind === 'agents_may_run') {
      node = toggle(doc, label, pipeline.agentsMayRun === true, { pipelineQuickAgents: pipeline.id });
    } else {
      const inFile = Array.isArray(pipeline.pausedBy) && pipeline.pausedBy.includes('file');
      node = toggle(doc, inFile ? t('pipelines.org.quickPausedInFile', '{label} · paused in the file', { label }) : label, pipeline.paused === true, { pipelineQuickPause: pipeline.id }, {
        disabled: inFile,
        title: inFile ? pausedInFileText() : '',
      });
    }
    item.append(node);
    if (editing) item.append(button(doc, 'pipeline-org-tool', '×', { pipelineQuickRemove: entry.id }, t('pipelines.org.removeQuick', 'Remove {label} from Quick switches', { label })));
    list.append(item);
  }
  bar.append(list);
  return bar;
}

/** The bar's control toggles painted from the pipelines' values, in place (a flip from a row or the bar). */
export function paintQuickBar(root, pipelines = []) {
  if (!root?.querySelectorAll) return;
  const byId = new Map(pipelines.filter(Boolean).map((pipeline) => [pipeline.id, pipeline]));
  for (const node of root.querySelectorAll('[data-pipeline-quick-control][data-pipeline-quick-of]')) {
    const control = switchesOf(byId.get(node.dataset.pipelineQuickOf)).find((one) => one.key === node.dataset.pipelineQuickControl);
    const on = control?.value === 'on' ? 'true' : 'false';
    if (node.getAttribute('aria-checked') !== on) node.setAttribute('aria-checked', on);
  }
}

// ─── Group by: groups and families ────────────────────────────────────────────

/**
 * The sections of Group by over the arranged list, or null for none: each
 * group in the owner's order (a sub-group after its parent), its rows in the
 * group's order, then "Not in a group"; or each family, then "Not in a
 * family". Pinned rows stay on top; one shows again, muted, in its section.
 */
export function sectionPipelines(arranged, organizer, by) {
  const all = [...arranged.pinned, ...arranged.rest];
  if (by === 'group') {
    const groups = groupsOf(organizer);
    const known = new Set(groups.map((group) => group.id));
    return [
      ...groups.map((group) => {
        const order = Array.isArray(group.members) ? group.members : [];
        return { group, drop: true, rows: all.filter((pipeline) => groupOf(pipeline) === group.id).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)) };
      }),
      { label: notInGroupText(), drop: true, rows: arranged.rest.filter((pipeline) => !known.has(groupOf(pipeline))) },
    ];
  }
  if (by !== 'family') return null;
  const families = Array.isArray(organizer?.families) ? organizer.families : [];
  const inOne = new Set(families.flatMap((family) => family.ids));
  return [
    ...families.map((family) => ({ family, rows: all.filter((pipeline) => family.ids.includes(pipeline.id)) })).filter((section) => section.rows.length),
    { label: t('pipelines.org.notInFamily', 'Not in a family'), rows: arranged.rest.filter((pipeline) => !inOne.has(pipeline.id)) },
  ];
}

function groupEditor(doc, edit) {
  const box = el(doc, 'div', 'pipeline-org-editor');
  const input = el(doc, 'input', 'pipelines-input');
  input.maxLength = 40;
  input.value = edit.draft || '';
  input.placeholder = t('pipelines.org.groupNamePlaceholder', 'Group name, Enter');
  input.setAttribute('aria-label', edit.mode === 'rename' ? t('pipelines.org.groupRenameLabel', 'New name of the group') : t('pipelines.org.groupNameLabel', 'Name of the new group'));
  input.dataset.pipelineOrgGroupInput = edit.mode;
  box.append(input, button(doc, 'chat-title-action-btn', t('common.action.save', 'Save'), { pipelineOrgGroupSave: '1' }), button(doc, 'chat-title-action-btn', t('common.action.cancel', 'Cancel'), { pipelineOrgGroupCancel: '1' }));
  if (edit.error) box.append(el(doc, 'p', 'pipelines-problem', edit.error));
  return box;
}

/** The sections as nodes, or null for no grouping; `row(pipeline)` renders a full row. */
export function renderSections(doc, arranged, org, row) {
  const sections = sectionPipelines(arranged, org.organizer, org.view.groupBy);
  if (!sections) return null;
  const edit = org.groupEdit;
  const folded = new Set(groupsOf(org.organizer).filter((group) => group.collapsed).map((group) => group.id));
  const out = edit?.mode === 'create' && !edit.id ? [groupEditor(doc, edit)] : [];
  for (const section of sections) {
    const { group, family } = section;
    if ((group?.parentId && folded.has(group.parentId)) || (!section.rows.length && (!group || arranged.filtered))) continue;
    const name = group?.name || family?.name || section.label;
    const box = el(doc, 'section', `pipelines-org-section${group?.parentId ? ' is-sub' : ''}${family ? ' is-family' : ''}`);
    if (section.drop) box.dataset.pipelineOrgSection = group?.id || '';
    const head = el(doc, 'div', 'pipelines-org-section-head');
    if (group) {
      const open = !group.collapsed;
      const arrow = button(doc, 'pipeline-org-tool', open ? '▾' : '▸', { pipelineOrgCollapse: group.id }, open ? t('pipelines.org.collapse', 'Collapse {name}', { name }) : t('pipelines.org.expand', 'Expand {name}', { name }));
      arrow.setAttribute('aria-expanded', String(open));
      head.append(arrow);
      head.dataset.pipelineOrgGroupDrag = group.id;
      head.draggable = true;
      head.tabIndex = 0;
      head.title = t('pipelines.org.dragGroups', 'Drag to reorder the groups (or Alt+↑/↓)');
    }
    head.append(el(doc, 'h3', 'pipelines-group-heading', `${name}${group?.byAgent ? ' 🤖' : ''} (${section.rows.length})`));
    if (group) {
      head.append(button(doc, 'pipeline-org-tool', '✎', { pipelineOrgGroupRename: group.id }, t('pipelines.org.renameGroup', 'Rename {name}', { name })));
      if (!group.parentId) head.append(button(doc, 'pipeline-org-tool', '+', { pipelineOrgGroupSub: group.id }, t('pipelines.org.newSubGroup', 'New sub-group in {name}', { name })));
      head.append(button(doc, 'pipeline-org-tool', org.armed === group.id ? t('pipelines.org.deleteGroupArmed', 'Delete group?') : '×', { pipelineOrgGroupDelete: group.id }, t('pipelines.org.deleteGroup', 'Delete the group {name} (its pipelines stay)', { name })));
    }
    if (family) head.append(button(doc, 'chat-title-action-btn', t('pipelines.org.groupFromFamily', 'Make a group from this family'), { pipelineOrgFamily: family.id }));
    box.append(head);
    if (edit?.id && edit.id === (group?.id || family?.id)) box.append(groupEditor(doc, edit));
    if (!group?.collapsed) {
      const list = el(doc, 'ul', 'pipelines-list');
      for (const pipeline of section.rows) {
        if (pinOf(pipeline) !== null) {
          list.append(el(doc, 'li', 'pipeline-row-copy', t('pipelines.org.pinnedAbove', '📌 {name} · pinned above', { name: nameOf(pipeline) })));
          continue;
        }
        const node = row(pipeline);
        if (section.drop) {
          const handle = el(doc, 'span', 'pipeline-org-drag', '⠿');
          handle.draggable = true;
          handle.dataset.pipelineOrgDragRow = toText(pipeline.id);
          handle.title = t('pipelines.org.dragToGroup', 'Drag onto a group (or 📁 Move to group…)');
          node.querySelector('.pipeline-row-head')?.prepend(handle);
        }
        list.append(node);
      }
      box.append(list);
    }
    out.push(box);
  }
  return out;
}

// ─── A row's tools ────────────────────────────────────────────────────────────

/** The badges of the reasons the facts do not show already. */
export function renderAttentionBadges(doc, pipeline) {
  return attentionOf(pipeline).filter((code) => ROW_BADGES.includes(code)).map((code) => el(doc, 'span', 'pipeline-warn-badge', ATTENTION_TEXT[code]));
}

/**
 * The row's organizer line: its tag chips, 🏷 (tags), 📌 (pin), Agents may
 * run and ⚡ (add to Quick switches); the tag editor or the Quick switch
 * picker below it while open.
 */
export function renderRowOrg(doc, pipeline, { view, organizer, tagEditor = null, picker = null, moveMenu = null }) {
  const id = toText(pipeline.id);
  const box = el(doc, 'div', 'pipeline-row-org');
  const line = el(doc, 'div', 'pipeline-row-org-line');
  const byAgent = Array.isArray(pipeline?.org?.agentTags) ? pipeline.org.agentTags : [];
  for (const tag of tagsOf(pipeline)) {
    const chip = button(doc, 'pipeline-org-chip is-small', byAgent.includes(tag) ? `${tag} 🤖` : tag, { pipelineOrgChip: tag }, byAgent.includes(tag) ? t('pipelines.org.tagByAgent', '{tag}, added by an agent', { tag }) : '');
    chip.setAttribute('aria-pressed', view.tags.includes(tag) ? 'true' : 'false');
    line.append(chip);
  }
  const pinned = pinOf(pipeline) !== null;
  line.append(button(doc, 'pipeline-org-tool', '🏷', { pipelineOrgTags: id }, t('pipelines.org.tagsOf', 'Tags of {name}', { name: nameOf(pipeline) })));
  const pin = button(doc, `pipeline-org-tool${pinned ? ' is-on' : ''}`, '📌', { pipelineOrgPin: id }, pinned ? t('pipelines.org.unpin', 'Unpin {name}', { name: nameOf(pipeline) }) : t('pipelines.org.pin', 'Pin {name} to the top', { name: nameOf(pipeline) }));
  pin.setAttribute('aria-pressed', pinned ? 'true' : 'false');
  line.append(pin);
  line.append(toggle(doc, agentsMayRunText(), pipeline.agentsMayRun === true, { pipelineOrgAgents: id }));
  line.append(button(doc, 'pipeline-org-tool', '⚡', { pipelineOrgPicker: id }, t('pipelines.org.addQuickOf', 'Add a switch of {name} to Quick switches', { name: nameOf(pipeline) })));
  const groups = groupsOf(organizer);
  if (groups.length) line.append(button(doc, 'pipeline-org-tool', '📁', { pipelineOrgMove: id }, t('pipelines.org.moveOf', 'Move {name} to group…', { name: nameOf(pipeline) })));
  box.append(line);
  if (tagEditor?.pipelineId === id) box.append(renderTagEditor(doc, pipeline, organizer, tagEditor));
  if (picker === id) box.append(renderPicker(doc, pipeline, organizer));
  if (moveMenu === id && groups.length) {
    const menu = el(doc, 'div', 'pipeline-org-editor');
    menu.setAttribute('role', 'menu');
    menu.append(el(doc, 'span', 'pipelines-field-text', t('pipelines.org.moveTo', 'Move to group:')));
    for (const group of [...groups, { id: '', name: notInGroupText() }]) {
      const item = button(doc, 'chat-title-action-btn', `${group.parentId ? '↳ ' : ''}${group.name}`, { pipelineOrgMoveTo: group.id, pipelineOrgMoveOf: id });
      item.setAttribute('role', 'menuitem');
      item.disabled = (groupOf(pipeline) || '') === group.id;
      menu.append(item);
    }
    menu.append(button(doc, 'chat-title-action-btn', closeText(), { pipelineOrgMove: id }));
    box.append(menu);
  }
  return box;
}

function renderTagEditor(doc, pipeline, organizer, editor) {
  const box = el(doc, 'div', 'pipeline-org-editor');
  box.dataset.pipelineOrgEditor = toText(pipeline.id);
  for (const tag of tagsOf(pipeline)) {
    const chip = el(doc, 'span', 'pipeline-org-chip is-small');
    chip.append(doc.createTextNode(tag), button(doc, 'pipeline-org-x', '×', { pipelineOrgTagRemove: tag, pipelineOrgTagOf: toText(pipeline.id) }, t('pipelines.org.removeTag', 'Remove the tag {tag}', { tag })));
    box.append(chip);
  }
  const input = el(doc, 'input', 'pipelines-input pipeline-org-tag-input');
  input.placeholder = t('pipelines.org.tagPlaceholder', 'Add a tag, Enter');
  input.setAttribute('aria-label', t('pipelines.org.addTagTo', 'Add a tag to {name}', { name: nameOf(pipeline) }));
  input.maxLength = 24;
  input.value = editor.draft || '';
  input.dataset.pipelineOrgTagInput = toText(pipeline.id);
  input.setAttribute('list', 'pipeline-org-tag-list');
  const list = el(doc, 'datalist');
  list.id = 'pipeline-org-tag-list';
  for (const tag of Object.keys(organizer?.tagCounts || {}).sort()) {
    if (tagsOf(pipeline).includes(tag)) continue;
    const option = el(doc, 'option');
    option.value = tag;
    list.append(option);
  }
  box.append(input, list, button(doc, 'chat-title-action-btn', doneText(), { pipelineOrgTagsDone: toText(pipeline.id) }));
  if (editor.error) box.append(el(doc, 'p', 'pipelines-problem', editor.error));
  return box;
}

function renderPicker(doc, pipeline, organizer) {
  const box = el(doc, 'div', 'pipeline-org-editor');
  box.append(el(doc, 'span', 'pipelines-field-text', t('pipelines.org.addToQuick', 'Add to Quick switches:')));
  const entries = Array.isArray(organizer?.quick) ? organizer.quick : [];
  const has = (kind, key = '') => entries.some((entry) => entry.pipelineId === pipeline.id && entry.kind === kind && (entry.controlKey || '') === key);
  const add = (label, kind, key = '') => {
    const there = has(kind, key);
    const node = button(doc, 'chat-title-action-btn', there ? t('pipelines.org.quickAdded', '{label} ✓', { label }) : label, { pipelineQuickAdd: kind, pipelineQuickAddOf: toText(pipeline.id), pipelineQuickAddKey: key });
    node.disabled = there;
    box.append(node);
  };
  for (const control of switchesOf(pipeline)) add(toText(control.title) || control.key, 'control', control.key);
  add(agentsMayRunText(), 'agents_may_run');
  add(t('pipelines.shared.pause', 'Pause'), 'pause');
  box.append(button(doc, 'chat-title-action-btn', closeText(), { pipelineOrgPicker: toText(pipeline.id) }));
  return box;
}

/** The owner's pause switch on the pipeline's page; locked on while the file pauses, none without the organizer. */
export function renderPauseSwitch(doc, pipeline, { busy = false, available = true } = {}) {
  if (!pipeline?.id || !available) return null;
  const by = Array.isArray(pipeline.pausedBy) ? pipeline.pausedBy : [];
  const inFile = by.includes('file');
  const box = el(doc, 'div', 'pipeline-agent-access');
  box.append(toggle(doc, pausedText(), pipeline.paused === true, { pipelinePause: toText(pipeline.id) }, { disabled: busy || inFile }));
  box.append(el(doc, 'p', 'pipeline-agent-access-note', inFile
    ? pausedInFileText()
    : t('pipelines.org.pauseNote', 'On: no run starts and running runs hold at their next step, as with run.paused in the file. Flipping it makes no revision.')));
  return box;
}

// ─── The actions ──────────────────────────────────────────────────────────────

/**
 * The organizer's state and actions in the overview. `request(method, url,
 * body)` answers { ok, body } or { ok: false, code, error }; `pipelines()`
 * and `organizer()` the list's data; `reload()` loads the list again;
 * `flip(id, key)` flips a control (createControlFlips); `notice(text)`.
 */
export function createOrganizerActions({ request, pipelineUrl, pipelines, organizer, reload, renderNow, notice, flip, storage = globalThis.sessionStorage, keepStorage } = {}) {
  const view = { search: '', tags: [], attention: false, groupBy: 'none' };
  let local = keepStorage;
  try { if (local === undefined) local = globalThis.localStorage; } catch { local = null; }
  let oldGroupBy;
  try {
    const kept = JSON.parse(storage?.getItem?.(VIEW_KEY) || 'null');
    if (kept && typeof kept === 'object') {
      view.search = typeof kept.search === 'string' ? kept.search : '';
      view.tags = Array.isArray(kept.tags) ? kept.tags.filter((tag) => typeof tag === 'string') : [];
      view.attention = kept.attention === true;
      oldGroupBy = kept.groupBy;
    }
  } catch {}
  try {
    const saved = local?.getItem?.(GROUP_BY_KEY);
    // Once: a choice from the older per-session entry moves into localStorage.
    view.groupBy = groupByOf(saved ?? oldGroupBy);
    if (saved == null && view.groupBy !== 'none') local?.setItem?.(GROUP_BY_KEY, view.groupBy);
  } catch { view.groupBy = 'none'; }
  let tagEditor = null;
  let picker = null;
  let quickEdit = false;
  let dragging = null;
  let groupEdit = null;
  let moveMenu = null;
  let armed = null;
  const busy = new Set();
  const groupsNow = () => groupsOf(organizer());
  // Search, chips and Needs attention go to this tab's entry; Group by is
  // written only when it is picked, so another tab's newer choice stays.
  const keep = () => {
    const session = { search: view.search, tags: view.tags, attention: view.attention };
    try { storage?.setItem?.(VIEW_KEY, JSON.stringify(session)); } catch {}
  };
  const refusedText = () => t('pipelines.org.refused', 'refused');
  const find = (id) => pipelines().find((pipeline) => pipeline?.id === id) || null;
  const orgUrl = (rest) => `/api/pipeline-organizer${rest}`;

  async function send(slot, method, url, body, failText) {
    if (busy.has(slot)) return null;
    busy.add(slot);
    let answer;
    try {
      answer = await request(method, url, body);
    } finally {
      busy.delete(slot);
    }
    if (!answer?.ok) {
      notice(t('pipelines.org.notDone', '{what}: {error}', { what: failText, error: answer?.error || t('pipelines.shared.relayRefused', 'the relay refused it') }));
      if (answer?.code === 'PIPELINE_ORG_STALE') await reload();
    }
    return answer;
  }

  async function saveTags(id, tags) {
    const answer = await send(`tags:${id}`, 'POST', orgUrl(`/pipelines/${encodeURIComponent(id)}`), { tags }, t('pipelines.org.tagsStay', 'The tags stay as they were'));
    if (answer?.ok) await reload();
    else if (answer && tagEditor?.pipelineId === id) {
      tagEditor.error = answer.error || refusedText();
      renderNow();
    }
    return !!answer?.ok;
  }

  async function addTag(id, raw) {
    const pipeline = find(id);
    const tag = normalizeTag(raw);
    if (!pipeline || tag === '') return false;
    if (tag === null) {
      tagEditor = { pipelineId: id, draft: raw, error: t('pipelines.org.tagChars', 'Letters, digits, -, _ and . only.') };
      renderNow();
      return false;
    }
    const next = [...new Set([...tagsOf(pipeline), tag])];
    tagEditor = { pipelineId: id, draft: '', error: '' };
    return saveTags(id, next);
  }

  async function togglePin(id) {
    const pipeline = find(id);
    if (!pipeline) return;
    const answer = await send(`pin:${id}`, 'POST', orgUrl(`/pipelines/${encodeURIComponent(id)}`), { pinned: pinOf(pipeline) === null }, t('pipelines.org.pinStays', 'The pin stays as it was'));
    if (answer?.ok) await reload();
  }

  async function setAgents(id) {
    const pipeline = find(id);
    if (!pipeline) return;
    const on = pipeline.agentsMayRun !== true;
    const answer = await send(`agents:${id}`, 'POST', pipelineUrl(id, '/agents-may-run'), { on }, (on ? t('pipelines.org.agentsStayOff', 'Agents may run stays off') : t('pipelines.org.agentsStayOn', 'Agents may run stays on')));
    if (answer?.ok) await reload();
  }

  async function setPause(id) {
    const pipeline = find(id);
    if (!pipeline) return;
    const on = !(Array.isArray(pipeline.pausedBy) && pipeline.pausedBy.includes('switch'));
    const answer = await send(`pause:${id}`, 'POST', pipelineUrl(id, '/pause'), { on }, (on ? t('pipelines.org.notPaused', 'Not paused') : t('pipelines.org.stillPaused', 'Still paused')));
    if (answer?.ok) await reload();
  }

  async function addQuick(id, kind, controlKey) {
    const answer = await send(`quick:${id}:${kind}:${controlKey}`, 'POST', orgUrl('/quick'), { add: { pipelineId: id, kind, ...(kind === 'control' ? { controlKey } : {}) } }, t('pipelines.org.quickNotAdded', 'Not added to Quick switches'));
    if (answer?.ok) await reload();
  }

  async function removeQuick(entryId) {
    const answer = await send(`unquick:${entryId}`, 'POST', orgUrl('/quick'), { remove: entryId }, t('pipelines.org.quickNotRemoved', 'Not removed from Quick switches'));
    if (answer?.ok) await reload();
  }

  async function setSort(sort) {
    const answer = await send('sort', 'POST', orgUrl('/settings'), { sort }, t('pipelines.org.sortStays', 'The sort stays as it was'));
    if (answer?.ok && organizer()) organizer().sort = sort;
    renderNow();
  }

  /** A group write ({ create }, { rename }, { delete }, { collapse }); the editor shows a refusal. */
  async function groupPost(body, failText) {
    const answer = await send('groups', 'POST', orgUrl('/groups'), body, failText);
    if (answer?.ok) {
      groupEdit = null;
      armed = null;
      await reload();
    } else if (answer && groupEdit) {
      groupEdit.error = answer.error || refusedText();
      renderNow();
    }
    return !!answer?.ok;
  }

  async function saveGroup() {
    const edit = groupEdit;
    if (!edit) return false;
    const name = toText(edit.draft);
    if (edit.mode === 'rename') return groupPost({ rename: { id: edit.id, name } }, t('pipelines.org.groupKeepsName', 'The group keeps its name'));
    const family = edit.mode === 'family' ? (organizer()?.families || []).find((one) => one.id === edit.id) : null;
    return groupPost({ create: { name, ...(edit.mode === 'create' && edit.id ? { parentId: edit.id } : {}), ...(family ? { members: family.ids } : {}) } }, t('pipelines.org.noGroupMade', 'No group made'));
  }

  /** Moves a pipeline to the end of a group, or into none (''). */
  async function moveTo(id, groupId) {
    moveMenu = null;
    const answer = await send(`group:${id}`, 'POST', orgUrl(`/pipelines/${encodeURIComponent(id)}`), { groupId: groupId || null }, t('pipelines.org.pipelineStays', 'The pipeline stays where it was'));
    if (answer?.ok) await reload();
    else renderNow();
    return !!answer?.ok;
  }

  /** A free name for a family's group: its name, else with " 2", " 3"… */
  function freeName(name) {
    const taken = new Set(groupsNow().filter((group) => !group.parentId).map((group) => group.name.toLowerCase()));
    let next = name;
    for (let n = 2; taken.has(next.toLowerCase()); n += 1) next = `${name} ${n}`;
    return next.slice(0, 40);
  }

  /**
   * A new order for `kind` ('pins', 'quick', 'groups': among a group's
   * siblings, 'members': in the pipeline's group): the whole list, with `id`
   * moved by `step` or before `beforeId`; `into`: the group it just moved into (at its end there).
   */
  async function move(kind, id, { step = 0, beforeId = null, into = null } = {}) {
    const groups = groupsNow();
    const parent = groups.find((group) => group.id === id)?.parentId || null;
    const home = groups.find((group) => group.id === (into || groupOf(find(id))));
    const ids = kind === 'pins'
      ? pipelines().filter((pipeline) => pinOf(pipeline) !== null).sort((a, b) => pinOf(a) - pinOf(b)).map((pipeline) => pipeline.id)
      : kind === 'quick' ? (organizer()?.quick || []).map((entry) => entry.id)
        : kind === 'groups' ? groups.filter((group) => (group.parentId || null) === parent).map((group) => group.id)
          : into ? [...(home?.members || []).filter((entry) => entry !== id), id] : [...(home?.members || [])];
    const from = ids.indexOf(id);
    if (from === -1) return false;
    const next = ids.filter((entry) => entry !== id);
    let to = from + step;
    if (beforeId !== null) to = beforeId === '' ? next.length : next.indexOf(beforeId);
    if (to < 0 || to > next.length || (step && to === from)) return false;
    next.splice(to, 0, id);
    if (next.every((entry, index) => entry === ids[index])) return false;
    let slot = 0;
    const body = kind === 'groups' ? { groups: groups.map((group) => (ids.includes(group.id) ? next[slot++] : group.id)) }
      : kind === 'members' ? { members: { [home.id]: next } } : { [kind]: next };
    const answer = await send(`order:${kind}`, 'POST', orgUrl('/order'), body, t('pipelines.org.orderStays', 'The order stays as it was'));
    if (answer?.ok) await reload();
    return !!answer?.ok;
  }

  /** A click in the overview; true when it was the organizer's. */
  function click(target) {
    const hit = (selector) => target.closest?.(selector);
    let node;
    if ((node = hit('[data-pipeline-org-chip]'))) {
      const tag = node.dataset.pipelineOrgChip;
      view.tags = view.tags.includes(tag) ? view.tags.filter((one) => one !== tag) : [...view.tags, tag];
      keep();
      renderNow();
    } else if ((node = hit('[data-pipeline-org-attention]'))) {
      view.attention = !view.attention;
      keep();
      renderNow();
    } else if ((node = hit('[data-pipeline-org-clear]'))) {
      view.search = '';
      view.tags = [];
      view.attention = false;
      keep();
      renderNow();
    } else if ((node = hit('[data-pipeline-org-tags]'))) {
      const id = node.dataset.pipelineOrgTags;
      tagEditor = tagEditor?.pipelineId === id ? null : { pipelineId: id, draft: '', error: '' };
      picker = null;
      renderNow();
    } else if ((node = hit('[data-pipeline-org-tags-done]'))) {
      tagEditor = null;
      renderNow();
    } else if ((node = hit('[data-pipeline-org-tag-remove]'))) {
      const id = node.dataset.pipelineOrgTagOf;
      void saveTags(id, tagsOf(find(id)).filter((tag) => tag !== node.dataset.pipelineOrgTagRemove));
    } else if ((node = hit('[data-pipeline-org-pin]'))) {
      void togglePin(node.dataset.pipelineOrgPin);
    } else if ((node = hit('[data-pipeline-org-agents]'))) {
      void setAgents(node.dataset.pipelineOrgAgents);
    } else if ((node = hit('[data-pipeline-org-picker]'))) {
      const id = node.dataset.pipelineOrgPicker;
      picker = picker === id ? null : id;
      tagEditor = null;
      renderNow();
    } else if ((node = hit('[data-pipeline-quick-add]'))) {
      void addQuick(node.dataset.pipelineQuickAddOf, node.dataset.pipelineQuickAdd, node.dataset.pipelineQuickAddKey || '');
    } else if ((node = hit('[data-pipeline-quick-edit]'))) {
      quickEdit = !quickEdit;
      renderNow();
    } else if ((node = hit('[data-pipeline-quick-remove]'))) {
      void removeQuick(node.dataset.pipelineQuickRemove);
    } else if ((node = hit('[data-pipeline-quick-control]'))) {
      void flip(node.dataset.pipelineQuickOf, node.dataset.pipelineQuickControl);
    } else if ((node = hit('[data-pipeline-quick-agents]'))) {
      void setAgents(node.dataset.pipelineQuickAgents);
    } else if ((node = hit('[data-pipeline-quick-pause]'))) {
      void setPause(node.dataset.pipelineQuickPause);
    } else if ((node = hit('[data-pipeline-org-group-new], [data-pipeline-org-group-sub], [data-pipeline-org-group-rename], [data-pipeline-org-family]'))) {
      const { pipelineOrgGroupSub: sub, pipelineOrgGroupRename: renamed, pipelineOrgFamily: family } = node.dataset;
      const name = renamed ? groupsNow().find((group) => group.id === renamed)?.name : family ? freeName((organizer()?.families || []).find((one) => one.id === family)?.name || '') : '';
      groupEdit = { mode: renamed ? 'rename' : family ? 'family' : 'create', id: renamed || family || sub || null, draft: name || '', error: '' };
      renderNow();
    } else if ((node = hit('[data-pipeline-org-group-save]'))) {
      void saveGroup();
    } else if ((node = hit('[data-pipeline-org-group-cancel]'))) {
      groupEdit = null;
      renderNow();
    } else if ((node = hit('[data-pipeline-org-group-delete]'))) {
      const id = node.dataset.pipelineOrgGroupDelete;
      if (armed === id) void groupPost({ delete: id }, t('pipelines.org.groupStays', 'The group stays'));
      else {
        armed = id;
        renderNow();
      }
    } else if ((node = hit('[data-pipeline-org-collapse]'))) {
      const id = node.dataset.pipelineOrgCollapse;
      void groupPost({ collapse: { id, collapsed: !groupsNow().find((group) => group.id === id)?.collapsed } }, t('pipelines.org.groupStaysAsWas', 'The group stays as it was'));
    } else if ((node = hit('[data-pipeline-org-move]'))) {
      const id = node.dataset.pipelineOrgMove;
      moveMenu = moveMenu === id ? null : id;
      picker = null;
      tagEditor = null;
      renderNow();
    } else if ((node = hit('[data-pipeline-org-move-to]'))) {
      void moveTo(node.dataset.pipelineOrgMoveOf, node.dataset.pipelineOrgMoveTo);
    } else {
      return false;
    }
    return true;
  }

  function input(target) {
    if (target.matches?.('[data-pipeline-org-search]')) {
      view.search = target.value;
      keep();
      renderNow();
      return true;
    }
    if (target.matches?.('[data-pipeline-org-tag-input]') && tagEditor) {
      tagEditor.draft = target.value;
      return true;
    }
    if (target.matches?.('[data-pipeline-org-group-input]') && groupEdit) {
      groupEdit.draft = target.value;
      return true;
    }
    return false;
  }

  function change(target) {
    if (target.matches?.('[data-pipeline-org-group-by]')) {
      view.groupBy = groupByOf(target.value);
      try { local?.setItem?.(GROUP_BY_KEY, view.groupBy); } catch {}
      keep();
      renderNow();
      return true;
    }
    if (!target.matches?.('[data-pipeline-org-sort]')) return false;
    void setSort(target.value);
    return true;
  }

  /** A key in the overview; true when the organizer took it. */
  function keydown(event) {
    const target = event.target;
    if (!target?.closest) return false;
    if (target.matches('[data-pipeline-org-search]') && event.key === 'Escape') {
      view.search = '';
      keep();
      renderNow();
      return true;
    }
    if (target.matches('[data-pipeline-org-tag-input]') && event.key === 'Enter') {
      void addTag(target.dataset.pipelineOrgTagInput, target.value);
      return true;
    }
    if (target.matches('[data-pipeline-org-tag-input]') && event.key === 'Escape') {
      tagEditor = null;
      renderNow();
      return true;
    }
    if (target.matches('[data-pipeline-org-group-input]') && (event.key === 'Enter' || event.key === 'Escape')) {
      if (event.key === 'Enter') void saveGroup();
      else {
        groupEdit = null;
        renderNow();
      }
      return true;
    }
    if (!event.altKey) return false;
    const vertical = event.key === 'ArrowUp' || event.key === 'ArrowDown';
    const step = event.key === 'ArrowUp' ? -1 : 1;
    const row = target.matches('.pipeline-row[data-pipeline-pinned]') ? target : null;
    if (row && vertical) {
      void move('pins', row.dataset.pipelineId, { step });
      return true;
    }
    if (vertical && target.matches('[data-pipeline-org-group-drag]')) {
      void move('groups', target.dataset.pipelineOrgGroupDrag, { step });
      return true;
    }
    if (vertical && target.matches('.pipeline-row[data-pipeline-id]') && target.closest('[data-pipeline-org-section]')?.dataset.pipelineOrgSection) {
      void move('members', target.dataset.pipelineId, { step });
      return true;
    }
    const entry = quickEdit ? target.closest('[data-pipeline-quick-entry]') : null;
    if (entry && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      void move('quick', entry.dataset.pipelineQuickEntry, { step: event.key === 'ArrowLeft' ? -1 : 1 });
      return true;
    }
    return false;
  }

  // Drag: a pinned row by its handle, a Quick switch while arranging; with
  // Group by: group, a row by its handle onto a section, a group by its head.
  function dragstart(event) {
    const at = (selector) => event.target?.closest?.(selector);
    const handle = at('[data-pipeline-org-drag]');
    const member = at('[data-pipeline-org-drag-row]');
    const head = at('[data-pipeline-org-group-drag]');
    const entry = quickEdit ? at('[data-pipeline-quick-entry]') : null;
    dragging = handle ? { kind: 'pins', id: handle.dataset.pipelineOrgDrag }
      : member ? { kind: 'row', id: member.dataset.pipelineOrgDragRow }
        : head ? { kind: 'groups', id: head.dataset.pipelineOrgGroupDrag }
          : entry ? { kind: 'quick', id: entry.dataset.pipelineQuickEntry } : null;
    if (dragging && event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      try { event.dataTransfer.setData('text/plain', dragging.id); } catch {}
    }
    return !!dragging;
  }

  function dropTarget(event) {
    if (!dragging) return null;
    const over = dragging.kind === 'pins'
      ? event.target?.closest?.('.pipeline-row[data-pipeline-pinned]')
      : event.target?.closest?.('[data-pipeline-quick-entry]');
    return over ? (dragging.kind === 'pins' ? over.dataset.pipelineId : over.dataset.pipelineQuickEntry) : null;
  }

  /** Where a row or a group would land: { section, group, before }, or null. */
  function sectionDrop(event) {
    const section = event.target?.closest?.('[data-pipeline-org-section]');
    if (!section) return null;
    const over = event.target.closest(dragging.kind === 'groups' ? '[data-pipeline-org-group-drag]' : '.pipeline-row[data-pipeline-id]');
    const before = over ? (over.dataset.pipelineOrgGroupDrag || over.dataset.pipelineId) : null;
    if (dragging.kind === 'groups' && (!before || before === dragging.id)) return null;
    return { section, group: section.dataset.pipelineOrgSection, before: before === dragging.id ? null : before };
  }

  // The drop zone's highlight, as in the sidebar's groups.
  function mark(event, node) {
    for (const one of event.target?.getRootNode?.()?.querySelectorAll?.('.pipelines-org-section.is-drop') || []) if (one !== node) one.classList.remove('is-drop');
    node?.classList.add('is-drop');
  }

  const grouped = () => dragging?.kind === 'row' || dragging?.kind === 'groups';

  function dragover(event) {
    const at = grouped() ? sectionDrop(event) : null;
    if (grouped()) mark(event, at?.section || null);
    if (grouped() ? !at : dropTarget(event) === null) return false;
    event.preventDefault();
    return true;
  }

  function drop(event) {
    if (grouped()) {
      const at = sectionDrop(event);
      const held = dragging;
      dragging = null;
      mark(event, null);
      if (!at) return false;
      event.preventDefault();
      if (held.kind === 'groups') void move('groups', held.id, { beforeId: at.before });
      else if ((groupOf(find(held.id)) || '') !== at.group) {
        void moveTo(held.id, at.group).then((ok) => ok && at.group && at.before && move('members', held.id, { beforeId: at.before, into: at.group }));
      }
      else if (at.group && at.before) void move('members', held.id, { beforeId: at.before });
      return true;
    }
    const before = dropTarget(event);
    const held = dragging;
    dragging = null;
    if (before === null || !held || before === held.id) return false;
    event.preventDefault();
    void move(held.kind, held.id, { beforeId: before });
    return true;
  }

  /** What has focus in the organizer's parts, to find it again after a repaint. */
  function focused(host) {
    const node = host?.ownerDocument?.activeElement;
    if (!node || !host.contains(node)) return null;
    if (node.matches('[data-pipeline-org-search], [data-pipeline-org-tag-input], [data-pipeline-org-group-input]')) {
      const selector = node.matches('[data-pipeline-org-search]') ? '[data-pipeline-org-search]'
        : node.dataset.pipelineOrgTagInput ? `[data-pipeline-org-tag-input="${node.dataset.pipelineOrgTagInput}"]` : '[data-pipeline-org-group-input]';
      return { selector, start: node.selectionStart, end: node.selectionEnd };
    }
    if (node.matches('.pipeline-row[data-pipeline-id]')) return { selector: `.pipeline-row[data-pipeline-id="${node.dataset.pipelineId}"]` };
    if (node.matches('[data-pipeline-org-group-drag]')) return { selector: `[data-pipeline-org-group-drag="${node.dataset.pipelineOrgGroupDrag}"]` };
    return null;
  }

  function refocus(host, kept) {
    if (!kept) {
      const open = tagEditor ? `[data-pipeline-org-tag-input="${tagEditor.pipelineId}"]` : groupEdit ? '[data-pipeline-org-group-input]' : null;
      if (open) host.querySelector(open)?.focus?.({ preventScroll: true });
      return;
    }
    const node = host.querySelector(kept.selector);
    if (!node) return;
    node.focus({ preventScroll: true });
    try {
      if (kept.start != null) node.setSelectionRange(kept.start, kept.end);
    } catch {}
  }

  /** `/` focuses the search while the overview is shown and nothing takes typing. */
  function slash(event, host) {
    if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return false;
    const active = event.target;
    if (active?.closest?.('input, textarea, select, [contenteditable="true"]')) return false;
    const search = host?.querySelector?.('[data-pipeline-org-search]');
    if (!search) return false;
    event.preventDefault();
    search.focus();
    return true;
  }

  return {
    state: () => ({ view: { ...view, tags: [...view.tags] }, tagEditor, picker, quickEdit, groupEdit, moveMenu, armed }),
    click,
    input,
    change,
    keydown,
    dragstart,
    dragover,
    drop,
    focused,
    refocus,
    slash,
    // For the tests and the pipelines-ui wiring.
    addTag,
    setPause,
    setAgents,
    move,
    moveTo,
  };
}

export const PIPELINE_ORG_CSS = `
  .pipelines-org-head { display: grid; gap: calc(6px * var(--ui-scale)); min-width: 0; }
  .pipelines-org-line { display: flex; gap: calc(6px * var(--ui-scale)); min-width: 0; }
  .pipelines-org-search { flex: 1 1 auto; min-width: 0; }
  .pipelines-org-sort { flex: 0 0 auto; }
  .pipelines-org-chips, .pipelines-quick-list { display: flex; gap: calc(6px * var(--ui-scale)); overflow-x: auto; scrollbar-width: thin; }
  .pipeline-org-chip { flex: 0 0 auto; min-height: 32px; padding: 0 calc(10px * var(--ui-scale)); border: 1px solid var(--border); border-radius: 999px; background: var(--bg2); color: var(--text); font: inherit; font-size: var(--fs-meta-sm); cursor: pointer; white-space: nowrap; }
  .pipeline-org-chip.is-small { min-height: 24px; padding: 0 calc(8px * var(--ui-scale)); font-size: var(--fs-meta-xs); }
  .pipeline-org-chip[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
  .pipeline-org-chip.is-attention { border-color: var(--warn); color: var(--warn); }
  .pipeline-org-chip.is-attention[aria-pressed="true"] { background: color-mix(in srgb, var(--warn) 14%, var(--bg2)); }
  .pipeline-org-tool, .pipeline-org-x { min-width: 32px; min-height: 32px; border: 1px solid transparent; border-radius: calc(6px * var(--ui-scale)); background: none; color: var(--muted); font: inherit; cursor: pointer; }
  .pipeline-org-tool:hover, .pipeline-org-tool:focus-visible, .pipeline-org-x:hover { border-color: var(--accent); outline: none; }
  .pipeline-org-tool.is-on { color: var(--accent); }
  .pipeline-org-drag { cursor: grab; color: var(--muted); padding: 0 calc(4px * var(--ui-scale)); }
  .pipeline-org-mark { background: color-mix(in srgb, var(--accent) 30%, transparent); color: inherit; border-radius: 2px; }
  .pipeline-use { margin: 0; color: var(--muted); font-size: var(--fs-meta-sm); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .pipeline-row-org-line { display: flex; flex-wrap: wrap; align-items: center; gap: calc(4px * var(--ui-scale)); min-width: 0; }
  .pipeline-org-editor { display: flex; flex-wrap: wrap; align-items: center; gap: calc(6px * var(--ui-scale)); padding-top: calc(4px * var(--ui-scale)); }
  .pipelines-group-heading { margin: calc(4px * var(--ui-scale)) 0 0; color: var(--muted); font-size: var(--fs-meta-sm); font-weight: 600; }
  .pipelines-org-section { display: grid; gap: calc(4px * var(--ui-scale)); border-radius: calc(8px * var(--ui-scale)); min-width: 0; }
  .pipelines-org-section.is-sub { margin-left: calc(16px * var(--ui-scale)); }
  .pipelines-org-section.is-family { padding: calc(4px * var(--ui-scale)) calc(8px * var(--ui-scale)); border: 1px dashed var(--border); }
  .pipelines-org-section.is-drop { background: color-mix(in srgb, var(--accent) 10%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 55%, transparent); }
  .pipelines-org-section-head { display: flex; flex-wrap: wrap; align-items: center; gap: calc(4px * var(--ui-scale)); }
  .pipelines-org-section-head[draggable="true"] { cursor: grab; }
  .pipelines-org-section-head .pipelines-group-heading { margin: 0; }
  .pipeline-row-copy { list-style: none; opacity: 0.55; font-size: var(--fs-meta-sm); padding: calc(4px * var(--ui-scale)) calc(8px * var(--ui-scale)); }
  .pipelines-quick-bar { display: grid; gap: calc(4px * var(--ui-scale)); padding: calc(6px * var(--ui-scale)) calc(8px * var(--ui-scale)); border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale)); background: var(--bg2); min-width: 0; }
  .pipelines-quick-title { display: flex; align-items: center; justify-content: space-between; color: var(--muted); font-size: var(--fs-meta-sm); }
  .pipelines-quick-entry { display: inline-flex; align-items: center; flex: 0 0 auto; }
  .pipelines-quick-entry.is-draft { opacity: 0.6; }
  .pipelines-quick-menu { position: fixed; z-index: 1000; width: max-content; max-width: min(calc(380px * var(--ui-scale)), calc(100vw - 16px)); max-height: 70vh; overflow: auto; border-radius: calc(8px * var(--ui-scale)); box-shadow: 0 10px 24px rgba(0, 0, 0, 0.35); }
  .pipelines-quick-menu .pipelines-quick-list { flex-direction: column; align-items: flex-start; }
  .pipelines-quick-bar.is-editing .pipelines-quick-entry { border: 1px dashed var(--border); border-radius: 999px; cursor: grab; }
  @media (max-width: 600px) { .pipelines-org-chips, .pipelines-quick-list { flex-wrap: nowrap; } }
`;
