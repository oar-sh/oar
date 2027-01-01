// The project page's funnels (project-page-view.mjs draws them,
// project-page-ui.js opens their popovers): the funnel button, the filter
// popover with its sections of choices, and the page funnel's choice of
// release groups (all, the open ones or the released ones). No state here:
// the choices are kept with the page funnel's (project-page-view.mjs).

import { t, tp } from './i18n-core.mjs';
import { filterResetHint } from './context-menu.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';
const toText = (value) => (typeof value === 'string' ? value.trim() : '');
const list = (value) => (Array.isArray(value) ? value : []);

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function actionButton(doc, className, label, data) {
  const node = el(doc, 'button', className, label);
  node.type = 'button';
  for (const [key, value] of Object.entries(data)) if (value !== undefined && value !== '') node.dataset[key] = String(value);
  return node;
}

// ─── The page funnel's release groups ───────────────────────────────────────

// What the page funnel's Releases show: every group, the open ones, or the released ones.
export const RELEASE_FILTER_MODES = Object.freeze(['all', 'open', 'released']);
const RELEASE_MODE_TEXT = Object.freeze({
  all: t('project.filter.all', 'All'),
  open: t('project.filter.releasesOpen', 'Open'),
  released: t('project.filter.releasesReleased', 'Released'),
});

/** A Releases choice as kept: one of RELEASE_FILTER_MODES, else 'all'. */
export function releaseModeOf(mode) {
  return RELEASE_FILTER_MODES.includes(mode) ? mode : 'all';
}

// A group as the route has it ({ state }) or as releasesModel gives it ({ released }).
const isReleased = (group) => group?.released === true || group?.state === 'released';

/** Whether the Releases choice `mode` leaves out a group (as the route or releasesModel has it). */
export function releaseModeHides(mode, group) {
  if (mode === 'open') return isReleased(group);
  if (mode === 'released') return !isReleased(group);
  return false;
}

/**
 * The release groups the page funnel leaves out: in `mode` open every
 * released one, in released every open one, but never those in
 * `shownAnyway` (ids: a slice in one was asked for). A group left out takes
 * its milestones and its Single slices with it, as they are shown only in
 * it. `options` are the section's choices with their counts; `active` while
 * the choice leaves out anything it could (a project with no group: never);
 * `emptyText` what the section says while every group is left out.
 */
export function releaseFilter(groups, { mode = 'all', shownAnyway = null } = {}) {
  const chosen = releaseModeOf(mode);
  const anyway = new Set(shownAnyway || []);
  const all = list(groups).filter((group) => toText(group?.id));
  const released = all.filter(isReleased).length;
  const hidden = all.filter((group) => releaseModeHides(chosen, group) && !anyway.has(toText(group.id))).map((group) => toText(group.id));
  let emptyText = '';
  if (all.length && hidden.length === all.length) {
    emptyText = chosen === 'released' ? t('project.filter.noneReleased', 'No release group is released yet.') : t('project.filter.allReleasedHidden', 'Every release group is released and hidden.');
  }
  return {
    mode: chosen,
    label: RELEASE_MODE_TEXT[chosen],
    active: chosen !== 'all' && all.length > 0,
    hidden: new Set(hidden),
    count: hidden.length,
    emptyText,
    options: [
      { value: 'all', label: RELEASE_MODE_TEXT.all, count: all.length, checked: chosen === 'all' },
      { value: 'open', label: RELEASE_MODE_TEXT.open, count: all.length - released, checked: chosen === 'open' },
      { value: 'released', label: RELEASE_MODE_TEXT.released, count: released, checked: chosen === 'released' },
    ],
  };
}

/**
 * The ids of the groups a slice (by id or key) of `milestoneId` is shown
 * in: its own group when it was put into one on its own, else its
 * milestone's group. `groups` as the route has them.
 */
export function releaseGroupsOfSlice(groups, milestones, milestoneId, slice) {
  const wanted = toText(slice);
  const milestone = list(milestones).find((item) => toText(item?.id) === toText(milestoneId));
  const own = list(milestone?.slices).find((item) => toText(item?.id) === wanted) || list(milestone?.slices).find((item) => toText(item?.key) === wanted);
  const ids = new Set(list(groups).map((group) => toText(group?.id)).filter(Boolean));
  const single = toText(own?.releaseGroupId);
  if (single && ids.has(single)) return [single];
  const home = list(groups).find((group) => list(group?.milestones).map(toText).includes(toText(milestoneId)));
  return home ? [toText(home.id)] : [];
}

/** The funnel's words for what the Releases leave out, '' while nothing: "1 release group". */
export function releaseHiddenText(filter) {
  return filter?.active && filter.count ? tp('project.count.releaseGroups', { one: '{count} release group', other: '{count} release groups' }, { count: filter.count }) : '';
}

// ─── The funnel and its popover ─────────────────────────────────────────────

// A funnel drawn in the text's colour (there is no funnel emoji).
function funnelIcon(doc) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'project-funnel-icon');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M2 3h12l-4.5 5.5V13l-3 1.5v-6z');
  svg.append(path);
  return svg;
}

/**
 * A funnel button that opens a filter popover (`popover`: its id). `funnel`
 * as funnelModel gives it: lit while filtered, with the count it hides.
 */
export function funnelButton(doc, { className = '', label = t('project.filter.button', 'Filter'), popover = '', expanded = false, funnel = {}, data = {} } = {}) {
  const button = actionButton(doc, `project-funnel${className ? ` ${className}` : ''}${funnel.active ? ' is-filtered' : ''}`, undefined, data);
  button.append(funnelIcon(doc));
  if (funnel.active && funnel.count > 0) button.append(el(doc, 'span', 'project-funnel-count', String(funnel.count)));
  button.setAttribute('aria-label', filterResetHint(funnel.active ? t('project.filter.filtered', '{label} (filtered)', { label }) : label));
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-expanded', String(expanded));
  if (popover) button.setAttribute('aria-controls', popover);
  button.title = filterResetHint(funnel.title || label);
  return button;
}

export const PAGE_FILTER_POPOVER_ID = 'project-page-filter-popover';

// One section of choices: a fieldset with its legend, a row per option.
function optionsSet(doc, { type, name, legend, options }) {
  const set = el(doc, 'fieldset', 'project-filter-options');
  set.dataset.filterName = name;
  set.append(el(doc, 'legend', 'project-filter-legend', legend));
  for (const option of options) {
    const row = el(doc, 'label', 'project-filter-option');
    const choice = doc.createElement('input');
    choice.type = type === 'checkbox' ? 'checkbox' : 'radio';
    choice.name = name;
    choice.value = option.value;
    choice.checked = option.checked === true;
    row.append(choice, el(doc, 'span', 'project-filter-option-label', option.label));
    if (option.hint) row.append(el(doc, 'span', 'project-filter-option-hint', option.hint));
    row.append(el(doc, 'span', 'project-filter-option-count', String(option.count ?? '')));
    set.append(row);
  }
  return set;
}

/**
 * A filter popover (the page's funnel, a milestone's): a search field on top,
 * then `options` as radio items (`type` 'radio') or checkboxes, each `{
 * value, label, hint, count, checked }`, then `sections` (more radio
 * sections below it, each `{ name, legend, options }`), then `actions` (`{
 * id, label }` buttons, data-filter-action). It sits outside the page, so a
 * repaint keeps what is typed; updateFilterPopover sets its choices and
 * counts in place.
 */
export function filterPopoverNode(doc, { id, label, searchLabel, placeholder = '', search = '', type = 'radio', name, legend = t('project.filter.show', 'Show'), options = [], sections = [], actions = [] }) {
  const node = el(doc, 'div', 'project-filter-popover');
  node.id = id;
  node.setAttribute('role', 'dialog');
  node.setAttribute('aria-label', label);
  const input = doc.createElement('input');
  input.type = 'search';
  input.className = 'project-filter-search';
  input.setAttribute('aria-label', searchLabel);
  input.placeholder = placeholder;
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.value = search;
  node.append(input, optionsSet(doc, { type, name, legend, options }));
  for (const section of sections) node.append(optionsSet(doc, { type: 'radio', ...section }));
  if (actions.length) {
    const row = el(doc, 'div', 'project-filter-actions');
    for (const action of actions) row.append(actionButton(doc, 'project-filter-action', action.label, { filterAction: action.id }));
    node.append(row);
  }
  return node;
}

/**
 * Sets a filter popover's choices (checked) and counts in place, from
 * `options` as filterPopoverNode takes them; `name` the section's inputs'
 * name where the popover has more than one.
 */
export function updateFilterPopover(node, options = [], name = '') {
  const inputs = [...node.querySelectorAll('.project-filter-option > input')].filter((input) => !name || input.name === name);
  for (const option of options) {
    const choice = inputs.find((input) => input.value === option.value);
    if (!choice) continue;
    choice.checked = option.checked === true;
    const count = choice.parentElement.querySelector('.project-filter-option-count');
    if (count) count.textContent = String(option.count ?? '');
  }
}
