import { isRelayApiUrl, sessionProofHeaders } from './session-proof.mjs';
import { resolveNearBottomThresholdPx } from './transcript-viewport-anchor.mjs';
import { normalizeReadingAnchor } from './transcript-reading-anchor.mjs';
import { recordCliLifecycleEvent, recordRelayLifecycleEvent } from './status-store.mjs';
import { resolveRelayDotState } from './relay-dot-state.mjs';
import { readRepoBrowserPreferences } from './repo-browser-preferences.mjs';
import { isChatInteractionHeld } from './selection-guard.mjs';
import { nextSubagentStatus } from './subagent-fold.mjs';
import { useMathMarkdown } from './markdown-math.mjs';
import { useStrictStrikethrough } from './markdown-strikethrough.mjs';
import { parseGroupFoldChoices, pruneGroupFoldChoices } from './conversation-group-state.mjs';
import { isPhoneLandscapeLayout, shouldCollapseListAfterPick, syncPhoneLandscapeAttribute } from './phone-landscape.mjs';
import { FONT_SCALE_CHANGE_EVENT, getUiScale } from './font-scaling.js';
import { providerSessionLabel, resolveConversationProviderType } from './conversation-provider-indicator.mjs';
import { appBaseFromPathname } from './app-base.mjs';
import { activeLocale, fmtDate as formatDate, fmtNumber, sourceFormats, t, tp } from './i18n-core.mjs';

function resolveAppBase() {
  const configuredBase = typeof window.__COPILOT_APP_CONFIG?.basePath === 'string'
    ? window.__COPILOT_APP_CONFIG.basePath.trim()
    : '';
  if (configuredBase && configuredBase !== '/') {
    return configuredBase.startsWith('/') ? configuredBase.replace(/\/+$/, '') : `/${configuredBase.replace(/\/+$/, '')}`;
  }
  return appBaseFromPathname(window.location.pathname);
}

export const BASE = resolveAppBase();
function extractSharedTokenFromPathname(pathname) {
  const path = String(pathname || '/');
  const match = path.match(/\/shared\/([^/?#]+)\/?$/i);
  if (!match) return '';
  return String(match[1] || '').trim().toLowerCase();
}

function resolveSharedConversationToken() {
  const configured = String(window.__COPILOT_APP_CONFIG?.sharedToken || '').trim().toLowerCase();
  if (configured) return configured;
  return extractSharedTokenFromPathname(window.location.pathname);
}
// "Preview as shared": the owner reads a conversation as a share link would
// serve it (marked redactions), through the owner-only preview routes. It is a
// shared view in every other respect.
function resolveSharePreviewConversationId() {
  const configured = String(window.__COPILOT_APP_CONFIG?.sharePreviewConversationId || '').trim();
  if (configured) return configured;
  const match = String(window.location.pathname || '/').match(/\/share-preview\/([^/?#]+)\/?$/i);
  if (!match) return '';
  try {
    return decodeURIComponent(String(match[1] || '')).trim();
  } catch {
    return '';
  }
}
export const SHARE_PREVIEW_CONVERSATION_ID = resolveSharePreviewConversationId();
export const IS_SHARE_PREVIEW = !!SHARE_PREVIEW_CONVERSATION_ID;
export const SHARED_CONVERSATION_TOKEN = IS_SHARE_PREVIEW ? '' : resolveSharedConversationToken();
export const IS_SHARED_VIEW = !!SHARED_CONVERSATION_TOKEN || IS_SHARE_PREVIEW;
export let TOKEN = '';
export let socket = null;
export let currentConvId = null;
let clientIdStorageValue = '';
try {
  clientIdStorageValue = sessionStorage.getItem('copilot_client_id') || '';
} catch {
  clientIdStorageValue = '';
}
export let CLIENT_ID = clientIdStorageValue;
if (!CLIENT_ID) {
  CLIENT_ID = generateId();
  try {
    sessionStorage.setItem('copilot_client_id', CLIENT_ID);
  } catch {}
}

// Durable device identity for push subscriptions and visibility heartbeats.
// Unlike CLIENT_ID (per-tab, sessionStorage) this survives restarts so a
// device keeps its identity across subscription churn.
let deviceIdStorageValue = '';
try {
  deviceIdStorageValue = localStorage.getItem('copilot_device_id') || '';
} catch {
  deviceIdStorageValue = '';
}
export let DEVICE_ID = deviceIdStorageValue;
if (!DEVICE_ID) {
  DEVICE_ID = generateId();
  try {
    localStorage.setItem('copilot_device_id', DEVICE_ID);
  } catch {}
}

export const seenMessageIds = new Set();
export const pendingUserMessageIds = new Set();
export const pendingUserMessageEntries = new Map();
export let cliOnline = false;
export let relayOnline = false;
// Latest cloudflared tunnel status, from /api/status on load and the
// cloudflared_tunnel_status socket event thereafter. Null until first reported.
export let cloudflaredTunnelState = null;
// Latest self-update payload, from /api/status on load and the update_state
// socket event thereafter. Null until first reported.
export let updateState = null;
export let activeRuntimeSessionCount = 0;
export let runtimeSessionBindingCount = 0;
export let conversations = {};
// Session groups by id, as the list payload describes them (`groups`):
// name, display name, head and member counts. Merged with every page.
export const conversationGroups = {};
export let selectedAttachments = [];
export let imageEditTarget = null;
export const RELAY_QUESTION_POLL_MS = 3000;
export const MAX_UPLOAD_ATTACHMENTS = 6;
export const FILE_PREVIEW_MAX_BYTES = 512 * 1024;
export const REPO_IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp', 'avif']);
export const WORKSPACE_FILE_EXTENSIONS = new Set([
  'md', 'txt', 'json', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'css', 'html', 'xml', 'yml', 'yaml',
  'toml', 'ini', 'csv', 'sql', 'ps1', 'sh', 'bat', 'go', 'py', 'java', 'rb', 'php', 'c', 'h', 'cpp',
  'hpp', 'rs', 'lock', 'log', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'pdf',
]);
export let serverPlatform = '';
export let workspaceRootName = '';
export let workspaceRootPath = '';
export let defaultSessionWorkspaceRootPath = '';
export let defaultSessionWorkspaceRootWarning = '';
export let workspaceRootEntrySet = new Set([
  '.github',
  'server',
  'tests',
  'readme.md',
  'package.json',
  'package-lock.json',
]);
export let recentWorkspaceRoots = [];
export let relayQuestions = new Map();
export let relayBoards = new Map();
export let relayActivities = new Map();
export let relayThoughts = new Map();
export let conversationWatcherCounts = new Map();
export let sessionWorkerStates = new Map();
export let subagentRuns = new Map();
export const subagentCancelInFlight = new Set();
export let thinkingMessageId = null;
export let relayQuestionPollTimer = null;
export let relayQuestionRenderHash = '';
export let relayQuestionDrafts = new Map();
export let selectedAttachmentsState = selectedAttachments;
export let filePreviewState = {
  path: '',
  source: 'workspace',
  mode: 'preview',
  allowHtml: true,
  loading: false,
  error: '',
  payload: null,
  viewerOptions: {
    startSeconds: 0,
    preload: 'metadata',
    autoplay: false,
  },
  // The files the viewer can step through (see viewer-gallery.mjs), or null.
  gallery: null,
};
// Toolbar filters are sticky per browser (all default off); the toggles in
// attachments-view.js are the only writers.
const repoBrowserPreferences = readRepoBrowserPreferences();
export let repoBrowserState = {
  open: false,
  loading: false,
  activeRoot: 'workspace',
  workspaceIncludeHidden: repoBrowserPreferences.workspaceIncludeHidden,
  workspaceIncludeHeavy: repoBrowserPreferences.workspaceIncludeHeavy,
  drivesIncludeHidden: repoBrowserPreferences.drivesIncludeHidden,
  viewMode: 'list',
  rootName: 'repo',
  sessionRootPath: '',
  sessionRootName: 'Session',
  tree: null,
  nodeMap: new Map(),
  expandedPaths: new Set(),
  collapsedPaths: new Set(),
  currentPath: '',
  truncated: false,
  nodeCount: 0,
  maxNodes: 0,
  loadingPath: '',
  error: '',
};
export let contextIndicatorMode = 'bar';
export let compactInFlight = false;
export let deferredInstallPrompt = null;
export let viewportBaseHeight = window.innerHeight || document.documentElement.clientHeight || 0;
export let historyRefreshInFlight = false;
const SIDEBAR_WIDTH_PERCENT_MIN = 10;
const SIDEBAR_WIDTH_PERCENT_MAX = 50;
const SIDEBAR_WIDTH_PERCENT_FALLBACK = 24;
const SIDEBAR_WIDTH_PORTRAIT_STORAGE_KEY = 'copilot_sidebar_width_pct_portrait';
const SIDEBAR_WIDTH_LANDSCAPE_STORAGE_KEY = 'copilot_sidebar_width_pct_landscape';
// The edge (W or S) a drag last caught the list on, beside each width.
const SIDEBAR_EDGE_PORTRAIT_STORAGE_KEY = 'copilot_sidebar_width_edge_portrait';
const SIDEBAR_EDGE_LANDSCAPE_STORAGE_KEY = 'copilot_sidebar_width_edge_landscape';
const SIDEBAR_COLLAPSED_DESKTOP_STORAGE_KEY = 'copilot_sidebar_collapsed_desktop';
// The user's fold choices for session groups in the sidebar: { [groupId]: 'open' | 'folded' }.
const CONVERSATION_GROUP_FOLDS_STORAGE_KEY = 'copilot_conv_group_folds';
let sidebarWidthPercent = SIDEBAR_WIDTH_PERCENT_FALLBACK;
const CONVERSATION_SCROLL_STORAGE_PREFIX = 'copilot_message_scroll_';

if (globalThis.marked && typeof globalThis.marked.setOptions === 'function') {
  globalThis.marked.setOptions({ breaks: true });
  useStrictStrikethrough(globalThis.marked);
  useMathMarkdown(globalThis.marked);
} else {
  console.warn('[store] marked unavailable; markdown rendering will use plain-text fallback.');
}

export function generateId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

// Views that show one conversation's data and must go when another is
// opened (or none); called after every change of currentConvId.
const currentConvListeners = new Set();

/** `listener(id, previousId)` after the open conversation changed; returns the unsubscribe. */
export function onCurrentConvChange(listener) {
  if (typeof listener !== 'function') return () => {};
  currentConvListeners.add(listener);
  return () => currentConvListeners.delete(listener);
}

export function setCurrentConv(id) {
  const previous = currentConvId;
  currentConvId = id;
  if (id) localStorage.setItem('copilot_last_conv', id);
  else localStorage.removeItem('copilot_last_conv');
  updateCompactButton();
  if (previous === id) return;
  for (const listener of [...currentConvListeners]) {
    try { listener(id, previous); } catch {}
  }
}

// The views that take the transcript's place (main-views.js), each by its
// `<name>-view-active` class on <body>.
export const TRANSCRIPT_VIEWS = Object.freeze(['inbox', 'media', 'status', 'projects', 'pipelines']);
// Their roots in #messages (`.<name>-view`): one left there after its view
// closed is cleared by the next renderMessages, even an unchanged one.
export const TRANSCRIPT_VIEW_ROOTS = TRANSCRIPT_VIEWS.map((name) => `.${name}-view`).join(', ');

/**
 * True while one of them is up with no conversation open. A refresh of the
 * transcript (socket reconnect, the app back in front) leaves it alone then.
 */
export function transcriptViewHoldsPlace() {
  if (String(currentConvId || '').trim() || typeof document === 'undefined') return false;
  return TRANSCRIPT_VIEWS.some((name) => document.body?.classList.contains(`${name}-view-active`));
}

/**
 * Forgets the kept empty groups before the list's first page names the ones
 * still kept (one the owner dissolved meanwhile is not named again).
 */
export function forgetKeptEmptyConversationGroups() {
  for (const [id, group] of Object.entries(conversationGroups)) {
    if (group?.keptEmptyAt) delete conversationGroups[id];
  }
}

/** Merges a list payload's `groups` (by id) into the known session groups. */
export function mergeConversationGroups(groups) {
  if (!groups || typeof groups !== 'object') return;
  for (const [groupId, group] of Object.entries(groups)) {
    const id = String(groupId || '').trim();
    if (!id || !group || typeof group !== 'object') continue;
    conversationGroups[id] = { ...(conversationGroups[id] || {}), ...group, id };
  }
}

/** Forgets a session group the relay no longer lists. */
export function forgetConversationGroup(groupId) {
  delete conversationGroups[String(groupId || '').trim()];
}

/**
 * Keeps only the groups that a loaded row still belongs to: after a list
 * refresh a dissolved group has no row left, and the picker must not offer
 * it. An owner's group an agent emptied (`keptEmptyAt`) has no row and
 * stays: the list's first page names it while it is kept. Returns the ids
 * dropped.
 */
export function pruneConversationGroups(keepGroupIds) {
  const keep = new Set((Array.isArray(keepGroupIds) ? keepGroupIds : []).map((id) => String(id || '').trim()).filter(Boolean));
  const dropped = [];
  for (const id of Object.keys(conversationGroups)) {
    if (keep.has(id) || conversationGroups[id]?.keptEmptyAt) continue;
    delete conversationGroups[id];
    dropped.push(id);
  }
  return dropped;
}

// The live list and the Archived view keep their fold choices apart.
function conversationGroupFoldsStorageKey(archived) {
  return archived === true ? `${CONVERSATION_GROUP_FOLDS_STORAGE_KEY}_archived` : CONVERSATION_GROUP_FOLDS_STORAGE_KEY;
}

export function readConversationGroupFoldChoices({ archived = false } = {}) {
  return parseGroupFoldChoices(localStorage.getItem(conversationGroupFoldsStorageKey(archived)) || '');
}

// The stored fold choices are trimmed to the loaded groups only past this
// size: a choice for a group on an older page must not go with every toggle.
const CONVERSATION_GROUP_FOLDS_MAX = 300;

/** Stores the user's fold choice for a group, in the live list or the Archived view. */
export function setConversationGroupFoldChoice(groupId, choice, { archived = false } = {}) {
  setConversationGroupFoldChoices([groupId], choice, { archived });
}

/** Stores one fold choice for several groups at once (fold all, unfold all). */
export function setConversationGroupFoldChoices(groupIds, choice, { archived = false } = {}) {
  const ids = (Array.isArray(groupIds) ? groupIds : []).map((groupId) => String(groupId || '').trim()).filter(Boolean);
  if (!ids.length) return;
  let next = readConversationGroupFoldChoices({ archived });
  if (Object.keys(next).length + ids.length > CONVERSATION_GROUP_FOLDS_MAX) {
    next = pruneGroupFoldChoices(next, [...Object.keys(conversationGroups), ...ids]);
  }
  for (const id of ids) {
    if (choice === 'open' || choice === 'folded') next[id] = choice;
    else delete next[id];
  }
  localStorage.setItem(conversationGroupFoldsStorageKey(archived), JSON.stringify(next));
}

export function setConversationWatcherCount(conversationId, count) {
  const id = String(conversationId || '').trim();
  if (!id) return;
  const next = Number.isFinite(Number(count)) ? Math.max(0, Math.trunc(Number(count))) : 0;
  if (next <= 0) {
    conversationWatcherCounts.delete(id);
    return;
  }
  conversationWatcherCounts.set(id, next);
}

export function getConversationWatcherCount(conversationId) {
  const id = String(conversationId || '').trim();
  if (!id) return 0;
  return Number(conversationWatcherCounts.get(id) || 0);
}

function conversationScrollStorageKey(conversationId) {
  const id = String(conversationId || '').trim();
  return id ? `${CONVERSATION_SCROLL_STORAGE_PREFIX}${id}` : '';
}

function readConversationViewState(conversationId) {
  const key = conversationScrollStorageKey(conversationId);
  if (!key) return null;
  const raw = localStorage.getItem(key);
  if (raw === null) return null;
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object') {
      return {
        scrollTop: Number.isFinite(Number(parsed.scrollTop)) && Number(parsed.scrollTop) >= 0
          ? Math.trunc(Number(parsed.scrollTop))
          : null,
        loadedMessageCount: Number.isFinite(Number(parsed.loadedMessageCount)) && Number(parsed.loadedMessageCount) >= 0
          ? Math.trunc(Number(parsed.loadedMessageCount))
          : null,
        anchor: normalizeReadingAnchor(parsed.anchor),
      };
    }
  } catch {
    // Legacy numeric storage falls through below.
  }
  const legacyScrollTop = Number(trimmed);
  if (!Number.isFinite(legacyScrollTop) || legacyScrollTop < 0) return null;
  return {
    scrollTop: Math.trunc(legacyScrollTop),
    loadedMessageCount: null,
    anchor: null,
  };
}

function writeConversationViewState(conversationId, nextState = {}) {
  const key = conversationScrollStorageKey(conversationId);
  if (!key) return false;
  const current = readConversationViewState(conversationId) || {};
  const next = {
    scrollTop: Number.isFinite(Number(nextState.scrollTop)) && Number(nextState.scrollTop) >= 0
      ? Math.trunc(Number(nextState.scrollTop))
      : current.scrollTop ?? null,
    loadedMessageCount: Number.isFinite(Number(nextState.loadedMessageCount)) && Number(nextState.loadedMessageCount) >= 0
      ? Math.trunc(Number(nextState.loadedMessageCount))
      : current.loadedMessageCount ?? null,
    anchor: 'anchor' in nextState ? normalizeReadingAnchor(nextState.anchor) : (current.anchor ?? null),
  };
  localStorage.setItem(key, JSON.stringify(next));
  return true;
}

export function saveConversationScrollTop(conversationId, scrollTop) {
  const value = Number(scrollTop);
  if (!Number.isFinite(value) || value < 0) return false;
  try {
    window.__scrollSaveDebug = {
      conversationId: String(conversationId || '').trim() || null,
      scrollTop: Math.trunc(value),
      at: Date.now(),
      stack: String(new Error().stack || '')
        .split('\n')
        .slice(1, 4)
        .map((line) => line.trim()),
    };
  } catch {}
  return writeConversationViewState(conversationId, { scrollTop: value });
}

export function saveConversationLoadedMessageCount(conversationId, loadedMessageCount) {
  const value = Number(loadedMessageCount);
  if (!Number.isFinite(value) || value < 0) return false;
  return writeConversationViewState(conversationId, { loadedMessageCount: value });
}

export function loadConversationScrollTop(conversationId) {
  return readConversationViewState(conversationId)?.scrollTop ?? null;
}

export function loadConversationLoadedMessageCount(conversationId) {
  return readConversationViewState(conversationId)?.loadedMessageCount ?? null;
}

// The message read and its offset, or "at the end" (transcript-reading-anchor.mjs):
// what a switch back and a reload restore. scrollTop is still written for
// older pages of this app reading the same storage.
export function saveConversationReadingAnchor(conversationId, anchor) {
  const value = normalizeReadingAnchor(anchor);
  if (!value) return false;
  try {
    return writeConversationViewState(conversationId, { anchor: value });
  } catch {
    return false;
  }
}

export function loadConversationReadingAnchor(conversationId) {
  try {
    return readConversationViewState(conversationId)?.anchor ?? null;
  } catch {
    return null;
  }
}

function normalizePendingMessageText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function pendingConversationKey(conversationId) {
  return String(conversationId || '').trim() || '__new__';
}

function cleanupStalePendingUserMessages(maxAgeMs = 15 * 60 * 1000) {
  const cutoff = Date.now() - Math.max(60_000, Number(maxAgeMs) || 0);
  for (const [messageId, entry] of pendingUserMessageEntries.entries()) {
    const addedAt = Number(entry?.addedAt || 0);
    if (!Number.isFinite(addedAt) || addedAt < cutoff) {
      pendingUserMessageEntries.delete(messageId);
      pendingUserMessageIds.delete(messageId);
    }
  }
}

// An attachment-only send has no text to fingerprint; its attachments stand
// in, so a screenshot send is tracked (and its bubble kept across rebuilds)
// like any other.
function pendingAttachmentFingerprint(attachments) {
  const list = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
  if (!list.length) return '';
  const firstSha = String(list[0]?.sha256 || list[0]?.uploaded?.sha256 || '').trim().toLowerCase();
  return `attachments:${list.length}:${firstSha}`;
}

// Always records the entry — the conversation key is what scopes a kept
// pending bubble to its own conversation — even when there is nothing to
// fingerprint for the duplicate check.
export function trackPendingUserMessage(messageId, conversationId, text, { attachments = [] } = {}) {
  const id = String(messageId || '').trim();
  if (!id) return false;
  const fingerprint = normalizePendingMessageText(text) || pendingAttachmentFingerprint(attachments);
  cleanupStalePendingUserMessages();
  pendingUserMessageEntries.set(id, {
    conversationKey: pendingConversationKey(conversationId),
    fingerprint,
    addedAt: Date.now(),
  });
  pendingUserMessageIds.add(id);
  return true;
}

export function clearPendingUserMessage(messageId) {
  const id = String(messageId || '').trim();
  if (!id) return false;
  pendingUserMessageIds.delete(id);
  return pendingUserMessageEntries.delete(id);
}

export function hasPendingUserMessageDuplicate(conversationId, text) {
  const fingerprint = normalizePendingMessageText(text);
  if (!fingerprint) return false;
  cleanupStalePendingUserMessages();
  const conversationKey = pendingConversationKey(conversationId);
  for (const entry of pendingUserMessageEntries.values()) {
    if (entry?.conversationKey === conversationKey && entry?.fingerprint === fingerprint) {
      return true;
    }
  }
  return false;
}

export function hasPendingUserMessageForConversation(conversationId) {
  cleanupStalePendingUserMessages();
  const conversationKey = pendingConversationKey(conversationId);
  for (const entry of pendingUserMessageEntries.values()) {
    if (entry?.conversationKey === conversationKey) return true;
  }
  return false;
}

// Every API request the page makes: the session's proof key (the session
// itself is the HttpOnly cookie; session-proof.mjs says why both), or a
// Bearer token when one is set. `url` is the full address the request goes
// to; anything but this relay's own `${BASE}/api/` gets neither (and a call
// without one gets nothing).
export function authHeaders(url) {
  if (!isRelayApiUrl(url, BASE)) return {};
  return TOKEN ? { Authorization: `Bearer ${TOKEN}` } : sessionProofHeaders(url, BASE);
}

export function setToken(value) {
  TOKEN = String(value || '').trim();
}

export function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = value;
  let idx = 0;
  while (size >= 1024 && idx < units.length - 1) {
    size /= 1024;
    idx += 1;
  }
  const rounded = idx === 0 ? Math.round(size) : Math.round(size * 10) / 10;
  // RC3's digits ("1.5 KB") in English, the UI locale's in another language.
  return `${sourceFormats().fmtNumber(rounded, { maximumFractionDigits: 1, useGrouping: false })} ${units[idx]}`;
}

// fmtDate: the time of a message, a row or a card, through the library's
// formatters (kept per locale, browser language and time zone; in English
// the text toLocaleTimeString/toLocaleDateString give). Today shows the time
// only, another day its month and day before it.
const DATE_FORMAT_OPTIONS = Object.freeze({
  time: Object.freeze({ hour: '2-digit', minute: '2-digit' }),
  day: Object.freeze({ month: 'short', day: 'numeric' }),
});

export function fmtDate(iso) {
  if (!iso) return '';
  const timestampMs = parseTimestampMs(iso);
  if (!timestampMs) return '';
  const d = new Date(timestampMs);
  const time = formatDate(d, DATE_FORMAT_OPTIONS.time);
  if (d.toDateString() === new Date().toDateString()) return time;
  return `${formatDate(d, DATE_FORMAT_OPTIONS.day)} ${time}`;
}

export function parseTimestampMs(value) {
  const text = String(value || '').trim();
  if (!text) return 0;
  const sqliteUtcLike = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)$/;
  const hasExplicitTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text);
  let normalized = text;
  if (!hasExplicitTimezone && sqliteUtcLike.test(text)) {
    const [, day, time] = text.match(sqliteUtcLike) || [];
    normalized = `${day}T${time}Z`;
  }
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function setServerPlatform(value) {
  serverPlatform = String(value || '').trim().toLowerCase();
}

export function updateWorkspaceRootHints(payload) {
  const normalizedPayload = payload && typeof payload === 'object' ? payload : {};
  if (Object.prototype.hasOwnProperty.call(normalizedPayload, 'workspaceRootName')) {
    workspaceRootName = String(normalizedPayload.workspaceRootName || '').trim().toLowerCase();
  }
  if (Object.prototype.hasOwnProperty.call(normalizedPayload, 'workspaceRootPath')) {
    workspaceRootPath = String(normalizedPayload.workspaceRootPath || '').trim();
  }
  if (Object.prototype.hasOwnProperty.call(normalizedPayload, 'defaultSessionWorkspaceRootPath')
      || Object.prototype.hasOwnProperty.call(normalizedPayload, 'default_session_workspace_root_path')) {
    defaultSessionWorkspaceRootPath = String(
      normalizedPayload.defaultSessionWorkspaceRootPath
      ?? normalizedPayload.default_session_workspace_root_path
      ?? '',
    ).trim();
  }
  if (Object.prototype.hasOwnProperty.call(normalizedPayload, 'defaultSessionWorkspaceRootWarning')
      || Object.prototype.hasOwnProperty.call(normalizedPayload, 'default_session_workspace_root_warning')) {
    defaultSessionWorkspaceRootWarning = String(
      normalizedPayload.defaultSessionWorkspaceRootWarning
      ?? normalizedPayload.default_session_workspace_root_warning
      ?? '',
    ).trim();
  }
  if (Object.prototype.hasOwnProperty.call(normalizedPayload, 'workspaceRootEntries')) {
    const entries = Array.isArray(normalizedPayload.workspaceRootEntries) ? normalizedPayload.workspaceRootEntries : [];
    workspaceRootEntrySet = new Set(entries.map((entry) => String(entry || '').trim().toLowerCase()).filter(Boolean));
  }
  const recentRoots = Array.isArray(normalizedPayload.recentWorkspaceRoots)
    ? normalizedPayload.recentWorkspaceRoots
    : (Array.isArray(normalizedPayload.recentCwds) ? normalizedPayload.recentCwds : null);
  if (Array.isArray(recentRoots)) {
    const deduped = [];
    const seen = new Set();
    for (const candidate of recentRoots) {
      const text = String(candidate || '').trim();
      if (!text) continue;
      const key = text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(text);
    }
    recentWorkspaceRoots = deduped;
  }
}

export function getRecentWorkspaceRoots() {
  return recentWorkspaceRoots.slice();
}

export function getConversationWorkspaceState(conversationId = currentConvId) {
  const convId = String(conversationId || '').trim();
  if (!convId) return null;
  const conversation = conversations?.[convId] || null;
  if (!conversation) return null;
  const configuredWorkspaceRootPath = String(
    conversation.configuredWorkspaceRootPath || conversation.configured_workspace_root_path || '',
  ).trim();
  const configuredWorkspaceRootName = String(
    conversation.configuredWorkspaceRootName || conversation.configured_workspace_root_name || '',
  ).trim();
  const runtimeWorkspaceRootPath = String(
    conversation.runtimeWorkspaceRootPath || conversation.runtime_workspace_root_path || '',
  ).trim();
  const runtimeWorkspaceRootName = String(
    conversation.runtimeWorkspaceRootName || conversation.runtime_workspace_root_name || '',
  ).trim();
  const currentWorkspaceRootPath = String(
    conversation.currentWorkspaceRootPath || conversation.current_workspace_root_path || runtimeWorkspaceRootPath || configuredWorkspaceRootPath || '',
  ).trim();
  const currentWorkspaceRootName = String(
    conversation.currentWorkspaceRootName || conversation.current_workspace_root_name || runtimeWorkspaceRootName || configuredWorkspaceRootName || '',
  ).trim();
  return {
    configuredWorkspaceRootPath,
    configuredWorkspaceRootName,
    runtimeWorkspaceRootPath,
    runtimeWorkspaceRootName,
    currentWorkspaceRootPath,
    currentWorkspaceRootName,
  };
}

export function getConversationCurrentWorkspaceRootPath(conversationId = currentConvId) {
  return String(getConversationWorkspaceState(conversationId)?.currentWorkspaceRootPath || '').trim();
}

export function setActiveRuntimeSessionCount(value) {
  const numeric = Number(value);
  activeRuntimeSessionCount = Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : 0;
  updateCliStatus();
}

export function setRuntimeSessionBindingCount(value) {
  const numeric = Number(value);
  runtimeSessionBindingCount = Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : 0;
  updateCliStatus();
}

export function clampContextUsageRatio(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (n <= 0) return 0;
  if (n >= 1) return 1;
  return n;
}

export function readContextUsageRatio(payload) {
  // The unified view payload is authoritative and already clamped; it is the
  // only source Claude sessions have. Snapshot fields stay as the fallback.
  const usagePct = Number(payload?.contextUsage?.percentage);
  if (Number.isFinite(usagePct)) return clampContextUsageRatio(usagePct / 100);

  const snapshot = payload?.snapshot && typeof payload.snapshot === 'object' ? payload.snapshot : null;
  if (!snapshot) return null;
  const usedPct = Number(snapshot.used_percent);
  if (Number.isFinite(usedPct)) {
    return clampContextUsageRatio(usedPct / 100);
  }
  const usedTotal = Number(snapshot.used_total_tokens);
  const maxTokens = Number(snapshot.max_context_tokens);
  if (Number.isFinite(usedTotal) && Number.isFinite(maxTokens) && maxTokens > 0) {
    return clampContextUsageRatio(usedTotal / maxTokens);
  }
  return null;
}

export function normalizeContextIndicatorMode(value) {
  return String(value || '').trim().toLowerCase() === 'bar' ? 'bar' : 'default';
}

export function setContextIndicatorMode(mode) {
  contextIndicatorMode = normalizeContextIndicatorMode(mode);
  const inputArea = document.getElementById('input-area');
  if (!inputArea) return;
  inputArea.classList.toggle('ctx-indicator-bar', contextIndicatorMode === 'bar');
}

export function applyContextUsageBar(ratio) {
  const inputArea = document.getElementById('input-area');
  if (!inputArea) return;

  const normalized = clampContextUsageRatio(ratio);
  if (normalized === null) {
    inputArea.style.setProperty('--context-usage-bar', 'linear-gradient(90deg, rgba(139,148,158,0.65) 0%, rgba(139,148,158,0.95) 50%, rgba(139,148,158,0.65) 100%)');
    inputArea.style.setProperty('--context-usage-glow', 'rgba(139,148,158,0.35)');
    inputArea.style.setProperty('--context-usage-opacity', '0.62');
    inputArea.style.setProperty('--context-usage-ratio', '0');
    inputArea.style.setProperty('--context-usage-hue', '120');
    delete inputArea.dataset.contextUsageRatio;
    return;
  }

  const hue = Math.round((1 - normalized) * 120);
  const lightness = 49 - Math.round(normalized * 8);
  const baseColor = `hsl(${hue}, 88%, ${lightness}%)`;
  const shineAlpha = (0.44 + (normalized * 0.18)).toFixed(2);
  const glowAlpha = Math.min(0.86, 0.42 + (normalized * 0.28)).toFixed(2);
  inputArea.style.setProperty(
    '--context-usage-bar',
    `linear-gradient(90deg, rgba(255,255,255,0.16) 0%, ${baseColor} 24%, rgba(255,255,255,${shineAlpha}) 50%, ${baseColor} 76%, rgba(255,255,255,0.16) 100%)`
  );
  inputArea.style.setProperty('--context-usage-glow', `hsla(${hue}, 88%, 52%, ${glowAlpha})`);
  inputArea.style.setProperty('--context-usage-opacity', '0.98');
  inputArea.style.setProperty('--context-usage-ratio', normalized.toFixed(4));
  inputArea.style.setProperty('--context-usage-hue', String(hue));
  inputArea.dataset.contextUsageRatio = normalized.toFixed(4);
}

export function scrollBottom() {
  const el = document.getElementById('messages');
  if (!el) return;
  // Programmatic scrolling during a drag makes the browser extend the live
  // selection over everything that moves under the cursor.
  if (isChatInteractionHeld()) return;
  el.scrollTop = el.scrollHeight;
  saveConversationScrollTop(currentConvId, el.scrollTop);
}

export function getMessagesDistanceFromBottom() {
  const el = document.getElementById('messages');
  if (!el) return null;
  return Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop);
}

/**
 * "At the end" of the transcript, wherever that is decided: within the
 * near-bottom margin (8% of the viewport, between 12 and 48 px). One margin
 * and no parameter: a caller with a margin of its own (there was one with
 * 80 px, one with 1 px, and a default that read as 0 px) breaks the rule that
 * the transcript follows a reader who is at the end and nobody else.
 */
export function isMessagesNearBottom() {
  const el = document.getElementById('messages');
  if (!el) return true;
  const distance = Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop);
  return distance <= resolveNearBottomThresholdPx(el.clientHeight);
}

export function isMobileComposerViewport() {
  return window.matchMedia('(max-width: 680px)').matches;
}

// A phone either way round: the portrait layout above, or a phone turned
// sideways, which has the desktop layout (:root[data-phone-landscape]).
// Opening a session leaves the message box unfocused here, so no keyboard
// comes up by itself.
export function isPhoneComposerViewport() {
  return isMobileComposerViewport() || isPhoneLandscapeLayout();
}

export function releaseComposerFocusAfterSend(input) {
  if (!input || !isMobileComposerViewport()) return;
  try { input.blur(); } catch {}
  document.body.classList.remove('keyboard-open');
  syncViewportMetrics();
}

export function autoResize(el) {
  el.style.height = 'auto';
  const maxHeight = Number.parseFloat(globalThis.getComputedStyle?.(el)?.maxHeight || '');
  const cap = Number.isFinite(maxHeight) && maxHeight > 0 ? maxHeight : 160;
  el.style.height = `${Math.min(el.scrollHeight, cap)}px`;
  syncViewportMetrics();
}

export function updateSessionPill(conversation, runtimeSession) {
  const title = document.getElementById('chat-title');
  const usageLine = document.getElementById('chat-title-session-usage');
  const sdkSessionId = String(
    runtimeSession?.sdkSessionId
    || runtimeSession?.sdk_session_id
    || conversation?.sdkSessionId
    || conversation?.sdk_session_id
    || '',
  ).trim();
  if (!sdkSessionId) {
    if (title) {
      delete title.dataset.sdkSessionId;
      delete title.dataset.sdkSessionProvider;
      title.title = '';
    }
    if (usageLine) {
      usageLine.textContent = '';
      usageLine.hidden = true;
    }
    return;
  }
  if (title) {
    const providerType = resolveConversationProviderType(conversation);
    title.dataset.sdkSessionId = sdkSessionId;
    // The copy toast names the same provider.
    title.dataset.sdkSessionProvider = providerType;
    title.title = t('core.session.copyTitle', '{provider} {id} (click to copy)', { provider: providerSessionLabel(providerType), id: sdkSessionId });
  }

  const usageSummary = runtimeSession?.sessionUsageSummary
    || runtimeSession?.session_usage_summary
    || conversation?.sessionUsageSummary
    || conversation?.session_usage_summary
    || null;
  const aicUsed = Number(usageSummary?.aicUsed ?? usageSummary?.aic_used);
  const premiumRequests = Number(usageSummary?.totalPremiumRequests ?? usageSummary?.total_premium_requests);
  const planCreditsUsed = Number(usageSummary?.planCreditsUsed ?? usageSummary?.plan_credits_used);
  const planMonthlyPercentUsed = Number(usageSummary?.planMonthlyPercentUsed ?? usageSummary?.plan_monthly_percent_used);
  if (!usageLine) return;
  const parts = [];
  // RC3's toFixed in English: it rounds the binary value (1.005 -> "1.00"),
  // where Intl rounds the decimal half-up ("1.01"). Another language: its digits.
  const fixed = (value, digits) => (activeLocale() === 'en' ? value.toFixed(digits) : fmtNumber(value, { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: false }));
  if (Number.isFinite(aicUsed) && aicUsed >= 0) {
    parts.push(t('core.usage.aicUsed', 'Session: {amount} AIC used', { amount: fixed(aicUsed, 2) }));
  } else if (Number.isFinite(planCreditsUsed) && planCreditsUsed > 0) {
    parts.push(t('core.usage.planCreditsUsed', 'Session plan: {amount} credits used', { amount: fixed(planCreditsUsed, 3) }));
  }
  if (Number.isFinite(planMonthlyPercentUsed) && planMonthlyPercentUsed > 0) {
    parts.push(t('core.usage.monthlyPlan', '{percent}% monthly plan', { percent: fixed(planMonthlyPercentUsed, 3) }));
  }
  if (Number.isFinite(premiumRequests) && premiumRequests >= 0) {
    parts.push(tp('core.usage.premiumRequests', { one: '{count} premium request', other: '{count} premium requests' }, { count: Math.trunc(premiumRequests) }));
  }
  if (!parts.length) {
    usageLine.textContent = '';
    usageLine.hidden = true;
    return;
  }
  usageLine.textContent = parts.join(' · ');
  usageLine.hidden = false;
}

export function updateCompactButton() {
  const btn = document.getElementById('chat-menu-compact');
  if (!btn) return;
  if (btn.hidden || btn.getAttribute('aria-hidden') === 'true') {
    btn.disabled = true;
    btn.tabIndex = -1;
    btn.setAttribute('aria-disabled', 'true');
    return;
  }
  const conv = currentConvId ? conversations[currentConvId] : null;
  const canCompact = !!(currentConvId && conv && !conv.archived && !compactInFlight);
  btn.disabled = !canCompact;
  btn.title = canCompact
    ? t('core.compact.title', 'Compact conversation into a fresh session')
    : (compactInFlight ? t('core.compact.inFlight', 'Compacting conversation…') : t('core.compact.needsConversation', 'Open an active conversation to compact'));
}

export function updateCliStatus() {
  const dot = document.getElementById('cli-dot');
  const burger = document.getElementById('sidebar-toggle');
  const text = document.getElementById('cli-status-text');
  const banner = document.getElementById('offline-banner');
  const changeCwdBtn = document.getElementById('chat-menu-change-cwd');
  const workerStates = Array.from(sessionWorkerStates.values());
  const processingCount = workerStates.filter((state) => String(state?.status || '').trim().toLowerCase() === 'processing').length;
  const errorCount = workerStates.filter((state) => String(state?.uiState || state?.derivedUiState || '').trim().toLowerCase() === 'error').length;
  const questionCount = workerStates.filter((state) => String(state?.uiState || state?.derivedUiState || '').trim().toLowerCase() === 'question').length;
  const dotState = resolveRelayDotState({
    relayOnline,
    cliOnline,
    cloudflaredTunnel: cloudflaredTunnelState,
    processingCount,
    errorCount,
    questionCount,
  });
  if (dot) {
    dot.className = dotState.className;
    dot.title = dotState.title;
  }
  // The dot lives in the sidebar, which is an off-canvas drawer on mobile. The
  // burger toggle stays on screen, so it carries the same tone on its bars.
  if (burger) burger.dataset.relayTone = dotState.tone;
  if (text) text.textContent = cliOnline ? t('core.cli.online', 'CLI online') : t('core.cli.offline', 'CLI offline');
  if (changeCwdBtn) {
    changeCwdBtn.disabled = false;
    changeCwdBtn.title = t('core.cwd.changeTitle', 'Change the next launch CWD');
  }
  if (banner) {
    if (cliOnline) banner.classList.remove('visible');
    else banner.classList.add('visible');
  }
}

export function setCliOnline(value) {
  const nextOnline = !!value;
  const changed = cliOnline !== nextOnline;
  cliOnline = nextOnline;
  if (changed) recordCliLifecycleEvent(nextOnline);
  updateCliStatus();
}

export function setRelayOnline(value) {
  const nextOnline = !!value;
  const changed = relayOnline !== nextOnline;
  relayOnline = nextOnline;
  if (changed) recordRelayLifecycleEvent(nextOnline);
  updateCliStatus();
}

export function setCloudflaredTunnelState(value) {
  cloudflaredTunnelState = value && typeof value === 'object' ? value : null;
  updateCliStatus();
}

export function setUpdateState(value) {
  updateState = value && typeof value === 'object' ? value : null;
}

export function getUpdateState() {
  return updateState;
}

export function setImageEditTarget(value) {
  imageEditTarget = value && typeof value === 'object'
    ? {
        messageId: String(value.messageId || '').trim(),
        imageId: String(value.imageId || '').trim(),
        nodeId: String(value.nodeId || '').trim() || null,
        name: String(value.name || 'generated image').trim() || 'generated image',
      }
    : null;
}

function normalizeWorkerSessionId(value) {
  const text = String(value || '').trim();
  return text || '';
}

function normalizeWorkerStatus(value) {
  const text = String(value || '').trim().toLowerCase();
  return text || 'unknown';
}

const CANONICAL_UI_STATES = new Set(['offline', 'ready', 'question', 'error']);
const UI_STATE_ALIAS_MAP = new Map([
  ['offline', 'offline'],
  ['inactive', 'offline'],
  ['unknown', 'offline'],
  ['new', 'offline'],
  ['disconnected', 'offline'],
  ['stopped', 'offline'],
  ['idle', 'offline'],
  ['white', 'offline'],
  ['healthy', 'ready'],
  ['ready', 'ready'],
  ['online', 'ready'],
  ['active', 'ready'],
  ['busy', 'ready'],
  ['processing', 'ready'],
  ['starting', 'ready'],
  ['green', 'ready'],
  ['question', 'question'],
  ['question-pending', 'question'],
  ['question_pending', 'question'],
  ['awaiting-input', 'question'],
  ['awaiting_input', 'question'],
  ['needs-input', 'question'],
  ['needs_input', 'question'],
  ['input-required', 'question'],
  ['input_required', 'question'],
  ['waiting-for-input', 'question'],
  ['waiting_for_input', 'question'],
  ['red', 'question'],
  ['error', 'error'],
  ['degraded', 'error'],
  ['unsafe', 'error'],
  ['failed', 'error'],
  ['yellow', 'error'],
]);

function normalizeUiState(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return '';
  if (CANONICAL_UI_STATES.has(text)) return text;
  return UI_STATE_ALIAS_MAP.get(text) || '';
}

function normalizeUiStateFromStatus(value) {
  return normalizeUiState(normalizeWorkerStatus(value));
}

export function resolveConversationUiState({ conversation = null, workerState = null, hasPendingQuestion = false } = {}) {
  const backendUiState = normalizeUiState(
    workerState?.uiState
    || workerState?.ui_state
    || conversation?.runtimeSessionUiState
    || conversation?.runtime_session_ui_state,
  );
  if (backendUiState) return backendUiState;
  if (hasPendingQuestion) return 'question';

  const fallbackUiState = normalizeUiState(
    workerState?.derivedUiState
    || workerState?.fallbackUiState
    || normalizeUiStateFromStatus(workerState?.status)
    || normalizeUiStateFromStatus(conversation?.runtimeSessionStatus)
    || normalizeUiStateFromStatus(conversation?.runtime_session_status),
  );
  return fallbackUiState || 'offline';
}

// Composer steering snapshot from the worker's heartbeat: whether a typed
// message would steer into the live turn, and why not when it wouldn't.
function normalizeWorkerSteering(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    turnActive: raw.turnActive === true,
    canSteer: raw.canSteer === true,
    holdReason: String(raw.holdReason || '').trim() || null,
    // The turn the snapshot describes — lets the composer drop a hold that
    // belongs to a previous turn (the heartbeat lags ~10s).
    messageId: String(raw.messageId || '').trim() || null,
    // The worker's own opt-in to mid-turn steering (both SDK workers send
    // it); the composer's only steering gate — no provider rule backs it up.
    supported: raw.supported === true,
    // Pushed-but-unconsumed rows the worker can still pull back out of its
    // runtime: their bubbles keep Cancel while listed here.
    cancellableIds: Array.isArray(raw.cancellableIds)
      ? raw.cancellableIds.map((id) => String(id || '').trim()).filter(Boolean)
      : [],
  };
}

function normalizeWorkerStateEntry(worker) {
  const sdkSessionId = normalizeWorkerSessionId(worker?.sdkSessionId);
  if (!sdkSessionId) return null;
  const explicitUiState = normalizeUiState(worker?.uiState || worker?.ui_state);
  const derivedUiState = normalizeUiStateFromStatus(worker?.status);
  return {
    sdkSessionId,
    status: normalizeWorkerStatus(worker?.status),
    uiState: explicitUiState || null,
    derivedUiState: derivedUiState || null,
    workerId: String(worker?.workerId || '').trim() || null,
    pid: Number.isInteger(Number(worker?.pid)) ? Number(worker.pid) : null,
    updatedAt: String(worker?.updatedAt || '').trim() || null,
    steering: normalizeWorkerSteering(worker?.steering),
  };
}

function buildSessionWorkerStateHash(map) {
  const parts = [];
  for (const [sid, state] of map.entries()) {
    const steering = state.steering
      ? `${state.steering.turnActive ? 1 : 0}${state.steering.canSteer ? 1 : 0}${state.steering.supported ? 1 : 0}${state.steering.holdReason || ''}:${state.steering.messageId || ''}:${state.steering.cancellableIds.join(',')}`
      : '';
    parts.push(`${sid}:${state.status}:${state.uiState || ''}:${state.derivedUiState || ''}:${state.workerId || ''}:${state.pid || ''}:${state.updatedAt || ''}:${steering}`);
  }
  return parts.sort().join('|');
}

let sessionWorkerStateHash = '';

// Whether a status poll has answered yet: before that, a session's reported
// background work is taken as it is; after it, only a live worker carries it.
let sessionWorkerStatusKnown = false;
export function hasSessionWorkerStatus() {
  return sessionWorkerStatusKnown;
}

export function setSessionWorkerStatesFromStatusPayload(payload) {
  const workers = Array.isArray(payload?.workers) ? payload.workers : [];
  sessionWorkerStatusKnown = true;
  const next = new Map();
  for (const worker of workers) {
    const normalized = normalizeWorkerStateEntry(worker);
    if (!normalized) continue;
    next.set(normalized.sdkSessionId, normalized);
  }
  const nextHash = buildSessionWorkerStateHash(next);
  if (nextHash === sessionWorkerStateHash) return false;
  sessionWorkerStateHash = nextHash;
  sessionWorkerStates = next;
  return true;
}

/**
 * Apply one worker's steering snapshot as the relay broadcasts it
 * (`session_worker_steering`), ahead of the next status poll. Only an entry
 * the client already knows is patched — the snapshot alone carries none of
 * the entry's other fields. Returns null for an unknown session (the caller
 * refreshes the whole status instead), otherwise whether anything changed.
 */
export function applySessionWorkerSteering(sdkSessionId, steering) {
  const sid = normalizeWorkerSessionId(sdkSessionId);
  const existing = sid ? sessionWorkerStates.get(sid) : null;
  if (!existing) return null;
  const next = new Map(sessionWorkerStates);
  next.set(sid, { ...existing, steering: normalizeWorkerSteering(steering) });
  const nextHash = buildSessionWorkerStateHash(next);
  if (nextHash === sessionWorkerStateHash) return false;
  sessionWorkerStateHash = nextHash;
  sessionWorkerStates = next;
  return true;
}

export function getSessionWorkerState(sdkSessionId) {
  const sid = normalizeWorkerSessionId(sdkSessionId);
  if (!sid) return null;
  return sessionWorkerStates.get(sid) || null;
}

function isPortraitViewport() {
  return !!window.matchMedia('(orientation: portrait)').matches;
}

function isOverlaySidebarViewport() {
  return window.matchMedia('(max-width: 680px)').matches;
}

function syncMobileSidebarTopOffset() {
  const header = document.getElementById('chat-header');
  const top = isOverlaySidebarViewport() && header
    ? Math.max(0, Math.ceil(header.getBoundingClientRect().bottom))
    : 0;
  document.documentElement.style.setProperty('--mobile-sidebar-top', `${top}px`);
}

function parseCssPx(value) {
  const numeric = Number.parseFloat(String(value || ''));
  return Number.isFinite(numeric) ? numeric : 0;
}

function isVisibleElement(el) {
  if (!el) return false;
  const style = window.getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden';
}

function measureSidebarHeaderMinWidthPx() {
  const header = document.querySelector('#sidebar .sidebar-header');
  if (!header) return 0;
  const headerStyle = window.getComputedStyle(header);
  const sidePadding = parseCssPx(headerStyle.paddingLeft) + parseCssPx(headerStyle.paddingRight);
  const headerGap = parseCssPx(headerStyle.columnGap || headerStyle.gap);

  let neededWidth = sidePadding;
  let sectionCount = 0;

  const statusDot = document.getElementById('cli-dot');
  if (isVisibleElement(statusDot)) {
    neededWidth += Math.ceil(statusDot.getBoundingClientRect().width || 0);
    sectionCount += 1;
  }

  // New Chat grows into the free room, so its box says nothing: its label's
  // own width is what the head wraps by.
  const newConversationButton = document.getElementById('new-conv-btn');
  if (isVisibleElement(newConversationButton)) {
    const buttonStyle = window.getComputedStyle(newConversationButton);
    let labelWidth = 0;
    try {
      const range = document.createRange();
      range.selectNodeContents(newConversationButton);
      labelWidth = range.getBoundingClientRect().width || 0;
    } catch {}
    const natural = labelWidth
      + parseCssPx(buttonStyle.paddingLeft) + parseCssPx(buttonStyle.paddingRight)
      + parseCssPx(buttonStyle.borderLeftWidth) + parseCssPx(buttonStyle.borderRightWidth);
    neededWidth += Math.ceil(Math.max(parseCssPx(buttonStyle.minWidth), natural));
    sectionCount += 1;
  }

  // These keep their own width (Inbox grows with its count).
  for (const id of ['status-btn', 'inbox-btn']) {
    const headerButton = document.getElementById(id);
    if (!isVisibleElement(headerButton)) continue;
    const buttonStyle = window.getComputedStyle(headerButton);
    neededWidth += Math.ceil(Math.max(parseCssPx(buttonStyle.minWidth), headerButton.getBoundingClientRect().width || 0));
    sectionCount += 1;
  }

  const actions = document.getElementById('sidebar-actions');
  if (isVisibleElement(actions)) {
    const actionsStyle = window.getComputedStyle(actions);
    const actionGap = parseCssPx(actionsStyle.columnGap || actionsStyle.gap);
    const visibleButtons = Array.from(actions.children).filter(child => isVisibleElement(child));
    let actionsWidth = 0;
    for (const button of visibleButtons) {
      actionsWidth += Math.ceil(button.getBoundingClientRect().width || 0);
    }
    if (visibleButtons.length > 1) actionsWidth += actionGap * (visibleButtons.length - 1);
    neededWidth += actionsWidth;
    sectionCount += 1;
  }

  if (sectionCount > 1) {
    neededWidth += headerGap * (sectionCount - 1);
  }
  return Math.ceil(neededWidth + 4);
}

// The head takes one of three forms by the docked list's own width, widest
// first: W (+ New Chat, and Status and Inbox with their words), S
// (+ New and the words), I (New and the icons alone, as on a phone). Each
// form's width is measured with its own classes set, never read off the head
// as it stands, and kept until the type changes (a resize: the type follows
// the window; a zoom; the Inbox count): a switch of form cannot switch back.
// The list goes down to I's row and up to half the window, past that only
// where I's row needs it (a large font). A list a drag caught on W's or S's
// width stays on that edge as the row changes (the Inbox count), on a reload
// too, within half the window; a drag that ends anywhere else lets it go, and
// so does a resize or a zoom that moves the width off the edge.
// A phone's drawer is I and fits I's row down to 320 px at the largest font.
const HEAD_SHORT = 'head-short';
const HEAD_ICONS_ONLY = 'head-icons-only';
const HEAD_FORM_CLASSES = { W: [], S: [HEAD_SHORT], I: [HEAD_ICONS_ONLY] };
// A drag catches at the width where W or S just fits, this close either side,
// and holds there until it is this far away: a hand resting at the border of
// the catch does not flip the list between the two widths.
const SIDEBAR_SNAP_PX = 10;
const SIDEBAR_SNAP_LET_GO_PX = 14;
// A caught list follows its edge while its stored width is this close to it
// (× the font scale): more than the Inbox count's badge adds, empty to four
// digits. Further off, the width as stored.
const SIDEBAR_EDGE_HOLD_PX = 40;
let headFormPx = null;

function viewportWidthPx() {
  return Math.max(window.innerWidth || 0, document.documentElement.clientWidth || 0, 1);
}

function headWidthPx(form) {
  const header = document.querySelector('#sidebar .sidebar-header');
  if (!header) return 0;
  const shown = [HEAD_SHORT, HEAD_ICONS_ONLY].filter((name) => header.classList.contains(name));
  header.classList.remove(HEAD_SHORT, HEAD_ICONS_ONLY);
  header.classList.add(...HEAD_FORM_CLASSES[form]);
  const width = measureSidebarHeaderMinWidthPx();
  header.classList.remove(HEAD_SHORT, HEAD_ICONS_ONLY);
  header.classList.add(...shown);
  return width;
}

function measureHeadForms() {
  return { W: headWidthPx('W'), S: headWidthPx('S'), I: headWidthPx('I') };
}

function headForms() {
  if (!headFormPx?.I) headFormPx = measureHeadForms();
  return headFormPx;
}

/** The one decision (drag, resize, zoom, the Inbox count): the head's form for a list this wide. */
function fitSidebarHead(listPx) {
  const { W, S } = headForms();
  const form = isOverlaySidebarViewport() ? 'I' : listPx >= W ? 'W' : listPx >= S ? 'S' : 'I';
  const header = document.querySelector('#sidebar .sidebar-header');
  header?.classList.toggle(HEAD_SHORT, form === 'S');
  header?.classList.toggle(HEAD_ICONS_ONLY, form === 'I');
}

/**
 * Near the width where W or S just fits, a dragged list takes that width; the
 * edge it is caught on (held: the drag's last) keeps it until the let-go.
 */
function snapSidebarWidthPercent(percent, held = 0) {
  const viewportWidth = viewportWidthPx();
  const px = (percent * viewportWidth) / 100;
  const { W, S } = headForms();
  const kept = [W, S].includes(held) && Math.abs(px - held) < SIDEBAR_SNAP_LET_GO_PX ? held : 0;
  const edge = kept || [W, S].find((width) => width && Math.abs(px - width) < SIDEBAR_SNAP_PX) || 0;
  return { percent: edge ? (edge / viewportWidth) * 100 : percent, edge };
}

function sidebarWidthPercentMin() {
  const { I } = headForms();
  const minPercent = I ? (I / viewportWidthPx()) * 100 : SIDEBAR_WIDTH_PERCENT_MIN;
  // A phone's list is an overlay: half the window at most there, as before.
  return isOverlaySidebarViewport() ? Math.min(SIDEBAR_WIDTH_PERCENT_MAX, minPercent) : minPercent;
}

function clampSidebarWidthPercent(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return SIDEBAR_WIDTH_PERCENT_FALLBACK;
  const minPercent = sidebarWidthPercentMin();
  if (numeric <= minPercent) return minPercent;
  if (numeric >= SIDEBAR_WIDTH_PERCENT_MAX) return Math.max(SIDEBAR_WIDTH_PERCENT_MAX, minPercent);
  return Math.round(numeric * 100) / 100;
}

function currentSidebarWidthStorageKey() {
  return isPortraitViewport()
    ? SIDEBAR_WIDTH_PORTRAIT_STORAGE_KEY
    : SIDEBAR_WIDTH_LANDSCAPE_STORAGE_KEY;
}

function oppositeSidebarWidthStorageKey() {
  return isPortraitViewport()
    ? SIDEBAR_WIDTH_LANDSCAPE_STORAGE_KEY
    : SIDEBAR_WIDTH_PORTRAIT_STORAGE_KEY;
}

function currentSidebarEdgeStorageKey() {
  return isPortraitViewport()
    ? SIDEBAR_EDGE_PORTRAIT_STORAGE_KEY
    : SIDEBAR_EDGE_LANDSCAPE_STORAGE_KEY;
}

/**
 * The edge a caught list sits on, as wide as that form's row is now: only for
 * this orientation's own width, and only while that width is near the edge.
 * Further off, the stored width as it is (0), and on a resize or a zoom
 * (letGo) the edge is let go.
 * At load it is ignored, not let go: the head is not complete yet (the count, the status dot and ⬇ come later).
 * Until the Inbox count is in, the edge only ever widens the list: a row short
 * of its count would narrow it for a moment.
 */
function caughtSidebarEdgePx(percent, letGo) {
  if (isOverlaySidebarViewport()) return 0;
  const edgeKey = currentSidebarEdgeStorageKey();
  const form = localStorage.getItem(edgeKey);
  if (!form) return 0;
  const edge = form === 'W' || form === 'S' ? headForms()[form] : -1;
  if (!edge) return 0;
  const px = (percent * viewportWidthPx()) / 100;
  if (edge > 0 && Math.abs(px - edge) <= SIDEBAR_EDGE_HOLD_PX * getUiScale()) {
    const counted = document.getElementById('inbox-count')?.hasAttribute('data-loaded') ?? true;
    return edge < px && !counted ? 0 : edge;
  }
  if (letGo || edge < 0) localStorage.removeItem(edgeKey);
  return 0;
}

// Nothing stored: the list is as wide as W's row (within half the window).
function readSidebarWidthPercentForCurrentOrientation(letGo = false) {
  const own = Number(localStorage.getItem(currentSidebarWidthStorageKey()) || NaN);
  if (Number.isFinite(own)) {
    const edge = caughtSidebarEdgePx(own, letGo);
    return clampSidebarWidthPercent(edge ? (edge / viewportWidthPx()) * 100 : own);
  }
  const other = Number(localStorage.getItem(oppositeSidebarWidthStorageKey()) || NaN);
  return clampSidebarWidthPercent(Number.isFinite(other) ? other : (headForms().W / viewportWidthPx()) * 100);
}

function persistSidebarWidthPercentForCurrentOrientation(percent) {
  localStorage.setItem(currentSidebarWidthStorageKey(), String(clampSidebarWidthPercent(percent)));
}

function persistSidebarEdge(form) {
  if (form) localStorage.setItem(currentSidebarEdgeStorageKey(), form);
  else localStorage.removeItem(currentSidebarEdgeStorageKey());
}

function applySidebarWidthPercent(percent, { persist = true } = {}) {
  sidebarWidthPercent = clampSidebarWidthPercent(percent);
  const widthPx = Math.round((viewportWidthPx() * sidebarWidthPercent) / 100);
  document.documentElement.style.setProperty('--sidebar-width', `${Math.max(1, widthPx)}px`);
  fitSidebarHead(widthPx);
  if (persist) {
    persistSidebarWidthPercentForCurrentOrientation(sidebarWidthPercent);
  }
}

function readDesktopSidebarCollapsed() {
  return localStorage.getItem(SIDEBAR_COLLAPSED_DESKTOP_STORAGE_KEY) === '1';
}

function setDesktopSidebarCollapsed(collapsed) {
  const next = !!collapsed;
  document.body.classList.toggle('sidebar-collapsed', next);
  localStorage.setItem(SIDEBAR_COLLAPSED_DESKTOP_STORAGE_KEY, next ? '1' : '0');
}

export function isSidebarOpen() {
  const sidebar = document.getElementById('sidebar');
  if (isOverlaySidebarViewport()) {
    return !!sidebar?.classList.contains('open');
  }
  return !document.body.classList.contains('sidebar-collapsed');
}

// A toggle of the list under way: it eases, and syncSidebarLayoutState leaves
// it easing. Set by the toggles themselves, never read off getAnimations():
// that call flushes styles, and a window resized across the phone breakpoint
// would start its easing in that very flush. Over when the sidebar's slide or
// width ends, or after the fallback (its easing takes 0.25 s).
const SIDEBAR_TOGGLE_FALLBACK_MS = 1000;
let sidebarToggle = null;

function endSidebarToggle() {
  if (!sidebarToggle) return;
  const { sidebar, end, timer } = sidebarToggle;
  sidebar.removeEventListener('transitionend', end);
  sidebar.removeEventListener('transitioncancel', end);
  clearTimeout(timer);
  sidebarToggle = null;
}

function noteSidebarToggle() {
  const sidebar = document.getElementById('sidebar');
  if (!sidebar) return;
  endSidebarToggle();
  const end = (event) => {
    if (event.target === sidebar && ['width', 'transform'].includes(event.propertyName)) endSidebarToggle();
  };
  sidebar.addEventListener('transitionend', end);
  sidebar.addEventListener('transitioncancel', end);
  sidebarToggle = { sidebar, end, timer: setTimeout(endSidebarToggle, SIDEBAR_TOGGLE_FALLBACK_MS) };
}

// `change()` opens or shuts the list; when it did, the list eases.
function asToggle(change) {
  const was = isSidebarOpen();
  change();
  if (isSidebarOpen() !== was) noteSidebarToggle();
}

export function openSidebar() {
  asToggle(() => {
    if (isOverlaySidebarViewport()) {
      document.body.classList.remove('sidebar-collapsed');
      document.getElementById('sidebar')?.classList.add('open');
      document.getElementById('sidebar-overlay')?.classList.add('visible');
      return;
    }
    setDesktopSidebarCollapsed(false);
  });
}

export function closeSidebar() {
  asToggle(() => {
    document.getElementById('sidebar')?.classList.remove('open');
    document.getElementById('sidebar-overlay')?.classList.remove('visible');
  });
}

export function toggleSidebar(forceOpen = null) {
  if (isOverlaySidebarViewport()) {
    const shouldOpen = typeof forceOpen === 'boolean' ? forceOpen : !isSidebarOpen();
    if (shouldOpen) openSidebar();
    else closeSidebar();
    return;
  }
  const nextOpen = typeof forceOpen === 'boolean' ? forceOpen : !isSidebarOpen();
  asToggle(() => setDesktopSidebarCollapsed(!nextOpen));
}

/**
 * A session picked from the list (a tap on its row, or Open in its menu). A
 * phone turned sideways has the desktop's persistent list; the pick collapses
 * it, as the overlay list closes on a portrait phone (openConversation's
 * closeSidebar). A long press never gets here: it opens the row menu, and
 * the click its release makes is swallowed (context-menu.mjs).
 */
export function collapseSidebarAfterListPick() {
  const collapse = shouldCollapseListAfterPick({
    phoneLandscape: isPhoneLandscapeLayout(),
    overlayList: isOverlaySidebarViewport(),
    listOpen: isSidebarOpen(),
  });
  if (collapse) toggleSidebar(false);
  return collapse;
}

// A width the list takes without a toggle (the Inbox count, a resize, a zoom,
// the phone breakpoint crossed) it takes at once, as in a drag: easing in, the
// list would be narrower than the head's new row for a few frames, and the row
// would wrap. A toggle under way keeps its easing (noteSidebarToggle).
export function syncSidebarLayoutState(options) {
  const sidebar = document.getElementById('sidebar');
  if (!sidebar || sidebarToggle) {
    applySidebarLayoutState(options);
    return;
  }
  sidebar.style.transition = 'none';
  try {
    applySidebarLayoutState(options);
    void sidebar.offsetWidth;
  } finally {
    sidebar.style.transition = '';
  }
}

function applySidebarLayoutState({ letGoOffEdge = false } = {}) {
  applySidebarWidthPercent(readSidebarWidthPercentForCurrentOrientation(letGoOffEdge), { persist: false });
  if (isOverlaySidebarViewport()) {
    document.body.classList.remove('sidebar-collapsed');
    return;
  }
  document.getElementById('sidebar')?.classList.remove('open');
  document.getElementById('sidebar-overlay')?.classList.remove('visible');
  setDesktopSidebarCollapsed(readDesktopSidebarCollapsed());
}

function beginSidebarResize(pointerDownEvent) {
  if (pointerDownEvent.button !== 0) return;
  if (isOverlaySidebarViewport() || !isSidebarOpen()) return;
  const startX = Number(pointerDownEvent.clientX || 0);
  const startPercent = sidebarWidthPercent;
  let caughtEdge = 0;
  document.body.classList.add('sidebar-resizing');
  pointerDownEvent.preventDefault();

  const onPointerMove = (moveEvent) => {
    const deltaX = Number(moveEvent.clientX || 0) - startX;
    const deltaPercent = (deltaX / viewportWidthPx()) * 100;
    const snapped = snapSidebarWidthPercent(startPercent + deltaPercent, caughtEdge);
    caughtEdge = snapped.edge;
    applySidebarWidthPercent(snapped.percent, { persist: true });
    persistSidebarEdge(caughtEdge ? (caughtEdge === headForms().W ? 'W' : 'S') : '');
  };

  const onPointerUp = () => {
    document.body.classList.remove('sidebar-resizing');
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerUp);
  };

  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerUp);
}

export function initSidebarLayout() {
  syncMobileSidebarTopOffset();
  syncSidebarLayoutState();
  if (window.__sidebarLayoutBound) return;
  window.__sidebarLayoutBound = true;

  const handle = document.getElementById('sidebar-resizer');
  if (handle) {
    handle.addEventListener('pointerdown', beginSidebarResize);
  }

  // The head's forms are measured again: their type follows the window's
  // width and a zoom; a drag keeps them. A caught list this moves off its edge
  // is let go.
  const resync = () => { headFormPx = null; syncSidebarLayoutState({ letGoOffEdge: true }); };
  window.addEventListener('resize', resync, { passive: true });
  window.addEventListener('orientationchange', resync, { passive: true });
  window.addEventListener(FONT_SCALE_CHANGE_EVENT, resync);
  const chatHeader = document.getElementById('chat-header');
  if (chatHeader && typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(syncMobileSidebarTopOffset);
    observer.observe(chatHeader);
  }
  // --messages-width/-height follow the transcript's own box: the list's
  // width at load (the Inbox count) and its easing toggle change it with no
  // resize, and a later focus or blur would catch up and resize the images.
  const messagesEl = document.getElementById('messages');
  if (messagesEl && typeof ResizeObserver === 'function') {
    new ResizeObserver(syncViewportMetrics).observe(messagesEl);
  }
  // The Inbox count arrives after the first pass (and changes), a font loads:
  // a form may need another width (and a caught list with it). Only a change
  // of those counts; a switch of form resizes these too, but not the forms'
  // widths, so it cannot feed back.
  if (typeof ResizeObserver === 'function') {
    const headObserver = new ResizeObserver(() => {
      const now = measureHeadForms();
      if (headFormPx && now.W === headFormPx.W && now.S === headFormPx.S && now.I === headFormPx.I) return;
      headFormPx = now;
      syncSidebarLayoutState();
    });
    for (const id of ['status-btn', 'inbox-btn', 'inbox-count']) {
      const node = document.getElementById(id);
      if (node) headObserver.observe(node);
    }
  }
}

export function setCompactInFlight(value) {
  compactInFlight = !!value;
  updateCompactButton();
}

export function isCompactInFlight() {
  return compactInFlight;
}

export function setHistoryRefreshInFlight(value) {
  historyRefreshInFlight = !!value;
  const refreshBtn = document.getElementById('chat-menu-refresh-history');
  if (refreshBtn) {
    if (refreshBtn.hidden || refreshBtn.getAttribute('aria-hidden') === 'true') {
      refreshBtn.disabled = true;
      refreshBtn.tabIndex = -1;
      refreshBtn.setAttribute('aria-disabled', 'true');
      return;
    }
    refreshBtn.disabled = historyRefreshInFlight;
    refreshBtn.textContent = `🔄️ ${historyRefreshInFlight ? t('core.history.refreshing', 'Refreshing…') : t('core.history.refresh', 'Refresh history')}`;
  }
}

export function isHistoryRefreshInFlight() {
  return historyRefreshInFlight;
}

export function setModelBanner(message) {
  const el = document.getElementById('model-banner');
  if (!el) return;
  const text = String(message || '').trim();
  if (!text) {
    el.textContent = '';
    el.classList.remove('visible');
    return;
  }
  el.textContent = text;
  el.classList.add('visible');
}

let transientNoticeSeq = 0;
// The action notice on screen (or covered by a plain one), so a plain notice
// that covers it hands the toast back afterwards instead of dropping the
// action for good.
let activeActionNotice = null;

/**
 * `action` ({ actionLabel, onAction }) adds one button to the toast; the
 * toast then takes pointer input and hides as soon as the button is used.
 * A plain notice shown over an action notice hands the toast back to it when
 * it hides, for whatever time the action notice had left.
 */
export function showTransientRelayNotice(message, ms = 4000, action = null) {
  const text = String(message || '').trim();
  if (!text) return;
  // Transient notices render in the fixed #relay-toast, not #model-banner:
  // the banner is composer-scoped and stacks below modals, while these
  // notices must stay readable over full-screen overlays.
  const toast = document.getElementById('relay-toast');
  if (!toast) {
    setModelBanner(text);
    setTimeout(() => {
      const el = document.getElementById('model-banner');
      if (el && String(el.textContent || '').trim() === text) setModelBanner('');
    }, Math.max(1500, Number(ms) || 4000));
    return;
  }
  const durationMs = Math.max(1500, Number(ms) || 4000);
  const noticeId = String(++transientNoticeSeq);
  const actionLabel = String(action?.actionLabel || '').trim();
  const hasAction = !!actionLabel && typeof action?.onAction === 'function';
  const covered = !hasAction && activeActionNotice && activeActionNotice.expiresAt > Date.now()
    ? activeActionNotice
    : null;
  if (hasAction) {
    activeActionNotice = { noticeId, message: text, action, expiresAt: Date.now() + durationMs };
  }
  const hide = () => {
    if (toast.dataset.noticeId !== noticeId) return;
    toast.textContent = '';
    toast.classList.remove('visible', 'has-action');
    if (hasAction) {
      if (activeActionNotice?.noticeId === noticeId) activeActionNotice = null;
      return;
    }
    if (covered && activeActionNotice === covered) {
      const remainingMs = covered.expiresAt - Date.now();
      if (remainingMs > 0) showTransientRelayNotice(covered.message, Math.max(4000, remainingMs), covered.action);
    }
  };
  toast.dataset.noticeId = noticeId;
  toast.textContent = text;
  if (hasAction) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'relay-toast-action';
    button.textContent = actionLabel;
    button.addEventListener('click', () => {
      hide();
      action.onAction();
    });
    toast.appendChild(button);
  }
  toast.classList.toggle('has-action', hasAction);
  toast.classList.add('visible');
  setTimeout(hide, durationMs);
}

// The screen's short side sizes phone-landscape text (index.html); unlike
// the viewport, the on-screen keyboard never changes it. Refreshed here for
// foldables, whose screen changes when they unfold.
function syncScreenShortSide() {
  const shortSide = Math.min(Number(window.screen?.width) || 0, Number(window.screen?.height) || 0);
  if (!shortSide) return;
  document.documentElement.style.setProperty('--screen-short-side', `${shortSide}px`);
  document.documentElement.toggleAttribute('data-phone-screen', shortSide <= 500);
  // The same screen, turned sideways: :root[data-phone-landscape].
  syncPhoneLandscapeAttribute(window);
}

export function syncViewportMetrics() {
  syncScreenShortSide();
  const layoutHeight = window.innerHeight || document.documentElement.clientHeight || 0;
  const layoutWidth = window.innerWidth || document.documentElement.clientWidth || 0;
  const vv = window.visualViewport;
  let appHeight = layoutHeight;
  let viewportTopOffset = 0;

  if (vv) {
    const visibleHeight = Math.max(0, vv.height || 0);
    const offsetTop = Math.max(0, vv.offsetTop || 0);
    viewportTopOffset = offsetTop;
    const baselineCandidate = Math.max(layoutHeight, visibleHeight + offsetTop);
    if (baselineCandidate > viewportBaseHeight) viewportBaseHeight = baselineCandidate;
    appHeight = baselineCandidate;
  } else if (layoutHeight > viewportBaseHeight) {
    viewportBaseHeight = layoutHeight;
  }

  document.documentElement.style.setProperty('--viewport-top-offset', `${Math.max(0, Math.round(viewportTopOffset))}px`);
  document.documentElement.style.setProperty('--app-height', `${Math.max(0, Math.round(appHeight))}px`);
  const messagesEl = document.getElementById('messages');
  const messagesHeight = messagesEl ? Math.max(0, messagesEl.clientHeight || 0) : appHeight;
  const messagesWidth = messagesEl ? Math.max(0, messagesEl.clientWidth || 0) : layoutWidth;
  document.documentElement.style.setProperty('--messages-height', `${Math.max(0, Math.round(messagesHeight))}px`);
  document.documentElement.style.setProperty('--messages-width', `${Math.max(0, Math.round(messagesWidth))}px`);
  syncMobileSidebarTopOffset();
}

export let summaryModalState = {
  kind: '',
  refresh: null,
  loading: false,
};

export function setSummaryModalLoading(loading) {
  summaryModalState.loading = !!loading;
  const refreshBtn = document.getElementById('summary-modal-refresh');
  if (refreshBtn) {
    refreshBtn.hidden = !summaryModalState.refresh;
    refreshBtn.disabled = summaryModalState.loading || !summaryModalState.refresh;
    refreshBtn.textContent = summaryModalState.loading ? t('common.status.loading', 'Loading…') : t('common.action.refresh', 'Refresh');
  }
  // Freeze/unfreeze all action buttons inside the modal body while a request is in flight.
  // data-keep-disabled marks buttons that were rendered disabled for their own reason
  // (e.g. no launchable session) and must not be re-enabled when loading clears.
  const bodyEl = document.getElementById('summary-modal-body');
  if (bodyEl) {
    for (const btn of bodyEl.querySelectorAll('button')) {
      if (btn.dataset.keepDisabled === '1') {
        btn.disabled = true;
        continue;
      }
      btn.disabled = summaryModalState.loading;
    }
  }
}

// A modal kind can hold an unsaved draft (the context modal's compaction
// window slider) that is written when the user leaves it, whichever way: the
// close button, the backdrop, Escape, or another modal replacing it. A
// re-render of the same kind (Refresh, a socket-driven refresh) is not a leave.
let summaryModalLeave = null;

export function setSummaryModalLeaveHandler(kind, handler) {
  summaryModalLeave = typeof handler === 'function'
    ? { kind: String(kind || '').trim(), handler }
    : null;
}

function runSummaryModalLeave(nextKind = null) {
  const leave = summaryModalLeave;
  if (!leave) return;
  if (nextKind !== null && nextKind === leave.kind) return;
  summaryModalLeave = null;
  try {
    leave.handler();
  } catch (error) {
    console.warn('Summary modal leave handler failed:', error);
  }
}

export function renderSummaryModalContent({ title, subtitle = '', bodyHtml = '', refresh = null, kind = '' }) {
  runSummaryModalLeave(String(kind || '').trim());
  summaryModalState.kind = String(kind || '').trim();
  summaryModalState.refresh = typeof refresh === 'function' ? refresh : null;
  // Lets the stylesheet tell one kind of this shared modal from another.
  const modalEl = document.getElementById('summary-modal');
  if (modalEl?.dataset) modalEl.dataset.kind = summaryModalState.kind;

  const titleEl = document.getElementById('summary-modal-title');
  const subtitleEl = document.getElementById('summary-modal-subtitle');
  const bodyEl = document.getElementById('summary-modal-body');
  const staleModelSaveBtn = document.getElementById('summary-modal-save-models');
  if (staleModelSaveBtn) staleModelSaveBtn.remove();
  if (titleEl) titleEl.textContent = String(title || '').trim() || t('common.action.details', 'Details');
  if (subtitleEl) subtitleEl.textContent = String(subtitle || '').trim();
  if (bodyEl) bodyEl.innerHTML = bodyHtml || '';
  setSummaryModalLoading(false);
}

export function openSummaryModal({ title, subtitle = '', bodyHtml = '', refresh = null, kind = '' }) {
  renderSummaryModalContent({ title, subtitle, bodyHtml, refresh, kind });
  const modal = document.getElementById('summary-modal');
  modal?.classList.add('visible');
  modal?.setAttribute('aria-hidden', 'false');
}

export function closeSummaryModal() {
  runSummaryModalLeave();
  summaryModalState.kind = '';
  summaryModalState.refresh = null;
  summaryModalState.loading = false;
  const modal = document.getElementById('summary-modal');
  modal?.classList.remove('visible');
  modal?.setAttribute('aria-hidden', 'true');
  if (modal?.dataset) delete modal.dataset.kind;
  const titleEl = document.getElementById('summary-modal-title');
  const subtitleEl = document.getElementById('summary-modal-subtitle');
  const bodyEl = document.getElementById('summary-modal-body');
  if (titleEl) titleEl.textContent = t('common.action.details', 'Details');
  if (subtitleEl) subtitleEl.textContent = '';
  if (bodyEl) bodyEl.innerHTML = '';
  setSummaryModalLoading(false);
}

export async function refreshSummaryModal() {
  if (!summaryModalState.refresh || summaryModalState.loading) return;
  setSummaryModalLoading(true);
  try {
    await summaryModalState.refresh();
  } finally {
    setSummaryModalLoading(false);
  }
}

export function normalizeSubagentRunId(value) {
  return String(value || '').trim() || null;
}

export function normalizeSubagentStatus(value) {
  const text = String(value || '').trim().toLowerCase();
  if (['pending', 'processing', 'running', 'completed', 'failed', 'cancelled'].includes(text)) return text;
  return 'running';
}

export function markSubagentCancelInFlight(subagentRunId) {
  const id = normalizeSubagentRunId(subagentRunId);
  if (!id) return false;
  subagentCancelInFlight.add(id);
  return true;
}

export function clearSubagentCancelInFlight(subagentRunId) {
  const id = normalizeSubagentRunId(subagentRunId);
  if (!id) return false;
  return subagentCancelInFlight.delete(id);
}

export function isSubagentCancelInFlight(subagentRunId) {
  const id = normalizeSubagentRunId(subagentRunId);
  return id ? subagentCancelInFlight.has(id) : false;
}

const SUBAGENT_HEADER_FIELDS = ['completedAt', 'model', 'modelInherited', 'subagentType', 'taskId', 'totalTokens', 'background', 'truncated', 'stoppable'];

function subagentHeaderFields(payload, existing) {
  const fields = {};
  for (const name of SUBAGENT_HEADER_FIELDS) {
    const value = payload?.[name];
    fields[name] = value === undefined ? (existing?.[name] ?? null) : value;
  }
  return fields;
}

export function upsertSubagentRun(payload) {
  const subagentRunId = normalizeSubagentRunId(payload?.subagentRunId);
  if (!subagentRunId) return null;

  const existing = subagentRuns.get(subagentRunId);
  const now = new Date().toISOString();
  const entry = {
    subagentRunId,
    messageId: String(payload?.messageId || existing?.messageId || '').trim() || null,
    conversationId: String(payload?.conversationId || existing?.conversationId || '').trim() || null,
    parentSubagentId: normalizeSubagentRunId(payload?.parentSubagentId) || existing?.parentSubagentId || null,
    displayName: String(payload?.displayName || existing?.displayName || '').trim() || null,
    status: nextSubagentStatus({ reported: payload?.status, known: existing?.status, normalize: normalizeSubagentStatus }),
    startedAt: payload?.startedAt || existing?.startedAt || payload?.timestamp || now,
    updatedAt: payload?.updatedAt || payload?.timestamp || now,
    // The run header (relay 0009): what the sub-agent rows and the viewer
    // show. An event that does not name a field keeps the known value.
    ...subagentHeaderFields(payload, existing),
    // Whether `status` came from the relay rather than the default a live
    // lane's first frame starts with.
    statusReported: Boolean(String(payload?.status || '').trim()) || existing?.statusReported === true,
    activities: existing?.activities || [],
    thoughts: existing?.thoughts || [],
    // Cumulative streamed text for this run, replayed when its bubble is
    // (re)built — bubbles can appear after the first stream frame arrives.
    streamText: existing?.streamText || '',
  };

  subagentRuns.set(subagentRunId, entry);
  return entry;
}

export function getSubagentRun(subagentRunId) {
  const id = normalizeSubagentRunId(subagentRunId);
  return id ? subagentRuns.get(id) || null : null;
}

export function getSubagentRunsByMessage(messageId) {
  const id = String(messageId || '').trim();
  if (!id) return [];
  const results = [];
  for (const entry of subagentRuns.values()) {
    if (entry.messageId === id) results.push(entry);
  }
  return results.sort((a, b) => {
    const aTime = parseTimestampMs(a.startedAt);
    const bTime = parseTimestampMs(b.startedAt);
    return aTime - bTime;
  });
}

export function getChildSubagentRuns(parentSubagentId) {
  const id = normalizeSubagentRunId(parentSubagentId);
  if (!id) return [];
  const results = [];
  for (const entry of subagentRuns.values()) {
    if (entry.parentSubagentId === id) results.push(entry);
  }
  return results.sort((a, b) => {
    const aTime = parseTimestampMs(a.startedAt);
    const bTime = parseTimestampMs(b.startedAt);
    return aTime - bTime;
  });
}

export function getRootSubagentRunsByMessage(messageId) {
  const id = String(messageId || '').trim();
  if (!id) return [];
  const results = [];
  for (const entry of subagentRuns.values()) {
    if (entry.messageId === id && !entry.parentSubagentId) {
      results.push(entry);
    }
  }
  return results.sort((a, b) => {
    const aTime = parseTimestampMs(a.startedAt);
    const bTime = parseTimestampMs(b.startedAt);
    return aTime - bTime;
  });
}

export function addSubagentActivity(subagentRunId, activityText) {
  const entry = getSubagentRun(subagentRunId);
  if (!entry) return false;
  const text = String(activityText || '').trim();
  if (!text) return false;
  entry.activities.push({ text, timestamp: new Date().toISOString() });
  return true;
}

export function addSubagentThought(subagentRunId, thoughtPayload) {
  const entry = getSubagentRun(subagentRunId);
  if (!entry) return false;
  const text = String(thoughtPayload?.text || '').trim();
  if (!text) return false;
  entry.thoughts.push({
    reasoningId: String(thoughtPayload?.reasoningId || '').trim() || null,
    text,
    done: !!thoughtPayload?.done,
    timestamp: thoughtPayload?.timestamp || new Date().toISOString(),
  });
  return true;
}

export function setSubagentStreamText(subagentRunId, streamText) {
  const entry = getSubagentRun(subagentRunId);
  if (!entry) return false;
  entry.streamText = String(streamText || '');
  return true;
}

export function clearSubagentRunsForMessage(messageId) {
  const id = String(messageId || '').trim();
  if (!id) return 0;
  let cleared = 0;
  for (const [runId, entry] of subagentRuns.entries()) {
    if (entry.messageId === id) {
      subagentRuns.delete(runId);
      subagentCancelInFlight.delete(runId);
      cleared += 1;
    }
  }
  return cleared;
}

export function clearSubagentRunsForConversation(conversationId) {
  const id = String(conversationId || '').trim();
  if (!id) return 0;
  let cleared = 0;
  for (const [runId, entry] of subagentRuns.entries()) {
    if (entry.conversationId === id) {
      subagentRuns.delete(runId);
      subagentCancelInFlight.delete(runId);
      cleared += 1;
    }
  }
  return cleared;
}
