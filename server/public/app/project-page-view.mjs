// A project's page (in the Projects view's place): what it shows, from
// GET /api/projects/:projectId, without the page. project-page-ui.js loads
// and wires it.
//
// Four blocks, in this order: the milestones and their slices (the current
// milestone open), what waits on the owner, the sessions that carry the
// project, and the changes since the last visit. Every name, title, note and
// card line is a person's or an agent's text, some from paired relays: it
// goes into the page through textContent only, never as HTML. A paired
// relay's card or session opens on that relay ("Open there"); nothing of a
// paired relay is answered here.
//
// The last visit is kept in this browser (localStorage, per relay and
// project): the highest change number seen.

import { buildVerificationItem, formatInboxAge, inboxSessionUrl } from './inbox-view.mjs';
import { formatPausedUntil, openThereUrl, progressView, projectStateText } from './projects-view.mjs';

export const PROJECT_PAGE_BLOCKS = Object.freeze(['milestones', 'waiting', 'running', 'changes']);
export const LAST_SEEN_PREFIX = 'oar.projectPage.seen.';
// Projects whose last visit is kept; the oldest visits go first.
export const LAST_SEEN_MAX = 200;
// Pages of older changes read at most to reach the last visit.
export const SINCE_VISIT_PAGES_MAX = 5;

const SLICE_STATE_TEXT = Object.freeze({
  planned: 'Planned',
  ready: 'Ready',
  in_progress: 'In progress',
  implemented: 'Implemented',
  verified: 'Verified',
  dropped: 'Dropped',
});
const CHECK_TEXT = Object.freeze({
  ok: 'on the target branch',
  not_on_target: 'not on the target branch',
  missing: 'not found in the checkout',
  pending: 'not checked yet',
});
const WHO_TEXT = Object.freeze({ owner: 'You', home_agent: 'An agent here', paired_agent: 'An agent on a paired relay' });
const CARD_KIND_TEXT = Object.freeze({ ask: 'Ask', question: 'Question', board: 'Plan board', plan: 'Plan board' });
const READ_ONLY_TEXT = Object.freeze({
  draft: 'A draft: a proposal, read-only here until it is made active.',
  archived: 'Archived: read-only.',
  moving: 'Moving to another relay: read-only until it is there.',
});
const EDITED_FIELDS = Object.freeze({
  key: 'key', title: 'title', goal: 'goal', name: 'name', notes: 'notes', specRef: 'spec', dependsOn: 'dependencies',
  ownerVerifies: 'owner verifies', state: 'state', pausedUntil: 'pause', pauseNote: 'pause', rules: 'rules',
  repo: 'repository', staleDays: 'stale days', archived: 'archive',
});

function toText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function obj(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function seqOf(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function shortId(id) {
  const text = toText(id);
  return text.length > 8 ? text.slice(0, 8) : text;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

// ─── The last visit ─────────────────────────────────────────────────────────

function lastSeenKey(relayId, projectId) {
  return `${LAST_SEEN_PREFIX}${toText(relayId) || 'self'}.${toText(projectId)}`;
}

function readEntry(storage, key) {
  try {
    const value = JSON.parse(storage.getItem(key) || 'null');
    return seqOf(value?.seq) ? { seq: value.seq, at: Number(value.at) || 0 } : null;
  } catch {
    return null;
  }
}

/** The highest change number seen of a project in this browser, or null. */
export function readLastSeen(storage, relayId, projectId) {
  if (!storage || !toText(projectId)) return null;
  return readEntry(storage, lastSeenKey(relayId, projectId))?.seq ?? null;
}

/**
 * Keeps `seq` as the project's last seen change when it is higher than the
 * kept one, and drops the oldest visits past LAST_SEEN_MAX projects.
 */
export function writeLastSeen(storage, relayId, projectId, seq, now = Date.now()) {
  if (!storage || !toText(projectId) || !seqOf(seq)) return;
  const key = lastSeenKey(relayId, projectId);
  const kept = readEntry(storage, key);
  try {
    storage.setItem(key, JSON.stringify({ seq: Math.max(seq, kept?.seq || 0), at: now }));
    const visits = [];
    for (let i = 0; i < storage.length; i += 1) {
      const name = storage.key(i);
      if (name && name.startsWith(LAST_SEEN_PREFIX)) visits.push({ name, at: readEntry(storage, name)?.at || 0 });
    }
    visits.sort((a, b) => a.at - b.at);
    for (const visit of visits.slice(0, Math.max(0, visits.length - LAST_SEEN_MAX))) storage.removeItem(visit.name);
  } catch {}
}

// ─── The model ──────────────────────────────────────────────────────────────

function checkText(check) {
  const result = toText(check?.result);
  if (!result) return '';
  const words = toText(check?.evidence) || CHECK_TEXT[result] || result;
  return `Commit check: ${words}`;
}

function linkModel(link) {
  const kind = toText(link?.kind);
  const label = toText(link?.title) || toText(link?.ref);
  const href = ['url', 'pr'].includes(kind) ? openThereUrl(link?.ref) : '';
  return { kind, text: `${kind || 'link'}: ${label}`, href };
}

function ownerModel(claimed) {
  const owner = obj(claimed);
  const id = toText(owner.conversationId);
  if (!id) return null;
  if (owner.local === true) return { text: toText(owner.title) || 'Untitled session', sessionId: id };
  return { text: `${toText(owner.relayName) || 'another relay'} · ${shortId(id)}`, sessionId: '' };
}

function sliceModel(slice, { links, readOnly }) {
  const verified = obj(slice?.verified);
  const isVerified = slice?.state === 'verified';
  const check = isVerified ? obj(verified.check) : {};
  const checkResult = toText(check.result) || (isVerified ? toText(slice?.commitCheck) : '');
  return {
    id: toText(slice?.id),
    key: toText(slice?.key),
    title: toText(slice?.title),
    state: toText(slice?.state),
    stateText: SLICE_STATE_TEXT[slice?.state] || 'Unknown',
    owner: ownerModel(slice?.claimed),
    awaitingOwner: slice?.awaitingOwner === true,
    commit: isVerified ? toText(verified.commit) : '',
    note: isVerified ? toText(verified.note) : '',
    checkResult: checkResult && checkResult !== 'none' ? checkResult : '',
    checkText: checkResult && checkResult !== 'none' ? checkText({ ...check, result: checkResult }) : '',
    // A pending check (on a verified slice, or one waiting on the owner).
    checkAgain: !readOnly && slice?.commitCheck === 'pending',
    links: links.filter((link) => toText(link?.sliceId) === toText(slice?.id)).map(linkModel),
  };
}

function relayLabel(relay) {
  return relay?.self ? '' : (toText(relay?.name) || 'Paired relay');
}

function activityModel(relays, { now }) {
  const sessions = [];
  const cards = [];
  const notes = [];
  for (const relay of list(relays)) {
    const self = relay?.self === true;
    const url = self ? '' : openThereUrl(relay?.url);
    const from = { relayId: toText(relay?.id) || (self ? 'self' : ''), relayName: relayLabel(relay), self, url };
    if (!self) {
      const seen = toText(relay?.seenAt) ? formatInboxAge(relay.seenAt, now) : '';
      const problem = toText(relay?.error) || (relay?.reachable === false ? 'not reachable' : '');
      if (problem) notes.push(`${from.relayName}: ${problem}${seen ? `; shown as it was ${seen === 'just now' ? 'just now' : `${seen} ago`}` : ''}.`);
      else if (toText(relay?.note)) notes.push(`${from.relayName}: ${toText(relay.note)}`);
    }
    for (const session of list(relay?.sessions)) {
      const id = toText(session?.id);
      if (!id) continue;
      const at = toText(session?.lastActivityAt);
      const age = at ? formatInboxAge(at, now) : '';
      sessions.push({
        ...from,
        id,
        title: toText(session?.title) || 'Untitled session',
        sliceKey: toText(session?.sliceKey),
        working: session?.working === true,
        stateText: session?.working === true ? 'working' : 'idle',
        lastText: age ? `last activity ${age === 'just now' ? 'just now' : `${age} ago`}` : '',
        openUrl: self ? '' : inboxSessionUrl(url, id),
      });
    }
    for (const card of list(relay?.cards)) {
      const id = toText(card?.id);
      if (!id) continue;
      const conversationId = toText(card?.conversationId);
      cards.push({
        ...from,
        id,
        kind: toText(card?.kind),
        kindText: CARD_KIND_TEXT[card?.kind] || 'Card',
        // This relay's own cards carry their line; a paired relay's never do.
        text: self ? toText(card?.title) : '',
        sliceKey: toText(card?.sliceKey),
        conversationId,
        age: toText(card?.filedAt) ? formatInboxAge(card.filedAt, now) : '',
        openUrl: self ? '' : inboxSessionUrl(url, conversationId),
      });
    }
  }
  sessions.sort((a, b) => Number(b.working) - Number(a.working));
  return { sessions, cards, notes };
}

function editedText(entry) {
  const fields = [...new Set(Object.keys(obj(entry.after)).map((field) => EDITED_FIELDS[field]).filter(Boolean))];
  return fields.length ? ` (${fields.join(', ')})` : '';
}

function historyText(entry, keys) {
  const before = obj(entry?.before);
  const after = obj(entry?.after);
  const slice = keys.slices.get(toText(entry?.sliceId)) || toText(after.key) || toText(before.key) || 'a slice';
  const milestone = keys.milestones.get(toText(entry?.milestoneId)) || toText(after.key) || toText(before.key) || 'a milestone';
  const stateOf = (value) => SLICE_STATE_TEXT[value] || toText(value);
  switch (entry?.action) {
    case 'project.create': return 'Project created';
    case 'project.update': return `Project edited${editedText(entry)}`;
    case 'project.archive': return 'Project archived';
    case 'project.unarchive': return 'Project taken out of the archive';
    case 'project.move_start': return 'Move to another relay started';
    case 'project.move_end': return 'Move to another relay did not happen';
    case 'project.move_in': return 'Project moved here from another relay';
    case 'milestone.add': return `Milestone ${milestone} added`;
    case 'milestone.update': return `Milestone ${milestone} edited${editedText(entry)}`;
    case 'milestone.close': return `Milestone ${milestone} closed`;
    case 'milestone.reopen': return `Milestone ${milestone} reopened`;
    case 'milestone.reorder': return 'Milestones reordered';
    case 'slice.add': return `Slice ${slice} added`;
    case 'slice.update': return `Slice ${slice} edited${editedText(entry)}`;
    case 'slice.move': return `Slice ${slice} moved to ${keys.milestones.get(toText(after.milestoneId)) || 'another milestone'}`;
    case 'slice.reorder': return `Slices reordered in ${milestone}`;
    case 'slice.state': {
      const from = stateOf(before.state);
      const to = stateOf(after.state);
      return from && to ? `${slice}: ${from} → ${to}` : `Slice ${slice} changed`;
    }
    case 'slice.verify_request': return `${slice}: verification asked of the owner`;
    case 'slice.commit_check': return `${slice}: commit check ${CHECK_TEXT[after.commitCheck] || toText(after.commitCheck) || 'done'}`;
    case 'link.add': return `Link added${toText(after.kind) ? ` (${toText(after.kind)})` : ''}`;
    case 'link.remove': return `Link removed${toText(before.kind) ? ` (${toText(before.kind)})` : ''}`;
    case 'group.attach': return 'Group attached';
    case 'group.detach': return 'Group detached';
    default: return toText(entry?.action) || 'Change';
  }
}

function changesModel(history, keys, { lastSeen, now }) {
  const entries = list(history?.entries).filter((entry) => seqOf(entry?.seq));
  const seen = seqOf(lastSeen);
  const rows = entries.slice().reverse().map((entry) => {
    const age = toText(entry.at) ? formatInboxAge(entry.at, now) : '';
    return {
      seq: entry.seq,
      text: historyText(entry, keys),
      who: WHO_TEXT[entry.who] || 'Someone',
      age: age === 'just now' ? age : (age ? `${age} ago` : ''),
      isNew: seen != null && entry.seq > seen,
      queued: !!toText(entry.queuedAt),
    };
  });
  const fresh = rows.filter((row) => row.isNew).length;
  let headText = 'Recent changes';
  if (seen != null) headText = fresh ? `${plural(fresh, 'change', 'changes')} since your last visit` : 'Nothing new since your last visit';
  return {
    rows,
    headText,
    newCount: fresh,
    older: seqOf(history?.before) && history?.more === true ? history.before : null,
    maxSeq: rows.length ? rows[0].seq : null,
  };
}

/**
 * The page, block by block, from the route's answer. `lastSeen`: the
 * highest change number of the last visit (null on a first visit).
 */
export function pageModel(page, { lastSeen = null, now = Date.now(), formatDate = formatPausedUntil } = {}) {
  const data = obj(page);
  const project = obj(data.project);
  const readOnlyReason = toText(data.readOnlyReason);
  const readOnly = data.readOnly === true || !!readOnlyReason;
  const links = list(data.links);
  const keys = { slices: new Map(), milestones: new Map() };
  const current = toText(data.currentMilestoneId);
  const milestones = list(data.milestones).map((milestone) => {
    keys.milestones.set(toText(milestone?.id), toText(milestone?.key));
    const slices = list(milestone?.slices).map((slice) => {
      keys.slices.set(toText(slice?.id), toText(slice?.key));
      return sliceModel(slice, { links, readOnly });
    });
    return {
      id: toText(milestone?.id),
      key: toText(milestone?.key),
      title: toText(milestone?.title) || toText(milestone?.key),
      closed: milestone?.state === 'closed',
      progress: progressView(milestone?.progress),
      open: !!current && toText(milestone?.id) === current,
      slices,
    };
  });
  const activity = activityModel(data.activity, { now });
  const verifications = list(data.verifications).filter((item) => toText(item?.id));
  return {
    id: toText(project.id),
    name: toText(project.name) || toText(project.key) || 'Project',
    key: toText(project.key),
    stateText: projectStateText(project, { formatDate }),
    readOnly,
    readOnlyText: readOnly ? (READ_ONLY_TEXT[readOnlyReason] || 'Read-only.') : '',
    progress: progressView(data.progress),
    projectLinks: links.filter((link) => !toText(link?.sliceId)).map(linkModel),
    blocks: {
      milestones: { milestones, emptyText: milestones.length ? '' : 'No milestones yet.' },
      waiting: {
        verifications,
        cards: activity.cards,
        emptyText: verifications.length || activity.cards.length ? '' : 'Nothing waits on you.',
      },
      running: {
        sessions: activity.sessions,
        notes: activity.notes,
        emptyText: activity.sessions.length ? '' : 'No session carries this project.',
      },
      changes: (() => {
        const changes = changesModel(data.history, keys, { lastSeen, now });
        return { ...changes, emptyText: changes.rows.length ? '' : 'No changes yet.' };
      })(),
    },
    // Filled once the relay gives them; shown only then.
    slots: {
      warnings: list(data.warnings).map((warning) => toText(warning?.text)).filter(Boolean),
      usage: toText(obj(data.usage).text),
      moveStuck: data.moveStuck ? `Its move to another relay is stuck${toText(data.moveStuck.since) ? ` since ${formatDate(data.moveStuck.since)}` : ''}.` : '',
    },
  };
}

// ─── The DOM ────────────────────────────────────────────────────────────────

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

function openThereLink(doc, url, label = 'Open there') {
  const link = el(doc, 'a', 'project-page-open-there', label);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function progressNode(doc, progress) {
  const line = el(doc, 'div', 'project-progress');
  const bar = el(doc, 'div', 'project-bar');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', String(progress.total));
  bar.setAttribute('aria-valuenow', String(progress.verified));
  bar.setAttribute('aria-label', progress.label);
  const fill = el(doc, 'span', 'project-bar-fill');
  fill.style.width = `${progress.percent}%`;
  bar.append(fill);
  line.append(bar, el(doc, 'span', 'project-progress-label', progress.label));
  return line;
}

function linksNode(doc, links) {
  const node = el(doc, 'ul', 'project-page-links');
  for (const link of links) {
    const item = el(doc, 'li', 'project-page-link');
    if (link.href) item.append(openThereLink(doc, link.href, link.text));
    else item.textContent = link.text;
    node.append(item);
  }
  return node;
}

function block(doc, id, title) {
  const node = el(doc, 'section', `project-page-block project-page-${id}`);
  node.dataset.block = id;
  node.append(el(doc, 'h3', 'project-page-block-title', title));
  return node;
}

function sliceNode(doc, slice, { projectId }) {
  const row = el(doc, 'li', `project-slice is-${slice.state || 'unknown'}`);
  row.dataset.sliceId = slice.id;
  const head = el(doc, 'div', 'project-slice-head');
  head.append(el(doc, 'span', 'project-slice-chip', slice.stateText), el(doc, 'span', 'project-slice-key', slice.key));
  head.append(el(doc, 'span', 'project-slice-title', slice.title));
  if (slice.awaitingOwner) head.append(el(doc, 'span', 'project-slice-waits', 'waits on you'));
  row.append(head);
  if (slice.owner) {
    const owner = el(doc, 'div', 'project-slice-owner', 'Owner session: ');
    if (slice.owner.sessionId) owner.append(actionButton(doc, 'project-page-session', slice.owner.text, { pageAction: 'open', sessionId: slice.owner.sessionId }));
    else owner.append(doc.createTextNode(slice.owner.text));
    row.append(owner);
  }
  if (slice.commit) row.append(el(doc, 'div', 'project-slice-commit', `Commit ${slice.commit}`));
  if (slice.checkText) {
    const check = el(doc, 'div', `project-slice-check is-${slice.checkResult}`, slice.checkText);
    if (slice.checkAgain) {
      check.append(doc.createTextNode(' '));
      check.append(actionButton(doc, 'project-page-check-again', 'Check again', { pageAction: 'check-again', projectId, sliceId: slice.id }));
    }
    row.append(check);
  } else if (slice.checkAgain) {
    row.append(actionButton(doc, 'project-page-check-again', 'Check again', { pageAction: 'check-again', projectId, sliceId: slice.id }));
  }
  if (slice.note) row.append(el(doc, 'p', 'project-slice-note', slice.note));
  if (slice.links.length) row.append(linksNode(doc, slice.links));
  return row;
}

function milestonesNode(doc, model) {
  const node = block(doc, 'milestones', 'Milestones and progress');
  const { milestones, emptyText } = model.blocks.milestones;
  if (emptyText) node.append(el(doc, 'p', 'project-page-empty', emptyText));
  for (const milestone of milestones) {
    const fold = el(doc, 'details', `project-milestone-fold${milestone.closed ? ' is-closed' : ''}`);
    fold.dataset.milestoneId = milestone.id;
    fold.open = milestone.open;
    const summary = el(doc, 'summary', 'project-milestone-head');
    summary.append(el(doc, 'span', 'project-milestone-title', milestone.title));
    if (milestone.closed) summary.append(el(doc, 'span', 'project-milestone-closed', 'closed'));
    if (milestone.progress) summary.append(el(doc, 'span', 'project-milestone-progress', milestone.progress.label));
    fold.append(summary);
    if (milestone.slices.length) {
      const slices = el(doc, 'ol', 'project-slices');
      for (const slice of milestone.slices) slices.append(sliceNode(doc, slice, { projectId: model.id }));
      fold.append(slices);
    } else {
      fold.append(el(doc, 'p', 'project-page-empty', 'No slices yet.'));
    }
    node.append(fold);
  }
  return node;
}

function readOnlyVerification(doc, item) {
  const node = el(doc, 'div', 'inbox-item project-page-card');
  node.dataset.itemId = toText(item.id);
  node.append(el(doc, 'span', 'project-page-card-kind', 'Verify'));
  node.append(doc.createTextNode(` ${[toText(item.sliceKey), toText(item.sliceTitle)].filter(Boolean).join(' · ')}`));
  return node;
}

function waitingNode(doc, model, { now }) {
  const node = block(doc, 'waiting', 'Waiting on you');
  const { verifications, cards, emptyText } = model.blocks.waiting;
  if (emptyText) node.append(el(doc, 'p', 'project-page-empty', emptyText));
  const self = { id: 'self', self: true, name: '' };
  for (const item of verifications) {
    node.append(model.readOnly ? readOnlyVerification(doc, item) : buildVerificationItem(doc, item, { relay: self, now }));
  }
  if (cards.length) {
    const rows = el(doc, 'ul', 'project-page-cards');
    for (const card of cards) {
      const row = el(doc, 'li', 'project-page-card');
      row.dataset.cardId = card.id;
      row.append(el(doc, 'span', 'project-page-card-kind', card.kindText));
      if (card.sliceKey) row.append(el(doc, 'span', 'project-page-card-slice', card.sliceKey));
      if (card.text) row.append(el(doc, 'span', 'project-page-card-text', card.text));
      if (card.relayName) row.append(el(doc, 'span', 'project-page-relay', card.relayName));
      if (card.age) row.append(el(doc, 'span', 'project-page-age', card.age));
      if (card.self && card.conversationId) row.append(actionButton(doc, 'project-page-session', 'Open', { pageAction: 'open', sessionId: card.conversationId }));
      else if (card.openUrl) row.append(openThereLink(doc, card.openUrl));
      rows.append(row);
    }
    node.append(rows);
  }
  return node;
}

function runningNode(doc, model) {
  const node = block(doc, 'running', 'Running now');
  const { sessions, notes, emptyText } = model.blocks.running;
  for (const note of notes) node.append(el(doc, 'p', 'project-page-note', note));
  if (emptyText) node.append(el(doc, 'p', 'project-page-empty', emptyText));
  if (!sessions.length) return node;
  const rows = el(doc, 'ul', 'project-page-sessions');
  for (const session of sessions) {
    const row = el(doc, 'li', `project-page-session-row${session.working ? ' is-working' : ''}`);
    row.dataset.sessionId = session.id;
    if (session.self) row.append(actionButton(doc, 'project-page-session', session.title, { pageAction: 'open', sessionId: session.id }));
    else row.append(el(doc, 'span', 'project-page-session-title', session.title));
    if (session.relayName) row.append(el(doc, 'span', 'project-page-relay', session.relayName));
    if (session.sliceKey) row.append(el(doc, 'span', 'project-page-card-slice', session.sliceKey));
    row.append(el(doc, 'span', 'project-page-session-state', session.stateText));
    if (session.lastText) row.append(el(doc, 'span', 'project-page-age', session.lastText));
    if (session.openUrl) row.append(openThereLink(doc, session.openUrl));
    rows.append(row);
  }
  node.append(rows);
  return node;
}

function changesNode(doc, model) {
  const changes = model.blocks.changes;
  const node = block(doc, 'changes', changes.headText);
  if (changes.emptyText) node.append(el(doc, 'p', 'project-page-empty', changes.emptyText));
  if (changes.rows.length) {
    const rows = el(doc, 'ol', 'project-page-history');
    for (const row of changes.rows) {
      const item = el(doc, 'li', `project-page-change${row.isNew ? ' is-new' : ''}`);
      item.dataset.seq = String(row.seq);
      item.append(el(doc, 'span', 'project-page-change-text', row.text));
      item.append(el(doc, 'span', 'project-page-change-who', row.who));
      if (row.queued) item.append(el(doc, 'span', 'project-page-change-who', 'delivered late'));
      if (row.age) item.append(el(doc, 'span', 'project-page-age', row.age));
      rows.append(item);
    }
    node.append(rows);
  }
  if (changes.older) node.append(actionButton(doc, 'project-page-older', 'Older changes', { pageAction: 'older', before: changes.older }));
  return node;
}

/**
 * The page's DOM. `page` the route's answer, or null while it loads;
 * `failed` a refusal to show instead (with `openThere`, the relay a moved
 * project went to); `settings(doc, page)` the settings fold, or null.
 */
export function renderProjectPage(doc, page, { lastSeen = null, now = Date.now(), failed = '', openThere = '', formatDate, settings = null } = {}) {
  const root = el(doc, 'div', 'project-page');
  const bar = el(doc, 'div', 'project-page-toolbar');
  bar.append(actionButton(doc, 'project-page-back', '← Projects', { pageAction: 'back' }));
  root.append(bar);
  if (failed || !page) {
    root.append(el(doc, 'p', 'projects-message', failed || 'Loading the project…'));
    const url = openThereUrl(openThere);
    if (url) root.append(openThereLink(doc, url));
    return root;
  }
  const model = pageModel(page, { lastSeen, now, formatDate });
  root.dataset.projectId = model.id;
  bar.append(actionButton(doc, 'project-page-refresh', 'Refresh', { pageAction: 'refresh' }));
  const head = el(doc, 'header', 'project-page-head');
  const title = el(doc, 'h2', 'project-page-name', model.name);
  head.append(title, el(doc, 'span', 'project-state', model.stateText));
  if (model.readOnlyText) head.append(el(doc, 'p', 'project-page-read-only', model.readOnlyText));
  if (model.progress) head.append(progressNode(doc, model.progress));
  for (const [slot, value] of Object.entries(model.slots)) {
    const node = el(doc, 'div', `project-page-slot project-page-${slot}`);
    node.dataset.slot = slot;
    const text = Array.isArray(value) ? value.join(' · ') : value;
    node.textContent = text;
    node.hidden = !text;
    head.append(node);
  }
  if (model.projectLinks.length) head.append(linksNode(doc, model.projectLinks));
  root.append(head);
  const fold = settings?.(doc, page);
  if (fold) root.append(fold);
  root.append(milestonesNode(doc, model), waitingNode(doc, model, { now }), runningNode(doc, model), changesNode(doc, model));
  return root;
}

// The page's look; project-page-ui.js adds it once. The Inbox's card look
// (the Verify cards) is the page's own already.
export const PROJECT_PAGE_CSS = `
  .project-row[data-project-id]:not(.is-read-only) .project-name { cursor: pointer; text-decoration: underline; text-decoration-color: var(--border); }
  .project-page { display: grid; gap: calc(12px * var(--ui-scale)); padding: calc(4px * var(--ui-scale)) 0 calc(16px * var(--ui-scale)); min-width: 0; overflow-wrap: anywhere; }
  .project-page-toolbar { display: flex; justify-content: space-between; gap: calc(8px * var(--ui-scale)); }
  .project-page-toolbar button, .project-page-check-again, .project-page-older, .project-page-session {
    background: var(--bg3); color: var(--text); border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale));
    padding: calc(3px * var(--ui-scale)) calc(8px * var(--ui-scale)); font-size: var(--fs-meta-sm); cursor: pointer; max-width: 100%;
    overflow-wrap: anywhere; text-align: left;
  }
  .project-page-toolbar button:hover, .project-page-check-again:hover, .project-page-older:hover, .project-page-session:hover { border-color: var(--accent); color: var(--accent); }
  .project-page-head { display: grid; gap: calc(6px * var(--ui-scale)); }
  .project-page-name { margin: 0; font-size: var(--fs-title, 1.1em); }
  .project-page-read-only, .project-page-slot { margin: 0; color: var(--muted); font-size: var(--fs-meta-sm); }
  .project-page-block { display: grid; gap: calc(6px * var(--ui-scale)); padding-top: calc(6px * var(--ui-scale)); border-top: 1px solid var(--border); }
  .project-page-block-title { margin: 0; font-size: var(--fs-meta-md); }
  .project-page-empty, .project-page-note { margin: 0; color: var(--muted); font-size: var(--fs-meta-sm); }
  .project-milestone-fold { border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale)); background: var(--bg2); padding: calc(6px * var(--ui-scale)) calc(8px * var(--ui-scale)); }
  .project-milestone-fold.is-closed { opacity: 0.8; }
  .project-milestone-head { display: flex; flex-wrap: wrap; gap: calc(8px * var(--ui-scale)); align-items: baseline; cursor: pointer; font-weight: 600; }
  .project-milestone-closed, .project-milestone-progress { color: var(--muted); font-weight: 400; font-size: var(--fs-meta-sm); }
  .project-slices, .project-page-cards, .project-page-sessions, .project-page-history, .project-page-links { list-style: none; margin: 0; padding: 0; display: grid; gap: calc(6px * var(--ui-scale)); }
  .project-slices { margin-top: calc(6px * var(--ui-scale)); }
  .project-slice { display: grid; gap: calc(3px * var(--ui-scale)); padding: calc(6px * var(--ui-scale)); border-radius: calc(6px * var(--ui-scale)); background: var(--bg); }
  .project-slice-head, .project-page-card, .project-page-session-row, .project-page-change { display: flex; flex-wrap: wrap; gap: calc(6px * var(--ui-scale)); align-items: baseline; min-width: 0; }
  .project-slice-chip, .project-page-card-kind { padding: 0 calc(6px * var(--ui-scale)); border: 1px solid var(--border); border-radius: 999px; font-size: var(--fs-meta-xs); white-space: nowrap; }
  .project-slice.is-verified .project-slice-chip { border-color: var(--accent); color: var(--accent); }
  .project-slice.is-dropped { opacity: 0.7; }
  .project-slice-key, .project-page-card-slice { font-family: var(--font-mono, monospace); font-size: var(--fs-meta-sm); }
  .project-slice-title { min-width: 0; }
  .project-slice-waits { color: var(--accent); font-size: var(--fs-meta-xs); font-weight: 600; }
  .project-slice-owner, .project-slice-commit, .project-slice-check, .project-page-relay, .project-page-age, .project-page-change-who, .project-page-session-state {
    color: var(--muted); font-size: var(--fs-meta-sm);
  }
  .project-slice-check.is-missing, .project-slice-check.is-not_on_target { color: var(--danger); }
  .project-slice-note { margin: 0; white-space: pre-wrap; font-size: var(--fs-meta-sm); }
  .project-page-session-row.is-working .project-page-session-state { color: var(--accent); font-weight: 600; }
  .project-page-change.is-new .project-page-change-text { font-weight: 600; }
  .project-page-open-there { color: var(--accent); font-size: var(--fs-meta-sm); }
  @media (max-width: 640px) {
    .project-page-toolbar button { min-height: calc(32px * var(--ui-scale)); }
    .project-slice-title { flex-basis: 100%; }
  }
`;
