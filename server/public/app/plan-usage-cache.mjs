/**
 * The usage modal's kept capture: the last report with a read time per card,
 * one entry per relay in localStorage, and the rules that decide when a card
 * is read live again.
 *
 * Check Usage shows the kept cards at once. The relay is then asked for what
 * it holds (no provider is read for that), and per card the newer reading of
 * the two stays. Only the open tab's provider is read live, and only when its
 * card is older than USAGE_STALE_MS; Refresh reads it whatever its age. A
 * live read that fails leaves the card as it is, with a note.
 *
 * The entry holds the cards and their read times: usage figures, no account
 * line and no credential.
 *
 * DOM-free up to paintUsageCards.
 */
import { normalizeUsageProvider } from './plan-usage-view.mjs';
import { activeLocale, fmtDate, t, tp } from './i18n-core.mjs';

/** A card older than this is read live when its tab is shown. */
export const USAGE_STALE_MS = 5 * 60_000;

const MINUTE_MS = 60_000;
const ENTRY_VERSION = 2;
const ENTRY_KEY = 'oar.usage.report.v2';
// Which relay this page last got a report from, so the entry is found before
// the relay has answered.
const POINTER_KEY = 'oar.usage.relay.v1';

/** The storage name of a relay: its id, or 'local' for a relay that has none. */
function relayKeyOf(relayId) {
  return String(relayId ?? '').trim() || 'local';
}

function validTime(value) {
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : null;
}

/** What is kept of a report: its cards and when each was read. Null when it has no card list. */
export function usageReportToKeep(report) {
  if (!report || typeof report !== 'object' || !Array.isArray(report.providers)) return null;
  const fetchedAt = {};
  const times = report.fetchedAt && typeof report.fetchedAt === 'object' ? report.fetchedAt : {};
  for (const [id, at] of Object.entries(times)) {
    if (validTime(at) !== null) fetchedAt[normalizeUsageProvider(id)] = at;
  }
  return {
    version: report.version ?? null,
    generatedAt: typeof report.generatedAt === 'string' ? report.generatedAt : null,
    providers: report.providers.filter((card) => card && typeof card === 'object' && normalizeUsageProvider(card.provider)),
    fetchedAt,
  };
}

/** The two storage keys: the pointer of a page (by its base path) and a relay's entry. */
export function usageCacheKeys({ basePath = '', relayId = '' } = {}) {
  return {
    pointer: `${POINTER_KEY}:${String(basePath || '').trim() || '/'}`,
    entry: `${ENTRY_KEY}:${relayKeyOf(relayId)}`,
  };
}

/**
 * The kept report of `relayId`, or of the relay this page saw last when none
 * is named: `{ relayId, report }`, or null. An entry that cannot be read, has
 * another format or belongs to another relay is ignored.
 */
export function readUsageCache(storage, { basePath = '', relayId = null, locale = null } = {}) {
  try {
    const id = relayId === null
      ? String(storage.getItem(usageCacheKeys({ basePath }).pointer) || '').trim()
      : relayKeyOf(relayId);
    if (!id) return null;
    const parsed = JSON.parse(storage.getItem(usageCacheKeys({ relayId: id }).entry) || 'null');
    if (!parsed || typeof parsed !== 'object' || parsed.v !== ENTRY_VERSION || parsed.relayId !== id) return null;
    // The relay wrote the cards' text in the locale the page asked in: kept cards of another one are not shown.
    if (locale !== null && (parsed.locale || 'en') !== locale) return null;
    const report = usageReportToKeep(parsed.report);
    return report ? { relayId: id, report } : null;
  } catch {
    return null;
  }
}

/** Keep `report` as the entry of `relayId` and point this page at it. False when storage refused. */
export function writeUsageCache(storage, report, { basePath = '', relayId = '', now = Date.now(), locale = 'en' } = {}) {
  const kept = usageReportToKeep(report);
  if (!kept) return false;
  try {
    const id = relayKeyOf(relayId);
    const keys = usageCacheKeys({ basePath, relayId: id });
    storage.setItem(keys.entry, JSON.stringify({ v: ENTRY_VERSION, relayId: id, locale, savedAt: new Date(now).toISOString(), report: kept }));
    storage.setItem(keys.pointer, id);
    return true;
  } catch {
    // Storage full or unavailable: the page's own copy still serves it.
    return false;
  }
}

function cardsById(report) {
  return new Map((Array.isArray(report?.providers) ? report.providers : [])
    .map((card) => [normalizeUsageProvider(card?.provider), card]));
}

function liveIdsOf(answer) {
  return new Set((Array.isArray(answer?.live) ? answer.live : []).map(normalizeUsageProvider));
}

// A card without its provider's figures: the read failed, or was never made.
const unread = (card) => card?.status === 'unavailable' || card?.status === 'error';

// An answer's card came back without the figures while we hold them.
function lostToFailure(card, previous) {
  return unread(card) && !!previous && !unread(previous);
}

// The cards whose live figure (Cursor's dashboard, Grok's plan quota,
// DeepSeek's balance) is read apart from their turn snapshot, and the
// sources a card with that figure carries.
const LIVE_FIGURE_SOURCES = { cursor: ['live'], grok: ['live'], deepseek: ['live', 'cache'] };
const hasLiveFigure = (id, card) => (LIVE_FIGURE_SOURCES[id] || []).includes(card?.source);

// A card the relay did not read live, without the live figure the kept one
// has: its time is its snapshot's, and a newer turn is no newer figure.
function losesLiveFigure(id, card, previous, live) {
  return !live.has(id) && !hasLiveFigure(id, card) && hasLiveFigure(id, previous);
}

/**
 * The next report from the kept one and a relay answer. The answer names the
 * cards there are. Per card the newer reading stays: one the answer read live
 * (`live`), else the one with the later read time; a card the relay has not
 * read yet replaces nothing we hold. An unavailable or failed card never
 * replaces a good one: that is a failed read (failedLiveCards names it). A
 * card not read live and without its live figure keeps a kept one that has it.
 */
export function mergeUsageReports(kept, answer, { now = Date.now() } = {}) {
  const next = usageReportToKeep(answer);
  if (!next) return kept || null;
  const live = liveIdsOf(answer);
  const previousById = cardsById(kept);
  const fetchedAt = {};
  const providers = next.providers.map((card) => {
    const id = normalizeUsageProvider(card.provider);
    const previous = previousById.get(id);
    const keptAt = kept?.fetchedAt?.[id] || null;
    const answerAt = next.fetchedAt[id] || (live.has(id) ? new Date(now).toISOString() : null);
    const newer = live.has(id) || !keptAt || (answerAt !== null && validTime(answerAt) >= validTime(keptAt));
    if (!previous || (newer && !lostToFailure(card, previous) && !losesLiveFigure(id, card, previous, live))) {
      if (answerAt) fetchedAt[id] = answerAt;
      return card;
    }
    if (keptAt) fetchedAt[id] = keptAt;
    return previous;
  });
  return { ...next, providers, fetchedAt };
}

/** The cards `answer` read live and got nothing for, while `kept` holds a good one. */
export function failedLiveCards(kept, answer) {
  const live = liveIdsOf(answer);
  const previousById = cardsById(kept);
  return (Array.isArray(answer?.providers) ? answer.providers : [])
    .filter((card) => {
      const id = normalizeUsageProvider(card?.provider);
      return live.has(id) && lostToFailure(card, previousById.get(id));
    })
    .map((card) => normalizeUsageProvider(card.provider));
}

/** How old a card's reading is at `now`, in ms (never negative); null when it was never read. */
export function usageCardAge(report, provider, now = Date.now()) {
  const at = validTime(report?.fetchedAt?.[normalizeUsageProvider(provider)]);
  return at === null ? null : Math.max(0, now - at);
}

/**
 * Whether a card is due for a live read: never read, or older than
 * USAGE_STALE_MS. A card whose time is its turn snapshot's, without its live
 * figure, is due too: only a live read gives that figure.
 */
export function usageCardIsStale(report, provider, now = Date.now()) {
  const id = normalizeUsageProvider(provider);
  const age = usageCardAge(report, id, now);
  const card = cardsById(report).get(id);
  const snapshotOnly = !!LIVE_FIGURE_SOURCES[id] && !!card && !hasLiveFigure(id, card)
    && !!card.capturedAt && report?.fetchedAt?.[id] === card.capturedAt;
  return age === null || age > USAGE_STALE_MS || snapshotOnly;
}

/** "just now", "3 min ago", "2 h ago", "4 d ago". */
function agoText(ageMs) {
  const minutes = Math.floor(ageMs / MINUTE_MS);
  if (minutes < 1) return t('common.time.justNow', 'just now');
  if (minutes < 60) return tp('usage.ago.minutes', { other: '{count} min ago' }, { count: minutes });
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? tp('usage.ago.hours', { other: '{count} h ago' }, { count: hours })
    : tp('usage.ago.days', { other: '{count} d ago' }, { count: Math.floor(hours / 24) });
}

/** The age line of a card: "read 3 min ago", or "not read yet". */
export function usageAgeLabel(ageMs) {
  return ageMs === null ? t('usage.age.notRead', 'not read yet') : t('usage.age.read', 'read {ago}', { ago: agoText(ageMs) });
}

function clockText(at, timeZone) {
  try {
    const options = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(timeZone ? { timeZone } : {}) };
    // RC3 printed en-GB here; an English UI keeps it.
    return activeLocale() === 'en' ? new Intl.DateTimeFormat('en-GB', options).format(new Date(at)) : fmtDate(new Date(at), options);
  } catch {
    return '';
  }
}

/**
 * What a card says about its reading at `now`: the age line, whether it is
 * shown muted (stale), whether its live read runs, and the note of a failed
 * live read ('' without one). `timeZone` is for tests.
 */
export function usageCardReadState({ report, updating, failures } = {}, provider, { now = Date.now(), timeZone = undefined } = {}) {
  const id = normalizeUsageProvider(provider);
  const age = usageCardAge(report, id, now);
  const failure = failures?.get?.(id) || null;
  let note = '';
  if (failure) {
    const clock = clockText(failure.at, timeZone);
    const failed = clock ? t('usage.age.liveFailedAt', 'live read failed {clock}', { clock }) : t('usage.age.liveFailed', 'live read failed');
    const shown = age === null ? failed : t('usage.age.showingFrom', '{failed}, showing data from {ago}', { failed, ago: agoText(age) });
    note = t('usage.age.refreshToRetry', '{note} · Refresh to retry', { note: shown });
  }
  return {
    label: usageAgeLabel(age),
    stale: usageCardIsStale(report, id, now),
    updating: updating?.has?.(id) === true,
    note,
  };
}

/**
 * Write each card's reading under `root`: the age line under its title, the
 * failed-read note under its head, `data-stale` and `data-updating` on the
 * card. Run after every render and by the minute tick.
 */
export function paintUsageCards(root, state, { now = Date.now() } = {}) {
  for (const panel of root?.querySelectorAll?.('[data-usage-panel]') || []) {
    const view = usageCardReadState(state, panel.getAttribute('data-usage-panel'), { now });
    panel.toggleAttribute('data-stale', view.stale);
    panel.toggleAttribute('data-updating', view.updating);
    let line = panel.querySelector('[data-usage-age]');
    if (!line) {
      line = panel.ownerDocument.createElement('span');
      line.className = 'plan-usage-age';
      line.setAttribute('data-usage-age', '');
      (panel.querySelector('.plan-usage-card-titles') || panel).append(line);
    }
    if (line.textContent !== view.label) line.textContent = view.label;
    let note = panel.querySelector('[data-usage-read-note]');
    if (!view.note) {
      note?.remove();
      continue;
    }
    if (!note) {
      note = panel.ownerDocument.createElement('div');
      note.className = 'plan-usage-read-note';
      note.setAttribute('data-usage-read-note', '');
      note.setAttribute('role', 'status');
      const head = panel.querySelector('.plan-usage-card-head');
      if (head) head.after(note);
      else panel.prepend(note);
    }
    if (note.textContent !== view.note) note.textContent = view.note;
  }
}

/**
 * The modal's reads and what it keeps.
 *
 * @param {object} deps
 * @param {() => Storage|null} deps.storage the page's localStorage
 * @param {string} [deps.basePath] the page's base path
 * @param {(options: { providers?: string[], cached: boolean }) => Promise<object>} deps.load
 *   one relay call: `cached` alone reads no provider, with `providers` those are read live
 * @param {(report: object) => boolean} deps.render draws the report into the open modal; false when it has nothing to draw
 * @param {() => void} [deps.paint] redraws the cards' read state (paintUsageCards)
 * @param {() => boolean} [deps.isOpen] whether the usage modal is on screen
 * @param {() => number} [deps.now]
 */
export function createUsageFlow({ storage, basePath = '', load, render, paint = () => {}, isOpen = () => true, now = () => Date.now(), locale = activeLocale }) {
  let report = null;
  // The UI locale the report's text is in: a report of another one is dropped, not merged.
  let reportLocale = null;
  const current = () => String(locale() || 'en');
  const dropOtherLocale = () => {
    if (report && reportLocale !== current()) report = null;
  };
  // The relay the report is of: known from the entry, then from each answer.
  let relayId = null;
  let queue = Promise.resolve();
  const updating = new Set();
  const failures = new Map();

  const store = () => {
    try { return storage() || null; } catch { return null; }
  };

  /** Replace the kept report (the page's copy and the relay's entry). */
  function keep(next) {
    report = usageReportToKeep(next);
    reportLocale = current();
    const target = store();
    if (report && target) writeUsageCache(target, report, { basePath, relayId: relayId ?? '', now: now(), locale: reportLocale });
  }

  /** The kept report: the page's, else the entry of the relay this page saw last. */
  function restore() {
    dropOtherLocale();
    if (report) return report;
    const target = store();
    const entry = target ? readUsageCache(target, { basePath, locale: current() }) : null;
    if (entry) {
      ({ relayId, report } = entry);
      reportLocale = current();
    }
    return report;
  }

  /** Take a relay answer into the kept report; returns the cards whose live read failed. */
  function take(answer) {
    dropOtherLocale();
    const answerRelay = relayKeyOf(answer?.relayId);
    if (relayId !== null && answerRelay !== relayId) {
      // Another relay answers on this address: its own entry, not the other's cards.
      const target = store();
      report = (target ? readUsageCache(target, { basePath, relayId: answerRelay, locale: current() }) : null)?.report || null;
      failures.clear();
    }
    relayId = answerRelay;
    const failed = failedLiveCards(report, answer);
    keep(mergeUsageReports(report, answer, { now: now() }));
    return failed;
  }

  async function readNow(target, force) {
    if (!force && !usageCardIsStale(report, target, now())) return;
    updating.add(target);
    paint();
    try {
      const answer = await load({ providers: [target], cached: true });
      // The page's fetch answers null for a request that failed.
      if (!answer || !Array.isArray(answer.providers)) throw new Error(t('usage.cache.unavailable', 'Usage data unavailable'));
      if (take(answer).includes(target)) failures.set(target, { at: now() });
      else failures.delete(target);
      updating.delete(target);
      if (isOpen()) render(report);
    } catch (error) {
      // No card to fall back on: the caller shows the error.
      if (!report) throw error;
      failures.set(target, { at: now() });
    } finally {
      updating.delete(target);
      paint();
    }
  }

  /** One provider live, one read at a time; without `force` only when its card is stale by then. */
  function read(provider, { force = false } = {}) {
    const target = normalizeUsageProvider(provider);
    if (!target) return Promise.resolve();
    const run = queue.then(() => readNow(target, force));
    queue = run.catch(() => {});
    return run;
  }

  /**
   * The modal was opened: the kept cards at once, then what the relay holds
   * (no provider read), then the open tab's provider live when its card is
   * stale. `openProvider()` names the open tab when it is asked. Resolves
   * false when there is nothing to draw (the caller's fallback), and throws
   * when nothing is kept and the open tab's live read fails.
   */
  async function open(openProvider) {
    let shown = restore() ? render(report) === true : false;
    let answer = null;
    try {
      answer = await load({ cached: true });
    } catch {
      // The kept cards stay; without any, the caller's fallback asks again.
      if (!shown) return false;
    }
    if (answer && Array.isArray(answer.providers)) {
      take(answer);
      if (isOpen()) shown = render(report) === true;
    }
    if (!shown) return false;
    if (isOpen()) await read(openProvider());
    return true;
  }

  return {
    open,
    restore,
    take,
    keep,
    report: () => report,
    state: () => ({ report, updating, failures }),
    /** A tab was shown: its provider live when its card is stale. */
    select: (provider) => read(provider),
    /** Refresh: the provider live, whatever its card's age. */
    refresh: (provider) => read(provider, { force: true }),
  };
}
