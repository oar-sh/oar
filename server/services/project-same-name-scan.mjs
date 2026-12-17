'use strict';

// Same-name projects on paired relays. No data moves: each relay's projects
// stay its homes, each project keeps its own id, and nothing is merged.
//
// Each paired relay is scanned once: its list_projects is matched against
// this relay's projects by key (case-insensitive) or by name (trimmed,
// case-insensitive). Ids are never compared. Drafts, archived and moving
// projects are left out on both sides (list_projects leaves out drafts and
// archived ones there). The pairs found make one card in this relay's Inbox,
// never shown to a paired relay: up to SAME_NAME_CARD_PAIRS_MAX pairs and the
// count of the rest, with Dismiss. A dismissed card comes back only with
// pairs not found before.
//
// A relay that cannot be asked now is not scanned: offline or unauthorized,
// added one way, its identity held, a pairing that may not read, an older
// OAR without the call, or no answer. The pass tries it again,
// SAME_NAME_SCAN_FIRST_MS after start and then every SAME_NAME_SCAN_EVERY_MS,
// until it answers; a relay paired later is scanned when it first answers.
// Once every paired relay is scanned a pass only reads the registry. What
// was scanned, the pairs and what was seen are kept in one app setting.

import { REMOTE_RELAY_PROJECT_PEER_PATHS, remoteRelayPermissionAllows } from '../../shared/remote-relay-contract.mjs';
import { PROJECT_LIMITS } from './project-service.mjs';
import { isMissingRemoteRoute, shortId } from './remote-relay-replies.mjs';

export const SAME_NAME_KIND = 'project_same_name';
export const SAME_NAME_ITEM_ID = 'project-same-name';
export const SAME_NAME_SCAN_SETTING = 'project_same_name_scan';
export const SAME_NAME_SCAN_FIRST_MS = 2 * 60 * 1000;
export const SAME_NAME_SCAN_EVERY_MS = 10 * 60 * 1000;
export const SAME_NAME_SCAN_TIMEOUT_MS = 5_000;
// The pairs the card lists; the rest are a count.
export const SAME_NAME_CARD_PAIRS_MAX = 20;
// Bounds of the stored value: pairs kept for the card, rows taken from one
// relay, pairs remembered as seen, relays remembered as scanned.
export const SAME_NAME_PAIRS_MAX = 500;
export const SAME_NAME_ROWS_MAX = 200;
export const SAME_NAME_SEEN_MAX = 5_000;
export const SAME_NAME_RELAYS_MAX = 500;
// Registry states that mean "do not even try" (the Inbox's).
const UNREACHABLE_STATES = new Set(['offline', 'unauthorized']);
const ID_MAX = 200;

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const clip = (value, max) => text(value).slice(0, max);
const iso = (value) => new Date(value).toISOString();

function parseJson(value) {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** One project row as the scan keeps it, or null (a draft, archived or moving one too). */
export function sameNameRow(row) {
  if (!row || typeof row !== 'object') return null;
  if (row.state === 'draft' || row.archived || row.moving) return null;
  const id = clip(row.id, ID_MAX);
  const key = clip(row.key, PROJECT_LIMITS.key);
  if (!id || !key) return null;
  return { id, key, name: clip(row.name, PROJECT_LIMITS.name) || key };
}

/**
 * The pairs of `here` and `there` (project rows) with the same key or the
 * same name: [{ here, there }], each { id, key, name }. Ids are not compared.
 */
export function sameNamePairs(here, there) {
  const keyOf = (row) => row.key.toLowerCase();
  const nameOf = (row) => row.name.toLowerCase();
  const mine = (Array.isArray(here) ? here : []).map(sameNameRow).filter(Boolean);
  const pairs = [];
  const made = new Set();
  for (const theirs of (Array.isArray(there) ? there : []).map(sameNameRow).filter(Boolean)) {
    for (const own of mine) {
      if (keyOf(own) !== keyOf(theirs) && nameOf(own) !== nameOf(theirs)) continue;
      const id = `${own.id}\n${theirs.id}`;
      if (made.has(id)) continue;
      made.add(id);
      pairs.push({ here: own, there: theirs });
    }
  }
  return pairs;
}

/**
 * Whether the scan asks `entry` (a registry entry) now. `allows(permission,
 * action)` is the pairing's permission check.
 */
export function sameNameAskable(entry, allows = remoteRelayPermissionAllows) {
  if (!entry || !text(entry.relayId)) return false;
  if (UNREACHABLE_STATES.has(text(entry.lastStatus).toLowerCase())) return false;
  // Added one way: that relay lists its projects only to a relay it lists.
  if (entry.peerTokenState === 'unlisted') return false;
  if (entry.identityHold) return false;
  return allows(entry.permission, 'list_projects');
}

/**
 * The scan and its card. `parts` from createProjectParts (service,
 * database); `registry` and `client` reach the paired relays; `inbox()` tells
 * the browsers the Inbox changed (the card came, grew or was dismissed).
 */
export function createProjectSameNameScan({
  parts,
  registry = null,
  client = null,
  inbox = () => {},
  allows = remoteRelayPermissionAllows,
  now = () => Date.now(),
  logger = console,
  firstMs = SAME_NAME_SCAN_FIRST_MS,
  everyMs = SAME_NAME_SCAN_EVERY_MS,
  setTimer = (fn, delay) => setTimeout(fn, delay),
  clearTimer = (timer) => clearTimeout(timer),
} = {}) {
  let sql = null;
  let running = null;
  let timer = null;
  let stopped = true;

  const log = (line) => {
    try { logger?.log?.(`[projects] same-name scan ${line}`); } catch {}
  };

  function prepare() {
    if (sql) return sql;
    const db = parts.database();
    sql = {
      get: db.prepare('SELECT value FROM app_settings WHERE key = ?'),
      put: db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`),
    };
    return sql;
  }

  // { relays: { relayId → { at, name, pairs } }, pairs: [pair], extra, seen: [key], dismissedAt }
  function load() {
    let value = null;
    try {
      value = parseJson(prepare().get.get(SAME_NAME_SCAN_SETTING)?.value);
    } catch {}
    const relays = value?.relays && typeof value.relays === 'object' && !Array.isArray(value.relays) ? value.relays : {};
    return {
      relays,
      pairs: Array.isArray(value?.pairs) ? value.pairs.filter((pair) => pair?.here && pair?.there) : [],
      extra: Number.isSafeInteger(value?.extra) && value.extra > 0 ? value.extra : 0,
      seen: Array.isArray(value?.seen) ? value.seen.filter((key) => typeof key === 'string') : [],
      dismissedAt: text(value?.dismissedAt) || null,
    };
  }

  function save(state) {
    const relays = Object.entries(state.relays);
    const value = {
      v: 1,
      relays: Object.fromEntries(relays.slice(Math.max(0, relays.length - SAME_NAME_RELAYS_MAX))),
      pairs: state.pairs,
      extra: state.extra,
      seen: state.seen.slice(Math.max(0, state.seen.length - SAME_NAME_SEEN_MAX)),
      dismissedAt: state.dismissedAt,
    };
    try {
      prepare().put.run(SAME_NAME_SCAN_SETTING, JSON.stringify(value), iso(now()));
      return true;
    } catch (error) {
      log(`not saved: ${text(error?.code) || 'error'}`);
      return false;
    }
  }

  const pairKey = (relayId, pair) => `${relayId}\n${pair.here.id}\n${pair.there.id}`;

  // This relay's projects that may pair: not drafts, archived or moving.
  function localRows() {
    return parts.service().listProjects().projects.map(sameNameRow).filter(Boolean);
  }

  // One paired relay's rows, or null when it did not answer with a list.
  async function remoteRows(entry) {
    try {
      const body = await client.request(entry, 'POST', REMOTE_RELAY_PROJECT_PEER_PATHS.list_projects, {
        body: { args: {} },
        timeoutMs: SAME_NAME_SCAN_TIMEOUT_MS,
      });
      return Array.isArray(body?.projects) ? body.projects.slice(0, SAME_NAME_ROWS_MAX) : null;
    } catch (error) {
      // An older OAR without the call, or no answer: tried again on the next pass.
      if (isMissingRemoteRoute(error)) log(`relay=${shortId(entry.relayId)} too old, tried again later`);
      return null;
    }
  }

  // Takes in what a pass found, on the stored value as it is now (a Dismiss
  // may have come meanwhile). Answers the number of new pairs.
  function apply(results) {
    const state = load();
    const seen = new Set(state.seen);
    let fresh = 0;
    let changed = false;
    for (const { relayId, name, pairs } of results) {
      if (state.relays[relayId]) continue;
      state.relays[relayId] = { at: iso(now()), name, pairs: pairs.length };
      changed = true;
      for (const pair of pairs) {
        const key = pairKey(relayId, pair);
        if (seen.has(key)) continue;
        seen.add(key);
        state.seen.push(key);
        fresh += 1;
        if (state.pairs.length < SAME_NAME_PAIRS_MAX) state.pairs.push({ relayId, relayName: name, here: pair.here, there: pair.there, at: iso(now()) });
        else state.extra += 1;
      }
    }
    if (changed) save(state);
    return fresh;
  }

  /**
   * One pass: each paired relay not scanned yet that can be asked now is
   * asked once. A call during a pass gets that pass. Never throws. Answers
   * { scanned, fresh }.
   */
  function pass() {
    if (running) return running;
    running = (async () => {
      let entries = [];
      try {
        entries = (await registry?.list?.()) || [];
      } catch {
        return { scanned: 0, fresh: 0 };
      }
      if (!client) return { scanned: 0, fresh: 0 };
      const done = load().relays;
      const waiting = entries.filter((entry) => sameNameAskable(entry, allows) && !done[text(entry.relayId)]);
      if (!waiting.length) return { scanned: 0, fresh: 0 };
      let local = null;
      try {
        local = localRows();
      } catch (error) {
        log(`skipped: ${text(error?.code) || 'this relay\'s projects not readable'}`);
        return { scanned: 0, fresh: 0 };
      }
      const results = [];
      for (const entry of waiting) {
        // eslint-disable-next-line no-await-in-loop -- one relay at a time
        const rows = await remoteRows(entry);
        if (!rows) continue;
        const relayId = text(entry.relayId);
        const pairs = sameNamePairs(local, rows);
        results.push({ relayId, name: clip(entry.name, PROJECT_LIMITS.name) || relayId, pairs });
        log(`relay=${shortId(relayId)} pairs=${pairs.length}`);
      }
      const fresh = results.length ? apply(results) : 0;
      if (fresh) {
        try { inbox(); } catch {}
      }
      return { scanned: results.length, fresh };
    })().catch(() => ({ scanned: 0, fresh: 0 })).finally(() => {
      running = null;
    });
    return running;
  }

  /** The card for this relay's Inbox: [] or [item]. */
  function items() {
    const state = load();
    const total = state.pairs.length + state.extra;
    if (!total) return [];
    const side = (row) => ({ key: clip(row?.key, PROJECT_LIMITS.key), name: clip(row?.name, PROJECT_LIMITS.name) });
    const createdAt = state.pairs.reduce((at, pair) => (text(pair.at) > at ? text(pair.at) : at), '') || iso(now());
    return [{
      id: SAME_NAME_ITEM_ID,
      kind: SAME_NAME_KIND,
      status: 'pending',
      createdAt,
      question: `${total === 1 ? 'A project here has' : `${total} projects here have`} the same key or name as a project on a paired relay.`,
      detail: 'Each stays on its own relay with its own id; nothing was merged or moved. Each paired relay is looked at once.',
      pairs: state.pairs.slice(0, SAME_NAME_CARD_PAIRS_MAX).map((pair) => ({
        relayName: clip(pair.relayName, PROJECT_LIMITS.name),
        here: side(pair.here),
        there: side(pair.there),
      })),
      more: Math.max(0, total - SAME_NAME_CARD_PAIRS_MAX),
    }];
  }

  /** The person's Dismiss: the card goes until new pairs are found. Answers { ok }. */
  function dismiss() {
    const state = load();
    if (!state.pairs.length && !state.extra) return { ok: true };
    state.pairs = [];
    state.extra = 0;
    state.dismissedAt = iso(now());
    if (!save(state)) return { ok: false };
    try { inbox(); } catch {}
    return { ok: true };
  }

  function schedule(delay) {
    if (stopped) return;
    timer = setTimer(async () => {
      timer = null;
      if (stopped) return;
      await pass();
      schedule(everyMs);
    }, delay);
    timer?.unref?.();
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    schedule(firstMs);
  }

  function stop() {
    stopped = true;
    if (timer !== null) clearTimer(timer);
    timer = null;
  }

  return { pass, items, dismiss, start, stop, scanned: () => Object.keys(load().relays) };
}
