'use strict';

import { providerDisplayName } from '../public/app/conversation-provider-indicator.mjs';
import { DEFAULT_QUESTION_TIMEOUT_MS } from '../../shared/question-timeout.mjs';
import { REMOTE_RELAY_APPROVAL_VARIANT_LABELS, remoteConversationUrl } from '../../shared/remote-relay-contract.mjs';
import { questionPushOpensApp } from './user-only-card.mjs';
import { SOURCE_LOCALE } from '../public/app/i18n-core.mjs';
import { normalizeUiLocale, tServer } from '../i18n.mjs';

/**
 * Web Push dispatch: decides whether a push should go out at all (suppressed
 * while any device is actively foregrounded), renders the notification per
 * subscription according to that device's content preferences, and prunes
 * subscriptions the push service reports as gone.
 *
 * A push failure must never break a turn: dispatch() swallows everything and
 * reports outcomes through the status-events store instead.
 */

export const PUSH_EVENT_TYPES = Object.freeze(['question', 'turnComplete', 'turnFailed', 'board', 'cliOffline', 'hostSuspend', 'relayRestart', 'newSignIn', 'storageHold']);
// The storage hold's pushes (on hold, resumed) share one tag: the later replaces the earlier.
export const STORAGE_HOLD_PUSH_TAG = 'storage-hold';

// A new browser signed in (agent auth §13.2, 2d): one notification, tag
// NEW_SIGNIN_TAG. The first sign-in in a NEW_SIGNIN_COALESCE_MS window
// alerts; later ones in the window are sent at once too, under the same tag
// and marked `quiet`, so they replace it ("N new browsers signed in")
// instead of ringing again. Nothing waits in memory for the window's end,
// where a restart could lose it.
export const NEW_SIGNIN_TAG = 'oar-new-signin';
export const NEW_SIGNIN_COALESCE_MS = 5 * 60 * 1000;
// What tapping the notification opens, relative to the app's scope.
export const NEW_SIGNIN_OPEN_PATH = '?settings=security';
// A linked browser (via `browser_link`) opens Settings → Browser link.
export const BROWSER_LINKED_OPEN_PATH = '?settings=browser-link';
export const RELAY_PAIRED_OPEN_PATH = '?settings=relays';
const NEW_SIGNIN_VIA_LABELS = Object.freeze({
  token: (l) => tServer(l, 'push.signIn.viaToken', 'the relay token'),
  code: (l) => tServer(l, 'push.signIn.viaCode', 'a sign-in link'),
  terminal: (l) => tServer(l, 'push.signIn.viaTerminal', 'the terminal'),
});

export const VAPID_PUBLIC_KEY_SETTING = 'push_vapid_public_key';
export const VAPID_PRIVATE_KEY_SETTING = 'push_vapid_private_key';

const PREVIEW_MODES = new Set(['none', 'truncated', 'full']);
const DEFAULT_PREVIEW_CHARS = 80;
const MIN_PREVIEW_CHARS = 20;
const MAX_PREVIEW_CHARS = 500;
// Push payloads are capped around 4 KB by the push services; keep the body
// well under that even in "full" mode.
const MAX_FULL_PREVIEW_CHARS = 2000;
const MAX_TITLE_CHARS = 120;
// A subscription that keeps failing for reasons other than 404/410 is dead
// weight; drop it after this many consecutive failures.
const FAILURE_PRUNE_THRESHOLD = 8;
const PUSH_TTL_SECONDS = 12 * 60 * 60;
// A push service that stops answering fails the send after this long (the
// request's socket timeout), so no dispatch waits on it for good.
export const PUSH_SEND_TIMEOUT_MS = 30_000;
// The notice ledger: whether a question's own push reached a device,
// kept as long as a question lives. A push still `pending` after this long
// counts as missed, so a paired relay may push instead. With the send timeout
// above, every send has settled (sent, or failed and so `missed`) well before
// this: a late send of this relay's cannot land after a paired relay pushed.
// The guard is for a dispatch that hangs anywhere else.
const NOTICE_KEEP_MS = DEFAULT_QUESTION_TIMEOUT_MS;
const NOTICE_PENDING_MAX_MS = 2 * 60_000;

// Each title and fixed body in the subscription's language (`l`): the
// device's locale kept in its preferences, else the last active device's,
// else English (the same rule as cards and Telegram).
const EVENT_LABELS = Object.freeze({
  // A question's title names the provider that asks (questionTitle).
  question: { title: (l) => tServer(l, 'push.question.title', 'An agent needs your input'), generic: (l) => tServer(l, 'push.question.generic', 'The agent asked a question.') },
  turnComplete: { title: (l) => tServer(l, 'push.turnComplete.title', 'Turn completed'), generic: (l) => tServer(l, 'push.turnComplete.generic', 'The agent finished its turn.') },
  turnFailed: { title: (l) => tServer(l, 'push.turnFailed.title', 'Turn failed'), generic: (l) => tServer(l, 'push.turnFailed.generic', 'The agent turn failed.') },
  board: { title: (l) => tServer(l, 'push.board.title', 'Plan ready for review'), generic: (l) => tServer(l, 'push.board.generic', 'The agent posted a board for review.') },
  cliOffline: { title: (l) => tServer(l, 'push.cliOffline.title', 'CLI offline'), generic: (l) => tServer(l, 'push.cliOffline.generic', 'The relay lost its connection to the CLI host.') },
  hostSuspend: { title: (l) => tServer(l, 'push.hostSuspend.title', 'Host suspend'), generic: (l) => tServer(l, 'push.hostSuspend.generic', 'The queued host suspend changed state.') },
  relayRestart: { title: (l) => tServer(l, 'push.relayRestart.title', 'Relay restart waiting'), generic: (l) => tServer(l, 'push.relayRestart.generic', 'The queued relay restart has waited its maximum time.') },
  newSignIn: { title: (l) => tServer(l, 'push.newSignIn.title', 'New browser signed in'), generic: (l) => tServer(l, 'push.newSignIn.generic', 'A new browser signed in to this relay.') },
  storageHold: { title: (l) => tServer(l, 'push.storageHold.title', 'Relay on hold'), generic: (l) => tServer(l, 'push.storageHold.generic', 'The relay is on hold: its disk does not take writes.') },
});

// A paired relay's approval by its variant (REMOTE_RELAY_APPROVAL_VARIANT_LABELS).
const REMOTE_VARIANT_LABELS = Object.freeze({
  create_session: (l) => tServer(l, 'serverCommon.approval.newSession', 'New session'),
  loop_guard: (l) => tServer(l, 'serverCommon.approval.loopGuard', 'Loop guard'),
  write: (l) => tServer(l, 'push.variant.write', 'Write'),
  session_settings: (l) => tServer(l, 'serverCommon.approval.sessionSettings', 'Session settings'),
  watch: (l) => tServer(l, 'push.variant.watch', 'Watch'),
  local_sessions: (l) => tServer(l, 'serverCommon.approval.startSessions', 'Start sessions'),
  agent_right: (l) => tServer(l, 'serverCommon.approval.agentRight', 'Agent right'),
  pipeline_grant: (l) => tServer(l, 'push.variant.pipelineGrant', 'Pipeline'),
});

/**
 * A push text in `locale`: a caller's finished English stays as it is; a
 * caller's own text is a function `(locale) => text` (its tServer call),
 * so the extractor finds its key and English where it is written.
 */
export function pushText(value, locale = SOURCE_LOCALE) {
  if (typeof value === 'function') {
    try { return String(value(locale) ?? ''); } catch { return ''; }
  }
  return value === null || value === undefined ? '' : String(value);
}

function eventTitle(type, providerName, { relayName = null, remoteKind = null, locale = SOURCE_LOCALE } = {}) {
  const relay = pushText(relayName, locale).trim();
  if (type === 'question' && relay) {
    return remoteKind === 'approval'
      ? tServer(locale, 'push.remote.approvalTitle', 'Approval waiting on relay "{relay}"', { relay })
      : tServer(locale, 'push.remote.questionTitle', 'A question waits on relay "{relay}"', { relay });
  }
  const name = String(providerName || '').trim();
  if (type === 'question' && name) return tServer(locale, 'push.question.providerTitle', '{name} needs your input', { name });
  return EVENT_LABELS[type].title(locale);
}

// System events carry their own body: no conversation text to preview, and
// the body is the message itself regardless of the preview preference.
const SYSTEM_BODY_TYPES = new Set(['hostSuspend', 'relayRestart', 'newSignIn', 'storageHold']);
// Types whose event names its own title (a count, or on hold / resumed).
const OWN_TITLE_TYPES = new Set(['newSignIn', 'storageHold']);

function clampInt(value, min, max, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(numeric)));
}

/**
 * Normalize a raw (possibly user-supplied) preference object into the
 * canonical shape stored in preferences_json. Unknown fields are dropped,
 * missing fields get safe defaults (enabled, all events on except cliOffline,
 * generic content).
 */
export function normalizePushPreferences(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawEvents = source.events && typeof source.events === 'object' ? source.events : {};
  const rawContent = source.content && typeof source.content === 'object' ? source.content : {};
  const events = {};
  for (const type of PUSH_EVENT_TYPES) {
    const fallback = type !== 'cliOffline';
    events[type] = typeof rawEvents[type] === 'boolean' ? rawEvents[type] : fallback;
  }
  const preview = PREVIEW_MODES.has(rawContent.preview) ? rawContent.preview : 'none';
  // The device's locale (the app sends it): kept only when it is a supported one.
  const locale = normalizeUiLocale(source.locale);
  return {
    ...(locale ? { locale } : {}),
    enabled: source.enabled !== false,
    events,
    content: {
      includeTitle: rawContent.includeTitle === true,
      preview,
      previewChars: clampInt(rawContent.previewChars, MIN_PREVIEW_CHARS, MAX_PREVIEW_CHARS, DEFAULT_PREVIEW_CHARS),
    },
  };
}

/**
 * Render the notification payload for one subscription. Pure so every content
 * preference combination is unit-testable.
 *
 * A card on a paired relay (`relayName`, `remoteKind` 'approval' |
 * 'ask_user') is titled by that relay. Its body follows the preview
 * preference like any question's: an approval shows its `summary` (kind,
 * requesting session, reason: no prompt text, but session titles), and with
 * the preview off only its kind label ("New session · the session waits"),
 * so no title reaches a lock screen against the device's setting. It never
 * carries a question id or choices, so it shows no answer buttons.
 *
 * @param {{ type: string, conversationTitle?: string|null, providerName?: string|null, relayName?: string|((locale: string) => string)|null, remoteKind?: string|null, variant?: string|null, summary?: string|null, body?: string|null, data?: object }} event
 * @param {object} preferences canonical shape from normalizePushPreferences
 * @param {{ locale?: string }} [options] the language when the preferences name none (the last active device's)
 *
 * The titles and fixed bodies are in the subscription's language; the
 * agent's text (a preview) and a conversation's title go as written.
 */
export function renderPushNotification(event, preferences, { locale: fallbackLocale = SOURCE_LOCALE } = {}) {
  const type = PUSH_EVENT_TYPES.includes(event?.type) ? event.type : 'question';
  const prefs = normalizePushPreferences(preferences);
  const locale = prefs.locale || normalizeUiLocale(fallbackLocale) || SOURCE_LOCALE;
  const labels = EVENT_LABELS[type];

  const remote = type === 'question' && pushText(event?.relayName, locale).trim() !== '';
  const baseTitle = eventTitle(type, event?.providerName, { relayName: event?.relayName, remoteKind: event?.remoteKind, locale }).slice(0, MAX_TITLE_CHARS);
  // A new sign-in names how many signed in ("3 new browsers signed in").
  const ownTitle = OWN_TITLE_TYPES.has(type) ? pushText(event?.title, locale).trim() : '';
  let title = ownTitle ? ownTitle.slice(0, MAX_TITLE_CHARS) : baseTitle;
  const conversationTitle = String(event?.conversationTitle || '').trim();
  if (prefs.content.includeTitle && conversationTitle) {
    title = `${baseTitle} — ${conversationTitle}`.slice(0, MAX_TITLE_CHARS);
  }

  let body = labels.generic(locale);
  if (remote && event?.remoteKind === 'approval') {
    const variant = String(event?.variant || '');
    const kindLabel = Object.hasOwn(REMOTE_RELAY_APPROVAL_VARIANT_LABELS, variant) && Object.hasOwn(REMOTE_VARIANT_LABELS, variant) ? REMOTE_VARIANT_LABELS[variant](locale) : '';
    body = kindLabel
      ? tServer(locale, 'push.remote.sessionWaits', '{kind} · the session waits', { kind: kindLabel })
      : tServer(locale, 'push.remote.genericApproval', 'An Allow / Deny card waits there.');
  }
  // A remote approval's preview is its summary, never the card's text.
  const text = (remote && event?.remoteKind === 'approval' ? String(event?.summary || '') : pushText(event?.body, locale)).trim();
  // cliOffline has no conversation text to preview; the generic body is the message.
  if (text && SYSTEM_BODY_TYPES.has(type)) {
    body = text.slice(0, MAX_FULL_PREVIEW_CHARS);
  } else if (text && type !== 'cliOffline') {
    if (prefs.content.preview === 'full') {
      body = text.slice(0, MAX_FULL_PREVIEW_CHARS);
    } else if (prefs.content.preview === 'truncated') {
      const limit = prefs.content.previewChars;
      body = text.length > limit ? `${text.slice(0, limit)}…` : text;
    }
  }

  const data = event?.data && typeof event.data === 'object' ? { ...event.data } : {};
  data.type = type;
  if (remote) {
    delete data.questionId;
    delete data.choices;
    delete data.sdkSessionId;
  }

  // A distinct tag per event so notifications stack instead of replacing each
  // other (decision: one notification per event, no coalescing).
  // A new sign-in is the exception: one tag, so a later one replaces it.
  const tagSeed = String(data.tag || data.questionId || data.boardId || data.messageId || data.conversationId || Date.now());
  return {
    title,
    body,
    tag: type === 'newSignIn' ? NEW_SIGNIN_TAG : (type === 'storageHold' ? `oar-${STORAGE_HOLD_PUSH_TAG}` : `oar-${type}-${tagSeed}`),
    timestamp: Date.now(),
    data,
  };
}

/**
 * Generate VAPID keys into app_settings on first start; subsequent starts
 * reuse the stored pair so subscriptions stay valid across restarts.
 *
 * @param {{ getAppSetting: { get(key: string): any }, upsertAppSetting: { run(key: string, value: string, updatedAt: string): any } }} stmts
 * @param {{ generateVapidKeys: () => { publicKey: string, privateKey: string }, now?: () => string }} options
 */
export function ensurePushVapidKeys(stmts, { generateVapidKeys, now = () => new Date().toISOString() }) {
  const existingPublic = String(stmts.getAppSetting.get(VAPID_PUBLIC_KEY_SETTING)?.value || '').trim();
  const existingPrivate = String(stmts.getAppSetting.get(VAPID_PRIVATE_KEY_SETTING)?.value || '').trim();
  if (existingPublic && existingPrivate) {
    return { publicKey: existingPublic, privateKey: existingPrivate, generated: false };
  }
  const keys = generateVapidKeys();
  const timestamp = now();
  stmts.upsertAppSetting.run(VAPID_PUBLIC_KEY_SETTING, keys.publicKey, timestamp);
  stmts.upsertAppSetting.run(VAPID_PRIVATE_KEY_SETTING, keys.privateKey, timestamp);
  return { publicKey: keys.publicKey, privateKey: keys.privateKey, generated: true };
}

function parseJsonObject(value) {
  if (!value || typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function formatPushDeviceRow(row) {
  if (!row) return null;
  return {
    id: String(row.id || ''),
    deviceId: String(row.device_id || ''),
    label: String(row.device_label || '').trim() || null,
    endpoint: String(row.endpoint || ''),
    preferences: normalizePushPreferences(parseJsonObject(row.preferences_json)),
    userAgent: String(row.user_agent || '').trim() || null,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
    lastSuccessAt: row.last_success_at || null,
    lastError: String(row.last_error || '').trim() || null,
    failureCount: Number(row.failure_count || 0),
  };
}

/**
 * @param {object} options
 * @param {import('better-sqlite3').Database} options.db
 * @param {{ sendNotification: Function }} options.webpush configured web-push module (VAPID details already set)
 * @param {() => boolean} options.hasActiveDevice suppression source; a throw is treated as "unknown" and fails closed
 * @param {(type: string, details?: object) => void} [options.recordStatusEvent]
 * @param {() => string} options.uuid
 * @param {Console} [options.logger]
 */
export function createPushDispatchService({
  db,
  webpush,
  hasActiveDevice,
  recordStatusEvent = () => {},
  uuid,
  logger = console,
  now = () => Date.now(),
  // Origin binding: `(origin_json text) → boolean`, whether a stored origin
  // carries weight. Only such a turn skips the "reply ready" push.
  originCarriesWeight = null,
  // The last active device's locale (app-settings.mjs getUiLocaleLast): the
  // language of a subscription whose device has not told its own.
  uiLocaleLast = () => '',
}) {
  const sql = {
    listAll: db.prepare(`
      SELECT * FROM push_subscriptions
      ORDER BY updated_at DESC
    `),
    getById: db.prepare(`SELECT * FROM push_subscriptions WHERE id = ?`),
    getByEndpoint: db.prepare(`SELECT * FROM push_subscriptions WHERE endpoint = ?`),
    insert: db.prepare(`
      INSERT INTO push_subscriptions (
        id, device_id, device_label, endpoint, keys_json, preferences_json,
        user_agent, created_at, updated_at, last_success_at, last_error, failure_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0)
    `),
    updateSubscription: db.prepare(`
      UPDATE push_subscriptions
      SET device_id = ?, device_label = ?, keys_json = ?, preferences_json = ?, user_agent = ?, updated_at = ?
      WHERE id = ?
    `),
    updateLabel: db.prepare(`UPDATE push_subscriptions SET device_label = ?, updated_at = ? WHERE id = ?`),
    updatePreferences: db.prepare(`UPDATE push_subscriptions SET preferences_json = ?, updated_at = ? WHERE id = ?`),
    listByDeviceId: db.prepare(`SELECT * FROM push_subscriptions WHERE device_id = ?`),
    delete: db.prepare(`DELETE FROM push_subscriptions WHERE id = ?`),
    deleteByDeviceId: db.prepare(`DELETE FROM push_subscriptions WHERE device_id = ?`),
    markSuccess: db.prepare(`
      UPDATE push_subscriptions
      SET last_success_at = ?, last_error = NULL, failure_count = 0
      WHERE id = ?
    `),
    markFailure: db.prepare(`
      UPDATE push_subscriptions
      SET last_error = ?, failure_count = failure_count + 1
      WHERE id = ?
    `),
    getConversationTitle: db.prepare(`SELECT title FROM conversations WHERE id = ?`),
  };

  // Preferences saved without a locale (the app's push settings send what
  // their controls show) keep the one the device told before.
  function withKeptLocale(preferences, row) {
    const next = normalizePushPreferences(preferences);
    if (next.locale || !row) return next;
    const kept = normalizePushPreferences(parseJsonObject(row.preferences_json)).locale;
    return kept ? { locale: kept, ...next } : next;
  }

  /**
   * The device's locale (POST /api/settings/ui-locale with its deviceId):
   * every subscription of that device takes it. Returns how many changed.
   */
  function setDeviceLocale(deviceId, locale) {
    const id = String(deviceId || '').trim();
    const normalized = normalizeUiLocale(locale);
    if (!id || !normalized) return 0;
    let changed = 0;
    for (const row of sql.listByDeviceId.all(id)) {
      const current = normalizePushPreferences(parseJsonObject(row.preferences_json));
      if (current.locale === normalized) continue;
      sql.updatePreferences.run(JSON.stringify({ ...current, locale: normalized }), new Date().toISOString(), row.id);
      changed += 1;
    }
    return changed;
  }

  function fallbackLocale() {
    try { return normalizeUiLocale(uiLocaleLast()) || SOURCE_LOCALE; } catch { return SOURCE_LOCALE; }
  }

  function listDevices() {
    return sql.listAll.all().map(formatPushDeviceRow).filter(Boolean);
  }

  function getDevice(id) {
    return formatPushDeviceRow(sql.getById.get(String(id || '')));
  }

  /**
   * Register or refresh a device's subscription. Upserts on the unique
   * endpoint so a browser that re-subscribes updates in place.
   */
  function upsertSubscription({ deviceId, label, endpoint, keys, preferences, userAgent }) {
    const normalizedEndpoint = String(endpoint || '').trim();
    const normalizedDeviceId = String(deviceId || '').trim();
    if (!normalizedEndpoint || !normalizedDeviceId || !keys || typeof keys !== 'object') {
      return { ok: false, error: 'Missing endpoint, deviceId, or keys' }; // i18n-ignore: an API error; the app shows it by code (SRV-ERRORS-UI)
    }
    const now = new Date().toISOString();
    const normalizedLabel = String(label || '').trim().slice(0, 80) || null;
    const normalizedUserAgent = String(userAgent || '').trim().slice(0, 200) || null;
    const existingRow = sql.getByEndpoint.get(normalizedEndpoint);
    const preferencesJson = JSON.stringify(withKeptLocale(preferences, existingRow));
    const keysJson = JSON.stringify({
      p256dh: String(keys.p256dh || ''),
      auth: String(keys.auth || ''),
    });
    const existing = existingRow;
    if (existing) {
      sql.updateSubscription.run(
        normalizedDeviceId,
        normalizedLabel ?? existing.device_label,
        keysJson,
        preferencesJson,
        normalizedUserAgent ?? existing.user_agent,
        now,
        existing.id,
      );
      return { ok: true, device: getDevice(existing.id) };
    }
    const id = uuid();
    sql.insert.run(
      id,
      normalizedDeviceId,
      normalizedLabel,
      normalizedEndpoint,
      keysJson,
      preferencesJson,
      normalizedUserAgent,
      now,
      now,
    );
    return { ok: true, device: getDevice(id) };
  }

  function updateDevice(id, { label, preferences } = {}) {
    const row = sql.getById.get(String(id || ''));
    if (!row) return { ok: false, error: 'Not found' }; // i18n-ignore: an API error; the app shows it by code (SRV-ERRORS-UI)
    const now = new Date().toISOString();
    if (label !== undefined) {
      sql.updateLabel.run(String(label || '').trim().slice(0, 80) || null, now, row.id);
    }
    if (preferences !== undefined) {
      sql.updatePreferences.run(JSON.stringify(withKeptLocale(preferences, row)), now, row.id);
    }
    return { ok: true, device: getDevice(row.id) };
  }

  function deleteDevice(id) {
    const result = sql.delete.run(String(id || ''));
    return { ok: result.changes > 0 };
  }

  /** Removes every subscription of one device (a signed-out browser); returns how many. */
  function deleteDevicesForDevice(deviceId) {
    const normalized = String(deviceId || '').trim();
    if (!normalized) return 0;
    return sql.deleteByDeviceId.run(normalized).changes;
  }

  function conversationTitle(conversationId) {
    const id = String(conversationId || '').trim();
    if (!id) return null;
    try {
      return String(sql.getConversationTitle.get(id)?.title || '').trim() || null;
    } catch {
      return null;
    }
  }

  function safeRecordStatusEvent(type, details) {
    try {
      recordStatusEvent(type, details);
    } catch {}
  }

  // A turn another relay's agent started (its user message carries `origin`)
  // pushes no "reply ready" or "failed": that agent is the one waiting for the
  // reply and reports back to the user itself. Question pushes
  // are unchanged. Prepared lazily: a schema without the column (before
  // migration 0005) simply means "not an agent's turn".
  let messageOriginStatement = null;
  function turnStartedByRemoteAgent(sourceMessageId) {
    const id = String(sourceMessageId || '').trim();
    if (!id) return false;
    try {
      messageOriginStatement ??= db.prepare(`SELECT origin_json FROM messages WHERE id = ?`);
      const json = String(messageOriginStatement.get(id)?.origin_json || '').trim();
      if (!json) return false;
      // An unverified origin is pushed like the owner's own message.
      return typeof originCarriesWeight === 'function' ? originCarriesWeight(json) === true : true;
    } catch {
      return false;
    }
  }

  // A turn that answers relay events (its message is the relay's event row,
  // kind 'relay-event') pushes no "reply ready" or "failed" either: the
  // watcher answers events many times an hour and pushes by itself when one
  // matters. Question pushes are unchanged.
  let messageKindStatement = null;
  function turnAnswersRelayEvents(sourceMessageId) {
    const id = String(sourceMessageId || '').trim();
    if (!id) return false;
    try {
      messageKindStatement ??= db.prepare(`SELECT kind FROM messages WHERE id = ?`);
      return String(messageKindStatement.get(id)?.kind || '').trim() === 'relay-event';
    } catch {
      return false;
    }
  }

  // The provider of a question's conversation, for the push title. Prepared
  // lazily: a schema without runtime sessions just means "not known".
  let providerTypeStatement = null;
  function conversationProviderName(conversationId) {
    const id = String(conversationId || '').trim();
    if (!id) return null;
    try {
      providerTypeStatement ??= db.prepare(`SELECT provider_type FROM runtime_sessions WHERE conversation_id = ?`);
      // Named as the question card's head names it; unknown stays neutral.
      return providerDisplayName(providerTypeStatement.get(id)?.provider_type) || null;
    } catch {
      return null;
    }
  }

  async function sendToSubscription(row, event) {
    const preferences = normalizePushPreferences(parseJsonObject(row.preferences_json));
    const payload = renderPushNotification(event, preferences, { locale: fallbackLocale() });
    const keys = parseJsonObject(row.keys_json) || {};
    try {
      await webpush.sendNotification(
        { endpoint: row.endpoint, keys },
        JSON.stringify(payload),
        { TTL: PUSH_TTL_SECONDS, urgency: 'high', timeout: PUSH_SEND_TIMEOUT_MS },
      );
      sql.markSuccess.run(new Date().toISOString(), row.id);
      return { sent: true };
    } catch (error) {
      const statusCode = Number(error?.statusCode || 0);
      if (statusCode === 404 || statusCode === 410) {
        // The push service says this subscription no longer exists; drop it.
        sql.delete.run(row.id);
        safeRecordStatusEvent('push-subscription-pruned', {
          deviceId: row.device_id,
          label: row.device_label || undefined,
          statusCode,
        });
        return { sent: false, pruned: true };
      }
      const message = String(error?.message || error || 'unknown').slice(0, 200);
      sql.markFailure.run(message, row.id);
      const failureCount = Number(sql.getById.get(row.id)?.failure_count || 0);
      if (failureCount >= FAILURE_PRUNE_THRESHOLD) {
        sql.delete.run(row.id);
        safeRecordStatusEvent('push-subscription-pruned', {
          deviceId: row.device_id,
          label: row.device_label || undefined,
          failureCount,
        });
      }
      return { sent: false, error: message, statusCode: statusCode || undefined };
    }
  }

  // The subscriptions an event goes to: enabled, its toggle on, and through
  // `includeRow` when given.
  function recipientRows(type, includeRow = null) {
    return sql.listAll.all().filter((row) => {
      const preferences = normalizePushPreferences(parseJsonObject(row.preferences_json));
      if (!preferences.enabled || preferences.events[type] !== true) return false;
      if (typeof includeRow !== 'function') return true;
      try { return includeRow(row) === true; } catch { return false; }
    });
  }

  /**
   * Fire-and-forget push for one event. Never throws; suppression failures
   * fail closed (no push when the active-device state is unknown).
   */
  //
  // `bypassActiveSuppression`: send even while a device is in the
  // foreground (a new sign-in: the new browser itself is the active one).
  // `includeRow(row)`: a further filter on the subscription rows. The rows
  // are read and every send is started before the first await, so a push
  // dispatched before a request answers is on its way whatever comes next
  // (a sign-out deleting push rows included).
  async function dispatch({ type, conversationId = null, body = null, title = null, data = {}, providerName = null, relayName = null, remoteKind = null, variant = null, summary = null, conversationTitle: titleOf = null, bypassActiveSuppression = false, includeRow = null }) {
    try {
      if (!PUSH_EVENT_TYPES.includes(type)) return { outcome: 'invalid-type' };

      if (!bypassActiveSuppression) {
        let active = true; // fail closed: unknown state suppresses
        try {
          active = hasActiveDevice() === true;
        } catch {
          active = true;
        }
        if (active) {
          safeRecordStatusEvent('push-suppressed', { eventType: type, conversationId: conversationId || undefined });
          return { outcome: 'suppressed' };
        }
      }

      const rows = recipientRows(type, includeRow);
      if (!rows.length) {
        return { outcome: 'no-subscribers' };
      }

      const event = {
        type,
        title,
        conversationTitle: titleOf || conversationTitle(conversationId),
        providerName,
        relayName,
        remoteKind,
        variant,
        summary,
        body,
        data: { ...data, conversationId: conversationId || undefined },
      };
      const results = await Promise.all(rows.map((row) => sendToSubscription(row, event)));
      const sent = results.filter((result) => result.sent).length;
      const failed = results.length - sent;
      safeRecordStatusEvent('push-dispatched', {
        eventType: type,
        conversationId: conversationId || undefined,
        sent,
        failed: failed || undefined,
      });
      return { outcome: 'dispatched', sent, failed };
    } catch (error) {
      // Never let a push failure surface into the calling turn.
      try {
        logger.warn(`[push] dispatch failed: ${error?.message || error}`);
      } catch {}
      return { outcome: 'error' };
    }
  }

  /** True when some device takes question pushes: enabled, with its "questions" toggle on. */
  function hasQuestionSubscribers() {
    try {
      return sql.listAll.all().some((row) => {
        const preferences = normalizePushPreferences(parseJsonObject(row.preferences_json));
        return preferences.enabled && preferences.events.question === true;
      });
    } catch {
      return false;
    }
  }

  // question id → { state: 'pending' | 'reached' | 'missed', at }. In memory:
  // after a restart a question has no entry, and a paired relay may push it.
  const notices = new Map();

  function pruneNotices() {
    const cutoff = now() - NOTICE_KEEP_MS;
    for (const [id, entry] of notices) {
      if (entry.at < cutoff) notices.delete(id);
    }
  }

  function noteNotice(id, state) {
    pruneNotices();
    notices.set(id, { state, at: now() });
  }

  /**
   * Whether this relay's own push of a question reached a device:
   * `reached` (sent to one, or a device is active here), `missed`, `pending`
   * while it is not settled, or null when this relay never pushed it (a card
   * from before a restart). Read by a paired relay's Inbox (`?push=1`).
   */
  function questionNotice(questionId) {
    const id = String(questionId || '').trim();
    const entry = id ? notices.get(id) : null;
    if (!entry || entry.at < now() - NOTICE_KEEP_MS) return null;
    if (entry.state === 'pending' && now() - entry.at > NOTICE_PENDING_MAX_MS) return 'missed';
    return entry.state;
  }

  // Semantic wrappers so each io.emit call site stays a single line and the
  // payload construction lives in one place.
  function notifyQuestion(question) {
    // Short choices become notification action buttons. Long ones are skipped
    // rather than truncated: the button text is also the answer that gets
    // POSTed back, and a truncated answer would be wrong.
    // An approval, a Safety check or a tool permission opens the app: no
    // buttons, and no session to answer with.
    const opensApp = questionPushOpensApp(question);
    const choices = (opensApp ? [] : Array.isArray(question?.choices) ? question.choices : [])
      .map((choice) => String(choice || '').trim())
      .filter((choice) => choice && choice.length <= 120)
      .slice(0, 3);
    const id = String(question?.id || '').trim();
    if (id) noteNotice(id, 'pending');
    // A loop guard card pushes even while a device is active: agents wait on
    // it, and an open tab on another session does not mean it was seen.
    let context = question?.context;
    if (!context || typeof context !== 'object') {
      try { context = JSON.parse(String(question?.request || ''))?.context; } catch { context = null; }
    }
    const pushed = dispatch({
      type: 'question',
      conversationId: question?.conversationId || null,
      bypassActiveSuppression: context?.variant === 'loop_guard',
      providerName: conversationProviderName(question?.conversationId),
      body: question?.prompt || null,
      data: {
        questionId: question?.id || undefined,
        choices: choices.length ? choices : undefined,
        // A choice button's answer names the card's session, as the card in
        // the app does: the answer route checks it against the card's own.
        sdkSessionId: opensApp ? undefined : String(question?.sdkSessionId || '').trim() || undefined,
      },
    });
    if (!id) return pushed;
    return pushed.then((result) => {
      const reached = result?.outcome === 'suppressed' || (result?.outcome === 'dispatched' && Number(result.sent) > 0);
      noteNotice(id, reached ? 'reached' : 'missed');
      return result;
    });
  }

  /**
   * A new card of relay_tool `ask` here (relay-ask-service.mjs), every one
   * with its urgency: only urgency "now" is pushed, as a question, with the
   * same payload (`urgency` is not part of it). The others resolve
   * `not-urgent`; the bots may still take them (telegram-bot-outbound.mjs).
   */
  function notifyAsk(ask) {
    if (!ask || typeof ask !== 'object' || ask.urgency !== 'now') return Promise.resolve({ outcome: 'not-urgent' });
    const question = { ...ask };
    delete question.urgency;
    return notifyQuestion(question);
  }

  /**
   * A card a turn on a paired relay waits on, which this relay claimed
   * (remote-inbox-watch-service.mjs): the "questions" toggle and the
   * active-device suppression apply as to this relay's own. The tap opens
   * its session there; no question id, no choices: it is answered there.
   */
  function notifyRemoteCard({ relay, item } = {}) {
    const relayId = String(relay?.id || '').trim();
    const id = String(item?.id || '').trim();
    const approval = item?.kind === 'approval';
    const url = remoteConversationUrl(relay?.url, item?.session?.id);
    return dispatch({
      type: 'question',
      relayName: String(relay?.name || '').trim() || relayId || ((l) => tServer(l, 'push.remote.anotherRelay', 'another relay')),
      remoteKind: approval ? 'approval' : 'ask_user',
      variant: approval ? String(item?.variant || '').trim() || null : null,
      summary: approval ? String(item?.summary || '').trim() || null : null,
      // An ask_user card's question, which paired relays already get, goes through the preview preference.
      body: approval ? null : String(item?.question || '').trim() || null,
      conversationTitle: String(item?.session?.title || '').trim() || null,
      data: {
        url: /^https?:\/\//i.test(url) ? url : undefined,
        remoteRelayId: relayId || undefined,
        tag: `remote-${relayId}-${id}`,
      },
    });
  }

  // `messageId` is the reply; `sourceMessageId` the user message that started
  // the turn.
  function notifyTurnComplete({ conversationId, messageId, sourceMessageId, text } = {}) {
    if (turnStartedByRemoteAgent(sourceMessageId)) return Promise.resolve({ outcome: 'remote-agent' });
    if (turnAnswersRelayEvents(sourceMessageId)) return Promise.resolve({ outcome: 'relay-event' });
    return dispatch({
      type: 'turnComplete',
      conversationId: conversationId || null,
      body: text || null,
      data: { messageId: messageId || undefined },
    });
  }

  function notifyTurnFailed({ conversationId, messageId, sourceMessageId, text } = {}) {
    if (turnStartedByRemoteAgent(sourceMessageId)) return Promise.resolve({ outcome: 'remote-agent' });
    if (turnAnswersRelayEvents(sourceMessageId)) return Promise.resolve({ outcome: 'relay-event' });
    return dispatch({
      type: 'turnFailed',
      conversationId: conversationId || null,
      body: text || null,
      data: { messageId: messageId || undefined },
    });
  }

  function notifyBoard(board) {
    return dispatch({
      type: 'board',
      conversationId: board?.conversationId || null,
      body: board?.title || board?.body || null,
      data: { boardId: board?.id || undefined },
    });
  }

  function notifyCliOffline() {
    return dispatch({ type: 'cliOffline' });
  }

  function notifyHostSuspend({ body = null } = {}) {
    return dispatch({ type: 'hostSuspend', body: body || null, data: { hostSuspendAt: Date.now() } });
  }

  // The queued restart's maximum wait ran out: it asks, it does not restart.
  function notifyRelayRestart({ body = null } = {}) {
    return dispatch({ type: 'relayRestart', body: body || null, data: { relayRestartAt: Date.now() } });
  }

  // The storage hold was entered or left (storage-hold-signals.mjs, which
  // keeps the 15-minute cap). The sends need no write here: their outcome
  // rows are tried and may fail while the disk is full. Past the active-device
  // suppression, both states: the pair shares one tag, so a suppressed
  // "resumed" would leave a stale "on hold" on the phone, and a suppressed
  // "on hold" would still start the cap the signals keep.
  function notifyStorageHold({ state = 'entered', title = null, body = null } = {}) {
    return dispatch({ type: 'storageHold', title: title || null, body: body || null, data: { state: state === 'resumed' ? 'resumed' : 'entered', storageHoldAt: Date.now() }, bypassActiveSuppression: true });
  }

  // The coalescing window of new sign-in pushes: { startedAt, count }.
  let signInWindow = null;

  /**
   * A new browser session signed in (signin-notice-service.mjs). Pushed past
   * the active-device suppression, only to devices that hold a live
   * session other than the new one (`isLiveDevice(deviceId)`, which must
   * leave the new session out). Coalesced per NEW_SIGNIN_COALESCE_MS, see
   * NEW_SIGNIN_TAG. The sends are started before this returns.
   *
   * Payload `data` for the service worker: `type: 'newSignIn'`, `noticeId`
   * (`signin-…`), `count` (sign-ins in the window), `quiet` (a replacement
   * that should not alert again), `open` (NEW_SIGNIN_OPEN_PATH) and, for a
   * single sign-in only, `signOutSessionId` (the "Sign it out" action:
   * DELETE /api/auth/sessions/:id with the browser's cookie).
   */
  function notifyNewSignIn({ noticeId = '', sessionId = '', label = '', address = '', via = 'token', isLiveDevice = null } = {}) {
    // The new browser names its own device id, so that id is never trusted
    // here: a row is skipped only when its device holds no live session
    // other than the new one (the caller's `isLiveDevice` leaves the new
    // session out). A browser that claims another device's id still lets
    // that device hear of it.
    const includeRow = (row) => {
      const device = String(row.device_id || '').trim();
      if (typeof isLiveDevice !== 'function') return true;
      return isLiveDevice(device) === true;
    };
    // Only a push that goes somewhere opens or extends the window: a
    // sign-in no device hears of (the first browser, say) must not turn the
    // next one into a quiet replacement.
    let count = 1;
    let reaches = true;
    try { reaches = recipientRows('newSignIn', includeRow).length > 0; } catch { reaches = true; }
    if (reaches) {
      const at = now();
      if (signInWindow && at - signInWindow.startedAt < NEW_SIGNIN_COALESCE_MS) {
        signInWindow.count += 1;
      } else {
        signInWindow = { startedAt: at, count: 1 };
      }
      count = signInWindow.count;
    }
    // Rendered per subscription, in its language (pushText). The label and
    // address are the browser's own.
    const who = (l) => [String(label || '').trim() || tServer(l, 'push.signIn.aBrowser', 'A browser'), String(address || '').trim()].filter(Boolean).reduce((a, b) => tServer(l, 'common.sep.list', '{a}, {b}', { a, b }));
    if (via === 'browser_link') {
      return dispatch({
        type: 'newSignIn',
        title: (l) => tServer(l, 'push.browserLinked.title', 'Browser linked'),
        body: (l) => tServer(l, 'push.browserLinked.body', '{who} was linked to this relay. Not you? Revoke it in Settings → Browser link.', { who: who(l) }),
        bypassActiveSuppression: true,
        includeRow,
        data: { noticeId: String(noticeId || '') || undefined, count: 1, quiet: count > 1, open: BROWSER_LINKED_OPEN_PATH },
      });
    }
    const viaLabel = NEW_SIGNIN_VIA_LABELS[via] || NEW_SIGNIN_VIA_LABELS.token;
    const body = count === 1
      ? (l) => tServer(l, 'push.signIn.one', '{who}, via {via}. Not you? Sign it out.', { who: who(l), via: viaLabel(l) })
      : (l) => tServer(l, 'push.signIn.many', '{count} new browsers signed in within 5 minutes. Latest: {who}, via {via}.', { count, who: who(l), via: viaLabel(l) });
    return dispatch({
      type: 'newSignIn',
      title: count === 1
        ? (l) => tServer(l, 'push.newSignIn.title', 'New browser signed in')
        : (l) => tServer(l, 'push.signIn.manyTitle', '{count} new browsers signed in', { count }),
      body,
      bypassActiveSuppression: true,
      includeRow,
      data: {
        noticeId: String(noticeId || '') || undefined,
        count,
        quiet: count > 1,
        open: NEW_SIGNIN_OPEN_PATH,
        signOutSessionId: count === 1 ? (String(sessionId || '') || undefined) : undefined,
      },
    });
  }

  /**
   * A relay paired via a pairing code from the terminal (`oar url --pair`),
   * at read access: the sign-in notices' devices hear of it, as of a new
   * sign-in. `name` is the one the other relay gave itself.
   */
  function notifyRelayPaired({ name = '' } = {}) {
    const shown = String(name || '').trim() || 'OAR';
    return dispatch({
      type: 'newSignIn',
      title: (l) => tServer(l, 'push.relayPaired.title', 'Relay paired'),
      body: (l) => tServer(l, 'push.relayPaired.bodyRead', '{name} was paired via a pairing code from the terminal, with read access; raise it in Settings → Relays. Not you? Remove it there.', { name: shown }),
      bypassActiveSuppression: true,
      data: { count: 1, quiet: false, open: RELAY_PAIRED_OPEN_PATH },
    });
  }

  return {
    notifyNewSignIn,
    notifyRelayPaired,
    notifyHostSuspend,
    notifyRelayRestart,
    notifyStorageHold,
    listDevices,
    getDevice,
    upsertSubscription,
    updateDevice,
    setDeviceLocale,
    deleteDevice,
    deleteDevicesForDevice,
    dispatch,
    notifyQuestion,
    notifyAsk,
    questionNotice,
    hasQuestionSubscribers,
    notifyRemoteCard,
    notifyTurnComplete,
    notifyTurnFailed,
    notifyBoard,
    notifyCliOffline,
  };
}
