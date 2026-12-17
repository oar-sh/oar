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

export const PROJECTS_CHANGED_EVENT = 'projects_changed';

const STATE_TEXT = Object.freeze({ draft: 'Draft', active: 'Active', paused: 'Paused', done: 'Done' });
// A paired relay's state as Settings → Relays words it (remote-relays-settings.js).
const RELAY_STATUS_TEXT = Object.freeze({
  online: 'Online',
  offline: 'Offline',
  unauthorized: 'Token not accepted',
  error: 'Error',
  unknown: 'Not checked yet',
});

function toText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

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
  return { projectId, cleanedPath: `${url.pathname}${url.search}${url.hash}` };
}

// ─── The project open last ──────────────────────────────────────────────────

/** This browser's last open project page: `{ relayId, projectId, at }`, one entry. */
export const LAST_PROJECT_KEY = 'oar.projects.lastOpen';

/** The project whose page was open last in this browser, or null. Broken data or storage that throws: null. */
export function readLastProject(storage) {
  try {
    const value = JSON.parse(storage?.getItem(LAST_PROJECT_KEY) || 'null');
    const projectId = toText(value?.projectId);
    return projectId ? { relayId: toText(value.relayId), projectId } : null;
  } catch {
    return null;
  }
}

/** Keeps `projectId` of relay `relayId` as the project open last. */
export function writeLastProject(storage, relayId, projectId, now = Date.now()) {
  const id = toText(projectId);
  if (!storage || !id) return;
  try {
    storage.setItem(LAST_PROJECT_KEY, JSON.stringify({ relayId: toText(relayId), projectId: id, at: now }));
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
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** "Paused until …", "Active", …; archived ones say so. */
export function projectStateText(project, { formatDate = formatPausedUntil } = {}) {
  const state = toText(project?.state);
  let text = STATE_TEXT[state] || 'Unknown state';
  if (state === 'paused' && toText(project?.pausedUntil)) text = `Paused until ${formatDate(project.pausedUntil)}`;
  return project?.archived === true ? `${text} · archived` : text;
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
    label: toText(progress.label) || (total === 0 ? 'no slices' : `${verified} of ${total} verified`),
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
    pendingText: pending ? plural(pending, 'commit check pending', 'commit checks pending') : '',
    // The relay's count of the project's warnings (read the page for which).
    warningsText: count(project?.warnings) ? plural(count(project.warnings), 'warning', 'warnings') : '',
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
  const seenText = status !== 'online' && seen ? `last seen ${formatSeen(seen)}` : '';
  return { status, text: seenText ? `${RELAY_STATUS_TEXT[status]} · ${seenText}` : RELAY_STATUS_TEXT[status], seenText };
}

/**
 * The sections the view shows, in the order the relay lists them (this
 * relay first): `{ id, name, self, url, status, rows, totalsText,
 * emptyText, problem }`; `status` (relayStatusView) is a paired relay's
 * only. `loading` before the first answer, `failed` when it failed.
 */
export function projectsModel({ relays = [], loading = false, failed = '', formatDate, formatSeen } = {}) {
  if (loading) return { message: 'Loading projects…', sections: [] };
  if (failed) return { message: `Projects could not be loaded: ${failed}`, sections: [] };
  const sections = (Array.isArray(relays) ? relays : []).map((relay) => {
    const self = relay?.self === true;
    const name = toText(relay?.name) || (self ? 'This relay' : 'Paired relay');
    const status = self ? null : relayStatusView(relay, { formatSeen });
    // A paired relay's row: its page there, and that relay named as its home.
    const rows = (Array.isArray(relay?.projects) ? relay.projects : [])
      .map((project) => rowModel(project, { formatDate }))
      .filter((row) => row.id)
      .map((row) => ({ ...row, url: self ? '' : projectThereUrl(relay?.url, row.id), home: self ? '' : name }));
    let problem = '';
    // Not reachable: when it was seen last, when known.
    if (relay?.reachable === false) problem = `Not reachable${toText(relay.error) ? `: ${toText(relay.error)}` : ''}${status?.seenText ? ` · ${status.seenText}` : ''}`;
    else if (toText(relay?.error)) problem = toText(relay.error);
    else if (toText(relay?.note)) problem = toText(relay.note);
    const totals = relay?.totals && typeof relay.totals === 'object' ? relay.totals : null;
    return {
      id: toText(relay?.id) || (self ? 'self' : ''),
      name,
      self,
      status,
      // The relay itself, while no row of it links there.
      url: self || rows.length ? '' : openThereUrl(relay?.url),
      rows,
      totalsText: totals && count(totals.total) ? `${count(totals.verified)} of ${count(totals.total)} verified` : '',
      problem,
      emptyText: problem || rows.length ? '' : (self ? 'No projects on this relay yet.' : 'No projects there.'),
    };
  });
  return { message: '', sections };
}

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function openThereLink(doc, href, label) {
  const link = el(doc, 'a', 'projects-open-there', 'Open there');
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.setAttribute('aria-label', label);
  return link;
}

// A paired relay's row is read-only: no control here writes to it. Its home
// is named, and "Open there" goes to the home's page, where the owner edits.
function renderRow(doc, row, { readOnly, focusProjectId }) {
  const item = el(doc, 'li', 'project-row');
  item.dataset.projectId = row.id;
  if (readOnly) item.classList.add('is-read-only');
  if (focusProjectId && focusProjectId === row.id) item.classList.add('is-focused');
  const head = el(doc, 'div', 'project-row-head');
  head.append(el(doc, 'span', 'project-name', row.name), el(doc, 'span', 'project-state', row.stateText));
  if (row.home) {
    head.append(el(doc, 'span', 'project-home', `Home: ${row.home}`));
    item.title = `${row.name} is homed on ${row.home}; edits open there.`;
  }
  if (row.url) head.append(openThereLink(doc, row.url, row.home ? `Open ${row.name} on ${row.home}, its home, to edit it` : `Open ${row.name} there`));
  item.append(head);
  if (row.milestone) item.append(el(doc, 'div', 'project-milestone', `Milestone: ${row.milestone}`));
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

/** The view's DOM. `showArchived` ticks the box; `focusProjectId` marks a row. */
export function renderProjects(doc, { relays = [], loading = false, failed = '', showArchived = false, focusProjectId = '', formatDate, formatSeen } = {}) {
  const root = el(doc, 'div', 'projects-view');
  const bar = el(doc, 'div', 'projects-toolbar');
  const label = el(doc, 'label', 'projects-archived-toggle');
  const box = doc.createElement('input');
  box.type = 'checkbox';
  box.checked = showArchived === true;
  box.dataset.projectsArchived = '1';
  label.append(box, doc.createTextNode(' Show archived (this relay)'));
  bar.append(label);
  root.append(bar);
  const model = projectsModel({ relays, loading, failed, formatDate, formatSeen });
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
    if (section.url) head.append(openThereLink(doc, section.url, `Open ${section.name}`));
    node.append(head);
    if (section.problem) node.append(el(doc, 'p', 'projects-problem', section.problem));
    if (section.emptyText) node.append(el(doc, 'p', 'projects-empty', section.emptyText));
    if (section.rows.length) {
      const list = el(doc, 'ul', 'projects-list');
      for (const row of section.rows) list.append(renderRow(doc, row, { readOnly: !section.self, focusProjectId }));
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

/**
 * groupId → { projects: [{ id, name }] in the order they were attached,
 * line: { projectId, text, progress, more } } for this relay's groups. A
 * draft or archived project is left out.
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
  const lines = new Map();
  for (const [groupId, entries] of byGroup) {
    entries.sort((a, b) => (a.addedAt < b.addedAt ? -1 : a.addedAt > b.addedAt ? 1 : 0));
    const first = entries[0].project;
    const progress = progressView(first.progress);
    const name = toText(first.name) || toText(first.key);
    lines.set(groupId, {
      projects: entries.map(({ project }) => ({ id: toText(project.id), name: toText(project.name) || toText(project.key) })),
      line: {
        projectId: toText(first.id),
        name,
        text: progress ? progress.label : projectStateText(first),
        progress,
        more: entries.length - 1,
      },
    });
  }
  return lines;
}

/** The projects a group can be attached to: this relay's, not a draft, not archived, not attached yet. */
export function attachChoices(selfRelay, groupId) {
  const id = toText(groupId);
  return (Array.isArray(selfRelay?.projects) ? selfRelay.projects : [])
    .filter((project) => project && project.archived !== true && project.state !== 'draft' && toText(project.id))
    .filter((project) => !(Array.isArray(project.groups) ? project.groups : []).some((group) => toText(group?.groupId) === id))
    .map((project) => ({ id: toText(project.id), name: toText(project.name) || toText(project.key), stateText: projectStateText(project) }));
}

/** The line under a group's head: name · label, a thin bar, "+n". */
export function renderGroupProjectLine(doc, groupId, line) {
  const link = el(doc, 'a', 'conv-project-line');
  link.href = '#';
  link.dataset.projectLine = toText(groupId);
  link.dataset.projectId = line.projectId;
  link.title = `${line.name} · ${line.text}${line.more ? ` (and ${plural(line.more, 'more project', 'more projects')})` : ''}`;
  link.append(el(doc, 'span', 'conv-project-name', line.name), el(doc, 'span', 'conv-project-label', line.text));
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
  .projects-toolbar { display: flex; justify-content: flex-end; font-size: var(--fs-meta-sm); color: var(--muted); }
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
  .projects-attach-list { list-style: none; margin: 0; padding: 0; display: grid; gap: calc(4px * var(--ui-scale)); }
  .projects-attach-choice { width: 100%; text-align: left; overflow-wrap: anywhere; }
`;
