'use strict';

// relay_tool's action `browser`, for the dispatcher: an op in a tab the user
// shared from a Chrome profile the OAR browser extension links to a relay
// (browser-link-service.mjs, docs/browser-link.md).
//
//   relay "this" (or this relay's name) → the owner's setting "agents may use
//   linked browsers" → the user's card (Allow once / Allow for this session /
//   No; "for this session" is kept as the unlock `browser:<relay id>` of the
//   conversation; one card is open at a time, and it answers only the call it
//   names) → the link (pickLink) → the call, waited for timeout_ms + 15 s
//   (`open`: at least 135 s) → `{ ok, result }` or `{ ok:false, code, error }`.
//
// A paired relay's browser: the mention gate and permission "full" first,
// then the same card, then POST /api/remote-browser/call there with that
// relay's key, waited for timeout_ms + 20 s (`open`: at least 140 s); the
// caller's abort cancels the request. The relay that holds the browser
// (`peer`) takes the call only with a current pairing's key, its inbound
// switch on, its owner's setting on and its owner's "may use my linked
// browsers" (the registry entry's browserAccess) for the calling relay; a
// request that goes away cancels the call there.
//
// It needs no agent-sessions setting: the user's own browser has a setting
// and a card of its own. `tabs` is answered from the links' last `state`
// frames, without a round trip. An image in a result is written to a file
// here, on the relay whose agent asked (browser-screenshots.mjs), and the
// answer names the file instead. A debug op in a tab the link's state shows
// shared in look mode is refused here, as the extension would. The relay that
// holds the browser logs one audit line per call, and the relay that refuses
// a call one per refusal: the op, the tab, the link, the conversation, the
// caller's relay, the outcome and the time; never args or results. `run`
// never throws.

import {
  BROWSER_ERROR_CODES,
  BROWSER_OPEN_MIN_WAIT_MS,
  BROWSER_OPS,
  BROWSER_OP_LOCAL_GRACE_MS,
  BROWSER_OP_REMOTE_GRACE_MS,
  BROWSER_OP_TIMEOUT_DEFAULT_MS,
  BROWSER_OP_TIMEOUT_MAX_MS,
  BROWSER_OP_TIMEOUT_MIN_MS,
} from '../../shared/browser-link-protocol.mjs';
import {
  REMOTE_RELAY_BROWSER_CALL_PATH,
  REMOTE_RELAY_ERROR_CODES,
  REMOTE_RELAY_LIMITS,
  REMOTE_RELAY_LOCAL_ALIAS,
  REMOTE_RELAY_LOCAL_ID,
  remoteRelayPermissionAllows,
  validateRemoteRelayToolInput,
} from '../../shared/remote-relay-contract.mjs';
import { failure, relayTarget, shortId } from './remote-relay-replies.mjs';
import { createBrowserScreenshotStore, hasBrowserImage } from './browser-screenshots.mjs';
import { currentPeerPairing, principalOf } from './relay-principal.mjs';
import { REMOTE_INBOUND_DISABLED_RESPONSE, remoteRelayInboundEnabled } from './remote-relay-inbound.mjs';

export const BROWSER_LINK_LOG_PREFIX = '[browser-link]';
const INTERNAL_TEXT = 'The browser call failed on this relay; see its server log.';
// The extension's code for a call the caller gave up on (abort or cancel).
const CANCELLED_CODE = 'CANCELLED';
// The extension's code for a debug op in a tab shared in look mode.
const DEBUG_MODE_REQUIRED_CODE = 'DEBUG_MODE_REQUIRED';
// A paired relay waits this much longer for `open` than this relay does.
const BROWSER_OPEN_REMOTE_MIN_WAIT_MS = BROWSER_OPEN_MIN_WAIT_MS + (BROWSER_OP_REMOTE_GRACE_MS - BROWSER_OP_LOCAL_GRACE_MS);
const CALLER_TITLE_MAX = 200;
const AUDIT_FIELD_MAX = 80;

// The HTTP status of each of the relay's own refusals.
const REFUSAL_STATUS = Object.freeze({
  [BROWSER_ERROR_CODES.offline]: 503,
  [BROWSER_ERROR_CODES.disabled]: 403,
  [BROWSER_ERROR_CODES.declined]: 403,
  [BROWSER_ERROR_CODES.ambiguous]: 409,
  [BROWSER_ERROR_CODES.timeout]: 504,
});

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// Only plain characters of a field reach the log, so none can start a line.
function plain(value, max = AUDIT_FIELD_MAX) {
  return text(value).replace(/[^\w.:-]/g, '').slice(0, max);
}

// An error's message for a warn line: its words, each kept plain.
function plainMessage(error, max = 200) {
  return text(error?.message || String(error)).split(/\s+/).map((word) => plain(word, max)).filter(Boolean).join(' ').slice(0, max);
}

/** The unlock that remembers "Allow for this session" for a relay's browsers. */
export function browserUnlockKey(relayId) {
  return `browser:${text(relayId) || REMOTE_RELAY_LOCAL_ID}`;
}

function clampTimeout(ms) {
  return Math.min(BROWSER_OP_TIMEOUT_MAX_MS, Math.max(BROWSER_OP_TIMEOUT_MIN_MS, ms));
}

/**
 * What the extension and the relay wait for: the extension reads its own
 * limit from `args.timeout_ms` (the agent's own there when it is a number,
 * else the call's timeout_ms; both kept within 1 to 300 s) and gives up 10 s
 * after it; the relay waits `grace` past the longer of the two, `open` at
 * least `openMin`.
 */
export function browserCallTiming({ op, args, timeoutMs, grace = BROWSER_OP_LOCAL_GRACE_MS, openMin = BROWSER_OPEN_MIN_WAIT_MS }) {
  const outer = clampTimeout(Number.isFinite(timeoutMs) ? timeoutMs : BROWSER_OP_TIMEOUT_DEFAULT_MS);
  const inner = typeof args?.timeout_ms === 'number' && Number.isFinite(args.timeout_ms) ? clampTimeout(args.timeout_ms) : outer;
  const waitMs = Math.max(outer, inner) + grace;
  return { args: { ...(args || {}), timeout_ms: inner }, waitMs: op === 'open' ? Math.max(waitMs, openMin) : waitMs };
}

function opSummary(args) {
  return `browser ${args.op}${Number.isSafeInteger(args.tab) ? `, tab ${args.tab}` : ''}`;
}

/**
 * The audit line of one call on the relay that holds the browser:
 * `[browser-link] <op> tab=<id> link=<id> conv=<8> from=<relay|this> → ok|<CODE> <ms>ms`.
 */
export function browserAuditLine({ op, tab, linkId, conversationId, from, code, ms }) {
  const tabText = Number.isSafeInteger(tab) ? String(tab) : '-';
  // A paired relay sends the conversation id and the extension the code.
  return `${BROWSER_LINK_LOG_PREFIX} ${plain(op) || '-'} tab=${tabText} link=${plain(linkId) || '-'} conv=${shortId(plain(conversationId))} `
    + `from=${plain(from) || REMOTE_RELAY_LOCAL_ALIAS} → ${plain(code) || 'ok'} ${Math.max(0, Math.round(Number(ms) || 0))}ms`;
}

/**
 * `browserLink` is the service (or null: no browser is ever linked here);
 * `browserLinkAgents()` reads the owner's setting; `dataDir` is where images
 * are stored (pruned once when the tool is made, at boot). `getCallerContext`,
 * `requestApproval`, `consumeRateLimit`, `localTarget`, `registry`,
 * `repository` (the unlock rows), `client` (paired relays) and
 * `relayAccess(conversationId, entry)` (the mention gate) are the dispatcher's.
 */
export function createBrowserLinkTool({
  browserLink = null,
  browserLinkAgents = () => false,
  getCallerContext = async () => null,
  requestApproval = async () => ({ approved: false }),
  consumeRateLimit = () => null,
  localTarget = async () => ({ id: REMOTE_RELAY_LOCAL_ID, name: REMOTE_RELAY_LOCAL_ALIAS, local: true }),
  registry = null,
  repository = null,
  client = null,
  relayAccess = () => null,
  logger = console,
  now = Date.now,
  dataDir = '',
  screenshots = createBrowserScreenshotStore({ dataDir, logger }),
} = {}) {
  const handles = (action) => action === 'browser';
  const screenshotsPruned = screenshots.prune().catch(() => {});
  // The open card per conversation and unlock key: parallel calls wait behind it.
  const openCards = new Map();

  function enabled() {
    try {
      return browserLinkAgents() === true;
    } catch {
      return false;
    }
  }

  function links() {
    try {
      return browserLink?.list?.() || [];
    } catch {
      return [];
    }
  }

  function connectedLinks() {
    try {
      return browserLink?.connected?.() || [];
    } catch {
      return [];
    }
  }

  /** Whether relay_tool is worth offering for the browser alone: the setting is on and a browser is linked. */
  function offered() {
    return !!browserLink && enabled() && links().length > 0;
  }

  /** This relay's browsers for list_relays and relay_info: counts only. */
  function summary() {
    const connected = connectedLinks();
    return {
      linked: links().length,
      connected: connected.length,
      tabs: connected.reduce((sum, link) => sum + (Array.isArray(link?.tabs) ? link.tabs.length : 0), 0),
    };
  }

  function refusal(code, error, extra = {}) {
    return failure(REFUSAL_STATUS[code] || 400, code, error, extra);
  }

  /** `{ relay }` (this relay, marked local, or a paired relay's entry) | `{ failure }`. */
  async function resolveRelay(args) {
    const named = text(args?.relay);
    const query = named.replace(/^@/, '').toLowerCase();
    const local = await localTarget();
    if (!query || query === REMOTE_RELAY_LOCAL_ALIAS) return { relay: local };
    const resolved = await registry?.resolve?.(named);
    if (resolved?.relay && !resolved.relay.inboundOnly) return { relay: resolved.relay };
    if (resolved?.error !== 'ambiguous' && query === text(local.name).toLowerCase()) return { relay: local };
    return {
      failure: failure(404, REMOTE_RELAY_ERROR_CODES.unknown,
        resolved?.error === 'ambiguous'
          ? `"${named}" names more than one paired relay; use its full name. Nothing was done.`
          : `No relay is called "${named}"; this relay is "${REMOTE_RELAY_LOCAL_ALIAS}". Nothing was done.`,
        { relay: named }),
    };
  }

  function hasUnlock(conversationId, key) {
    try {
      return repository?.hasUnlock?.(conversationId, key) === true;
    } catch {
      return false;
    }
  }

  function recordUnlock(conversationId, key, messageId) {
    try {
      repository?.recordUnlock?.(conversationId, key, messageId || null);
    } catch (error) {
      try {
        logger?.warn?.(`${BROWSER_LINK_LOG_PREFIX} approval ${key} not stored conv=${shortId(conversationId)}: ${text(error?.message || String(error)).slice(0, 200)}`);
      } catch {}
    }
  }

  /** The shared tab as the links' last `state` frames know it, for the card. */
  function knownTab(tab, linkId) {
    if (!Number.isSafeInteger(tab)) return null;
    for (const link of connectedLinks()) {
      if (linkId && link?.id !== linkId) continue;
      const found = (Array.isArray(link?.tabs) ? link.tabs : []).find((item) => item?.tabId === tab);
      if (found) return found;
    }
    return null;
  }

  function declined(relay, error) {
    return refusal(BROWSER_ERROR_CODES.declined,
      text(error) || 'The user said No to this browser call; nothing was done in the browser.', { relay: relay.name });
  }

  /**
   * The user's Allow: remembered for the conversation, else a card. One card
   * is open at a time per conversation and relay, and it answers only the
   * call it names. A call that waited behind it goes through on Allow for
   * this session (the unlock), is refused on No, and asks on a card of its
   * own after Allow once or a card that ended without an answer.
   * `{ approved:true }` or a refusal `{ status, body }`.
   */
  async function ensureApproval(call, relay) {
    const key = browserUnlockKey(relay.local ? REMOTE_RELAY_LOCAL_ID : relay.id);
    const openKey = `${call.conversationId}:${key}`;
    for (let open = openCards.get(openKey); ; open = openCards.get(openKey)) {
      if (hasUnlock(call.conversationId, key)) return { approved: true };
      if (!open) break;
      const settled = await open.catch(() => null);
      if (settled?.approved === false && !settled.code && !settled.error) return declined(relay);
      if (call.signal?.aborted) return declined(relay, 'The tool call was abandoned before the user answered.');
    }
    // A paired relay's tabs are known there only.
    const tab = relay.local ? knownTab(call.args.tab, call.args.browser_link) : null;
    const asking = (async () => {
      const decision = await requestApproval({
        conversationId: call.conversationId,
        callerContext: call.caller,
        relay: relayTarget(relay),
        action: 'browser',
        args: call.args,
        signal: call.signal,
        browser: { op: call.args.op, tab: call.args.tab, title: tab?.title, site: tab?.site, debug: BROWSER_OPS[call.args.op] === 'debug' },
      });
      if (decision?.approved === true && decision.scope === 'session') recordUnlock(call.conversationId, key, call.caller?.processingRowId);
      return decision;
    })();
    openCards.set(openKey, asking);
    asking.finally(() => openCards.delete(openKey)).catch(() => {});
    const decision = await asking;
    if (decision?.approved === true) return { approved: true };
    if (text(decision?.code) === REMOTE_RELAY_ERROR_CODES.noTurn) {
      return failure(409, REMOTE_RELAY_ERROR_CODES.noTurn, text(decision.error), { relay: relay.name });
    }
    return declined(relay, decision?.error);
  }

  /** op `tabs`: the shared tabs of one link, or of every connected one, without a round trip. */
  function answerTabs(call, relay) {
    const linkId = text(call.args.browser_link);
    const chosen = linkId ? connectedLinks().filter((link) => link?.id === linkId) : connectedLinks();
    if (!chosen.length) {
      return {
        linkId,
        answer: refusal(BROWSER_ERROR_CODES.offline, linkId
          ? `The linked browser ${linkId} is not connected to this relay now.`
          : 'No linked browser is connected to this relay now.', { relay: relay.name }),
      };
    }
    const tabs = [];
    for (const link of chosen) {
      let shared = null;
      try {
        shared = browserLink.tabsOf(link.id);
      } catch {}
      for (const tab of Array.isArray(shared) ? shared : []) tabs.push({ ...tab, link: link.id });
    }
    return {
      linkId: chosen.length === 1 ? chosen[0].id : '',
      answer: { status: 200, body: { ok: true, relay: relay.name, summary: `browser tabs: ${tabs.length} shared`, result: { tabs } } },
    };
  }

  /**
   * A debug op on a tab the link's last state shows shared in look mode: the
   * extension's own refusal, given here without a frame. A tab the state does
   * not show goes on: the extension decides.
   */
  function lookOnlyRefusal(call, relay, linkId) {
    if (BROWSER_OPS[call.args.op] !== 'debug' || !Number.isSafeInteger(call.args.tab)) return null;
    let shared = null;
    try {
      shared = browserLink.tabsOf(linkId);
    } catch {}
    const tab = (Array.isArray(shared) ? shared : []).find((item) => item?.tabId === call.args.tab);
    if (!tab || tab.mode === 'debug') return null;
    return {
      status: 200,
      body: {
        ok: false,
        relay: relay.name,
        summary: opSummary(call.args),
        code: DEBUG_MODE_REQUIRED_CODE,
        error: `Tab ${call.args.tab} is shared in look mode; ${call.args.op} needs it shared in debug mode. Nothing was done in the browser.`,
      },
    };
  }

  /**
   * The op on the link pickLink names, waited for as browserCallTiming says.
   * The result comes back as the extension sent it (an image as its data).
   */
  async function callLink(call, relay) {
    const picked = browserLink.pickLink({ tab: call.args.tab, link: call.args.browser_link });
    if (!picked?.ok) {
      const code = text(picked?.code) || BROWSER_ERROR_CODES.offline;
      return {
        linkId: '',
        answer: refusal(code, text(picked?.error) || 'No linked browser can take this call.', {
          relay: relay.name,
          ...(Array.isArray(picked?.links) ? { links: picked.links } : {}),
        }),
      };
    }
    const lookOnly = lookOnlyRefusal(call, relay, picked.linkId);
    if (lookOnly) return { linkId: picked.linkId, answer: lookOnly };
    const timing = browserCallTiming({ op: call.args.op, args: call.args.args, timeoutMs: call.args.timeout_ms });
    const result = await browserLink.call(picked.linkId, {
      op: call.args.op,
      ...(Number.isSafeInteger(call.args.tab) ? { tab: call.args.tab } : {}),
      args: timing.args,
      waitMs: timing.waitMs,
      caller: { relay: call.from || '', conversationId: call.conversationId, title: text(call.caller?.title).slice(0, CALLER_TITLE_MAX) },
      ...(call.signal ? { signal: call.signal } : {}),
    });
    const summary = opSummary(call.args);
    if (result?.ok === true) {
      return { linkId: picked.linkId, answer: { status: 200, body: { ok: true, relay: relay.name, summary, result: result.result ?? null } } };
    }
    const code = text(result?.code) || BROWSER_ERROR_CODES.offline;
    const error = text(result?.error) || 'The browser did not carry out the op.';
    // The relay's own refusals keep their status; the extension's codes are its answer.
    return {
      linkId: picked.linkId,
      answer: REFUSAL_STATUS[code] ? refusal(code, error, { relay: relay.name }) : { status: 200, body: { ok: false, relay: relay.name, summary, code, error } },
    };
  }

  function audit(call, linkId, answer, started) {
    try {
      logger?.log?.(browserAuditLine({
        op: call.args.op,
        tab: call.args.tab,
        linkId,
        conversationId: call.conversationId,
        from: call.from || REMOTE_RELAY_LOCAL_ALIAS,
        code: answer?.body?.ok === true ? 'ok' : text(answer?.body?.code) || 'error',
        ms: now() - started,
      }));
    } catch {}
  }

  /** This relay's own gates: a service, and the owner's setting. A refusal, or null. */
  function holderRefusal(relay) {
    if (!browserLink) return refusal(BROWSER_ERROR_CODES.offline, 'No browser can be linked to this relay.', { relay: relay.name });
    if (!enabled()) {
      return refusal(BROWSER_ERROR_CODES.disabled,
        'The owner of this relay has not allowed agents to use linked browsers (Settings → Browser link). Nothing was done.', { relay: relay.name });
    }
    return null;
  }

  /** The op on this relay's browsers, with its audit line; the result as the extension sent it. */
  async function hold(call, relay) {
    const started = now();
    const { linkId, answer } = call.args.op === 'tabs' ? answerTabs(call, relay) : await callLink(call, relay);
    audit(call, linkId, answer, started);
    return answer;
  }

  function rateLimit(call, relay) {
    const retryAfterSeconds = consumeRateLimit(call.conversationId, false);
    if (retryAfterSeconds === null || retryAfterSeconds === undefined) return null;
    return failure(429, REMOTE_RELAY_ERROR_CODES.rateLimited,
      `Too many remote relay calls from this conversation (at most ${REMOTE_RELAY_LIMITS.callsPerMinute} a minute). Try again in ${retryAfterSeconds} s.`,
      { relay: relay.name, retryAfterSeconds });
  }

  /** An answer's image written here, on the relay whose agent asked; the answer names the file. */
  async function withStoredImage(call, answer) {
    if (answer?.body?.ok !== true || !hasBrowserImage(answer.body.result)) return answer;
    const result = await screenshots.store(answer.body.result, { conversationId: call.conversationId, op: call.args.op });
    const saved = result?.image?.path ? ', image saved' : '';
    return { ...answer, body: { ...answer.body, summary: `${text(answer.body.summary)}${saved}`, result } };
  }

  /** A refusal before the op reaches a link, with its audit line. */
  function refused(call, answer, started) {
    audit(call, '', answer, started);
    return answer;
  }

  async function runHere(call, relay) {
    const started = now();
    const gate = holderRefusal(relay) || rateLimit(call, relay);
    if (gate) return refused(call, gate, started);
    const approval = await ensureApproval(call, relay);
    if (approval.approved !== true) return refused(call, approval, started);
    return withStoredImage(call, await hold(call, relay));
  }

  /** A paired relay's refusal or failure, as this relay answers it. */
  function remoteFailure(call, relay, error) {
    const body = error?.remoteBody && typeof error.remoteBody === 'object' ? error.remoteBody : null;
    const code = text(body?.code) || text(error?.code);
    if (call.signal?.aborted || text(error?.detail) === 'cancelled') {
      return { status: 200, body: { ok: false, relay: relay.name, summary: opSummary(call.args), code: CANCELLED_CODE, error: 'The call was cancelled.' } };
    }
    if (code === REMOTE_RELAY_ERROR_CODES.notFound || code === REMOTE_RELAY_ERROR_CODES.peerScope) {
      return failure(400, REMOTE_RELAY_ERROR_CODES.unsupported,
        `Relay "${relay.name}" runs an OAR without the browser for paired relays; its linked browsers can be used there once it is updated. Nothing was done.`,
        { relay: relay.name });
    }
    if (code === REMOTE_RELAY_ERROR_CODES.offline && /^timed out/.test(text(error?.detail))) {
      return refusal(BROWSER_ERROR_CODES.timeout, `Relay "${relay.name}" did not answer the browser call in time.`, { relay: relay.name });
    }
    const status = Number(error?.status);
    return failure(status >= 400 && status < 600 ? status : 502, code || REMOTE_RELAY_ERROR_CODES.offline,
      text(body?.error) || text(error?.message) || `Relay "${relay.name}" did not answer as expected.`,
      { relay: relay.name, ...(Array.isArray(body?.links) ? { links: body.links } : {}) });
  }

  // The refusals here, before the call goes to the paired relay, are logged
  // here (link=-); what that relay answers, it logs itself.
  async function runThere(call, relay) {
    const started = now();
    if (relayAccess(call.conversationId, relay) === null) {
      return refused(call, failure(403, REMOTE_RELAY_ERROR_CODES.locked,
        `Relay "${relay.name}" is locked in this conversation. Ask the user to mention @${relay.name} (or its name) in a message to allow work there.`,
        { relay: relay.name }), started);
    }
    if (!remoteRelayPermissionAllows(relay.permission, 'browser')) {
      return refused(call, failure(403, REMOTE_RELAY_ERROR_CODES.forbidden,
        `Relay "${relay.name}" lets agents do less than everything (permission "${relay.permission}"); browser needs "full". The user can change this in Settings → Relays.`,
        { relay: relay.name, permission: relay.permission }), started);
    }
    if (!client?.request) {
      return refused(call, failure(503, REMOTE_RELAY_ERROR_CODES.unsupported, 'Paired relays cannot be reached from this relay right now.', { relay: relay.name }), started);
    }
    const limited = rateLimit(call, relay);
    if (limited) return refused(call, limited, started);
    const approval = await ensureApproval(call, relay);
    if (approval.approved !== true) return refused(call, approval, started);
    const { relay: _relay, ...args } = call.args;
    const timing = browserCallTiming({ op: args.op, args: args.args, timeoutMs: args.timeout_ms, grace: BROWSER_OP_REMOTE_GRACE_MS, openMin: BROWSER_OPEN_REMOTE_MIN_WAIT_MS });
    let reply;
    try {
      reply = await client.request(relay, 'POST', REMOTE_RELAY_BROWSER_CALL_PATH, {
        body: { args, caller: { conversationId: call.conversationId, title: text(call.caller?.title).slice(0, CALLER_TITLE_MAX) } },
        timeoutMs: timing.waitMs,
        ...(call.signal ? { signal: call.signal } : {}),
      });
    } catch (error) {
      return remoteFailure(call, relay, error);
    }
    const summary = opSummary(args);
    if (reply?.ok === true) {
      return withStoredImage(call, { status: 200, body: { ok: true, relay: relay.name, summary, result: reply.result ?? null } });
    }
    return {
      status: 200,
      body: { ok: false, relay: relay.name, summary, code: text(reply?.code) || BROWSER_ERROR_CODES.offline, error: text(reply?.error) || 'The browser did not carry out the op.' },
    };
  }

  /**
   * A paired relay's agent calls a browser linked here (POST
   * /api/remote-browser/call `{ args, caller: { conversationId, title } }`).
   * `signal` aborts when the request goes away. Resolves `{ status, body }`;
   * never throws. An image comes back as its data: the calling relay stores it.
   */
  async function peer({ req, inbound = null, signal = null } = {}) {
    const started = now();
    const pairing = currentPeerPairing(registry, principalOf(req))?.entry || null;
    const body = req?.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const sent = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? body.args : {};
    const caller = body.caller && typeof body.caller === 'object' ? body.caller : {};
    // Until the contract has checked them, the audit line names a known op and a tab number only.
    const call = {
      conversationId: text(caller.conversationId).slice(0, 200),
      args: { op: typeof sent.op === 'string' && Object.hasOwn(BROWSER_OPS, sent.op) ? sent.op : '', tab: Number.isSafeInteger(sent.tab) ? sent.tab : undefined },
      signal,
      caller: null,
      from: pairing ? text(pairing.name) || text(pairing.relayId) : 'unpaired',
    };
    if (!pairing) {
      return refused(call, failure(403, REMOTE_RELAY_ERROR_CODES.peerKeyRequired,
        'This route takes calls only with the key of a current pairing with this relay. Nothing was done.'), started);
    }
    if (!remoteRelayInboundEnabled(inbound)) return refused(call, { status: 403, body: { ok: false, ...REMOTE_INBOUND_DISABLED_RESPONSE } }, started);
    try {
      const self = await localTarget();
      const gate = holderRefusal(self);
      if (gate) return refused(call, gate, started);
      if (pairing.browserAccess !== true) {
        return refused(call, failure(403, REMOTE_RELAY_ERROR_CODES.forbidden,
          `The owner of relay "${self.name}" has not let relay "${call.from}" use the browsers linked to it (Settings → Relays). Nothing was done.`,
          { relay: self.name }), started);
      }
      const validation = validateRemoteRelayToolInput({ ...sent, action: 'browser', relay: REMOTE_RELAY_LOCAL_ALIAS });
      if (!validation.ok) return refused(call, failure(400, validation.code, validation.error, { relay: self.name }), started);
      call.args = validation.args;
      call.caller = { title: text(caller.title) };
      return await hold(call, self);
    } catch (error) {
      try {
        logger?.warn?.(`${BROWSER_LINK_LOG_PREFIX} peer browser ${plain(call.args.op) || '-'} failed from=${plain(call.from) || '-'}: ${plainMessage(error)}`);
      } catch {}
      return failure(500, REMOTE_RELAY_ERROR_CODES.internal, INTERNAL_TEXT);
    }
  }

  /**
   * One `browser` call, its arguments checked by the contract. Resolves to
   * `{ status, body }`; never throws.
   */
  async function run({ conversationId, args = {}, req = null, signal = null } = {}) {
    const call = { conversationId: text(conversationId), args: args || {}, signal, caller: null };
    try {
      const where = await resolveRelay(call.args);
      if (where.failure) return where.failure;
      call.caller = { conversationId: call.conversationId, ...((await getCallerContext(call.conversationId, req)) || {}) };
      return where.relay.local ? await runHere(call, where.relay) : await runThere(call, where.relay);
    } catch (error) {
      try {
        logger?.warn?.(`${BROWSER_LINK_LOG_PREFIX} browser ${plain(call.args.op) || '-'} failed conv=${shortId(plain(call.conversationId))}: ${plainMessage(error)}`);
      } catch {}
      return failure(500, REMOTE_RELAY_ERROR_CODES.internal, INTERNAL_TEXT);
    }
  }

  return { handles, run, peer, offered, summary, screenshotsPruned };
}
