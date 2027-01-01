// The Projects view (in the transcript's place, like the Inbox) and the
// project line under a group's head in the sidebar: what they show, from
// GET /api/projects, without the page. projects-ui.js loads and wires it.
//
// A project's name, key, milestone and label are a person's or an agent's
// text, some from paired relays: they go into the page through textContent
// only, never as HTML. A paired relay's rows are read-only, each with "Open
// there" to that project's page on its relay (`?project=<id>`, read by
// projects-ui.js openProjectFromAddress). That relay is the project's home:
// its section's head shows whether it is online, and the owner's edits
// happen on the home's own page, never from this list.
//
// The browser cannot import shared/ (only server/public is served): the
// socket event of shared/relay-asks.mjs is kept here, and
// projects-view.test.mjs asserts it matches.

import { fmtDate, t, tp } from './i18n-core.mjs';
import { dropOrderKeepingPlaces } from './project-page-drag.mjs';

export const PROJECTS_CHANGED_EVENT = 'projects_changed';

const STATE_TEXT = Object.freeze({
  draft: t('projects.state.draft', 'Draft'),
  active: t('projects.state.active', 'Active'),
  paused: t('projects.state.paused', 'Paused'),
  done: t('projects.state.done', 'Done'),
});
// A paired relay's state as Settings → Relays words it (remote-relays-settings.js).
const RELAY_STATUS_TEXT = Object.freeze({
  online: t('common.status.online', 'Online'),
  offline: t('common.status.offline', 'Offline'),
  unauthorized: t('projects.relay.unauthorized', 'Token not accepted'),
  error: t('common.status.error', 'Error'),
  unknown: t('projects.relay.unknown', 'Not checked yet'),
});
const THIS_RELAY = t('projects.relay.thisRelay', 'This relay');
const PAIRED_RELAY = t('projects.relay.paired', 'Paired relay');

function toText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

const verifiedOf = (verified, total) => t('projects.progress.verifiedOf', '{verified} of {total} verified', { verified, total });

/** An http(s) address to open a relay's page at, or ''. */
export function openThereUrl(url) {
  const text = toText(url);
  if (!text) return '';
  try {
    const parsed = new URL(text);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : '';
  } catch {
    return '';
  }
}

/** The query parameter of a link to a project's page. */
export const PROJECT_PARAM = 'project';

/** The address of project `projectId`'s page on the relay at `relayUrl`, or ''. */
export function projectThereUrl(relayUrl, projectId) {
  const base = openThereUrl(relayUrl);
  const id = toText(projectId);
  if (!base || !id) return base;
  const url = new URL(base);
  url.searchParams.set(PROJECT_PARAM, id);
  return url.href;
}

/**
 * `?project=<id>` of `href`: the id ('' when none), and the address without
 * the parameter (path + query + hash), or null when it has none.
 */
export function readProjectDeepLink(href) {
  let url;
  try {
    url = new URL(String(href || ''));
  } catch {
    return { projectId: '', cleanedPath: null };
  }
  if (!url.searchParams.has(PROJECT_PARAM)) return { projectId: '', cleanedPath: null };
  const projectId = toText(url.searchParams.get(PROJECT_PARAM));
  url.searchParams.delete(PROJECT_PARAM);
  // `&relay=<relayId>`: the page of a paired relay's project, read here.
  const relay = url.searchParams.has(RELAY_PARAM) ? toText(url.searchParams.get(RELAY_PARAM)) : null;
  url.searchParams.delete(RELAY_PARAM);
  const cleanedPath = `${url.pathname}${url.search}${url.hash}`;
  return relay === null ? { projectId, cleanedPath } : { projectId, relayId: relay, cleanedPath };
}

/** `?project=<id>&relay=<relayId>`: a paired relay's project page, opened on this relay. */
export const RELAY_PARAM = 'relay';

/** The tracker level from which a paired relay's project page opens in place. */
export const REMOTE_PAGE_LEVEL = 4;

// ─── The project open last ──────────────────────────────────────────────────

/**
 * This browser's last open project page: `{ relayId, projectId, at }`, one
 * entry; `remote: true` when `relayId` is a paired relay whose page was read here.
 */
export const LAST_PROJECT_KEY = 'oar.projects.lastOpen';

/** The project whose page was open last in this browser, or null. Broken data or storage that throws: null. */
export function readLastProject(storage) {
  try {
    const value = JSON.parse(storage?.getItem(LAST_PROJECT_KEY) || 'null');
    const projectId = toText(value?.projectId);
    if (!projectId) return null;
    const relayId = toText(value.relayId);
    return value.remote === true && relayId ? { relayId, projectId, remote: true } : { relayId, projectId };
  } catch {
    return null;
  }
}

/** Keeps `projectId` of relay `relayId` as the project open last; `remote` a paired relay's page read here. */
export function writeLastProject(storage, relayId, projectId, now = Date.now(), { remote = false } = {}) {
  const id = toText(projectId);
  if (!storage || !id) return;
  const entry = { relayId: toText(relayId), projectId: id, at: now };
  if (remote === true && entry.relayId) entry.remote = true;
  try {
    storage.setItem(LAST_PROJECT_KEY, JSON.stringify(entry));
  } catch {}
}

/** Forgets the project open last: Projects opens at the list again. */
export function forgetLastProject(storage) {
  try {
    storage?.removeItem(LAST_PROJECT_KEY);
  } catch {}
}

// ─── Where the view was scrolled to ─────────────────────────────────────────

/** A project page's scroll position, per relay and project: `{ top, at }`. */
export const PAGE_SCROLL_PREFIX = 'oar.projectPage.scroll.';
/** The projects whose position is kept; the least recently kept go first. */
export const PAGE_SCROLL_MAX = 200;
/** The list's own scroll position: `{ top, at }`, one entry. */
export const LIST_SCROLL_KEY = 'oar.projects.listScroll';

function pageScrollKey(relayId, projectId) {
  return `${PAGE_SCROLL_PREFIX}${toText(relayId) || 'self'}.${toText(projectId)}`;
}

function readScrollEntry(storage, key) {
  try {
    const value = JSON.parse(storage.getItem(key) || 'null');
    const top = Number(value?.top);
    return Number.isFinite(top) && top > 0 ? { top: Math.round(top), at: Number(value.at) || 0 } : null;
  } catch {
    return null;
  }
}

// Keeps `top` under `key` (0 or less: the entry goes); `prefix` and `max`
// drop the least recently kept entries past the cap. Storage that throws keeps nothing.
function keepScrollEntry(storage, key, top, now, prefix = '', max = 0) {
  if (!storage) return;
  try {
    const value = Math.round(Number(top));
    if (!Number.isFinite(value) || value <= 0) {
      storage.removeItem(key);
      return;
    }
    storage.setItem(key, JSON.stringify({ top: value, at: now }));
    if (!prefix) return;
    const entries = [];
    for (let i = 0; i < storage.length; i += 1) {
      const name = storage.key(i);
      if (name && name.startsWith(prefix)) entries.push({ name, at: readScrollEntry(storage, name)?.at || 0 });
    }
    entries.sort((a, b) => a.at - b.at);
    for (const entry of entries.slice(0, Math.max(0, entries.length - max))) storage.removeItem(entry.name);
  } catch {}
}

/** A project page's kept scroll position in this browser, or 0. */
export function readPageScroll(storage, relayId, projectId) {
  if (!storage || !toText(projectId)) return 0;
  return readScrollEntry(storage, pageScrollKey(relayId, projectId))?.top || 0;
}

/** Keeps a project page's scroll position; at the top, the entry goes. */
export function writePageScroll(storage, relayId, projectId, top, now = Date.now()) {
  if (!storage || !toText(projectId)) return;
  keepScrollEntry(storage, pageScrollKey(relayId, projectId), top, now, PAGE_SCROLL_PREFIX, PAGE_SCROLL_MAX);
}

/**
 * A page opened by the project's key: the position kept under the key goes
 * to its id, unless the id has one of its own.
 */
export function movePageScroll(storage, relayId, fromId, toId) {
  const from = toText(fromId);
  const to = toText(toId);
  if (!storage || !from || !to || from === to) return;
  const key = pageScrollKey(relayId, from);
  const entry = readScrollEntry(storage, key);
  try {
    storage.removeItem(key);
  } catch {
    return;
  }
  if (entry && !readPageScroll(storage, relayId, to)) writePageScroll(storage, relayId, to, entry.top, entry.at);
}

/** The list's kept scroll position in this browser, or 0. */
export function readListScroll(storage) {
  return storage ? readScrollEntry(storage, LIST_SCROLL_KEY)?.top || 0 : 0;
}

/** Keeps the list's scroll position; at the top, the entry goes. */
export function writeListScroll(storage, top, now = Date.now()) {
  keepScrollEntry(storage, LIST_SCROLL_KEY, top, now);
}

// ─── The order of the list ──────────────────────────────────────────────────

/**
 * This browser's order of the list: `{ v: 1, mode, sections: { <relayId>:
 * { ids, at } } }`, one entry. `mode` manual, name-asc or name-desc; `ids`
 * a section's manual order by project id; `at` its last write.
 */
export const PROJECT_ORDER_KEY = 'oar.projects.order';
export const ORDER_MODES = Object.freeze(['manual', 'name-asc', 'name-desc']);
/** The ids kept per section, and the sections kept; the least recently written sections go first. */
export const PROJECT_ORDER_MAX_IDS = 1000;
export const PROJECT_ORDER_MAX_SECTIONS = 50;
const ORDER_MODE_TEXT = Object.freeze({
  manual: t('projects.order.manual', 'Manual'),
  'name-asc': t('projects.order.nameAsc', 'A–Z'),
  'name-desc': t('projects.order.nameDesc', 'Z–A'),
});
const nameCollator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

function idList(value) {
  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string')) return null;
  return [...new Set(value.map(toText).filter(Boolean))];
}

function orderSections(value) {
  const sections = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return sections;
  for (const [key, entry] of Object.entries(value)) {
    const ids = idList(entry?.ids);
    if (!key || key === '__proto__' || !ids) continue;
    sections[key] = { ids, at: Number.isFinite(entry.at) ? entry.at : 0 };
  }
  return sections;
}

/**
 * The order kept in this browser: `{ mode, sections }`. A missing or broken
 * entry, another version, storage that throws: manual, nothing kept; a bad
 * mode or section falls back on its own. Never throws.
 */
export function readProjectOrder(storage) {
  let value = null;
  try {
    value = JSON.parse(storage?.getItem(PROJECT_ORDER_KEY) || 'null');
  } catch {}
  if (!value || typeof value !== 'object' || value.v !== 1) return { mode: 'manual', sections: {} };
  return { mode: ORDER_MODES.includes(value.mode) ? value.mode : 'manual', sections: orderSections(value.sections) };
}

/**
 * Keeps `order` (`{ mode, sections }`), capped: the sections written least
 * recently go past PROJECT_ORDER_MAX_SECTIONS, a section's ids past
 * PROJECT_ORDER_MAX_IDS (the bottom ones). Answers the capped order; storage
 * that throws keeps nothing, without an error.
 */
export function writeProjectOrder(storage, order) {
  const mode = ORDER_MODES.includes(order?.mode) ? order.mode : 'manual';
  const entries = Object.entries(orderSections(order?.sections))
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, PROJECT_ORDER_MAX_SECTIONS)
    .map(([key, entry]) => [key, { ids: entry.ids.slice(0, PROJECT_ORDER_MAX_IDS), at: entry.at }]);
  const kept = { mode, sections: Object.fromEntries(entries) };
  try {
    storage?.setItem(PROJECT_ORDER_KEY, JSON.stringify({ v: 1, ...kept }));
  } catch {}
  return kept;
}

/** The mode a click on the order button goes to: Manual → A–Z → Z–A → Manual. */
export function nextOrderMode(mode) {
  const at = ORDER_MODES.indexOf(mode);
  return ORDER_MODES[(at + 1) % ORDER_MODES.length];
}

/** "Manual", "A–Z" or "Z–A". */
export function orderModeText(mode) {
  return ORDER_MODE_TEXT[mode] || ORDER_MODE_TEXT.manual;
}

/**
 * A section's rows in the order shown. manual: those in `keptIds` in that
 * order, then the others (new to this browser) in the relay's order; nothing
 * kept, the relay's order. name-asc / name-desc: by the shown name, ties by
 * key then id; Z–A is the exact reverse of A–Z.
 */
export function orderRows(rows, keptIds, mode = 'manual') {
  const list = Array.isArray(rows) ? [...rows] : [];
  if (mode === 'name-asc' || mode === 'name-desc') {
    list.sort((a, b) => nameCollator.compare(a.name, b.name) || nameCollator.compare(a.key, b.key) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return mode === 'name-desc' ? list.reverse() : list;
  }
  const place = new Map();
  for (const id of Array.isArray(keptIds) ? keptIds : []) if (!place.has(id)) place.set(id, place.size);
  const kept = list.filter((row) => place.has(row.id)).sort((a, b) => place.get(a.id) - place.get(b.id));
  return [...kept, ...list.filter((row) => !place.has(row.id))];
}

/**
 * The section's new kept order after `dragged` lands on `target`'s `edge`:
 * the kept ids, completed with the shown ones not in it (in the order shown),
 * the shown ones moved among themselves; the ids not shown keep their
 * places. Null when nothing changes.
 */
export function projectMoveOrder(keptIds, shownIds, dragged, target, edge) {
  const kept = idList(keptIds) || [];
  const shown = idList(shownIds) || [];
  const known = new Set(kept);
  const all = [...kept, ...shown.filter((id) => !known.has(id))];
  const visible = new Set(shown);
  return dropOrderKeepingPlaces(all, all.filter((id) => !visible.has(id)), dragged, target, edge);
}

/** Move up, down, to the top or bottom of `order` (the ids shown): `{ target, edge }`, or null at that end. */
export function projectMoveStep(order, id, step) {
  const ids = Array.isArray(order) ? order : [];
  const at = ids.indexOf(id);
  const last = ids.length - 1;
  if (at < 0) return null;
  if (step === 'up') return at > 0 ? { target: ids[at - 1], edge: 'before' } : null;
  if (step === 'top') return at > 0 ? { target: ids[0], edge: 'before' } : null;
  if (step === 'down') return at < last ? { target: ids[at + 1], edge: 'after' } : null;
  if (step === 'bottom') return at < last ? { target: ids[last], edge: 'after' } : null;
  return null;
}

/** The key a section's order is kept under: its relay's id, `self` when this relay gives none. */
export function orderKeyOf(relay) {
  const relayId = toText(relay?.relayId);
  if (relayId) return relayId;
  return relay?.self === true ? 'self' : `paired:${toText(relay?.id)}`;
}

// The answers that say a project is not here for good.
const PROJECT_GONE_CODES = new Set(['PROJECT_NOT_FOUND', 'PROJECT_DELETED', 'PROJECT_MOVED', 'REMOTE_RELAY_UNKNOWN']);

/**
 * Whether a project page's failed load (`{ status, code }`) says the project
 * is not here for good: none, deleted, moved, or a relay not paired. A network
 * error, a timeout, a 5xx or an offline relay says nothing of it.
 */
export function isProjectGone(result) {
  return result?.status === 404 || PROJECT_GONE_CODES.has(toText(result?.code));
}

export function formatPausedUntil(value) {
  const text = toText(value);
  const date = new Date(text);
  if (!text || Number.isNaN(date.getTime())) return text;
  return fmtDate(date, 'dateTime');
}

/** "Paused until …", "Active", …; archived ones say so. */
export function projectStateText(project, { formatDate = formatPausedUntil } = {}) {
  const state = toText(project?.state);
  let text = STATE_TEXT[state] || t('projects.state.unknown', 'Unknown state');
  if (state === 'paused' && toText(project?.pausedUntil)) text = t('projects.state.pausedUntil', 'Paused until {date}', { date: formatDate(project.pausedUntil) });
  return project?.archived === true ? t('projects.state.archived', '{state} · archived', { state: text }) : text;
}

/** The bar and its words, or null (a draft, or none given). */
export function progressView(progress) {
  if (!progress || typeof progress !== 'object') return null;
  const verified = count(progress.verified);
  const total = count(progress.total);
  return {
    verified,
    total,
    percent: total > 0 ? Math.min(100, Math.round((verified / total) * 100)) : 0,
    // Built here in the UI language; the relay's English label (for agents) only when no counts came.
    label: progress.total == null && toText(progress.label) ? toText(progress.label) : (total === 0 ? t('projects.progress.noSlices', 'no slices') : verifiedOf(verified, total)),
  };
}

function rowModel(project, options) {
  const milestone = project?.currentMilestone;
  const pending = count(project?.progress?.pendingChecks);
  return {
    id: toText(project?.id),
    key: toText(project?.key),
    name: toText(project?.name) || toText(project?.key),
    stateText: projectStateText(project, options),
    milestone: milestone ? (toText(milestone.title) || toText(milestone.key)) : '',
    progress: progressView(project?.progress),
    // The service's count of verified slices whose commit check still runs.
    pendingText: pending ? tp('projects.row.pendingChecks', { one: '{count} commit check pending', other: '{count} commit checks pending' }, { count: pending }) : '',
    // The relay's count of the project's warnings (read the page for which).
    warningsText: count(project?.warnings) ? tp('projects.row.warnings', { one: '{count} warning', other: '{count} warnings' }, { count: count(project.warnings) }) : '',
  };
}

/**
 * A paired relay's dot and words: `{ status, text, seenText }`. `status` is
 * the dot's (online, offline, unauthorized, error, unknown); a relay not
 * online says when it was seen last, if ever (`formatSeen` of the time).
 */
export function relayStatusView(relay, { formatSeen = formatPausedUntil } = {}) {
  const raw = toText(relay?.status).toLowerCase();
  const status = Object.hasOwn(RELAY_STATUS_TEXT, raw) ? raw : 'unknown';
  const seen = toText(relay?.lastSeenAt);
  const seenText = status !== 'online' && seen ? t('projects.relay.lastSeen', 'last seen {date}', { date: formatSeen(seen) }) : '';
  return { status, text: seenText ? `${RELAY_STATUS_TEXT[status]} · ${seenText}` : RELAY_STATUS_TEXT[status], seenText };
}

/**
 * The sections the view shows, in the order the relay lists them (this
 * relay first): `{ id, name, self, url, status, rows, totalsText,
 * emptyText, problem }`; `status` (relayStatusView) is a paired relay's
 * only. `loading` before the first answer, `failed` when it failed.
 */
export function projectsModel({ relays = [], loading = false, failed = '', formatDate, formatSeen, order = null } = {}) {
  if (loading) return { message: t('projects.list.loading', 'Loading projects…'), sections: [] };
  if (failed) return { message: t('projects.list.failed', 'Projects could not be loaded: {error}', { error: failed }), sections: [] };
  const mode = ORDER_MODES.includes(order?.mode) ? order.mode : 'manual';
  const sections = (Array.isArray(relays) ? relays : []).map((relay) => {
    const self = relay?.self === true;
    const name = toText(relay?.name) || (self ? THIS_RELAY : PAIRED_RELAY);
    const status = self ? null : relayStatusView(relay, { formatSeen });
    // A paired relay at tracker level 4 or more: its rows open their page
    // here (read from it), "Open there" beside.
    const openRelayId = !self && Number(relay?.projectsLevel) >= REMOTE_PAGE_LEVEL ? toText(relay?.relayId) : '';
    // This browser's order of the section (readProjectOrder), kept under its relay's id.
    const orderKey = orderKeyOf(relay);
    // A paired relay's row: its page there, and that relay named as its home.
    const listed = (Array.isArray(relay?.projects) ? relay.projects : [])
      .map((project) => rowModel(project, { formatDate }))
      .filter((row) => row.id)
      .map((row) => ({ ...row, url: self ? '' : projectThereUrl(relay?.url, row.id), home: self ? '' : name, openRelayId }));
    const rows = orderRows(listed, order?.sections?.[orderKey]?.ids, mode);
    let problem = '';
    // Not reachable: when it was seen last, when known.
    if (relay?.reachable === false) {
      problem = toText(relay.error)
        ? t('projects.relay.unreachableWhy', 'Not reachable: {error}', { error: toText(relay.error) })
        : t('projects.relay.unreachable', 'Not reachable');
      if (status?.seenText) problem = `${problem} · ${status.seenText}`;
    }
    else if (toText(relay?.error)) problem = toText(relay.error);
    else if (toText(relay?.note)) problem = toText(relay.note);
    const totals = relay?.totals && typeof relay.totals === 'object' ? relay.totals : null;
    return {
      id: toText(relay?.id) || (self ? 'self' : ''),
      orderKey,
      name,
      self,
      status,
      // The relay itself, while no row of it links there.
      url: self || rows.length ? '' : openThereUrl(relay?.url),
      rows,
      totalsText: totals && count(totals.total) ? verifiedOf(count(totals.verified), count(totals.total)) : '',
      problem,
      emptyText: problem || rows.length ? '' : (self ? t('projects.list.emptyHere', 'No projects on this relay yet.') : t('projects.list.emptyThere', 'No projects there.')),
    };
  });
  return { message: '', sections, mode };
}

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function openThereLink(doc, href, label) {
  const link = el(doc, 'a', 'projects-open-there', t('common.action.openThere', 'Open there'));
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.setAttribute('aria-label', label);
  return link;
}

// A paired relay's row is read-only: no control here writes to it. Its home
// is named, and "Open there" goes to the home's page, where the owner edits.
// A row whose relay allows it (`openRelayId`) opens its page here instead.
// In manual order a row moves (projects-ui.js): dragged by itself, ⋮ for Move…,
// Alt+↑/↓ when focused; Enter opens it as a tap does.
function renderRow(doc, row, { readOnly, focusProjectId, movable }) {
  const item = el(doc, 'li', 'project-row');
  item.dataset.projectId = row.id;
  item.tabIndex = 0;
  if (row.openRelayId) {
    item.dataset.openRelayId = row.openRelayId;
    item.dataset.openRelayName = row.home;
  } else if (readOnly) item.classList.add('is-read-only');
  if (focusProjectId && focusProjectId === row.id) item.classList.add('is-focused');
  const head = el(doc, 'div', 'project-row-head');
  head.append(el(doc, 'span', 'project-name', row.name), el(doc, 'span', 'project-state', row.stateText));
  if (row.home) {
    head.append(el(doc, 'span', 'project-home', t('projects.row.home', 'Home: {relay}', { relay: row.home })));
    item.title = row.openRelayId
      ? t('projects.row.homedRead', '{name} is homed on {relay}; its page opens here, read from there.', { name: row.name, relay: row.home })
      : t('projects.row.homedEdit', '{name} is homed on {relay}; edits open there.', { name: row.name, relay: row.home });
  }
  if (row.url) {
    head.append(openThereLink(doc, row.url, row.home
      ? t('projects.row.openHome', 'Open {name} on {relay}, its home, to edit it', { name: row.name, relay: row.home })
      : t('projects.row.openNamed', 'Open {name} there', { name: row.name })));
  }
  if (movable) {
    const menu = el(doc, 'button', 'project-row-menu', '⋮');
    menu.type = 'button';
    menu.setAttribute('aria-haspopup', 'menu');
    menu.setAttribute('aria-label', t('projects.row.moveNamed', 'Move {name}', { name: row.name }));
    menu.title = t('projects.row.move', 'Move…');
    head.append(menu);
  }
  item.append(head);
  if (row.milestone) item.append(el(doc, 'div', 'project-milestone', t('projects.row.milestone', 'Milestone: {milestone}', { milestone: row.milestone })));
  if (row.progress) {
    const line = el(doc, 'div', 'project-progress');
    const bar = el(doc, 'div', 'project-bar');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', String(row.progress.total));
    bar.setAttribute('aria-valuenow', String(row.progress.verified));
    bar.setAttribute('aria-label', row.progress.label);
    const fill = el(doc, 'span', 'project-bar-fill');
    fill.style.width = `${row.progress.percent}%`;
    bar.append(fill);
    line.append(bar, el(doc, 'span', 'project-progress-label', row.progress.label));
    item.append(line);
  }
  if (row.pendingText) item.append(el(doc, 'div', 'project-checks', row.pendingText));
  // Warnings, and open cards once the relay gives them.
  const slot = el(doc, 'div', 'project-row-extra');
  slot.dataset.slot = 'cards';
  if (row.warningsText) slot.append(el(doc, 'span', 'project-warn-badge', `⚠ ${row.warningsText}`));
  slot.hidden = !slot.childNodes.length;
  item.append(slot);
  return item;
}

/**
 * The view's DOM. `showArchived` ticks the box; `focusProjectId` marks a row;
 * `order` (readProjectOrder) sorts the rows and names the order button's mode.
 */
export function renderProjects(doc, { relays = [], loading = false, failed = '', showArchived = false, focusProjectId = '', formatDate, formatSeen, order = null } = {}) {
  const root = el(doc, 'div', 'projects-view');
  const bar = el(doc, 'div', 'projects-toolbar');
  const mode = ORDER_MODES.includes(order?.mode) ? order.mode : 'manual';
  const toggle = el(doc, 'button', 'chat-title-action-btn projects-order-toggle', t('projects.order.button', 'Order: {mode}', { mode: orderModeText(mode) }));
  toggle.type = 'button';
  toggle.dataset.projectsOrder = mode;
  toggle.setAttribute('aria-label', t('projects.order.label', 'Project order: {mode}. Change to {next}.', { mode: orderModeText(mode), next: orderModeText(nextOrderMode(mode)) }));
  bar.append(toggle);
  const label = el(doc, 'label', 'projects-archived-toggle');
  const box = doc.createElement('input');
  box.type = 'checkbox';
  box.checked = showArchived === true;
  box.dataset.projectsArchived = '1';
  label.append(box, doc.createTextNode(` ${t('projects.list.showArchived', 'Show archived (this relay)')}`));
  bar.append(label);
  root.append(bar);
  // Where a move is announced ("Moved … to position 3 of 7").
  const live = el(doc, 'div', 'projects-live');
  live.setAttribute('role', 'status');
  live.setAttribute('aria-live', 'polite');
  root.append(live);
  const model = projectsModel({ relays, loading, failed, formatDate, formatSeen, order });
  if (model.message) {
    root.append(el(doc, 'p', 'projects-message', model.message));
    return root;
  }
  for (const section of model.sections) {
    const node = el(doc, 'section', `projects-section${section.self ? ' is-self' : ' is-paired'}`);
    node.dataset.relayId = section.id;
    const head = el(doc, 'div', 'projects-section-head');
    head.append(el(doc, 'h3', 'projects-section-name', section.name));
    if (section.status) {
      // The dot of Settings → Relays (.remote-relay-dot, index.html), with its words.
      const state = el(doc, 'span', 'projects-section-status');
      state.dataset.status = section.status.status;
      const dot = el(doc, 'span', 'remote-relay-dot');
      dot.dataset.status = section.status.status;
      dot.setAttribute('aria-hidden', 'true');
      state.append(dot, el(doc, 'span', 'projects-section-status-text', section.status.text));
      head.append(state);
    }
    if (section.totalsText) head.append(el(doc, 'span', 'projects-section-totals', section.totalsText));
    if (section.url) head.append(openThereLink(doc, section.url, t('projects.list.openRelay', 'Open {name}', { name: section.name })));
    node.append(head);
    if (section.problem) node.append(el(doc, 'p', 'projects-problem', section.problem));
    if (section.emptyText) node.append(el(doc, 'p', 'projects-empty', section.emptyText));
    if (section.rows.length) {
      const list = el(doc, 'ul', 'projects-list');
      // project-page-drag.mjs: "on" drags, "sorted" says why nothing moves.
      list.dataset.projectDrag = mode === 'manual' ? 'on' : 'sorted';
      list.dataset.relayId = section.orderKey;
      const movable = mode === 'manual' && section.rows.length > 1;
      for (const row of section.rows) list.append(renderRow(doc, row, { readOnly: !section.self, focusProjectId, movable }));
      node.append(list);
    }
    root.append(node);
  }
  return root;
}

// ─── The sidebar ─────────────────────────────────────────────────────────────

/** This relay's entry of GET /api/projects (`?scope=self`), or null. */
export function selfRelayOf(relays) {
  return (Array.isArray(relays) ? relays : []).find((relay) => relay?.self === true) || null;
}

/** The tracker level from which this relay's group can be attached to a paired relay's project. */
export const REMOTE_ATTACH_LEVEL = 5;

// A line's fields for a paired relay's project (`remoteGroupLinks`): its home
// named, greyed once that relay is no longer paired.
function remoteLineOf(link) {
  return { homeRelayId: toText(link.homeRelayId), homeName: toText(link.homeName), remote: true, ...(link.greyed === true ? { greyed: true } : {}) };
}

const remoteLineText = (link) => (link.greyed === true
  ? t('projects.line.notPaired', 'its relay is not paired')
  : t('projects.line.on', 'on {relay}', { relay: toText(link.homeName) || t('projects.line.aPairedRelay', 'a paired relay') }));

/**
 * groupId → { projects: [{ id, name }] in the order they were attached,
 * line: { projectId, text, progress, more } } for this relay's groups. A
 * draft or archived project is left out. A paired relay's project the group
 * is attached to (`remoteGroupLinks`) comes after this relay's; its entries
 * and line carry `homeRelayId`, `homeName`, `remote: true` and `greyed`
 * when that relay is no longer paired.
 */
export function groupProjectLines(selfRelay) {
  const selfId = toText(selfRelay?.relayId);
  const byGroup = new Map();
  for (const project of Array.isArray(selfRelay?.projects) ? selfRelay.projects : []) {
    if (!project || project.archived === true || project.state === 'draft' || !toText(project.id)) continue;
    for (const group of Array.isArray(project.groups) ? project.groups : []) {
      const groupId = toText(group?.groupId);
      if (!groupId || (selfId && toText(group.relayId) !== selfId)) continue;
      if (!byGroup.has(groupId)) byGroup.set(groupId, []);
      byGroup.get(groupId).push({ project, addedAt: toText(group.addedAt) });
    }
  }
  for (const entries of byGroup.values()) entries.sort((a, b) => (a.addedAt < b.addedAt ? -1 : a.addedAt > b.addedAt ? 1 : 0));
  for (const link of Array.isArray(selfRelay?.remoteGroupLinks) ? selfRelay.remoteGroupLinks : []) {
    const groupId = toText(link?.groupId);
    if (!groupId || !toText(link.projectId) || !toText(link.homeRelayId)) continue;
    if (!byGroup.has(groupId)) byGroup.set(groupId, []);
    byGroup.get(groupId).push({ project: { id: link.projectId, name: link.projectName, key: link.projectKey }, link });
  }
  const lines = new Map();
  for (const [groupId, entries] of byGroup) {
    const { project: first, link } = entries[0];
    const progress = link ? null : progressView(first.progress);
    const name = toText(first.name) || toText(first.key);
    lines.set(groupId, {
      projects: entries.map(({ project, link: remote }) => ({
        id: toText(project.id),
        name: toText(project.name) || toText(project.key),
        ...(remote ? remoteLineOf(remote) : {}),
      })),
      line: {
        projectId: toText(first.id),
        name,
        text: link ? remoteLineText(link) : progress ? progress.label : projectStateText(first),
        progress,
        more: entries.length - 1,
        ...(link ? remoteLineOf(link) : {}),
      },
    });
  }
  return lines;
}

/**
 * The projects a group can be attached to: this relay's (not a draft, not
 * archived, not attached yet), then those of each paired relay in `relays`
 * (GET /api/projects) at REMOTE_ATTACH_LEVEL that lets this relay attach
 * (`remoteAllowed.ops`), with `relayId` and `relayName`.
 */
export function attachChoices(selfRelay, groupId, relays = []) {
  const id = toText(groupId);
  const own = (Array.isArray(selfRelay?.projects) ? selfRelay.projects : [])
    .filter((project) => project && project.archived !== true && project.state !== 'draft' && toText(project.id))
    .filter((project) => !(Array.isArray(project.groups) ? project.groups : []).some((group) => toText(group?.groupId) === id))
    .map((project) => ({ id: toText(project.id), name: toText(project.name) || toText(project.key), stateText: projectStateText(project) }));
  const linked = new Set((Array.isArray(selfRelay?.remoteGroupLinks) ? selfRelay.remoteGroupLinks : [])
    .filter((link) => toText(link?.groupId) === id)
    .map((link) => `${toText(link.homeRelayId)} ${toText(link.projectId)}`));
  const remote = [];
  for (const relay of Array.isArray(relays) ? relays : []) {
    const relayId = toText(relay?.relayId);
    if (!relay || relay.self === true || !relayId || relay.reachable === false) continue;
    const ops = Array.isArray(relay.remoteAllowed?.ops) ? relay.remoteAllowed.ops : [];
    if (!(Number(relay.projectsLevel) >= REMOTE_ATTACH_LEVEL) || !ops.includes('group.attach')) continue;
    const relayName = toText(relay.name) || PAIRED_RELAY;
    for (const project of Array.isArray(relay.projects) ? relay.projects : []) {
      const projectId = toText(project?.id);
      if (!projectId || project.archived === true || project.state === 'draft' || linked.has(`${relayId} ${projectId}`)) continue;
      remote.push({ id: projectId, name: toText(project.name) || toText(project.key), stateText: projectStateText(project), relayId, relayName });
    }
  }
  return [...own, ...remote];
}

/** The line under a group's head: name · label, a thin bar, "+n"; a paired relay's project names its home. */
export function renderGroupProjectLine(doc, groupId, line) {
  const link = el(doc, 'a', `conv-project-line${line.greyed ? ' is-greyed' : ''}`);
  link.href = '#';
  link.dataset.projectLine = toText(groupId);
  link.dataset.projectId = line.projectId;
  if (line.remote) {
    link.dataset.homeRelayId = toText(line.homeRelayId);
    link.dataset.homeName = toText(line.homeName);
  }
  link.title = line.more
    ? tp('projects.line.titleMore', { one: '{name} · {text} (and {count} more project)', other: '{name} · {text} (and {count} more projects)' }, { name: line.name, text: line.text, count: line.more })
    : `${line.name} · ${line.text}`;
  link.append(el(doc, 'span', 'conv-project-name', line.name), el(doc, 'span', `conv-project-label${line.remote ? ' conv-project-home' : ''}`, line.text));
  if (line.progress) {
    const bar = el(doc, 'span', 'conv-project-bar');
    const fill = el(doc, 'span', 'conv-project-bar-fill');
    fill.style.width = `${line.progress.percent}%`;
    bar.append(fill);
    link.append(bar);
  }
  if (line.more) link.append(el(doc, 'span', 'conv-project-more', `+${line.more}`));
  return link;
}

// The view's and the line's look; projects-ui.js adds it to the page once.
export const PROJECTS_CSS = `
  #projects-btn[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
  body.projects-view-active #input-area, body.projects-view-active #pending-question-banner { display: none; }
  .projects-view { display: grid; gap: calc(10px * var(--ui-scale)); padding: calc(4px * var(--ui-scale)) 0 calc(12px * var(--ui-scale)); }
  .projects-toolbar { display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: calc(6px * var(--ui-scale)); font-size: var(--fs-meta-sm); color: var(--muted); }
  .projects-order-toggle { white-space: nowrap; }
  .projects-live { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
  .project-row-menu {
    flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center; align-self: center;
    width: 44px; height: 44px; margin-left: auto; padding: 0; border: 0; border-radius: calc(6px * var(--ui-scale));
    background: transparent; color: var(--muted); font-size: var(--fs-meta-md); cursor: pointer;
  }
  .projects-open-there + .project-row-menu { margin-left: 0; }
  .project-row-menu:hover, .project-row-menu:focus-visible { color: var(--accent); background: var(--bg3); }
  .project-row:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .projects-list[data-project-drag="on"] > .project-row { touch-action: pan-y; }
  /* Drag and drop (project-page-drag.mjs), as on a project's page. */
  .project-page-dragging, .project-page-dragging * { cursor: grabbing; user-select: none; -webkit-user-select: none; }
  .project-row.project-drag-source { opacity: 0.35; }
  .project-row.project-drag-lifted { box-shadow: 0 0 0 2px var(--accent); }
  .project-row.project-drag-ghost {
    position: fixed; z-index: 12900; margin: 0; pointer-events: none; list-style: none;
    border-color: var(--accent); box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45); opacity: 0.95; will-change: transform;
  }
  .project-row.project-drop-before, .project-row.project-drop-after { position: relative; }
  .project-row.project-drop-before::before, .project-row.project-drop-after::after {
    content: ''; position: absolute; left: calc(4px * var(--ui-scale)); right: calc(4px * var(--ui-scale)); height: calc(3px * var(--ui-scale));
    border-radius: calc(2px * var(--ui-scale)); background: var(--accent); pointer-events: none;
  }
  .project-row.project-drop-before::before { top: calc(-5px * var(--ui-scale)); }
  .project-row.project-drop-after::after { bottom: calc(-5px * var(--ui-scale)); }
  @media (pointer: coarse), (max-width: 640px) {
    .projects-order-toggle { min-height: 44px; }
  }
  .projects-archived-toggle { display: inline-flex; align-items: center; gap: calc(4px * var(--ui-scale)); cursor: pointer; }
  .projects-section { display: grid; gap: calc(6px * var(--ui-scale)); }
  .projects-section-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: calc(8px * var(--ui-scale)); }
  .projects-section-name { margin: 0; font-size: var(--fs-meta-md); overflow-wrap: anywhere; }
  .projects-section-totals { color: var(--muted); font-size: var(--fs-meta-sm); }
  .projects-section-status { display: inline-flex; align-items: center; gap: calc(5px * var(--ui-scale)); color: var(--muted); font-size: var(--fs-meta-sm); min-width: 0; }
  .project-home {
    padding: 0 calc(6px * var(--ui-scale)); border: 1px solid var(--border); border-radius: 999px;
    background: var(--bg3); color: var(--muted); font-size: var(--fs-meta-xs); min-width: 0;
  }
  .projects-open-there { margin-left: auto; font-size: var(--fs-meta-sm); color: var(--accent); }
  .project-row .projects-open-there { display: inline-flex; align-items: center; min-height: 44px; padding: 0 calc(4px * var(--ui-scale)); }
  .projects-problem, .projects-empty, .projects-message { margin: 0; color: var(--muted); font-size: var(--fs-meta-sm); overflow-wrap: anywhere; }
  .projects-list { list-style: none; margin: 0; padding: 0; display: grid; gap: calc(6px * var(--ui-scale)); }
  .project-row {
    display: grid; gap: calc(4px * var(--ui-scale)); padding: calc(8px * var(--ui-scale));
    border: 1px solid var(--border); border-radius: calc(8px * var(--ui-scale)); background: var(--bg2);
    min-width: 0; overflow-wrap: anywhere;
  }
  .project-row.is-focused { border-color: var(--accent); }
  .project-row:not(.is-read-only) { cursor: pointer; min-height: 44px; }
  .project-row:not(.is-read-only):hover, .project-row:not(.is-read-only):active { border-color: var(--accent); }
  .project-row-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: calc(8px * var(--ui-scale)); }
  .project-name { font-weight: 600; min-width: 0; }
  .project-state, .project-milestone, .project-checks { color: var(--muted); font-size: var(--fs-meta-sm); }
  .project-row-extra { display: flex; flex-wrap: wrap; gap: calc(6px * var(--ui-scale)); }
  .project-warn-badge, .project-slice-warn {
    padding: 0 calc(6px * var(--ui-scale)); border: 1px solid var(--warn); border-radius: 999px;
    background: color-mix(in srgb, var(--warn) 14%, var(--bg2)); color: var(--warn);
    font-size: var(--fs-meta-xs); white-space: nowrap;
  }
  .project-progress { display: flex; align-items: center; gap: calc(8px * var(--ui-scale)); font-size: var(--fs-meta-sm); }
  .project-bar, .conv-project-bar {
    position: relative; flex: 1 1 auto; min-width: calc(40px * var(--ui-scale)); max-width: calc(240px * var(--ui-scale));
    height: calc(4px * var(--ui-scale)); border-radius: 999px; background: var(--bg3); overflow: hidden;
  }
  .project-bar-fill, .conv-project-bar-fill { position: absolute; inset: 0 auto 0 0; background: var(--accent); }
  .conv-project-line {
    display: flex; align-items: center; gap: calc(5px * var(--ui-scale)); margin-top: calc(2px * var(--ui-scale));
    color: var(--muted); font-size: var(--fs-meta-xs); text-decoration: none; min-width: 0;
  }
  .conv-project-line:hover .conv-project-name, .conv-project-line:focus-visible .conv-project-name { color: var(--accent); }
  .conv-project-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .conv-project-label { flex: 0 0 auto; white-space: nowrap; }
  .conv-project-bar { flex: 0 1 calc(48px * var(--ui-scale)); min-width: calc(24px * var(--ui-scale)); height: calc(3px * var(--ui-scale)); }
  .conv-project-more { flex: 0 0 auto; }
  .conv-project-line.is-greyed { opacity: 0.6; }
  .conv-project-home { overflow: hidden; text-overflow: ellipsis; min-width: 0; flex: 0 1 auto; }
  .projects-attach-list { list-style: none; margin: 0; padding: 0; display: grid; gap: calc(4px * var(--ui-scale)); }
  .projects-attach-choice { width: 100%; text-align: left; overflow-wrap: anywhere; }
`;
