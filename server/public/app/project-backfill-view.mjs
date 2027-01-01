// The Inbox card of an agent's backfill (relay_tool update_project
// backfill): the project, every slice with its milestone, state, commit,
// branch and note, who proposed it, and Confirm (the slices are booked, the
// commit checks run) or Discard (the backfill is gone). Only this relay's
// own Inbox carries it. Every text on it is the agent's and goes into the
// page as text only.

// Matches server/services/project-backfill-card.mjs BACKFILL_KIND;
// project-backfill-view.test.mjs asserts they match.
import { t, tp } from './i18n-core.mjs';

// common.sep.*: a language sets its own list, clause and label punctuation
// ("a, b", "label: value"); English keeps RC3's.
const sepList = (items) => (items.length ? items.map((item) => String(item ?? '')).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })) : '');

export const INBOX_BACKFILL_KIND = 'project_backfill';
export const BACKFILL_FIELD_CHARS = 200;
export const BACKFILL_NOTE_CHARS = 500;
// The commit as the card shows it: the first characters, the full id in its title.
export const BACKFILL_COMMIT_SHOWN = 12;

// The toast after an answer; a Confirm's says what its commit checks found (backfillDoneText).
export const BACKFILL_DONE_TEXT = Object.freeze({
  confirm: t('projects.backfill.confirmed', 'Confirmed: the slices are booked.'),
  discard: t('projects.backfill.discarded', 'Discarded: nothing was booked.'),
});

// A text with nodes in it: t() fills each {name} with slot(name), withNodes puts the node there.
const SLOT = '\u0000';
const slot = (name) => `${SLOT}${name}${SLOT}`;
const withNodes = (text, nodes) => text.split(SLOT).map((part, at) => (at % 2 ? nodes[part] : part)).filter((part) => part !== '' && part != null);

/**
 * The toast of an answer, by what it did: for a Confirm, the slices booked
 * and each merged slice's commit check as the answer has it (found on the
 * target branch, still pending, not found, or not checked). Only slices
 * filed as merged are checked. Without the answer's slices, the plain text.
 */
export function backfillDoneText(decision, answer = null) {
  if (decision !== 'confirm') return BACKFILL_DONE_TEXT.discard;
  const slices = Array.isArray(answer?.slices) ? answer.slices : null;
  if (!slices) return BACKFILL_DONE_TEXT.confirm;
  const tally = { ok: 0, pending: 0, notFound: 0, unchecked: 0 };
  for (const slice of slices) {
    const check = toText(slice?.check);
    if (!check && slice?.filed !== 'merged' && slice?.merged !== true) continue;
    if (check === 'ok') tally.ok += 1;
    else if (check === 'pending') tally.pending += 1;
    else if (check === 'missing' || check === 'not_on_target') tally.notFound += 1;
    else tally.unchecked += 1;
  }
  const parts = [];
  if (tally.ok) parts.push(tp('projects.backfill.found', { one: '{count} commit found on the target branch', other: '{count} commits found on the target branch' }, { count: tally.ok }));
  if (tally.pending) parts.push(tp('projects.backfill.pending', { one: '{count} check still pending', other: '{count} checks still pending' }, { count: tally.pending }));
  if (tally.notFound) parts.push(tp('projects.backfill.notFound', { one: '{count} commit not found on the target branch', other: '{count} commits not found on the target branch' }, { count: tally.notFound }));
  if (tally.unchecked) parts.push(tp('projects.backfill.unchecked', { one: '{count} commit not checked', other: '{count} commits not checked' }, { count: tally.unchecked }));
  const booked = tp('projects.backfill.booked', { one: 'Confirmed: {count} slice booked', other: 'Confirmed: {count} slices booked' }, { count: slices.length });
  return parts.length
    ? t('projects.backfill.bookedChecks', '{booked}; {checks}.', { booked, checks: parts.join(', ') })
    : t('projects.backfill.bookedNoMerge', '{booked}; none was merged, so no commit was checked.', { booked });
}

// Control and bidirectional-override characters: dropped from the agent's words.
const UNSAFE_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

function toText(value) {
  return String(value ?? '').trim();
}

/** An agent's word on the card: one line, unsafe characters dropped, clipped. */
export function backfillText(value, max = BACKFILL_FIELD_CHARS) {
  return String(value ?? '').replace(UNSAFE_CHARS, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function el(doc, tag, className = '', text = null) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== null && text !== undefined) node.textContent = String(text);
  return node;
}

function button(doc, className, label, data = {}) {
  const node = el(doc, 'button', className, label);
  node.type = 'button';
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined && value !== null && value !== '') node.dataset[key] = String(value);
  }
  return node;
}

/** "5 slices in 2 milestones, 3 merged". */
export function backfillSummary(slices) {
  const list = Array.isArray(slices) ? slices : [];
  const milestones = new Set(list.map((slice) => toText(slice?.milestone))).size;
  const merged = list.filter((slice) => slice?.state === 'merged').length;
  const inMilestones = tp('projects.backfill.milestones', { one: '{count} milestone', other: '{count} milestones' }, { count: milestones });
  const words = [tp('projects.backfill.slices', { one: '{count} slice in {milestones}', other: '{count} slices in {milestones}' }, { count: list.length, milestones: inMilestones })];
  if (merged) words.push(t('projects.backfill.merged', '{count} merged', { count: merged }));
  return sepList(words);
}

function sliceRow(doc, slice) {
  const row = el(doc, 'li', 'inbox-backfill-slice');
  const key = backfillText(slice?.key);
  row.dataset.key = key;
  const head = el(doc, 'div', 'inbox-backfill-slice-head');
  head.append(
    el(doc, 'code', 'inbox-backfill-key', `${backfillText(slice?.milestone)} / ${key}`),
    ' ',
    el(doc, 'span', 'inbox-backfill-title', backfillText(slice?.title)),
    ' ',
    el(doc, 'span', 'inbox-backfill-state', slice?.state === 'merged' ? t('projects.backfill.stateMerged', 'merged') : t('projects.backfill.stateImplemented', 'implemented')),
  );
  row.append(head);
  const commit = backfillText(slice?.commit, 64);
  const line = el(doc, 'div', 'inbox-backfill-commit');
  const code = el(doc, 'code', 'inbox-backfill-sha', commit.slice(0, BACKFILL_COMMIT_SHOWN));
  code.title = commit;
  const branch = backfillText(slice?.branch);
  line.append(...(branch
    ? withNodes(t('projects.backfill.commitOn', 'Commit {commit} on {branch}', { commit: slot('commit'), branch: slot('branch') }), { commit: code, branch: el(doc, 'code', 'inbox-backfill-branch', branch) })
    : withNodes(t('projects.backfill.commit', 'Commit {commit}', { commit: slot('commit') }), { commit: code })));
  row.append(line);
  const note = backfillText(slice?.note, BACKFILL_NOTE_CHARS);
  if (note) row.append(el(doc, 'div', 'inbox-backfill-note', note));
  return row;
}

/**
 * The card. `head` is the Inbox's head line of a card (kind, age, relay).
 * Confirm and Discard only on this relay's own pending card.
 */
export function buildBackfillItem(doc, item, { relay = null, head = null } = {}) {
  const card = el(doc, 'article', 'inbox-item inbox-card inbox-backfill');
  const id = toText(item?.id);
  card.dataset.itemId = id;
  card.dataset.kind = INBOX_BACKFILL_KIND;
  if (relay?.id) card.dataset.relayId = relay.id;
  card.dataset.status = toText(item?.status) || 'pending';
  if (head) card.append(head);
  const name = backfillText(item?.projectName) || backfillText(item?.projectKey) || '?';
  card.append(el(doc, 'div', 'inbox-item-header', t('projects.backfill.project', 'Project {name}', { name })));
  card.append(el(doc, 'p', 'inbox-item-question', backfillText(item?.question, BACKFILL_NOTE_CHARS)));
  const slices = Array.isArray(item?.slices) ? item.slices : [];
  card.append(el(doc, 'div', 'inbox-item-detail inbox-backfill-summary',
    t('projects.backfill.summary', "{summary}. Nothing counts until you confirm; then the commits are checked once against the project's repository.", { summary: backfillSummary(slices) })));
  const list = el(doc, 'ol', 'inbox-backfill-slices');
  for (const slice of slices) list.append(sliceRow(doc, slice));
  card.append(list);
  const sessionId = toText(item?.session?.id);
  const line = el(doc, 'div', 'inbox-item-session');
  if (sessionId && relay?.self) {
    const session = button(doc, 'inbox-open-session', backfillText(item?.session?.title) || t('projects.backfill.aSession', 'a session'), { inboxAction: 'open', sessionId });
    line.append(...withNodes(t('projects.backfill.proposedHere', 'Proposed by {session} on this relay', { session: slot('session') }), { session }));
  } else {
    line.append(t('projects.backfill.proposedBy', 'Proposed by {who}', { who: backfillText(item?.proposedByText) || t('projects.backfill.anotherRelay', 'an agent on another relay') }));
  }
  card.append(line);
  if (!relay?.self || item?.status !== 'pending') return card;
  const data = { relayId: 'self', itemId: id, projectId: toText(item?.projectId), version: Number.isInteger(item?.version) ? item.version : '' };
  const actions = el(doc, 'div', 'inbox-item-actions inbox-backfill-actions');
  actions.append(button(doc, 'inbox-answer inbox-backfill-confirm', t('common.action.confirm', 'Confirm'), { ...data, inboxAction: 'backfill-confirm' }));
  actions.append(button(doc, 'inbox-dismiss inbox-backfill-discard', t('common.action.discard', 'Discard'), { ...data, inboxAction: 'backfill-discard' }));
  card.append(actions);
  return card;
}
