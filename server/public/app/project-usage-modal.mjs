/**
 * The project page's usage: its 📈 modal with one tab per part (the totals,
 * by milestone, by slice, by week, each relay's share, the estimate notes),
 * loaded when the modal opens, and the small sums an unfolded slice,
 * milestone or release group shows. Its tabs wear the provider usage
 * modals' look (plan-usage-tab-strip, plan-usage-tab in index.html).
 */

import { SOURCE_LOCALE, activeLocale, fmtCurrency, fmtDate, sourceFormats, t, tp } from './i18n-core.mjs';

// An English page keeps RC3's fixed month names and dollar amounts, whatever
// the browser's locale; another language takes its own (index 0 for January).
const englishPage = () => activeLocale() === SOURCE_LOCALE;
const MONTHS = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']); // i18n-ignore: RC3's month names of an English page
const monthText = (index) => (englishPage() ? MONTHS[index] : fmtDate(new Date(Date.UTC(2000, index, 15)), { month: 'short', timeZone: 'UTC' }));
const dollars = (value) => (englishPage() ? `$${value.toFixed(2)}` : fmtCurrency(value, 'USD', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const USAGE_COLUMNS = Object.freeze([
  { id: 'turns', title: t('projects.usage.turns', 'Turns') },
  { id: 'input', title: t('projects.usage.input', 'Input'), tokens: true, words: (value) => t('projects.usage.inputOf', '{value} input', { value }) },
  { id: 'output', title: t('projects.usage.output', 'Output'), tokens: true, words: (value) => t('projects.usage.outputOf', '{value} output', { value }) },
  { id: 'cache', title: t('projects.usage.cache', 'Cache'), tokens: true, words: (value) => t('projects.usage.cacheOf', '{value} cache', { value }) },
  { id: 'cost', title: t('projects.usage.cost', 'Cost'), cost: true },
]);
export const USAGE_GROK_NOTE = t('projects.usage.grokNote', 'Grok costs count as an estimate: a run on an API key can\'t be told apart from one on the subscription.');
export const USAGE_GEMINI_PLAN_NOTE = t('projects.usage.geminiPlanNote', 'Antigravity costs count as an estimate, unconfirmed: OAR prices each turn at Gemini API prices; the plan is billed flat.');
export const USAGE_BUTTON_LABEL = t('projects.usage.button', 'Usage');
export const USAGE_LOADING_TEXT = t('projects.usage.loading', 'Loading the usage…');

function toText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const turnsText = (count) => tp('projects.usage.turnCount', { one: '{count} turn', other: '{count} turns' }, { count });

function countOf(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function amountOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** A token count, short: 980, 12.5k, 3.4M; "—" when none was reported. */
export function usageTokenText(value) {
  const n = amountOf(value);
  if (n === null) return '—';
  // RC3's digits ("12.5k") in English, the UI locale's in another language.
  const short = (x) => sourceFormats().fmtNumber(x >= 100 ? Math.round(x) : Math.round(x * 10) / 10, { maximumFractionDigits: 1, useGrouping: false });
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${short(n / 1e3)}k`;
  if (n < 1e9) return `${short(n / 1e6)}M`;
  return `${short(n / 1e9)}B`;
}

function moneyText(value) {
  return value > 0 && value < 0.01 ? t('projects.usage.underCent', 'under {amount}', { amount: dollars(0.01) }) : dollars(value);
}

/** A cost cell: "$1.20", "$3.40 estimate", both, or "—" when no turn reported one. */
export function usageCostText(sums) {
  const parts = [];
  const paid = amountOf(sums?.costUsd);
  const estimate = amountOf(sums?.estimateUsd);
  if (paid !== null) parts.push(moneyText(paid));
  if (estimate !== null) parts.push(t('projects.usage.estimate', '{amount} estimate', { amount: moneyText(estimate) }));
  return parts.length ? parts.join(' + ') : '—';
}

function costNoteText(sums) {
  const notes = [];
  const without = countOf(sums?.noCostTurns);
  if (without) notes.push(tp('projects.usage.noCost', { one: '{count} turn without a cost', other: '{count} turns without a cost' }, { count: without }));
  if (sums?.costIncomplete === true) notes.push(t('projects.usage.costIncomplete', 'part of the cost not known'));
  return notes.join(' · ');
}

function usageDayText(day, { year = false } = {}) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(toText(day));
  const month = Number(match?.[2]) - 1;
  if (!match || month < 0 || month > 11) return '';
  const parts = { day: Number(match[3]), month: monthText(month), year: match[1] };
  return year ? t('projects.usage.dayYear', '{day} {month} {year}', parts) : t('projects.usage.day', '{day} {month}', parts);
}

/** When a paired relay's usage was last known: "10:42" today, else "3 Dec, 10:42" (this browser's time). */
export function usageTimeText(value, now = Date.now()) {
  const date = new Date(toText(value));
  if (!toText(value) || Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const today = new Date(now);
  const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
  return sameDay ? time : t('projects.usage.dayTime', '{day} {month}, {time}', { day: date.getDate(), month: monthText(date.getMonth()), time });
}

function usageCells(sums) {
  return {
    turns: String(countOf(sums?.turns)),
    input: usageTokenText(sums?.inputTokens),
    output: usageTokenText(sums?.outputTokens),
    cache: usageTokenText(sums?.cacheTokens),
    cost: usageCostText(sums),
    costNote: costNoteText(sums),
  };
}

// The columns a measure shows: tokens, cost, or both.
function columnsOf(measure) {
  const m = toText(measure);
  return USAGE_COLUMNS.filter((column) => !(column.tokens && m === 'cost') && !(column.cost && m === 'tokens'));
}

// One line of sums: "12 turns · 1.2M input · 300k output · 4M cache · $1.20".
function sumsText(sums, columns) {
  const cells = usageCells(sums);
  const words = [turnsText(countOf(sums?.turns))];
  for (const column of columns) {
    if (column.tokens) words.push(column.words(cells[column.id]));
    if (column.cost) words.push(cells.costNote ? `${cells.cost} (${cells.costNote})` : cells.cost);
  }
  return words.join(' · ');
}

function relayLabel(relay) {
  return relay?.self ? '' : (toText(relay?.name) || t('projects.usage.pairedRelay', 'Paired relay'));
}

// Each relay's share: this relay's, then each paired relay's, with what is
// known of it (asleep: its last known values and their time). On a paired
// relay's view of the home's page (`remote`) a third relay comes without
// its share, and without what the home knows of it (a newer OAR needed, none
// known yet): its line says the home's page has it, if the home has one.
function usageRelayLines(relays, columns, { now, formatTime, remote }) {
  const all = list(relays);
  if (!all.some((relay) => relay?.self !== true)) return [];
  return all.map((relay) => {
    const self = relay?.self === true;
    const name = self ? t('projects.usage.thisRelay', 'This relay') : relayLabel(relay);
    const share = isPlainObject(relay?.usage) ? sumsText(relay.usage, columns) : '';
    const cut = relay?.usage?.truncated === true ? ` ${t('projects.usage.truncated', 'Its oldest turns without a slice are left out.')}` : '';
    if (!self && relay?.usageMissing === true) return t('projects.usage.needsNewer', '{name}: usage needs a newer OAR there.', { name });
    if (!self && remote && relay?.home !== true) {
      return relay?.reachable === false
        ? t('projects.usage.asleepOnHome', "{name}: asleep; its share, if the home relay has one, shows on the home relay's page.", { name })
        : t('projects.usage.onHome', "{name}: its share, if the home relay has one, shows on the home relay's page.", { name });
    }
    if (!self && relay?.reachable === false) {
      const at = formatTime(relay?.usageAt, now);
      if (!share) return t('projects.usage.asleepNone', '{name}: asleep, no usage known yet.', { name });
      return (at
        ? t('projects.usage.asleepFrom', '{name}: asleep, last known values from {time}: {share}.', { name, time: at, share })
        : t('projects.usage.asleep', '{name}: asleep, last known values: {share}.', { name, share })) + cut;
    }
    return share ? t('projects.usage.share', '{name}: {share}.', { name, share }) + cut : t('projects.usage.none', '{name}: no usage known yet.', { name });
  });
}

function titlesOf(data) {
  const titles = { slices: new Map(), milestones: new Map() };
  for (const milestone of list(data?.milestones)) {
    titles.milestones.set(toText(milestone?.id), toText(milestone?.title) || toText(milestone?.key));
    for (const slice of list(milestone?.slices)) titles.slices.set(toText(slice?.id), toText(slice?.title));
  }
  return titles;
}

/**
 * What the usage block holds, from the page's read with its usage (`data`:
 * `usage`, `activity`, `milestones` for the titles, `homeRelayId` on a paired
 * relay's view of the home's page).
 */
export function usageModel(data, { now = Date.now(), formatTime = usageTimeText } = {}) {
  const usage = isPlainObject(data?.usage) && isPlainObject(data.usage.totals) ? data.usage : null;
  const remote = !!toText(data?.homeRelayId);
  // A paired relay's view: an older OAR on the home or on this relay sends none.
  const missing = remote
    ? t('projects.usage.missingRemote', 'The usage did not come: the home relay or this relay runs an older OAR.')
    : t('projects.usage.notCounted', 'Usage is not counted on this relay yet.');
  if (!usage) return { emptyText: missing, columns: [], tables: [], notes: [], relays: [], totalsText: '', sinceText: '' };
  const titles = titlesOf(data);
  const columns = columnsOf(usage.measure);
  const row = (label, sums, extra = {}) => ({ label, ...usageCells(sums), ...extra });
  const milestones = list(usage.milestones).filter(isPlainObject)
    .map((m) => row(titles.milestones.get(toText(m.milestoneId)) || toText(m.key) || t('projects.usage.aMilestone', 'A milestone'), m));
  const slices = list(usage.slices).filter(isPlainObject)
    .map((slice) => row(toText(slice.key) || t('projects.usage.aSlice', 'A slice'), slice, { sub: titles.slices.get(toText(slice.sliceId)) || '' }));
  if (isPlainObject(usage.noSlice)) slices.push(row(t('projects.usage.noSlice', 'Without a slice'), usage.noSlice, { loose: true }));
  const current = toText(usage.currentWeek);
  const weeks = list(usage.weeks).filter((week) => isPlainObject(week) && usageDayText(week.week))
    .map((week) => {
      const isCurrent = toText(week.week) === current;
      // The week counting began in, when it began after its Monday.
      const from = usageDayText(week.from);
      const sub = [isCurrent ? t('projects.usage.thisWeek', 'this week') : '', from ? t('projects.usage.from', 'from {day}', { day: from }) : ''].filter(Boolean).join(' · ');
      return row(t('projects.usage.weekOf', 'Week of {day}', { day: usageDayText(week.week) }), week, { current: isCurrent, sub });
    });
  const turns = countOf(usage.totals.turns);
  const since = usageDayText(usage.since, { year: true });
  return {
    emptyText: turns ? '' : t('projects.usage.empty', 'No turns counted yet. A session\'s turns count here once it is linked to the project, the ones it had before the link too (its newest 2000 turn rows at most); turns from before OAR counted usage do not count.'),
    columns,
    totalsText: turns ? t('projects.usage.totals', 'In all: {sums}', { sums: sumsText(usage.totals, columns) }) : '',
    sinceText: since ? t('projects.usage.since', 'Counted since {day}. A session linked later brings its earlier turns along, its newest 2000 turn rows at most; turns from before OAR counted usage do not count.', { day: since }) : '',
    tables: [
      { id: 'milestones', title: t('projects.usage.byMilestone', 'By milestone'), head: t('projects.usage.milestone', 'Milestone'), rows: milestones },
      { id: 'slices', title: t('projects.usage.bySlice', 'By slice'), head: t('projects.usage.slice', 'Slice'), rows: slices },
      { id: 'weeks', title: t('projects.usage.byWeek', 'By week'), head: t('projects.usage.week', 'Week'), rows: turns ? weeks : [] },
    ].filter((table) => table.rows.length),
    notes: [
      ...(usage.grokEstimate === true ? [USAGE_GROK_NOTE] : []),
      ...(usage.geminiPlanEstimate === true ? [USAGE_GEMINI_PLAN_NOTE] : []),
    ],
    relays: usageRelayLines(data.activity, columns, { now, formatTime, remote }),
  };
}

/**
 * The modal's model: the usage block (usageModel) and its tabs, in order,
 * each with something to show: the totals always, then each table, the
 * relays' shares and the estimate notes. `active` the tab shown (the first
 * one when it is not there).
 */
export function usageModalModel(data, { now = Date.now(), formatTime = usageTimeText, active = '' } = {}) {
  const usage = usageModel(data, { now, formatTime });
  const tabs = [
    { id: 'totals', label: t('projects.usage.inAll', 'In all') },
    ...usage.tables.map((table) => ({ id: table.id, label: table.title })),
    ...(usage.relays.length ? [{ id: 'relays', label: t('projects.usage.relays', 'Relays') }] : []),
    ...(usage.notes.length ? [{ id: 'notes', label: t('projects.usage.notes', 'Notes') }] : []),
  ];
  const shown = tabs.some((tab) => tab.id === active) ? active : tabs[0].id;
  return { ...usage, tabs: tabs.map((tab) => ({ ...tab, active: tab.id === shown })), active: shown };
}

// ─── The per-item sums ──────────────────────────────────────────────────────

function mapOf(value) {
  return new Map(isPlainObject(value) ? Object.entries(value).filter(([, sums]) => isPlainObject(sums)) : []);
}

/**
 * Each slice's, milestone's and release group's sums, by id, with the
 * measure: from the read's `usageSums`, or from an older home's whole
 * `usage` block (it sends that on every read).
 */
export function itemUsage(data) {
  if (isPlainObject(data?.usageSums)) {
    const sums = data.usageSums;
    return { measure: toText(sums.measure), slices: mapOf(sums.slices), milestones: mapOf(sums.milestones), releaseGroups: mapOf(sums.releaseGroups) };
  }
  const usage = isPlainObject(data?.usage) ? data.usage : null;
  const byId = (rows, field) => new Map(list(rows).filter((row) => isPlainObject(row) && toText(row[field])).map((row) => [toText(row[field]), row]));
  return {
    measure: toText(usage?.measure),
    slices: byId(usage?.slices, 'sliceId'),
    milestones: byId(usage?.milestones, 'milestoneId'),
    releaseGroups: byId(usage?.releaseGroups, 'releaseGroupId'),
  };
}

/** Items' sums as one (a field null where none counts it). */
export function sumsOf(items) {
  const all = items.filter(isPlainObject);
  const add = (f) => all.reduce((sum, s) => (Number.isFinite(s[f]) ? (sum || 0) + s[f] : sum), null);
  const out = Object.fromEntries(['turns', 'inputTokens', 'outputTokens', 'cacheTokens', 'costUsd', 'estimateUsd', 'noCostTurns'].map((f) => [f, add(f)]));
  return { ...out, turns: out.turns || 0, noCostTurns: out.noCostTurns || 0, costIncomplete: all.some((s) => s.costIncomplete === true) };
}

/** One item's usage line ("Usage: 3 turns · 1.2k input · …"), or '' with none counted. */
export function itemUsageText(sums, measure) {
  if (!isPlainObject(sums) || !countOf(sums.turns)) return '';
  return t('projects.usage.item', 'Usage: {sums}', { sums: sumsText(sums, columnsOf(measure)) });
}

// ─── The DOM ────────────────────────────────────────────────────────────────

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function usageTable(doc, table, columns) {
  const node = el(doc, 'table', `project-usage-table project-usage-${table.id}`);
  node.append(el(doc, 'caption', '', table.title));
  const head = el(doc, 'tr');
  head.append(el(doc, 'th', '', table.head));
  for (const column of columns) head.append(el(doc, 'th', '', column.title));
  const thead = el(doc, 'thead');
  thead.append(head);
  const body = el(doc, 'tbody');
  for (const row of table.rows) {
    const line = el(doc, 'tr', [row.current ? 'is-current' : '', row.loose ? 'is-loose' : ''].filter(Boolean).join(' '));
    const label = el(doc, 'td', 'project-usage-label', row.label);
    if (row.sub) label.append(el(doc, 'span', 'project-usage-sub', row.sub));
    line.append(label);
    for (const column of columns) {
      const cell = el(doc, 'td', `project-usage-${column.id}`, row[column.id]);
      cell.dataset.label = column.title;
      if (column.cost && row.costNote) cell.append(el(doc, 'span', 'project-usage-sub', row.costNote));
      line.append(cell);
    }
    body.append(line);
  }
  node.append(thead, body);
  return node;
}

function panelContent(doc, model, id) {
  const nodes = [];
  if (id === 'totals') {
    if (model.totalsText) nodes.push(el(doc, 'p', 'project-usage-totals', model.totalsText));
    if (model.emptyText) nodes.push(el(doc, 'p', 'project-usage-empty', model.emptyText));
    if (model.sinceText) nodes.push(el(doc, 'p', 'project-page-note', model.sinceText));
  } else if (id === 'relays') {
    const rows = el(doc, 'ul', 'project-usage-relays');
    for (const line of model.relays) rows.append(el(doc, 'li', 'project-usage-relay', line));
    nodes.push(rows);
  } else if (id === 'notes') {
    for (const note of model.notes) nodes.push(el(doc, 'p', 'project-page-note project-usage-note', note));
  } else {
    const table = model.tables.find((entry) => entry.id === id);
    if (table) nodes.push(usageTable(doc, table, model.columns));
  }
  return nodes;
}

/**
 * The 📈 modal's content: its tab strip and one panel per tab
 * (usageModalModel), or a line while it loads or when it failed.
 */
export function usageModalBody(doc, { model = null, text = '' } = {}) {
  const body = el(doc, 'div', 'project-usage-body');
  if (!model) {
    body.append(el(doc, 'p', 'project-usage-message', text || USAGE_LOADING_TEXT));
    return body;
  }
  const strip = el(doc, 'div', 'plan-usage-tab-strip project-usage-tabs');
  strip.setAttribute('role', 'tablist');
  strip.setAttribute('aria-label', t('projects.usage.tabs', 'Project usage'));
  body.append(strip);
  for (const tab of model.tabs) {
    const button = el(doc, 'button', `plan-usage-tab${tab.active ? ' active' : ''}`, tab.label);
    button.type = 'button';
    button.id = `project-usage-tab-${tab.id}`;
    button.dataset.usageTab = tab.id;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-controls', `project-usage-panel-${tab.id}`);
    button.setAttribute('aria-selected', String(tab.active));
    button.tabIndex = tab.active ? 0 : -1;
    strip.append(button);
    const panel = el(doc, 'section', `project-usage-panel project-usage-panel-${tab.id}`);
    panel.id = `project-usage-panel-${tab.id}`;
    panel.dataset.usagePanel = tab.id;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', button.id);
    panel.tabIndex = 0;
    panel.hidden = !tab.active;
    panel.append(...panelContent(doc, model, tab.id));
    body.append(panel);
  }
  return body;
}

/** The 📈 modal: a dialog with its title, a body (usageModalBody) and Close. */
export function usageModalNode(doc, { projectName = '', ...state } = {}) {
  const dialog = el(doc, 'dialog', 'project-reopen-dialog project-usage-dialog');
  dialog.setAttribute('aria-labelledby', 'project-usage-title');
  const head = el(doc, 'div', 'project-usage-head');
  const title = el(doc, 'h3', 'project-reopen-title', toText(projectName) ? t('projects.usage.title', 'Usage: {name}', { name: toText(projectName) }) : USAGE_BUTTON_LABEL);
  title.id = 'project-usage-title';
  const close = el(doc, 'button', 'project-usage-close', '✕');
  close.type = 'button';
  close.setAttribute('aria-label', t('common.action.close', 'Close'));
  close.title = t('common.action.close', 'Close');
  head.append(title, close);
  dialog.append(head, usageModalBody(doc, state));
  return dialog;
}

/** Shows tab `id` of an open modal's body; false when it has none such. */
export function selectUsageTab(root, id) {
  const tabs = [...root.querySelectorAll('[data-usage-tab]')];
  if (!tabs.some((tab) => tab.dataset.usageTab === id)) return false;
  for (const tab of tabs) {
    const on = tab.dataset.usageTab === id;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
  }
  for (const panel of root.querySelectorAll('[data-usage-panel]')) panel.hidden = panel.dataset.usagePanel !== id;
  return true;
}

const TAB_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);

/**
 * The keyboard on the tab strip, as a tablist takes it: ←/→ go to the tab
 * before or after (round the end), Home and End to the first and the last;
 * the tab is shown and focused. True when the key was one of those.
 */
export function usageTabKey(root, event) {
  const tab = typeof event?.target?.closest === 'function' ? event.target.closest('[data-usage-tab]') : null;
  if (!tab || !TAB_KEYS.has(event.key)) return false;
  const tabs = [...root.querySelectorAll('[data-usage-tab]')];
  const at = tabs.indexOf(tab);
  const next = event.key === 'Home' ? 0
    : event.key === 'End' ? tabs.length - 1
      : (at + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  event.preventDefault();
  selectUsageTab(root, tabs[next].dataset.usageTab);
  tabs[next].focus();
  return true;
}

// The modal's look and the items' usage lines; project-page-view.mjs adds it to the page's.
export const PROJECT_USAGE_CSS = `
  .project-usage-dialog { width: min(calc(720px * var(--ui-scale)), calc(100vw - 24px)); }
  .project-usage-head { display: flex; align-items: center; justify-content: space-between; gap: calc(8px * var(--ui-scale)); margin-bottom: calc(8px * var(--ui-scale)); }
  .project-usage-close { background: none; border: 0; color: var(--muted); cursor: pointer; font-size: var(--fs-meta-md); padding: calc(2px * var(--ui-scale)) calc(6px * var(--ui-scale)); }
  .project-usage-close:hover { color: var(--text); }
  .project-usage-body { display: grid; gap: calc(8px * var(--ui-scale)); }
  .project-usage-panel { display: grid; gap: calc(6px * var(--ui-scale)); min-width: 0; }
  .project-usage-panel[hidden] { display: none; }
  .project-usage-message { margin: 0; color: var(--muted); font-size: var(--fs-meta-sm); }
  .project-usage-totals { margin: 0; font-size: var(--fs-meta-sm); }
  /* Fixed layout, the label column a set share: the columns line up from table to table. */
  .project-usage-table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: var(--fs-meta-sm); font-variant-numeric: tabular-nums; }
  .project-usage-table caption { text-align: left; font-weight: 600; padding-bottom: calc(3px * var(--ui-scale)); }
  .project-usage-table th, .project-usage-table td { padding: calc(3px * var(--ui-scale)) calc(6px * var(--ui-scale)); border-bottom: 1px solid var(--border); text-align: right; vertical-align: top; }
  .project-usage-table th { color: var(--muted); font-weight: 400; }
  .project-usage-table th:first-child, .project-usage-table td:first-child { text-align: left; }
  .project-usage-table th:first-child { width: 32%; }
  .project-usage-table tr.is-loose .project-usage-label { font-style: italic; }
  .project-usage-table tr.is-current .project-usage-label { font-weight: 600; }
  .project-usage-sub { display: block; color: var(--muted); font-size: var(--fs-meta-xs); font-weight: 400; }
  .project-usage-relays { list-style: none; margin: 0; padding: 0; display: grid; gap: calc(2px * var(--ui-scale)); color: var(--muted); font-size: var(--fs-meta-sm); }
  /* An unfolded slice's, milestone's or release group's own sums. */
  .project-item-usage { margin: 0; color: var(--muted); font-size: var(--fs-meta-sm); font-variant-numeric: tabular-nums; }
  .project-milestone-usage, .project-release-usage { padding: 0 calc(8px * var(--ui-scale)); }
  @media (max-width: 640px) {
    /* The usage tables stack: one card per line, each value with its label. */
    .project-usage-table thead { display: none; }
    .project-usage-table caption { display: block; }
    .project-usage-table, .project-usage-table tbody, .project-usage-table tr, .project-usage-table td { display: block; width: 100%; box-sizing: border-box; }
    .project-usage-table tr { border-bottom: 1px solid var(--border); padding: calc(4px * var(--ui-scale)) 0; }
    .project-usage-table td { border: 0; display: flex; flex-wrap: wrap; justify-content: space-between; gap: calc(8px * var(--ui-scale)); padding: calc(1px * var(--ui-scale)) 0; }
    .project-usage-table td::before { content: attr(data-label); color: var(--muted); text-align: left; }
    .project-usage-table td.project-usage-label { display: block; font-weight: 600; }
    .project-usage-table td.project-usage-label::before { content: none; }
    .project-usage-table td .project-usage-sub { flex-basis: 100%; text-align: right; }
    .project-usage-table td.project-usage-label .project-usage-sub { text-align: left; }
  }
`;
