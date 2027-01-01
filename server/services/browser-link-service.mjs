'use strict';

// Browser link: the relay side of the browser extension that links a Chrome
// profile to this relay (docs/browser-link.md).
//
//   - pairing: the owner makes a code in Settings → Browser link (memory
//     only, single use, 10 min, a new code replaces the last); the extension
//     posts it to POST /api/browser-link/pair over loopback with its own
//     Origin and gets a key `oarb1_…`, of which the relay keeps only the hash
//     (table browser_links). Re-pairing the same extension id replaces its link;
//   - the socket: loopback only, Origin pinned to a linked extension id,
//     challenge → hello (proof) → welcome (proof); one live socket per link;
//   - calls: the relay_tool action `browser` (browser-link-tool.mjs) calls
//     an op on a link and waits for its result; `state` frames keep the
//     link's shared tabs.
//
// This file fixes the interface the rest of the relay builds against.

import crypto from 'node:crypto';

import { WebSocketServer } from 'ws';

import { createAuthFailureLockout } from './relay-auth.mjs';
import { isStrictlyLocal } from './request-boundary.mjs';
import { normalizePathPrefix } from './session-worker-websocket-service.mjs';
import {
  browserLinkKeyHash,
  extensionProof,
  newBrowserLinkNonce,
  proofsMatch,
  relayProof,
} from './browser-link-crypto.mjs';
import { BROWSER_LINK_KEY_PREFIX, BROWSER_LINK_CODE_PREFIX } from '../../shared/relay-credentials.mjs';
import {
  BROWSER_ERROR_CODES,
  BROWSER_LINK_CLOSE_CODES,
  BROWSER_LINK_CODE_TTL_MS,
  BROWSER_LINK_HELLO_TIMEOUT_MS,
  BROWSER_LINK_IDLE_MS,
  BROWSER_LINK_LOCKED_CODE,
  BROWSER_LINK_MAX_FRAME_BYTES,
  BROWSER_LINK_NONCE_PATTERN,
  BROWSER_LINK_PROTOCOL_VERSION,
  BROWSER_LINK_SOCKET_PATH,
  BROWSER_LINK_UNSHARE_GRACE_MS,
  EXTENSION_ID_PATTERN,
  extensionIdFromOrigin,
} from '../../shared/browser-link-protocol.mjs';
import { BROWSER_LINKS_TABLE } from '../migrations/0051-browser-links.mjs';
import { browserTabEventOf } from './browser-tab-events.mjs';
import { tServer } from '../i18n.mjs';

/**
 * @typedef {object} BrowserLinkTab
 * @property {number} tabId
 * @property {string} url
 * @property {string} title
 * @property {string} site     opaque (may carry a port, e.g. "127.0.0.1:5173")
 * @property {'look'|'debug'} mode
 * @property {boolean} paused
 * @property {string|null} expiresAt
 */

/**
 * @typedef {object} BrowserLinkInfo
 * @property {string} id            'bl_…'
 * @property {string} label
 * @property {string} extensionId
 * @property {string} createdAt
 * @property {string|null} lastSeenAt
 * @property {string} userAgent
 * @property {boolean} connected
 * @property {BrowserLinkTab[]} tabs   from the last `state` frame ([] when offline)
 */

/**
 * @typedef {object} BrowserCallCaller
 * @property {string} relay           the calling relay's name ('' = this relay)
 * @property {string} conversationId
 * @property {string} title
 */

/**
 * @typedef {object} BrowserCallResult
 * @property {boolean} ok
 * @property {*} [result]             the op's result as the extension sent it
 * @property {string} [code]          extension code or BROWSER_ERROR_CODES value
 * @property {string} [error]
 */

/**
 * The service's interface. Every method is synchronous unless it says
 * Promise. Nothing here returns or logs a key or a key hash.
 *
 * @typedef {object} BrowserLinkService
 * @property {() => {code: string, expiresAt: string}} createPairingCode
 *   A new code (the last one stops working).
 * @property {(input: {code: string, extensionId: string, userAgent?: string, label?: string}) =>
 *   {ok: true, key: string, linkId: string} | {ok: false, status: number, code: string, error: string}} pair
 * @property {() => BrowserLinkInfo[]} list
 * @property {(linkId: string) => boolean} revoke  deletes the row, closes its socket with 4401
 * @property {() => BrowserLinkInfo[]} connected   links with a live, verified socket
 * @property {(linkId: string) => BrowserLinkTab[]|null} tabsOf  null = unknown/offline link
 * @property {(input: {tab?: number, link?: string}) =>
 *   {ok: true, linkId: string} | {ok: false, code: string, error: string, links?: string[]}} pickLink
 *   `link` wins; else the connected link sharing `tab`; else the only connected link;
 *   none → BROWSER_ERROR_CODES.offline, several → .ambiguous (with their ids).
 * @property {(linkId: string, input: {op: string, tab?: number, args?: object, waitMs: number,
 *   caller: BrowserCallCaller, signal?: AbortSignal}) => Promise<BrowserCallResult>} call
 *   Sends a `call` frame and waits up to waitMs; abort or timeout sends `cancel`
 *   and answers CANCELLED / BROWSER_ERROR_CODES.timeout; a socket that closes
 *   meanwhile answers .offline. Never throws.
 * @property {(listener: (event: {linkId: string, type: 'shared'|'unshared', tab: BrowserLinkTab,
 *   reason?: string}) => void) => () => void} onTabChange
 *   Tab diffs of `state` frames (unshared after the 30 s grace on disconnect);
 *   returns the unsubscribe function.
 * @property {(httpServer: import('node:http').Server) => void} attach  socket upgrade handler
 * @property {() => void} close  closes all sockets (shutdown)
 * @property {() => {id: string, name: string}} relayIdentity  this relay, as pairing and welcome name it
 */

// Wrong pairing codes and wrong handshake proofs count here, under one key:
// every request comes over loopback, which the relay's own lockout exempts.
export const BROWSER_LINK_LOCKOUT_LIMIT = 10;
export const BROWSER_LINK_LOCKOUT_WINDOW_MS = 60_000;
const LOCKOUT_KEY = 'browser-link';

export const BROWSER_LINK_ID_PREFIX = 'bl_';
const LABEL_MAX = 80;
const USER_AGENT_MAX = 300;

function toText(value) {
  return String(value ?? '').trim();
}

function capped(value, max) {
  return toText(toText(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, max));
}

/** "Chrome on Linux" from a user agent, for a link the extension did not name. */
export function browserLinkLabelFromUserAgent(userAgent) {
  const ua = toText(userAgent);
  const browser = /Edg\//.test(ua) ? 'Edge' : (/Chrome\//.test(ua) ? 'Chrome' : 'Browser');
  const os = /Windows/.test(ua) ? 'Windows'
    : (/Mac OS X|Macintosh/.test(ua) ? 'macOS'
      : (/CrOS/.test(ua) ? 'ChromeOS' : (/Linux/.test(ua) ? 'Linux' : '')));
  return os ? `${browser} on ${os}` : browser;
}

/**
 * The pairing code: one at a time, memory only, single use, BROWSER_LINK_CODE_TTL_MS.
 * Only its hash is kept (as createSignInCodes in browser-session-service.mjs).
 */
export function createBrowserLinkCodes({
  ttlMs = BROWSER_LINK_CODE_TTL_MS,
  now = () => Date.now(),
  randomBytes = crypto.randomBytes,
} = {}) {
  let current = null;

  function mint() {
    const code = `${BROWSER_LINK_CODE_PREFIX}${randomBytes(32).toString('base64url')}`;
    const expires = now() + ttlMs;
    current = { hash: browserLinkKeyHash(code), expires };
    return { code, expiresAt: new Date(expires).toISOString() };
  }

  function consume(value) {
    const code = toText(value);
    if (!current || !code.startsWith(BROWSER_LINK_CODE_PREFIX)) return false;
    const given = Buffer.from(browserLinkKeyHash(code), 'utf8');
    const expected = Buffer.from(current.hash, 'utf8');
    if (!crypto.timingSafeEqual(given, expected)) return false;
    const fresh = current.expires > now();
    current = null;
    return fresh;
  }

  return { mint, consume, pending: () => !!current && current.expires > now(), clear: () => { current = null; } };
}

function rowToLink(row) {
  return {
    id: row.id,
    label: row.label || '',
    extensionId: row.extension_id,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at || null,
    userAgent: row.user_agent || '',
  };
}

const TAB_TEXT_MAX = 2048;
const TABS_MAX = 500;
// A call's wait, whatever the caller asks: at least a moment, at most an hour.
const CALL_WAIT_MIN_MS = 1;
const CALL_WAIT_MAX_MS = 60 * 60_000;
const LAST_SEEN_WRITE_MS = 60_000;

/** A tab of a `state` frame as the relay keeps it, or null when it is not one. */
export function normalizeBrowserLinkTab(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tabId = Number(raw.tabId);
  if (!Number.isSafeInteger(tabId) || tabId < 0) return null;
  const text = (value) => String(value ?? '').slice(0, TAB_TEXT_MAX);
  return {
    tabId,
    url: text(raw.url),
    title: text(raw.title),
    site: text(raw.site),
    mode: raw.mode === 'debug' ? 'debug' : 'look',
    paused: raw.paused === true,
    expiresAt: typeof raw.expiresAt === 'string' && raw.expiresAt ? raw.expiresAt.slice(0, 64) : null,
  };
}

function normalizeTabs(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list.slice(0, TABS_MAX) : []) {
    const tab = normalizeBrowserLinkTab(raw);
    if (!tab || seen.has(tab.tabId)) continue;
    seen.add(tab.tabId);
    out.push(tab);
  }
  return out;
}

// The plain path and the one under the relay's path prefix, as the worker socket's.
function socketPaths(pathPrefix) {
  return new Set([BROWSER_LINK_SOCKET_PATH, `${normalizePathPrefix(pathPrefix)}${BROWSER_LINK_SOCKET_PATH}`]);
}

function pathnameOf(req) {
  try {
    return new URL(String(req?.url || '/'), 'http://localhost').pathname;
  } catch {
    return String(req?.url || '/').split('?')[0] || '/';
  }
}

function parseFrame(data) {
  try {
    const frame = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
    return frame && typeof frame === 'object' && !Array.isArray(frame) && typeof frame.type === 'string' ? frame : null;
  } catch {
    return null;
  }
}

const defaultTimers = Object.freeze({
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer?.unref?.();
    return timer;
  },
  clearTimeout: (timer) => clearTimeout(timer),
});

/**
 * @param {object} deps
 * @param {import('better-sqlite3').Database} deps.db
 * @param {(link: {id: string, label: string, extensionId: string, userAgent: string}) => void} [deps.onLinked]
 *   a new link was made (the new-link notice and push)
 * @param {() => {id: string, name: string}} [deps.relayIdentity]
 * @param {string} [deps.pathPrefix]  the relay's path prefix: the socket answers there too
 * @param {{isTrulyLocal: (req: object) => boolean}} [deps.localRequestCheck]  request-boundary.mjs
 * @param {Function} [deps.WebSocketServerImpl]  `ws`'s WebSocketServer
 * @param {{setTimeout: Function, clearTimeout: Function}} [deps.timers]  the handshake, idle, call and grace timers
 * @param {object} [deps.relayEvents]  relay-event-service.mjs: the tab changes go to its subscribers
 * @param {object} [deps.registry]  the paired relays (their `browserAccess`), for those subscribers
 * @param {() => boolean} [deps.agentsEnabled]  the owner's setting "Agents may use linked browsers",
 *   read at each subscribe and event: the tab events reach no subscriber while it is off
 * @returns {BrowserLinkService}
 */
export function createBrowserLinkService({
  db,
  onLinked = () => {},
  relayIdentity = () => ({ id: '', name: '' }),
  pathPrefix = '',
  localRequestCheck = null,
  WebSocketServerImpl = WebSocketServer,
  timers = defaultTimers,
  now = () => Date.now(),
  randomBytes = crypto.randomBytes,
  newNonce = newBrowserLinkNonce,
  relayEvents = null,
  registry = null,
  agentsEnabled = () => false,
  logger = console,
} = {}) {
  if (!db) throw new Error('createBrowserLinkService requires db');

  const codes = createBrowserLinkCodes({ now, randomBytes });
  const lockout = createAuthFailureLockout({
    limit: BROWSER_LINK_LOCKOUT_LIMIT,
    windowMs: BROWSER_LINK_LOCKOUT_WINDOW_MS,
    maxClients: 4,
    nowMs: now,
  });
  // linkId → the live, verified socket's state.
  const live = new Map();
  // Every open socket, verified or still in its handshake (close() ends them all).
  const sockets = new Set();
  // linkId → when last_seen_at was last written (ms).
  const lastSeenWritten = new Map();
  const tabListeners = new Set();
  // linkId → { shared: Map(tabId → tab), graceTimer }: the tabs a link's
  // events last said are shared. It outlives the socket for the grace, so a
  // link that comes back in time tells only what changed meanwhile.
  const tabMemory = new Map();
  const paths = socketPaths(pathPrefix);
  const localOptions = typeof localRequestCheck?.isTrulyLocal === 'function' ? { isTrulyLocal: localRequestCheck.isTrulyLocal } : {};
  let wss = null;
  let attachedTo = null;
  let closed = false;

  const stmts = {
    all: db.prepare(`SELECT id, label, extension_id, created_at, last_seen_at, user_agent FROM ${BROWSER_LINKS_TABLE} ORDER BY created_at, id`),
    one: db.prepare(`SELECT id FROM ${BROWSER_LINKS_TABLE} WHERE id = ?`),
    byExtension: db.prepare(`SELECT id FROM ${BROWSER_LINKS_TABLE} WHERE extension_id = ?`),
    keysOf: db.prepare(`SELECT id, key_hash FROM ${BROWSER_LINKS_TABLE} WHERE extension_id = ?`),
    insert: db.prepare(`INSERT INTO ${BROWSER_LINKS_TABLE} (id, label, extension_id, key_hash, created_at, last_seen_at, user_agent) VALUES (?, ?, ?, ?, ?, NULL, ?)`),
    remove: db.prepare(`DELETE FROM ${BROWSER_LINKS_TABLE} WHERE id = ?`),
    seen: db.prepare(`UPDATE ${BROWSER_LINKS_TABLE} SET last_seen_at = ? WHERE id = ?`),
  };

  function nowIso() {
    return new Date(now()).toISOString();
  }

  function later(fn, ms) {
    return timers.setTimeout(fn, ms);
  }

  function cancelTimer(timer) {
    if (timer) timers.clearTimeout(timer);
  }

  function send(ws, frame) {
    if (ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  function closeSocket(ws, code, reason) {
    try { ws.close(code, reason); } catch {}
  }

  // The link is gone (revoked, or replaced by a new pairing): its socket is
  // no longer the link's at once, not when its close handshake ends.
  function dropSocket(linkId, code, reason) {
    const state = live.get(linkId);
    if (!state) return;
    closeSocket(state.ws, code, reason);
    detach(state);
  }

  function lockedAnswer(retryAfterSeconds) {
    return {
      ok: false,
      status: 429,
      code: BROWSER_LINK_LOCKED_CODE,
      error: 'Too many wrong pairing codes or proofs; try again in a minute.',
      retryAfterSeconds,
    };
  }

  function identity() {
    try {
      const self = relayIdentity() || {};
      return { id: toText(self.id), name: toText(self.name) };
    } catch {
      return { id: '', name: '' };
    }
  }

  // ─── Pairing and the links ─────────────────────────────────────────────────

  function createPairingCode() {
    return codes.mint();
  }

  function pair(input = {}) {
    const extensionId = toText(input?.extensionId);
    if (!EXTENSION_ID_PATTERN.test(extensionId)) {
      return { ok: false, status: 400, code: 'BROWSER_LINK_BAD_EXTENSION', error: 'extensionId must be a Chrome extension id (32 letters a-p).' };
    }
    const held = lockout.check(LOCKOUT_KEY);
    if (!held.ok) return lockedAnswer(held.retryAfterSeconds);
    const code = toText(input?.code);
    if (!codes.consume(code)) {
      const after = lockout.recordFailure(LOCKOUT_KEY, code);
      if (!after.ok) return lockedAnswer(after.retryAfterSeconds);
      return { ok: false, status: 401, code: 'BROWSER_LINK_CODE_INVALID', error: tServer('en', 'errors.browserLinkCodeInvalid', 'The pairing code is wrong, used or expired. Make a new one in Settings → Browser link.') };
    }
    const userAgent = capped(input?.userAgent, USER_AGENT_MAX);
    const label = capped(input?.label, LABEL_MAX) || browserLinkLabelFromUserAgent(userAgent);
    const key = `${BROWSER_LINK_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
    const linkId = `${BROWSER_LINK_ID_PREFIX}${randomBytes(12).toString('base64url')}`;
    let replaced = [];
    try {
      db.transaction(() => {
        replaced = stmts.byExtension.all(extensionId).map((row) => row.id);
        for (const id of replaced) stmts.remove.run(id);
        stmts.insert.run(linkId, label, extensionId, browserLinkKeyHash(key), nowIso(), userAgent);
      })();
    } catch (error) {
      logger?.warn?.(`[browser-link] the link could not be stored: ${error?.message || error}`);
      return { ok: false, status: 503, code: 'BROWSER_LINK_UNAVAILABLE', error: tServer('en', 'errors.browserLinkUnavailable', 'The link could not be stored; see the relay log.') };
    }
    for (const id of replaced) dropSocket(id, BROWSER_LINK_CLOSE_CODES.unauthorized, 'replaced by a new pairing');
    logger?.log?.(`[browser-link] browser linked: ${linkId} (${label})${replaced.length ? `, replacing ${replaced.join(', ')}` : ''}.`);
    try {
      onLinked({ id: linkId, label, extensionId, userAgent });
    } catch (error) {
      logger?.warn?.(`[browser-link] the new-link notice failed: ${error?.message || error}`);
    }
    return { ok: true, key, linkId };
  }

  function infoOf(row) {
    const state = live.get(row.id);
    return { ...rowToLink(row), connected: !!state, tabs: state ? state.tabs.map((tab) => ({ ...tab })) : [] };
  }

  function list() {
    return stmts.all.all().map(infoOf);
  }

  function revoke(linkId) {
    const id = toText(linkId);
    if (!id) return false;
    const removed = stmts.remove.run(id).changes > 0;
    if (!removed) return false;
    lastSeenWritten.delete(id);
    dropSocket(id, BROWSER_LINK_CLOSE_CODES.unauthorized, 'revoked');
    logger?.log?.(`[browser-link] link ${id} revoked.`);
    return true;
  }

  function connected() {
    return list().filter((link) => link.connected);
  }

  function tabsOf(linkId) {
    const state = live.get(toText(linkId));
    return state ? state.tabs.map((tab) => ({ ...tab })) : null;
  }

  function pickLink(input = {}) {
    const wanted = toText(input?.link);
    if (wanted) {
      if (live.has(wanted)) return { ok: true, linkId: wanted };
      return { ok: false, code: BROWSER_ERROR_CODES.offline, error: `Browser link ${wanted} is not connected.` };
    }
    const ids = [...live.keys()];
    if (ids.length === 0) {
      return { ok: false, code: BROWSER_ERROR_CODES.offline, error: 'No linked browser is connected to this relay.' };
    }
    const tab = Number(input?.tab);
    if (input?.tab !== undefined && input?.tab !== null && Number.isSafeInteger(tab)) {
      const sharing = ids.filter((id) => live.get(id).tabs.some((entry) => entry.tabId === tab));
      if (sharing.length === 1) return { ok: true, linkId: sharing[0] };
      if (sharing.length > 1) {
        return { ok: false, code: BROWSER_ERROR_CODES.ambiguous, error: `Several linked browsers share tab ${tab}; name the link.`, links: sharing };
      }
    }
    if (ids.length === 1) return { ok: true, linkId: ids[0] };
    return { ok: false, code: BROWSER_ERROR_CODES.ambiguous, error: 'Several linked browsers are connected; name the link.', links: ids };
  }

  // ─── Calls ─────────────────────────────────────────────────────────────────

  function call(linkId, input = {}) {
    return new Promise((resolve) => {
      try {
        const state = live.get(toText(linkId));
        if (!state) {
          resolve({ ok: false, code: BROWSER_ERROR_CODES.offline, error: 'The linked browser is not connected.' });
          return;
        }
        const signal = input?.signal;
        if (signal?.aborted) {
          resolve({ ok: false, code: 'CANCELLED', error: 'The call was cancelled.' });
          return;
        }
        state.nextCallId += 1;
        const id = `c${state.nextCallId}`;
        const frame = {
          type: 'call',
          id,
          op: toText(input?.op),
          ...(input?.tab !== undefined && input?.tab !== null ? { tab: input.tab } : {}),
          args: input?.args && typeof input.args === 'object' ? input.args : {},
          caller: {
            relay: toText(input?.caller?.relay),
            conversationId: toText(input?.caller?.conversationId),
            title: toText(input?.caller?.title),
          },
        };
        const waitMs = Math.min(CALL_WAIT_MAX_MS, Math.max(CALL_WAIT_MIN_MS, Math.floor(Number(input?.waitMs) || 0)));
        const pending = { settled: false, timer: null, onAbort: null, signal: null };
        const settle = (answer, { cancel = false } = {}) => {
          if (pending.settled) return;
          pending.settled = true;
          state.pending.delete(id);
          cancelTimer(pending.timer);
          if (pending.onAbort) {
            try { pending.signal.removeEventListener('abort', pending.onAbort); } catch {}
          }
          if (cancel) send(state.ws, { type: 'cancel', id });
          resolve(answer);
        };
        pending.settle = settle;
        state.pending.set(id, pending);
        if (!send(state.ws, frame)) {
          settle({ ok: false, code: BROWSER_ERROR_CODES.offline, error: 'The linked browser is not connected.' });
          return;
        }
        pending.timer = later(() => settle({
          ok: false,
          code: BROWSER_ERROR_CODES.timeout,
          error: `The linked browser did not answer within ${Math.round(waitMs / 1000)} s.`,
        }, { cancel: true }), waitMs);
        if (signal && typeof signal.addEventListener === 'function') {
          pending.signal = signal;
          pending.onAbort = () => settle({ ok: false, code: 'CANCELLED', error: 'The call was cancelled.' }, { cancel: true });
          signal.addEventListener('abort', pending.onAbort, { once: true });
        }
      } catch (error) {
        resolve({ ok: false, code: BROWSER_ERROR_CODES.offline, error: `The call could not be sent: ${error?.message || error}` });
      }
    });
  }

  function settleResult(state, frame) {
    const pending = state.pending.get(toText(frame.id));
    if (!pending) return;
    if (frame.ok === true) {
      pending.settle({ ok: true, result: frame.result });
      return;
    }
    pending.settle({
      ok: false,
      code: toText(frame.code).slice(0, 80) || 'BROWSER_ERROR',
      error: String(frame.error ?? '').slice(0, 2000) || 'The browser could not do it.',
    });
  }

  // ─── Tabs ──────────────────────────────────────────────────────────────────

  function onTabChange(listener) {
    if (typeof listener !== 'function') return () => {};
    tabListeners.add(listener);
    return () => tabListeners.delete(listener);
  }

  function emitTab(linkId, type, tab, reason) {
    const change = { linkId, type, tab: { ...tab }, ...(reason ? { reason } : {}) };
    for (const listener of [...tabListeners]) {
      try { listener(change); } catch (error) {
        logger?.warn?.(`[browser-link] a tab listener failed: ${error?.message || error}`);
      }
    }
  }

  function memoryOf(linkId) {
    let memory = tabMemory.get(linkId);
    if (!memory) {
      memory = { shared: new Map(), graceTimer: null };
      tabMemory.set(linkId, memory);
    }
    return memory;
  }

  function hasRunOut(tab) {
    const until = Date.parse(String(tab?.expiresAt || ''));
    // A second of slack: the extension drops the tab as its time runs out.
    return Number.isFinite(until) && until <= now() + 1_000;
  }

  /**
   * A `state` frame: the link's tabs now. A tab newly shared (new, or no
   * longer paused) is `shared`; one that was and is not any more is
   * `unshared`: `paused` when it is still listed paused, `expired` when its
   * time ran out, else `closed`.
   */
  function setTabs(state, tabs) {
    state.tabs = tabs;
    const memory = memoryOf(state.linkId);
    const next = new Map(tabs.filter((tab) => !tab.paused).map((tab) => [tab.tabId, tab]));
    for (const [tabId, before] of memory.shared) {
      if (next.has(tabId)) continue;
      const listed = tabs.find((tab) => tab.tabId === tabId);
      const reason = listed?.paused ? 'paused' : (hasRunOut(before) ? 'expired' : 'closed');
      emitTab(state.linkId, 'unshared', listed || before, reason);
    }
    for (const [tabId, tab] of next) {
      if (!memory.shared.has(tabId)) emitTab(state.linkId, 'shared', tab);
    }
    memory.shared = next;
  }

  /** The link's socket is back within the grace: its tabs were never unshared. */
  function keepTabs(linkId) {
    const memory = tabMemory.get(linkId);
    if (memory?.graceTimer) {
      cancelTimer(memory.graceTimer);
      memory.graceTimer = null;
    }
  }

  /** The link's socket is gone: after the grace, its shared tabs are unshared (`disconnected`). */
  function startGrace(linkId) {
    const memory = tabMemory.get(linkId);
    if (!memory) return;
    cancelTimer(memory.graceTimer);
    if (!memory.shared.size) {
      tabMemory.delete(linkId);
      return;
    }
    memory.graceTimer = later(() => {
      memory.graceTimer = null;
      if (live.has(linkId)) return;
      tabMemory.delete(linkId);
      for (const tab of memory.shared.values()) emitTab(linkId, 'unshared', tab, 'disconnected');
    }, BROWSER_LINK_UNSHARE_GRACE_MS);
  }

  // ─── The socket ────────────────────────────────────────────────────────────

  function noteSeen(linkId, { force = false } = {}) {
    const at = now();
    const last = lastSeenWritten.get(linkId);
    if (!force && last !== undefined && at - last < LAST_SEEN_WRITE_MS) return;
    lastSeenWritten.set(linkId, at);
    try { stmts.seen.run(new Date(at).toISOString(), linkId); } catch {}
  }

  function armIdle(conn) {
    cancelTimer(conn.idleTimer);
    const left = BROWSER_LINK_IDLE_MS - (now() - conn.lastFrameAt);
    conn.idleTimer = later(() => {
      if (now() - conn.lastFrameAt >= BROWSER_LINK_IDLE_MS) {
        logger?.log?.(`[browser-link] link ${conn.linkId || '(handshake)'}: no frame for ${BROWSER_LINK_IDLE_MS / 1000} s, closed.`);
        try { conn.ws.terminate(); } catch {}
        return;
      }
      armIdle(conn);
    }, Math.max(1, left));
  }

  function refuse(conn, code, reason) {
    conn.refused = true;
    cancelTimer(conn.helloTimer);
    closeSocket(conn.ws, code, reason);
  }

  function verifyHello(conn, frame) {
    if (Object.prototype.hasOwnProperty.call(frame, 'key')) return refuse(conn, BROWSER_LINK_CLOSE_CODES.protocol, 'a key never travels after pairing');
    if (frame.protocol !== BROWSER_LINK_PROTOCOL_VERSION) return refuse(conn, BROWSER_LINK_CLOSE_CODES.protocol, 'unsupported protocol');
    if (typeof frame.nonce !== 'string' || !BROWSER_LINK_NONCE_PATTERN.test(frame.nonce)) {
      return refuse(conn, BROWSER_LINK_CLOSE_CODES.protocol, 'bad nonce');
    }
    const held = lockout.check(LOCKOUT_KEY);
    if (!held.ok) return refuse(conn, BROWSER_LINK_CLOSE_CODES.locked, 'locked');
    const proof = typeof frame.proof === 'string' ? frame.proof : '';
    let match = null;
    for (const row of stmts.keysOf.all(conn.extensionId)) {
      // Every candidate is compared, in constant time each.
      if (proofsMatch(extensionProof(row.key_hash, conn.nonce), proof) && !match) match = row;
    }
    if (!match) {
      const after = lockout.recordFailure(LOCKOUT_KEY, `${conn.nonce}:${proof}`);
      return refuse(conn, after.ok ? BROWSER_LINK_CLOSE_CODES.unauthorized : BROWSER_LINK_CLOSE_CODES.locked, after.ok ? 'wrong proof' : 'locked');
    }
    cancelTimer(conn.helloTimer);
    conn.linkId = match.id;
    conn.verified = true;
    conn.tabs = [];
    conn.pending = new Map();
    conn.nextCallId = 0;
    conn.extension = {
      id: conn.extensionId,
      version: toText(frame.extension?.version).slice(0, 40),
    };
    const earlier = live.get(match.id);
    live.set(match.id, conn);
    keepTabs(match.id);
    if (earlier && earlier !== conn) closeSocket(earlier.ws, BROWSER_LINK_CLOSE_CODES.replaced, 'replaced by a newer socket');
    send(conn.ws, {
      type: 'welcome',
      protocol: BROWSER_LINK_PROTOCOL_VERSION,
      linkId: match.id,
      relay: identity(),
      proof: relayProof(match.key_hash, frame.nonce),
      limits: { maxFrameBytes: BROWSER_LINK_MAX_FRAME_BYTES },
    });
    noteSeen(match.id, { force: true });
    logger?.log?.(`[browser-link] link ${match.id} connected (extension ${conn.extension.version || 'version unknown'}).`);
    return null;
  }

  function onFrame(conn, data) {
    if (conn.refused) return;
    conn.lastFrameAt = now();
    const frame = parseFrame(data);
    if (!frame) return refuse(conn, BROWSER_LINK_CLOSE_CODES.protocol, 'not a frame');
    if (!conn.verified) {
      if (frame.type !== 'hello') return refuse(conn, BROWSER_LINK_CLOSE_CODES.protocol, 'hello expected');
      return verifyHello(conn, frame);
    }
    // Replaced, revoked or re-paired: its socket is closing and speaks for no link.
    if (live.get(conn.linkId) !== conn) return null;
    noteSeen(conn.linkId);
    if (frame.type === 'ping') return send(conn.ws, { type: 'pong' });
    if (frame.type === 'state') return setTabs(conn, normalizeTabs(frame.tabs));
    if (frame.type === 'result') return settleResult(conn, frame);
    if (frame.type === 'bye') return closeSocket(conn.ws, 1000, 'bye');
    // Another frame type (a later extension's): ignored.
    return null;
  }

  /** A verified socket stops being its link's: calls answer offline, the grace starts. */
  function detach(conn) {
    for (const pending of [...conn.pending.values()]) {
      pending.settle({ ok: false, code: BROWSER_ERROR_CODES.offline, error: 'The linked browser disconnected.' });
    }
    if (live.get(conn.linkId) !== conn) return;
    live.delete(conn.linkId);
    if (!closed) startGrace(conn.linkId);
    logger?.log?.(`[browser-link] link ${conn.linkId} disconnected.`);
  }

  function onClose(conn) {
    sockets.delete(conn);
    cancelTimer(conn.helloTimer);
    cancelTimer(conn.idleTimer);
    if (conn.verified) detach(conn);
  }

  function onConnection(ws, req) {
    const conn = {
      ws,
      extensionId: extensionIdFromOrigin(toText(Array.isArray(req?.headers?.origin) ? req.headers.origin[0] : req?.headers?.origin)),
      nonce: newNonce(),
      verified: false,
      refused: false,
      linkId: '',
      lastFrameAt: now(),
      helloTimer: null,
      idleTimer: null,
    };
    sockets.add(conn);
    ws.on('close', () => onClose(conn));
    ws.on('error', () => {});
    ws.on('message', (data) => onFrame(conn, data));
    if (closed) return refuse(conn, 1001, 'relay shutting down');
    if (!conn.extensionId || stmts.byExtension.all(conn.extensionId).length === 0) {
      return refuse(conn, BROWSER_LINK_CLOSE_CODES.forbidden, 'not a linked extension');
    }
    conn.helloTimer = later(() => {
      if (!conn.verified) refuse(conn, BROWSER_LINK_CLOSE_CODES.unauthorized, 'no hello in time');
    }, BROWSER_LINK_HELLO_TIMEOUT_MS);
    armIdle(conn);
    send(ws, { type: 'challenge', nonce: conn.nonce });
    return null;
  }

  function rejectUpgrade(socket, status, text) {
    try { socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch {}
    try { socket.destroy(); } catch {}
  }

  function onUpgrade(req, socket, head) {
    if (!paths.has(pathnameOf(req))) return;
    // The tunnel guard (tunnel-worker-path-guard.mjs) may have refused it already.
    if (socket.destroyed) return;
    if (closed || !wss) return rejectUpgrade(socket, 503, 'Service Unavailable');
    if (!isStrictlyLocal(req, localOptions)) {
      logger?.warn?.(`[browser-link] socket refused: not straight over loopback (${pathnameOf(req)}).`);
      return rejectUpgrade(socket, 403, 'Forbidden');
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, req));
    return undefined;
  }

  function attach(httpServer) {
    if (!httpServer || attachedTo === httpServer) return;
    if (attachedTo) attachedTo.off('upgrade', onUpgrade);
    closed = false;
    wss ??= new WebSocketServerImpl({ noServer: true, maxPayload: BROWSER_LINK_MAX_FRAME_BYTES });
    httpServer.on('upgrade', onUpgrade);
    attachedTo = httpServer;
  }

  function close() {
    closed = true;
    if (attachedTo) {
      attachedTo.off('upgrade', onUpgrade);
      attachedTo = null;
    }
    for (const conn of [...sockets]) {
      closeSocket(conn.ws, 1001, 'relay shutting down');
      onClose(conn);
    }
    try { wss?.close(); } catch {}
    wss = null;
    for (const memory of tabMemory.values()) cancelTimer(memory.graceTimer);
    tabMemory.clear();
  }

  // The tab changes go to the relay's event subscribers (browser-tab-events.mjs)
  // only while the owner lets agents use linked browsers; a paired relay's
  // only while its registry entry has browser access as well.
  if (relayEvents && typeof relayEvents.recordBrowserTab === 'function') {
    relayEvents.useBrowserTabs?.({
      enabled: () => agentsEnabled() === true,
      mayWatch: (relayId) => {
        const id = toText(relayId);
        const entries = typeof registry?.listAll === 'function' ? registry.listAll() : [];
        return !!id && (Array.isArray(entries) ? entries : []).some((entry) => toText(entry?.relayId) === id && entry?.browserAccess === true);
      },
    });
    onTabChange((change) => {
      const event = browserTabEventOf(change);
      if (event) relayEvents.recordBrowserTab(event);
    });
  }

  /**
   * The owner's setting "Agents may use linked browsers" was just stored:
   * switched off, the tab events still held for agents are dropped at once.
   * A failure is logged and changes nothing else; the setting stays off and
   * the check at delivery still holds them back.
   */
  function agentsSettingChanged(enabled) {
    if (enabled === true || typeof relayEvents?.dropHeldBrowserTabs !== 'function') return 0;
    try {
      return Number(relayEvents.dropHeldBrowserTabs()) || 0;
    } catch (error) {
      logger?.warn?.(`[browser-link] the held tab events could not be dropped: ${error?.message || error}`);
      return 0;
    }
  }

  return {
    createPairingCode,
    pair,
    list,
    revoke,
    connected,
    tabsOf,
    pickLink,
    call,
    onTabChange,
    agentsSettingChanged,
    attach,
    close,
    relayIdentity: identity,
  };
}
