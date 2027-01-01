// The sessions at work on a project now, on the project page
// (project-page-view.mjs draws it): a chip per session on its slice's row,
// several as a count that unfolds, the sessions of a milestone under its
// head and "N agents active" in it. The entries come with the page
// (server/services/project-live-activity.mjs): state only, so a chip names
// the relay, the role or step and the model, never a title. Also the marks
// of the activity slot (the spinner and the check).

import { inboxSessionUrl } from './inbox-view.mjs';
import { openThereUrl } from './projects-view.mjs';
import { t, tp } from './i18n-core.mjs';

// common.sep.*: a language sets its own list, clause and label punctuation
// ("a, b", "label: value"); English keeps RC3's.
const sepList = (items) => (items.length ? items.map((item) => String(item ?? '')).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })) : '');

function toText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function obj(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export const ACTIVE_MARK = Object.freeze({ className: 'project-activity-spinner', label: t('project.mark.active', 'Active now') });
export const RUNNING_MARK = Object.freeze({ className: 'project-activity-spinner', label: t('project.mark.running', 'Work running') });
export const VERIFYING_MARK = Object.freeze({ className: 'project-activity-spinner', label: t('project.mark.verifying', 'Being verified') });
export const DONE_MARK = Object.freeze({ className: 'project-activity-done', label: t('project.mark.done', 'Done'), text: '✓' });

// The slot keeps its width with a mark in it or none: nothing moves when one comes or goes.
export function activitySlot(doc, mark) {
  const slot = el(doc, 'span', 'project-activity-slot');
  if (!mark) return slot;
  const node = el(doc, 'span', mark.className, mark.text);
  node.setAttribute('role', 'img');
  node.setAttribute('aria-label', mark.label);
  node.title = mark.label;
  slot.append(node);
  return slot;
}

export const LIVE_STATE_TEXT = Object.freeze({
  working: t('project.live.working', 'working'),
  waiting: t('project.live.waiting', 'waiting on a card'),
  stale: t('project.live.stale', 'no news'),
});
const ROLE_TEXT = Object.freeze({
  implementer: t('project.live.implementing', 'implementing'),
  checker: t('project.live.checking', 'checking'),
  gate: t('project.live.gate', 'gate'),
  orchestrator: t('project.live.orchestrating', 'orchestrating'),
  helper: t('project.live.helping', 'helping'),
});
const STALE_TITLE = t('project.live.staleTitle', 'No news from this session for over 2 minutes.');

/**
 * Where the sessions of an entry's relay open, from the page's relays
 * (`activity`, each with its ids and address) and its home: `where(entry)`
 * gives `{ relay, sessionId }` for a session of the relay that shows the
 * page, `{ relay, url }` for one of a relay with a known address, else the
 * name alone.
 */
export function liveWhere(activity, home) {
  const relays = new Map();
  let selfId = '';
  for (const relay of list(activity)) {
    // A paired relay's entry names its instance (relayId) beside its entry here (id).
    const ids = [toText(relay?.relayId), toText(relay?.id)].filter(Boolean);
    if (relay?.self === true) selfId = ids[0] || '';
    else for (const id of ids) relays.set(id, { name: toText(relay?.name), url: openThereUrl(relay?.url) });
  }
  const paired = obj(home).self === false;
  const homeUrl = paired ? openThereUrl(obj(home).url) : '';
  return (entry) => {
    const relayId = toText(entry?.relayId);
    const session = toText(entry?.session);
    // `here`: a session of the project's home, which is this relay unless the page is a paired relay's.
    const atHome = entry?.here === true;
    if ((selfId && relayId === selfId) || (atHome && !paired)) return { relay: t('project.relay.this', 'this relay'), sessionId: session, url: '' };
    const known = relays.get(relayId);
    const relay = toText(entry?.relay) || known?.name || (atHome ? toText(obj(home).name) || t('project.relay.home', 'the home relay') : t('project.relay.another', 'another relay'));
    const url = known?.url || (atHome ? homeUrl : '');
    return { relay, sessionId: '', url: url && session ? inboxSessionUrl(url, session) : '' };
  };
}

/** A slice's or milestone's live entries as chips: the state, the relay, the role or step, the model. */
export function liveModel(activity, where = liveWhere([], null)) {
  const chips = [];
  for (const raw of list(activity)) {
    const entry = obj(raw);
    const state = Object.hasOwn(LIVE_STATE_TEXT, entry.state) ? entry.state : '';
    if (!state || !toText(entry.session)) continue;
    const at = where(entry);
    const step = toText(entry.step);
    const role = toText(entry.role);
    const doing = step ? t('project.live.step', 'step {step}', { step }) : (ROLE_TEXT[role] || role || ROLE_TEXT.helper);
    const model = toText(entry.model);
    chips.push({
      id: toText(entry.session),
      state,
      text: `${LIVE_STATE_TEXT[state]} · ${at.relay} · ${doing}${model ? ` (${model})` : ''}`,
      sessionId: at.sessionId,
      url: at.url,
    });
  }
  return chips;
}

/** "2 agents: 1 working, 1 waiting on a card" for several chips. */
export function liveCountText(chips) {
  const parts = Object.keys(LIVE_STATE_TEXT)
    .map((state) => [chips.filter((chip) => chip.state === state).length, LIVE_STATE_TEXT[state]])
    .filter(([count]) => count > 0)
    .map(([count, text]) => t('project.live.countState', '{count} {state}', { count, state: text }));
  // Always several chips here, so always "agents" in English.
  return t('project.live.countText', '{count} agents: {states}', { count: chips.length, states: sepList(parts) });
}

/** "1 agent active", "3 agents active", or '' for none. */
export function agentsActiveText(count) {
  if (!Number.isSafeInteger(count) || count <= 0) return '';
  return tp('project.live.agentsActive', { one: '{count} agent active', other: '{count} agents active' }, { count });
}

function chipNode(doc, chip) {
  const className = `project-live-chip is-${chip.state}`;
  let node;
  if (chip.sessionId) {
    node = el(doc, 'button', className, chip.text);
    node.type = 'button';
    node.dataset.pageAction = 'open';
    node.dataset.sessionId = chip.sessionId;
  } else if (chip.url) {
    node = el(doc, 'a', className, chip.text);
    node.href = chip.url;
    node.target = '_blank';
    node.rel = 'noopener noreferrer';
  } else {
    node = el(doc, 'span', className, chip.text);
  }
  if (chip.state === 'stale') node.title = STALE_TITLE;
  return node;
}

/**
 * The chips of a slice's row or a milestone: one chip as it is, several as
 * a count that unfolds to them. `className` marks where it stands.
 */
export function liveNode(doc, chips, { className = '' } = {}) {
  const box = el(doc, 'div', `project-live${className ? ` ${className}` : ''}`);
  if (chips.length === 1) {
    box.append(chipNode(doc, chips[0]));
    return box;
  }
  const stack = el(doc, 'details', 'project-live-stack');
  const best = chips.some((chip) => chip.state === 'working') ? 'working' : (chips.some((chip) => chip.state === 'waiting') ? 'waiting' : 'stale');
  const summary = el(doc, 'summary', `project-live-chip project-live-count is-${best}`, liveCountText(chips));
  stack.append(summary);
  const rows = el(doc, 'ul', 'project-live-list');
  for (const chip of chips) {
    const row = el(doc, 'li', 'project-live-item');
    row.append(chipNode(doc, chip));
    rows.append(row);
  }
  stack.append(rows);
  box.append(stack);
  return box;
}

/** "N agents active" for a milestone's head, or null. */
export function agentsActiveNode(doc, count) {
  const text = agentsActiveText(count);
  return text ? el(doc, 'span', 'project-milestone-agents', text) : null;
}

export const LIVE_CSS = `
  .project-live { display: flex; flex-wrap: wrap; gap: calc(6px * var(--ui-scale)); min-width: 0; padding: 0 calc(8px * var(--ui-scale)) calc(4px * var(--ui-scale)); }
  .project-live.is-milestone { padding-top: calc(4px * var(--ui-scale)); }
  .project-live-chip { display: inline-flex; align-items: baseline; gap: calc(6px * var(--ui-scale)); max-width: 100%; min-width: 0; margin: 0; padding: calc(1px * var(--ui-scale)) calc(8px * var(--ui-scale)); border: 1px solid var(--border); border-radius: 999px; background: none; color: var(--text); font: inherit; font-size: var(--fs-meta-sm); text-align: left; text-decoration: none; overflow-wrap: anywhere; }
  button.project-live-chip, a.project-live-chip, summary.project-live-chip { cursor: pointer; }
  button.project-live-chip:hover, a.project-live-chip:hover, summary.project-live-chip:hover { border-color: var(--accent); }
  .project-live-chip::before { content: "●"; flex: none; color: var(--accent); }
  .project-live-chip.is-waiting::before { color: var(--warn); }
  .project-live-chip.is-stale { color: var(--muted); border-style: dashed; }
  .project-live-chip.is-stale::before { content: "○"; color: var(--muted); }
  .project-live-stack { min-width: 0; max-width: 100%; }
  .project-live-count { list-style: none; }
  .project-live-count::-webkit-details-marker { display: none; }
  .project-live-list { list-style: none; margin: calc(4px * var(--ui-scale)) 0 0; padding: 0; display: grid; gap: calc(4px * var(--ui-scale)); justify-items: start; min-width: 0; }
  .project-milestone-agents { color: var(--accent); font-size: var(--fs-meta-sm); font-weight: 600; white-space: nowrap; }
`.trim();
