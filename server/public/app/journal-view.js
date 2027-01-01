import {
  conversations,
  currentConvId,
  workspaceRootPath,
  defaultSessionWorkspaceRootPath,
  getConversationCurrentWorkspaceRootPath,
  getRecentWorkspaceRoots,
  fmtDate,
  parseTimestampMs,
  escHtml,
  repoBrowserState,
  getSessionWorkerState,
  sessionWorkerStates,
  resolveConversationUiState,
  setCurrentConv,
  showTransientRelayNotice,
  updateSessionPill,
  updateCompactButton,
  closeSidebar,
  collapseSidebarAfterListPick,
  applyContextUsageBar,
  isPhoneComposerViewport,
  releaseComposerFocusAfterSend,
  saveConversationScrollTop,
  loadConversationReadingAnchor,
  saveConversationReadingAnchor,
  isMessagesNearBottom,
  IS_SHARED_VIEW,
  openSummaryModal,
  closeSummaryModal,
  setSummaryModalLeaveHandler,
  conversationGroups,
  mergeConversationGroups,
  forgetKeptEmptyConversationGroups,
  readConversationGroupFoldChoices,
  pruneConversationGroups,
  hasSessionWorkerStatus,
  setConversationGroupFoldChoice,
  setConversationGroupFoldChoices,
  hasPendingUserMessageForConversation,
} from './store.js';
import { t, tp } from './i18n-core.mjs';
import { archiveConfirmationFor } from './archive-confirm.mjs';
import { ownSendMark, ownSendSinceOpen, relayRowsOf, withFloatingRowsOf, withOwnSends } from './own-sends-since-open.mjs';
import { arrangeConversationList, conversationGroupPosition, groupPickerChoices, parseConversationTimeMs, whenStillShown } from './conversation-group-order.mjs';
import { describeDragItems, dropAnnouncement, groupMoveStep } from './conversation-group-drag.mjs';
import { bindConversationListDrag } from './conversation-list-drag.mjs';
import { announceConversationList, flashConversationRow } from './conversation-list-feedback.mjs';
import { botSessionMenuItems } from './bot-session-menu.mjs';
import { applyFetchedTurnStateToConversation } from './conversation-turn-state.mjs';
import { mergeConversationRecord } from './conversation-record-merge.mjs';
import {
  groupActivityText,
  groupIsActive,
  groupSessionCountText,
  groupSummaryText,
  groupTitleTone,
  memberStateClass,
  memberTone,
  resolveGroupFold,
  summarizeGroupMembers,
  toggledGroupFoldChoice,
} from './conversation-group-state.mjs';
import {
  loadConversations as loadConversationsApi,
  loadConversation,
  readableServerError,
  deleteConversation as deleteConversationApi,
  archiveConversation as archiveConversationApi,
  unarchiveConversation as unarchiveConversationApi,
  createConversationGroup as createConversationGroupApi, listConversationGroups as listConversationGroupsApi,
  renameConversationGroup as renameConversationGroupApi,
  moveConversationToGroup as moveConversationToGroupApi,
  placeConversationInGroup as placeConversationInGroupApi,
  removeConversationFromGroup as removeConversationFromGroupApi,
  dissolveConversationGroup as dissolveConversationGroupApi,
  archiveConversationGroup as archiveConversationGroupApi,
  stopConversationGroup as stopConversationGroupApi,
  bootstrapConversationSession,
  scheduleContextUsageRefresh,
  loadModelCatalog,
  loadGitRemote,
  loadClaudeCloudBranches,
  loadClaudeCloudRepos,
} from './api-client.js';
import { loadNewChatPayloads } from './new-chat-payloads.mjs';
import { isSetupRequired, updateProviderReadinessInputs } from './provider-readiness.mjs';
import { newChatProviderOptions, preselectedNewChatProvider, readLastNewChatProvider, rememberNewChatProvider } from './new-chat-providers.mjs';
import { SETUP_TEXT } from './no-conversation-state.mjs';
import { openSettingsModal } from './settings-modal.js';
import { newChatClaudeApiRefusalActions, newChatOpenAIApiRefusalActions } from './relay-error-ctas.mjs'; import { isModelBridgeKind } from './model-bridge-kinds.mjs';
import { newChatProviderHelpText } from './new-chat-provider-help.mjs';
import { newChatImportProviderOptions, readProjectImportRequest, showNewConversationClaudeApiRefusal, showProjectImportRefusal, syncProjectImportModal } from './project-import-ui.js';
import { captureReadingBlock, restoreReadingBlock } from './transcript-viewport-anchor.mjs';
import { runRelayErrorCta, renderMessages, renderNoConversationState, restoreInFlightThinking, focusConversationMessageById, noteTranscriptJump, getTranscriptJumpEpoch, getTranscriptLiveRowEpoch, flushConversationDraft, hydrateConversationDraft, beginConversationDraftSwitch, isDraftSavePending, openStopTurnConfirmationForConversation, conversationHasActiveTurn, captureConversationReadingAnchor, restoreConversationReadingAnchor, detachConversationWindowFromTail, mergeMessagesIntoTranscript, isConversationWindowAtTail } from './conversation-view.js';
import { mergeTailPage } from './transcript-reading-anchor.mjs';
import { readWindowRetention } from './conversation-window-retention.mjs';
import { MENU_SEPARATOR, bindLongPress, closeContextMenu, openContextMenu } from './context-menu.mjs';
import { getUiScale } from './font-scaling.js';
import {
  isBackgroundTasksSnapshotCurrent,
  setBackgroundTasksConversation,
  setConversationBackgroundTasks,
  setConversationEndedBackgroundTasks,
  setConversationTaskStallMinutes,
} from './background-tasks-view.mjs';
import { setConversationPins, setPinsConversation } from './pinned-messages-view.mjs';
import { setQuestionsConversation } from './questions-panel-ui.js';
import { setConversationHiddenMessages, setHiddenMessagesConversation } from './hidden-messages-view.mjs';
import { setUsageLimitConversation } from './usage-limit-ui.js';
import { mergeConversationPreviews } from './preview-cards.mjs';
import { loadRelayQuestions, getPendingQuestionCountsByConversation } from './ask-user-view.js';
import { loadRelayBoards } from './relay-board-view.js';
import { clearAttachments, setRepoBrowserSessionInfo, loadRepoBrowserTree, getRepoBrowserLaunchCwdPath, openRepoBrowserForCwdPick } from './attachments-view.js';
import { buildKnownCwdOptions, normalizeKnownCwdPath } from './known-cwd-options.mjs';
import { shouldApplyConversationLoad } from './activity-replay-state.mjs';
import { conversationPayloadCache, payloadHasMoreOlder, windowPageInfo } from './conversation-payload-cache.mjs';
import { createHeldDetailsStore } from './held-details.mjs';

// The finished replies' details this page holds of the open conversation
// (the live poll's `heldDetails`, held-details.mjs).
export const heldDetailsStore = createHeldDetailsStore();
import { loadKeepingLiveRows, shouldKeepTranscriptOnReload } from './transcript-reload-freshness.mjs';
import { createInfiniteLoader } from './infinite-loader.js';
import {
  newConversationContextTierState,
  preselectNewConversationModel,
  newChatModelStorageKey,
  NO_MODELS_TEXT,
  resolvePreferredReasoningEffort,
} from './new-conversation-model-choice.mjs';
import {
  normalizePickerProvider as normalizeNewConversationProviderType,
  pickerEffortChoices,
  pickerEffortLabel,
  pickerModelChoices,
} from './provider-model-picker.mjs';
import { rememberImageComposerValues } from './image-composer-ui.js';
import { isNewChatImageProvider, newChatBootstrapProviderType, newChatImageSizes } from './image-provider-ui.mjs';
import {
  conversationProviderIndicatorKey,
  conversationProviderIndicatorLabel,
} from './conversation-provider-indicator.mjs';
import { archiveCardsBody, askAboutOpenCards, getInboxWaitingConversationIds } from './inbox-ui.js';
import { leaveViewsForTranscript } from './main-views.js';
import { decorateGroupProjectLines, projectGroupMenuItems } from './projects-ui.js';
import {
  CLAUDE_CLOUD_PROVIDER,
  buildCloudSourceWarnings,
  cloudBootstrapErrorModel,
  cloudFolderStatusText,
  cloudRepoAccess,
  cloudRepoSuggestionMeta,
  filterCloudBranchSuggestions,
  filterCloudRepoSuggestions,
  isClaudeCloudConversation,
  newChatRowVisibility,
  normalizeCloudRepoInput,
  resolveCloudSourceAutoFill,
  validateCloudSourceInputs,
} from './claude-cloud-ui.mjs';
import { cloudSuggestionListNodes } from './new-chat-cloud-suggest-list.mjs';
import { bootstrappedConversationRow, withBootstrappedRow } from './conversation-preferences.mjs';
import { conversationOriginInfo } from './remote-relay-origin-view.mjs';
import { pipelinePillHtml, pipelinePillModel } from './pipeline-active-pill.mjs';
import { idleStopMarkerHtml } from './keep-awake-control.mjs';
import { relayEventWatchedInfoText } from './relay-event-subscriptions-ui.js';
import { relayScheduleInfoText } from './relay-schedules-ui.js';
import {
  noteConversationCleared,
  noteConversationGone,
  noteConversationMissing,
  noteConversationShown,
  syncSessionDocumentTitle,
} from './session-history-ui.js';
import {
  normalizeConversationFilter,
  conversationMatchesFilter,
  filterConversations,
  drainRemainingPages,
  describeFilterMatchCount,
  estimateRelayNowMs,
  noteActivityFirstSeen,
  noteMissingChase,
  isConversationActive,
  nextActiveWindowEdgeMs,
  activeFilterNeedsMorePages,
  readActiveFilterSetting,
  writeActiveFilterSetting,
  describeActiveMatchCount,
} from './conversation-list-filter.mjs';
import { activeWindowMs, initActiveWindowSlider, syncActiveFilterControls } from './active-window-slider.mjs';
import { conversationOpenedByPerson, noteOpen, overtakenOpen } from './conversation-open-order.mjs';

const LOCAL_PROCESSING_STALE_MS = 5 * 60 * 1000;
const CONVERSATION_LIST_PAGE_SIZE = 40;
const REASONING_STORAGE_KEY = 'copilot_selected_reasoning_effort';
// Shared with the composer (bootstrap.js). The modal used to read and write its
// own 'copilot_model' key, so a New Chat selection never reached the composer.
// (bootstrap.js migrates the old key on startup.)
const MODEL_STORAGE_KEY = 'copilot_selected_model';
const MODE_STORAGE_KEY = 'copilot_selected_mode';
// Claude 1M-context ids are stored as "model[1m]"; the modal only offers base ids.
const CLAUDE_LONG_CONTEXT_PATTERN = /\[1m\]$/i;
const OPENAI_IMAGE_SIZE_STORAGE_KEY = 'copilot_openai_image_size';
const NEW_CHAT_CWD_STORAGE_KEY = 'copilot_new_chat_cwd';
const NEW_CHAT_CUSTOM_CWD_VALUE = '__custom__';
const CONV_FILTER_DEBOUNCE_MS = 220;
let lastConvListHtml = '';
// The list as last rendered, as drag items (conversation-group-drag.mjs).
let lastConvListDragItems = [];
// While a row is lifted or dragged the list is not re-rendered: what arrives
// meanwhile is applied to the records and drawn once the row is let go.
let convListRenderHeld = false;
let convListRenderDeferred = false;
// Groups held open without a stored choice: unfolded by hovering a drag over
// them, or the target of a drop. Until the page reloads or the user folds them.
const convListTransientOpenGroups = new Set();
let conversationListFilterText = '';
let conversationFilterDrainActive = false;
let conversationFilterGeneration = 0;
// The 🔥 toggle (active sessions only), kept per browser. One timer waits for
// the next row to age out of the window; `activeFilterDrainKey` is what the
// last page drain for it was started on (initConversationFilter, below).
let conversationListActiveOnly = readActiveFilterSetting();
let activeFilterEdgeTimer = null;
let activeFilterEdgeAt = 0;
let activeFilterDrainKey = '';
// The chase for active sessions no loaded page holds (noteMissingChase), and
// the ids it gave up on: not chased again until 🔥 is switched on anew.
let activeFilterChase = null;
const activeFilterAbandonedIds = new Set();
// Rows passing 🔥 (and the title filter), as last painted: the count, the status.
let lastFilteredRowCount = 0;
// Until the first page of the list has arrived, 🔥 says it is loading rather
// than "Nothing active right now".
let conversationListFirstPageLoaded = false;
let openConversationVersion = 0;
let newConversationInFlight = false;

// New Chat stays in flight until the created conversation is open, which takes
// a sidebar refresh and a full message load. The button has to say so: it used
// to look enabled the whole time while silently ignoring clicks.
function setNewConversationInFlight(inFlight) {
  newConversationInFlight = inFlight;
  const button = document.getElementById('new-conv-btn');
  if (!button) return;
  button.disabled = inFlight;
  if (inFlight) button.setAttribute('aria-busy', 'true');
  else button.removeAttribute('aria-busy');
}
let newConversationCatalogCache = null;
let newConversationOpenAISettingsCache = null;
let newConversationClaudeSettingsCache = null;
let newConversationCursorSettingsCache = null;
let newConversationGrokSettingsCache = null;
let newConversationDeepSeekSettingsCache = null;
let newConversationGeminiPlanSettingsCache = null; let newConversationOpenAICodexSettingsCache = null; let newConversationCodexPlanSettingsCache = null;
let newConversationClaudeApiSettingsCache = null;
let newConversationOpenAIApiSettingsCache = null; let newConversationGeminiApiSettingsCache = null;
let newConversationClaudeCloudSettingsCache = null;
// Claude Cloud fields of the New Chat modal: what the selected folder's git
// remote said, and what was written into Repository/Branch from it (so a later
// lookup can tell its own fill from something the user typed).
const NEW_CHAT_CLOUD_LOOKUP_DEBOUNCE_MS = 350;
let newConversationCloudRemote = null;
let newConversationCloudLookupFailed = false;
let newConversationCloudLookupFolder = null;
let newConversationCloudAutoFill = null;
let newConversationCloudLookupSeq = 0;
let newConversationCloudLookupTimer = null;
// Suggestions under the two fields: the repositories the Claude GitHub app
// can reach plus the ones used in earlier cloud chats here (one read per
// open), and the branches of the repository in the field (read when it
// changes). `branchAutoFill` is what a folder lookup or a pick wrote into
// Branch, so a later pick may replace it while a typed branch stays.
let newConversationCloudRepoList = null;
let newConversationCloudRepoListPromise = null;
let newConversationCloudBranchList = null;
let newConversationCloudBranchSeq = 0;
let newConversationCloudBranchTimer = null;
let newConversationCloudBranchAutoFill = '';
const newConversationCloudSuggestActive = { repo: -1, branch: -1 };
const NEW_CHAT_CLOUD_SUGGEST_BLUR_MS = 150;
// Rows the fetches since the last page-one refresh brought (refreshLoadedConversations).
let conversationRowsFetchedSinceRefresh = 0;
let conversationListBoundaryCheckFrame = 0;
let conversationListAutoLoadBlockedUntil = 0;
let conversationListPaginationState = {
  hasMore: false,
  nextCursor: null,
  hasPrefetchedPage: false,
  isLoading: false,
  isPrefetching: false,
  hasLoadedOlderPages: false,
};

function upsertConversationRecord(record) {
  const id = String(record?.id || '').trim();
  if (!id) return false;
  const hadExistingRecord = !!conversations[id];
  conversations[id] = mergeConversationRecord(conversations[id], record, { draftSaving: isDraftSavePending(id) });
  // The relay's view of the session (state and live task set) is the truth
  // whenever a payload arrives; the events move it forward in between.
  applyFetchedTurnStateToConversation(conversations[id], record);
  return !hadExistingRecord;
}

function getConversationListElement() {
  return document.getElementById('conv-list');
}

function getConversationListBoundaryDistance() {
  const el = getConversationListElement();
  if (!el) return Number.POSITIVE_INFINITY;
  return Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop);
}

function scheduleConversationListBoundaryCheck() {
  if (conversationListBoundaryCheckFrame) return;
  conversationListBoundaryCheckFrame = requestAnimationFrame(() => {
    conversationListBoundaryCheckFrame = 0;
    if (Date.now() < conversationListAutoLoadBlockedUntil) return;
    // Under 🔥 a short list must not pull page after page: its own drain
    // loads what the active sessions need (conversationListNeedsDrain).
    if (isActiveFilterApplied()) return;
    void conversationListLoader.handleBoundaryDistance(getConversationListBoundaryDistance());
  });
}

function applyConversationPage(items = []) {
  for (const conversation of Array.isArray(items) ? items : []) {
    upsertConversationRecord(conversation);
  }
  renderConvList();
  updateCompactButton();
  scheduleConversationListBoundaryCheck();
}

const conversationListLoader = createInfiniteLoader({
  fetchPage: async (cursor) => {
    const response = await loadConversationsApi({
      limit: CONVERSATION_LIST_PAGE_SIZE,
      beforeConversationId: String(cursor?.beforeConversationId || '').trim(),
      beforeUpdatedAt: String(cursor?.beforeUpdatedAt || '').trim(),
      archived: conversationListArchivedView ? 'only' : '',
    });
    if (!response) throw new Error('Could not load conversations');
    mergeConversationGroups(response.groups);
    return {
      items: response.conversations || [],
      hasMore: !!response.pageInfo?.hasMore,
      nextCursor: response.pageInfo?.nextCursor || null,
    };
  },
  applyPage: async (page) => {
    applyConversationPage(page.items);
    conversationRowsFetchedSinceRefresh += Array.isArray(page.items) ? page.items.length : 0;
    conversationListPaginationState.hasLoadedOlderPages = true;
  },
  onError: (error) => {
    conversationListAutoLoadBlockedUntil = Date.now() + 2000;
    console.error('Conversation list paging failed:', error);
  },
  onStateChange: (state) => {
    conversationListPaginationState = {
      ...conversationListPaginationState,
      ...state,
    };
    renderConvList();
  },
});

function resetConversationListPageState(pageInfo = null, { preserveProgress = false } = {}) {
  const currentState = conversationListLoader.getState();
  const nextState = preserveProgress && conversationListPaginationState.hasLoadedOlderPages
    ? currentState
    : {
        hasMore: !!pageInfo?.hasMore,
        nextCursor: pageInfo?.nextCursor || null,
      };
  if (!preserveProgress) {
    conversationListPaginationState.hasLoadedOlderPages = false;
  }
  conversationListAutoLoadBlockedUntil = 0;
  conversationListLoader.reset(nextState);
  scheduleConversationListBoundaryCheck();
}

const LIVE_WORKER_STATUSES = new Set(['starting', 'ready', 'processing']);

/** A worker entry from the status poll that stands for a live process. */
function isWorkerStateLive(workerState) {
  return !!workerState && LIVE_WORKER_STATUSES.has(String(workerState?.status || '').trim().toLowerCase());
}

function isConversationProcessing(conversation, workerState) {
  const workerStatus = String(workerState?.status || '').trim().toLowerCase();
  if (workerStatus === 'processing') return true;
  const localTurnStatus = String(conversation?.localTurnStatus || '').trim().toLowerCase();
  if (localTurnStatus === 'processing') {
    const updatedAtMs = Number(conversation?.localTurnStatusUpdatedAt || 0);
    if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0 || (Date.now() - updatedAtMs) < LOCAL_PROCESSING_STALE_MS) {
      return true;
    }
  }
  const runtimeStatus = String(
    conversation?.runtimeSessionStatus
    || conversation?.runtime_session_status
    || conversation?.status
    || '',
  ).trim().toLowerCase();
  return runtimeStatus === 'processing';
}

// `openLast: false` when the address names the conversation to open instead.
export async function loadConversations({ openLast = true } = {}) {
  await refreshConversations({ preservePagination: false });
  const lastId = openLast ? localStorage.getItem('copilot_last_conv') : '';
  if (lastId && !conversationOpenedByPerson()) await openConversation(lastId, { restoreScroll: true, history: 'replace', automatic: true });
}

export async function refreshConversations(options = {}) {
  const preservePagination = options?.preservePagination !== false;
  const r = await loadConversationsApi({
    limit: CONVERSATION_LIST_PAGE_SIZE,
    archived: conversationListArchivedView ? 'only' : '',
  });
  if (!r) return;
  if (Array.isArray(r.knownConversationIds)) {
    const knownConversationIds = new Set(
      r.knownConversationIds
        .map((id) => String(id || '').trim())
        .filter(Boolean),
    );
    for (const id of Object.keys(conversations)) {
      if (!knownConversationIds.has(id)) delete conversations[id];
    }
  }
  // The owner's kept empty groups come with the first page only: the page
  // names the ones still kept.
  forgetKeptEmptyConversationGroups();
  mergeConversationGroups(r.groups);
  conversationListFirstPageLoaded = true;
  applyConversationPage(r.conversations || []);
  conversationRowsFetchedSinceRefresh = Array.isArray(r.conversations) ? r.conversations.length : 0;
  // A group no loaded row belongs to any more (dissolved, or its rows left)
  // is forgotten: the picker offers the groups that exist.
  pruneConversationGroups(Object.values(conversations).map((conversation) => conversation?.groupId));
  resetConversationListPageState(r.pageInfo || null, {
    preserveProgress: preservePagination,
  });
  renderConvList();
  // With nothing open the transcript's screen depends on whether chats exist.
  if (!currentConvId) renderNoConversationState();
  updateCompactButton();
  // A reset bumps the loader version, which aborts any in-flight filter drain;
  // restart it so an active filter keeps covering the unloaded pages. The
  // cursor is back on page one: the 🔥 chase counts its pages afresh (the ids
  // it gave up on stay given up).
  activeFilterChase = null;
  if (conversationListNeedsDrain()) {
    void drainConversationListForFilter();
  }
}

/**
 * Fetches every loaded page again: page one, then as many older pages as
 * the list had, so a change on a row far down the list (a group action on
 * an old chat, a reconnect) shows without a reload. One refresh runs at a
 * time: a call while one runs marks it to run once more afterwards, so the
 * last state always lands and two refreshes never interleave their pages.
 */
let loadedConversationsRefreshRunning = null;
let loadedConversationsRefreshAgain = false;
export function refreshLoadedConversations() {
  if (loadedConversationsRefreshRunning) {
    loadedConversationsRefreshAgain = true;
    return loadedConversationsRefreshRunning;
  }
  loadedConversationsRefreshRunning = (async () => {
    try {
      do {
        loadedConversationsRefreshAgain = false;
        await refreshLoadedConversationsOnce();
      } while (loadedConversationsRefreshAgain);
    } finally {
      loadedConversationsRefreshRunning = null;
    }
  })();
  return loadedConversationsRefreshRunning;
}

async function refreshLoadedConversationsOnce() {
  const loadedBefore = Object.values(conversations)
    .filter((conversation) => (conversation?.archived === true) === conversationListArchivedView).length;
  // Rows of pages not fetched again stay in the map as they were, so the
  // pages are counted by what the fetches bring, not by what the map holds.
  await refreshConversations({ preservePagination: false });
  let guard = 0;
  while (conversationRowsFetchedSinceRefresh < loadedBefore && conversationListLoader.getState().hasMore && guard < 50) {
    guard += 1;
    const before = conversationRowsFetchedSinceRefresh;
    await conversationListLoader.loadMore();
    if (conversationRowsFetchedSinceRefresh === before) break;
  }
  pruneConversationGroups(Object.values(conversations).map((conversation) => conversation?.groupId));
  renderConvList();
}

// Several events within a moment (a group action touches its members one by
// one) give one refresh.
const LOADED_REFRESH_COALESCE_MS = 150;
let loadedConversationsRefreshTimer = null;
export function scheduleLoadedConversationsRefresh() {
  if (loadedConversationsRefreshTimer) return;
  loadedConversationsRefreshTimer = setTimeout(() => {
    loadedConversationsRefreshTimer = null;
    refreshLoadedConversations().catch(() => {});
  }, LOADED_REFRESH_COALESCE_MS);
}

/**
 * A `conversation_group_changed` event. What it carries is applied in
 * place: the group's summary (or its end) and the named conversations'
 * membership. A fetch is scheduled only when the event names a conversation
 * this page has not loaded (it may now belong under a loaded head), or
 * carries no detail (an older relay).
 */
export function applyConversationGroupEvent(payload) {
  const groupId = String(payload?.groupId || '').trim();
  const memberships = payload?.memberships && typeof payload.memberships === 'object' ? payload.memberships : null;
  if (!groupId || !memberships) {
    scheduleLoadedConversationsRefresh();
    return 'fetch';
  }
  if (payload.group && typeof payload.group === 'object') {
    mergeConversationGroups({ [groupId]: payload.group });
  } else {
    delete conversationGroups[groupId];
  }
  let needsFetch = false;
  for (const [conversationId, membership] of Object.entries(memberships)) {
    const record = conversations[conversationId];
    if (!record) {
      needsFetch = true;
      continue;
    }
    record.groupId = membership?.groupId ? String(membership.groupId) : null;
    record.groupRole = record.groupId ? (membership?.role === 'head' ? 'head' : 'member') : null;
    if (!record.groupId) record.groupPosition = null;
  }
  applyConversationGroupPositions(payload.positions);
  pruneConversationGroups(Object.values(conversations).map((conversation) => conversation?.groupId));
  renderConvList();
  if (pendingConvRowFlash && Date.now() < pendingConvRowFlash.until && Object.hasOwn(memberships, pendingConvRowFlash.id)) {
    flashConversationRow(pendingConvRowFlash.id);
    pendingConvRowFlash = null;
  }
  if (needsFetch) scheduleLoadedConversationsRefresh();
  return needsFetch ? 'fetch' : 'in-place';
}

/**
 * The hand order of a group's rows (`{ [conversationId]: number | null }`),
 * as the relay announces it. An older relay sends none.
 */
function applyConversationGroupPositions(positions) {
  if (!positions || typeof positions !== 'object') return;
  for (const [conversationId, position] of Object.entries(positions)) {
    const record = conversations[conversationId];
    if (!record) continue;
    record.groupPosition = conversationGroupPosition({ groupPosition: position });
  }
}

/**
 * A sidebar row's state: its colour (green is 'ready') and whether it works
 * (a turn or background work), which keeps a ready title bright green.
 */
function conversationRowState(conversation, pendingByConversation = getPendingQuestionCountsByConversation()) {
  const pendingCount = Number(pendingByConversation[conversation?.id] || 0);
  const sdkSessionId = String(conversation?.sdkSessionId || '').trim();
  const workerState = sdkSessionId ? getSessionWorkerState(sdkSessionId) : null;
  const visualState = resolveConversationUiState({
    conversation,
    workerState,
    hasPendingQuestion: pendingCount > 0,
  });
  const processing = isConversationProcessing(conversation, workerState)
    || String(conversation?.sessionState || '').trim() === 'running_turn';
  // Background work lives in the session's worker: once the worker status is
  // known, a session without a live worker has none, whatever the last
  // event or fetch said (the worker was killed, or the relay restarted).
  let sessionState = String(conversation?.sessionState || '').trim();
  if (sessionState === 'background_only' && hasSessionWorkerStatus() && !isWorkerStateLive(workerState)) sessionState = 'idle';
  const memberState = memberStateClass({
    pendingCount,
    visualState,
    processing,
    activeTurn: conversation?.activeTurn === true,
    sessionState,
  });
  return {
    visualState,
    processing,
    working: processing || sessionState === 'background_only',
    pendingCount,
    // A turn or background work, whether or not a card waits in it: what
    // "Stop all running" acts on, and what keeps an archive from it.
    live: processing || pendingCount > 0 || conversation?.activeTurn === true || sessionState === 'running_turn' || sessionState === 'background_only',
    // The member class the group's head row sums up (conversation-group-state.mjs).
    memberState,
    // Its colour in the group's name.
    tone: memberTone({ memberState, visualState }),
  };
}

/** Whether the conversation works now: the chat header's title follows the row's. */
export function isConversationWorking(conversation) {
  return !!conversation && conversationRowState(conversation).working;
}

/** The group's head and its name for the picker and the menus. */
function groupDisplayName(groupId) {
  const info = conversationGroups[groupId] || null;
  const head = info?.parentConversationId ? conversations[info.parentConversationId] : null;
  return String(info?.name || head?.title || info?.displayName || '').trim() || t('journal.group.fallbackName', 'Group');
}

/** A synthetic head's meta line: when its newest row was active, and how many rows it has. */
function groupMetaText(group, summary) {
  const ms = Number(group?.activityMs) || 0;
  const when = ms > 0 ? fmtDate(new Date(ms).toISOString()) : '';
  const count = groupSessionCountText(summary?.count || 0);
  return when ? `${when} · ${count}` : count;
}

/** The loaded rows of a group, in the current view and across it. */
function groupMemberRows(groupId, { inViewOnly = true } = {}) {
  return Object.values(conversations).filter((conversation) => String(conversation?.groupId || '') === groupId
    && (!inViewOnly || (conversation?.archived === true) === conversationListArchivedView));
}

/**
 * What a head row shows for its group: the classes of every row in it, the
 * head included (the menu's "Archive group (N)" and "Stop all running (N)"
 * count the same rows), their summary, the colour of the group's name, and
 * the first row a waiting card sits in.
 */
function describeGroupForHead(group, viewOf) {
  const rows = group.head ? [group.head, ...group.members] : [...group.members];
  const states = rows.map((row) => viewOf(row).memberState);
  const summary = summarizeGroupMembers(states);
  const titleTone = groupTitleTone(rows.map((row) => viewOf(row).tone));
  const firstWaiting = rows.find((row) => viewOf(row).memberState === 'waiting') || null;
  return { summary, titleTone, firstWaiting, forcedOpen: false };
}

export function renderConvList() {
  if (convListRenderHeld) {
    convListRenderDeferred = true;
    return;
  }
  paintConvList();
}

function holdConvListRender(held) {
  convListRenderHeld = held === true;
  if (convListRenderHeld || !convListRenderDeferred) return;
  convListRenderDeferred = false;
  paintConvList();
}

function paintConvList() {
  const list = document.getElementById('conv-list');
  const activeFilter = normalizeConversationFilter(conversationListFilterText);
  // The live list and the Archived view are two views of the same records.
  const inView = Object.values(conversations).filter((conversation) => (conversation?.archived === true) === conversationListArchivedView);
  const pendingByConversation = getPendingQuestionCountsByConversation();
  const rowViews = new Map();
  const viewOf = (conversation) => {
    const id = String(conversation?.id || '');
    if (!rowViews.has(id)) rowViews.set(id, conversationRowState(conversation, pendingByConversation));
    return rowViews.get(id);
  };
  const foldChoices = readConversationGroupFoldChoices({ archived: conversationListArchivedView });
  const groupDescriptions = new Map();
  const groupNameMatchesText = (info) => conversationMatchesFilter({ title: info?.displayName || info?.name }, activeFilter);
  // 🔥: a row shows when it is active and (with a title filter as well) its
  // title or its group's name matches; under a group only the active rows
  // show, the head as context.
  const activeOnly = isActiveFilterApplied();
  const now = Date.now();
  const windowMs = activeWindowMs();
  const inboxWaiting = activeOnly ? getInboxWaitingConversationIds() : null;
  // A relay time ahead of this clock counts from when it was first seen.
  if (activeOnly) for (const row of inView) noteActivityFirstSeen(row, now);
  const isActive = (row) => {
    const view = viewOf(row);
    return isConversationActive(row, {
      working: conversationWorksForActiveFilter(row, view),
      waiting: view.pendingCount > 0 || inboxWaiting.has(String(row?.id || '')),
      now,
      windowMs,
    });
  };
  const textMatches = (row) => !activeFilter
    || conversationMatchesFilter(row, activeFilter)
    || (!!row?.groupId && groupNameMatchesText(conversationGroups[row.groupId]));
  const anyFilter = !!activeFilter || activeOnly;
  const rowMatches = activeOnly
    ? (row) => textMatches(row) && isActive(row)
    : (activeFilter ? (row) => conversationMatchesFilter(row, activeFilter) : null);
  // Groups order with the same rules the list route pages by; a group is
  // folded once nothing in it runs or waits, unless the user chose otherwise.
  // A folded group still shows the open conversation under its head.
  const items = arrangeConversationList(inView, conversationGroups, {
    matches: rowMatches,
    groupNameMatches: activeFilter && !activeOnly ? groupNameMatchesText : null,
    membersMustMatch: activeOnly,
    // An owner's group an agent emptied shows in the live list, empty.
    emptyGroups: !conversationListArchivedView,
    keepVisibleId: currentConvId || null,
    isOpen: (groupId, group) => {
      const described = describeGroupForHead(group, viewOf);
      // Open whatever the choice: the fold button then says so and does nothing.
      described.forcedOpen = anyFilter;
      groupDescriptions.set(groupId, described);
      if (convListTransientOpenGroups.has(groupId)) return true;
      return resolveGroupFold({
        choice: foldChoices[groupId] || null,
        active: groupIsActive(described.summary),
        filterActive: anyFilter,
      });
    },
  });
  // Counted only for 🔥: the title filter alone shows no count.
  lastFilteredRowCount = activeOnly ? inView.filter(rowMatches).length : 0;
  syncActiveFilterButton(lastFilteredRowCount);
  scheduleActiveFilterEdge(activeOnly ? nextActiveWindowEdgeMs(inView, { now, windowMs }) : 0);
  if (activeOnly) queueMicrotask(maybeDrainForActiveFilter);
  lastConvListDragItems = describeDragItems(items);
  syncConversationGroupsFoldAllButton(items, anyFilter);
  const footerHtml = (() => {
    if (anyFilter) {
      // While a filter is active the drain loads older pages by itself; a
      // "scroll for more" hint would point at a gesture that does nothing, and
      // "Searching…" must only show while something is actually loading.
      return (conversationFilterDrainActive || conversationListPaginationState.isLoading)
        ? `<div class="conv-list-footer">${t('journal.list.searchingOlder', 'Searching older conversations…')}</div>`
        : '';
    }
    if (conversationListPaginationState.isLoading) {
      return `<div class="conv-list-footer">${t('journal.list.loadingOlder', 'Loading older conversations…')}</div>`;
    }
    if (conversationListPaginationState.hasMore || conversationListPaginationState.isPrefetching) {
      return `<div class="conv-list-footer">${t('journal.list.scrollForOlder', 'Scroll for older conversations')}</div>`;
    }
    return '';
  })();
  if (items.length === 0) {
    if (activeOnly && !conversationListFirstPageLoaded) {
      // The list has not arrived yet: no "Nothing active" before it has.
      list.innerHTML = `<div class="conv-active-empty conv-active-loading">${t('journal.list.loading', 'Loading conversations…')}</div>`;
      lastConvListHtml = '';
      return;
    }
    if (activeOnly) {
      // 🔥 on and nothing passes: say so, with the way back to the whole list.
      const emptyText = activeFilter ? t('journal.active.noneMatch', 'No active sessions match your filter') : t('journal.active.none', 'Nothing active right now');
      list.innerHTML = `<div class="conv-active-empty"><div>${emptyText}</div><button type="button" class="conv-active-empty-off" data-active-filter-off="1">${t('journal.active.showAll', 'Show all sessions')}</button></div>${footerHtml}`;
      lastConvListHtml = '';
      scheduleConversationListBoundaryCheck();
      return;
    }
    const emptyText = activeFilter && inView.length > 0
      ? t('journal.list.noneMatch', 'No conversations match your filter')
      : (conversationListArchivedView ? t('journal.list.noneArchived', 'No archived conversations') : t('journal.list.none', 'No conversations yet'));
    list.innerHTML = `<div style="padding:calc(6px * var(--ui-scale)) calc(7px * var(--ui-scale));color:var(--muted);font-size:0.85rem;text-align:center">${emptyText}</div>${footerHtml}`;
    lastConvListHtml = '';
    scheduleConversationListBoundaryCheck();
    return;
  }
  // The head row's pill: the member count and what the members are doing;
  // while folded, its "waiting" part opens the member the card sits in.
  // withCount: false on a synthetic head, whose meta line says the count.
  const groupPillHtml = (item, { withCount = true } = {}) => {
    const described = groupDescriptions.get(item.group.id) || describeGroupForHead(item.group, viewOf);
    const text = withCount ? groupSummaryText(described.summary) : groupActivityText(described.summary);
    if (!text) return '';
    const waitingId = described.firstWaiting ? String(described.firstWaiting.id) : '';
    // Inline like the row's own buttons: the row's click handler must not
    // run (it would open the head and re-render the list first).
    // The full text is the title: a narrow sidebar shortens the pill with an ellipsis.
    const title = waitingId ? t('journal.group.pillWaitingTitle', '{summary} · open the session that is waiting for you', { summary: text }) : text;
    return `<span class="conv-group-summary conv-group-summary-${described.summary.strongest}" title="${escHtml(title)}"${waitingId ? ` data-open-waiting="${escHtml(waitingId)}" role="button" tabindex="0" onclick="event.stopPropagation();openConversation('${escHtml(waitingId)}',{fromList:true})"` : ''}>${escHtml(text)}</span>`;
  };
  const foldButtonHtml = (item) => {
    const forced = (groupDescriptions.get(item.group.id) || {}).forcedOpen === true || item.group.contextOnly === true || anyFilter;
    const label = forced
      ? t('journal.group.openWhileFilter', 'Open while the filter is on')
      : (item.group.open ? t('journal.group.fold', 'Fold group') : t('journal.group.unfold', 'Unfold group'));
    return `<button class="conv-group-fold" type="button" data-group-fold="${escHtml(item.group.id)}" aria-expanded="${item.group.open ? 'true' : 'false'}" aria-label="${escHtml(label)}" title="${escHtml(label)}"${forced ? ' disabled' : ''} onclick="toggleConversationGroupFold(event,'${escHtml(item.group.id)}')"><span class="conv-group-chevron${convListFoldTurning.has(item.group.id) ? ' conv-group-chevron-turn' : ''}" aria-hidden="true">›</span></button>`;
  };
  const rowHtml = (c, item) => {
    const view = viewOf(c);
    const providerIndicatorLabel = conversationProviderIndicatorLabel(c);
    const providerIndicatorKey = conversationProviderIndicatorKey(c);
    const providerIndicatorHtml = providerIndicatorLabel
      ? `<span class="conv-provider-indicator"${providerIndicatorKey ? ` data-provider="${providerIndicatorKey}"` : ''}>${providerIndicatorLabel}</span>` : '';
    // The ⓘ and its menu: an agent started this conversation (here or on
    // another relay), another conversation watches it (relay events), a
    // schedule fires into it (relay_tool schedule). A member under its
    // creator's head row says the origin already, so it is left out there.
    const origin = item.kind === 'member' && item.group.head && c.origin?.local === true && c.origin.conversationId === item.group.head.id
      ? null
      : conversationOriginInfo(c, { conversations });
    const infoEntries = conversationRowInfoEntries({
      origin,
      watched: relayEventWatchedInfoText(c.id),
      scheduled: relayScheduleInfoText(c.id),
    });
    if (infoEntries.length) convListRowInfo.set(String(c.id), infoEntries);
    const infoButtonHtml = conversationRowInfoButtonHtml(c.id, infoEntries);
    // The pipeline it works for now: a tap opens that run (not the row); then ☀ when the idle stop leaves it awake.
    const pipelinePill = IS_SHARED_VIEW ? '' : pipelinePillHtml(pipelinePillModel(c)) + idleStopMarkerHtml(c);
    const groupClass = item.kind === 'head' ? ' conv-group-head' : (item.kind === 'member' ? ' conv-group-member' : '');
    const groupAttr = item.kind === 'head' || item.kind === 'member' ? ` data-group-id="${escHtml(item.group.id)}"` : '';
    // A head row's title is the group's name, coloured by all its rows.
    const toneAttr = item.kind === 'head' ? ` data-group-tone="${escHtml((groupDescriptions.get(item.group.id) || describeGroupForHead(item.group, viewOf)).titleTone)}"` : '';
    // A head row shows the name the group was given by hand; until then the
    // conversation's own title (the group's name follows it).
    const handName = item.kind === 'head' ? String(item.group.info?.name || '').trim() : '';
    const rowTitle = handName || c.title;
    const titleAttr = handName && handName !== c.title ? ` title="${escHtml(`${handName} · ${c.title}`)}"` : '';
    const titleHtml = `<div class="conv-title"${titleAttr}>${item.kind === 'head' ? foldButtonHtml(item) : ''}${escHtml(rowTitle)}</div>`;
    // With open questions the title and its "N open" pill share a row in
    // which only the title gives way; the pill is never cut.
    const openCount = pendingByConversation[c.id];
    const titleRowHtml = openCount
      ? `<div class="conv-title-row">${titleHtml}<span class="conv-open-questions">${tp('journal.list.openQuestions', { one: '{count} open', other: '{count} open' }, { count: openCount })}</span></div>`
      : titleHtml;
    return `
    <div class="conv-item worker-ui-${view.visualState}${view.working ? ' conv-working' : ''}${c.id === currentConvId ? ' active' : ''}${c.archived ? ' archived' : ''}${groupClass}" data-conversation-id="${c.id}"${groupAttr}${toneAttr} onclick="openConversation('${c.id}',{fromList:true})">
      ${titleRowHtml}
      <div class="conv-meta"><span class="conv-meta-primary"><span class="conv-meta-date">${fmtDate(c.updatedAt)}</span><span class="conv-meta-count"> · ${tp('journal.list.messageCount', { one: '{count} msg', other: '{count} msgs' }, { count: c.messageCount })}</span></span>${pipelinePill}${item.kind === 'head' ? groupPillHtml(item) : ''}${infoButtonHtml}${providerIndicatorHtml}</div>
      ${c.archived
        ? `<button class="conv-archive" onclick="unarchiveConv(event,'${c.id}')" title="${escHtml(t('journal.row.unarchive', 'Unarchive'))}" aria-label="${escHtml(t('journal.row.unarchive', 'Unarchive'))}">📂</button>`
        : `<button class="conv-archive" onclick="archiveConv(event,'${c.id}')" title="${escHtml(t('journal.row.archive', 'Archive'))}" aria-label="${escHtml(t('journal.row.archive', 'Archive'))}">🗄️</button>`}
      <button class="conv-delete" onclick="deleteConv(event,'${c.id}')" title="${escHtml(t('common.action.delete', 'Delete'))}">🗑</button>
    </div>`;
  };
  // A group whose head is not in this view (made by hand, or its head is
  // archived or deleted): a head line of its own, with the name and the pill.
  const syntheticHeadHtml = (item) => {
    const name = groupDisplayName(item.group.id);
    // An owner's group an agent emptied: no members, nothing to fold; its
    // menu (right-click or long-press) renames or dissolves it.
    if (item.group.empty) {
      return `
    <div class="conv-item conv-group-head conv-group-synthetic conv-group-empty worker-ui-offline" data-group-id="${escHtml(item.group.id)}" title="${escHtml(t('journal.group.emptyTitle', 'An agent moved the last session out of this group; rename or dissolve it from its menu.'))}">
      <div class="conv-title">${escHtml(name)}</div>
      <div class="conv-meta"><span class="conv-meta-primary">${groupSessionCountText(0)}</span></div>
    </div>`;
    }
    const described = groupDescriptions.get(item.group.id) || describeGroupForHead(item.group, viewOf);
    return `
    <div class="conv-item conv-group-head conv-group-synthetic worker-ui-offline" data-group-id="${escHtml(item.group.id)}" data-group-tone="${escHtml(described.titleTone)}" onclick="toggleConversationGroupFold(event,'${escHtml(item.group.id)}')">
      <div class="conv-title">${foldButtonHtml(item)}${escHtml(name)}</div>
      <div class="conv-meta"><span class="conv-meta-primary">${escHtml(groupMetaText(item.group, described.summary))}</span>${groupPillHtml(item, { withCount: false })}</div>
    </div>`;
  };
  convListRowInfo.clear();
  const listHtml = `${items.map((item) => (item.conversation ? rowHtml(item.conversation, item) : syntheticHeadHtml(item))).join('')}${footerHtml}`;
  if (listHtml !== lastConvListHtml) {
    list.innerHTML = listHtml;
    lastConvListHtml = listHtml;
  }
  bindConversationContextMenu(list);
  bindConversationGroupControls(list);
  bindConversationInfoButtons(list);
  decorateGroupProjectLines(list);
  window.syncChatTitleControls?.();
  scheduleConversationListBoundaryCheck();
}

/**
 * Keyboard access to the waiting pill (its click is inline, like the rows'
 * buttons; the fold is a real button). Bound once on the list.
 */
function bindConversationGroupControls(list) {
  if (!list || list.dataset.groupControlsBound === '1') return;
  list.dataset.groupControlsBound = '1';
  list.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const waiting = event.target?.closest?.('[data-open-waiting]');
    if (!waiting || !list.contains(waiting)) return;
    event.preventDefault();
    event.stopPropagation();
    void (window.openConversation || openConversation)(waiting.dataset.openWaiting, { fromList: true });
  });
}

// ─── The row's ⓘ: who started it, who watches it, what is scheduled ─────────
// One small button in the meta line stands for all three; its menu lists
// them, each with its action (or as a line of text where there is none).

// The menu entries of the rows as last drawn, by conversation id.
const convListRowInfo = new Map();

/**
 * The entries of a row's ⓘ menu, in a fixed order. `origin` is
 * conversationOriginInfo()'s answer, `watched` and `scheduled` their lines
 * ('' for none). `short` is the entry's word in the button's label.
 */
function conversationRowInfoEntries({ origin = null, watched = '', scheduled = '' } = {}) {
  const entries = [];
  if (origin?.label) entries.push({ id: 'origin', short: origin.kind === 'pipeline' ? t('journal.rowInfo.pipelineStep', 'pipeline step') : t('journal.rowInfo.startedByAgent', 'started by an agent'), label: origin.label, origin });
  if (watched) entries.push({ id: 'watched', short: t('journal.rowInfo.watched', 'watched'), label: watched });
  if (scheduled) entries.push({ id: 'scheduled', short: t('journal.rowInfo.scheduled', 'scheduled'), label: scheduled });
  return entries;
}

function conversationRowInfoButtonHtml(conversationId, entries) {
  if (!entries.length) return '';
  const label = t('journal.rowInfo.details', 'Details: {items}', { items: entries.map((entry) => entry.short).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })) });
  return `<button type="button" class="conv-info-btn" data-conv-info="${escHtml(conversationId)}" aria-haspopup="menu" aria-label="${escHtml(label)}" title="${escHtml(label)}">ⓘ</button>`;
}

function conversationRowInfoMenuItems(entries) {
  return entries.map((entry) => {
    const origin = entry.id === 'origin' ? entry.origin : null;
    if (origin?.kind === 'local' && origin.linkable) {
      // As the header's "via agent" marker: openOriginConversation says so
      // when that conversation is gone by now.
      return { id: entry.id, label: entry.label, onSelect: () => { void openOriginConversation(null, { dataset: { originConversationId: origin.conversationId } }, { fromList: true }); } };
    }
    if (origin?.href && (origin.kind === 'remote' || origin.kind === 'pipeline')) {
      // As the message badge of such an agent: its session on that relay; a pipeline's run opens here (the header's link).
      return { id: entry.id, label: entry.label, onSelect: () => { if (origin.kind === 'pipeline') void window.togglePipelinesView?.({ focus: origin.pipelineId }); else window.open(origin.href, '_blank', 'noopener'); } };
    }
    return { id: entry.id, label: entry.label, note: true };
  });
}

/** Opens the ⓘ menu of a row under its button. */
function openConversationRowInfoMenu(button) {
  const id = String(button?.dataset?.convInfo || '').trim();
  const entries = convListRowInfo.get(id);
  if (!entries?.length) return;
  const rect = button.getBoundingClientRect();
  const gap = 4 * getUiScale();
  // Esc is a key, so the returned focus would show its ring (and the row's
  // archive and delete icons) even after a mouse click: it shows only if
  // the button had a visible focus when the menu opened.
  const focusVisible = !!button.matches?.(':focus-visible');
  openContextMenu(rect.left, rect.bottom + gap, conversationRowInfoMenuItems(entries), {
    // The list may have been drawn anew meanwhile: the row's button by id.
    onEscape: () => {
      document.querySelector(`#conv-list .conv-info-btn[data-conv-info="${CSS.escape(id)}"]`)?.focus?.({ preventScroll: true, focusVisible });
    },
  });
}

/**
 * The ⓘ opens its menu and never the row: caught on the way down (capture),
 * before the row's own click handler opens the conversation. Bound once.
 */
function bindConversationInfoButtons(list) {
  if (!list || list.dataset.infoButtonsBound === '1') return;
  list.dataset.infoButtonsBound = '1';
  list.addEventListener('click', (event) => {
    const button = event.target?.closest?.('.conv-info-btn');
    if (!button || !list.contains(button)) return;
    event.stopPropagation();
    // The release of a long press that opened the row's menu: that menu stays.
    if (event.defaultPrevented) return;
    event.preventDefault();
    openConversationRowInfoMenu(button);
  }, true);
}

/**
 * Folds or unfolds a group; the choice is kept until the user changes it,
 * apart for the live list and the Archived view. A group held open by a
 * filter keeps its choice. A folded group still shows the open conversation.
 * The fold button keeps the focus across the re-render.
 */
// Groups whose fold the user just toggled: their chevron turns once on the
// next paint (the list is drawn anew, so a transition has nothing to start from).
const convListFoldTurning = new Set();

function turnGroupChevrons(groupIds) {
  for (const id of groupIds) convListFoldTurning.add(id);
  renderConvList();
  convListFoldTurning.clear();
}

export function toggleConversationGroupFold(event, groupId) {
  event?.stopPropagation?.();
  event?.preventDefault?.();
  const id = String(groupId || '').trim();
  if (!id) return;
  const button = document.querySelector(`#conv-list [data-group-fold="${CSS.escape(id)}"]`);
  if (button?.disabled) return;
  const currentlyOpen = button ? button.getAttribute('aria-expanded') === 'true' : true;
  convListTransientOpenGroups.delete(id);
  setConversationGroupFoldChoice(id, toggledGroupFoldChoice(currentlyOpen), { archived: conversationListArchivedView });
  turnGroupChevrons([id]);
  // Keyboard toggles keep the focus; a click or tap (detail > 0) does not,
  // or the redrawn button would show a focus ring.
  if (!(Number(event?.detail) > 0)) {
    document.querySelector(`#conv-list [data-group-fold="${CSS.escape(id)}"]`)?.focus?.({ preventScroll: true });
  }
}

// The groups the fold-all button acts on: those in the list as last drawn.
let conversationListFoldableGroups = { ids: [], anyOpen: false };

/**
 * The filter row's fold-all button: ➖ while a group in the list is open
 * (folds them all), ➕ once all are folded (unfolds them all). Hidden
 * without a group; disabled under a filter, which holds every group open.
 */
function syncConversationGroupsFoldAllButton(items, filterActive) {
  const heads = items.filter((item) => item.kind === 'head' && !item.group.empty);
  const anyOpen = heads.some((item) => item.group.open);
  conversationListFoldableGroups = { ids: heads.map((item) => item.group.id), anyOpen };
  const button = document.getElementById('conv-groups-fold-all');
  if (!button) return;
  button.hidden = heads.length === 0;
  button.disabled = filterActive;
  const label = filterActive
    ? t('journal.group.foldAllFiltered', 'Groups stay open while the filter is on')
    : (anyOpen ? t('journal.group.foldAll', 'Fold all groups') : t('journal.group.unfoldAll', 'Unfold all groups'));
  const glyph = anyOpen ? '➖' : '➕';
  if (button.textContent !== glyph) button.textContent = glyph;
  if (button.title !== label) {
    button.title = label;
    button.setAttribute('aria-label', label);
  }
}

/** Folds every group in the list, or unfolds them all once all are folded. */
export function toggleAllConversationGroupFolds(event) {
  event?.stopPropagation?.();
  event?.preventDefault?.();
  const button = document.getElementById('conv-groups-fold-all');
  if (button?.disabled) return;
  const { ids, anyOpen } = conversationListFoldableGroups;
  if (!ids.length) return;
  for (const id of ids) convListTransientOpenGroups.delete(id);
  setConversationGroupFoldChoices(ids, anyOpen ? 'folded' : 'open', { archived: conversationListArchivedView });
  turnGroupChevrons(ids);
}

// keepTranscript: the page shows a window this payload must not replace (the
// user jumped into the history; the payload is the end of the conversation).
// Everything but the messages still applies.
// fromCache: the payload is the window kept from an earlier visit
// (conversation-payload-cache.mjs), drawn while the fresh one is on its way.
// Only the transcript and what goes with it is drawn: the record, the
// composer, the draft, the live bubble and the tasks wait for the fresh answer.
// viewAnchor: the place read (transcript-reading-anchor.mjs) the restore
// puts back, in place of savedScrollTop.
// mergeFrom: the messages on the page; the payload's are merged into them
// rather than drawn anew (mergeMessagesIntoTranscript).
// windowPayload: with keepTranscript, the window the page keeps, kept for
// the next visit in place of nothing.
// backgroundTasksAsOf: backgroundTasksSnapshotMark(id) as the request left;
// the payload's task sets are left out when an event brought newer ones since.
export function applyLoadedConversationState(id, response, {
  restoreScroll = false,
  savedScrollTop = null,
  viewAnchor = null,
  followLiveUpdates = !restoreScroll,
  keepTranscript = false,
  fromCache = false,
  mergeFrom = null,
  windowPayload = null,
  backgroundTasksAsOf = null,
  fromPoll = false,
} = {}) {
  // What the page holds of the finished replies, for the live poll's
  // `heldDetails`: a full load replaces it, a poll or an older page adds to
  // it, and a poll trims it to the rows on screen.
  if (response && !IS_SHARED_VIEW) {
    const shown = fromPoll ? (response.messages || []).map((message) => message?.id) : null;
    heldDetailsStore.noteApplied(id, response, { full: !fromPoll && !keepTranscript && !mergeFrom, shownIds: shown });
  }
  if (!response) {
    if (!IS_SHARED_VIEW) conversationPayloadCache.forget(id);
    setRepoBrowserSessionInfo('', '');
    restoreInFlightThinking(null);
    renderMessages([]);
    window.syncChatTitleControls?.();
    return;
  }
  if (fromCache) {
    applyCachedConversationState(id, response, { viewAnchor });
    return;
  }
  if (!IS_SHARED_VIEW) {
    // The page keeps a window this payload does not show: what it shows is
    // not this payload, so only a window the caller names is kept for the
    // next visit. Without one the entry already there stays: it follows the
    // page (its pages and live rows are added to it), so it still is the
    // window on screen. The cache keeps this very object, uncopied: nothing
    // below may change it.
    if (windowPayload) conversationPayloadCache.remember(id, windowPayload);
    else if (!keepTranscript) conversationPayloadCache.remember(id, response);
  }
  const existingConversation = conversations[id] || {};
  upsertConversationRecord({
    ...existingConversation,
    id: id,
    sdkSessionId: response.sdkSessionId ?? existingConversation.sdkSessionId ?? null,
    title: response.title ?? existingConversation.title ?? id,
    archived: response.archived ?? existingConversation.archived ?? false,
    compactedInto: response.compactedInto ?? existingConversation.compactedInto ?? null,
    compactedFrom: response.compactedFrom ?? existingConversation.compactedFrom ?? null,
    updatedAt: response.updatedAt ?? existingConversation.updatedAt ?? new Date().toISOString(),
    preferredRelayMode: response.preferredRelayMode ?? existingConversation.preferredRelayMode,
    preferredModel: response.preferredModel ?? existingConversation.preferredModel,
    preferredReasoningEffort: response.preferredReasoningEffort ?? existingConversation.preferredReasoningEffort,
    configuredWorkspaceRootPath: response.configuredWorkspaceRootPath ?? existingConversation.configuredWorkspaceRootPath ?? null,
    configuredWorkspaceRootName: response.configuredWorkspaceRootName ?? existingConversation.configuredWorkspaceRootName ?? null,
    runtimeWorkspaceRootPath: response.runtimeWorkspaceRootPath ?? existingConversation.runtimeWorkspaceRootPath ?? null,
    runtimeWorkspaceRootName: response.runtimeWorkspaceRootName ?? existingConversation.runtimeWorkspaceRootName ?? null,
    currentWorkspaceRootPath: response.currentWorkspaceRootPath ?? existingConversation.currentWorkspaceRootPath ?? null,
    currentWorkspaceRootName: response.currentWorkspaceRootName ?? existingConversation.currentWorkspaceRootName ?? null,
    // A shared payload has no runtime session, only the provider (null when
    // none is bound); the shared view keeps an unknown one unknown.
    runtimeProviderType: response.runtimeSession?.providerType
      ?? response.runtimeProviderType
      ?? existingConversation.runtimeProviderType
      ?? (IS_SHARED_VIEW ? null : 'github'),
    runtimeProviderModel: response.runtimeSession?.providerModel
      ?? existingConversation.runtimeProviderModel
      ?? null,
    runtimeModel: response.runtimeSession?.model
      ?? existingConversation.runtimeModel
      ?? null,
    // The session's state and live tasks, as the single payload reports them.
    ...(typeof response.activeTurn === 'boolean' ? { activeTurn: response.activeTurn } : {}),
    ...(response.sessionState ? { sessionState: response.sessionState } : {}),
    ...(Array.isArray(response.backgroundTasks) ? { backgroundTasks: response.backgroundTasks } : {}),
    sessionUsageSummary: response.sessionUsageSummary ?? existingConversation.sessionUsageSummary ?? null,
    // Claude Cloud only: repository, branch, session link, pushed branches.
    // An explicit null is a real answer ("not a cloud chat"); only a payload
    // without the field (an older relay) keeps what the list said.
    cloud: 'cloud' in response ? (response.cloud ?? null) : (existingConversation.cloud ?? null),
    // Who created the conversation, when an agent did (the "via agent" marker).
    origin: 'origin' in response ? (response.origin ?? null) : (existingConversation.origin ?? null),
    messageCount: Array.isArray(response.messages)
      ? Math.max(existingConversation.messageCount || 0, response.messages.length)
      : (existingConversation.messageCount || 0),
    // This payload's verdict only: the record's copy can predate the turn the
    // socket has since reported running, and would end it on the page.
    activeTurn: response.activeTurn,
  });
  renderConvList();
  window.applyConversationPreferences?.(id, {
    preferredRelayMode: response.preferredRelayMode,
    preferredModel: response.preferredModel,
    preferredReasoningEffort: response.preferredReasoningEffort,
  });
  setRepoBrowserSessionInfo(response.sessionRootPath || '', response.sessionRootName || response.title || '');
  // The repo tree deliberately does NOT reload here: this runs on the 900ms
  // live poll, and the bare loadRepoBrowserTree path resets loaded folders and
  // deep selections. The end-of-turn message_status handler refreshes the tree
  // through the restoring path instead.
  // Before the messages: their bubbles take Pin / Unpin from this list.
  // Absent from an older relay's payload: keep what the socket said.
  if ('pins' in response) setConversationPins(id, response.pins, response.pinsRevision);
  setPinsConversation(id);
  // Their Hide / Unhide too, from the hidden list (owner payloads only).
  if ('hiddenMessages' in response) setConversationHiddenMessages(id, response.hiddenMessages, response.hiddenMessagesRevision);
  setHiddenMessagesConversation(id);
  let didRenderMessages = false;
  if (!keepTranscript) {
    didRenderMessages = mergeFrom
      ? mergeMessagesIntoTranscript(mergeFrom, response.messages, response)
      : renderMessages(response.messages, !restoreScroll, response);
  }
  // 📓: a newly opened conversation loads its questions (a no-op on the poll).
  setQuestionsConversation(id);
  hydrateConversationDraft(id, {
    draftText: response.draftText,
    draftAttachments: response.draftAttachments,
    draftUpdatedAt: response.draftUpdatedAt,
    draftUpdatedByClientId: response.draftUpdatedByClientId,
  });
  restoreInFlightThinking(response.inFlight || null, followLiveUpdates);
  setBackgroundTasksConversation(id);
  // Absent from an older relay's payload: the threshold keeps its default.
  if ('taskStallMinutes' in response) setConversationTaskStallMinutes(id, response.taskStallMinutes);
  if (isBackgroundTasksSnapshotCurrent(id, backgroundTasksAsOf)) {
    setConversationBackgroundTasks(id, response.backgroundTasks || []);
    // Absent from an older relay's payload: keep what the socket said.
    if (Array.isArray(response.endedBackgroundTasks)) setConversationEndedBackgroundTasks(id, response.endedBackgroundTasks);
  }
  setUsageLimitConversation(id, {
    // Absent from an older relay's payload: keep what the socket said.
    pause: 'usageLimitPause' in response ? response.usageLimitPause : undefined,
    providerType: response.runtimeSession?.providerType,
    // A Claude chat's billing and whether it may switch (an older relay: absent).
    billing: 'billing' in response ? response.billing : undefined,
  });
  // Merge, not replace: this payload only carries one conversation's previews.
  mergeConversationPreviews(id, response.previews || []);
  updateSessionPill(conversations[id], response.runtimeSession || null);
  window.syncChatTitleControls?.();
  if (!restoreScroll || !didRenderMessages) return;
  restoreConversationScroll(id, savedScrollTop, viewAnchor);
}

// The place read when it is on the page, else the pixel position given, else
// the end.
function restoreConversationScroll(id, savedScrollTop, viewAnchor = null) {
  const el = document.getElementById('messages');
  if (!el) return;
  if (viewAnchor && restoreConversationReadingAnchor(viewAnchor)) {
    saveConversationScrollTop(id, el.scrollTop);
    return;
  }
  if (Number.isFinite(savedScrollTop)) {
    el.scrollTop = savedScrollTop;
    saveConversationScrollTop(id, el.scrollTop);
    return;
  }
  el.scrollTop = el.scrollHeight;
  saveConversationScrollTop(id, el.scrollTop);
}

function payloadHasMessage(response, messageId) {
  const id = String(messageId || '').trim();
  return !!id && Array.isArray(response?.messages) && response.messages.some((message) => String(message?.id || '').trim() === id);
}

// The kept window of a conversation, when it holds the place read: a window
// without it (a row edited since dropped it, the kept rows were cut) would
// put the reader somewhere else.
function readCachedWindow(id, anchor) {
  const cached = conversationPayloadCache.read(id);
  if (!cached) return null;
  if (anchor && !anchor.atTail && anchor.messageId && !payloadHasMessage(cached, anchor.messageId)) return null;
  return cached;
}

// The conversation being left: its place is noted as it is on the page, and
// its kept window is cut down to the retention cap around that place.
function keepPlaceOfConversationLeft(conversationId) {
  const captured = captureConversationReadingAnchor();
  const shown = captured?.conversationId === conversationId;
  // During a quick run through several conversations the page still shows
  // an earlier one: the place saved for this one stands.
  const anchor = shown ? captured.anchor : loadConversationReadingAnchor(conversationId);
  if (shown) saveConversationReadingAnchor(conversationId, anchor);
  conversationPayloadCache.trim(conversationId, {
    cap: readWindowRetention(),
    anchorMessageId: anchor?.messageId || '',
    atTail: anchor?.atTail === true,
  });
}

// The kept window of a conversation, drawn on a switch back to it, at the
// place read. Pins and the hidden list are revision-guarded, so an older copy
// cannot undo a newer change the socket brought.
function applyCachedConversationState(id, response, { viewAnchor = null } = {}) {
  setRepoBrowserSessionInfo(response.sessionRootPath || '', response.sessionRootName || response.title || '');
  if ('pins' in response) setConversationPins(id, response.pins, response.pinsRevision);
  setPinsConversation(id);
  if ('hiddenMessages' in response) setConversationHiddenMessages(id, response.hiddenMessages, response.hiddenMessagesRevision);
  setHiddenMessagesConversation(id);
  const didRenderMessages = renderMessages(response.messages, false, response);
  setQuestionsConversation(id);
  // The panel shows this conversation's tasks as the socket keeps them.
  setBackgroundTasksConversation(id);
  window.syncChatTitleControls?.();
  if (!didRenderMessages) return;
  restoreConversationScroll(id, null, viewAnchor);
}

// The "via agent" marker (sidebar row, header, message badge): opens the
// conversation whose agent started this one. The marker sits inside a sidebar
// row that opens on click itself, so the click stops here.
// `options` go to openConversation (`fromList` for a pick from a list row's ⓘ).
export function openOriginConversation(event, element, options = {}) {
  event?.stopPropagation?.();
  event?.preventDefault?.();
  const id = String(element?.dataset?.originConversationId || '').trim();
  if (!id) return null;
  if (!conversations[id]) {
    // Deleted since the marker was drawn; the next render makes it plain text.
    showTransientRelayNotice(t('journal.open.goneFromList', 'That conversation is no longer in the list.'));
    renderConvList();
    return null;
  }
  return openConversation(id, options);
}

// The fresh answer for a conversation whose kept window is on the page (drawn
// on the switch back, or still there when the conversation on screen is
// opened again). A window that reaches the end takes the answer's rows: those
// it has are replaced (a reply may have finished since), the new ones join
// it, nothing else is rebuilt. A reader at the end stays at the end, one who
// is not keeps the message they are at where it is, wherever they scrolled
// to while the answer was on its way. A window in the middle of the history
// keeps its rows: they do not change (an edit comes as message_updated, which
// drops the window of a conversation not on screen and updates the one on
// screen); the rest of the answer applies.
function applyFreshOverCachedConversation(id, response, { cached, keepTranscript = false } = {}) {
  const atEnd = isMessagesNearBottom() && isConversationWindowAtTail();
  if (keepTranscript) {
    applyLoadedConversationState(id, response, { keepTranscript: true, followLiveUpdates: false });
    return;
  }
  // The window as it is now (pages that joined it meanwhile stay), the answer's floating rows last.
  const keptWindow = (hasMoreNewer, now = conversationPayloadCache.peekWindow(id) || cached) => ({
    ...response,
    messages: withFloatingRowsOf(response.messages, now.messages), hasMoreOlder: now.hasMoreOlder, hasMoreNewer,
  });
  if (cached.hasMoreNewer) {
    applyLoadedConversationState(id, response, { keepTranscript: true, followLiveUpdates: false, windowPayload: keptWindow(true) });
    return;
  }
  // The kept copy predates the answer: a newer row the answer lacks was deleted while away. The relay's rows alone meet.
  const merged = mergeTailPage(relayRowsOf(cached.messages), relayRowsOf(response.messages), {
    pageHasMoreOlder: payloadHasMoreOlder(response),
    windowPredatesPage: true,
  });
  if (!merged) {
    // More was written than the answer holds: a reader at the end gets the
    // end; anyone else keeps the window, which no longer reaches it.
    if (atEnd) {
      applyLoadedConversationState(id, response, { restoreScroll: false });
      return;
    }
    detachConversationWindowFromTail();
    applyLoadedConversationState(id, response, { keepTranscript: true, followLiveUpdates: false, windowPayload: keptWindow(true) });
    return;
  }
  const place = atEnd ? null : captureConversationReadingAnchor()?.anchor;
  const flags = { hasMoreOlder: cached.hasMoreOlder, hasMoreNewer: false };
  applyLoadedConversationState(id, {
    ...response,
    messages: withFloatingRowsOf(response.messages, merged.messages, cached.messages),
    ...flags,
    pageInfo: windowPageInfo(merged.messages, flags),
  }, {
    mergeFrom: cached.messages,
    followLiveUpdates: atEnd,
  });
  const messagesEl = document.getElementById('messages');
  if (!messagesEl) return;
  if (atEnd) messagesEl.scrollTop = messagesEl.scrollHeight;
  else if (place) restoreConversationReadingAnchor(place);
  saveConversationScrollTop(id, messagesEl.scrollTop);
}

const LAST_OPENED_CONVERSATION_KEY = 'copilot_last_conv';

function readLastOpenedConversationId() {
  try {
    return String(localStorage.getItem(LAST_OPENED_CONVERSATION_KEY) || '').trim();
  } catch {
    return '';
  }
}

/** The header and the document take the title the loaded payload gave the record. */
function syncOpenedConversationTitle(id) {
  if (String(currentConvId || '').trim() !== String(id || '').trim()) return;
  const title = String(conversations[id]?.title || '').trim();
  const titleEl = document.getElementById('chat-title');
  if (title && titleEl && titleEl.textContent !== title && !document.body.classList.contains('chat-title-editing')) {
    titleEl.textContent = title;
    window.syncChatTitleControls?.();
  }
  syncSessionDocumentTitle();
}

/**
 * The relay knows no conversation `id` (deleted elsewhere, a mistyped or
 * stale link). Back or forward onto it steps on past it; anything else
 * leaves nothing open, without `?conv=` in the address, and says so. The
 * conversation the next start opens stays the one it was.
 */
function showConversationUnknown(id, { lastOpenedBefore = '' } = {}) {
  conversationPayloadCache.forget(id);
  if (conversations[id]) {
    delete conversations[id];
    renderConvList();
  }
  // Stepped over: the pop that follows opens what lies there.
  const stepsOn = noteConversationMissing(id);
  clearOpenConversation({ history: !stepsOn });
  renderNoConversationState();
  window.syncComposerButtonState?.();
  window.syncComposerPlaceholder?.();
  try {
    if (lastOpenedBefore && lastOpenedBefore !== id) localStorage.setItem(LAST_OPENED_CONVERSATION_KEY, lastOpenedBefore);
    else localStorage.removeItem(LAST_OPENED_CONVERSATION_KEY);
  } catch {}
  showTransientRelayNotice(t('journal.open.unknown', 'That conversation is not on this relay. It may have been deleted.'), 6000);
}

// The relay's words for a refused load, else its HTTP status.
async function failedLoadReason(response) {
  let said = '';
  try { said = readableServerError((await response.clone().json())?.error); } catch {}
  return said || t('journal.open.httpStatus', 'the relay answered HTTP {status}', { status: response?.status });
}

export function openConversation(id, options = {}) {
  const before = openConversationVersion;
  // Counted before its first wait: an open that started is the newest now.
  return noteOpen(id, openConversationNow(id, options), openConversationVersion !== before && openConversationVersion, options.automatic);
}

async function openConversationNow(id, options = {}) {
  // The Inbox owns the transcript like the status view does.
  const didLeaveStatusView = leaveViewsForTranscript();
  if (didLeaveStatusView === null) return null; // a pipeline editor's unsaved changes kept
  document.getElementById('input-area')?.removeAttribute('hidden');
  const previousConversationId = String(currentConvId || '').trim();
  const nextConversationId = String(id || '').trim();
  if (previousConversationId && nextConversationId && previousConversationId !== nextConversationId) {
    // Reads the composer now, before it changes hands below, and saves in the
    // background: a switch that waited for the save would take over the view
    // when the save returns, after any click the user made meanwhile.
    void flushConversationDraft(previousConversationId);
    window.clearImageEditTarget?.();
  }
  const switchingConversation = !!nextConversationId && previousConversationId !== nextConversationId;
  if (switchingConversation && previousConversationId && !IS_SHARED_VIEW) keepPlaceOfConversationLeft(previousConversationId);
  const capturedVersion = ++openConversationVersion;
  // Put back if the relay knows no such conversation: a wrong link must not
  // become the one the next start opens.
  const lastOpenedBefore = readLastOpenedConversationId();
  setCurrentConv(id);
  // One history entry per switch (`history`: 'replace' at load, 'none' when
  // back or forward opened it); reopening the one on screen adds none.
  noteConversationShown(nextConversationId, options.history);
  if (repoBrowserState.activeRoot === 'workspace') {
    repoBrowserState.tree = null;
    repoBrowserState.nodeMap = new Map();
    repoBrowserState.currentPath = '';
    repoBrowserState.truncated = false;
    repoBrowserState.nodeCount = 0;
    repoBrowserState.maxNodes = 0;
    repoBrowserState.loadingPath = '';
    repoBrowserState.error = '';
  }
  closeSidebar();
  // A pick from the list (`fromList`) also collapses the persistent list of
  // a phone turned sideways; a long press for the row menu never opens.
  if (options.fromList) collapseSidebarAfterListPick();
  // Reopening the conversation on screen (session bind, clicking it again, a
  // push or search jump) must leave its composer alone: emptied attachments
  // would read as a user edit and be saved, dropping them from the draft.
  if (switchingConversation) {
    clearAttachments();
    beginConversationDraftSwitch(nextConversationId);
    // The pickers too, from the list row: a Send before the load answers reads them.
    if (conversations[nextConversationId]) window.applyConversationPreferences?.(nextConversationId);
  }
  document.getElementById('chat-title').textContent = conversations[id]?.title || id;
  if (didLeaveStatusView) {
    restoreInFlightThinking(null);
    renderMessages([]);
  }
  window.syncChatTitleControls?.();
  updateSessionPill(conversations[id], null);
  updateCompactButton();
  renderConvList();
  if (repoBrowserState.open && repoBrowserState.activeRoot === 'workspace') {
    void loadRepoBrowserTree();
  }

  const focusMessageId = String(options.focusMessageId || '').trim();
  const aroundMessageId = String(options.aroundMessageId || focusMessageId || '').trim();
  const forceFreshWindow = !!aroundMessageId;
  const keepsPlace = !forceFreshWindow && !IS_SHARED_VIEW;
  const savedAnchor = keepsPlace ? loadConversationReadingAnchor(id) : null;
  // Switching back to a conversation seen before on this page: its kept
  // window is drawn at once, at the place read, and the fresh answer below
  // is merged into it.
  const cached = keepsPlace ? readCachedWindow(id, savedAnchor) : null;
  if (cached && (switchingConversation || didLeaveStatusView)) {
    applyLoadedConversationState(id, cached, { fromCache: true, viewAnchor: savedAnchor });
  }
  // Nothing kept (a reload, a window dropped): a reader who was not at the
  // end gets the messages around the one they read, as after a search jump.
  // Only when the page does not show the conversation already: reopening the
  // one on screen (a session bound, a click on it, a push) rebuilds its end
  // under the reader, a jump would throw away the window they scrolled.
  const showsOtherTranscript = switchingConversation || didLeaveStatusView;
  const anchorMessageId = !cached && showsOtherTranscript && savedAnchor && !savedAnchor.atTail
    ? String(savedAnchor.messageId || '').trim()
    : '';
  const cachedJumpEpoch = cached ? getTranscriptJumpEpoch() : 0;
  let unknownToRelay = false;
  let loadRefusal = '';
  const load = (around = aroundMessageId || anchorMessageId) => loadConversation(id, {
    limit: around ? 40 : 20,
    aroundMessageId: around || undefined,
    onErrorResponse: async (response) => {
      if (response?.status === 404) unknownToRelay = true;
      else if (options.newChat) loadRefusal = await failedLoadReason(response);
    },
  });
  const stillWanted = () => shouldApplyConversationLoad({ requestedConversationId: id, activeConversationId: currentConvId, capturedVersion, currentVersion: openConversationVersion });
  // The drawn copy takes live rows from the socket while the answer is on its
  // way; an answer that may lack them is asked again, as the live poll does.
  // The user's sends from here on (own-sends-since-open.mjs) go at its end.
  const sendsFrom = ownSendMark();
  const { response: fetched, stale } = cached
    ? await loadKeepingLiveRows(load, getTranscriptLiveRowEpoch)
    : { response: await load(), stale: false };
  const sentSinceOpen = !!fetched && ownSendSinceOpen(id, sendsFrom);
  if (!stillWanted()) return overtakenOpen(nextConversationId, capturedVersion);
  if (!fetched && unknownToRelay) {
    showConversationUnknown(nextConversationId, { lastOpenedBefore });
    return;
  }
  let r = fetched;
  const anchorFound = !!anchorMessageId && !sentSinceOpen && !hasPendingUserMessageForConversation(id) && payloadHasMessage(r, anchorMessageId);
  if (r && (sentSinceOpen || (anchorMessageId && !anchorFound))) {
    // The message read is gone (deleted, compacted away), or an own send waits at the end: the end,
    // read once, over a jump too. If that fails, the answer held stands, with newer messages to jump to.
    r = await load('') || { ...r, pageInfo: { ...r.pageInfo, hasMoreNewer: true } };
    if (!stillWanted()) return overtakenOpen(nextConversationId, capturedVersion);
  }
  r = withOwnSends(id, r, sendsFrom);
  if (r && cached) {
    applyFreshOverCachedConversation(id, r, {
      cached,
      // A jump into the history from the drawn copy (a pin) wins. A stale
      // answer is still merged, unlike on the live poll: the drawn copy
      // predates the rows stored while the reader was away.
      keepTranscript: shouldKeepTranscriptOnReload({
        stale,
        jumped: getTranscriptJumpEpoch() !== cachedJumpEpoch,
        showsLiveTranscript: false,
      }),
    });
  } else if (r) {
    // The conversation on screen opened again (a worker bound its session):
    // its rows are rebuilt under the reader, who keeps the text they are at.
    const messagesEl = document.getElementById('messages');
    const rereading = !switchingConversation && !anchorFound && !isMessagesNearBottom();
    const reading = rereading ? captureReadingBlock(messagesEl) : null;
    // Counted when the window is put on the page, not when it is asked for:
    // a reload of the end that is still on its way must see the change.
    if ((forceFreshWindow && !sentSinceOpen) || anchorFound) noteTranscriptJump();
    applyLoadedConversationState(id, r, {
      restoreScroll: rereading || anchorFound,
      savedScrollTop: rereading ? (messagesEl?.scrollTop ?? null) : null,
      viewAnchor: anchorFound ? savedAnchor : null,
    });
    if (reading) restoreReadingBlock(messagesEl, reading);
    if (focusMessageId && !sentSinceOpen) {
      requestAnimationFrame(() => {
        focusConversationMessageById(focusMessageId, { behavior: 'smooth', block: 'center' });
      });
    }
  } else {
    conversationPayloadCache.forget(id);
    setRepoBrowserSessionInfo('', '');
    restoreInFlightThinking(null);
    renderMessages([]);
    // A new chat that did not load would look empty: say why; the composer keeps its text.
    if (options.newChat) showTransientRelayNotice(loadRefusal ? t('journal.open.newChatFailedReason', 'The new chat could not be loaded: {reason}. Open it again from the list.', { reason: loadRefusal }) : t('journal.open.newChatFailed', 'The new chat could not be loaded. Open it again from the list.'), 8000);
  }
  // A conversation the list does not hold (an archived one, a link) had only its id to show until now: the payload names it.
  if (r) syncOpenedConversationTitle(id);
  await loadRelayQuestions(id);
  await loadRelayBoards();
  if (!stillWanted()) return overtakenOpen(nextConversationId, capturedVersion);
  applyContextUsageBar(null);
  scheduleContextUsageRefresh(id, 0);
  const composer = document.getElementById('msg-input');
  // A phone, either way round, gets no focus here: it would raise the
  // keyboard over the conversation just opened.
  if (isPhoneComposerViewport()) {
    releaseComposerFocusAfterSend(composer);
  } else {
    composer.focus();
  }
}

function bootstrapProviderType(providerType = 'github') {
  return newChatBootstrapProviderType(normalizeNewConversationProviderType(providerType));
}

// What the shared picker (provider-model-picker.mjs) reads: the payloads this
// modal loaded when it opened.
function newConversationPickerSource(catalog = newConversationCatalogCache) {
  return {
    catalog: catalog || {},
    settings: {
      openai: newConversationOpenAISettingsCache,
      claude: newConversationClaudeSettingsCache,
      claudeApi: newConversationClaudeApiSettingsCache,
      openaiApi: newConversationOpenAIApiSettingsCache, geminiApi: newConversationGeminiApiSettingsCache,
      claudeCloud: newConversationClaudeCloudSettingsCache,
      cursor: newConversationCursorSettingsCache,
      grok: newConversationGrokSettingsCache,
      deepseek: newConversationDeepSeekSettingsCache,
      geminiPlan: newConversationGeminiPlanSettingsCache, openaiCodex: newConversationOpenAICodexSettingsCache, codexPlan: newConversationCodexPlanSettingsCache,
    },
  };
}

function syncNewConversationReasoningLabel(providerType = 'github') {
  const label = document.querySelector('label[for="new-conversation-reasoning-select"]');
  if (!label) return;
  label.textContent = normalizeNewConversationProviderType(providerType) === 'openai-image'
    ? t('journal.newChat.quality', 'Quality')
    : t('common.label.reasoningEffort', 'Reasoning effort');
}

function populateNewConversationSizeSelect(providerType = 'github', selectedModel = '') {
  const select = document.getElementById('new-conversation-size-select');
  const row = document.getElementById('new-conversation-size-row');
  const status = document.getElementById('new-conversation-size-status');
  if (!select || !row) return;
  const normalizedProvider = normalizeNewConversationProviderType(providerType);
  if (!isNewChatImageProvider(normalizedProvider)) {
    row.style.display = 'none';
    select.innerHTML = '';
    return;
  }
  row.style.display = 'block';
  const sizes = newChatImageSizes(selectedModel);
  const preferred = String(localStorage.getItem(OPENAI_IMAGE_SIZE_STORAGE_KEY) || '').trim().toLowerCase();
  select.innerHTML = '';
  for (const size of sizes) {
    const option = document.createElement('option');
    option.value = size;
    option.textContent = size;
    select.appendChild(option);
  }
  select.value = sizes.includes(preferred) ? preferred : sizes[0];
  if (status) status.textContent = t('journal.newChat.imageSizeHelp', 'Image size used for generated outputs in this chat.');
}

// Read-only: the composer chip is the only place a tier is chosen (see
// newConversationContextTierState), so this just tells the user what the
// picked model gives them before the chat exists.
function populateNewConversationContextRow(providerType = 'github', selectedModel = '') {
  const select = document.getElementById('new-conversation-context-select');
  const row = document.getElementById('new-conversation-context-row');
  if (!select || !row) return;
  const { visible, options } = newConversationContextTierState(newConversationCatalogCache || {}, {
    provider: normalizeNewConversationProviderType(providerType),
    modelId: selectedModel,
  });
  select.innerHTML = '';
  if (!visible) {
    row.style.display = 'none';
    return;
  }
  for (const tier of options) {
    const option = document.createElement('option');
    option.value = tier.value;
    option.textContent = tier.label;
    select.appendChild(option);
  }
  select.value = options[0].value;
  row.style.display = 'block';
}

async function populateNewConversationReasoningSelect(selectedModel = '') {
  const select = document.getElementById('new-conversation-reasoning-select');
  const status = document.getElementById('new-conversation-reasoning-status');
  if (!select) return;
  const modelId = String(selectedModel || '').trim().toLowerCase();
  if (!modelId) {
    select.innerHTML = '';
    select.disabled = true;
    if (status) status.textContent = t('journal.newChat.noModel', 'No model selected.');
    return;
  }
  const provider = normalizeNewConversationProviderType(
    String(document.getElementById('new-conversation-provider-select')?.value || '').trim().toLowerCase(),
  );
  // A cloud session has no effort choice; its row is hidden, and an empty
  // select is what the Start button reads as "send none".
  if (!newChatRowVisibility(provider).reasoning) {
    select.innerHTML = '';
    select.disabled = true;
    return;
  }
  syncNewConversationReasoningLabel(provider);
  const catalog = newConversationCatalogCache || await loadModelCatalog() || {};
  const source = newConversationPickerSource(catalog);
  const efforts = pickerEffortChoices(source, provider, modelId);
  select.innerHTML = '';
  if (!efforts.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = t('journal.newChat.effortUnavailable', 'Unavailable');
    select.appendChild(option);
    select.value = '';
    select.disabled = true;
    if (status) status.textContent = t('journal.newChat.effortNoMetadata', 'Reasoning metadata unavailable for this model.');
    return;
  }
  for (const effort of efforts) {
    const option = document.createElement('option');
    option.value = effort;
    const { label, title } = pickerEffortLabel(source, provider, modelId, effort);
    option.textContent = label;
    if (title) option.title = title;
    select.appendChild(option);
  }
  // A DeepSeek or native OpenAI chat with nothing remembered starts at its provider's own default.
  const storedEffort = localStorage.getItem(REASONING_STORAGE_KEY);
  const preferred = resolvePreferredReasoningEffort(efforts, [
    storedEffort || ({ deepseek: 'high', 'openai-api': 'medium', gemini: 'high' }[provider] || ''),
  ]);
  select.value = preferred || efforts[0];
  select.disabled = false;
  if (status) {
    status.textContent = provider === 'openai-image'
      ? t('journal.newChat.qualityHelp', 'Choose output quality for generated images.')
      : t('journal.newChat.effortHelp', 'Choose the effort used when this conversation starts.');
  }
}

function updateNewConversationProviderHelp(provider = 'github') {
  const help = document.getElementById('new-conversation-provider-help');
  if (help) help.textContent = newChatProviderHelpText(normalizeNewConversationProviderType(provider));
}

async function populateNewConversationModelSelect(providerType = 'github') {
  const target = document.getElementById('new-conversation-model-select');
  if (!target) return false;
  target.innerHTML = '';
  const catalog = newConversationCatalogCache || await loadModelCatalog();
  if (!catalog || !Array.isArray(catalog.models)) return false;
  const normalizedProvider = normalizeNewConversationProviderType(providerType);
  // The shared picker's list (provider-model-picker.mjs): Claude Cloud's own
  // models, else the catalog rows of this provider, built as the composer's
  // #model-select builds them, so the pickers agree on order and wording.
  const choices = pickerModelChoices(newConversationPickerSource(catalog), normalizedProvider);
  for (const choice of choices) {
    const option = document.createElement('option');
    option.value = choice.value;
    option.textContent = choice.label;
    target.appendChild(option);
  }
  // The rows follow the provider even when it has no model to offer, so a
  // provider switch never leaves another provider's fields on screen.
  syncNewConversationProviderRows(normalizedProvider);
  if (!target.options.length) {
    // An empty provider says so; there is no model to fall back to.
    target.appendChild(Object.assign(document.createElement('option'), { value: '', textContent: NO_MODELS_TEXT, disabled: true, selected: true }));
    updateNewConversationProviderHelp(normalizedProvider);
    return false;
  }
  // The last model this provider's New Chat started on, else the list's first.
  let lastUsed = '';
  try { lastUsed = String(localStorage.getItem(newChatModelStorageKey(normalizedProvider)) || '').trim(); } catch {}
  const preselected = preselectNewConversationModel(Array.from(target.options, (option) => option.value), { storedModel: lastUsed });
  if (preselected) target.value = preselected;
  updateNewConversationProviderHelp(normalizedProvider);
  syncNewConversationReasoningLabel(normalizedProvider);
  populateNewConversationSizeSelect(normalizedProvider, target.value);
  populateNewConversationContextRow(normalizedProvider, target.value);
  await populateNewConversationReasoningSelect(target.value);
  return true;
}

function selectedNewConversationProvider() {
  return normalizeNewConversationProviderType(
    String(document.getElementById('new-conversation-provider-select')?.value || '').trim(),
  );
}

function isNewConversationCloudSelected() {
  return selectedNewConversationProvider() === CLAUDE_CLOUD_PROVIDER;
}

function syncNewConversationProviderRows(providerType = 'github') {
  const rows = newChatRowVisibility(providerType);
  const cloudRow = document.getElementById('new-conversation-cloud-row');
  if (cloudRow) cloudRow.hidden = !rows.cloudSource;
  if (rows.cloudSource) void ensureNewConversationCloudRepoList();
  const reasoningRow = document.getElementById('new-conversation-reasoning-row');
  if (reasoningRow) reasoningRow.hidden = !rows.reasoning;
  // The folder line reads differently for a chat that does not run in the folder.
  syncNewConversationCwdControls();
}

function newConversationCloudInputs() {
  return {
    repo: document.getElementById('new-conversation-cloud-repo'),
    branch: document.getElementById('new-conversation-cloud-branch'),
  };
}

function renderNewConversationCloudWarnings() {
  const container = document.getElementById('new-conversation-cloud-warnings');
  if (!container) return;
  const { repo, branch } = newConversationCloudInputs();
  const warnings = isNewConversationCloudSelected()
    ? buildCloudSourceWarnings({
      remote: newConversationCloudRemote,
      lookupFailed: newConversationCloudLookupFailed,
      repo: repo?.value || '',
      branch: branch?.value || '',
      environmentId: newConversationClaudeCloudSettingsCache?.environmentId || '',
      repoAccess: cloudRepoAccess(newConversationCloudRepoList, repo?.value || ''),
    })
    : [];
  container.replaceChildren(...warnings.map((warning) => {
    const line = document.createElement('div');
    line.className = 'new-conversation-cloud-warning';
    line.dataset.kind = warning.kind;
    line.textContent = warning.text;
    return line;
  }));
}

// `fields` marks the inputs the message is about; none means a general error.
function showNewConversationCloudError(text = '', fields = []) {
  const errorEl = document.getElementById('new-conversation-cloud-error');
  if (errorEl) {
    errorEl.textContent = text;
    errorEl.hidden = !text;
  }
  const inputs = newConversationCloudInputs();
  for (const [name, input] of Object.entries(inputs)) {
    if (!input) continue;
    if (fields.includes(name)) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }
  const firstInvalid = fields.map((name) => inputs[name]).find(Boolean);
  if (text && firstInvalid) firstInvalid.focus?.();
}

function resetNewConversationCloudState() {
  if (newConversationCloudLookupTimer) clearTimeout(newConversationCloudLookupTimer);
  newConversationCloudLookupTimer = null;
  newConversationCloudLookupSeq += 1;
  newConversationCloudRemote = null;
  newConversationCloudLookupFailed = false;
  newConversationCloudLookupFolder = null;
  newConversationCloudAutoFill = null;
  if (newConversationCloudBranchTimer) clearTimeout(newConversationCloudBranchTimer);
  newConversationCloudBranchTimer = null;
  newConversationCloudBranchSeq += 1;
  newConversationCloudRepoList = null;
  newConversationCloudRepoListPromise = null;
  newConversationCloudBranchList = null;
  newConversationCloudBranchAutoFill = '';
  const { repo, branch } = newConversationCloudInputs();
  if (repo) repo.value = '';
  if (branch) branch.value = '';
  hideNewConversationCloudSuggestions('repo');
  hideNewConversationCloudSuggestions('branch');
  showNewConversationCloudError('');
  renderNewConversationCloudWarnings();
}

// ── Repository and branch suggestions ──

/** Read the repository list once per open; the warnings and an open list follow. */
function ensureNewConversationCloudRepoList() {
  if (newConversationCloudRepoList || newConversationCloudRepoListPromise) return newConversationCloudRepoListPromise;
  const seq = newConversationCloudLookupSeq;
  newConversationCloudRepoListPromise = loadClaudeCloudRepos().then((payload) => {
    // A reset in the meantime (the next open) owns the fields now.
    if (seq !== newConversationCloudLookupSeq) return;
    newConversationCloudRepoList = payload && typeof payload === 'object' ? payload : { ok: false, repos: [] };
    newConversationCloudRepoListPromise = null;
    renderNewConversationCloudWarnings();
    renderNewConversationCloudSuggestions('repo');
  }).catch(() => {
    if (seq === newConversationCloudLookupSeq) newConversationCloudRepoListPromise = null;
  });
  return newConversationCloudRepoListPromise;
}

/** The ↻ next to Repository: read the list afresh from the relay (and Anthropic). */
export async function refreshNewConversationCloudRepoList() {
  const button = document.getElementById('new-conversation-cloud-repo-refresh');
  if (button?.getAttribute('aria-busy') === 'true') return;
  button?.setAttribute('aria-busy', 'true');
  const seq = newConversationCloudLookupSeq;
  try {
    const payload = await loadClaudeCloudRepos({ refresh: true });
    if (seq !== newConversationCloudLookupSeq) return;
    newConversationCloudRepoList = payload && typeof payload === 'object' ? payload : { ok: false, repos: [] };
    renderNewConversationCloudWarnings();
    const { repo } = newConversationCloudInputs();
    if (repo && document.activeElement !== repo) repo.focus?.();
    renderNewConversationCloudSuggestions('repo');
  } finally {
    button?.removeAttribute('aria-busy');
  }
}

function newConversationCloudSuggestList(field) {
  return document.getElementById(`new-conversation-cloud-${field}-list`);
}

/** The entries to offer for what the field holds: `{ value, label, meta }`. */
function newConversationCloudSuggestions(field) {
  const { repo, branch } = newConversationCloudInputs();
  if (field === 'repo') {
    const entries = Array.isArray(newConversationCloudRepoList?.repos) ? newConversationCloudRepoList.repos : [];
    return filterCloudRepoSuggestions(entries, repo?.value || '')
      .map((entry) => ({ value: entry.slug, label: entry.slug, meta: cloudRepoSuggestionMeta(entry) }));
  }
  const list = newConversationCloudBranchList;
  const slug = normalizeCloudRepoInput(repo?.value || '')?.slug || '';
  if (!list || !slug || list.slug !== slug) return [];
  // A default branch the pick wrote in is not a filter: the whole list shows.
  const typed = branch?.value || '';
  const query = typed && typed === newConversationCloudBranchAutoFill ? '' : typed;
  return filterCloudBranchSuggestions(list.branches, query, { defaultBranch: list.defaultBranch })
    .map((name) => ({ value: name, label: name, meta: name === list.defaultBranch ? t('journal.newChat.cloudDefaultBranch', 'default') : '' }));
}

function hideNewConversationCloudSuggestions(field) {
  const list = newConversationCloudSuggestList(field);
  if (list) {
    list.hidden = true;
    list.replaceChildren();
  }
  newConversationCloudInputs()[field]?.setAttribute('aria-expanded', 'false');
  newConversationCloudSuggestActive[field] = -1;
}

/**
 * Show the suggestions for a focused field. The list lives in the modal's
 * flow under the field (a popover would be clipped by the scrolling modal on
 * a phone). Nothing to offer, or the field not focused: no list.
 */
function renderNewConversationCloudSuggestions(field) {
  const input = newConversationCloudInputs()[field];
  const list = newConversationCloudSuggestList(field);
  if (!input || !list) return;
  if (!isNewConversationCloudSelected() || document.activeElement !== input) {
    hideNewConversationCloudSuggestions(field);
    return;
  }
  const suggestions = newConversationCloudSuggestions(field);
  // The list could not be read from Claude Cloud: the recent repositories
  // are still offered, with the reason under them.
  const listError = field === 'repo' && newConversationCloudRepoList && newConversationCloudRepoList.ok === false
    ? String(newConversationCloudRepoList.error?.message || t('journal.newChat.cloudReposUnread', 'The repositories could not be read from Claude Cloud.')).trim()
    : '';
  if (!suggestions.length && !listError) {
    hideNewConversationCloudSuggestions(field);
    return;
  }
  const active = Math.min(newConversationCloudSuggestActive[field], suggestions.length - 1);
  newConversationCloudSuggestActive[field] = active;
  list.replaceChildren(...cloudSuggestionListNodes(suggestions, active, listError));
  list.hidden = false;
  input.setAttribute('aria-expanded', 'true');
}

/** A suggestion taken: the field holds it, and a repository brings its default branch along. */
function pickNewConversationCloudSuggestion(field, value) {
  const { repo, branch } = newConversationCloudInputs();
  const input = field === 'repo' ? repo : branch;
  if (!input) return;
  input.value = value;
  hideNewConversationCloudSuggestions(field);
  if (field === 'repo') {
    const entries = Array.isArray(newConversationCloudRepoList?.repos) ? newConversationCloudRepoList.repos : [];
    const entry = entries.find((candidate) => candidate?.slug === value) || null;
    const defaultBranch = String(entry?.defaultBranch || '').trim();
    // The default branch is preselected; a branch the user typed is kept.
    if (branch && (!branch.value.trim() || branch.value === newConversationCloudBranchAutoFill)) {
      branch.value = defaultBranch;
      newConversationCloudBranchAutoFill = defaultBranch;
    }
    newConversationCloudBranchList = null;
    scheduleNewConversationCloudBranchLookup(0);
  }
  showNewConversationCloudError('');
  renderNewConversationCloudWarnings();
  input.focus?.();
}

/** Read the branches of the repository in the field, unless they are known. */
async function refreshNewConversationCloudBranches() {
  const { repo, branch } = newConversationCloudInputs();
  const slug = normalizeCloudRepoInput(repo?.value || '')?.slug || '';
  if (!slug) {
    newConversationCloudBranchList = null;
    renderNewConversationCloudSuggestions('branch');
    return;
  }
  if (newConversationCloudBranchList?.slug === slug) return;
  const seq = ++newConversationCloudBranchSeq;
  const payload = await loadClaudeCloudBranches(slug);
  if (seq !== newConversationCloudBranchSeq) return;
  // The host could not read them: the field stays a text field, and the
  // default branch from the repository list is still offered.
  const known = (Array.isArray(newConversationCloudRepoList?.repos) ? newConversationCloudRepoList.repos : [])
    .find((entry) => entry?.slug === slug);
  const branches = payload?.ok === true && Array.isArray(payload.branches) ? payload.branches : [];
  const defaultBranch = String((payload?.ok === true && payload.defaultBranch) || known?.defaultBranch || '').trim();
  newConversationCloudBranchList = { slug, branches, defaultBranch };
  // Only an empty field takes the default here: the folder's branch belongs
  // to the folder's repository and stays.
  if (branch && defaultBranch && !branch.value.trim()) {
    branch.value = defaultBranch;
    newConversationCloudBranchAutoFill = defaultBranch;
    renderNewConversationCloudWarnings();
  }
  renderNewConversationCloudSuggestions('branch');
}

function scheduleNewConversationCloudBranchLookup(delayMs = NEW_CHAT_CLOUD_LOOKUP_DEBOUNCE_MS) {
  if (newConversationCloudBranchTimer) clearTimeout(newConversationCloudBranchTimer);
  newConversationCloudBranchTimer = null;
  if (!isNewConversationCloudSelected()) return;
  newConversationCloudBranchTimer = setTimeout(() => {
    newConversationCloudBranchTimer = null;
    void refreshNewConversationCloudBranches();
  }, delayMs);
}

/** Arrow keys walk the open list, Enter takes the marked entry, Escape closes it. */
function handleNewConversationCloudSuggestKey(field, event) {
  const list = newConversationCloudSuggestList(field);
  const open = list && !list.hidden;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (!open) {
      renderNewConversationCloudSuggestions(field);
      if (!list || list.hidden) return;
    }
    const items = [...list.querySelectorAll('.new-conversation-cloud-suggest-item')];
    if (!items.length) return;
    const current = newConversationCloudSuggestActive[field];
    const next = event.key === 'ArrowDown'
      ? (current + 1) % items.length
      : (current <= 0 ? items.length - 1 : current - 1);
    newConversationCloudSuggestActive[field] = next;
    items.forEach((item, index) => item.setAttribute('aria-selected', index === next ? 'true' : 'false'));
    items[next]?.scrollIntoView?.({ block: 'nearest' });
    event.preventDefault();
    return;
  }
  if (!open) return;
  if (event.key === 'Enter') {
    const active = list.querySelectorAll('.new-conversation-cloud-suggest-item')[newConversationCloudSuggestActive[field]];
    if (active) {
      event.preventDefault();
      pickNewConversationCloudSuggestion(field, active.dataset.value || '');
    }
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    hideNewConversationCloudSuggestions(field);
  }
}

function bindNewConversationCloudSuggestions() {
  const inputs = newConversationCloudInputs();
  for (const [field, input] of Object.entries(inputs)) {
    const list = newConversationCloudSuggestList(field);
    if (!input || !list || list.dataset.cloudBound === '1') continue;
    list.dataset.cloudBound = '1';
    input.addEventListener('focus', () => renderNewConversationCloudSuggestions(field));
    input.addEventListener('blur', () => {
      // After the click on an entry, which takes the focus for a moment.
      setTimeout(() => {
        if (document.activeElement !== input) hideNewConversationCloudSuggestions(field);
      }, NEW_CHAT_CLOUD_SUGGEST_BLUR_MS);
    });
    input.addEventListener('keydown', (event) => handleNewConversationCloudSuggestKey(field, event));
    // The entries are buttons: a mousedown would move the focus off the
    // field and close the list before the click lands.
    list.addEventListener('mousedown', (event) => event.preventDefault());
    list.addEventListener('click', (event) => {
      const item = event.target?.closest?.('.new-conversation-cloud-suggest-item');
      if (item) pickNewConversationCloudSuggestion(field, item.dataset.value || '');
    });
  }
}

// Reads origin + branch of the selected folder and fills the two fields.
async function refreshNewConversationCloudSource() {
  if (!isNewConversationCloudSelected()) return;
  const pickedFolder = getNewConversationSelectedCwd();
  const folder = pickedFolder || resolveNewConversationDefaultCwd();
  if (folder === newConversationCloudLookupFolder) {
    renderNewConversationCloudWarnings();
    return;
  }
  const seq = newConversationCloudLookupSeq; // per open: the repo list reads share it
  newConversationCloudLookupFolder = folder;
  let remote = folder ? await loadGitRemote(folder) : null;
  // A newer folder choice (or the next open) owns the fields by now.
  if (seq !== newConversationCloudLookupSeq || folder !== newConversationCloudLookupFolder) return;
  let lookupFailed = !!folder && !remote;
  // Nobody picked the relay's default folder: when it has no repository to
  // offer there is nothing to warn about, the fields are simply typed.
  if (!pickedFolder && !String(remote?.repoUrl || '').trim()) {
    remote = null;
    lookupFailed = false;
  }
  newConversationCloudRemote = remote;
  newConversationCloudLookupFailed = lookupFailed;
  const { repo, branch } = newConversationCloudInputs();
  const next = resolveCloudSourceAutoFill({
    current: { repo: repo?.value || '', branch: branch?.value || '' },
    lastAutoFill: newConversationCloudAutoFill,
    remote,
  });
  if (repo) repo.value = next.repo;
  if (branch) branch.value = next.branch;
  newConversationCloudAutoFill = next.autoFill;
  newConversationCloudBranchAutoFill = next.branch;
  showNewConversationCloudError('');
  renderNewConversationCloudWarnings();
  scheduleNewConversationCloudBranchLookup(0);
}

// Debounced: the manual path fires on every keystroke.
function scheduleNewConversationCloudLookup() {
  if (newConversationCloudLookupTimer) clearTimeout(newConversationCloudLookupTimer);
  newConversationCloudLookupTimer = null;
  if (!isNewConversationCloudSelected()) return;
  newConversationCloudLookupTimer = setTimeout(() => {
    newConversationCloudLookupTimer = null;
    void refreshNewConversationCloudSource();
  }, NEW_CHAT_CLOUD_LOOKUP_DEBOUNCE_MS);
}

function bindNewConversationCloudInputs() {
  for (const [field, input] of Object.entries(newConversationCloudInputs())) {
    if (!input || input.dataset.cloudBound === '1') continue;
    input.dataset.cloudBound = '1';
    input.addEventListener('input', () => {
      // The warnings depend on whether the fields still name the folder's
      // repository and branch; an edit also answers the last error.
      showNewConversationCloudError('');
      renderNewConversationCloudWarnings();
      newConversationCloudSuggestActive[field] = -1;
      renderNewConversationCloudSuggestions(field);
      // A typed branch is the user's own from here on.
      if (field === 'branch') newConversationCloudBranchAutoFill = '';
      else scheduleNewConversationCloudBranchLookup();
    });
  }
  bindNewConversationCloudSuggestions();
}

function resolveNewConversationDefaultCwd() {
  return normalizeKnownCwdPath(defaultSessionWorkspaceRootPath || workspaceRootPath || '');
}

function getNewConversationSelectedCwd() {
  const select = document.getElementById('new-conversation-cwd-select');
  if (!select) return '';
  if (select.value === NEW_CHAT_CUSTOM_CWD_VALUE) {
    return normalizeKnownCwdPath(document.getElementById('new-conversation-cwd-manual')?.value || '');
  }
  return normalizeKnownCwdPath(select.value || '');
}

function syncNewConversationCwdControls() {
  const select = document.getElementById('new-conversation-cwd-select');
  const manual = document.getElementById('new-conversation-cwd-manual');
  const status = document.getElementById('new-conversation-cwd-status');
  if (!select) return;
  const isCustom = select.value === NEW_CHAT_CUSTOM_CWD_VALUE;
  if (manual) manual.hidden = !isCustom;
  if (isNewConversationCloudSelected()) {
    // The folder only supplies the repository and branch for a cloud chat.
    scheduleNewConversationCloudLookup();
    if (status) status.textContent = cloudFolderStatusText(getNewConversationSelectedCwd());
    return;
  }
  if (!status) return;
  if (isCustom) {
    const manualPath = normalizeKnownCwdPath(manual?.value || '');
    status.textContent = manualPath
      ? t('journal.newChat.cwdStartsIn', 'This chat starts in {path}.', { path: manualPath })
      : t('journal.newChat.cwdEnterPath', 'Enter the full path of the launch directory on the relay host.');
    return;
  }
  const selectedPath = normalizeKnownCwdPath(select.value || '');
  if (selectedPath) {
    status.textContent = t('journal.newChat.cwdStartsIn', 'This chat starts in {path}.', { path: selectedPath });
    return;
  }
  const defaultPath = resolveNewConversationDefaultCwd();
  status.textContent = defaultPath
    ? t('journal.newChat.cwdStartsInDefault', 'This chat starts in {path} (relay default).', { path: defaultPath })
    : t('journal.newChat.cwdRelayDefault', 'This chat starts in the relay default directory.');
}

function populateNewConversationCwdSelect() {
  const select = document.getElementById('new-conversation-cwd-select');
  if (!select) return;
  const options = buildKnownCwdOptions({
    currentSessionCwd: getConversationCurrentWorkspaceRootPath(currentConvId) || '',
    workspaceRootPath,
    browserCwd: getRepoBrowserLaunchCwdPath(),
    recentRoots: getRecentWorkspaceRoots(),
  });
  select.innerHTML = '';
  const defaultPath = resolveNewConversationDefaultCwd();
  const defaultOption = document.createElement('option');
  defaultOption.value = '';
  defaultOption.textContent = defaultPath ? t('journal.newChat.cwdDefaultPath', 'Default ({path})', { path: defaultPath }) : t('journal.newChat.cwdDefault', 'Default');
  select.appendChild(defaultOption);
  for (const option of options) {
    const entry = document.createElement('option');
    entry.value = option.path;
    entry.textContent = option.path;
    entry.title = option.note ? `${option.label} (${option.note})` : option.label;
    select.appendChild(entry);
  }
  const customOption = document.createElement('option');
  customOption.value = NEW_CHAT_CUSTOM_CWD_VALUE;
  customOption.textContent = t('journal.newChat.cwdCustom', 'Custom path…');
  select.appendChild(customOption);
  const storedCwd = normalizeKnownCwdPath(localStorage.getItem(NEW_CHAT_CWD_STORAGE_KEY) || '');
  if (storedCwd) {
    const storedKey = storedCwd.toLowerCase();
    const match = Array.from(select.options).find((option) => (
      option.value !== NEW_CHAT_CUSTOM_CWD_VALUE
      && normalizeKnownCwdPath(option.value).toLowerCase() === storedKey
    ));
    if (match) select.value = match.value;
  }
  if (select.dataset.cwdBound !== '1') {
    select.dataset.cwdBound = '1';
    select.addEventListener('change', () => {
      syncNewConversationCwdControls();
      if (select.value === NEW_CHAT_CUSTOM_CWD_VALUE) {
        document.getElementById('new-conversation-cwd-manual')?.focus?.();
      }
    });
  }
  const manual = document.getElementById('new-conversation-cwd-manual');
  if (manual && manual.dataset.cwdBound !== '1') {
    manual.dataset.cwdBound = '1';
    manual.addEventListener('input', syncNewConversationCwdControls);
  }
  const browse = document.getElementById('new-conversation-cwd-browse');
  if (browse && browse.dataset.cwdBound !== '1') {
    browse.dataset.cwdBound = '1';
    browse.addEventListener('click', (event) => {
      event.preventDefault();
      // The picked path lands in the "Custom path…" manual input, so it goes
      // through the exact same submit/validation path as a typed one.
      openRepoBrowserForCwdPick((pickedPath) => {
        const cwdSelect = document.getElementById('new-conversation-cwd-select');
        const manualInput = document.getElementById('new-conversation-cwd-manual');
        if (cwdSelect) cwdSelect.value = NEW_CHAT_CUSTOM_CWD_VALUE;
        if (manualInput) manualInput.value = pickedPath;
        syncNewConversationCwdControls();
      });
    });
  }
  syncNewConversationCwdControls();
}

// The New Chat modal with no provider known to be ready: a note above the
// buttons, Open Settings → Providers as the main button, and the usual Start
// (same id, same handler) as a secondary "Start chat anyway".
function applyNewConversationSetupState(setupRequired) {
  const note = document.getElementById('new-conversation-setup-note');
  const openSettings = document.getElementById('new-conversation-open-settings');
  const confirm = document.getElementById('new-conversation-model-confirm');
  if (note) {
    note.hidden = !setupRequired;
    note.textContent = setupRequired ? SETUP_TEXT : '';
  }
  if (openSettings) {
    openSettings.hidden = !setupRequired;
    if (openSettings.dataset.bound !== '1') {
      openSettings.dataset.bound = '1';
      openSettings.addEventListener('click', (event) => {
        event.preventDefault();
        closeNewConversationModelModal();
        openSettingsModal('providers');
      });
    }
  }
  if (confirm) confirm.textContent = setupRequired ? t('journal.newChat.startAnyway', 'Start chat anyway') : t('journal.newChat.start', 'Start chat');
}

async function openNewConversationModelModal() {
  // A provider the relay does not have answers null: simply not offered.
  const payloads = await loadNewChatPayloads();
  const { catalog, openai: settings, claude: claudeSettings, cursor: cursorSettings, grok: grokSettings } = payloads;
  const { claudeCloud: claudeCloudSettings, deepseek: deepseekSettings, claudeApi: claudeApiSettings } = payloads;
  const { copilot: copilotSettings, openaiApi: openaiApiSettings, geminiPlan: geminiPlanSettings, geminiApi: geminiApiSettings, openaiCodex: openaiCodexSettings, codexPlan: codexPlanSettings } = payloads;
  newConversationCatalogCache = catalog || null;
  newConversationOpenAISettingsCache = settings || null;
  newConversationClaudeSettingsCache = claudeSettings || null;
  newConversationCursorSettingsCache = cursorSettings || null;
  newConversationGrokSettingsCache = grokSettings || null;
  newConversationClaudeCloudSettingsCache = claudeCloudSettings || null;
  newConversationDeepSeekSettingsCache = deepseekSettings || null;
  newConversationClaudeApiSettingsCache = claudeApiSettings || null;
  newConversationOpenAIApiSettingsCache = openaiApiSettings || null; newConversationGeminiApiSettingsCache = geminiApiSettings || null;
  newConversationGeminiPlanSettingsCache = geminiPlanSettings || null; newConversationOpenAICodexSettingsCache = openaiCodexSettings || null; newConversationCodexPlanSettingsCache = codexPlanSettings || null;
  // Fresh answers for the readiness question, shared with the empty screen
  // and the composer. With no provider known to be ready the modal opens in
  // its setup state: Settings is the main button, Start stays as "anyway".
  const readiness = updateProviderReadinessInputs({
    copilot: copilotSettings || null,
    openai: settings || null,
    claude: claudeSettings || null,
    claudeCloud: claudeCloudSettings || null,
    cursor: cursorSettings || null,
    grok: grokSettings || null,
    deepseek: deepseekSettings || null,
    claudeApi: claudeApiSettings || null,
    openaiApi: openaiApiSettings || null,
    geminiPlan: geminiPlanSettings || null, geminiApi: geminiApiSettings || null, openaiCodex: openaiCodexSettings || null, codexPlan: codexPlanSettings || null, qwen: payloads.qwen || null,
    catalog: catalog || null,
  });
  applyNewConversationSetupState(isSetupRequired(readiness));
  syncProjectImportModal();
  // Every open starts from empty cloud fields; the folder lookup refills them.
  resetNewConversationCloudState();
  clearNewConversationClaudeApiRefusal();
  bindNewConversationCloudInputs();
  const providerSelect = document.getElementById('new-conversation-provider-select');
  const options = newChatImportProviderOptions(newChatProviderOptions({
    copilot: copilotSettings, openai: settings, claude: claudeSettings, claudeApi: claudeApiSettings, openaiApi: openaiApiSettings,
    claudeCloud: claudeCloudSettings, cursor: cursorSettings, grok: grokSettings, deepseek: deepseekSettings,
    geminiPlan: geminiPlanSettings, geminiApi: geminiApiSettings, openaiCodex: openaiCodexSettings, codexPlan: codexPlanSettings, qwen: payloads.qwen,
  }));
  if (providerSelect) {
    providerSelect.replaceChildren(...options.map((option) => Object.assign(document.createElement('option'), { value: option.value, textContent: option.label })));
    // With one provider on, the row is a single dead option: hidden.
    const providerRow = document.getElementById('new-conversation-provider-row');
    if (providerRow) providerRow.hidden = options.length <= 1;
    providerSelect.value = preselectedNewChatProvider(options, readLastNewChatProvider());
    if (providerSelect.dataset.modelsBound !== '1') {
      providerSelect.dataset.modelsBound = '1';
      providerSelect.addEventListener('change', () => {
        clearNewConversationClaudeApiRefusal();
        void populateNewConversationModelSelect(providerSelect.value);
      });
    }
  }

  // No provider on: the modal opens in its setup state, with nothing to start.
  const confirm = document.getElementById('new-conversation-model-confirm');
  if (confirm) confirm.hidden = !options.length;
  if (options.length && !(await populateNewConversationModelSelect(providerSelect?.value || options[0].value))) {
    showTransientRelayNotice(t('journal.newChat.noModelsNotice', '{noModels} in Settings → Providers.', { noModels: NO_MODELS_TEXT }), 5000);
    return;
  }
  const modelSelect = document.getElementById('new-conversation-model-select');
  if (modelSelect && modelSelect.dataset.reasoningBound !== '1') {
    modelSelect.dataset.reasoningBound = '1';
    modelSelect.addEventListener('change', () => {
      const provider = String(document.getElementById('new-conversation-provider-select')?.value || '').trim();
      populateNewConversationSizeSelect(provider, modelSelect.value);
      populateNewConversationContextRow(provider, modelSelect.value);
      void populateNewConversationReasoningSelect(modelSelect.value);
    });
  }
  populateNewConversationCwdSelect();
  const modal = document.getElementById('new-conversation-model-modal');
  if (!modal) return;
  modal.classList.add('visible');
  modal.setAttribute('aria-hidden', 'false');
  setTimeout(() => document.getElementById('new-conversation-model-select')?.focus(), 0);
}

function hideNewConversationModelModal() {
  const modal = document.getElementById('new-conversation-model-modal');
  modal?.classList.remove('visible');
  modal?.setAttribute('aria-hidden', 'true');
}

export function closeNewConversationModelModal() {
  if (newConversationInFlight) return;
  hideNewConversationModelModal();
}

// The only writer of the shared "last used" keys on this path, and only once
// the bootstrap has succeeded: an abandoned or rejected New Chat must not
// change what the open conversation or the next one starts with.
function rememberBootstrappedSelection(result = null) {
  const bootstrappedModel = String(result?.preferredModel || result?.selectedModel || '')
    .trim()
    // The composer stores base ids and carries the 1M tier separately.
    .replace(CLAUDE_LONG_CONTEXT_PATTERN, '');
  if (bootstrappedModel) localStorage.setItem(MODEL_STORAGE_KEY, bootstrappedModel);
  const bootstrappedEffort = String(result?.preferredReasoningEffort || '').trim().toLowerCase();
  if (bootstrappedEffort) localStorage.setItem(REASONING_STORAGE_KEY, bootstrappedEffort);
}

// The conversation row exists in both the success and the worker-prestart
// failure case, so both take the same post-create steps.
async function openBootstrappedConversation({
  conversationId,
  payload,
  selectedCwd = '',
  selectedProvider = '',
  selectedSize = '',
}) {
  // Only a bootstrap that actually created the conversation makes the CWD
  // choice sticky, so a rejected path can never become the next chat's default.
  try {
    if (selectedCwd) localStorage.setItem(NEW_CHAT_CWD_STORAGE_KEY, selectedCwd);
    else localStorage.removeItem(NEW_CHAT_CWD_STORAGE_KEY);
  } catch {}
  // The server echoes what it actually bound and stored; the composer picks
  // those up from the conversation row when it opens, so only the shared
  // "last used" storage is updated here. A cloud chat starts from its tab's
  // default model and has no effort, so it must not become what the next
  // local chat starts with.
  if (selectedProvider !== CLAUDE_CLOUD_PROVIDER) rememberBootstrappedSelection(payload);
  rememberNewChatProvider(selectedProvider);
  // What this provider's next New Chat preselects.
  const startedModel = String(payload?.selectedModel || payload?.preferredModel || '').trim();
  try { if (startedModel) localStorage.setItem(newChatModelStorageKey(selectedProvider), startedModel); } catch {}
  // The chosen size becomes the new chat's own, read when its composer is built.
  if (isNewChatImageProvider(selectedProvider) && selectedSize) rememberImageComposerValues(conversationId, { size: selectedSize });
  await refreshConversations();
  // No row (archived view open, the list did not answer): the answer fills one in.
  conversations[conversationId] = withBootstrappedRow(conversations[conversationId], bootstrappedConversationRow(conversationId, payload, { provider: bootstrapProviderType(selectedProvider), model: localStorage.getItem(newChatModelStorageKey(selectedProvider)) }));
  // The dialog closes once openConversation's synchronous part gave the new chat the composer.
  const opened = openConversation(conversationId, { newChat: true });
  hideNewConversationModelModal();
  await opened;
  if (isNewChatImageProvider(selectedProvider)) {
    const contextTierSelect = document.getElementById('context-tier-select');
    if (contextTierSelect && selectedSize && Array.from(contextTierSelect.options).some((option) => option.value === selectedSize)) {
      contextTierSelect.value = selectedSize;
    }
  }
}

async function createNewConversation(selectedModel, selectedReasoningEffort = '', selectedCwd = '') {
  if (newConversationInFlight) return;
  const selectedProvider = selectedNewConversationProvider();
  const isCloud = selectedProvider === CLAUDE_CLOUD_PROVIDER;
  let cloudSource;
  if (isCloud) {
    // Checked before anything is sent: both fields can be fixed in place.
    const { repo, branch } = newConversationCloudInputs();
    const validation = validateCloudSourceInputs({ repo: repo?.value || '', branch: branch?.value || '' });
    if (!validation.ok) {
      showNewConversationCloudError(
        [validation.errors.repo, validation.errors.branch].filter(Boolean).join(' '),
        Object.keys(validation.errors),
      );
      return;
    }
    showNewConversationCloudError('');
    cloudSource = validation.cloudSource;
  }
  const projectImport = readProjectImportRequest();
  if (projectImport === null) return;
  setNewConversationInFlight(true);
  const confirmButton = document.getElementById('new-conversation-model-confirm');
  if (confirmButton) confirmButton.disabled = true;
  const selectedSize = String(document.getElementById('new-conversation-size-select')?.value || '').trim().toLowerCase();
  if (isNewChatImageProvider(selectedProvider) && selectedSize) {
    localStorage.setItem(OPENAI_IMAGE_SIZE_STORAGE_KEY, selectedSize);
  }
  try {
    const result = await bootstrapConversationSession({
      model: selectedModel || undefined,
      providerType: bootstrapProviderType(selectedProvider),
      reasoningEffort: isCloud
        ? undefined
        : (String(selectedReasoningEffort || '').trim().toLowerCase() || undefined),
      // Bootstrap writes the conversation's preferences, so the current mode has
      // to travel with it or every new chat would come back as the default one.
      // The composer's selector wins over storage: storage holds the last
      // explicit choice, which is not the mode of the conversation on screen.
      // A cloud session has no relay modes, so it never inherits Plan or Ask; an import runs in agent mode.
      relayMode: projectImport ? 'agent' : isCloud
        ? 'agent'
        : (String(
          // With a cloud chat on screen the selector is hidden and pinned to
          // "agent": that is not a choice, so the last explicit one applies.
          (isClaudeCloudConversation(conversations[currentConvId]) ? '' : document.getElementById('mode-select')?.value)
          || localStorage.getItem(MODE_STORAGE_KEY)
          || '',
        ).trim() || undefined),
      workspaceRootPath: selectedCwd || undefined,
      // Claude Cloud only: the repository (and branch) the session clones.
      cloudSource,
      projectImport,
      title: 'New Conversation', // i18n-ignore: the relay's placeholder title, compared as data
    });
    const nextConversationId = String(result?.conversationId || '').trim();
    if (!nextConversationId) {
      showTransientRelayNotice(t('journal.newChat.startFailedRetry', 'Could not start a new conversation session. Please try again.'));
      return;
    }
    await openBootstrappedConversation({
      conversationId: nextConversationId,
      payload: result,
      selectedCwd,
      selectedProvider,
      selectedSize,
    });
    if (result?.workspaceRootWarning) {
      showTransientRelayNotice(String(result.workspaceRootWarning), 7000);
    }
    if (result?.defaultSessionWorkspaceRootWarning) {
      showTransientRelayNotice(String(result.defaultSessionWorkspaceRootWarning), 7000);
    }
  } catch (error) {
    // A worker that fails to prestart still leaves a committed conversation
    // bound to the requested provider. Open it so the user can retry from the
    // chat instead of hunting for an orphaned row in the sidebar.
    const createdConversationId = error?.payload?.conversationCreated
      ? String(error.payload.conversationId || '').trim()
      : '';
    let recovered = false;
    if (createdConversationId) {
      try {
        await openBootstrappedConversation({
          conversationId: createdConversationId,
          payload: error.payload,
          selectedCwd,
          selectedProvider,
          selectedSize,
        });
        recovered = true;
      } catch {
        // Fall through to the failure notice below with the modal closed; the
        // conversation exists and the sidebar refresh will show it.
      }
    }
    // A Claude Cloud rejection (bad repository or branch, provider switched
    // off, no environment) belongs next to the fields it is about.
    const cloudError = isCloud && !recovered
      ? cloudBootstrapErrorModel({ code: error?.payload?.code, message: error?.payload?.error })
      : null;
    if (cloudError) {
      showNewConversationCloudError(cloudError.text, cloudError.field ? [cloudError.field] : []);
      return;
    }
    // Claude API refused to start (this month's cap, no key, switched off):
    // nothing was bound. The relay's words stay in the modal, with the way
    // to fix it and the same chat on the subscription.
    const claudeApiActions = !recovered && selectedProvider === 'claude-api'
      ? newChatClaudeApiRefusalActions(error?.payload?.code, {
        subscriptionOffered: newConversationProviderOffered('claude'),
      })
      // A bridge provider's refusals (no key, switched off, a model it lacks): the settings.
      : (!recovered && (isModelBridgeKind(selectedProvider) || selectedProvider === 'openai-codex') ? newChatOpenAIApiRefusalActions(error?.payload?.code) : []);
    if (claudeApiActions.length) {
      showNewConversationClaudeApiRefusal(error?.message || t('journal.newChat.claudeApiFailed', 'Claude API could not start this chat.'), claudeApiActions, selectedModel, { startNewConversationOnSubscription, closeNewConversationModelModal, runRelayErrorCta });
      return;
    }
    if (!recovered && showProjectImportRefusal(error)) return;
    showTransientRelayNotice(recovered
      // The chat is usable, but its worker did not start, so say what broke.
      ? t('journal.newChat.sessionStartFailed', 'The chat was created, but its session could not start: {reason}.', { reason: error?.message || t('common.error.unknown', 'unknown error') })
      // Otherwise the modal stays open so the user can fix the CWD/model and retry.
      : (error?.message || t('journal.newChat.startFailed', 'Could not start a new conversation session.')));
  } finally {
    setNewConversationInFlight(false);
    if (confirmButton) confirmButton.disabled = false;
  }
}

function newConversationProviderOffered(provider) {
  return Array.from(document.getElementById('new-conversation-provider-select')?.options || [])
    .some((option) => option.value === provider);
}

function clearNewConversationClaudeApiRefusal() {
  const note = document.getElementById('new-conversation-refusal');
  if (!note) return;
  note.replaceChildren();
  note.hidden = true;
}

// The same chat, started on the Claude provider: its model when the Claude
// list has it, the choices the modal holds otherwise.
async function startNewConversationOnSubscription(model) {
  const providerSelect = document.getElementById('new-conversation-provider-select');
  if (!providerSelect || newConversationInFlight) return;
  clearNewConversationClaudeApiRefusal();
  // The effort chosen for the refused chat: rebuilding the lists for Claude
  // would fall back to the stored one.
  const effort = String(document.getElementById('new-conversation-reasoning-select')?.value || '').trim().toLowerCase();
  providerSelect.value = 'claude';
  await populateNewConversationModelSelect('claude');
  const modelSelect = document.getElementById('new-conversation-model-select');
  if (modelSelect && Array.from(modelSelect.options).some((option) => option.value === model)) {
    modelSelect.value = model;
    await populateNewConversationReasoningSelect(model);
  }
  const reasoningSelect = document.getElementById('new-conversation-reasoning-select');
  if (effort && reasoningSelect && Array.from(reasoningSelect.options).some((option) => option.value === effort)) {
    reasoningSelect.value = effort;
  }
  await confirmNewConversationModel();
}

export async function confirmNewConversationModel() {
  if (newConversationInFlight) return;
  clearNewConversationClaudeApiRefusal();
  const selectedModel = String(document.getElementById('new-conversation-model-select')?.value || '').trim();
  const selectedReasoningEffort = String(document.getElementById('new-conversation-reasoning-select')?.value || '').trim().toLowerCase();
  if (!selectedModel) return;
  const selectedCwd = getNewConversationSelectedCwd();
  // The modal stays open until the bootstrap succeeds; createNewConversation
  // closes it, so a rejected CWD or model keeps the selection editable.
  await createNewConversation(selectedModel, selectedReasoningEffort, selectedCwd);
}

export async function newConversation() {
  if (IS_SHARED_VIEW) {
    showTransientRelayNotice(t('journal.shared.readOnly', 'Shared conversations are read-only.'));
    return;
  }
  if (newConversationInFlight) return;
  await openNewConversationModelModal();
}

export function initConversationListLazyLoading() {
  const el = getConversationListElement();
  if (!el || el.dataset.lazyLoadBound === '1') return;
  el.dataset.lazyLoadBound = '1';
  el.addEventListener('scroll', () => {
    conversationListAutoLoadBlockedUntil = 0;
    if (isActiveFilterApplied()) return;
    void conversationListLoader.handleBoundaryDistance(getConversationListBoundaryDistance());
  }, { passive: true });
  scheduleConversationListBoundaryCheck();
}

// ── 🔥 Active only ──
// The toggle left of the title filter. A row shows while it works (the same
// verdict as its colour and spinner, plus a queued turn), was active in the
// slider's window, or a card waits in it for the person (the "N open"
// questions and Safety checks this page holds, and the Inbox's list, which
// adds plan cards and relay asks). Not applied in the Archived view.

function isActiveFilterApplied() {
  return conversationListActiveOnly && !conversationListArchivedView;
}

export function isConversationListActiveOnly() {
  return conversationListActiveOnly;
}

/** Condition 1: the row's working state, or a turn the relay holds queued for it. */
function conversationWorksForActiveFilter(conversation, view) {
  return view?.working === true
    || conversation?.activeTurn === true
    || String(conversation?.sessionState || '').trim() === 'running_turn';
}

/**
 * Sessions known to be active that no loaded page holds yet: a waiting card's
 * conversation, a worker processing a session no loaded row is bound to.
 * Recent rows need no such list: the pages come newest first.
 */
function activeFilterMissingIds() {
  const missing = new Set();
  // A loaded record counts whatever its view: an archived conversation the
  // Archived view brought in is not missing from the live list.
  const loaded = (id) => Object.hasOwn(conversations, id);
  const consider = (id) => {
    if (!loaded(id) && !activeFilterAbandonedIds.has(id)) missing.add(id);
  };
  for (const id of Object.keys(getPendingQuestionCountsByConversation())) consider(id);
  for (const id of getInboxWaitingConversationIds()) consider(id);
  // A new conversation's worker goes by the conversation's id until its SDK
  // session is bound, so both name a loaded row.
  const boundSessions = new Set();
  for (const conversation of Object.values(conversations)) {
    const sdkSessionId = String(conversation?.sdkSessionId || '').trim();
    if (sdkSessionId) boundSessions.add(sdkSessionId);
    const id = String(conversation?.id || '').trim();
    if (id) boundSessions.add(id);
  }
  for (const [sdkSessionId, state] of sessionWorkerStates) {
    if (String(state?.status || '').trim().toLowerCase() === 'processing' && !boundSessions.has(sdkSessionId)) {
      consider(`session:${sdkSessionId}`);
    }
  }
  return missing;
}

function conversationListCursorKey() {
  try {
    return JSON.stringify(conversationListLoader.getState().nextCursor ?? null);
  } catch {
    return '';
  }
}

/**
 * The active sessions still chased on unloaded pages. Each page loaded in
 * which none of them turned up counts; after ACTIVE_FILTER_MAX_STALE_PAGES
 * such pages they are given up (a card in an archived conversation, a
 * worker of a session the list never holds), so the drain cannot page
 * through the whole history for an id that is never there.
 */
function activeFilterChasedMissingIds() {
  const missing = activeFilterMissingIds();
  const chase = noteMissingChase(activeFilterChase, { cursorKey: conversationListCursorKey(), missingCount: missing.size });
  if (chase.exhausted) {
    for (const id of missing) activeFilterAbandonedIds.add(id);
    activeFilterChase = null;
    return new Set();
  }
  activeFilterChase = chase;
  return missing;
}

/** Whether a page drain is due: always under a title filter, under 🔥 only until it is complete. */
function conversationListNeedsDrain() {
  if (normalizeConversationFilter(conversationListFilterText)) return true;
  if (!isActiveFilterApplied()) return false;
  const state = conversationListLoader.getState();
  if (!state.hasMore) return false;
  return activeFilterNeedsMorePages({
    hasMore: state.hasMore,
    cursorTimeMs: parseConversationTimeMs(state.nextCursor?.beforeUpdatedAt),
    missingCount: activeFilterChasedMissingIds().size,
    // The cursor is a relay time: measured on the relay's clock.
    now: estimateRelayNowMs(Object.values(conversations)),
    windowMs: activeWindowMs(),
  });
}

/**
 * After a paint under 🔥: start a drain when the list is not complete for it,
 * once per state of what is missing (a drain that gave up is not restarted
 * on every render, only when the cursor or the missing set changes).
 */
function maybeDrainForActiveFilter() {
  if (!isActiveFilterApplied() || conversationFilterDrainActive) return;
  if (!conversationListNeedsDrain()) return;
  const key = `${conversationListCursorKey()}#${[...activeFilterMissingIds()].sort().join('|')}`;
  if (key === activeFilterDrainKey) return;
  activeFilterDrainKey = key;
  void drainConversationListForFilter();
}

// setTimeout's longest delay; a longer one fires at once.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** One timer, for the moment the next row leaves the window (0: none). */
function scheduleActiveFilterEdge(edgeMs) {
  const at = Number(edgeMs) || 0;
  if (at === activeFilterEdgeAt) return;
  if (activeFilterEdgeTimer) clearTimeout(activeFilterEdgeTimer);
  activeFilterEdgeTimer = null;
  activeFilterEdgeAt = at;
  if (!at) return;
  // A little past the edge, so the row is out of the window when it repaints.
  const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, at - Date.now()) + 25);
  activeFilterEdgeTimer = setTimeout(() => {
    activeFilterEdgeTimer = null;
    activeFilterEdgeAt = 0;
    renderConvList();
  }, delay);
  activeFilterEdgeTimer?.unref?.();
}

function syncActiveFilterButton(count) {
  syncActiveFilterControls({ activeOnly: conversationListActiveOnly, archivedView: conversationListArchivedView, count, firstPageLoaded: conversationListFirstPageLoaded });
}

/**
 * The list under a new 🔥 view (switched on or off, another window): a running
 * drain restarts under it, and the pages are judged afresh. The paint starts
 * what 🔥 needs: the drain for unloaded pages (in a microtask), the timer. The
 * status speaks after that microtask, so it says "searching" while the drain
 * runs rather than a partial count; the drain's end announces the result.
 */
function repaintForActiveFilterChange() {
  conversationFilterGeneration += 1;
  activeFilterDrainKey = '';
  activeFilterChase = null;
  renderConvList();
  queueMicrotask(() => announceConversationFilterResults());
}

/** Turns 🔥 on or off, remembered in this browser. */
export function setConversationListActiveOnly(on) {
  const next = on === true;
  if (next === conversationListActiveOnly) return;
  conversationListActiveOnly = next;
  writeActiveFilterSetting(next);
  // Switched on anew: what an earlier chase gave up on is looked for again.
  activeFilterAbandonedIds.clear();
  const list = getConversationListElement();
  if (list) list.scrollTop = 0;
  repaintForActiveFilterChange();
}

export function toggleConversationListActiveOnly() {
  setConversationListActiveOnly(!conversationListActiveOnly);
}

// A title filter has to search conversations that only exist on unloaded pages,
// so an active filter drains the remaining pages in the background. Each page
// re-renders via applyPage, so matches appear as they load. Under 🔥 alone the
// drain stops as soon as the pages hold every active session (see
// conversationListNeedsDrain).
// A filter change aborts the running drain and starts a fresh one, so the new
// filter gets a full retry budget.
async function drainConversationListForFilter() {
  if (conversationFilterDrainActive) return;
  conversationFilterDrainActive = true;
  const generation = conversationFilterGeneration;
  renderConvList();
  try {
    await drainRemainingPages(
      conversationListLoader,
      () => generation === conversationFilterGeneration && conversationListNeedsDrain(),
    );
  } finally {
    conversationFilterDrainActive = false;
    const filterActive = !!normalizeConversationFilter(conversationListFilterText) || isActiveFilterApplied();
    if (generation !== conversationFilterGeneration && conversationListNeedsDrain()) {
      void drainConversationListForFilter();
    } else {
      // The "Searching older conversations…" footer keys off the drain flag.
      renderConvList();
      if (filterActive) announceConversationFilterResults();
    }
  }
}

// Announced only when the (debounced) filter applies and when its drain ends,
// not on every page render, so screen readers are not flooded while typing.
// Unchanged text is not rewritten: refresh-triggered drains (session bind,
// reconnect) must not re-announce without a user action.
function announceConversationFilterResults() {
  const status = document.getElementById('conv-filter-status');
  if (!status) return;
  const activeFilter = normalizeConversationFilter(conversationListFilterText);
  let text = '';
  if (isActiveFilterApplied()) {
    // The rows the last paint let through, both filters applied.
    const count = lastFilteredRowCount;
    if (conversationFilterDrainActive) {
      text = count
        ? t('journal.filter.soFarSearching', '{matches} so far, searching older conversations', { matches: describeActiveMatchCount(count) })
        : t('journal.filter.noActiveYet', 'No active sessions yet, searching older conversations');
    } else if (conversationListNeedsDrain()) {
      // The drain gave up with pages left, so the search is not complete.
      text = describeActiveMatchCount(count, { loadedOnly: true });
    } else {
      text = describeActiveMatchCount(count);
    }
  } else if (activeFilter) {
    const count = filterConversations(Object.values(conversations), activeFilter).length;
    if (!conversationListLoader.getState().hasMore) {
      text = describeFilterMatchCount(count);
    } else if (conversationFilterDrainActive) {
      text = t('journal.filter.soFarSearching', '{matches} so far, searching older conversations', { matches: describeFilterMatchCount(count) });
    } else {
      // The drain gave up with pages left, so the search is not complete.
      text = describeFilterMatchCount(count, { loadedOnly: true });
    }
  }
  if (status.textContent !== text) status.textContent = text;
}

export function setConversationListFilter(text) {
  const next = String(text ?? '');
  if (next === conversationListFilterText) return;
  conversationListFilterText = next;
  conversationFilterGeneration += 1;
  const list = getConversationListElement();
  if (list) list.scrollTop = 0;
  renderConvList();
  if (normalizeConversationFilter(next)) void drainConversationListForFilter();
  announceConversationFilterResults();
}

export function initConversationFilter() {
  const input = document.getElementById('conv-filter-input');
  const clearButton = document.getElementById('conv-filter-clear');
  if (!input || input.dataset.filterBound === '1') return;
  input.dataset.filterBound = '1';
  let debounceTimer = null;
  const syncClearButton = () => {
    if (clearButton) clearButton.hidden = input.value === '';
  };
  const applyFilterNow = () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    syncClearButton();
    setConversationListFilter(input.value);
  };
  input.addEventListener('input', () => {
    syncClearButton();
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(applyFilterNow, CONV_FILTER_DEBOUNCE_MS);
  });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || input.value === '') return;
    event.stopPropagation();
    input.value = '';
    applyFilterNow();
  });
  clearButton?.addEventListener('click', () => {
    input.value = '';
    applyFilterNow();
    input.focus();
  });
  syncClearButton();
  // 🔥: a native button (Enter and Space work), and the empty state's way out.
  const activeToggle = document.getElementById('conv-active-toggle');
  activeToggle?.addEventListener('click', () => toggleConversationListActiveOnly());
  initActiveWindowSlider({ onChange: () => repaintForActiveFilterChange(), onReset: () => setConversationListActiveOnly(false) });
  getConversationListElement()?.addEventListener('click', (event) => {
    const off = event.target instanceof Element ? event.target.closest('[data-active-filter-off]') : null;
    if (!off) return;
    event.preventDefault();
    event.stopPropagation();
    setConversationListActiveOnly(false);
    activeToggle?.focus();
  });
  syncActiveFilterButton(lastFilteredRowCount);
}

// ── Archive, and the row's context menu ──

// Which of the two views the sidebar shows: the live conversations, or the
// archived ones (the 🗄 toggle in the filter row).
let conversationListArchivedView = false;

export function isArchivedConversationsView() {
  return conversationListArchivedView;
}

export async function toggleArchivedConversations(next = !conversationListArchivedView) {
  // A group held open by a drop belongs to the view it happened in.
  if ((next === true) !== conversationListArchivedView) convListTransientOpenGroups.clear();
  conversationListArchivedView = next === true;
  const toggle = document.getElementById('conv-archived-toggle');
  if (toggle) {
    toggle.setAttribute('aria-pressed', conversationListArchivedView ? 'true' : 'false');
    toggle.title = conversationListArchivedView ? t('journal.archived.back', 'Back to the conversations') : t('journal.archived.show', 'Show archived conversations');
    toggle.setAttribute('aria-label', toggle.title);
  }
  const banner = document.getElementById('conv-archived-banner');
  if (banner) banner.hidden = !conversationListArchivedView;
  renderConvList();
  // The other view's pages come from the relay; the records already known
  // (an archived chat that was open, say) show at once.
  await refreshConversations({ preservePagination: false });
}

async function setConversationArchived(id, archived, body = {}) {
  const result = await (archived ? archiveConversationApi(id, body) : unarchiveConversationApi(id));
  if (!result) return false;
  if (result.ok === false) {
    showTransientRelayNotice(
      String(result.message || '').trim() || (archived ? t('journal.archive.failed', 'This conversation could not be archived.') : t('journal.archive.unarchiveFailed', 'This conversation could not be unarchived.')),
      6000,
    );
    return false;
  }
  if (conversations[id]) conversations[id].archived = archived;
  conversationPayloadCache.forget(id);
  renderConvList();
  window.syncChatTitleControls?.();
  window.syncComposerButtonState?.();
  return true;
}

const ARCHIVE_CONFIRM_KIND = 'archive-confirm';

/** Resolves true when the user confirms; Cancel, Escape, the backdrop or × keep the chat. */
function askBeforeArchive(id, confirmation) {
  const title = String(conversations[id]?.title || '').trim();
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    openSummaryModal({
      title: t('journal.archive.confirmTitle', 'Archive session'),
      subtitle: title,
      kind: ARCHIVE_CONFIRM_KIND,
      bodyHtml: `
        <p>${escHtml(confirmation.message)}</p>
        <p>${escHtml(confirmation.detail)}</p>
        <div class="summary-modal-actions">
          <button class="chat-title-action-btn" type="button" data-archive-confirm="1">🗄️ ${t('journal.row.archive', 'Archive')}</button>
          <button class="chat-title-action-btn" type="button" data-archive-cancel="1">${t('common.action.cancel', 'Cancel')}</button>
        </div>
      `,
    });
    // Runs on every way out of the modal, another modal replacing it included.
    setSummaryModalLeaveHandler(ARCHIVE_CONFIRM_KIND, () => settle(false));
    const body = document.getElementById('summary-modal-body');
    body?.querySelector('[data-archive-confirm]')?.addEventListener('click', (event) => {
      event.preventDefault();
      settle(true);
      closeSummaryModal();
    }, { once: true });
    const cancel = body?.querySelector('[data-archive-cancel]');
    cancel?.addEventListener('click', (event) => {
      event.preventDefault();
      closeSummaryModal();
    }, { once: true });
    cancel?.focus?.();
  });
}

export async function archiveConv(e, id) {
  e?.stopPropagation?.();
  closeContextMenu();
  // A chat whose process is live (green, idle or not) asks first: archiving
  // stops that process. The relay still refuses a chat with a running turn.
  const conversation = conversations[id];
  const view = conversation ? conversationRowState(conversation) : null;
  const confirmation = archiveConfirmationFor({
    archived: conversation?.archived === true,
    visualState: view?.visualState,
    running: conversationHasActiveTurn(id) || conversation?.activeTurn === true || view?.processing === true,
  });
  const cards = await askAboutOpenCards(id, { title: conversation?.title, confirmation, orAsk: () => askBeforeArchive(id, confirmation) });
  if (cards !== null) await setConversationArchived(id, true, archiveCardsBody(cards));
}

export async function unarchiveConv(e, id) {
  e?.stopPropagation?.();
  closeContextMenu();
  await setConversationArchived(id, false);
}

/** The entries of a conversation row's menu. */
function conversationMenuItems(id) {
  const conversation = conversations[id];
  if (!conversation) return [];
  const isCurrent = currentConvId === id;
  const sdkSessionId = String(conversation.sdkSessionId || '').trim();
  const workerState = sdkSessionId ? getSessionWorkerState(sdkSessionId) : null;
  const running = conversationHasActiveTurn(id) || isConversationProcessing(conversation, workerState);
  const openFirst = async (then) => {
    if (!isCurrent) await openConversation(id);
    then();
  };
  const groupId = String(conversation.groupId || '').trim();
  const groupInfo = groupId ? conversationGroups[groupId] || null : null;
  const isHead = !!groupId && groupInfo?.parentConversationId === id;
  // Group entries: a head carries the group's actions; a member can leave or
  // move, and step up or down the group's order (the keyboard's way to do
  // what a drag does); an ungrouped conversation can join or start a group.
  const memberIds = !groupId || isHead
    ? []
    : (lastConvListDragItems.find((item) => item.kind === 'head' && item.groupId === groupId)?.memberIds || []);
  const stepEntries = memberIds.includes(id)
    ? ['up', 'down'].map((direction) => {
        const step = groupMoveStep(memberIds, id, direction);
        return {
          id: `group-move-${direction}`,
          label: direction === 'up' ? t('journal.menu.moveUp', 'Move up') : t('journal.menu.moveDown', 'Move down'),
          disabled: !step,
          onSelect: () => { if (step) void placeConversationInGroupOrder(id, groupId, step.beforeConversationId); },
        };
      })
    : [];
  const groupEntries = !groupId
    ? [{ id: 'group-add', label: t('journal.menu.addToGroup', 'Add to group…'), onSelect: () => { openConversationGroupPicker(id); } }]
    : [
        ...(isHead ? groupMenuItems(groupId) : []),
        ...(isHead ? [MENU_SEPARATOR] : []),
        ...stepEntries,
        { id: 'group-move', label: t('journal.menu.moveToGroup', 'Move to another group…'), onSelect: () => { openConversationGroupPicker(id); } },
        { id: 'group-remove', label: t('journal.menu.removeFromGroup', 'Remove from group'), onSelect: () => { void removeConversationFromGroup(id); } },
      ];
  return [
    { id: 'open', label: t('journal.menu.open', 'Open'), onSelect: () => { void openConversation(id, { fromList: true }); } },
    { id: 'edit-title', label: t('journal.menu.editTitle', 'Edit title'), onSelect: () => { void openFirst(() => window.openChatTitleEditor?.()); } },
    MENU_SEPARATOR,
    { id: 'stop-turn', label: t('journal.menu.stopTurn', 'Stop turn'), disabled: !running, onSelect: () => { void openFirst(() => openStopTurnConfirmationForConversation(id)); } },
    { id: 'kill-session', label: t('journal.menu.killSession', 'Kill session'), disabled: !workerState && !sdkSessionId, onSelect: () => { void openFirst(() => window.openKillSessionConfirmation?.()); } },
    MENU_SEPARATOR,
    ...groupEntries,
    MENU_SEPARATOR,
    ...botSessionMenuItems(id, conversation),
    conversation.archived === true
      ? { id: 'unarchive', label: t('journal.row.unarchive', 'Unarchive'), onSelect: () => { void unarchiveConv(null, id); } }
      : { id: 'archive', label: t('journal.row.archive', 'Archive'), onSelect: () => { void archiveConv(null, id); } },
    { id: 'delete', label: t('common.action.delete', 'Delete'), danger: true, onSelect: () => { void deleteConv({ stopPropagation() {} }, id); } },
  ];
}

/** The group actions of a head row (live or synthetic): archive, stop, rename, dissolve. */
function groupMenuItems(groupId) {
  const id = String(groupId || '').trim();
  if (!id || !conversationGroups[id]) return [];
  const pendingByConversation = getPendingQuestionCountsByConversation();
  const rows = groupMemberRows(id, { inViewOnly: false });
  const liveRows = rows.filter((row) => row.archived !== true);
  // What the action stops: every turn and every stoppable background task,
  // in a member that waits on a card as much as in one that works.
  const running = liveRows.filter((row) => conversationRowState(row, pendingByConversation).live).length;
  return [
    { id: 'group-archive', label: t('journal.menu.archiveGroupCount', 'Archive group ({count})', { count: liveRows.length }), disabled: !liveRows.length, onSelect: () => { void archiveConversationGroup(id); } },
    { id: 'group-stop', label: t('journal.menu.stopAllCount', 'Stop all running ({count})', { count: running }), disabled: !running, onSelect: () => { void stopConversationGroup(id); } },
    { id: 'group-rename', label: t('journal.group.rename', 'Rename group'), onSelect: () => { openConversationGroupRename(id); } },
    ...projectGroupMenuItems(id),
    { id: 'group-dissolve', label: t('journal.group.dissolve', 'Dissolve group'), onSelect: () => { void dissolveConversationGroup(id); } },
  ];
}

/** Resolves true when the user confirms; Cancel, Escape, the backdrop or × say no. */
function askConfirmation({ title, subtitle = '', message, detail = '', confirmLabel, kind }) {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    openSummaryModal({
      title,
      subtitle,
      kind,
      bodyHtml: `
        <p>${escHtml(message)}</p>
        ${detail ? `<p>${escHtml(detail)}</p>` : ''}
        <div class="summary-modal-actions">
          <button class="chat-title-action-btn" type="button" data-confirm="1">${escHtml(confirmLabel)}</button>
          <button class="chat-title-action-btn" type="button" data-cancel="1">${t('common.action.cancel', 'Cancel')}</button>
        </div>
      `,
    });
    setSummaryModalLeaveHandler(kind, () => settle(false));
    const body = document.getElementById('summary-modal-body');
    body?.querySelector('[data-confirm]')?.addEventListener('click', (event) => {
      event.preventDefault();
      settle(true);
      closeSummaryModal();
    }, { once: true });
    const cancel = body?.querySelector('[data-cancel]');
    cancel?.addEventListener('click', (event) => {
      event.preventDefault();
      closeSummaryModal();
    }, { once: true });
    cancel?.focus?.();
  });
}

function groupActionFailed(result, fallback) {
  showTransientRelayNotice(String(result?.error || result?.message || '').trim() || fallback, 6000);
}

/** Archive every member that can be archived now; the skipped ones are named. */
async function archiveConversationGroup(groupId) {
  closeContextMenu();
  const name = groupDisplayName(groupId);
  const liveRows = groupMemberRows(groupId, { inViewOnly: false }).filter((row) => row.archived !== true);
  const pendingByConversation = getPendingQuestionCountsByConversation();
  const busy = liveRows.filter((row) => conversationRowState(row, pendingByConversation).live).length;
  const confirmed = await askConfirmation({
    title: t('journal.group.archive', 'Archive group'),
    subtitle: name,
    kind: 'group-archive-confirm',
    message: tp('journal.group.archiveConfirm', { one: 'Archive the {count} session of this group?', other: 'Archive the {count} sessions of this group?' }, { count: liveRows.length }),
    detail: busy
      ? tp('journal.group.archiveBusy', { one: '{count} of them is still working and will stay; stop them first to archive everything.', other: '{count} of them are still working and will stay; stop them first to archive everything.' }, { count: busy })
      : t('journal.group.archiveIdle', 'Archiving stops their idle processes. The chats stay in the Archived view.'),
    confirmLabel: `🗄️ ${t('journal.group.archive', 'Archive group')}`,
  });
  if (!confirmed) return;
  const result = await archiveConversationGroupApi(groupId);
  if (!result) return;
  if (result.ok === false) return groupActionFailed(result, t('journal.group.archiveFailed', 'The group could not be archived.'));
  const skipped = Array.isArray(result.skipped) ? result.skipped : [];
  for (const id of result.archived || []) {
    if (conversations[id]) conversations[id].archived = true;
    conversationPayloadCache.forget(id);
  }
  renderConvList();
  if (skipped.length) {
    const names = skipped.map((entry) => `“${String(entry.title || entry.id).trim()}”`).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b }));
    showTransientRelayNotice(t('journal.group.archivedSkipped', '{count} archived; still working and kept: {names}.', { count: result.archived?.length || 0, names }), 8000);
  } else {
    showTransientRelayNotice(tp('journal.group.archivedCount', { one: '{count} session archived.', other: '{count} sessions archived.' }, { count: result.archived?.length || 0 }), 4000);
  }
  // The relay's conversation_group_changed event applies the change in place.
}

/** A stop for every member's live turn and stoppable background task. */
async function stopConversationGroup(groupId) {
  closeContextMenu();
  const name = groupDisplayName(groupId);
  const confirmed = await askConfirmation({
    title: t('journal.group.stopAll', 'Stop all running'),
    subtitle: name,
    kind: 'group-stop-confirm',
    message: t('journal.group.stopConfirm', 'Stop every running turn and background task in this group?'),
    detail: t('journal.group.stopDetail', 'Each session stops at its next safe point; the chats stay where they are.'),
    confirmLabel: `⏹ ${t('journal.group.stopAllButton', 'Stop all')}`,
  });
  if (!confirmed) return;
  const result = await stopConversationGroupApi(groupId);
  if (!result) return;
  if (result.ok === false) {
    groupActionFailed(result, t('journal.group.stopFailed', 'The group could not be stopped.'));
    return;
  }
  const turns = result.turns?.length || 0;
  const tasks = result.tasks?.length || 0;
  const unstoppable = result.unstoppable?.length || 0;
  const parts = [];
  if (turns) parts.push(tp('journal.group.stopTurns', { one: '{count} turn', other: '{count} turns' }, { count: turns }));
  if (tasks) parts.push(tp('journal.group.stopTasks', { one: '{count} background task', other: '{count} background tasks' }, { count: tasks }));
  let text = !parts.length ? t('journal.group.stopNothing', 'Nothing was running in this group.')
    : parts.length === 2 ? t('journal.group.stopRequestedBoth', 'Stop requested for {turns} and {tasks}.', { turns: parts[0], tasks: parts[1] })
      : t('journal.group.stopRequested', 'Stop requested for {what}.', { what: parts[0] });
  if (unstoppable) text += ` ${tp('journal.group.stopUnstoppable', { one: '{count} task has no Stop button; use Kill session there.', other: '{count} tasks have no Stop button; use Kill session there.' }, { count: unstoppable })}`;
  showTransientRelayNotice(text, 6000);
}

/** Members become ungrouped rows; nothing else changes. */
async function dissolveConversationGroup(groupId) {
  closeContextMenu();
  const confirmed = await askConfirmation({
    title: t('journal.group.dissolve', 'Dissolve group'),
    subtitle: groupDisplayName(groupId),
    kind: 'group-dissolve-confirm',
    message: t('journal.group.dissolveConfirm', 'Dissolve this group? Its sessions stay, as single rows.'),
    confirmLabel: t('journal.group.dissolveButton', 'Dissolve'),
  });
  if (!confirmed) return;
  const result = await dissolveConversationGroupApi(groupId);
  if (!result) return;
  if (result.ok === false) {
    groupActionFailed(result, t('journal.group.dissolveFailed', 'The group could not be dissolved.'));
    return;
  }
  // The relay's conversation_group_changed event applies the change in place.
}

async function removeConversationFromGroup(conversationId) {
  closeContextMenu();
  const result = await removeConversationFromGroupApi(conversationId);
  if (!result) return;
  if (result.ok === false) {
    groupActionFailed(result, t('journal.group.leaveFailed', 'The conversation could not leave its group.'));
    return;
  }
  // The relay's conversation_group_changed event applies the change in place.
}

const GROUP_RENAME_KIND = 'group-rename';
const GROUP_PICKER_KIND = 'group-picker';
const GROUP_NAME_MAX_LENGTH = 60;

/** A name for the group; empty returns it to the head's title. */
export function openConversationGroupRename(groupId) {
  closeContextMenu();
  const id = String(groupId || '').trim();
  const info = conversationGroups[id];
  if (!info) return;
  openSummaryModal({
    title: t('journal.group.rename', 'Rename group'),
    subtitle: groupDisplayName(id),
    kind: GROUP_RENAME_KIND,
    bodyHtml: `
      <form id="conv-group-rename-form" class="conv-group-form">
        <input id="conv-group-rename-input" class="conv-group-input" type="text" maxlength="${GROUP_NAME_MAX_LENGTH}" value="${escHtml(info.name || '')}" placeholder="${escHtml(info.parentConversationId ? t('journal.group.renameHeadHint', 'Leave empty to use the head session’s title') : t('journal.group.name', 'Group name'))}" autocomplete="off" spellcheck="false" aria-label="${escHtml(t('journal.group.name', 'Group name'))}">
        <div class="summary-modal-actions">
          <button class="chat-title-action-btn" type="submit" data-rename-save="1">${t('common.action.save', 'Save')}</button>
          <button class="chat-title-action-btn" type="button" data-cancel="1">${t('common.action.cancel', 'Cancel')}</button>
        </div>
      </form>
    `,
  });
  const body = document.getElementById('summary-modal-body');
  const form = body?.querySelector('#conv-group-rename-form');
  const input = body?.querySelector('#conv-group-rename-input');
  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = String(input?.value || '').trim();
    closeSummaryModal();
    const result = await renameConversationGroupApi(id, name);
    if (!result) return;
    if (result.ok === false) {
      groupActionFailed(result, t('journal.group.renameFailed', 'The group could not be renamed.'));
      return;
    }
    // The relay's conversation_group_changed event applies the change in place.
  });
  body?.querySelector('[data-cancel]')?.addEventListener('click', (event) => {
    event.preventDefault();
    closeSummaryModal();
  }, { once: true });
  requestAnimationFrame(() => {
    input?.focus({ preventScroll: true });
    input?.select?.();
  });
}

/**
 * The groups a conversation can join (every group of the relay, also those
 * no loaded row shows, A to Z, with their total counts) and a new group with
 * a name. Desktop and phone share it; it also reaches the groups a drag
 * cannot: on another page, in the other view, or left out by 🔥.
 */
export async function openConversationGroupPicker(conversationId) {
  closeContextMenu();
  const id = String(conversationId || '').trim();
  const conversation = conversations[id];
  if (!conversation) return;
  const currentGroupId = String(conversation.groupId || '').trim();
  // Drawn at once from the loaded groups; the relay's full list (none offline) refills it.
  const choicesOf = (listed) => groupPickerChoices(listed, Object.values(conversationGroups).map((info) => ({ ...info, memberCount: info.memberCount || groupMemberRows(info.id, { inViewOnly: false }).length })), {
    currentGroupId,
    nameOf: (group) => (conversationGroups[group.id] ? groupDisplayName(group.id) : String(group.name || '').trim() || t('journal.group.fallbackName', 'Group')),
  });
  const htmlOf = (choices) => (choices.length
    ? choices.map((choice) => `
        <button class="conv-group-choice" type="button" data-group-choice="${escHtml(choice.id)}"${choice.current ? ' disabled data-keep-disabled="1" aria-current="true"' : ''}>
          <span class="conv-group-choice-name">${escHtml(choice.name)}</span>
          <span class="conv-group-choice-count">${tp('journal.group.sessionCount', { one: '{count} session', other: '{count} sessions' }, { count: choice.count })}${choice.current ? ` · ${t('journal.group.current', 'current')}` : ''}</span>
        </button>`).join('')
    : `<p class="conv-group-picker-empty">${t('journal.group.pickerEmpty', 'No groups yet. Make one below.')}</p>`);
  const request = listConversationGroupsApi();
  const choices = choicesOf(null);
  openSummaryModal({
    title: currentGroupId ? t('journal.group.pickerMove', 'Move to another group') : t('journal.group.pickerAdd', 'Add to group'),
    subtitle: String(conversation.title || '').trim(),
    kind: GROUP_PICKER_KIND,
    bodyHtml: `
      <div id="conv-group-picker" class="conv-group-picker">
        <div class="conv-group-choices">${htmlOf(choices)}</div>
        <form id="conv-group-create-form" class="conv-group-form">
          <label class="conv-group-form-label" for="conv-group-create-input">${t('journal.group.new', 'New group')}</label>
          <div class="conv-group-form-row">
            <input id="conv-group-create-input" class="conv-group-input" type="text" maxlength="${GROUP_NAME_MAX_LENGTH}" placeholder="${escHtml(t('journal.group.name', 'Group name'))}" autocomplete="off" spellcheck="false" aria-label="${escHtml(t('journal.group.newName', 'New group name'))}">
            <button class="chat-title-action-btn" type="submit" data-group-create="1">${t('journal.group.create', 'Create')}</button>
          </div>
        </form>
      </div>
    `,
  });
  const body = document.getElementById('summary-modal-body');
  body?.querySelector('.conv-group-choices')?.addEventListener('click', async (event) => {
    const button = event.target?.closest?.('[data-group-choice]');
    if (!button || button.disabled) return;
    event.preventDefault();
    closeSummaryModal();
    const result = await moveConversationToGroupApi(id, button.dataset.groupChoice);
    if (result?.ok === false) groupActionFailed(result, t('journal.group.joinFailed', 'The conversation could not join that group.'));
    // Else the relay's conversation_group_changed event applies the change in place.
  });
  const form = body?.querySelector('#conv-group-create-form');
  const input = body?.querySelector('#conv-group-create-input');
  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = String(input?.value || '').trim();
    closeSummaryModal();
    const result = await createConversationGroupApi({ name: name || null, conversationIds: [id] });
    if (result?.ok === false) groupActionFailed(result, t('journal.group.createFailed', 'The group could not be made.'));
    // Else the relay's conversation_group_changed event applies the change in place.
  });
  const focusFirst = (list) => (list.length ? body?.querySelector('[data-group-choice]:not([disabled])') : input)?.focus?.({ preventScroll: true });
  requestAnimationFrame(() => focusFirst(choices));
  const picker = body?.querySelector('#conv-group-picker'); // the relay's answer refills this same picker only
  const listed = (await whenStillShown(request, picker, () => document.getElementById('conv-group-picker')))?.groups;
  const list = picker?.querySelector('.conv-group-choices');
  if (!Array.isArray(listed) || !list) return;
  const hadFocus = list.contains(document.activeElement) || document.activeElement === document.body;
  const was = hadFocus ? document.activeElement?.dataset?.groupChoice : null; // the focus stays on its group
  list.innerHTML = htmlOf(choicesOf(listed));
  const open = [...list.querySelectorAll('[data-group-choice]:not([disabled])')];
  if (hadFocus) (open.find((node) => node.dataset.groupChoice === was) || open[0] || input)?.focus?.({ preventScroll: true });
}

/** A move inside a group's order from the row menu (Move up / Move down). */
async function placeConversationInGroupOrder(conversationId, groupId, beforeConversationId) {
  closeContextMenu();
  await applyConversationListDrop({ action: 'reorder', groupId, beforeConversationId }, conversationId);
}

// The relay's event moves the row; it may arrive after the call's answer, so
// the row flashes again where the event puts it, for a moment after a drop.
const CONV_ROW_FLASH_PENDING_MS = 3000;
let pendingConvRowFlash = null;

/**
 * A drop from the sidebar (conversation-group-drag.mjs), or a step from the
 * row menu: the relay call, then the row flashed and the move announced. The
 * records change only by the relay's `conversation_group_changed` event, as
 * for every group action: an answer that arrives after a newer event must
 * not undo it. A refusal says why and reloads the list.
 */
async function applyConversationListDrop(result, conversationId) {
  const id = String(conversationId || '').trim();
  const title = String(conversations[id]?.title || '').trim();
  const groupName = result.groupId ? groupDisplayName(result.groupId) : '';
  let response = null;
  let fallback = '';
  let announcement = dropAnnouncement(result.action, { title, groupName });
  if (result.action === 'new-group') {
    const otherId = String(result.targetConversationId || '').trim();
    response = await createConversationGroupApi({ name: null, conversationIds: [otherId, id] });
    fallback = t('journal.group.createFailed', 'The group could not be made.');
    // Shown open, though nothing in it runs (which would fold it).
    if (response && response.ok !== false && response.group?.id) convListTransientOpenGroups.add(String(response.group.id));
    announcement = dropAnnouncement('new-group', { title, otherTitle: conversations[otherId]?.title });
  } else if (result.action === 'leave') {
    response = await removeConversationFromGroupApi(id);
    fallback = t('journal.group.leaveFailed', 'The conversation could not leave its group.');
  } else if (result.action === 'reorder' || result.action === 'join') {
    response = await placeConversationInGroupApi(id, { groupId: result.groupId, beforeConversationId: result.beforeConversationId ?? null });
    fallback = result.action === 'join' ? t('journal.group.joinFailed', 'The conversation could not join that group.') : t('journal.group.moveFailed', 'The conversation could not be moved.');
    if (response && response.ok !== false) convListTransientOpenGroups.add(result.groupId);
  } else {
    return;
  }
  if (!response || response.ok === false) {
    if (response) groupActionFailed(response, fallback);
    scheduleLoadedConversationsRefresh();
    return;
  }
  renderConvList();
  flashConversationRow(id);
  pendingConvRowFlash = { id, until: Date.now() + CONV_ROW_FLASH_PENDING_MS };
  announceConversationList(announcement);
}

/**
 * Right-click (and long press on touch) on a row opens its menu; a mouse
 * drag, or a long press that moves, drags it. Bound once; the list's rows
 * are re-rendered freely.
 */
function bindConversationContextMenu(list) {
  if (!list || list.dataset.contextMenuBound === '1') return;
  list.dataset.contextMenuBound = '1';
  // Rows move only where their place means something: not in the Archived
  // view and not under a title or 🔥 filter (the menu entries still work there).
  const drag = bindConversationListDrag(list, {
    isEnabled: () => !IS_SHARED_VIEW && !conversationListArchivedView && !normalizeConversationFilter(conversationListFilterText) && !isActiveFilterApplied(),
    describeItems: () => lastConvListDragItems,
    onHold: (held) => holdConvListRender(held),
    rerender: () => paintConvList(),
    setDragOpen: (groupId, open) => {
      if (open) convListTransientOpenGroups.add(groupId);
      else convListTransientOpenGroups.delete(groupId);
    },
    onDrop: (result, conversationId) => { void applyConversationListDrop(result, conversationId); },
  });
  const openFor = (row, x, y) => {
    const id = String(row?.dataset?.conversationId || '').trim();
    // A synthetic head row stands for its group: the group's actions only.
    const items = id
      ? conversationMenuItems(id)
      : (row?.classList?.contains('conv-group-synthetic') ? groupMenuItems(row.dataset.groupId) : []);
    if (items.length) openContextMenu(x, y, items);
  };
  list.addEventListener('contextmenu', (event) => {
    const row = event.target?.closest?.('.conv-item');
    if (!row || !list.contains(row)) return;
    event.preventDefault();
    openFor(row, event.clientX, event.clientY);
  });
  // A long press lifts the row: released in place it opens the menu, moved
  // it becomes a drag. Where rows cannot move (a synthetic head, the
  // Archived view, a filter) it opens the menu at the delay, as it always did.
  bindLongPress(list, '.conv-item', (row, x, y) => openFor(row, x, y), {
    lift: {
      canLift: (row) => drag.canLift(row),
      onLift: (row) => drag.lift(row),
      onMove: (row, x, y, event) => drag.beginTouchDrag(row, x, y, event),
      onEnd: () => drag.unlift(),
    },
  });
}

export async function deleteConv(e, id) {
  e.stopPropagation();
  if (!confirm(t('journal.delete.confirm', 'Delete this conversation?'))) return;
  const result = await deleteConversationApi(id);
  if (!result) return;
  if (result.ok === false) {
    showTransientRelayNotice(String(result.message || '').trim() || t('journal.delete.failed', 'This conversation could not be deleted.'), 6000);
    return;
  }
  delete conversations[id];
  noteConversationGone(id);
  conversationPayloadCache.forget(id);
  renderConvList();
  if (currentConvId === id) clearOpenConversation();
}

/**
 * The conversation on screen is gone (deleted here or from another device):
 * nothing is open, the header says so, the transcript shows the empty state
 * and the ︙ menu keeps its relay-wide entries. One place for both callers.
 */
export function clearOpenConversation({ history = true } = {}) {
  setCurrentConv(null);
  // Not when back or forward steps on past it: that pop writes history.
  if (history) noteConversationCleared();
  clearAttachments();
  setRepoBrowserSessionInfo('', '');
  restoreInFlightThinking(null);
  renderMessages([]);
  const title = document.getElementById('chat-title');
  if (title) title.textContent = t('journal.header.none', 'Select or start a conversation');
  window.syncChatTitleControls?.();
  updateSessionPill(null, null);
  updateCompactButton();
  scheduleContextUsageRefresh(null);
}
