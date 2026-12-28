'use strict';

/**
 * The tokens and cost a project's turns used: per project, milestone, slice
 * and week, from this relay's turns and each paired relay's share.
 *
 * - Booking: `createProjectUsageBooking` files a turn row
 *   (`turn_token_usage`, turn, run and model) in `project_usage_turns`
 *   (migration 0050), called by services/token-usage-service.mjs in the
 *   transaction that writes the turn row. A row is filed at its first report
 *   when the session's project_ref_json names a project, under the slice it
 *   names then; later reports of the row only raise its counts there (the
 *   larger of the two, field by field), and never read the ref again. So
 *   the runs and models of one turn may file under different slices when
 *   the slice changed between their first reports, and under different
 *   weeks when they were first reported on either side of a Monday. A row
 *   booked before the session carried a project is never filed, and nothing
 *   from before 0050 is. Filing runs in its own savepoint: when it fails,
 *   only the filing is undone, the turn row is booked as ever; a failure
 *   that ends the whole transaction fails the booking, so nothing of the
 *   turn is booked and a retry books it once.
 * - Reading: this relay's tokens and cost of a project grouped by slice,
 *   week (the Monday of the relay-local day the row was first reported
 *   on), provider and billing; its turns counted per set of slices a turn
 *   touched and per week. That is also what a paired relay answers its home
 *   (project_activity). A home keeps each paired relay's last answer
 *   (`project_usage_peers`), so a relay that sleeps shows its last known
 *   values and their time. A paired relay's turns are counted where they
 *   ran, and no relay passes on another's. Its counts are trusted beyond
 *   the shape checks: its `turns` are not bounded further. A part kept in
 *   an earlier shape (turns on its rows) counts no turns until that relay
 *   answers again.
 * - The usage block of read_project and of the project page: totals, per
 *   milestone (the sum of its slices' tokens and cost), per release group
 *   (the slices in it now; whole-project reads only), per slice, without
 *   a slice (a session without one, or with a slice that is not in the
 *   project), per week. Each line counts the turns that have usage in it,
 *   once each: a turn split across slices or weeks counts in each line it
 *   touched and once in the totals, so the lines' turns may add up to more
 *   than the total, while tokens and cost add up. Cost a subscription's
 *   figure gives (Claude, Claude cloud, Grok) is an estimate; Grok counts as
 *   one always, as a run on an API key cannot be told apart from one on the
 *   subscription.
 */

import { hasProjectUsage, PROJECT_USAGE_PEERS_TABLE, PROJECT_USAGE_TURNS_TABLE } from '../migrations/0050-project-usage.mjs';
import { hasProjectRefColumn } from '../migrations/0045-session-project-ref.mjs';
import { readProjectRef } from './session-project-ref.mjs';
import { addNullable, normalizeTurnTokenBilling, tokenCount } from '../../shared/turn-token-usage.mjs';

/**
 * What the usage counts: 'tokens+cost', 'tokens' or 'cost'. Read only in
 * createProjectUsage, which passes it on.
 */
export const USAGE_MEASURE = 'tokens+cost';
export const USAGE_MEASURES = Object.freeze(['tokens+cost', 'tokens', 'cost']);
const TOKEN_FIELDS = Object.freeze(['inputTokens', 'outputTokens', 'cacheTokens']);
const COST_FIELDS = Object.freeze(['costUsd', 'estimateUsd', 'noCostTurns', 'costIncomplete']);

// The providers whose cost is a subscription's figure, not a bill.
export const USAGE_ESTIMATE_PROVIDERS = Object.freeze(['claude', 'claude-cloud', 'grok']);
// Rows one relay answers at most; past it older slice weeks fold. Its turn
// counts are capped alike: sets of slices and weeks.
export const PROJECT_USAGE_ROWS_MAX = 400;
// Slices one set of a turn names at most.
const TURN_SLICES_MAX = 50;
// Weeks the page shows (this one included), and read_project.
export const PROJECT_USAGE_PAGE_WEEKS = 8;
export const PROJECT_USAGE_READ_WEEKS = 2;

const ID_MAX = 200;
const MAX_COST_USD = 1e9;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const PROVIDER_RE = /^[a-z0-9-]{0,40}$/;

/** The fields a usage sum carries for `measure`: turns always. */
export function usageMeasureFields(measure) {
  const known = USAGE_MEASURES.includes(measure) ? measure : USAGE_MEASURES[0];
  return [
    'turns',
    ...(known === 'cost' ? [] : TOKEN_FIELDS),
    ...(known === 'tokens' ? [] : COST_FIELDS),
  ];
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function maxNullable(a, b) {
  if (a == null) return b == null ? null : b;
  if (b == null) return a;
  return Math.max(a, b);
}

function isDay(value) {
  return typeof value === 'string' && DAY_RE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

/** The Monday of a `YYYY-MM-DD` day: calendar maths, so DST moves nothing. */
export function weekOf(day) {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

function shiftDay(day, count) {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

function dayFormatter(timeZone) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' });
  }
}

/**
 * The booking side, for services/token-usage-service.mjs: `book(turn)` files
 * or raises a turn row's filing, inside the caller's transaction. True when
 * a filing was written; throws only when the caller's transaction ended.
 */
export function createProjectUsageBooking({ db, now = () => Date.now(), logger = console } = {}) {
  let stmts = null;
  const warned = new Set();
  function warnOnce(message) {
    if (warned.has(message)) return;
    warned.add(message);
    try { logger?.warn?.(message); } catch {}
  }
  // Until 0050 (and 0045's column) is there nothing is filed; the boot
  // retries the migration.
  function ready() {
    if (stmts) return stmts;
    if (!hasProjectUsage(db) || !hasProjectRefColumn(db)) return null;
    stmts = {
      get: db.prepare(`SELECT * FROM ${PROJECT_USAGE_TURNS_TABLE} WHERE turn_id = ? AND run_id = ? AND model = ?`),
      ref: db.prepare('SELECT project_ref_json FROM conversations WHERE id = ?'),
      insert: db.prepare(`
        INSERT INTO ${PROJECT_USAGE_TURNS_TABLE} (
          turn_id, run_id, model, home_relay_id, project_id, slice_id, provider, billing, at, day,
          input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_usd, cost_source, cost_unknown, filed_at
        ) VALUES (
          @turnId, @runId, @model, @homeRelayId, @projectId, @sliceId, @provider, @billing, @at, @day,
          @inputTokens, @outputTokens, @cacheWriteTokens, @cacheReadTokens, @costUsd, @costSource, @costUnknown, @filedAt
        )`),
      update: db.prepare(`
        UPDATE ${PROJECT_USAGE_TURNS_TABLE} SET
          input_tokens = @inputTokens, output_tokens = @outputTokens,
          cache_write_tokens = @cacheWriteTokens, cache_read_tokens = @cacheReadTokens,
          cost_usd = @costUsd, cost_source = @costSource, cost_unknown = @costUnknown
        WHERE turn_id = @turnId AND run_id = @runId AND model = @model`),
    };
    return stmts;
  }

  // A savepoint of its own: a failure undoes the filing, not the turn row.
  let file = null;
  const fileTurn = (s, turn) => {
    const key = { turnId: text(turn.turnId), runId: text(turn.runId), model: text(turn.model) };
    const filed = s.get.get(key.turnId, key.runId, key.model);
    if (filed) {
      s.update.run({
        ...key,
        inputTokens: maxNullable(filed.input_tokens, turn.inputTokens ?? null),
        outputTokens: maxNullable(filed.output_tokens, turn.outputTokens ?? null),
        cacheWriteTokens: maxNullable(filed.cache_write_tokens, turn.cacheWriteTokens ?? null),
        cacheReadTokens: maxNullable(filed.cache_read_tokens, turn.cacheReadTokens ?? null),
        costUsd: maxNullable(filed.cost_usd, turn.costUsd ?? null),
        costSource: turn.costSource || filed.cost_source || null,
        costUnknown: filed.cost_unknown === 1 || turn.costUnknown ? 1 : 0,
      });
      return true;
    }
    // Only a row's first report files it, under the slice of that moment.
    if (!turn.first) return false;
    const ref = readProjectRef(s.ref.get(text(turn.conversationId))?.project_ref_json);
    if (!ref) return false;
    s.insert.run({
      ...key,
      homeRelayId: ref.homeRelayId,
      projectId: ref.projectId,
      sliceId: ref.sliceId,
      provider: text(turn.provider),
      billing: text(turn.billing),
      at: text(turn.at),
      day: text(turn.day),
      inputTokens: turn.inputTokens ?? null,
      outputTokens: turn.outputTokens ?? null,
      cacheWriteTokens: turn.cacheWriteTokens ?? null,
      cacheReadTokens: turn.cacheReadTokens ?? null,
      costUsd: turn.costUsd ?? null,
      costSource: turn.costSource || null,
      costUnknown: turn.costUnknown ? 1 : 0,
      filedAt: new Date(now()).toISOString(),
    });
    return true;
  };

  function book(turn) {
    try {
      const s = ready();
      if (!s) return false;
      file ??= db.transaction(fileTurn);
      return file(s, turn || {});
    } catch (error) {
      // A failure that ended the whole transaction (a full disk, an I/O
      // error, a ROLLBACK) took the turn row with it: the booking fails, so
      // nothing more runs outside it and a retry books the turn once.
      if (db.inTransaction === false) throw error;
      warnOnce(`[project-usage] a turn was not filed under its project: ${error?.message || error}`);
      return false;
    }
  }

  return { book };
}

function emptySums() {
  return { turns: 0, inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null, estimateUsd: null, noCostTurns: 0, costIncomplete: false };
}

// A row's tokens and cost. Its turns are counted apart, per line, never
// summed from rows.
function addRow(sums, row) {
  sums.inputTokens = addNullable(sums.inputTokens, row.inputTokens);
  sums.outputTokens = addNullable(sums.outputTokens, row.outputTokens);
  sums.cacheTokens = addNullable(sums.cacheTokens, row.cacheTokens);
  if (USAGE_ESTIMATE_PROVIDERS.includes(row.provider)) sums.estimateUsd = addNullable(sums.estimateUsd, row.costUsd);
  else sums.costUsd = addNullable(sums.costUsd, row.costUsd);
  sums.costIncomplete = sums.costIncomplete || row.costIncomplete;
}

function measured(sums, fields) {
  return Object.fromEntries(fields.map((field) => [field, sums[field]]));
}

function count(value) {
  const out = tokenCount(value);
  return out === null ? 0 : out;
}

function cost(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_COST_USD ? value : null;
}

// A slice id, null for none; undefined when it is not one.
function cleanSliceId(value) {
  if (value === null) return null;
  const id = text(value);
  return id && id.length <= ID_MAX ? id : undefined;
}

function cleanRow(row) {
  if (!isPlainObject(row)) return null;
  const sliceId = row.sliceId == null ? null : cleanSliceId(row.sliceId);
  if (sliceId === undefined) return null;
  const week = row.week == null ? null : (isDay(row.week) ? weekOf(row.week) : undefined);
  if (week === undefined) return null;
  const provider = text(row.provider).toLowerCase();
  if (!PROVIDER_RE.test(provider)) return null;
  const billing = normalizeTurnTokenBilling(row.billing);
  if (billing === null) return null;
  return {
    sliceId,
    week,
    provider,
    billing,
    inputTokens: tokenCount(row.inputTokens),
    outputTokens: tokenCount(row.outputTokens),
    cacheTokens: tokenCount(row.cacheTokens),
    costUsd: cost(row.costUsd),
    costIncomplete: row.costIncomplete === true,
  };
}

function cleanSliceSet(list) {
  if (!Array.isArray(list) || list.length > TURN_SLICES_MAX) return undefined;
  const ids = list.map(cleanSliceId);
  return ids.includes(undefined) ? undefined : [...new Set(ids)];
}

// `turns` turns that touched exactly the slices `slices` (null: none), with
// a row without a cost in the slices `noCost`.
function cleanSliceTurns(entry) {
  if (!isPlainObject(entry)) return null;
  const slices = cleanSliceSet(entry.slices);
  const noCost = entry.noCost == null ? [] : cleanSliceSet(entry.noCost);
  const turns = count(entry.turns);
  if (!slices?.length || !noCost || !turns) return null;
  return { slices, noCost: noCost.filter((id) => slices.includes(id)), turns };
}

// The turns that touched a week, and those of them with a row without a cost.
function cleanWeekTurns(entry) {
  if (!isPlainObject(entry) || !isDay(entry.week)) return null;
  const turns = count(entry.turns);
  if (!turns) return null;
  return { week: weekOf(entry.week), turns, noCostTurns: Math.min(turns, count(entry.noCostTurns)) };
}

function capped(list, clean) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (out.length >= PROJECT_USAGE_ROWS_MAX) break;
    const made = clean(item);
    if (made) out.push(made);
  }
  return out;
}

/**
 * One relay's usage of a project, only the listed fields: `{ since, rows,
 * sliceTurns, weekTurns, truncated? }`, or null when the value holds none (a
 * relay without usage answers no field).
 */
export function cleanUsage(value) {
  if (!isPlainObject(value) || !Array.isArray(value.rows)) return null;
  // One count per week: a second one would count its turns twice.
  const weeks = new Map();
  for (const entry of capped(value.weekTurns, cleanWeekTurns)) if (!weeks.has(entry.week)) weeks.set(entry.week, entry);
  return {
    since: isDay(value.since) ? value.since : null,
    rows: capped(value.rows, cleanRow),
    sliceTurns: capped(value.sliceTurns, cleanSliceTurns),
    weekTurns: [...weeks.values()],
    ...(value.truncated === true ? { truncated: true } : {}),
  };
}

// Past `max` rows, the oldest weeks of the slices fold into one row per
// slice, provider and billing (week null), so the totals stay whole; the
// rows without a slice never fold. Should those alone still be too many,
// the oldest go and `truncated` says so.
export function foldUsageRows(rows, max = PROJECT_USAGE_ROWS_MAX) {
  if (rows.length <= max) return { rows };
  const loose = rows.filter((row) => row.sliceId === null);
  const sliced = rows.filter((row) => row.sliceId !== null);
  const weeks = [...new Set(sliced.map((row) => row.week).filter(Boolean))].sort();
  const foldBefore = (cut) => {
    const kept = [];
    const folded = new Map();
    for (const row of sliced) {
      if (cut !== null && row.week !== null && row.week >= cut) {
        kept.push(row);
        continue;
      }
      const key = `${row.sliceId}\n${row.provider}\n${row.billing}`;
      const into = folded.get(key) || { ...row, week: null, inputTokens: null, outputTokens: null, cacheTokens: null, costUsd: null, costIncomplete: false };
      into.inputTokens = addNullable(into.inputTokens, row.inputTokens);
      into.outputTokens = addNullable(into.outputTokens, row.outputTokens);
      into.cacheTokens = addNullable(into.cacheTokens, row.cacheTokens);
      into.costUsd = addNullable(into.costUsd, row.costUsd);
      into.costIncomplete = into.costIncomplete || row.costIncomplete;
      folded.set(key, into);
    }
    return [...kept, ...folded.values()];
  };
  for (const cut of [...weeks.slice(1), null]) {
    const out = foldBefore(cut);
    if (loose.length + out.length <= max) return { rows: [...loose, ...out] };
  }
  const out = foldBefore(null);
  const room = Math.max(0, max - out.length);
  const newest = [...loose].sort((a, b) => String(b.week).localeCompare(String(a.week))).slice(0, room);
  return { rows: [...newest, ...out], truncated: true };
}

/** A paired relay as a home keeps its usage answer: by its relay id. */
export function peerKey(relay) {
  return text(relay?.relayId) || text(relay?.id);
}

/** The relays `registry` pairs now, as their answers are kept; null when not known. */
export async function pairedRelayKeys(registry) {
  if (!registry?.list) return null;
  try {
    return ((await registry.list()) || []).map(peerKey).filter(Boolean);
  } catch {
    return null;
  }
}

// The ids of a set as SQL joins them: '' is no slice.
const SET_SEPARATOR = '\u001f';
function setIds(joined) {
  return joined == null ? [] : String(joined).split(SET_SEPARATOR).map((id) => id || null);
}

/**
 * The reading side. `timeZone` (a test's; else the relay's) says which day
 * is today, for the current week; `measure` (a test's) what is counted.
 */
export function createProjectUsage({ db, now = () => Date.now(), timeZone = undefined, measure = USAGE_MEASURE, logger = console } = {}) {
  const formatDay = dayFormatter(timeZone);
  const today = () => formatDay.format(new Date(now()));
  let stmts = null;
  const warned = new Set();
  function warnOnce(message) {
    if (warned.has(message)) return;
    warned.add(message);
    try { logger?.warn?.(message); } catch {}
  }
  function ready() {
    if (stmts) return stmts;
    if (!db || !hasProjectUsage(db)) return null;
    const scope = `FROM ${PROJECT_USAGE_TURNS_TABLE} WHERE home_relay_id = ? AND project_id = ?`;
    stmts = {
      rows: db.prepare(`
        SELECT slice_id, date(day, '-6 days', 'weekday 1') AS week, provider, billing,
          SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
          SUM(cache_write_tokens) AS cache_write_tokens, SUM(cache_read_tokens) AS cache_read_tokens,
          SUM(cost_usd) AS cost_usd,
          MAX(cost_unknown) AS cost_unknown,
          MIN(day) AS first_day
        ${scope}
        GROUP BY slice_id, week, provider, billing
        ORDER BY week, slice_id, provider, billing`),
      // Each turn's slices (and those with a row without a cost), then the
      // turns per such set: what every slice, milestone and "without a
      // slice" line counts its distinct turns from.
      sliceTurns: db.prepare(`
        SELECT slices, no_cost, COUNT(*) AS turns FROM (
          SELECT turn_id,
            group_concat(COALESCE(slice_id, ''), char(31) ORDER BY slice_id) AS slices,
            group_concat(CASE WHEN no_cost = 1 THEN COALESCE(slice_id, '') END, char(31) ORDER BY slice_id) AS no_cost
          FROM (SELECT turn_id, slice_id, MAX(cost_usd IS NULL) AS no_cost ${scope} GROUP BY turn_id, slice_id)
          GROUP BY turn_id
        )
        GROUP BY slices, no_cost
        ORDER BY slices, no_cost`),
      weekTurns: db.prepare(`
        SELECT date(day, '-6 days', 'weekday 1') AS week, COUNT(DISTINCT turn_id) AS turns,
          COUNT(DISTINCT CASE WHEN cost_usd IS NULL THEN turn_id END) AS no_cost_turns
        ${scope}
        GROUP BY week
        ORDER BY week`),
      keep: db.prepare(`
        INSERT INTO ${PROJECT_USAGE_PEERS_TABLE} (project_id, relay_id, at, usage_json) VALUES (?, ?, ?, ?)
        ON CONFLICT (project_id, relay_id) DO UPDATE SET at = excluded.at, usage_json = excluded.usage_json`),
      kept: db.prepare(`SELECT relay_id, at, usage_json FROM ${PROJECT_USAGE_PEERS_TABLE} WHERE project_id = ? ORDER BY relay_id`),
      forget: db.prepare(`DELETE FROM ${PROJECT_USAGE_PEERS_TABLE} WHERE project_id = ? AND relay_id = ?`),
    };
    return stmts;
  }

  /** This relay's turns of a project (`{ since, rows, sliceTurns, weekTurns }`), or null without 0050. */
  function localPart({ homeRelayId, projectId } = {}) {
    const s = ready();
    if (!s || !text(homeRelayId) || !text(projectId)) return null;
    const scope = [text(homeRelayId), text(projectId)];
    let since = null;
    const rows = s.rows.all(...scope).map((row) => {
      if (!since || row.first_day < since) since = row.first_day;
      return {
        sliceId: row.slice_id || null,
        week: row.week,
        provider: row.provider,
        billing: row.billing,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        cacheTokens: addNullable(row.cache_write_tokens, row.cache_read_tokens),
        costUsd: row.cost_usd,
        costIncomplete: Number(row.cost_unknown) === 1,
      };
    });
    const sliceTurns = s.sliceTurns.all(...scope).map((row) => ({ slices: setIds(row.slices), noCost: setIds(row.no_cost), turns: Number(row.turns) || 0 }));
    const weekTurns = s.weekTurns.all(...scope).map((row) => ({ week: row.week, turns: Number(row.turns) || 0, noCostTurns: Number(row.no_cost_turns) || 0 }));
    return { since, rows, sliceTurns, weekTurns };
  }

  /** What this relay answers a project's home: its part, folded to the caps. */
  function peerAnswer({ homeRelayId, projectId } = {}) {
    const part = localPart({ homeRelayId, projectId });
    if (!part) return null;
    const folded = foldUsageRows(part.rows);
    // Past the cap the sets of the fewest turns go, and the newest weeks stay.
    const sliceTurns = [...part.sliceTurns].sort((a, b) => b.turns - a.turns).slice(0, PROJECT_USAGE_ROWS_MAX);
    const truncated = folded.truncated || sliceTurns.length < part.sliceTurns.length;
    return {
      since: part.since,
      rows: folded.rows,
      sliceTurns,
      weekTurns: part.weekTurns.slice(-PROJECT_USAGE_ROWS_MAX),
      ...(truncated ? { truncated: true } : {}),
    };
  }

  /** A paired relay's answer for a project of this relay, kept until the next. */
  function keepPeer(projectId, relayId, usage, atMs = now()) {
    const s = ready();
    const clean = cleanUsage(usage);
    if (!s || !clean || !text(projectId) || !text(relayId)) return false;
    try {
      s.keep.run(text(projectId), text(relayId), new Date(atMs).toISOString(), JSON.stringify(clean));
      return true;
    } catch (error) {
      warnOnce(`[project-usage] a paired relay's usage was not kept: ${error?.message || error}`);
      return false;
    }
  }

  /** The kept answers of a project: `[{ relayId, at, usage }]`. */
  function keptPeers(projectId) {
    const s = ready();
    if (!s || !text(projectId)) return [];
    const out = [];
    for (const row of s.kept.all(text(projectId))) {
      let usage = null;
      try {
        usage = cleanUsage(JSON.parse(row.usage_json));
      } catch {
        usage = null;
      }
      if (usage) out.push({ relayId: row.relay_id, at: row.at, usage });
    }
    return out;
  }

  /** The relays a project's home no longer pairs with: their answers go. */
  function prunePeers(projectId, relayIds) {
    const s = ready();
    if (!s || !text(projectId)) return 0;
    const keep = new Set((relayIds || []).map(text).filter(Boolean));
    let changes = 0;
    for (const row of s.kept.all(text(projectId))) {
      if (!keep.has(row.relay_id)) changes += s.forget.run(text(projectId), row.relay_id).changes;
    }
    return changes;
  }

  // When a part's counting began. A day after today (a clock or a time zone
  // ahead) reads as today, so it hides no week.
  function sinceOf(part) {
    const since = part?.since || null;
    const day = today();
    if (!since || since <= day) return since;
    warnOnce('[project-usage] usage counted from a day after today (a clock or a time zone ahead): read as from today');
    return day;
  }

  /**
   * The usage block of a project `view` (readProject, all its milestones)
   * from `parts` (`[{ since, rows, sliceTurns, weekTurns }]`, this relay's
   * and the paired relays'). `weeks`: how many weeks at most, this one
   * included, none from before `since`, and the next one first when a
   * part has it (none further ahead: those count in the totals only);
   * `milestone`: only that milestone's lines (an id); `measure`: a test's.
   */
  function summary(view, parts, { weeks = PROJECT_USAGE_PAGE_WEEKS, milestone = null, measure: asked = measure } = {}) {
    const fields = usageMeasureFields(asked);
    const sliceOf = new Map();
    const milestoneOrder = [];
    for (const m of view?.milestones || []) {
      milestoneOrder.push(m);
      for (const slice of m.slices || []) sliceOf.set(slice.id, { slice, milestoneId: m.id, releaseGroupId: slice.releaseGroupId || null });
    }
    let since = null;
    let counted = false;
    const later = new Set();
    const currentWeek = weekOf(today());
    const nextWeek = shiftDay(currentWeek, 7);
    for (const part of parts || []) {
      const from = sinceOf(part);
      if (from && (!since || from < since)) since = from;
      if (part?.rows?.length) counted = true;
      for (const entry of [...(part?.rows || []), ...(part?.weekTurns || [])]) {
        if (entry.week && entry.week > currentWeek && entry.week <= nextWeek) later.add(entry.week);
      }
    }
    // Weeks before counting began are not known, so they are left out (all
    // of them while nothing is counted); the week it began in carries
    // `from`, unless it began on its Monday. The week after this one (a
    // paired relay's clock or time zone ahead) is listed first; a clock
    // further ahead lists nothing more, its usage counts in the totals.
    const weekList = [
      ...[...later].sort().reverse(),
      ...Array.from({ length: Math.max(1, weeks) }, (_, index) => shiftDay(currentWeek, -7 * index))
        .filter((week) => (since ? shiftDay(week, 6) >= since : counted)),
    ];
    const totals = emptySums();
    const noSlice = emptySums();
    let loose = false;
    const bySlice = new Map();
    const byMilestone = new Map();
    // A release group's line: the sum of the slices in it now (0.9.50).
    const byRelease = new Map();
    const byWeek = new Map(weekList.map((week) => [week, emptySums()]));
    const lineOf = (map, key) => {
      if (!map.has(key)) map.set(key, emptySums());
      return map.get(key);
    };
    // The lines some slices touch, each once; a slice not in the project
    // (gone, or none) is "without a slice".
    const linesOf = (sliceIds) => {
      const lines = new Set([totals]);
      for (const sliceId of sliceIds) {
        const at = sliceId ? sliceOf.get(sliceId) : null;
        if (!at) {
          lines.add(noSlice);
          loose = true;
        } else {
          lines.add(lineOf(bySlice, sliceId));
          lines.add(lineOf(byMilestone, at.milestoneId));
          if (at.releaseGroupId) lines.add(lineOf(byRelease, at.releaseGroupId));
        }
      }
      return lines;
    };
    let grok = false;
    // Tokens and cost add up row by row. Turns are counted per line from
    // each turn's set of slices and per week, so a turn split across slices
    // or weeks counts once in each line it touched and once in the totals.
    // A turn ran on one relay only, so the parts' counts add to each other.
    for (const part of parts || []) {
      if (!part) continue;
      for (const row of part.rows || []) {
        if (row.provider === 'grok' && row.costUsd != null) grok = true;
        for (const line of linesOf([row.sliceId])) addRow(line, row);
        if (row.week && byWeek.has(row.week)) addRow(byWeek.get(row.week), row);
      }
      for (const set of part.sliceTurns || []) {
        for (const line of linesOf(set.slices)) line.turns += set.turns;
        if (set.noCost?.length) for (const line of linesOf(set.noCost)) line.noCostTurns += set.turns;
      }
      for (const entry of part.weekTurns || []) {
        const line = byWeek.get(entry.week);
        if (!line) continue;
        line.turns += entry.turns;
        line.noCostTurns += entry.noCostTurns;
      }
    }
    const shown = (m) => !milestone || m.id === milestone;
    const releaseGroups = Array.isArray(view?.releaseGroups) ? view.releaseGroups : [];
    return {
      measure: USAGE_MEASURES.includes(asked) ? asked : USAGE_MEASURES[0],
      since,
      currentWeek,
      totals: measured(totals, fields),
      noSlice: loose ? measured(noSlice, fields) : null,
      milestones: milestoneOrder.filter((m) => shown(m) && byMilestone.has(m.id))
        .map((m) => ({ milestoneId: m.id, key: m.key, ...measured(byMilestone.get(m.id), fields) })),
      slices: milestoneOrder.filter(shown).flatMap((m) => (m.slices || [])
        .filter((slice) => bySlice.has(slice.id))
        .map((slice) => ({ sliceId: slice.id, key: slice.key, milestoneId: m.id, ...measured(bySlice.get(slice.id), fields) }))),
      weeks: weekList.map((week) => ({ week, ...(since > week ? { from: since } : {}), ...measured(byWeek.get(week), fields) })),
      ...(releaseGroups.length && !milestone ? { releaseGroups: releaseGroups.filter((g) => byRelease.has(g.id))
        .map((g) => ({ releaseGroupId: g.id, key: g.key, ...measured(byRelease.get(g.id), fields) })) } : {}),
      ...(grok && fields.includes('estimateUsd') ? { grokEstimate: true } : {}),
    };
  }

  /** One relay's totals, for its line on the page. */
  function partTotals(part) {
    if (!part) return null;
    const sums = emptySums();
    for (const row of part.rows || []) addRow(sums, row);
    for (const set of part.sliceTurns || []) {
      sums.turns += set.turns;
      if (set.noCost?.length) sums.noCostTurns += set.turns;
    }
    return { since: sinceOf(part), ...measured(sums, usageMeasureFields(measure)), ...(part.truncated ? { truncated: true } : {}) };
  }

  /**
   * read_project's usage: this relay's turns and the paired relays' kept
   * answers, no asking; the paired relays only as a count and the oldest
   * answer's time. `pairedRelayIds`: the relays paired now, when known;
   * another's kept answer goes, as on the page. Null when it cannot be read
   * (it never fails the read).
   */
  function forRead({ view, homeRelayId, milestone = null, pairedRelayIds = null } = {}) {
    try {
      const projectId = text(view?.project?.id);
      const local = localPart({ homeRelayId, projectId });
      if (!local) return null;
      if (Array.isArray(pairedRelayIds)) prunePeers(projectId, pairedRelayIds);
      const kept = keptPeers(projectId);
      const asOf = kept.reduce((oldest, entry) => (!oldest || entry.at < oldest ? entry.at : oldest), null);
      return {
        ...summary(view, [local, ...kept.map((entry) => entry.usage)], { weeks: PROJECT_USAGE_READ_WEEKS, milestone }),
        paired: { count: kept.length, asOf },
      };
    } catch (error) {
      warnOnce(`[project-usage] usage not read: ${error?.message || error}`);
      return null;
    }
  }

  return { localPart, peerAnswer, keepPeer, keptPeers, prunePeers, summary, partTotals, forRead, today };
}
