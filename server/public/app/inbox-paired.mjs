// A paired relay's cards in this Inbox, answered here over the pairing (POST
// /api/inbox/relays/:relayId/asks/:id/answer): which are, whether that relay
// answers now, and this relay's answers to it that wait (GET /api/inbox's
// `held`): "Waiting for <relay>, held since …" with Withdraw, and an answer
// that was lost. inbox-view.mjs draws the cards with these; inbox-ui.js sends.
//
// That relay says per item whether it takes an answer from here
// (`answerKind`, `answerable`: its permission for this relay, by the card's
// kind). An item that says nothing comes from an OAR before that: it is
// answered there ("Open there"). A card with fields or several picks is
// answered there too, as this relay's own is answered in its session.
//
// Every text here may be another relay's: textContent only.

import { t } from './i18n-core.mjs';

// The kinds a paired relay's card is answered as (PAIRED_ANSWER_KINDS of
// server/routes/relay-ask-routes.mjs; inbox-paired.test.mjs asserts they match).
export const PAIRED_ANSWER_KINDS = Object.freeze(['ask', 'ask_user', 'approval', 'cloud_permission', 'plan', 'project_move']);
// The refusals after which the card is not what the Inbox shows any more.
export const PAIRED_ANSWER_STALE_CODES = Object.freeze(['ANSWER_ON_THAT_RELAY', 'CARD_ALREADY_ANSWERED', 'HELD_ANSWER_SETTLED', 'REMOTE_RELAY_PERMISSION']);
// How long the page waits for an answer: that relay is given 15 s before
// the answer is held, and the hold's own reply comes after.
export const PAIRED_ANSWER_TIMEOUT_MS = 30_000;
// The lost answers this browser has told of (their held ids): what its tabs
// go by when the relay cannot say whether one was told.
export const LOST_TOLD_KEY = 'oar_inbox_lost_told';
// How long a claim on telling a lost answer waits before the mark decides.
export const LOST_TOLD_TIMEOUT_MS = 10_000;
// The relay keeps no held answer with that id (a relay without the route
// answers its 404 with no code).
export const LOST_GONE_CODE = 'REMOTE_RELAY_NOT_FOUND';

function toText(value) {
  return String(value ?? '').trim();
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

function relayName(relay) {
  return toText(relay?.name) || t('inbox.paired.thatRelay', 'that relay');
}

/** A link that opens one session in a relay's web UI (remoteConversationUrl's copy). */
export function inboxSessionUrl(relayUrl, sessionId) {
  const base = toText(relayUrl).replace(/\/+$/, '');
  const id = toText(sessionId);
  if (!base || !/^https?:\/\//i.test(base)) return '';
  return id ? `${base}/?conv=${encodeURIComponent(id)}` : `${base}/`;
}

/**
 * Whether a paired relay's pending item is answered here: the Inbox carries
 * answers (`pairedAnswers`), that relay said the item takes one from here,
 * no answer to it is held already, and it needs no form.
 */
export function pairedAnswerable(item, relay, pairedAnswers = false) {
  if (pairedAnswers !== true || !relay || relay.self) return false;
  if (toText(item?.status) !== 'pending' || item?.answerable !== true) return false;
  if (!PAIRED_ANSWER_KINDS.includes(toText(item?.answerKind))) return false;
  if (toText(item?.heldAnswerId)) return false;
  return !(item?.structured || item?.multiSelect);
}

/** "online" while the relay answered this Inbox's last read, else "offline" (the state, not its text). */
function relayOnlineState(relay) {
  return relay?.reachable === false ? 'offline' : 'online';
}

/** "online" while the relay answered this Inbox's last read, else "offline", as shown. */
export function relayOnlineText(relay) {
  return relayOnlineState(relay) === 'offline' ? t('inbox.paired.offline', 'offline') : t('inbox.paired.online', 'online');
}

/** A paired relay's online state, for its section heading or a card's head. */
export function buildRelayState(doc, relay, className = 'inbox-relay-state') {
  const state = relayOnlineState(relay);
  const node = el(doc, 'span', `${className} is-${state}`, relayOnlineText(relay));
  const params = { relay: relayName(relay) };
  node.title = state === 'offline'
    ? t('inbox.paired.relayOfflineTitle', '{relay} is offline', params)
    : t('inbox.paired.relayOnlineTitle', '{relay} is online', params);
  return node;
}

function pad(number) {
  return String(number).padStart(2, '0');
}

/** "14:05" today, "2026-12-16 14:05" before (local time); '' without a time. */
export function heldSinceText(createdAt, now = Date.now()) {
  const at = new Date(Date.parse(toText(createdAt)));
  if (!Number.isFinite(at.getTime())) return '';
  const today = new Date(now);
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const sameDay = at.getFullYear() === today.getFullYear() && at.getMonth() === today.getMonth() && at.getDate() === today.getDate();
  return sameDay ? time : `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${time}`;
}

/** What a held answer says: the choice or text, the plan's action, the move's decision; "Dismiss" for a dismissal. */
export function heldAnswerText(held) {
  if (toText(held?.action) === 'dismiss') return t('common.action.dismiss', 'Dismiss');
  const answer = held?.answer && typeof held.answer === 'object' ? held.answer : {};
  const first = (value) => toText(String(value ?? '').split(/\r?\n/).find((line) => line.trim()) || '');
  return first(answer.choice) || first(answer.answer) || toText(answer.actionId) || toText(answer.decision);
}

/**
 * The answer from here this card shows: the one held for it, else the last
 * one lost or withdrawn for it. Null when none.
 */
export function heldAnswerOf(relay, item) {
  const list = Array.isArray(relay?.held) ? relay.held : [];
  const id = toText(item?.id);
  if (!id) return null;
  const heldId = toText(item?.heldAnswerId);
  if (heldId) return list.find((held) => toText(held?.id) === heldId) || null;
  const settled = list.filter((held) => toText(held?.cardId) === id && ['lost', 'withdrawn'].includes(toText(held?.state)));
  return settled.sort((a, b) => toText(b.settledAt).localeCompare(toText(a.settledAt)))[0] || null;
}

/** Why a lost answer was lost, as that relay said it, or a plain line. */
export function lostReasonText(held, relay) {
  return toText(held?.lastError) || t('inbox.paired.notTaken', '{relay} did not take it', { relay: relayName(relay) });
}

/**
 * A held answer as a line: "Waiting for <relay>, held since …" with
 * Withdraw, "Lost: …", or "Withdrawn". `withCard`: says which card (the
 * line stands without it).
 */
export function buildHeldLine(doc, held, relay, { now = Date.now(), withCard = false } = {}) {
  const state = toText(held?.state);
  const line = el(doc, 'div', `inbox-held inbox-held-${state || 'held'}`);
  line.dataset.heldId = toText(held?.id);
  const question = withCard ? toText(held?.card?.question) : '';
  if (question) line.append(el(doc, 'div', 'inbox-held-card', question));
  const answer = heldAnswerText(held);
  if (answer) line.append(el(doc, 'span', 'inbox-held-answer', t('inbox.paired.yourAnswer', 'Your answer: {answer}', { answer })));
  const name = relayName(relay);
  if (state === 'lost') {
    line.append(el(doc, 'span', 'inbox-held-state', t('inbox.paired.lost', 'Lost: {reason}', { reason: lostReasonText(held, relay) })));
  } else if (state === 'withdrawn') {
    line.append(el(doc, 'span', 'inbox-held-state', t('inbox.paired.withdrawn', 'Withdrawn: it was not sent')));
  } else if (held?.sending === true) {
    // On its way: no longer withdrawn.
    line.append(el(doc, 'span', 'inbox-held-state', t('inbox.paired.sending', 'Sending to {relay} now', { relay: name })));
  } else {
    const since = heldSinceText(held?.createdAt, now);
    const waiting = since
      ? t('inbox.paired.waitingSince', 'Waiting for {relay}, held since {since}', { relay: name, since })
      : t('inbox.paired.waiting', 'Waiting for {relay}', { relay: name });
    line.append(el(doc, 'span', 'inbox-held-state', waiting));
    const withdraw = button(doc, 'inbox-dismiss inbox-held-withdraw', t('inbox.paired.withdraw', 'Withdraw'), { inboxAction: 'held-withdraw', heldId: toText(held?.id), relayId: toText(relay?.id) });
    withdraw.setAttribute('aria-label', t('inbox.paired.withdrawLabel', 'Withdraw your answer held for {relay}', { relay: name }));
    line.append(withdraw);
  }
  return line;
}

/**
 * The answers from here to a relay whose card is not drawn (that relay does
 * not answer, or the card is filtered out or gone): one line each, with the
 * card's question. Null when there are none.
 */
export function buildHeldList(doc, relay, drawnIds, { now = Date.now() } = {}) {
  const drawn = drawnIds instanceof Set ? drawnIds : new Set(drawnIds || []);
  const list = (Array.isArray(relay?.held) ? relay.held : []).filter((held) => !drawn.has(toText(held?.cardId)));
  if (!list.length) return null;
  const host = el(doc, 'div', 'inbox-held-list');
  host.setAttribute('aria-label', t('inbox.paired.heldListLabel', 'Your answers to {relay}', { relay: relayName(relay) }));
  for (const held of list) host.append(buildHeldLine(doc, held, relay, { now, withCard: true }));
  return host;
}

/** "Open there" as a secondary link beside the answer buttons; null without an address. */
export function buildOpenThereLink(doc, item, relay) {
  const url = inboxSessionUrl(relay?.url, item?.session?.id);
  if (!url) return null;
  const link = el(doc, 'a', 'inbox-open-there inbox-open-there-link', t('common.action.openThere', 'Open there'));
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.title = t('inbox.paired.openThereTitle', 'Open it on {relay}', { relay: relayName(relay) });
  return link;
}

/**
 * Why a paired relay's pending card is not answered from here although this
 * relay's level there would let it (`answerRefusal`, PAIRED_ANSWER_FULL_UNSET
 * of relay-ask-routes.mjs): its owner did not set it to full. Null otherwise.
 */
export function buildRefusalLine(doc, item, relay) {
  if (!relay || relay.self || toText(item?.status) !== 'pending' || toText(item?.answerRefusal) !== 'full_not_set') return null;
  const params = { relay: relayName(relay) };
  const text = toText(item?.answerKind) === 'cloud_permission'
    ? t('inbox.paired.refusalCloud', 'This relay may answer Claude Cloud permissions on {relay} only with full set by its owner there.', params)
    : t('inbox.paired.refusalApprovals', 'This relay may answer approvals on {relay} only with full set by its owner there.', params);
  return el(doc, 'div', 'inbox-item-note inbox-answer-refusal', text);
}

/** A new answer id (letters, digits and _ only), from `random(bytes)`. */
export function newPairedAnswerId(random = (bytes) => globalThis.crypto.getRandomValues(bytes)) {
  const bytes = random(new Uint8Array(16));
  return `ans_${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The request that answers (or dismisses) a paired relay's item: its URL and
 * body, with the item's kind, the card's question (kept with an answer that
 * is held) and an answer id. The id is kept in `ids` per item and answer, so
 * that sending the same answer again is the same answer there; drop it
 * (`key`) once the answer went through, was held or was refused for good.
 */
export function pairedAnswerRequest({ relayId, item, fields = {}, dismiss = false, ids = new Map(), newId = newPairedAnswerId }) {
  const id = toText(item?.id);
  const action = dismiss ? 'dismiss' : 'answer';
  const answer = dismiss ? {} : (fields && typeof fields === 'object' ? fields : {});
  const key = `${toText(relayId)}\n${id}\n${action}\n${JSON.stringify(answer)}`;
  if (!ids.has(key)) ids.set(key, newId());
  const question = toText(item?.question) || toText(item?.title) || toText(item?.projectName);
  return {
    key,
    url: `/api/inbox/relays/${encodeURIComponent(toText(relayId))}/asks/${encodeURIComponent(id)}/${action}`,
    body: {
      ...answer,
      kind: toText(item?.answerKind) || toText(item?.kind),
      answerId: ids.get(key),
      ...(question ? { card: { question: question.slice(0, 500) } } : {}),
    },
  };
}

/** What the page says once an answer is held for a relay that does not answer now. */
export function pairedHeldText(relay) {
  return t('inbox.paired.heldNotice', 'Held: {relay} does not answer now. Your answer goes when it does; until then you can withdraw it.', { relay: relayName(relay) });
}

function readLostMark(storage) {
  try {
    const ids = JSON.parse(storage?.getItem(LOST_TOLD_KEY) || '[]');
    return Array.isArray(ids) ? ids.map(toText).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function writeLostMark(storage, ids, before) {
  if (ids.join('\n') === before.join('\n')) return;
  try {
    if (ids.length) storage?.setItem(LOST_TOLD_KEY, JSON.stringify(ids));
    else storage?.removeItem(LOST_TOLD_KEY);
  } catch {}
}

// A claim, bounded: `{ told }`, `{ gone: true }`, or null when it failed or
// gave no answer in time (it may still have been taken).
async function boundedClaim(claim, id, timeoutMs) {
  let timer = null;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
  try {
    return await Promise.race([Promise.resolve().then(() => claim(id)), late]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Tells each lost answer once for the person, in the browser that claims it
 * first on the relay (`claim(id)`: `{ told }`, `{ gone: true }` for an id the
 * relay does not keep, null or a throw when it failed). A lost answer the
 * relay says is told (`toldAt`) is not claimed. `storage` holds this
 * browser's mark, shared by its tabs: an id in it was told here before, and
 * is claimed with nothing told; one whose claim failed or gave no answer in
 * `timeoutMs` is told unless the mark has it, and marked (told twice at
 * worst, never not at all). A claim another browser or tab took first, or one
 * for an answer gone or no longer listed, tells nothing. `claiming`: ids whose
 * claim is on its way, passed over. Resolves to what to tell: [{ held, relay }].
 */
export async function tellLostAnswersOnce({ relays, storage, claim, claiming = new Set(), timeoutMs = LOST_TOLD_TIMEOUT_MS }) {
  const lost = [];
  for (const relay of Array.isArray(relays) ? relays : []) {
    for (const held of Array.isArray(relay?.held) ? relay.held : []) {
      if (toText(held?.state) === 'lost' && toText(held?.id)) lost.push({ held, relay, id: toText(held.id) });
    }
  }
  // The mark keeps what is still listed (a lost answer is listed for a day).
  const listed = new Set(lost.map(({ id }) => id));
  const before = readLostMark(storage);
  const kept = before.filter((id) => listed.has(id));
  writeLostMark(storage, kept, before);
  const marked = new Set(kept);
  const claims = lost.filter(({ held, id }) => !held.toldAt && !claiming.has(id));
  if (!claims.length) return [];
  for (const { id } of claims) claiming.add(id);
  try {
    const answers = await Promise.all(claims.map(({ id }) => boundedClaim(claim, id, timeoutMs)));
    // Taken here, or not known to be taken elsewhere.
    const taken = claims.filter((_, at) => !(answers[at]?.told === false || answers[at]?.gone === true));
    // Read again: another tab may have marked one meanwhile.
    const now = readLostMark(storage);
    writeLostMark(storage, [...new Set([...now, ...taken.map(({ id }) => id)])], now);
    return taken.filter(({ id }) => !marked.has(id) && !now.includes(id)).map(({ held, relay }) => ({ held, relay }));
  } finally {
    for (const { id } of claims) claiming.delete(id);
  }
}

/** The line that tells of a lost answer, once. */
export function lostAnswerText(held, relay) {
  const question = toText(held?.card?.question);
  const params = { relay: relayName(relay), reason: lostReasonText(held, relay).replace(/[.!?]+$/, '') };
  return question
    ? t('inbox.paired.lostToldQuestion', 'Your answer to "{question}" did not reach {relay}: {reason}.', { ...params, question: question.slice(0, 120) })
    : t('inbox.paired.lostTold', 'Your answer did not reach {relay}: {reason}.', params);
}
