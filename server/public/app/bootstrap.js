import {
  BASE,
  CLIENT_ID,
  currentConvId,
  conversations,
  repoBrowserState,
  workspaceRootPath,
  defaultSessionWorkspaceRootPath,
  defaultSessionWorkspaceRootWarning,
  getConversationWorkspaceState,
  escHtml,
  setToken,
  setCliOnline,
  setRelayOnline,
  setSessionWorkerStatesFromStatusPayload,
  setCurrentConv,
  updateWorkspaceRootHints,
  updateCliStatus,
  cliOnline,
  openSidebar,
  closeSidebar,
  updateCompactButton,
  updateSessionPill,
  setModelBanner,
  showTransientRelayNotice,
  applyContextUsageBar,
  scrollBottom,
  isMessagesNearBottom,
  setHistoryRefreshInFlight,
  isHistoryRefreshInFlight,
  setSummaryModalLoading,
  renderSummaryModalContent,
  openSummaryModal,
  closeSummaryModal,
  refreshSummaryModal,
  setSummaryModalLeaveHandler,
  syncViewportMetrics,
  isMobileComposerViewport,
  releaseComposerFocusAfterSend,
  autoResize,
  initSidebarLayout,
  toggleSidebar,
  loadConversationScrollTop,
  loadConversationLoadedMessageCount,
  saveConversationScrollTop,
  loadConversationReadingAnchor,
  saveConversationReadingAnchor,
  getSessionWorkerState,
  resolveConversationUiState,
  summaryModalState,
  IS_SHARED_VIEW,
  IS_SHARE_PREVIEW,
  SHARED_CONVERSATION_TOKEN,
  getConversationWatcherCount,
  generateId,
  imageEditTarget,
  hasPendingUserMessageForConversation,
} from './store.js';
import {
  captureReadingBlock,
  createTranscriptResizeKeeper,
  restoreReadingBlock,
} from './transcript-viewport-anchor.mjs';
import { initTranscriptJumpToBottom, onTranscriptEndLeft } from './transcript-jump-bottom-view.mjs';
import { syncScrollOnSendToggle, updateScrollOnSendSetting } from './transcript-jump-bottom.mjs';
import { isThoughtsExpanded, syncThoughtsExpandedToggle, updateThoughtsExpandedSetting } from './thoughts-preference.mjs';
import { previewLiveActivityCap, syncLiveActivityCapSlider, updateLiveActivityCap } from './live-activity-cap.mjs';
import { STREAM_VIEW_CHANGE_EVENT, isStreamViewEnabled, syncStreamViewToggle, updateStreamViewSetting } from './stream-view-preference.mjs';
import { previewWindowRetention, syncWindowRetentionSlider, updateWindowRetention } from './conversation-window-retention.mjs';
import { conversationPayloadCache, mergeReloadIntoWindow } from './conversation-payload-cache.mjs';
import {
  apiFetch,
  resolveAuthErrorMessage,
  verifyExistingSession,
  verifyToken,
  onSignedOut,
  announceDeviceId,
  refreshWorkspaceRootHints,
  loadUsageSummary,
  getClaudeAuthStatus,
  loadContextSummary,
  loadModelCatalog,
  loadModelVariantCatalog,
  refreshModelVariantCatalog,
  saveEnabledModelVariants,
  markModelsSeen,
  updateClaudeSettings,
  updateCursorSettings,
  updateOpenAISettings,
  updateGrokSettings,
  updateDeepSeekSettings,
  updateClaudeApiSettings,
  updateGeminiPlanSettings,
  updateGeminiApiSettings,
  updateOpenAIApiSettings,
  updateOpenAICodexEnabledModels, updateCodexPlanSettings,
  loadConversation,
  refreshConversationHistory,
  updateConversationTitle,
  updateConversationPreferences,
  updateWorkspaceRootAttribution,
  createConversationShareLink,
  updateDefaultSessionWorkspaceRoot,
  scheduleContextUsageRefresh,
  loadSharedConversation,
  reportSharedViewerPresence,
  setNetworkRequestsEnabled,
} from './api-client.js';
import { loadConversations, refreshConversations, openConversation, renderConvList, applyLoadedConversationState, heldDetailsStore, initConversationListLazyLoading, initConversationFilter } from './journal-view.js';
import {
  newConversation,
  confirmNewConversationModel,
  closeNewConversationModelModal,
  deleteConv,
  archiveConv,
  unarchiveConv,
  toggleArchivedConversations,
  isArchivedConversationsView,
  refreshNewConversationCloudRepoList,
  openOriginConversation,
  openConversationGroupPicker,
  toggleConversationGroupFold,
  toggleAllConversationGroupFolds,
  isConversationWorking,
} from './journal-view.js';
import {
  loadRelayQuestions,
  getPendingQuestionCountsByConversation,
} from './ask-user-view.js';
import { openPendingQuestionFromBanner, submitRelayQuestionChoice, submitRelayQuestionAnswer, submitRelayQuestionMultiSelect, submitRelayStructuredAnswer, onRelayQuestionDraftInput, onRelayQuestionMultiSelectChange, setRelayQuestionMultiMode, handleRelayQuestionKey } from './ask-user-view.js';
import { loadRelayBoards, submitRelayBoardAction } from './relay-board-view.js';
import {
  restoreInFlightThinking,
  renderMessages,
  appendMessage,
  compactCurrentConversation,
  renderNoConversationState,
  sendMessage,
  handleKey,
  updateComposerSlashMenu,
  getConversationLoadedMessageCount,
  loadOlderConversationMessages,
  syncComposerButtonState,
  syncCancellableSteerButtons,
  syncComposerAfterUserEdit,
  isConversationDraftHeldBySend,
  persistComposerAttachments,
  flushConversationDraft,
  initConversationHistoryLazyLoading,
  initBubbleActionHandlers,
  isSendInFlight,
  setImageEditTarget,
  clearImageEditTarget,
  jumpToImageParent,
  flushDeferredMessageRender,
  conversationHasActiveTurn,
  focusConversationMessageById,
  syncRenderedPinState,
  syncRenderedShareVisibility,
  isConversationWindowAtTail,
  getTranscriptJumpEpoch,
  getTranscriptLiveRowEpoch,
  getHeldBackLiveRowIds,
  captureConversationReadingAnchor,
  canMergeIntoTranscript,
  refreshStreamViewLayout,
} from './conversation-view.js';
import { loadKeepingLiveRows } from './transcript-reload-freshness.mjs';
import { backgroundTasksSnapshotMark } from './background-tasks-view.mjs';
import { newerPageReachesEnd } from './transcript-island.mjs';
import { initPinnedMessagesView, openPinnedMessagesModal, setPinsConversation } from './pinned-messages-view.mjs';
import { afterContextRender, contextToolsOffCount, initContextTabs, leaveContextTab, resetContextTab, wrapContextBody } from './context-media-tab.js';
import { initHiddenMessagesView, openHiddenMessagesModal, setHiddenMessagesConversation } from './hidden-messages-view.mjs';
import { bindChatSelectionGuard, chatSelectionGuard, isChatInteractionHeld } from './selection-guard.mjs';
import { loadRepoBrowserTree, openRepoBrowser, closeRepoBrowser, setRepoBrowserSessionInfo, resetWorkspaceRepoBrowserForRootChange } from './attachments-view.js';
import { handleAttachmentInput, retryAttachmentUpload, openAnnotateEditorForPending, openAnnotateEditorForPreview, handleComposerPaste, handleComposerDrop, refreshComposerAttachmentWarning, removeAttachment, clearAttachments, openUploadedAttachmentViewer, setFilePreviewMode, toggleFilePreviewHtml, copyFilePreviewImage, closeFilePreview, goBackFilePreview, openWorkspaceFilePreview, openWorkspaceFilePreviewFromRepo, setRepoBrowserRoot, setRepoBrowserViewMode, toggleRepoBrowserHidden, toggleRepoBrowserHeavy, refreshRepoBrowser, focusRepoTree, setRepoCurrentPath, confirmRepoBrowserCwdPick, startRepoNewFolder } from './attachments-view.js';
import { closeEmojiPicker, initEmojiPicker, toggleEmojiPicker } from './emoji-view.js';
import { initSlashAutocomplete } from './slash-autocomplete.mjs';
import { initMentionAutocomplete } from './mention-autocomplete.mjs';
import { consumeConversationDeepLink } from './conversation-deep-link.mjs';
import { conversationOpenedByPerson } from './conversation-open-order.mjs';
import { consumeSettingsDeepLink, requestSettingsTab } from './settings-deep-link.mjs';
import { ANSWER_THERE_SIGNED_OUT, answerThereSignInHint, isSignedOutRefusal, startAnswerThere } from './answer-there.js';
import { renderLinkedPlainText } from './router.js';
import {
  addRemoteRelayFromForm,
  revealAddRemoteRelayForm,
  saveRemoteRelayPublicUrl,
  showRemoteRelayTokenField,
  toggleRemoteRelayInbound,
} from './remote-relays-settings.js';
import { hideSecurityNotices, startSecurityNotices } from './security-settings.js';
import { dataTransferHasFiles } from './composer-paste.mjs';
import { isReasoningOffUnsupported, reasoningEffortOptionLabel, reasoningEffortOptionTitle } from './reasoning-effort-labels.mjs';
import {
  firstDefinedPreference, normalizePreferenceValue, notePreferencePicks, readRelayPreferences, relayPreferenceChanges,
  resolveComposerReasoningEffort, resolveConversationComposerSelection, settlePreferenceWrite,
} from './conversation-preferences.mjs';
import {
  buildCatalogModelOptions,
  catalogModelLabel,
  composerPlaceholderFor,
  contextWindowSuffix,
  humanizeModelLabel,
  distinctModelLabels,
  modelMetadataFor,
  modelSelectorOptionsEqual,
  splitModelVariantId,
} from './model-selector-options.mjs';
import {
  applyUnsavedModelTicks,
  buildOpenAIModelRows,
  buildSelectionModelRows,
  modelDiscoveryFailureNotices,
  collectUnsavedModelTicks,
  isUnseenModelRow,
  mergeUnseenByTab,
  modelCheckboxSelection,
  modelRefreshBlockFields,
  NEW_PROVIDER_MODEL_TABS,
  normalizeNewProviderModelBlock,
  buildNewProviderModelRows,
  modelTabLabel,
  modelProviderTabs,
  renderModelProviderTabsHtml,
  modelSelectionSignature,
  modelTabAutoEnableNew,
  modelTabFellBack,
  normalizeCopilotModelState,
  renderModelAutoEnableRowHtml,
  renderModelFallbackWarningHtml,
  renderModelVariantCheckboxHtml,
  renderNewModelChipHtml,
} from './model-refresh-ui.mjs';
import {
  buildContextTierOptions,
  resolveContextTierValue,
} from './context-tier-options.mjs';
import {
  providerDisplayName,
  providerSessionLabel,
  sessionLockNoteText,
  sessionLockProviderKey,
} from './conversation-provider-indicator.mjs';
import { imageQualityOptions, isComposerImageModelId } from './openai-image-composer.mjs';
import { imageProviderFor, isComposerImageChat, qwenModelSelectorOptions, qwenSessionLockModel } from './image-provider-ui.mjs';
import { hideImageComposerControls, syncImageComposerControls } from './image-composer-ui.js';
import {
  onOpenAIImageSpendChange,
  syncChatMenuImageCost,
  syncOpenAIImageSpendBanner,
} from './openai-image-cost-ui.js';
import {
  initMessageSearchView,
  openMessageSearchModal,
  closeMessageSearchModal,
} from './message-search-view.js';
import { initSubagentViewer } from './subagent-viewer.mjs';
import { initTaskConsole } from './task-console.mjs';
import { initWorkerLogView } from './worker-log-view.mjs';
import { watchPreviewMarks } from './share-preview-marks.mjs';
import {
  initGitChangesView,
  openGitChangesModal,
  closeGitChangesModal,
  openGitDiffViewer,
  closeGitDiffViewer,
  setGitDiffMode,
} from './git-changes-view.js';

import {
  initSocketHandlers,
  connectSocket,
  setSocketActivityEnabled,
  ensureSocketConnected,
  hardResetSocket,
  verifySocketLiveness,
  emitDeviceVisibility,
} from './socket-handlers.js';
import {
  adviseWatchdogTick,
  RELAY_WATCHDOG_HARD_RESET_TICKS,
} from './relay-watchdog-policy.mjs';
import {
  initInstallButton,
  initFullscreenButton,
  promptInstallApp,
  toggleFullscreen,
  adoptLegacyPwaAppName,
  registerPwaShell,
  updatePwaAppName,
  isInstalledAppMode,
} from './pwa-install.js';
import { armBackGuardOnFirstInteraction } from './back-guard.mjs';
import {
  armSessionHistoryOnFirstInteraction,
  initSessionHistory,
  sessionHistoryConversation,
  sessionHistoryEntryAgain,
  syncSessionDocumentTitle,
} from './session-history-ui.js';
// What back closes, beyond the closers imported elsewhere in this file.
import { closeAnnotateEditor } from './annotate-editor.js';
import { closeChangeCwdMenu } from './cwd-picker.js';
import { closeRelayWatchPanel } from './relay-event-subscriptions-ui.js';
import { closeQuestionsPanel, initQuestionsPanel, openQuestionsPanel, setQuestionsConversation } from './questions-panel-ui.js';
import { questionsTwinLabel } from './questions-view.mjs';
import { closeRelaySchedulePanel } from './relay-schedules-ui.js';
import { isInboxViewActive } from './inbox-ui.js';
import { isMediaViewActive, toggleMediaView } from './media-view.js';
import { closePipelinesView, closeProjectsView, leaveViews, openPipelineFromAddress, openProjectFromAddress, startPipelinesView, startProjectsView } from './main-views.js';
import { initScrollbarHover } from './scrollbar-hover.mjs';
import {
  autoCompactWindowNotes,
  renderAutoCompactControlHtml,
  renderAgentSessionsControlHtml,
  renderPlanOnlyControlHtml, renderKeepAwakeControlHtml, changeKeepAwake,
  renderAutoCompactNotesHtml,
  renderContextUsageHtml,
  renderThinkingControlHtml,
  renderThoughtsPreferenceHtml,
  renderStreamViewPreferenceHtml,
  thinkingEnabledFromKey,
  thinkingEnabledToKey,
} from './context-usage-view.mjs';
import { renderAttributionControlHtml } from './attribution-control.mjs';
import {
  autoCompactWindowFromIndex,
  formatAutoCompactWindowLabel,
} from './auto-compact-window-options.mjs';
import {
  autoCompactCloseSaveAction,
  rememberAutoCompactCloseSave,
  takeAutoCompactCloseSave,
} from './auto-compact-close-save.mjs';
import { renderPlanUsageHtml, renderPlanUsageCardHtml, planUsageSubtitle, normalizeUsageProvider, runUsageCardAction, claudeAccountFromAuthStatus, withClaudeAccount } from './plan-usage-view.mjs';
import { startDeepSeekPeakBarTick, stopDeepSeekPeakBarTick } from './deepseek-peak-bar.mjs';
import { createUsageFlow, paintUsageCards } from './plan-usage-cache.mjs';
import { revealSelectedTabs, watchTabStripFades } from './tab-strip-fade.mjs';
import { FONT_SCALE_CHANGE_EVENT, getUiScale, initFontScaling, updateFontScaleFromSelect } from './font-scaling.js';
import { initClientDiagnostics, recordStatusEvent } from './status-store.mjs';
import { isStatusViewActive, toggleStatusView } from './status-view.mjs';
import { installExternalLinkPolicy, openExternalNavigation } from './external-link-policy.mjs';
import { configureFileCapabilities, installFileCapabilityPolicy } from './file-capability.mjs';
import {
  initCwdPicker,
  openChangeCwdModal,
  confirmChangeCwd,
  confirmChangeCwdAndLaunch,
  syncChatHeaderWorkspaceLabel,
  normalizeKnownCwdPath,
  clearLegacyKnownCwdHistoryStorage,
} from './cwd-picker.js';
import { bindTapAction, bindMenuAction } from './tap-actions.js';
import { t, tp, fmtDate, fmtFixed } from './i18n-core.mjs';

let pendingExternalLinkUrl = '';

function showExternalLinkFallback(url) {
  pendingExternalLinkUrl = String(url || '').trim();
  if (!pendingExternalLinkUrl) return;
  openSummaryModal({
    title: t('app.externalLink.title', 'Open external link'),
    subtitle: t('app.externalLink.blocked', 'Your browser blocked opening a separate tab'),
    bodyHtml: `
      <p>${escHtml(t('app.externalLink.body', 'The OAR app remains open. Copy this link and open it in your system browser:'))}</p>
      <pre><code>${escHtml(pendingExternalLinkUrl)}</code></pre>
      <div class="summary-actions">
        <button class="summary-btn" type="button" onclick="copyExternalLinkUrl()">${escHtml(t('common.action.copyLink', 'Copy link'))}</button>
        <button class="summary-btn" type="button" onclick="retryExternalLinkOpen()">${escHtml(t('app.externalLink.openAgain', 'Open again'))}</button>
        <button class="summary-close" type="button" onclick="closeSummaryModal()">${escHtml(t('common.action.close', 'Close'))}</button>
      </div>
    `,
    kind: 'external-link-fallback',
  });
}

async function copyExternalLinkUrl() {
  if (!pendingExternalLinkUrl) return;
  await copyTextToClipboard(pendingExternalLinkUrl);
  showTransientRelayNotice(t('app.externalLink.copied', 'External link copied.'));
}

function retryExternalLinkOpen() {
  if (!pendingExternalLinkUrl) return;
  openExternalNavigation(pendingExternalLinkUrl, showExternalLinkFallback);
}
import {
  initTheme,
  updateTheme,
  openSettingsModal,
  closeSettingsModal,
  isSuspendHostActionVisible,
  syncSuspendHostVisibility,
  updateShowSuspendHostSetting,
  syncDefaultSessionWorkspaceRootInput,
  updateDefaultSessionWorkspaceRootSetting,
  saveOpenAISettings,
  removeOpenAISettings,
  toggleOpenAIProvider,
  applyOpenAISettingsState,
  refreshOpenAISettingsState,
  saveClaudeSettings,
  toggleClaudeProvider,
  applyClaudeSettingsState,
  refreshClaudeSettingsState,
  toggleGrokProvider,
  applyGrokSettingsState,
  refreshGrokSettingsState,
  saveDeepSeekSettings,
  removeDeepSeekSettings,
  toggleDeepSeekProvider,
  importDeepSeekUsageExport,
  applyDeepSeekSettingsState,
  refreshDeepSeekSettingsState,
  saveClaudeApiSettings,
  removeClaudeApiSettings,
  toggleClaudeApiProvider,
  refreshClaudeApiModels,
  openClaudeTabFromClaudeApi,
  applyClaudeApiSettingsState,
  refreshClaudeApiSettingsState,
  saveOpenAIApiSettings,
  toggleOpenAIApiProvider,
  testOpenAIApiSettings,
  refreshOpenAIApiModels,
  resetOpenAIApiLevers,
  refreshModelBridgeSettingsStates,
  saveCursorSettings,
  removeCursorSettings,
  saveCursorAllowanceSettings,
  resetCursorAllowanceAccounting,
  saveCursorDashboardToken,
  removeCursorDashboardToken,
  saveGrokAllowanceSettings,
  resetGrokAllowanceAccounting,
  toggleCursorProvider,
  applyCursorSettingsState,
  refreshCursorSettingsState,
  updateWindowsAutostartMode,
  previewTurnCeilingSetting,
  updateTurnCeilingSetting,
  previewBackgroundTaskTimeoutSetting,
  updateBackgroundTaskTimeoutSetting,
  previewTaskStallMinutesSetting,
  updateTaskStallMinutesSetting,
  updateRestartResumeSettingFromToggle,
  updateSubagentRecordRetentionSetting,
  updateModelRefreshAutoSetting,
  updateModelRefreshIntervalSetting,
} from './settings-modal.js';
import {
  togglePushOnThisDevice,
  updatePushPreferencesFromControls,
} from './push-settings.js';
import {
  enqueueDraftFlushForBackgroundSync,
  initOutboxFallbackReplay,
} from './sync-outbox.mjs';
import {
  initActionConfirmations,
  openKillSessionConfirmation,
  confirmKillCurrentSession,
  openRestartRelayConfirmation,
  confirmRestartWebRelay,
  openEmptyQueueConfirmation,
  confirmEmptyQueue,
  openSuspendHostConfirmation,
  confirmSuspendHost,
  cancelQueuedHostSuspend,
} from './action-confirmations.js';
import { applyPendingActionsFromStatus, initHostSuspendUi } from './host-suspend-ui.js';
import { applyUsageLimitFromStatus, initUsageLimitUi } from './usage-limit-ui.js';
import { initClaudeBillingToggle, renderClaudeBillingToggle } from './claude-billing-toggle-ui.js';
import { closeComposerSettings, initComposerSettings, scheduleComposerSettingsSync } from './composer-settings-ui.js';
import { initPhoneLandscape } from './phone-landscape-ui.js';
import {
  startClaudeRelogin,
  submitClaudeLoginCodeFromInput,
  handleClaudeLoginCodeKey,
  cancelClaudeRelogin,
  copyClaudeLoginUrl,
  openClaudeLogoutConfirmation,
  confirmClaudeLogout,
} from './claude-auth-ui.js';
import {
  startGrokSignIn,
  cancelGrokSignIn,
  copyGrokLoginUrl,
  openGrokLogoutConfirmation,
  confirmGrokLogout,
} from './grok-auth-ui.js';
import {
  getClaudeCloudSettings,
  openClaudeCloudLoginTab,
  refreshClaudeCloudSettingsState,
  saveClaudeCloudSettings,
  subscribeClaudeCloudSettings,
  toggleClaudeCloudProvider,
} from './claude-cloud-settings-ui.js';
import { isCurrentConversationClaudeCloud, openCurrentCloudSession, syncClaudeCloudConversationUi } from './claude-cloud-conversation-ui.js';
import {
  CHAT_ACTIONS_MENU_ENTRY_IDS,
  CHAT_ACTIONS_MENU_META_CHIP_IDS,
  CHAT_ACTIONS_MENU_META_IDS,
  chatActionsMenuMetaChipLabels,
  resolveChatActionsMenuPlacement,
  resolveChatActionsMenuState,
} from './chat-actions-menu-state.mjs';
import {
  HEADER_ACTIONS_CHANGE_EVENT,
  HEADER_BANNER_OWN_ROW_QUERY,
  HEADER_PRIORITY_ACTIONS,
  HEADER_TITLE_MIN_REM,
  fitHeaderPriorityActions,
  headerPriorityMenuIdsFor,
  headerReservedWidth,
  holdHeaderFitWhilePressed,
  resolveHeaderActionAvailability,
  resolveQuestionBannerMode,
} from './header-priority-actions.mjs';
import { applyChatMetaInline } from './chat-header-meta.mjs';
import { PHONE_LANDSCAPE_ATTRIBUTE, PHONE_LANDSCAPE_CHANGE_EVENT } from './phone-landscape.mjs';
import { subscribeProviderReadiness, updateProviderReadinessInputs } from './provider-readiness.mjs';
import { hasActiveShare, refreshShares, subscribeShares } from './share-state.js';
import { openStopSharingConfirmation } from './shared-conversations-settings.js';
import { showAbout, syncAboutMenuLabel } from './about-ui.js';
import { conversationOriginMenuEntry, syncConversationOriginHeader } from './conversation-origin-ui.js';
import {
  loadRelayEventSubscriptions,
  onRelayEventSubscriptionsChanged,
  openRelayWatchPanel,
  relayWatchingChipText,
  syncRelayEventHeader,
} from './relay-event-subscriptions-ui.js';
import {
  loadRelaySchedules,
  onRelaySchedulesChanged,
  openRelaySchedulePanel,
  relayScheduleChipText,
  syncRelayScheduleHeader,
} from './relay-schedules-ui.js';
import { startInbox, toggleInboxView } from './inbox-ui.js';
import {
  previewAgentSessionsMaxWait,
  saveAgentSessionsMaxWait,
  toggleAgentSessions,
} from './agent-sessions-settings-ui.js';
import { CLAUDE_CLOUD_PROVIDER, buildCloudLineModel, claudeCloudComposerModelIds } from './claude-cloud-ui.mjs';
import {
  confirmCliInstall,
  runCliInstall,
  cancelCliInstallRun,
} from './cli-install-ui.js';
import { refreshAgentSdkRows } from './agent-sdk-ui.js';
import {
  updateAutoCheckSetting,
  checkForUpdatesNow,
  applyAvailableUpdate,
  cancelRunningUpdate,
  dismissAvailableUpdate,
  dismissUpdateOutcome,
} from './update-ui.js';
import { shouldAutofocusComposerOnLoad } from './composer-keyboard.mjs';
import { planOnlyModeHint } from './plan-board-shared.mjs';
import { MODEL_BRIDGE_KINDS, MODEL_BRIDGE_KIND_LABELS, isModelBridgeKind, modelBridgeCatalogKind } from './model-bridge-kinds.mjs';

const MODEL_STORAGE_KEY = 'copilot_selected_model';
// The New Chat modal used to keep its own model key, so a selection made there
// never reached the composer. Both now read MODEL_STORAGE_KEY.
const LEGACY_MODEL_STORAGE_KEY = 'copilot_model';
const REASONING_STORAGE_KEY = 'copilot_selected_reasoning_effort';
const MODE_STORAGE_KEY = 'copilot_selected_mode';
const AUTO_MODEL_OPTION = 'auto';
// Claude "[1m]" long-context variants surface as the base model plus the
// long_context tier in the context-size dropdown, never as separate entries.
const CLAUDE_LONG_CONTEXT_PATTERN = /\[1m\]$/i;
const FALLBACK_MODEL = 'gpt-5.4-mini';
const FALLBACK_REASONING_EFFORT = 'none';
const FALLBACK_MODE = 'agent';
// Product names stay as they are; only "Other" is translated (getter below).
const PROVIDER_LABELS = {
  openai: 'OpenAI',
  'openai-byok': 'OpenAI (BYOK)', // i18n-ignore: product names
  claude: 'Claude SDK', // i18n-ignore: product names
  'claude-api': 'Claude API', // i18n-ignore: product names
  'claude-cloud': 'Claude Cloud', // i18n-ignore: product names
  cursor: 'Cursor SDK', // i18n-ignore: product names
  grok: 'Grok',
  deepseek: 'DeepSeek',
  ...MODEL_BRIDGE_KIND_LABELS,
  'gemini-plan': 'Antigravity (Google AI plan)', // i18n-ignore: product names
  'openai-codex': 'OpenAI API', 'codex-plan': 'Codex', // i18n-ignore: product names
  'github-copilot': 'GitHub Copilot', // i18n-ignore: product names
  // Vendor grouping for Copilot-served rows, distinct from the Claude SDK runtime.
  anthropic: 'Anthropic',
  google: 'Google',
  microsoft: 'Microsoft',
  get other() { return t('app.provider.other', 'Other'); },
};
const CHAT_TITLE_MAX_LENGTH = 120;
const LOCAL_PROCESSING_STALE_MS = 5 * 60 * 1000;
const FOREGROUND_RECOVERY_DEBOUNCE_MS = 1000;
// Upper bound on how long the in-flight latch may stay set. A recovery request
// that never settles (frozen renderer, half-open mobile socket) must not be able
// to keep the latch closed, because that would suppress every later recovery.
const FOREGROUND_RECOVERY_TIMEOUT_MS = 20000;
const RELAY_WATCHDOG_INTERVAL_MS = 5000;
// The server treats a visibility report older than 90s as stale, so a foregrounded
// device has to keep re-asserting itself or it silently stops counting as active
// and push suppression stops working mid-turn. 30s leaves room for two dropped
// beats inside that window. Tests shorten this rather than waiting it out.
const DEVICE_VISIBILITY_HEARTBEAT_MS = Number.isFinite(Number(window.__COPILOT_VISIBILITY_HEARTBEAT_MS))
  ? Math.max(50, Number(window.__COPILOT_VISIBILITY_HEARTBEAT_MS))
  : 30_000;
// How long a hidden page keeps its transport before suspending it. Brief
// app switches then never drop the socket at all. 45s matches the server's
// ping window (pingInterval 25s + pingTimeout 20s): past that the server has
// already dropped the client, so waiting longer would be inert. Tests override
// this to avoid waiting out the real grace period.
const BACKGROUND_SUSPEND_GRACE_MS = Number.isFinite(Number(window.__COPILOT_BACKGROUND_GRACE_MS))
  ? Math.max(0, Number(window.__COPILOT_BACKGROUND_GRACE_MS))
  : 45_000;

let relayQuestionPollTimer = null;
let relayBoardPollTimer = null;
let sessionWorkerStatusPollTimer = null;
let sharedConversationPollTimer = null;
let sharedPresencePollTimer = null;
let sharedConversationPollInFlight = false;
let sharedConversationRequestSeq = 0;
let sharedConversationAppliedSeq = 0;
let liveConversationPollTimer = null;
let liveConversationPollInFlight = false;
let sharedViewerIdFallback = '';
let sharedConversationRenderKey = '';
let sharedConversationLastError = '';
// The share was stopped or renewed while the page was open: the reader stops.
let sharedConversationEnded = false;
let networkLifecycleBound = false;
let foregroundRecoveryTimer = null;
let foregroundRecoveryInFlight = false;
let foregroundRecoveryWatchdogTimer = null;
let foregroundRecoveryGeneration = 0;
let relayConnectionWatchdogTimer = null;
let relayWatchdogDisconnectedTicks = 0;
let deviceVisibilityHeartbeatTimer = null;
let backgroundSuspendTimer = null;
let appSharedMode = false;
let viewportBaseHeight = window.innerHeight || document.documentElement.clientHeight || 0;
let chatTitleEditingConversationId = null;
let relayQuestionRenderHash = '';
let modelCatalogState = {
  models: [FALLBACK_MODEL],
  currentModel: FALLBACK_MODEL,
  defaultModel: FALLBACK_MODEL,
  reasoningByModel: {},
  reasoningByProvider: {},
  providersByModel: {},
  reasoningEfforts: [],
  modelMetadataByModel: {},
  claudeContextTiersByModel: {},
  claudeApiContextTiersByModel: {},
  stale: true,
  metadataValid: false,
  reasoningMetadataValid: false,
  warning: null,
  error: null,
  refreshedAt: null,
};
let lastHealthyModelCatalogState = null;
let deferredModelCatalogPayload = null;
let modelMetadataBlocked = true;
let modelMetadataRetryInFlight = false;
let modelVariantCatalogState = {
  variants: [],
  enabledVariantIds: [],
  reasoningByModel: {},
  contextLimitsByModel: {},
  modelMetadataByModel: {},
  source: null,
  refreshedAt: null,
  warning: null,
  error: null,
  reasoningEfforts: [],
};
let modelVariantCatalogProviderTab = 'copilot';
// The unseen ids each Select Models tab tagged "New" since the modal opened:
// opening it marks them seen, and the re-render that follows keeps the tags.
let selectModelsHeldUnseen = new Map();
// modelSelectionSignature of the catalog the open Select Models was last
// rendered from: a models_updated that changes none of it skips the re-render.
let selectModelsRenderedSignature = '';
// New models no Select Models has shown yet (GET /api/models, models_updated):
// the dot on the menu entry.
let unseenNewModelCount = 0;
let suppressConversationPreferenceSync = false;
let latestQueueStatus = {
  pendingCount: 0,
  processingCount: 0,
  parkedCount: 0,
};
const SHARED_VIEWER_ID_STORAGE_KEY = 'copilot_shared_viewer_id';
const AUTH_TOKEN_STORAGE_KEY = 'copilot_auth_token';
const AUTH_COOKIE_NAME = 'copilot_auth';

function resolveSharedTokenFromLocation() {
  const configured = String(window.__COPILOT_APP_CONFIG?.sharedToken || SHARED_CONVERSATION_TOKEN || '').trim().toLowerCase();
  if (configured) return configured;
  const pathToken = String(window.location.pathname || '').match(/\/shared\/([^/?#]+)\/?$/i);
  if (!pathToken) return '';
  return String(pathToken[1] || '').trim().toLowerCase();
}

function isSharedReaderMode() {
  if (IS_SHARED_VIEW) return true;
  return !!resolveSharedTokenFromLocation();
}

function getTokenFromUrl() {
  return new URLSearchParams(window.location.search).get('token');
}

// A `?signin=oarc1_…` link (Settings → Security → Sign in another device):
// a single-use code, exchanged like the token and taken out of the address.
function getSignInCodeFromUrl() {
  return new URLSearchParams(window.location.search).get('signin');
}

function resolveAuthCookiePath() {
  const configuredBase = typeof window.__COPILOT_APP_CONFIG?.basePath === 'string'
    ? window.__COPILOT_APP_CONFIG.basePath.trim()
    : '';
  if (configuredBase && configuredBase !== '/') {
    return configuredBase.startsWith('/')
      ? configuredBase.replace(/\/+$/, '') || '/'
      : `/${configuredBase.replace(/\/+$/, '')}`;
  }
  const pathname = String(window.location.pathname || '/');
  const sharedIndex = pathname.indexOf('/shared/');
  const base = sharedIndex >= 0
    ? pathname.slice(0, sharedIndex).replace(/\/+$/, '')
    : pathname.replace(/\/+$/, '');
  return base || '/';
}

function clearLegacyClientAuthCookie() {
  const path = resolveAuthCookiePath();
  document.cookie = `${AUTH_COOKIE_NAME}=; Path=${path}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax`;
}

function consumeLegacyPersistedAuthToken() {
  let sessionValue = '';
  let localValue = '';
  try {
    sessionValue = String(sessionStorage.getItem(AUTH_TOKEN_STORAGE_KEY) || '').trim();
    sessionStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
  } catch {
    sessionValue = '';
  }
  try {
    localValue = String(localStorage.getItem(AUTH_TOKEN_STORAGE_KEY) || '').trim();
    localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
  } catch {
    localValue = '';
  }
  clearLegacyClientAuthCookie();
  return sessionValue || localValue;
}

function stripTokenFromUrl() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('token') && !url.searchParams.has('signin')) return;
  url.searchParams.delete('token');
  url.searchParams.delete('signin');
  history.replaceState(null, document.title, `${url.pathname}${url.search}${url.hash}`);
}

function ensureTrailingSlashPath() {
  if (isSharedReaderMode()) return false;
  const url = new URL(window.location.href);
  const path = url.pathname || '/';
  if (path === '/' || path.endsWith('/')) return false;
  const lastSegment = path.split('/').filter(Boolean).pop() || '';
  if (lastSegment.includes('.')) return false;
  url.pathname = `${path}/`;
  window.location.replace(url.toString());
  return true;
}

function sharedViewerId() {
  let viewerId = '';
  try {
    viewerId = String(sessionStorage.getItem(SHARED_VIEWER_ID_STORAGE_KEY) || '').trim();
  } catch {
    viewerId = sharedViewerIdFallback;
  }
  if (!viewerId) {
    viewerId = generateId();
    sharedViewerIdFallback = viewerId;
    try {
      sessionStorage.setItem(SHARED_VIEWER_ID_STORAGE_KEY, viewerId);
    } catch {}
  }
  return viewerId;
}

function stopSharedModeTimers() {
  if (sharedConversationPollTimer) {
    clearInterval(sharedConversationPollTimer);
    sharedConversationPollTimer = null;
  }
  if (sharedPresencePollTimer) {
    clearInterval(sharedPresencePollTimer);
    sharedPresencePollTimer = null;
  }
  if (liveConversationPollTimer) {
    clearInterval(liveConversationPollTimer);
    liveConversationPollTimer = null;
  }
  sharedConversationPollInFlight = false;
  sharedConversationRequestSeq = 0;
  sharedConversationAppliedSeq = 0;
  liveConversationPollInFlight = false;
}

function isAppForegrounded() {
  return document.visibilityState === 'visible';
}

// Polling gates on foreground state alone. It deliberately ignores the recovery
// latch: polling is the fallback that keeps the UI current while the socket is
// down, so a slow or stalled recovery pass must not silence it.
function shouldRunForegroundNetworkWork() {
  return isAppForegrounded();
}

function setForegroundNetworkWorkEnabled(enabled) {
  const next = !!enabled;
  setNetworkRequestsEnabled(next);
  setSocketActivityEnabled(next);
}

function clearForegroundRecoveryLatch() {
  if (foregroundRecoveryWatchdogTimer) {
    clearTimeout(foregroundRecoveryWatchdogTimer);
    foregroundRecoveryWatchdogTimer = null;
  }
  foregroundRecoveryInFlight = false;
}

async function runForegroundRecovery(reason = 'visible') {
  if (!isAppForegrounded()) return;
  // Re-enabling the transport happens ahead of the stampede guard. An explicit
  // socket.disconnect() drops socket.io's own reconnect subscriptions, so this is
  // the only route back online and it must never be skippable.
  setForegroundNetworkWorkEnabled(true);
  if (foregroundRecoveryInFlight) {
    recordStatusEvent('foreground-recovery-skipped', { reason });
    return;
  }
  const generation = ++foregroundRecoveryGeneration;
  foregroundRecoveryInFlight = true;
  foregroundRecoveryWatchdogTimer = setTimeout(() => {
    foregroundRecoveryWatchdogTimer = null;
    foregroundRecoveryInFlight = false;
    recordStatusEvent('foreground-recovery-timeout', {
      reason,
      timeoutMs: FOREGROUND_RECOVERY_TIMEOUT_MS,
    });
  }, FOREGROUND_RECOVERY_TIMEOUT_MS);
  try {
    if (appSharedMode) {
      await refreshSharedConversation();
      await pulseSharedViewerPresence();
      return;
    }
    // Each step recovers a different slice of missed state; isolate their
    // failures so one fetch losing a race with a restarting relay cannot
    // skip the rest — refreshCurrentView in particular is the only
    // correction path for change events this client missed while suspended
    // (an emptied background-task store never re-announces itself).
    const recoverySteps = [
      ['session-worker-status', () => refreshSessionWorkerStatus()],
      ['current-view', () => refreshCurrentView()],
      ['model-catalog', () => refreshModelCatalog(true)],
      ['relay-questions', () => loadRelayQuestions(currentConvId)],
      ['relay-boards', () => loadRelayBoards()],
    ];
    for (const [step, run] of recoverySteps) {
      try {
        await run();
      } catch (error) {
        console.warn(`[foreground-recovery:${reason}] ${step}`, error?.message || error);
      }
    }
  } catch (error) {
    console.warn(`[foreground-recovery:${reason}]`, error?.message || error);
  } finally {
    // The watchdog may already have released the latch and let a newer pass take
    // ownership; only the pass that still owns it may clear it.
    if (foregroundRecoveryGeneration === generation) clearForegroundRecoveryLatch();
  }
}

function scheduleForegroundRecovery(reason = 'visible', { immediate = false } = {}) {
  if (foregroundRecoveryTimer) {
    clearTimeout(foregroundRecoveryTimer);
    foregroundRecoveryTimer = null;
  }
  if (immediate) {
    void runForegroundRecovery(reason);
    return;
  }
  foregroundRecoveryTimer = setTimeout(() => {
    foregroundRecoveryTimer = null;
    void runForegroundRecovery(reason);
  }, FOREGROUND_RECOVERY_DEBOUNCE_MS);
}

function cancelBackgroundSuspend() {
  if (!backgroundSuspendTimer) return;
  clearTimeout(backgroundSuspendTimer);
  backgroundSuspendTimer = null;
}

// Defer the background suspend by the grace period so a quick app switch keeps
// the socket alive (and connectionStateRecovery never even has to replay).
function scheduleBackgroundSuspend() {
  cancelBackgroundSuspend();
  if (BACKGROUND_SUSPEND_GRACE_MS <= 0) {
    setForegroundNetworkWorkEnabled(false);
    return;
  }
  backgroundSuspendTimer = setTimeout(() => {
    backgroundSuspendTimer = null;
    // A throttled or sleep-delayed timer can fire at the exact moment the user
    // returns; re-check visibility so it cannot tear down a healthy connection.
    if (document.visibilityState !== 'hidden') return;
    setForegroundNetworkWorkEnabled(false);
  }, BACKGROUND_SUSPEND_GRACE_MS);
}

// A notification tap in the service worker either messages an existing window
// (copilot-open-conversation) or opens a fresh one with ?push_conv=<id>.
function initPushNotificationClientHooks() {
  if (!('serviceWorker' in navigator)) return;
  if (window.__pushNotificationHooksBound) return;
  window.__pushNotificationHooksBound = true;
  navigator.serviceWorker.addEventListener('message', (event) => {
    const data = event.data || {};
    // A new sign-in's notification: Settings at the tab it names (an
    // allowlisted one only); over the sign-in box, after the sign-in.
    if (data.type === 'copilot-open-settings') {
      requestSettingsTab(data.tab, { isAuthGateVisible, open: openSettingsModal });
      return;
    }
    if (data.type !== 'copilot-open-conversation') return;
    const conversationId = String(data.conversationId || '').trim();
    if (!conversationId) return;
    void openConversation(conversationId).catch(() => {});
  });
}

// ?push_conv=<id> (a notification tap, consumed) and ?conv=<id> (the open
// session's address: a reload, a copied link, another relay's provenance
// badge) open that conversation at load.
function consumePushConversationDeepLink() {
  return consumeConversationDeepLink();
}

// ?settings=<tab>[&add-relay=1]: Settings at that tab (and the "Add a relay"
// form), nothing more; read with the conversation link, opened once the app
// has loaded.
function openSettingsDeepLink({ tab = '', addRelay = false } = {}) {
  if (!tab) return;
  openSettingsModal(tab);
  if (addRelay) revealAddRemoteRelayForm();
}

// ?answer=<id>&option=<n>: a question of this relay, opened from a paired
// relay's Inbox (answer-there.js). Its card text goes through the card
// renderer's own linking. Both calls go through apiFetch, which sends the
// session's proof key; a refusal that means "signed out" (no key with the
// cookie, say) opens the sign-in box, with "Sign in to <relay> to answer",
// and the view comes back after the sign-in.
function startAnswerThereFromLocation() {
  return startAnswerThere({
    relayName: String(window.__COPILOT_APP_CONFIG?.relayName || '').trim(),
    renderText: renderLinkedPlainText,
    fetchQuestion: async (id) => {
      let refusal = null;
      const payload = await apiFetch(`/api/relay-question/${encodeURIComponent(id)}`, {
        onErrorResponse: async (res) => {
          refusal = { status: Number(res?.status) || 0, code: '' };
          try { refusal.code = String((await res.json())?.code || ''); } catch {}
        },
      });
      if (payload) return payload.question || null;
      return refusal && isSignedOutRefusal(refusal.status, refusal.code) ? ANSWER_THERE_SIGNED_OUT : null;
    },
    postAnswer: async (id, body) => {
      let status = 0;
      let error = '';
      let code = '';
      const response = await apiFetch(`/api/relay-question/${encodeURIComponent(id)}/answer`, {
        method: 'POST',
        body: JSON.stringify(body),
        onErrorResponse: async (res) => {
          status = Number(res?.status) || 0;
          try {
            const answer = await res.json();
            error = String(answer?.error || '');
            code = String(answer?.code || '');
          } catch {}
        },
      });
      if (response) return { ok: true, status: 200 };
      return { ok: false, status, error, signedOut: isSignedOutRefusal(status, code) };
    },
    onSignedOut: () => handleSignedOut(null),
  }).catch((error) => { console.warn('[answer-there] failed', error); return null; });
}

function handleForegroundTransition(reason, { immediate = false } = {}) {
  if (!isAppForegrounded()) return;
  // The app came back before the grace period elapsed; keep the socket.
  cancelBackgroundSuspend();
  // The transport comes back right away; only the data refresh is debounced.
  setForegroundNetworkWorkEnabled(true);
  // Tell the server this device is foregrounded again so push suppression
  // resumes. If the socket is still reconnecting this is a no-op; the
  // connect-time heartbeat covers that case.
  emitDeviceVisibility(true);
  // A socket that reports connected after a freeze may be a zombie whose
  // ping-timeout timer died with the freeze; probe it instead of trusting it.
  verifySocketLiveness();
  scheduleForegroundRecovery(reason, { immediate });
}

// socket.io gives up permanently after an explicit disconnect or a rejected
// handshake, so a dropped relay never comes back on its own while the app stays in
// the foreground. This is the safety net for that. It deliberately does not
// consult navigator.onLine: Android Chrome can report a stale `false` after a
// standby resume while fetches work fine, and that guard once muzzled the
// watchdog for the rest of the page's life. A failed connect attempt is cheap;
// a silently disabled watchdog is not.
//
// connect() alone cannot escape every wedged manager state (see
// relay-watchdog-policy.mjs), so ticks spent disconnected escalate to a hard
// reset of the socket.
function startRelayConnectionWatchdog() {
  if (relayConnectionWatchdogTimer || appSharedMode) return;
  relayConnectionWatchdogTimer = setInterval(() => {
    if (!isAppForegrounded()) {
      // Background ticks say nothing about the connection; a count carried
      // across a resume could trigger a reset before reconnection had a chance.
      relayWatchdogDisconnectedTicks = 0;
      return;
    }
    const state = ensureSocketConnected();
    if (state === 'forced') recordStatusEvent('relay-reconnect-forced', {});
    const advice = adviseWatchdogTick({ state, disconnectedTicks: relayWatchdogDisconnectedTicks });
    relayWatchdogDisconnectedTicks = advice.disconnectedTicks;
    if (advice.hardReset) {
      hardResetSocket();
      recordStatusEvent('relay-socket-hard-reset', {
        state,
        afterTicks: RELAY_WATCHDOG_HARD_RESET_TICKS,
      });
    }
  }, RELAY_WATCHDOG_INTERVAL_MS);
}

// Visibility is reported on transitions, but the server ages those reports out
// after 90s. Without a periodic re-assert, a user who simply sits and reads for
// longer than that stops looking active, and a turn finishing afterwards pushes a
// notification to the phone already in their hand.
function startDeviceVisibilityHeartbeat() {
  if (deviceVisibilityHeartbeatTimer || appSharedMode) return;
  deviceVisibilityHeartbeatTimer = setInterval(() => {
    if (!isAppForegrounded()) return;
    emitDeviceVisibility(true);
  }, DEVICE_VISIBILITY_HEARTBEAT_MS);
}

function initNetworkLifecycleHandling() {
  if (networkLifecycleBound) return;
  networkLifecycleBound = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      // The "now hidden" heartbeat goes out immediately — the transport stays
      // up for the grace period, so without it the device would keep looking
      // active and suppress push notifications for every device.
      emitDeviceVisibility(false);
      scheduleBackgroundSuspend();
      return;
    }
    handleForegroundTransition('visibility');
  });
  window.addEventListener('online', () => {
    handleForegroundTransition('online', { immediate: true });
  });
  window.addEventListener('offline', () => {
    cancelBackgroundSuspend();
    setForegroundNetworkWorkEnabled(false);
  });
  window.addEventListener('pageshow', () => {
    handleForegroundTransition('pageshow', { immediate: true });
  });
  window.addEventListener('pagehide', (event) => {
    // A page unloaded with the context modal still open (tab closed, app
    // swiped away, reload) saves the window slider's draft like a modal
    // close. A page only put aside (`persisted`) keeps its draft.
    if (!event.persisted) commitAutoCompactDraft({ pageClosing: true });
    // The page is going away; no grace period, suspend immediately.
    cancelBackgroundSuspend();
    setForegroundNetworkWorkEnabled(false);
  });
  // Android Chrome freezes backgrounded PWAs. A freeze/resume cycle can happen
  // without any visibility transition, so resume needs its own recovery trigger.
  document.addEventListener('freeze', () => {
    // Timers will not run while frozen, so the pending grace timer is useless;
    // suspend now while code can still run.
    cancelBackgroundSuspend();
    setForegroundNetworkWorkEnabled(false);
  });
  document.addEventListener('resume', () => {
    handleForegroundTransition('resume', { immediate: true });
  });
}

function syncThemeMenuLabel() {
  const isLight = document.documentElement.getAttribute('data-theme') === 'light';
  const button = document.getElementById('chat-menu-theme-toggle');
  const label = isLight ? t('app.theme.night', 'Night mode') : t('app.theme.day', 'Day mode');
  if (button) button.textContent = `${isLight ? '🌙' : '☀️'} ${label}`;
  // The header twin: the glyph alone, the words in its tooltip.
  const inline = document.getElementById('theme-toggle-btn');
  if (inline) {
    inline.textContent = isLight ? '🌙' : '☀️';
    inline.title = label;
    inline.setAttribute('aria-label', label);
  }
}

function toggleThemeFromHeader() {
  const isLight = document.documentElement.getAttribute('data-theme') === 'light';
  updateTheme(isLight ? 'dark' : 'light');
  syncThemeMenuLabel();
}

// One priority+ action (header-priority-actions.mjs): its header button and
// its ︙ twin run the same handler. A header button that already carries its
// own binding (an inline onclick, a view module's listener) passes
// `inline: false`, and only the twin is bound here.
function bindHeaderPriorityAction(key, run, { inline = true } = {}) {
  const action = HEADER_PRIORITY_ACTIONS.find((entry) => entry.key === key);
  if (!action) return;
  const inlineBtn = inline ? document.getElementById(action.inlineId) : null;
  if (inlineBtn && inlineBtn.dataset.headerActionBound !== '1') {
    inlineBtn.dataset.headerActionBound = '1';
    inlineBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      run(event);
    });
  }
  const twin = document.getElementById(action.menuId);
  if (twin && twin.dataset.headerActionBound !== '1') {
    twin.dataset.headerActionBound = '1';
    bindMenuAction(twin, (event) => {
      event.preventDefault();
      event.stopPropagation();
      lockChatActionsMenuShield(350);
      closeChatActionsMenu();
      run(event);
    });
  }
}

function initThemeMenuToggle() {
  syncThemeMenuLabel();
  // Day/Night is the shared view's one action too, so it is bound in both.
  bindHeaderPriorityAction('theme', () => toggleThemeFromHeader());
}

function disableSharedControl(element, {
  title = t('app.shared.readOnly', 'Shared conversation (read-only)'),
  hide = false,
} = {}) {
  if (!element) return;
  element.disabled = true;
  element.setAttribute('aria-disabled', 'true');
  if (title) element.title = title;
  if (hide) element.hidden = true;
}

function hideSharedMenuEntry(element) {
  if (!element) return;
  element.hidden = true;
  element.setAttribute('aria-hidden', 'true');
  if ('disabled' in element) element.disabled = true;
  if ('tabIndex' in element) element.tabIndex = -1;
}

function applySharedReaderUi() {
  document.body.classList.add('shared-reader-mode', 'sidebar-collapsed');
  closeSidebar();
  const sidebar = document.getElementById('sidebar');
  const sidebarResizer = document.getElementById('sidebar-resizer');
  const sidebarToggle = document.getElementById('sidebar-toggle');
  const newConversationBtn = document.getElementById('new-conv-btn');
  const searchBtn = document.getElementById('message-search-btn');
  const contextBtn = document.getElementById('context-btn');
  const fullscreenBtn = document.getElementById('fullscreen-btn');
  const input = document.getElementById('msg-input');
  const sendBtn = document.getElementById('send-btn');
  const attachBtn = document.getElementById('attach-btn');
  const emojiBtn = document.getElementById('emoji-btn');
  const repoDesktopBtn = document.getElementById('repo-browser-desktop-btn');
  const repoInputBtn = document.getElementById('repo-browser-input-btn');
  const repoFabBtn = document.getElementById('repo-browser-fab');
  const modelSelect = document.getElementById('model-select');
  const effortSelect = document.getElementById('reasoning-effort-select');
  const modeSelect = document.getElementById('mode-select');
  const chatMenuBtn = document.getElementById('chat-actions-menu-btn');
  const chatMenu = document.getElementById('chat-actions-menu');
  const themeBtn = document.getElementById('chat-menu-theme-toggle');
  const installBtn = document.getElementById('install-btn');
  const activeElement = document.activeElement;
  if (chatMenu && activeElement instanceof Element && chatMenu.contains(activeElement)) {
    activeElement.blur();
  }
  closeChatActionsMenu();
  if (sidebar) sidebar.hidden = true;
  if (sidebarResizer) sidebarResizer.hidden = true;
  if (sidebarToggle) sidebarToggle.hidden = true;
  if (newConversationBtn) newConversationBtn.hidden = true;
  disableSharedControl(searchBtn);
  disableSharedControl(contextBtn);
  if (fullscreenBtn) fullscreenBtn.hidden = true;
  if (input) {
    input.readOnly = true;
    input.disabled = true;
    input.placeholder = IS_SHARE_PREVIEW ? t('app.shared.previewReadOnly', 'Preview as shared (read-only)') : t('app.shared.readOnly', 'Shared conversation (read-only)');
  }
  disableSharedControl(sendBtn);
  disableSharedControl(attachBtn);
  disableSharedControl(emojiBtn);
  disableSharedControl(repoDesktopBtn, { hide: true });
  disableSharedControl(repoInputBtn);
  if (repoFabBtn) repoFabBtn.hidden = true;
  disableSharedControl(installBtn, { hide: true, title: t('app.shared.installUnavailable', 'PWA install is unavailable for shared conversations') });
  if (modelSelect) modelSelect.hidden = true;
  if (effortSelect) effortSelect.hidden = true;
  if (modeSelect) modeSelect.hidden = true;
  // One source for the menu: the resolver's shared branch (Day/Night only,
  // in the header or in ︙, whichever fits). The loop stays as a guard for
  // entries the resolver does not know; the sync after it decides Day/Night
  // and the trigger.
  applyChatActionsMenuState(resolveChatActionsMenuState({ sharedMode: true }));
  if (chatMenu && themeBtn) {
    for (const child of Array.from(chatMenu.children)) {
      if (child !== themeBtn) hideSharedMenuEntry(child);
    }
    syncThemeMenuLabel();
    syncChatActionsMenuState();
  } else if (chatMenuBtn) {
    chatMenuBtn.hidden = true;
  }
  if (chatMenuBtn && !themeBtn) chatMenuBtn.hidden = true;
}

function syncChatTitleWatcherIndicator() {
  const indicator = document.getElementById('chat-title-watch-indicator');
  if (!indicator) return;
  if (isSharedReaderMode()) {
    indicator.hidden = true;
    return;
  }
  const convId = String(currentConvId || '').trim();
  const watcherCount = convId ? getConversationWatcherCount(convId) : 0;
  indicator.hidden = watcherCount <= 0;
  indicator.title = watcherCount > 0 ? tp('app.watchers.reading', { one: '{count} watcher currently reading this conversation', other: '{count} watchers currently reading this conversation' }, { count: watcherCount }) : '';
}

function computeSharedConversationRenderKey(response = null) {
  const messages = Array.isArray(response?.messages) ? response.messages : [];
  const ids = messages.map((message) => `${String(message?.id || '').trim()}:${String(message?.timestamp || '').trim()}`).join('|');
  const inFlight = response?.inFlight || null;
  return [
    String(response?.id || '').trim(),
    String(response?.updatedAt || '').trim(),
    messages.length,
    ids,
    String(inFlight?.messageId || '').trim(),
    String(inFlight?.status || '').trim(),
    String(inFlight?.lastStreamSeq || '').trim(),
    inFlight?.streamDone ? '1' : '0',
  ].join('::');
}

function resolveStableScrollTopForLiveRefresh(messagesEl, capturedScrollTop) {
  const captured = Number(capturedScrollTop);
  const current = Number(messagesEl?.scrollTop);
  if (!Number.isFinite(current)) return Number.isFinite(captured) ? captured : 0;
  if (!Number.isFinite(captured)) return current;
  if (Math.abs(current - captured) > 2) return current;
  return captured;
}

// Whether a reload keeps the reader at the end: as it was when the reload was
// asked for, unless they have moved while it was on its way (scrolled up, or
// jumped back to the end); then as it is now.
function resolveLiveRefreshAtBottom(messagesEl, capturedScrollTop, capturedAtBottom) {
  const current = Number(messagesEl?.scrollTop);
  if (!Number.isFinite(current) || Math.abs(current - Number(capturedScrollTop)) <= 2) return capturedAtBottom;
  return isMessagesNearBottom();
}

// A stopped or renewed share answers 404. The page stops polling at once and
// keeps nothing of the conversation on screen; one neutral line stays.
function endSharedConversationReader() {
  if (sharedConversationEnded) return;
  sharedConversationEnded = true;
  stopSharedModeTimers();
  document.getElementById('messages')?.replaceChildren();
  const titleEl = document.getElementById('chat-title');
  if (titleEl) titleEl.textContent = t('app.shared.title', 'Shared conversation');
  sharedConversationLastError = '';
  setModelBanner(t('app.shared.unavailable', 'This shared conversation is not available.'));
}

async function refreshSharedConversation({ open = false } = {}) {
  if (sharedConversationPollInFlight || sharedConversationEnded) return;
  const sharedToken = resolveSharedTokenFromLocation();
  if (!sharedToken && !IS_SHARE_PREVIEW) return;
  sharedConversationPollInFlight = true;
  const requestSeq = ++sharedConversationRequestSeq;
  const messagesEl = document.getElementById('messages');
  const wasAtBottom = isMessagesNearBottom();
  const savedScrollTop = messagesEl?.scrollTop || 0;
  try {
    // The reader has no socket today, so nothing moves the count; the guard
    // keeps a rebuild from dropping a live row should one ever arrive.
    const { response, stale } = await loadKeepingLiveRows(
      () => loadSharedConversation(sharedToken, { limit: 120, open }),
      getTranscriptLiveRowEpoch,
    );
    if (response?.status === 404) {
      endSharedConversationReader();
      return;
    }
    if (requestSeq < sharedConversationAppliedSeq) return;
    if (stale) return;
    if (!response?.ok) {
      const message = String(response?.error || t('app.shared.loadFailed', 'Could not load shared conversation.')).trim();
      if (message && message !== sharedConversationLastError) {
        setModelBanner(`⚠️ ${message}`);
        sharedConversationLastError = message;
      }
      return;
    }
    if (sharedConversationLastError) {
      sharedConversationLastError = '';
      setModelBanner('');
    }
    const convId = String(response.id || '').trim();
    if (!convId) return;
    setCurrentConv(convId);
    conversations[convId] = {
      ...(conversations[convId] || {}),
      id: convId,
      title: String(response.title || '').trim() || t('app.shared.title', 'Shared conversation'),
      updatedAt: response.updatedAt || new Date().toISOString(),
      messageCount: Array.isArray(response.messages) ? response.messages.length : 0,
      sdkSessionId: null,
      runtimeSessionId: null,
    };
    const titleEl = document.getElementById('chat-title');
    if (titleEl) titleEl.textContent = conversations[convId].title;
    const renderKey = computeSharedConversationRenderKey(response);
    if (renderKey && renderKey === sharedConversationRenderKey) {
      sharedConversationAppliedSeq = requestSeq;
      return;
    }
    sharedConversationRenderKey = renderKey;
    const preserveBottom = resolveLiveRefreshAtBottom(messagesEl, savedScrollTop, wasAtBottom);
    const stableSavedScrollTop = resolveStableScrollTopForLiveRefresh(messagesEl, savedScrollTop);
    applyLoadedConversationState(convId, response, {
      restoreScroll: !preserveBottom,
      savedScrollTop: preserveBottom ? null : stableSavedScrollTop,
      followLiveUpdates: preserveBottom,
    });
    sharedConversationAppliedSeq = requestSeq;
    syncViewportMetrics();
  } finally {
    sharedConversationPollInFlight = false;
  }
}

async function pulseSharedViewerPresence() {
  const sharedToken = resolveSharedTokenFromLocation();
  if (!sharedToken || sharedConversationEnded) return;
  await reportSharedViewerPresence(sharedToken, sharedViewerId()).catch(() => {});
}

// "Preview as shared": the owner's own page, so it says what it is and what
// the highlights mean; the marks come with the preview payload.
function initSharePreviewUi() {
  if (!IS_SHARE_PREVIEW) return;
  document.body.classList.add('share-preview-mode');
  const banner = document.getElementById('share-preview-banner');
  if (banner) {
    banner.textContent = t('app.shared.previewBanner', 'Preview as shared: this is what a share link shows. Green marks what viewers get instead of a path; amber marks what still looks like one. Free text is filtered on a best-effort basis.');
  }
  watchPreviewMarks(document.body);
}

async function initSharedConversationReader() {
  applySharedReaderUi();
  initSharePreviewUi();
  await refreshSharedConversation({ open: true });
  await pulseSharedViewerPresence();
  stopSharedModeTimers();
  if (sharedConversationEnded) return;
  sharedConversationPollTimer = setInterval(() => {
    if (!shouldRunForegroundNetworkWork()) return;
    void refreshSharedConversation();
  }, 900);
  sharedPresencePollTimer = setInterval(() => {
    if (!shouldRunForegroundNetworkWork()) return;
    void pulseSharedViewerPresence();
  }, 12_000);
}

function showAuthError(msg) {
  document.getElementById('auth-error').textContent = msg;
}

function syncPwaVersionMenuEntry() {
  const chip = document.getElementById('chat-menu-pwa-version');
  const value = document.getElementById('chat-menu-pwa-version-value');
  if (!chip) return;
  const version = String(window.__COPILOT_PWA_VERSION || '').trim();
  if (value) {
    value.textContent = version ? `v${version}` : 'v?';
    return;
  }
  chip.textContent = t('app.menu.pwaVersion', 'PWA shell version: {version}', { version: version ? `v${version}` : 'v?' });
}

function normalizeQueueCount(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : 0;
}

function updateQueueStatusFromPayload(payload = null) {
  if (!payload || typeof payload !== 'object') return;
  latestQueueStatus = {
    pendingCount: normalizeQueueCount(payload.pendingCount ?? payload.queue?.pendingCount),
    processingCount: normalizeQueueCount(payload.processingCount ?? payload.queue?.processingCount),
    parkedCount: normalizeQueueCount(payload.parkedCount ?? payload.queue?.parkedCount),
  };
}

function syncQueueStatusMenuEntry(payload = null) {
  if (payload) updateQueueStatusFromPayload(payload);
  const chip = document.getElementById('chat-menu-queue-status');
  const value = document.getElementById('chat-menu-queue-status-value');
  if (!chip) return;
  const statusText = `pending=${latestQueueStatus.pendingCount}, processing=${latestQueueStatus.processingCount}, parked=${latestQueueStatus.parkedCount}`; // i18n-ignore: a technical queue readout, kept English
  if (value) {
    value.textContent = statusText;
    return;
  }
  chip.textContent = t('app.menu.queue', 'Queue: {status}', { status: statusText });
}


// Bare label (no window suffix) for places outside the option list, such as
// the runtime-lock pin.
function modelOptionLabel(modelVariantId = '') {
  return catalogModelLabel(modelVariantId, modelCatalogState.modelMetadataByModel, {
    autoValue: AUTO_MODEL_OPTION,
  });
}

function normalizeReasoningEffortList(efforts = []) {
  const values = Array.isArray(efforts)
    ? efforts.map((value) => String(value || '').trim().toLowerCase()).filter(Boolean)
    : [];
  return Array.from(new Set(values));
}

function isModelMetadataHealthy(payload = modelCatalogState) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.metadataValid === false) return false;
  if (payload.stale) return false;
  const reasoningByModel = payload.reasoningByModel && typeof payload.reasoningByModel === 'object'
    ? payload.reasoningByModel
    : {};
  const modelIds = Object.keys(reasoningByModel).filter((modelId) => modelId !== AUTO_MODEL_OPTION);
  if (!modelIds.length) return false;
  return modelIds.every((modelId) => {
    const efforts = reasoningByModel[modelId];
    return Array.isArray(efforts) && efforts.length > 0;
  });
}

function syncModelMetadataBlocker(message = '') {
  // Shared readers have no model picker, so metadata problems are not actionable there.
  if (isSharedReaderMode()) {
    document.getElementById('model-metadata-blocker')?.classList.remove('visible');
    return;
  }
  const blocker = document.getElementById('model-metadata-blocker');
  const text = document.getElementById('model-metadata-blocker-text');
  const retryBtn = document.getElementById('model-metadata-retry-btn');
  const blocked = (modelMetadataBlocked || !isModelMetadataHealthy()) && imageProviderFor(activeComposerProviderType()) !== 'qwen';
  if (text) {
    text.textContent = String(message || '').trim()
      || t('app.model.metadataBlocked', 'Model metadata is unavailable. Refresh to choose a model and reasoning effort.');
  }
  if (retryBtn) retryBtn.disabled = modelMetadataRetryInFlight;
  blocker?.classList.toggle('visible', blocked);
  const modelSelect = document.getElementById('model-select');
  const reasoningSelect = document.getElementById('reasoning-effort-select');
  if (modelSelect) {
    modelSelect.disabled = blocked;
    modelSelect.title = blocked ? t('app.model.metadataUnavailable', 'Model metadata unavailable') : t('app.model.title', 'Model');
  }
  if (reasoningSelect) {
    reasoningSelect.disabled = blocked;
    reasoningSelect.title = blocked ? t('app.model.reasoningUnavailable', 'Reasoning metadata unavailable') : t('common.label.reasoningEffort', 'Reasoning effort');
  }
  window.syncComposerButtonState?.();
}

function currentConversationHasMessages() {
  const conversation = currentConvId ? conversations[currentConvId] : null;
  return Number(conversation?.messageCount || 0) > 0;
}

function currentOpenAIModelLock() {
  const conversation = currentConvId ? conversations[currentConvId] : null;
  const providerType = String(
    conversation?.runtimeProviderType
    || conversation?.runtime_provider_type
    || '',
  ).trim().toLowerCase();
  const providerIsOpenAI = providerType === 'openai' || providerType === 'openai-byok';
  if (!providerIsOpenAI || !currentConversationHasMessages()) return null;
  return {
    model: String(
      conversation?.runtimeProviderModel
      || conversation?.runtime_provider_model
      || '',
    ).trim(),
  };
}

// A Grok conversation's model is fixed once the first message exists: the ACP
// session cannot switch models mid-session and the relay 409s any attempt, so
// the composer pins the picker instead of offering a switch that would fail.
function currentGrokModelLock() {
  const conversation = currentConvId ? conversations[currentConvId] : null;
  const providerType = String(
    conversation?.runtimeProviderType
    || conversation?.runtime_provider_type
    || '',
  ).trim().toLowerCase();
  if (providerType !== 'grok' || !currentConversationHasMessages()) return null;
  return {
    model: String(
      conversation?.runtimeProviderModel
      || conversation?.runtime_provider_model
      || '',
    ).trim(),
  };
}

// A cloud session's model is switched between turns like a local Claude
// chat's (the worker sends set_model before the message), so there is no
// cloud lock on the picker.
function currentRuntimeModelLock() {
  return currentOpenAIModelLock() || currentGrokModelLock();
}

// The runtime model decides the OpenAI/OpenAI Image distinction. Before the
// first message the runtime model can still be rebound, so the composer
// selection is the fresher source there. A Qwen chat keeps its Qwen model.
function sessionLockModelForCurrentConversation() {
  const conversation = currentConvId ? conversations[currentConvId] : null;
  const runtimeModel = String(
    conversation?.runtimeProviderModel
    || conversation?.runtime_provider_model
    || conversation?.runtimeModel
    || conversation?.runtime_model
    || '',
  ).trim();
  if (currentConversationHasMessages() || qwenSessionLockModel(activeComposerProviderType())) return qwenSessionLockModel(activeComposerProviderType(), runtimeModel) || runtimeModel;
  return String(document.getElementById('model-select')?.value || '').trim() || runtimeModel;
}

function currentSessionProviderLock({ pinnedModel = '' } = {}) {
  // Shared readers have no model picker, so a lock note would be noise.
  if (!currentConvId || isSharedReaderMode()) return null;
  const providerType = activeComposerProviderType();
  const model = sessionLockModelForCurrentConversation();
  const noteText = sessionLockNoteText({ providerType, model, pinnedModel });
  if (!noteText) return null;
  return { providerKey: sessionLockProviderKey({ providerType, model }), noteText };
}

function syncAutoModelAvailability() {
  const select = document.getElementById('model-select');
  if (!select) return;
  updateModeSelectorForProvider();
  const currentProviderScope = normalizeModelSelectorProviderType(activeComposerProviderType());
  if (select.dataset.providerScope !== currentProviderScope) {
    updateModelCatalogState(modelCatalogState);
    return;
  }
  const autoOption = Array.from(select.options).find((option) => option.value.toLowerCase() === AUTO_MODEL_OPTION);
  const hasMessages = currentConversationHasMessages();
  const runtimeLock = currentRuntimeModelLock();
  for (const option of Array.from(select.options)) {
    if (option.dataset.runtimeModelLock === '1' && option.value !== runtimeLock?.model) {
      option.remove();
    }
  }
  if (autoOption) {
    autoOption.disabled = hasMessages;
    autoOption.title = hasMessages ? t('app.model.autoNewOnly', 'Auto is available only for a new conversation') : '';
  }
  if (hasMessages && select.value.toLowerCase() === AUTO_MODEL_OPTION) {
    const fallback = [
      modelCatalogState.currentModel,
      modelCatalogState.defaultModel,
      ...modelCatalogState.models,
    ].find((modelId) => String(modelId || '').trim().toLowerCase() !== AUTO_MODEL_OPTION
      && Array.from(select.options).some((option) => option.value === modelId));
    if (fallback) select.value = fallback;
  }
  if (runtimeLock?.model && !Array.from(select.options).some((option) => option.value === runtimeLock.model)) {
    const option = document.createElement('option');
    option.value = runtimeLock.model;
    option.textContent = `🔒 ${modelOptionLabel(runtimeLock.model)}`;
    option.dataset.runtimeModelLock = '1';
    select.appendChild(option);
  }
  if (runtimeLock?.model) {
    select.value = runtimeLock.model;
  }
  select.dataset.runtimeModelLocked = runtimeLock ? '1' : '0';
  const metadataBlocked = modelMetadataBlocked || !isModelMetadataHealthy();
  select.disabled = metadataBlocked || !!runtimeLock;
  select.title = runtimeLock
    ? (runtimeLock.model
      ? t('app.model.lockedTo', 'Model locked to {model} for this active session', { model: runtimeLock.model })
      : t('app.model.lockedToProvider', 'Model locked to the configured provider model for this active session'))
    : (metadataBlocked ? t('app.model.metadataUnavailable', 'Model metadata unavailable') : t('app.model.title', 'Model'));
  syncSessionLockNote({ pinnedModel: runtimeLock?.model || '' });
}

function syncSessionLockNote({ pinnedModel = '' } = {}) {
  const note = document.getElementById('model-lock-note');
  if (!note) return;
  const providerLock = currentSessionProviderLock({ pinnedModel });
  note.hidden = !providerLock;
  note.textContent = providerLock?.noteText || '';
  if (providerLock?.providerKey) {
    note.dataset.provider = providerLock.providerKey;
  } else {
    delete note.dataset.provider;
  }
  // The billing toggle sits under the note and follows the same chat.
  renderClaudeBillingToggle();
  // The composer's label shows the lock and the model.
  scheduleComposerSettingsSync();
}

function applyModelMetadataHardFail(message = '') {
  if (isSharedReaderMode()) return;
  modelMetadataBlocked = true;
  syncModelMetadataBlocker(message);
  setModelBanner(`⚠️ ${String(message || t('app.model.metadataUnavailableNotice', 'Model metadata is unavailable.')).trim()}`);
}

function clearModelMetadataHardFail() {
  modelMetadataBlocked = false;
  syncModelMetadataBlocker('');
  if (!modelCatalogState.warning && !modelCatalogState.stale) {
    setModelBanner('');
  }
}

// Set once the app has started; a sign-in after "This browser was signed
// out" then reloads the page instead of starting the app a second time.
let appStartedOnce = false;
// How long the start waits for the security notices before it opens a
// conversation (they still show when they come later).
const SECURITY_NOTICES_START_WAIT_MS = 1500;
const signedOutMessage = () => t('app.auth.signedOut', 'This browser was signed out');

function isAuthGateVisible() {
  return document.getElementById('auth-gate')?.style.display === 'flex';
}

// A 401 on a regular call: the session no longer counts; the sign-in gate opens
// with the reason. Settings and the dialogs lie over the page (fixed, above
// #app): they close first, or the gate would open unseen behind them.
// `message`: this browser signed itself out (Settings → Security).
function handleSignedOut(_url = null, { message = '' } = {}) {
  if (!appStartedOnce || isAuthGateVisible()) return;
  delete document.documentElement.dataset.appSignedIn;
  try { closeSummaryModal(); } catch {}
  try { closeSettingsModal(); } catch {}
  hideSecurityNotices();
  showAuthGate(message || signedOutMessage());
}

async function startAppWithErrorHandling(afterStart = null) {
  try {
    await initApp();
    appStartedOnce = true;
    // Post-auth: move a legacy per-browser install app name to the relay so
    // manifest fetches (Android WebAPK checks included) stop reverting it.
    void adoptLegacyPwaAppName();
    void replayAutoCompactCloseSave().catch(() => {});
    // The start is over once afterStart answered: <html data-app-start="done">, and data-app-signed-in="1" in the signed-in app (not a shared view, not signed out meanwhile).
    void Promise.resolve(afterStart?.()).catch(() => {}).finally(() => { if (!appSharedMode && !isAuthGateVisible()) document.documentElement.dataset.appSignedIn = '1'; document.documentElement.dataset.appStart = 'done'; });
    return true;
  } catch (error) {
    console.error('[bootstrap] initApp failed', error);
    showAuthGate();
    showAuthError(t('app.auth.initFailed', 'App initialization failed: {error}', { error: String(error?.message || error || t('common.error.unknown', 'unknown error')) }));
    return false;
  }
}

function activeComposerProviderType() {
  const conversation = conversations[currentConvId] || null;
  return String(
    conversation?.runtimeProviderType
    || conversation?.runtime_provider_type
    || 'github',
  ).trim().toLowerCase();
}

/**
 * Keeps "Message <who>…" in step with the current model selection. The two
 * standing overrides win: the shared read-only text owns the field for the
 * whole session, and an active image-edit target owns it until cleared
 * (clearImageEditTarget calls back in through the window global).
 */
function syncComposerPlaceholder() {
  const input = document.getElementById('msg-input');
  if (!input) return;
  if (isSharedReaderMode()) return;
  if (imageEditTarget) return;
  // The composer is locked until a provider is ready; its text says why.
  if (input.dataset.setupLocked === '1') return;
  const rawValue = String(document.getElementById('model-select')?.value || '');
  const { baseModelId } = splitModelVariantId(rawValue);
  input.placeholder = composerPlaceholderFor({
    modelId: baseModelId || rawValue,
    providerType: normalizeModelSelectorProviderType(activeComposerProviderType()),
  });
}

function normalizeModelSelectorProviderType(providerType = '') {
  const normalized = String(providerType || '').trim().toLowerCase();
  if (normalized === 'openai' || normalized === 'openai-byok') return 'openai';
  if (normalized === 'claude') return 'claude';
  if (normalized === 'claude-api') return 'claude-api';
  if (normalized === CLAUDE_CLOUD_PROVIDER) return CLAUDE_CLOUD_PROVIDER;
  if (normalized === 'cursor') return 'cursor';
  if (normalized === 'grok') return 'grok';
  if (normalized === 'deepseek' || normalized === 'qwen') return normalized;
  if (isModelBridgeKind(normalized) || normalized === 'gemini-plan' || normalized === 'openai-codex' || normalized === 'codex-plan') return normalized;
  return 'github';
}

function modelProvidersForId(modelId, providersByModel = {}) {
  const key = String(modelId || '').trim().toLowerCase();
  if (!key) return [];
  const providers = providersByModel?.[key];
  if (!Array.isArray(providers)) return [];
  return providers.map((provider) => String(provider || '').trim().toLowerCase()).filter(Boolean);
}

function modelVisibleForActiveProvider(modelId, activeProviderType, providersByModel = {}) {
  const normalizedModelId = String(modelId || '').trim().toLowerCase();
  if (!normalizedModelId) return false;
  if (normalizedModelId === AUTO_MODEL_OPTION) return true;
  const providers = modelProvidersForId(normalizedModelId, providersByModel);
  // Each runtime's rows are its own: Claude API's are the Claude provider's
  // ids on an API key, native OpenAI's ('openai-api') are OpenAI ids the
  // Copilot-key provider may list too, and Claude Cloud's only exist if a
  // relay tags catalog rows for it. None of them is Copilot's.
  const exclusive = ['openai-byok', 'claude', 'cursor', 'grok', 'deepseek', 'claude-api', ...MODEL_BRIDGE_KINDS, 'gemini-plan', 'openai-codex', 'codex-plan', CLAUDE_CLOUD_PROVIDER];
  const hasNonExclusiveProvider = providers.some((provider) => !exclusive.includes(provider));
  const activeProvider = normalizeModelSelectorProviderType(activeProviderType);
  if (activeProvider === 'openai') return providers.includes('openai-byok');
  // Codex runs the openai-api catalog, but lists the rows its own Select
  // Models tab has on (tagged 'openai-codex').
  if (activeProvider === 'openai-codex' || activeProvider === 'codex-plan') return providers.includes(activeProvider);
  if (activeProvider !== CLAUDE_CLOUD_PROVIDER && exclusive.includes(modelBridgeCatalogKind(activeProvider))) return providers.includes(modelBridgeCatalogKind(activeProvider));
  return !(providers.some((provider) => exclusive.includes(provider)) && !hasNonExclusiveProvider);
}

// A Claude Cloud conversation does not pick from the shared catalog: its
// models are the list of its settings tab (plain ids, no Auto), plus the model
// the conversation is bound to.
function buildClaudeCloudModelSelectorOptions(models, providersByModel, metadataByModel) {
  const conversation = currentConvId ? conversations[currentConvId] : null;
  const cloudModels = claudeCloudComposerModelIds({
    settings: getClaudeCloudSettings(),
    catalogModels: models,
    providersByModel,
    conversationModel: conversation?.runtimeProviderModel
      || conversation?.runtime_provider_model
      || conversation?.preferredModel
      || '',
  });
  return buildCatalogModelOptions(cloudModels, {
    autoValue: AUTO_MODEL_OPTION,
    metadataByModel,
    annotateContextWindow: false,
  }).filter((option) => option.value.toLowerCase() !== AUTO_MODEL_OPTION);
}

// metadataByModel is a parameter because the catalog refresh builds the next
// option list before it commits nextState; reading modelCatalogState there
// would label the new models with the old metadata.
function buildModelSelectorOptions(
  models = [],
  providersByModel = {},
  activeProviderType = '',
  metadataByModel = modelCatalogState.modelMetadataByModel,
) {
  if (normalizeModelSelectorProviderType(activeProviderType) === 'qwen') return qwenModelSelectorOptions(); // Qwen Image: models the catalog does not list.
  if (normalizeModelSelectorProviderType(activeProviderType) === CLAUDE_CLOUD_PROVIDER) {
    return buildClaudeCloudModelSelectorOptions(models, providersByModel, metadataByModel);
  }
  // Only this provider's models are labelled: two ids that read the same
  // fall back to their raw ids, and an id another provider serves
  // ("claude-haiku-4-5" beside the key's "claude-haiku-4-5-20251001") must
  // not do that to a list it is not in.
  const visibleModels = (models.length ? models : [FALLBACK_MODEL])
    .filter((modelId) => modelVisibleForActiveProvider(modelId, activeProviderType, providersByModel));
  const normalizedOptions = buildCatalogModelOptions(visibleModels, {
    autoValue: AUTO_MODEL_OPTION,
    metadataByModel,
    annotateContextWindow: !['claude', 'claude-api'].includes(normalizeModelSelectorProviderType(activeProviderType)),
  });
  return normalizedOptions.filter((option) => modelVisibleForActiveProvider(
    option.value,
    activeProviderType,
    providersByModel,
  ));
}

function reasoningOptionsForModel(modelId = '') {
  if (!isModelMetadataHealthy()) return [];
  const key = String(modelId || '').trim().toLowerCase();
  const provider = modelBridgeCatalogKind(activeComposerProviderType());
  // A cloud session has no effort choice; the catalog's efforts for the same
  // model id belong to the local Claude and Copilot runtimes. The one value is
  // still listed: the (hidden) select must hold it, because a send without an
  // effort is refused as "model metadata missing".
  if (provider === CLAUDE_CLOUD_PROVIDER) return ['none'];
  const providerOptions = modelCatalogState.reasoningByProvider?.[provider]?.[key]
    // A Codex row the openai-api tab has off: Codex's own copy of the efforts.
    ?? modelCatalogState.reasoningByProvider?.[String(activeComposerProviderType() || '').trim().toLowerCase()]?.[key];
  if (Array.isArray(providerOptions)) return normalizeReasoningEffortList(providerOptions);
  return normalizeReasoningEffortList(modelCatalogState.reasoningByModel?.[key] || []);
}

function reasoningProviderKey(providerType = '') {
  const key = modelBridgeCatalogKind(providerType);
  if (key === 'openai-byok') return 'openai';
  if (key === 'github-copilot') return 'github';
  return key;
}

function reasoningOptionsForProviderModel(providerType = '', modelId = '') {
  if (!isModelMetadataHealthy()) return [];
  const key = String(modelId || '').trim().toLowerCase();
  if (!key) return [];
  const provider = reasoningProviderKey(providerType);
  const providerOptions = modelCatalogState.reasoningByProvider?.[provider]?.[key];
  if (Array.isArray(providerOptions) && providerOptions.length) {
    return normalizeReasoningEffortList(providerOptions);
  }
  return normalizeReasoningEffortList(modelCatalogState.reasoningByModel?.[key] || []);
}

function selectedReasoningEffortValue() {
  const select = document.getElementById('reasoning-effort-select');
  const value = String(select?.value || '').trim().toLowerCase();
  if (value) return value;
  return FALLBACK_REASONING_EFFORT;
}

// Opt in to persist=true only from a user-initiated change. Every other caller
// is re-rendering options (catalog refresh, provider rescope, applying a stored
// preference), and letting those write the shared fallback storage is what made
// a transient resolution the remembered default.
function updateReasoningSelectorForModel(modelId, preferredEffort = '', { persist = false } = {}) {
  const select = document.getElementById('reasoning-effort-select');
  if (!select) return;
  const imageModel = isComposerImageChat(activeComposerProviderType(), modelId);
  select.title = imageModel ? t('app.model.quality', 'Quality') : t('common.label.reasoningEffort', 'Reasoning effort');
  // An image model's Quality: the catalog's values its family takes.
  const options = imageModel
    ? imageQualityOptions(modelId, reasoningOptionsForModel(modelId))
    : reasoningOptionsForModel(modelId);
  const currentEffort = String(select.value || '').trim().toLowerCase();
  const storedEffort = String(localStorage.getItem(REASONING_STORAGE_KEY) || '').trim().toLowerCase();
  select.innerHTML = '';
  if (!options.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = t('app.model.reasoningNone', 'Unavailable');
    select.appendChild(opt);
    select.value = '';
    return;
  }
  const reasoningOffUnsupported = isReasoningOffUnsupported(
    modelCatalogState,
    modelBridgeCatalogKind(activeComposerProviderType()),
    modelId,
  );
  for (const effort of options) {
    const opt = document.createElement('option');
    opt.value = effort;
    opt.textContent = reasoningEffortOptionLabel(effort, { reasoningOffUnsupported });
    const optionTitle = reasoningEffortOptionTitle(effort);
    if (optionTitle) opt.title = optionTitle;
    select.appendChild(opt);
  }
  const resolved = resolveComposerReasoningEffort({
    preferredEffort,
    storedEffort,
    currentEffort,
    supportedEfforts: options,
  });
  select.value = resolved;
  if (persist && resolved) localStorage.setItem(REASONING_STORAGE_KEY, resolved);
}

// Rebuilds the option list for the active conversation's provider without
// touching the selection, mirroring updateModeSelectorForProvider. Preferences
// used to be clamped against the previous provider's options, which is how a
// Cursor conversation could keep the Claude model that was selected before it.
function rebuildModelSelectorOptionsForProvider() {
  const select = document.getElementById('model-select');
  if (!select || isSharedReaderMode()) return false;
  const activeProviderType = activeComposerProviderType();
  const scope = normalizeModelSelectorProviderType(activeProviderType);
  if (select.dataset.providerScope === scope) return false;
  // Same rule as the catalog refresh: never re-render the list out from under
  // an open picker. The scope stays unset so the rebuild happens on blur.
  if (document.activeElement === select) return false;
  const nextOptions = buildModelSelectorOptions(
    modelCatalogState.models,
    modelCatalogState.providersByModel,
    activeProviderType,
  );
  const currentOptions = Array.from(select.options)
    .filter((option) => option.dataset.runtimeModelLock !== '1')
    .map((option) => ({ value: option.value, label: option.textContent }));
  if (!modelSelectorOptionsEqual(currentOptions, nextOptions)) {
    const selectedBefore = String(select.value || '').trim();
    const lockedOptions = Array.from(select.options).filter((option) => option.dataset.runtimeModelLock === '1');
    select.innerHTML = '';
    for (const option of nextOptions) {
      const opt = document.createElement('option');
      opt.value = option.value;
      opt.textContent = option.label;
      select.appendChild(opt);
    }
    for (const locked of lockedOptions) select.appendChild(locked);
    // Emptying the select resets the value to the first option, which would
    // hand the clamp below "auto" instead of what was actually selected.
    if (Array.from(select.options).some((option) => option.value === selectedBefore)) {
      select.value = selectedBefore;
    }
  }
  select.dataset.providerScope = scope;
  return true;
}

function syncSelectModelsMenuDot(count) {
  if (Number.isFinite(Number(count))) unseenNewModelCount = Math.max(0, Math.trunc(Number(count)));
  const button = document.getElementById('chat-menu-select-models');
  const dot = document.getElementById('chat-menu-select-models-dot');
  if (dot) dot.hidden = unseenNewModelCount === 0;
  // The dot is decorative; the name says it.
  if (unseenNewModelCount > 0) button?.setAttribute('aria-label', t('app.menu.selectModelsNew', 'Select Models (new models)'));
  else button?.removeAttribute('aria-label');
}

function updateModelCatalogState(payload) {
  // Shared readers never load the catalog, so this would only surface
  // "metadata unavailable" warnings for a picker they cannot see.
  if (isSharedReaderMode()) return;
  // Before the early returns below: a deferred catalog still moves the dot.
  if (payload && Object.prototype.hasOwnProperty.call(payload, 'unseenNewModelCount')) {
    syncSelectModelsMenuDot(payload.unseenNewModelCount);
  }
  // The catalog's `source` is the Copilot readiness signal (provider-readiness.mjs).
  updateProviderReadinessInputs({ catalog: payload && typeof payload === 'object' ? payload : null });
  const select = document.getElementById('model-select');
  if (!select) return;
  const models = Array.isArray(payload?.models)
    ? payload.models.map((m) => String(m || '').trim()).filter(Boolean)
    : [];
  const currentModel = String(payload?.currentModel || models[0] || '').trim();
  const defaultModel = String(payload?.defaultModel || models[0] || '').trim();
  const modelMetadataByModel = payload?.modelMetadataByModel && typeof payload.modelMetadataByModel === 'object'
    ? payload.modelMetadataByModel
    : {};
  // Stored in catalog order so every consumer of modelCatalogState.models
  // (composer, provider rescope, auto fallback) walks the same sequence.
  const normalizedModelOptions = buildCatalogModelOptions(models.length ? models : [FALLBACK_MODEL], {
    autoValue: AUTO_MODEL_OPTION,
    metadataByModel: modelMetadataByModel,
  });
  const normalizedModels = normalizedModelOptions.map((option) => option.value);

  const nextState = {
    models: normalizedModels,
    currentModel: currentModel || normalizedModels[0] || FALLBACK_MODEL,
    defaultModel: defaultModel || normalizedModels[0] || FALLBACK_MODEL,
    reasoningByModel: payload?.reasoningByModel && typeof payload.reasoningByModel === 'object'
      ? Object.fromEntries(Object.entries(payload.reasoningByModel).map(([modelId, efforts]) => [
        String(modelId || '').trim().toLowerCase(),
        normalizeReasoningEffortList(efforts),
      ]))
      : {},
    reasoningByProvider: payload?.reasoningByProvider && typeof payload.reasoningByProvider === 'object'
      ? Object.fromEntries(Object.entries(payload.reasoningByProvider).map(([provider, entries]) => [
        String(provider || '').trim().toLowerCase(),
        entries && typeof entries === 'object'
          ? Object.fromEntries(Object.entries(entries).map(([modelId, efforts]) => [
              String(modelId || '').trim().toLowerCase(),
              normalizeReasoningEffortList(efforts),
            ]))
          : {},
      ]))
      : {},
    reasoningOffUnsupportedByProvider: payload?.reasoningOffUnsupportedByProvider && typeof payload.reasoningOffUnsupportedByProvider === 'object'
      ? Object.fromEntries(Object.entries(payload.reasoningOffUnsupportedByProvider).map(([provider, entries]) => [
        String(provider || '').trim().toLowerCase(),
        entries && typeof entries === 'object'
          ? Object.fromEntries(Object.entries(entries).map(([modelId, unsupported]) => [
              String(modelId || '').trim().toLowerCase(),
              unsupported === true,
            ]))
          : {},
      ]))
      : {},
    providersByModel: payload?.providersByModel && typeof payload.providersByModel === 'object'
      ? Object.fromEntries(Object.entries(payload.providersByModel).map(([modelId, providers]) => [
        String(modelId || '').trim().toLowerCase(),
        Array.isArray(providers)
          ? providers.map((provider) => String(provider || '').trim().toLowerCase()).filter(Boolean)
          : [],
      ]))
      : {},
    reasoningEfforts: normalizeReasoningEffortList(payload?.reasoningEfforts || []),
    modelMetadataByModel,
    claudeContextTiersByModel: payload?.claudeContextTiersByModel && typeof payload.claudeContextTiersByModel === 'object'
      ? Object.fromEntries(Object.entries(payload.claudeContextTiersByModel).map(([modelId, tiers]) => [
        String(modelId || '').trim().toLowerCase(),
        Array.isArray(tiers) ? tiers : [],
      ]))
      : {},
    claudeApiContextTiersByModel: payload?.claudeApiContextTiersByModel && typeof payload.claudeApiContextTiersByModel === 'object'
      ? Object.fromEntries(Object.entries(payload.claudeApiContextTiersByModel).map(([modelId, tiers]) => [
        String(modelId || '').trim().toLowerCase(),
        Array.isArray(tiers) ? tiers : [],
      ]))
      : {},
    stale: !!payload?.stale,
    metadataValid: payload?.metadataValid === true,
    reasoningMetadataValid: payload?.reasoningMetadataValid === true,
    warning: payload?.warning ? String(payload.warning) : null,
    error: payload?.error ? String(payload.error) : null,
    refreshedAt: payload?.refreshedAt || null,
  };
  const activeProviderType = activeComposerProviderType();
  const nextOptions = buildModelSelectorOptions(
    normalizedModels,
    nextState.providersByModel,
    activeProviderType,
    nextState.modelMetadataByModel,
  );
  const nextModels = nextOptions.map((option) => option.value);
  const currentOptions = Array.from(select.options)
    .filter((option) => option.dataset.runtimeModelLock !== '1')
    .map((option) => ({
      value: option.value,
      label: option.textContent,
    }));
  const optionsChanged = !modelSelectorOptionsEqual(currentOptions, nextOptions);
  if (optionsChanged && document.activeElement === select) {
    deferredModelCatalogPayload = payload;
    return;
  }
  deferredModelCatalogPayload = null;

  const nextHealthy = isModelMetadataHealthy(nextState);
  const currentlyHealthy = isModelMetadataHealthy(modelCatalogState);
  if (!nextHealthy && !currentlyHealthy && isModelMetadataHealthy(lastHealthyModelCatalogState)) {
    modelCatalogState = { ...lastHealthyModelCatalogState };
    clearModelMetadataHardFail();
    setModelBanner(`⚠️ ${t('app.model.refreshFailedRestored', 'Model metadata refresh failed; restored last known good catalog.')}`);
    syncModelMetadataBlocker();
    return;
  }
  if (!nextHealthy && currentlyHealthy) {
    setModelBanner(`⚠️ ${t('app.model.refreshFailedKept', 'Model metadata refresh failed; keeping last known good catalog.')}`);
    syncModelMetadataBlocker();
    return;
  }

  modelCatalogState = nextState;

  if (!nextHealthy) {
    applyModelMetadataHardFail(
      modelCatalogState.error
        ? t('app.model.metadataError', 'Model metadata error: {error}', { error: modelCatalogState.error })
        : (modelCatalogState.warning || t('app.model.metadataStale', 'Model metadata is stale or incomplete.')),
    );
  } else {
    lastHealthyModelCatalogState = modelCatalogState;
    clearModelMetadataHardFail();
  }

  const selectedBefore = select.value;
  if (optionsChanged) {
    select.innerHTML = '';
    for (const option of nextOptions) {
      const opt = document.createElement('option');
      opt.value = option.value;
      opt.textContent = option.label;
      select.appendChild(opt);
    }
  }
  select.dataset.providerScope = normalizeModelSelectorProviderType(activeProviderType);

  // A catalog refresh re-renders options and keeps the current selection valid;
  // it must not decide what is selected. The active conversation's preferences
  // are reapplied at the end, so a refresh cannot overwrite the user's pick.
  const keptSelection = nextModels.includes(selectedBefore) ? selectedBefore : '';
  const nextSelection = keptSelection
    || [
      localStorage.getItem(MODEL_STORAGE_KEY),
      modelCatalogState.currentModel,
      modelCatalogState.defaultModel,
    ].map((value) => String(value || '').trim()).find((value) => value && nextModels.includes(value))
    || nextModels[0];
  select.value = nextSelection;
  updateReasoningSelectorForModel(nextSelection, '');
  updateContextTierSelector(nextSelection);

  if (modelCatalogState.warning && isModelMetadataHealthy(modelCatalogState)) {
    setModelBanner(`⚠️ ${modelCatalogState.warning}`);
  } else if (modelCatalogState.stale && isModelMetadataHealthy(modelCatalogState)) {
    setModelBanner(`⚠️ ${t('app.model.cachedFromCli', 'Model list is cached from CLI; selection may be stale.')}`);
  } else if (isModelMetadataHealthy(modelCatalogState)) {
    setModelBanner('');
  }

  syncModelMetadataBlocker();
  syncAutoModelAvailability();
  // After syncAutoModelAvailability: it can rewrite select.value (auto
  // fallback, runtime-lock pin) and the placeholder must describe the final
  // selection, not the transient one.
  syncComposerPlaceholder();
  // The rebuilt catalog may now contain the conversation's preferred model for
  // the first time (provider models arrive after the initial catalog load).
  if (currentConvId) applyConversationPreferencesForConversation(currentConvId);
}

function selectedModelValue() {
  const select = document.getElementById('model-select');
  const value = String(select?.value || '').trim();
  if (value) return value;
  return modelCatalogState.currentModel || modelCatalogState.defaultModel || FALLBACK_MODEL;
}

function updateContextTierSelector(modelId) {
  const select = document.getElementById('context-tier-select');
  if (!select) return;
  if (isComposerImageModelId(modelId)) {
    // Size (with Custom…), Count, Format and Background (Qwen: Background and
    // Prompt rewriting, no Format): image-composer-ui.js, stored per chat.
    syncImageComposerControls(modelId, currentConvId);
    // Today's image spend near or at its provider's daily cap (Qwen's own for a Qwen chat): the chat's banner.
    syncOpenAIImageSpendBanner({ imageChat: isComposerImageChat(activeComposerProviderType(), modelId), provider: imageProviderFor(activeComposerProviderType()) });
    updateModelPricingDetails(modelId, 'default');
    return;
  }
  hideImageComposerControls();
  syncOpenAIImageSpendBanner({ imageChat: false });
  const tierOptions = buildContextTierOptions({
    modelId,
    providerType: activeComposerProviderType(),
    metadata: modelMetadataFor(modelId, modelCatalogState.modelMetadataByModel) || {},
    claudeTiers: activeComposerProviderType() === 'claude-api'
      ? modelCatalogState.claudeApiContextTiersByModel
      : modelCatalogState.claudeContextTiersByModel,
  });
  const current = select.value;
  select.innerHTML = '';
  for (const tier of tierOptions) {
    const option = document.createElement('option');
    option.value = tier.value;
    option.textContent = tier.label;
    select.appendChild(option);
  }
  select.value = resolveContextTierValue(tierOptions, current);
  select.title = t('common.label.contextWindow', 'Context window');
  updateModelPricingDetails(modelId, select.value);
}

function updateModelPricingDetails(modelId, tier) {
  const details = document.getElementById('model-pricing-details');
  const summary = document.getElementById('model-pricing-summary');
  const grid = document.getElementById('model-pricing-grid');
  if (!details || !summary || !grid) return;
  const metadata = modelCatalogState.modelMetadataByModel?.[modelId] || {};
  // The catalog's prices are Copilot credits; a cloud session is billed to the
  // Claude account and a Claude API, native OpenAI or Codex chat to its vendor
  // in dollars, so they would be the wrong numbers for them.
  const pricing = [CLAUDE_CLOUD_PROVIDER, 'claude-api', ...MODEL_BRIDGE_KINDS].includes(modelBridgeCatalogKind(activeComposerProviderType()))
    ? null
    : metadata?.pricing?.[tier === 'long_context' ? 'longContext' : 'default'];
  if (!pricing || typeof pricing !== 'object') {
    details.open = false;
    details.style.display = 'none';
    grid.replaceChildren();
    return;
  }
  const perMillion = (value) => {
    const price = Number(value);
    const batchSize = Number(pricing.batchSize) || 1000000;
    return Number.isFinite(price) ? (price * 1000000) / batchSize : null;
  };
  const input = perMillion(pricing.input);
  const longContext = tier === 'long_context';
  if (input === null) summary.textContent = longContext ? t('app.pricing.longContext', 'Long context pricing') : t('app.pricing.default', 'Default pricing');
  else summary.textContent = longContext
    ? t('app.pricing.longContextInput', 'Long context pricing · {credits} credits / 1M input', { credits: String(input) })
    : t('app.pricing.defaultInput', 'Default pricing · {credits} credits / 1M input', { credits: String(input) });
  grid.replaceChildren();
  for (const [label, value] of [[t('app.pricing.input', 'Input'), pricing.input], [t('app.pricing.output', 'Output'), pricing.output], [t('app.pricing.cacheRead', 'Cache read'), pricing.cacheRead], [t('app.pricing.cacheWrite', 'Cache write'), pricing.cacheWrite]]) {
    const credits = perMillion(value);
    if (credits === null) continue;
    const labelEl = document.createElement('span');
    labelEl.textContent = label;
    const valueEl = document.createElement('b');
    valueEl.textContent = String(credits);
    grid.append(labelEl, valueEl);
  }
  details.style.display = grid.childElementCount ? '' : 'none';
}

// Relay modes each provider backend actually honors. The local providers
// support the full set — Copilot/OpenAI via prompt-context
// injection, Claude via permissionMode + system-prompt appends, Cursor via
// native plan mode plus message-text nudges for ask/autopilot — but the
// composer builds its options from this table so a provider that loses (or
// gains) a mode only needs a change here. A Claude Cloud session runs in the
// cloud's own permission mode and ignores relay modes, so it has the one
// entry and its selector is hidden (body.claude-cloud-conversation).
const relayModeLabel = (mode) => ({
  agent: t('app.mode.agent', 'Agent'),
  ask: t('app.mode.ask', 'Ask'),
  plan: t('app.mode.plan', 'Plan'),
  autopilot: t('app.mode.autopilot', 'Autopilot'),
})[mode];
const RELAY_MODES_BY_PROVIDER = {
  github: ['agent', 'ask', 'plan', 'autopilot'],
  openai: ['agent', 'ask', 'plan', 'autopilot'],
  claude: ['agent', 'ask', 'plan', 'autopilot'],
  'claude-api': ['agent', 'ask', 'plan', 'autopilot'],
  cursor: ['agent', 'ask', 'plan', 'autopilot'],
  grok: ['agent', 'ask', 'plan', 'autopilot'],
  deepseek: ['agent', 'ask', 'plan', 'autopilot'],
  ...Object.fromEntries([...MODEL_BRIDGE_KINDS, 'openai-codex', 'codex-plan'].map((kind) => [kind, ['agent', 'ask', 'plan', 'autopilot']])), // the bridge's kinds run Claude Code; Codex maps all four (codex-approvals.mjs)
  'claude-cloud': ['agent'],
};

function relayModesForProvider(providerType = '') {
  const scope = normalizeModelSelectorProviderType(providerType);
  const modes = RELAY_MODES_BY_PROVIDER[scope];
  return Array.isArray(modes) && modes.length ? modes : RELAY_MODES_BY_PROVIDER.github;
}

// Same cache-and-rebuild idiom as the model select: dataset.providerScope
// remembers which provider the current options were built for.
function updateModeSelectorForProvider() {
  const select = document.getElementById('mode-select');
  if (!select || isSharedReaderMode()) return;
  const scope = normalizeModelSelectorProviderType(activeComposerProviderType());
  if (select.dataset.providerScope === scope) return;
  const modes = relayModesForProvider(scope);
  const selectedBefore = String(select.value || '').trim().toLowerCase();
  select.innerHTML = '';
  for (const mode of modes) {
    const option = document.createElement('option');
    option.value = mode;
    option.textContent = relayModeLabel(mode) || mode;
    select.appendChild(option);
  }
  select.dataset.providerScope = scope;
  select.value = modes.includes(selectedBefore)
    ? selectedBefore
    : (modes.includes(FALLBACK_MODE) ? FALLBACK_MODE : modes[0]);
  syncModeSelectPlanOnlyHint();
}

// A plan-only session's mode select says so; the owner may still
// pick any mode.
function syncModeSelectPlanOnlyHint() {
  const select = document.getElementById('mode-select');
  if (!select) return;
  const planOnly = conversations[String(currentConvId || '').trim()]?.planOnly === true;
  const hint = planOnlyModeHint(planOnly);
  select.title = hint.title;
  if (planOnly) select.dataset.planOnly = 'true';
  else delete select.dataset.planOnly;
  const planOption = Array.from(select.options).find((option) => option.value === 'plan');
  if (planOption) planOption.textContent = planOnly ? hint.planLabel : (relayModeLabel('plan') || hint.planLabel);
}

function modeOptions() {
  return Array.from(document.getElementById('mode-select')?.options || []).map((option) => option.value);
}

function modelOptions() {
  return Array.from(document.getElementById('model-select')?.options || []).map((option) => option.value);
}

async function persistCurrentConversationPreferences() {
  const convId = String(currentConvId || '').trim();
  if (!convId || suppressConversationPreferenceSync) return;
  const modeSelect = document.getElementById('mode-select');
  const modelSelect = document.getElementById('model-select');
  if (!modeSelect || !modelSelect) return;
  const mode = String(modeSelect.value || '').trim() || FALLBACK_MODE;
  const model = String(modelSelect.value || '').trim();
  // Steer or Queue: a mode across plan from the live turn's queues.
  syncComposerButtonState();
  // The raw value, not selectedReasoningEffortValue(): a model with no reasoning
  // options leaves the selector empty, and that helper's 'none' fallback would
  // record an effort the user never picked when they only changed the mode.
  const reasoningEffort = String(document.getElementById('reasoning-effort-select')?.value || '').trim().toLowerCase();
  // These keys hold the last explicit choice, so they are not rolled back when
  // the write below fails: the user did make the choice either way. A cloud
  // chat has no mode to choose, so its fixed "agent" is not such a choice.
  if (activeComposerProviderType() !== CLAUDE_CLOUD_PROVIDER) localStorage.setItem(MODE_STORAGE_KEY, mode);
  if (model) localStorage.setItem(MODEL_STORAGE_KEY, model);
  if (reasoningEffort) localStorage.setItem(REASONING_STORAGE_KEY, reasoningEffort);

  // For Claude conversations the 1M context tier is stored as the "[1m]"
  // variant of the preferred model, so it survives reopening the conversation.
  const contextTier = String(document.getElementById('context-tier-select')?.value || 'default').trim().toLowerCase();
  const preferredModelWithTier = model
    && contextTier === 'long_context'
    && (activeComposerProviderType() === 'claude' || activeComposerProviderType() === 'claude-api')
    && !CLAUDE_LONG_CONTEXT_PATTERN.test(model)
    ? `${model}[1m]`
    : model;

  // Record the choice locally before the round-trip: a catalog refresh landing
  // while the PATCH is in flight reapplies preferences, and it must see the new
  // selection rather than the one being replaced.
  const previousRecord = conversations[convId] || null;
  if (previousRecord) {
    conversations[convId] = {
      ...previousRecord,
      preferredRelayMode: mode,
      preferredModel: preferredModelWithTier || previousRecord.preferredModel || '',
      preferredReasoningEffort: reasoningEffort || previousRecord.preferredReasoningEffort || '',
    };
  }

  // Only the fields this changes count as picks: the others stay the transcript answer's.
  const picked = { preferredRelayMode: mode, preferredModel: preferredModelWithTier, preferredReasoningEffort: reasoningEffort };
  const writeVersion = notePreferencePicks(convId, Object.fromEntries(Object.entries(picked).filter(([field, value]) => value && value !== previousRecord?.[field])), previousRecord || {});
  const response = await updateConversationPreferences(convId, { clientId: CLIENT_ID, ...picked });
  // Refused, failed or timed out: its picks show the relay's value as last
  // known, and once no write is out the relay is asked what it holds.
  const { apply, ask } = settlePreferenceWrite(convId, writeVersion, response, picked, previousRecord || {});
  takeRelayPreferences(convId, apply);
  if (ask) await askRelayForPreferences(convId);
}

// The relay's own values, read back (the smallest read there is); only the newest read-back applies, a pick made meanwhile wins.
const askRelayForPreferences = async (convId) => takeRelayPreferences(convId, await readRelayPreferences(convId, () => loadConversation(convId, { limit: 1 })));

// A field the answer lacks keeps the page's value, an empty one (nothing stored) is taken; the pickers follow a change.
function takeRelayPreferences(convId, values) {
  const record = conversations[convId];
  const changes = relayPreferenceChanges(record, values);
  if (!changes) return;
  conversations[convId] = { ...record, ...changes };
  if (convId === String(currentConvId || '').trim()) applyConversationPreferencesForConversation(convId);
}

function applyConversationPreferences({
  preferredRelayMode = '',
  preferredModel = '',
  preferredReasoningEffort = '',
  preferredContextTier = 'default',
} = {}) {
  const modeSelect = document.getElementById('mode-select');
  const modelSelect = document.getElementById('model-select');
  if (!modeSelect || !modelSelect) return;
  // Options first, so the preference clamp below sees the provider's modes and
  // models. Clamping before the model rebuild let the previous conversation's
  // provider decide which models were "supported" for this one.
  updateModeSelectorForProvider();
  rebuildModelSelectorOptionsForProvider();
  const supportedModes = modeOptions();
  const supportedModels = modelOptions().length ? modelOptions() : modelCatalogState.models;
  const selection = resolveConversationComposerSelection({
    preferredRelayMode,
    preferredModel,
    selectedMode: modeSelect.value || localStorage.getItem(MODE_STORAGE_KEY) || FALLBACK_MODE,
    selectedModel: modelSelect.value || localStorage.getItem(MODEL_STORAGE_KEY) || FALLBACK_MODEL,
    supportedModes,
    supportedModels,
    fallbackMode: FALLBACK_MODE,
    fallbackModel: FALLBACK_MODEL,
  });
  // finally, because the flag also gates every composer change handler: leaking
  // it as true would silently stop the composer from persisting anything at all
  // until the page is reloaded.
  suppressConversationPreferenceSync = true;
  try {
    modeSelect.value = selection.mode;
    if (selection.model) modelSelect.value = selection.model;
    syncAutoModelAvailability();
    updateReasoningSelectorForModel(
      selection.model || modelSelect.value,
      String(preferredReasoningEffort || '').trim().toLowerCase(),
    );
    updateContextTierSelector(selection.model || modelSelect.value);
    syncComposerPlaceholder();
    const tierSelect = document.getElementById('context-tier-select');
    const desiredTier = String(preferredContextTier || 'default').trim().toLowerCase();
    if (tierSelect && Array.from(tierSelect.options).some((option) => option.value === desiredTier)) {
      tierSelect.value = desiredTier;
      updateModelPricingDetails(selection.model || modelSelect.value, tierSelect.value);
    }
  } finally {
    suppressConversationPreferenceSync = false;
  }
  syncModeSelectPlanOnlyHint();
  syncModelMetadataBlocker(document.getElementById('model-metadata-blocker-text')?.textContent); // Qwen Image needs no metadata.
  // Values set here fire no change event: the composer's label reads them.
  scheduleComposerSettingsSync();
  // Nothing is written to the shared "last used" storage here. Applying a
  // conversation's stored preferences is not a choice: it runs on every open,
  // on the ~1s live poll, on a catalog refresh and on another client's edit,
  // so persisting the clamp let one conversation's resolution become the
  // default for the next New Chat. Only persistCurrentConversationPreferences
  // (a user edit) and a successful bootstrap write those keys.
}

function applyConversationPreferencesForConversation(conversationId, payload = {}) {
  const convId = String(conversationId || currentConvId || '').trim();
  const conversation = convId ? conversations[convId] : null;
  // Unset preferences arrive as '', so each source has to fall through rather
  // than stop at an empty string the way `??` did.
  const preferredRelayMode = firstDefinedPreference(
    payload?.preferredRelayMode,
    conversation?.preferredRelayMode,
    localStorage.getItem(MODE_STORAGE_KEY),
  ) || FALLBACK_MODE;
  const preferredModel = firstDefinedPreference(
    payload?.preferredModel,
    conversation?.preferredModel,
    localStorage.getItem(MODEL_STORAGE_KEY),
  );
  // No localStorage fallback here on purpose: updateReasoningSelectorForModel
  // already consults the shared "last used" effort, but below the conversation's
  // own value. Feeding it in as `preferredEffort` would promote it above the
  // selector's current state and let one conversation's clamp leak into the next.
  const preferredReasoningEffort = firstDefinedPreference(
    payload?.preferredReasoningEffort,
    conversation?.preferredReasoningEffort,
  );
  const runtimeModel = firstDefinedPreference(
    payload?.runtimeModel,
    conversation?.runtimeProviderModel,
    conversation?.runtime_provider_model,
    conversation?.runtimeModel,
    conversation?.runtime_model,
  );
  // The runtime binding only stands in for an unstarted conversation that has
  // no stored preference. Preferring it over one would let every catalog
  // refresh revert a model the user changed before sending anything.
  const effectivePreferredModel = normalizePreferenceValue(
    preferredModel
    || (Number(conversation?.messageCount || 0) === 0 ? runtimeModel : ''),
  );
  // A stored "[1m]" id decomposes into the base model plus the 1M context tier.
  const isLongContextModel = CLAUDE_LONG_CONTEXT_PATTERN.test(effectivePreferredModel);
  applyConversationPreferences({
    preferredRelayMode,
    preferredModel: effectivePreferredModel.replace(CLAUDE_LONG_CONTEXT_PATTERN, ''),
    preferredReasoningEffort,
    preferredContextTier: isLongContextModel ? 'long_context' : 'default',
  });
}

function initModelSelector() {
  const select = document.getElementById('model-select');
  if (!select) return;
  if (!select.dataset.bound) {
    select.dataset.bound = '1';
    select.addEventListener('change', () => {
      if (suppressConversationPreferenceSync) return;
      if (currentConversationHasMessages() && select.value.toLowerCase() === AUTO_MODEL_OPTION) {
        syncAutoModelAvailability();
        // The revert rewrites select.value; keep the placeholder describing it.
        syncComposerPlaceholder();
        setModelBanner(`⚠️ ${t('app.model.autoNewOnlyNotice', 'Auto model selection is available only for a new conversation.')}`);
        return;
      }
      // Carry the current effort across the model change so switching models
      // does not quietly downgrade a deliberate "high" to the model's default.
      // The raw value, not selectedReasoningEffortValue(): its 'none' fallback
      // for an empty selector would overwrite a remembered effort.
      updateReasoningSelectorForModel(
        select.value,
        String(document.getElementById('reasoning-effort-select')?.value || '').trim().toLowerCase(),
        { persist: true },
      );
      updateContextTierSelector(select.value);
      syncComposerPlaceholder();
      syncSessionLockNote({ pinnedModel: currentRuntimeModelLock()?.model || '' });
      refreshComposerAttachmentWarning();
      void persistCurrentConversationPreferences().catch(() => {});
    });
    select.addEventListener('blur', () => {
      if (!deferredModelCatalogPayload) return;
      const payload = deferredModelCatalogPayload;
      deferredModelCatalogPayload = null;
      updateModelCatalogState(payload);
    });
  }

}

function initContextTierSelector() {
  const select = document.getElementById('context-tier-select');
  if (!select || select.dataset.bound === '1') return;
  select.dataset.bound = '1';
  select.addEventListener('change', () => {
    updateModelPricingDetails(selectedModelValue(), select.value);
    if (suppressConversationPreferenceSync) return;
    void persistCurrentConversationPreferences().catch(() => {});
  });
}

function initReasoningSelector() {
  const select = document.getElementById('reasoning-effort-select');
  if (!select || select.dataset.bound === '1') return;
  select.dataset.bound = '1';
  select.addEventListener('change', () => {
    if (suppressConversationPreferenceSync) return;
    void persistCurrentConversationPreferences().catch(() => {});
  });
}

function initModeSelector() {
  const select = document.getElementById('mode-select');
  if (!select) return;
  const saved = localStorage.getItem(MODE_STORAGE_KEY);
  const available = Array.from(select.options).map(o => o.value);
  if (saved && available.includes(saved)) {
    select.value = saved;
  } else if (!saved && available.includes(FALLBACK_MODE)) {
    select.value = FALLBACK_MODE;
  }
  if (select.dataset.bound === '1') return;
  select.dataset.bound = '1';
  select.addEventListener('change', () => {
    if (suppressConversationPreferenceSync) return;
    void persistCurrentConversationPreferences().catch(() => {});
  });
}

function refreshModelCatalog(force = false) {
  return loadModelCatalog().then((r) => {
    if (!r) {
      // A failed load leaves provider readiness unknown: no setup wall on a blip.
      updateProviderReadinessInputs({ catalog: null });
      if (isModelMetadataHealthy(modelCatalogState) || isModelMetadataHealthy(lastHealthyModelCatalogState)) {
        setModelBanner(`⚠️ ${t('app.model.refreshFailedUsingGood', 'Could not refresh model metadata; using last known good catalog.')}`);
        syncModelMetadataBlocker();
        return null;
      }
      applyModelMetadataHardFail(force
        ? t('app.model.liveRefreshFailed', 'Could not refresh live model metadata.')
        : t('app.model.loadFailed', 'Could not load model metadata.'));
      return null;
    }
    updateModelCatalogState(r);
    return r;
  });
}

function reportOpenAIModelDiscoveryFailure(payload) {
  for (const notice of modelDiscoveryFailureNotices(payload)) showTransientRelayNotice(notice, 8000);
}

async function retryModelMetadataRefresh() {
  if (modelMetadataRetryInFlight) return;
  modelMetadataRetryInFlight = true;
  syncModelMetadataBlocker(t('app.model.refreshing', 'Refreshing model metadata…'));
  try {
    let variantError = null;
    try {
      const refreshed = await refreshModelVariantCatalog();
      if (!refreshed) variantError = new Error('Model variant refresh returned empty'); // i18n-ignore: console only
      reportOpenAIModelDiscoveryFailure(refreshed);
    } catch (e) {
      variantError = e;
    }
    await refreshModelCatalog(true);
    if (variantError) console.warn('[retryModelMetadataRefresh] variant refresh issue:', variantError.message);
    if (modelCatalogState?.refreshedAt) console.log('[retryModelMetadataRefresh] refreshedAt:', modelCatalogState.refreshedAt);
    if (!isModelMetadataHealthy()) {
      throw new Error(t('app.model.stillUnavailable', 'Model metadata is still unavailable after refresh'));
    }
    showTransientRelayNotice(t('app.model.refreshed', 'Model metadata refreshed.'));
  } catch (error) {
    applyModelMetadataHardFail(error?.message || t('app.model.refreshFailed', 'Model metadata refresh failed.'));
  } finally {
    modelMetadataRetryInFlight = false;
    syncModelMetadataBlocker();
  }
}

function applyModelVariantCatalogState(payload) {
  const rawVariants = Array.isArray(payload?.variants)
    ? payload.variants.map((entry) => ({
      variantId: String(entry?.variantId || '').trim(),
      baseModelId: String(entry?.baseModelId || '').trim(),
      provider: String(entry?.provider || 'other').trim().toLowerCase() || 'other',
      label: String(entry?.label || '').trim(),
      releaseStatus: String(entry?.releaseStatus || '').trim().toLowerCase() || null,
      reasoningEffort: String(entry?.reasoningEffort || '').trim().toLowerCase() || null,
      selectable: entry?.selectable !== false,
      enabled: !!entry?.enabled,
      sortOrder: Number.isFinite(Number(entry?.sortOrder)) ? Math.max(0, Math.trunc(Number(entry.sortOrder))) : 0,
      contextLimitTokens: Number.isFinite(Number(entry?.contextLimitTokens)) && Number(entry.contextLimitTokens) > 0
        ? Number(entry.contextLimitTokens)
        : null,
      pricing: entry?.pricing && typeof entry.pricing === 'object' ? entry.pricing : null,
    })).filter((entry) => entry.variantId && entry.baseModelId)
    : [];
  const canonicalizeId = (value) => String(value || '').trim().toLowerCase();
  const dedupedVariantsMap = new Map();
  for (const entry of rawVariants) {
    const dedupeKey = canonicalizeId(entry.variantId);
    const existing = dedupedVariantsMap.get(dedupeKey);
    if (!existing) {
      dedupedVariantsMap.set(dedupeKey, {
        ...entry,
        variantId: dedupeKey,
        baseModelId: canonicalizeId(entry.baseModelId),
      });
      continue;
    }
    dedupedVariantsMap.set(dedupeKey, {
      ...existing,
      enabled: existing.enabled || entry.enabled,
      releaseStatus: (existing.releaseStatus === null || entry.releaseStatus === null)
        ? null
        : (existing.releaseStatus || entry.releaseStatus),
      sortOrder: Math.min(existing.sortOrder, entry.sortOrder),
      label: existing.label || entry.label,
      provider: existing.provider || entry.provider,
      contextLimitTokens: existing.contextLimitTokens ?? entry.contextLimitTokens,
      pricing: existing.pricing || entry.pricing,
    });
  }
  const variants = Array.from(dedupedVariantsMap.values());
  const requestedEnabledVariantIds = Array.isArray(payload?.enabledVariantIds)
    ? payload.enabledVariantIds.map((value) => canonicalizeId(value)).filter(Boolean)
    : variants.filter((entry) => entry.enabled).map((entry) => entry.variantId);
  const enabledVariantIds = new Set(requestedEnabledVariantIds.filter((value) => dedupedVariantsMap.has(value)));
  modelVariantCatalogState = {
    variants,
    enabledVariantIds: Array.from(enabledVariantIds),
    reasoningByModel: payload?.reasoningByModel && typeof payload.reasoningByModel === 'object'
      ? Object.fromEntries(Object.entries(payload.reasoningByModel).map(([modelId, efforts]) => [
        String(modelId || '').trim().toLowerCase(),
        normalizeReasoningEffortList(efforts),
      ]))
      : {},
    contextLimitsByModel: payload?.contextLimitsByModel && typeof payload.contextLimitsByModel === 'object'
      ? Object.fromEntries(Object.entries(payload.contextLimitsByModel).map(([modelId, tokens]) => [
        String(modelId || '').trim().toLowerCase(),
        Number(tokens),
      ]).filter(([modelId, tokens]) => modelId && Number.isFinite(tokens) && tokens > 0))
      : {},
    modelMetadataByModel: payload?.modelMetadataByModel && typeof payload.modelMetadataByModel === 'object'
      ? payload.modelMetadataByModel
      : {},
    source: String(payload?.source || '').trim() || null,
    refreshedAt: payload?.refreshedAt || null,
    warning: payload?.warning ? String(payload.warning) : null,
    error: payload?.error ? String(payload.error) : null,
    reasoningEfforts: Array.isArray(payload?.reasoningEfforts)
      ? payload.reasoningEfforts.map((value) => String(value || '').trim().toLowerCase()).filter(Boolean)
      : [],
    claudeModels: payload?.claudeModels && typeof payload.claudeModels === 'object'
      ? {
        availableModels: Array.isArray(payload.claudeModels.availableModels)
          ? payload.claudeModels.availableModels.map((value) => String(value || '').trim()).filter(Boolean)
          : [],
        enabledModels: Array.isArray(payload.claudeModels.enabledModels)
          ? payload.claudeModels.enabledModels.map((value) => String(value || '').trim()).filter(Boolean)
          : [],
        ...modelRefreshBlockFields(payload.claudeModels),
      }
      : null,
    cursorModels: payload?.cursorModels && typeof payload.cursorModels === 'object'
      ? {
        availableModels: Array.isArray(payload.cursorModels.availableModels)
          ? payload.cursorModels.availableModels.map((value) => String(value || '').trim()).filter(Boolean)
          : [],
        enabledModels: Array.isArray(payload.cursorModels.enabledModels)
          ? payload.cursorModels.enabledModels.map((value) => String(value || '').trim()).filter(Boolean)
          : [],
        ...modelRefreshBlockFields(payload.cursorModels),
      }
      : null,
    grokModels: payload?.grokModels && typeof payload.grokModels === 'object'
      ? {
        availableModels: Array.isArray(payload.grokModels.availableModels)
          ? payload.grokModels.availableModels.map((value) => String(value || '').trim()).filter(Boolean)
          : [],
        enabledModels: Array.isArray(payload.grokModels.enabledModels)
          ? payload.grokModels.enabledModels.map((value) => String(value || '').trim()).filter(Boolean)
          : [],
        ...modelRefreshBlockFields(payload.grokModels),
      }
      : null,
    deepseekModels: payload?.deepseekModels && typeof payload.deepseekModels === 'object'
      ? {
        availableModels: Array.isArray(payload.deepseekModels.availableModels)
          ? payload.deepseekModels.availableModels.map((value) => String(value || '').trim()).filter(Boolean)
          : [],
        enabledModels: Array.isArray(payload.deepseekModels.enabledModels)
          ? payload.deepseekModels.enabledModels.map((value) => String(value || '').trim()).filter(Boolean)
          : [],
        ...modelRefreshBlockFields(payload.deepseekModels),
      }
      : null,
    claudeApiModels: payload?.claudeApiModels && typeof payload.claudeApiModels === 'object'
      ? {
        availableModels: Array.isArray(payload.claudeApiModels.availableModels)
          ? payload.claudeApiModels.availableModels.map((value) => String(value || '').trim()).filter(Boolean)
          : [],
        enabledModels: Array.isArray(payload.claudeApiModels.enabledModels)
          ? payload.claudeApiModels.enabledModels.map((value) => String(value || '').trim()).filter(Boolean)
          : [],
        ...modelRefreshBlockFields(payload.claudeApiModels),
      }
      : null,
    // OpenAI BYOK's selection, like Cursor's; null from a relay without one
    // (the OpenAI tab then lists its models as managed in settings).
    openaiModels: payload?.openaiModels && typeof payload.openaiModels === 'object'
      ? {
        availableModels: Array.isArray(payload.openaiModels.availableModels)
          ? payload.openaiModels.availableModels.map((value) => String(value || '').trim()).filter(Boolean)
          : [],
        enabledModels: Array.isArray(payload.openaiModels.enabledModels)
          ? payload.openaiModels.enabledModels.map((value) => String(value || '').trim()).filter(Boolean)
          : [],
        ...modelRefreshBlockFields(payload.openaiModels),
      }
      : null,
    // The 0.9.49 providers' tabs; null while the provider is off.
    ...Object.fromEntries(NEW_PROVIDER_MODEL_TABS.map((entry) => [entry.block, normalizeNewProviderModelBlock(payload?.[entry.block])])),
    copilotModelState: normalizeCopilotModelState(payload?.copilotModelState),
  };
}

function buildReasoningEffortsByBaseModel(variants = [], reasoningByModel = {}) {
  const map = new Map();
  for (const entry of variants) {
    const baseModelId = String(entry.baseModelId || '').trim().toLowerCase();
    if (!baseModelId) continue;
    if (!map.has(baseModelId)) {
      map.set(baseModelId, {
        label: entry.label,
        efforts: new Set(),
      });
    }
    const effort = String(entry.reasoningEffort || '').trim().toLowerCase();
    if (effort) map.get(baseModelId).efforts.add(effort);
  }
  for (const [baseModelId, efforts] of Object.entries(reasoningByModel || {})) {
    const key = String(baseModelId || '').trim().toLowerCase();
    if (!key) continue;
    if (!map.has(key)) {
      map.set(key, { label: humanizeModelLabel(key), efforts: new Set() });
    }
    for (const effort of Array.isArray(efforts) ? efforts : []) {
      const normalized = String(effort || '').trim().toLowerCase();
      if (normalized) map.get(key).efforts.add(normalized);
    }
  }
  return map;
}

function renderReasoningEffortChipRow(efforts = []) {
  const list = Array.from(efforts).sort();
  if (!list.length) {
    return `<span class="model-reasoning-chip model-reasoning-chip-muted">${escHtml(t('app.selectModels.reasoningStandard', 'standard'))}</span>`;
  }
  return list.map((effort) => `<span class="model-reasoning-chip">${escHtml(effort)}</span>`).join('');
}

async function reconcileOpenModelVariantModal() {
  const modal = document.getElementById('summary-modal');
  if (!modal?.classList.contains('visible')) return;
  if (summaryModalState.kind !== 'select-models') return;
  const payload = await loadModelVariantCatalog();
  if (!payload) return;
  applyModelVariantCatalogState(payload);
  // Another device opening or saving Select Models emits models_updated too:
  // when nothing this modal shows changed, the ticks not saved yet stay as
  // they are; otherwise they are carried across the re-render.
  if (modelSelectionSignature(modelVariantCatalogState) === selectModelsRenderedSignature) return;
  const checkboxes = () => Array.from(document.querySelectorAll(
    '#summary-modal-body .model-variant-checkbox, #summary-modal-body .model-auto-enable-toggle',
  ));
  const unsavedTicks = collectUnsavedModelTicks(checkboxes());
  renderModelVariantCatalogBody();
  applyUnsavedModelTicks(checkboxes(), unsavedTicks);
}

// Shown now: the "New" tags and the menu dot are cleared on the relay (fire
// and forget). The open modal keeps its tags (selectModelsHeldUnseen).
function markSelectModelsSeen() {
  void markModelsSeen().then((result) => {
    if (result) syncSelectModelsMenuDot(Number(result.unseenNewModelCount) || 0);
  }).catch(() => {});
}

const NEW_PROVIDER_TAB_IDS = NEW_PROVIDER_MODEL_TABS.map((entry) => entry.tab);

function renderModelVariantCatalogBody() {
  const providersByModel = modelCatalogState.providersByModel || {};
  const openaiCatalog = modelVariantCatalogState.openaiModels;
  const variantBelongsToTab = (entry, tab) => {
    const activeTab = String(tab || 'copilot').trim().toLowerCase();
    const baseModelId = String(entry?.baseModelId || '').trim().toLowerCase();
    const entryProvider = String(entry?.provider || '').trim().toLowerCase();
    const providers = modelProvidersForId(baseModelId, providersByModel);
    // With its own selection, the OpenAI tab lists exactly its own rows; a
    // Copilot row of the same model stays on the Copilot tab.
    const hasOpenAIByok = !openaiCatalog && providers.includes('openai-byok');
    // Each tab lists only rows sourced from that runtime: the Claude SDK tab
    // shows Claude-SDK rows exclusively, the Cursor SDK tab Cursor rows, the
    // Grok tab Grok rows, and Copilot never shows rows that a different runtime
    // contributed (there is no cross-runtime switching).
    // Claude Cloud has no rows of its own to select: its picker is fed by the
    // Claude Cloud settings tab, so a row tagged for it belongs to no tab.
    if (entryProvider === CLAUDE_CLOUD_PROVIDER) return false;
    if (activeTab === 'anthropic') {
      return entryProvider === 'claude';
    }
    if (entryProvider === 'claude') return false;
    // Claude API lists the same Claude ids as the Claude SDK tab, its own rows.
    if (activeTab === 'claude-api') {
      return entryProvider === 'claude-api';
    }
    if (entryProvider === 'claude-api') return false;
    if (activeTab === 'cursor') {
      return entryProvider === 'cursor';
    }
    if (entryProvider === 'cursor') return false;
    if (activeTab === 'grok') {
      return entryProvider === 'grok';
    }
    if (entryProvider === 'grok') return false;
    if (activeTab === 'deepseek') {
      return entryProvider === 'deepseek';
    }
    if (entryProvider === 'deepseek') return false;
    // Gemini (Google AI plan), Gemini API, OpenAI API and Codex: each tab its own rows.
    if (NEW_PROVIDER_TAB_IDS.includes(activeTab) || NEW_PROVIDER_TAB_IDS.includes(entryProvider)) return entryProvider === activeTab;
    if (isModelBridgeKind(entryProvider)) return false; // The bridge kinds' rows: their own sections, no Models tab.
    if (activeTab === 'openai') {
      return hasOpenAIByok || entryProvider === 'openai-byok';
    }
    // Copilot tab: only models the Copilot CLI itself serves.
    if (entryProvider === 'openai-byok') return false;
    if (hasOpenAIByok) {
      return providers.some((provider) => (
        provider !== 'openai-byok'
        && provider !== 'claude'
        && provider !== 'cursor'
        && provider !== 'grok'
        && provider !== 'deepseek'
        && provider !== 'claude-api'
        && !isModelBridgeKind(provider)
        && provider !== 'openai-codex' && provider !== 'codex-plan'
        && provider !== CLAUDE_CLOUD_PROVIDER
      ));
    }
    return true;
  };
  const grouped = new Map();
  for (const entry of modelVariantCatalogState.variants) {
    const providerKey = String(entry.provider || 'other').trim().toLowerCase() || 'other';
    if (!grouped.has(providerKey)) grouped.set(providerKey, []);
    grouped.get(providerKey).push(entry);
  }
  const openAIBaseModelsAlreadyListed = new Set(
    modelVariantCatalogState.variants
      .filter((entry) => variantBelongsToTab(entry, 'openai'))
      .map((entry) => String(entry.baseModelId || '').trim().toLowerCase())
      .filter(Boolean),
  );
  // A relay without an OpenAI selection: its models are listed, managed in settings.
  for (const [modelId, providers] of Object.entries(openaiCatalog ? {} : (modelCatalogState.providersByModel || {}))) {
    const baseModelId = String(modelId || '').trim().toLowerCase();
    if (!baseModelId) continue;
    const providerList = Array.isArray(providers) ? providers : [];
    if (!providerList.includes('openai-byok')) continue;
    if (openAIBaseModelsAlreadyListed.has(baseModelId)) continue;
    const providerRows = grouped.get('openai-byok') || [];
    providerRows.push({
      variantId: `${baseModelId}--provider-openai-byok`,
      baseModelId,
      provider: 'openai-byok',
      label: humanizeModelLabel(baseModelId),
      releaseStatus: null,
      reasoningEffort: null,
      selectable: false,
      enabled: false,
      sortOrder: Number.MAX_SAFE_INTEGER,
    });
    grouped.set('openai-byok', providerRows);
    openAIBaseModelsAlreadyListed.add(baseModelId);
  }
  if (openaiCatalog?.availableModels?.length) {
    grouped.set('openai-byok', buildOpenAIModelRows(openaiCatalog, humanizeModelLabel));
  }
  const claudeCatalog = modelVariantCatalogState.claudeModels;
  if (claudeCatalog?.availableModels?.length) grouped.set('claude', buildSelectionModelRows('claude', 'claudeModelId', claudeCatalog, humanizeModelLabel));
  const cursorCatalog = modelVariantCatalogState.cursorModels;
  if (cursorCatalog?.availableModels?.length) grouped.set('cursor', buildSelectionModelRows('cursor', 'cursorModelId', cursorCatalog, humanizeModelLabel));
  const grokCatalog = modelVariantCatalogState.grokModels;
  if (grokCatalog?.availableModels?.length) grouped.set('grok', buildSelectionModelRows('grok', 'grokModelId', grokCatalog, humanizeModelLabel));
  const deepseekCatalog = modelVariantCatalogState.deepseekModels;
  if (deepseekCatalog?.availableModels?.length) grouped.set('deepseek', buildSelectionModelRows('deepseek', 'deepseekModelId', deepseekCatalog, humanizeModelLabel));
  const claudeApiCatalog = modelVariantCatalogState.claudeApiModels;
  if (claudeApiCatalog?.availableModels?.length) {
    // Named by model; two snapshots that would read the same keep their ids.
    const claudeApiLabels = distinctModelLabels(claudeApiCatalog.availableModels);
    grouped.set('claude-api', buildSelectionModelRows('claude-api', 'claudeApiModelId', claudeApiCatalog, (id) => claudeApiLabels.get(id) || id));
  }
  for (const entry of NEW_PROVIDER_MODEL_TABS) {
    const block = modelVariantCatalogState[entry.block];
    if (block?.availableModels?.length) grouped.set(entry.tab, buildNewProviderModelRows(entry, block));
  }
  const selected = new Set(modelVariantCatalogState.enabledVariantIds);
  const selectedOrder = new Map(
    modelVariantCatalogState.enabledVariantIds.map((variantId, index) => [variantId, index]),
  );
  const providerSortMeta = (providerKey) => {
    const rows = grouped.get(providerKey) || [];
    const selectedPositions = rows
      .filter((row) => selected.has(row.variantId))
      .map((row) => selectedOrder.get(row.variantId))
      .filter((value) => Number.isFinite(value));
    const hasSelected = selectedPositions.length > 0;
    const firstSelectedPos = hasSelected ? Math.min(...selectedPositions) : Number.POSITIVE_INFINITY;
    return { hasSelected, firstSelectedPos };
  };
  const providerOrder = Array.from(grouped.keys()).sort((a, b) => {
    const aMeta = providerSortMeta(a);
    const bMeta = providerSortMeta(b);
    if (aMeta.hasSelected !== bMeta.hasSelected) return aMeta.hasSelected ? -1 : 1;
    if (aMeta.firstSelectedPos !== bMeta.firstSelectedPos) return aMeta.firstSelectedPos - bMeta.firstSelectedPos;
    const aLabel = PROVIDER_LABELS[a] || a;
    const bLabel = PROVIDER_LABELS[b] || b;
    return aLabel.localeCompare(bLabel);
  });
  const refreshedLabel = modelVariantCatalogState.refreshedAt
    // RC3's toLocaleString(): the full numeric date and time, seconds included.
    // fmtDate gives '' for a date it cannot read; RC3 showed 'Invalid Date' there.
    ? (fmtDate(modelVariantCatalogState.refreshedAt, { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
      || t('app.selectModels.invalidDate', 'Invalid Date'))
    : t('app.selectModels.never', 'Never');
  const providerBelongsToTab = (providerKey, tab) => (
    (grouped.get(String(providerKey || '').trim().toLowerCase()) || [])
      .some((entry) => variantBelongsToTab(entry, tab))
  );
  const hasOpenAITab = providerOrder.some((providerKey) => providerBelongsToTab(providerKey, 'openai'));
  const hasCopilotTab = providerOrder.some((providerKey) => providerBelongsToTab(providerKey, 'copilot'));
  const hasAnthropicTab = providerOrder.some((providerKey) => providerBelongsToTab(providerKey, 'anthropic'));
  const hasCursorTab = providerOrder.some((providerKey) => providerBelongsToTab(providerKey, 'cursor'));
  const hasGrokTab = providerOrder.some((providerKey) => providerBelongsToTab(providerKey, 'grok'));
  const hasDeepSeekTab = providerOrder.some((providerKey) => providerBelongsToTab(providerKey, 'deepseek'));
  const hasClaudeApiTab = providerOrder.some((providerKey) => providerBelongsToTab(providerKey, 'claude-api'));
  const tabHas = {
    copilot: hasCopilotTab, openai: hasOpenAITab, anthropic: hasAnthropicTab, 'claude-api': hasClaudeApiTab, cursor: hasCursorTab, grok: hasGrokTab, deepseek: hasDeepSeekTab,
    ...Object.fromEntries(NEW_PROVIDER_MODEL_TABS.map((entry) => [entry.tab, providerOrder.some((providerKey) => providerBelongsToTab(providerKey, entry.tab))])),
  };
  // A tab with no models falls back to Copilot's, else to the first one with models in strip order.
  if (!tabHas[modelVariantCatalogProviderTab]) modelVariantCatalogProviderTab = 'copilot';
  if (modelVariantCatalogProviderTab === 'copilot' && !hasCopilotTab) modelVariantCatalogProviderTab = modelProviderTabs().find(({ tab }) => tabHas[tab])?.tab || 'copilot';
  const visibleProviderOrder = providerOrder.filter((providerKey) => providerBelongsToTab(providerKey, modelVariantCatalogProviderTab));
  selectModelsHeldUnseen = mergeUnseenByTab(selectModelsHeldUnseen, modelVariantCatalogState);
  const tabUnseenIds = selectModelsHeldUnseen.get(modelVariantCatalogProviderTab) || new Set();
  const tabAutoEnableNew = modelTabAutoEnableNew(modelVariantCatalogState, modelVariantCatalogProviderTab);
  // A relay from before the switch sends none: no row then.
  const autoEnableRowHtml = visibleProviderOrder.length && tabAutoEnableNew !== null
    ? renderModelAutoEnableRowHtml(modelVariantCatalogProviderTab, tabAutoEnableNew)
    : '';
  const fallbackWarningHtml = renderModelFallbackWarningHtml(
    modelTabFellBack(modelVariantCatalogState, modelVariantCatalogProviderTab),
  );
  const providerTabButtons = `
    <div class="summary-tab-strip" style="display:flex;flex-wrap:wrap;gap:calc(4px * var(--ui-scale)) calc(5px * var(--ui-scale));align-items:center;">
      ${renderModelProviderTabsHtml(tabHas, modelVariantCatalogProviderTab)}
    </div>
  `;
  const warnings = [
    modelVariantCatalogState.warning ? `⚠️ ${escHtml(modelVariantCatalogState.warning)}` : '',
    modelVariantCatalogState.error ? `⚠️ ${escHtml(modelVariantCatalogState.error)}` : '',
  ].filter(Boolean);
  const reasoningByBaseModel = buildReasoningEffortsByBaseModel(
    modelVariantCatalogState.variants,
    modelVariantCatalogState.reasoningByModel,
  );
  const groupsHtml = visibleProviderOrder.map((providerKey) => {
    const providerLabel = PROVIDER_LABELS[providerKey] || providerKey;
    const rows = (grouped.get(providerKey) || [])
      .filter((entry) => variantBelongsToTab(entry, modelVariantCatalogProviderTab));
    rows.sort((a, b) => {
      const aSelected = selected.has(a.variantId);
      const bSelected = selected.has(b.variantId);
      if (aSelected !== bSelected) return aSelected ? -1 : 1;

      const aSelectedPos = selectedOrder.has(a.variantId)
        ? selectedOrder.get(a.variantId)
        : Number.POSITIVE_INFINITY;
      const bSelectedPos = selectedOrder.has(b.variantId)
        ? selectedOrder.get(b.variantId)
        : Number.POSITIVE_INFINITY;
      if (aSelectedPos !== bSelectedPos) return aSelectedPos - bSelectedPos;

      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      return a.variantId.localeCompare(b.variantId);
    });
    const byBaseModel = new Map();
    for (const row of rows) {
      const baseModelId = String(row.baseModelId || '').trim().toLowerCase();
      if (!byBaseModel.has(baseModelId)) byBaseModel.set(baseModelId, []);
      byBaseModel.get(baseModelId).push(row);
    }
    const baseModelBlocks = Array.from(byBaseModel.entries()).map(([baseModelId, variantRows]) => {
      const providerEfforts = reasoningOptionsForProviderModel(providerKey, baseModelId);
      const fallbackMeta = reasoningByBaseModel.get(baseModelId) || { label: humanizeModelLabel(baseModelId), efforts: new Set() };
      const meta = providerEfforts.length
        ? { ...fallbackMeta, efforts: new Set(providerEfforts) }
        : fallbackMeta;
      const label = meta.label || humanizeModelLabel(baseModelId) || baseModelId;
      const windowSuffix = contextWindowSuffix(
        baseModelId,
        modelVariantCatalogState.modelMetadataByModel || modelCatalogState.modelMetadataByModel,
      );
      const windowChip = windowSuffix
        ? `<span class="model-reasoning-chip model-reasoning-chip-muted">${escHtml(windowSuffix.replace(/^ · /, ''))}</span>`
        : '';
      const variantRowsHtml = variantRows.map((row) => {
        const selectable = row.selectable !== false;
        const effortChip = row.reasoningEffort
          ? ` <span class="model-reasoning-chip">${escHtml(row.reasoningEffort)}</span>`
          : '';
        const unavailable = row.releaseStatus === 'unavailable';
        const statusChip = unavailable
          ? ` <span class="model-reasoning-chip model-reasoning-chip-warn">${escHtml(t('app.selectModels.unavailable', 'unavailable'))}</span>`
          : '';
        const fixedChip = !selectable ? ` <span class="model-reasoning-chip">${escHtml(t('app.selectModels.managedInSettings', 'managed in settings'))}</span>` : '';
        const newChip = isUnseenModelRow(row, tabUnseenIds) ? renderNewModelChipHtml() : '';
        const namedModelId = row.claudeApiModelId || NEW_PROVIDER_MODEL_TABS.map((entry) => row[entry.field]).find(Boolean) || '';
        return `
          <label class="model-variant-row">
            ${renderModelVariantCheckboxHtml(row, selected)}
            <span class="model-variant-row-copy">
              <span class="model-variant-row-title"${namedModelId ? ` title="${escHtml(namedModelId)}"` : ''}>${escHtml(namedModelId ? row.label : row.variantId)}${effortChip}${statusChip}${fixedChip}${newChip}</span>
            </span>
          </label>
        `;
      }).join('');
      return `
        <div class="model-base-group">
          <div class="model-base-header">
            <div class="model-base-title">${escHtml(label)}${windowChip ? ` ${windowChip}` : ''}</div>
            <div class="model-base-reasoning">
              <span class="model-base-reasoning-label">${escHtml(t('app.selectModels.reasoning', 'Reasoning'))}</span>
              ${renderReasoningEffortChipRow(meta.efforts)}
            </div>
            <code class="model-base-id">${escHtml(baseModelId)}</code>
          </div>
          <div class="model-variant-list">${variantRowsHtml}</div>
        </div>
      `;
    }).join('');
    return `
      <section class="model-provider-group">
        <div class="model-provider-title">${escHtml(providerLabel)}</div>
        ${baseModelBlocks || `<div class="model-provider-empty">${escHtml(t('app.selectModels.noModels', 'No models'))}</div>`}
      </section>
    `;
  }).join('');
  const bodyHtml = `
    <div style="display:flex;flex-direction:column;gap:calc(5px * var(--ui-scale))">
      ${providerTabButtons}
      ${autoEnableRowHtml}
      ${fallbackWarningHtml}
      <div style="font-size:0.8rem;color:var(--muted)">
        ${escHtml(t('app.selectModels.savedGlobally', 'Saved globally for this relay. Refreshed:'))} <strong>${escHtml(refreshedLabel)}</strong>
      </div>
      <div style="font-size:0.78rem;color:var(--muted)">
        ${escHtml(t('app.selectModels.unavailableKept', 'Variants marked unavailable are preserved from earlier selections so updates do not reset your models.'))}
      </div>
      <div style="font-size:0.78rem;color:var(--muted)">
        ${escHtml(t('app.selectModels.effortsShown', 'Each model shows all supported reasoning efforts above its selectable variants.'))}
      </div>
      ${warnings.map((line) => `<div style="font-size:0.78rem;color:var(--warn,#f7c873)">${line}</div>`).join('')}
      <div style="display:grid;gap:calc(5px * var(--ui-scale))">${groupsHtml || `<div style="color:var(--muted)">${escHtml(t('app.selectModels.noneDiscovered', 'No models discovered yet. Click Refresh.'))}</div>`}</div>
    </div>
  `;
  selectModelsRenderedSignature = modelSelectionSignature(modelVariantCatalogState);
  renderSummaryModalContent({
    title: `🤗 ${t('app.selectModels.title', 'Select Models')}`,
    subtitle: t('app.selectModels.subtitle', "Choose model variants shown under Model in the composer's ⚙ settings"),
    bodyHtml,
    refresh: async () => {
      const refreshed = await refreshModelVariantCatalog();
      if (!refreshed) throw new Error(t('app.selectModels.refreshFailed', 'Failed to refresh model variants'));
      reportOpenAIModelDiscoveryFailure(refreshed);
      applyModelVariantCatalogState(refreshed);
      // The render holds the refresh's unseen ids with the tags already
      // shown; the models it found are seen now too, as on open.
      renderModelVariantCatalogBody();
      markSelectModelsSeen();
      await refreshModelCatalog(true);
    },
    kind: 'select-models',
  });
  const headerActions = document.querySelector('#summary-modal .summary-header-actions');
  const refreshBtn = document.getElementById('summary-modal-refresh');
  if (headerActions && refreshBtn && !document.getElementById('summary-modal-save-models')) {
    const saveBtn = document.createElement('button');
    saveBtn.id = 'summary-modal-save-models';
    saveBtn.className = 'summary-btn';
    saveBtn.type = 'button';
    saveBtn.textContent = `💾 ${t('app.selectModels.save', 'Save enabled models')}`;
    saveBtn.onclick = () => saveSelectedModelsFromModal();
    headerActions.insertBefore(saveBtn, refreshBtn);
  }
  for (const button of Array.from(document.querySelectorAll('[data-model-provider-tab]'))) {
    button.onclick = () => {
      const nextTab = String(button.dataset.modelProviderTab || '').trim().toLowerCase();
      if (!nextTab || nextTab === modelVariantCatalogProviderTab) return;
      modelVariantCatalogProviderTab = nextTab;
      renderModelVariantCatalogBody();
    };
  }
}

async function openSelectModelsModal(tab = 'copilot') {
  modelVariantCatalogProviderTab = String(tab || '').trim().toLowerCase() || 'copilot';
  selectModelsHeldUnseen = new Map();
  openSummaryModal({
    title: `🤗 ${t('app.selectModels.title', 'Select Models')}`,
    subtitle: t('app.summary.loading', 'Loading…'),
    bodyHtml: `<div class="summary-loading">${escHtml(t('app.selectModels.loading', 'Loading saved model variants…'))}</div>`,
    kind: 'select-models',
  });
  setSummaryModalLoading(true);
  try {
    const payload = await loadModelVariantCatalog();
    if (!payload) throw new Error(t('app.selectModels.loadFailed', 'Failed to load model variants'));
    applyModelVariantCatalogState(payload);
    renderModelVariantCatalogBody();
    // This modal keeps its tags until it is opened again.
    markSelectModelsSeen();
  } catch (error) {
    renderSummaryModalContent({
      title: `🤗 ${t('app.selectModels.title', 'Select Models')}`,
      subtitle: t('app.summary.unableToLoad', 'Unable to load'),
      bodyHtml: `<div class="summary-error">${escHtml(t('app.selectModels.loadFailedReason', 'Failed to load model variants: {error}', { error: error?.message || t('app.summary.unknownError', 'Unknown error') }))}</div>`,
      kind: 'select-models',
    });
  } finally {
    setSummaryModalLoading(false);
  }
}

async function saveSelectedModelsFromModal() {
  const body = document.getElementById('summary-modal-body');
  if (!body) return;
  // Each provider's rendered rows: `enabled` the ticked model ids, `shown`
  // every rendered one. Read from the DOM,
  // never the catalog state: a models_updated may already hold a model this
  // render does not show, and the relay changes only the shown ids.
  const providerSelection = (attribute) => {
    const inputs = Array.from(body.querySelectorAll(`.model-variant-checkbox[${attribute}]`));
    return { inputs, ...modelCheckboxSelection(inputs, attribute) };
  };
  const claudeSelection = providerSelection('data-claude-model');
  const cursorSelection = providerSelection('data-cursor-model');
  const grokSelection = providerSelection('data-grok-model');
  const deepseekSelection = providerSelection('data-deepseek-model');
  const claudeApiSelection = providerSelection('data-claude-api-model');
  const openaiSelection = providerSelection('data-openai-model');
  const newProviderSelections = NEW_PROVIDER_MODEL_TABS.map((entry) => ({ ...entry, ...providerSelection(entry.attribute) }));
  // The rendered tab's "Turn new models on automatically"; undefined for
  // every other tab, whose switch the save leaves alone.
  const autoEnableToggle = body.querySelector('.model-auto-enable-toggle[data-auto-enable-tab]');
  const autoEnableNewFor = (tab) => (
    autoEnableToggle && autoEnableToggle.getAttribute('data-auto-enable-tab') === tab
      ? autoEnableToggle.checked === true
      : undefined
  );
  // Only the active provider tab's rows are in the DOM, but the PATCH
  // replaces the WHOLE enabled set — so the save must only change rows the
  // user could actually see. Off-screen variants keep their stored state,
  // otherwise saving from e.g. the OpenAI tab silently disables every
  // Copilot-only vendor group (Anthropic, Google, …).
  const renderedVariantCheckboxes = Array.from(body.querySelectorAll(`.model-variant-checkbox[data-selectable="1"]:not([data-claude-model]):not([data-cursor-model]):not([data-grok-model]):not([data-deepseek-model]):not([data-claude-api-model]):not([data-openai-model])${NEW_PROVIDER_MODEL_TABS.map((entry) => `:not([${entry.attribute}])`).join('')}`));
  const {
    enabled: checkedVariantIds,
    shown: shownVariantIds,
  } = modelCheckboxSelection(renderedVariantCheckboxes, 'data-variant-id');
  const renderedVariantIds = new Set(shownVariantIds);
  const checkedVariantSet = new Set(checkedVariantIds);
  const selectedVariantIds = (modelVariantCatalogState.enabledVariantIds || [])
    .filter((variantId) => !renderedVariantIds.has(variantId) || checkedVariantSet.has(variantId));
  for (const variantId of checkedVariantIds) {
    if (!selectedVariantIds.includes(variantId)) selectedVariantIds.push(variantId);
  }
  const hasVariantRows = renderedVariantCheckboxes.length > 0;
  if (hasVariantRows && !selectedVariantIds.length) {
    alert(t('app.selectModels.pickVariant', 'Select at least one model variant.'));
    return;
  }
  // None ticked would read as "all on" for these providers.
  if (newProviderSelections.some((selection) => selection.inputs.length && !selection.enabled.length)) {
    alert(t('app.selectModels.pickModel', 'Select at least one model.'));
    return;
  }
  setSummaryModalLoading(true);
  try {
    const copilotAutoEnableNew = autoEnableNewFor('copilot');
    if (hasVariantRows || copilotAutoEnableNew !== undefined) {
      // Without rows to save, only the switch: a null list keeps the selection.
      const saved = await saveEnabledModelVariants(hasVariantRows ? selectedVariantIds : null, {
        autoEnableNew: copilotAutoEnableNew,
        shownVariantIds: hasVariantRows ? shownVariantIds : undefined,
      });
      if (!saved) throw new Error(t('app.selectModels.saveFailed', 'Failed to save model selection'));
      applyModelVariantCatalogState(saved);
    }
    // A provider tab with its own settings route, saved only when its rows were shown.
    const saveTabModels = async (selection, save, apply, failed) => {
      if (!selection.inputs.length) return;
      const saved = await save();
      if (!saved) throw new Error(failed());
      apply(saved);
    };
    await saveTabModels(claudeSelection, () => updateClaudeSettings({
      enabledModels: claudeSelection.enabled, shownModels: claudeSelection.shown, autoEnableNew: autoEnableNewFor('anthropic'),
    }), applyClaudeSettingsState, () => t('app.selectModels.saveFailedClaude', 'Failed to save Claude model selection'));
    await saveTabModels(cursorSelection, () => updateCursorSettings({
      enabledModels: cursorSelection.enabled, shownModels: cursorSelection.shown, autoEnableNew: autoEnableNewFor('cursor'),
    }), applyCursorSettingsState, () => t('app.selectModels.saveFailedCursor', 'Failed to save Cursor model selection'));
    await saveTabModels(grokSelection, () => updateGrokSettings({
      enabledModels: grokSelection.enabled, shownModels: grokSelection.shown, autoEnableNew: autoEnableNewFor('grok'),
    }), applyGrokSettingsState, () => t('app.selectModels.saveFailedGrok', 'Failed to save Grok model selection'));
    await saveTabModels(deepseekSelection, () => updateDeepSeekSettings({
      enabledModels: deepseekSelection.enabled, shownModels: deepseekSelection.shown, autoEnableNew: autoEnableNewFor('deepseek'),
    }), applyDeepSeekSettingsState, () => t('app.selectModels.saveFailedDeepSeek', 'Failed to save DeepSeek model selection'));
    await saveTabModels(claudeApiSelection, () => updateClaudeApiSettings({
      enabledModels: claudeApiSelection.enabled, shownModels: claudeApiSelection.shown, autoEnableNew: autoEnableNewFor('claude-api'),
    }), applyClaudeApiSettingsState, () => t('app.selectModels.saveFailedClaudeApi', 'Failed to save Claude API model selection'));
    await saveTabModels(openaiSelection, () => updateOpenAISettings({
      enabledModels: openaiSelection.enabled, shownModels: openaiSelection.shown, autoEnableNew: autoEnableNewFor('openai'),
    }), applyOpenAISettingsState, () => t('app.selectModels.saveFailedOpenAI', 'Failed to save OpenAI model selection'));
    // The 0.9.49 providers: each through its own settings route. Every row is
    // rendered, so the ticked ids are the whole list.
    const saveNewProviderModels = {
      'gemini-plan': (ids) => updateGeminiPlanSettings({ enabledModels: ids }),
      gemini: (ids) => updateGeminiApiSettings({ enabledModels: ids }),
      'openai-api': (ids) => updateOpenAIApiSettings({ enabledModels: ids }),
      'openai-codex': (ids) => updateOpenAICodexEnabledModels(ids), 'codex-plan': (ids) => updateCodexPlanSettings({ enabledModels: ids }),
    };
    for (const selection of newProviderSelections) {
      if (!selection.inputs.length) continue;
      const saved = await saveNewProviderModels[selection.tab](selection.enabled);
      if (!saved) throw new Error(t('app.selectModels.saveFailedProvider', 'Failed to save {provider} model selection', { provider: modelTabLabel(selection.tab) }));
    }
    if ([claudeSelection, cursorSelection, grokSelection, deepseekSelection, claudeApiSelection, openaiSelection, ...newProviderSelections]
      .some((selection) => selection.inputs.length)) {
      const refreshedCatalog = await loadModelVariantCatalog();
      if (refreshedCatalog) applyModelVariantCatalogState(refreshedCatalog);
    }
    renderModelVariantCatalogBody();
    await refreshModelCatalog(true);
    showTransientRelayNotice(t('app.selectModels.saved', 'Saved model selection.'));
  } catch (error) {
    alert(error?.message || t('app.selectModels.saveFailed', 'Failed to save model selection'));
  } finally {
    setSummaryModalLoading(false);
  }
}

// Which usage tab is showing. Null means "follow the session's provider"; a
// click pins a provider so the modal's Refresh re-renders onto the same tab
// instead of snapping back. Reset on every fresh open of the modal.
let usageTabProviderOverride = null;
// The Claude account line of the cards: read with each relay call, never kept.
let usageAccount = null;
const usageModalBody = () => (summaryModalState.kind === 'usage' ? document.getElementById('summary-modal-body') : null);
const openUsageProvider = () => usageModalBody()?.querySelector('[data-usage-tab].active')?.dataset.usageTab
  || usageTabProviderOverride
  || normalizeUsageProvider(activeComposerProviderType());
// The kept report and its live reads (plan-usage-cache.mjs).
const usageFlow = createUsageFlow({
  storage: pageLocalStorage,
  basePath: resolveAuthCookiePath(),
  // Usage is the point of the modal; the account line is a garnish, so the two
  // are settled independently and a failing auth probe cannot blank the cards.
  load: async (options) => {
    const [usageResult, authResult] = await Promise.allSettled([loadUsageSummary(options), getClaudeAuthStatus()]);
    if (authResult.status === 'fulfilled') usageAccount = claudeAccountFromAuthStatus(authResult.value);
    if (usageResult.status === 'rejected') throw usageResult.reason;
    return usageResult.value;
  },
  render: (report) => renderUsageReport(report),
  paint: paintUsageReadState,
  isOpen: () => summaryModalState.kind === 'usage',
});

/** Each card's age line, stale mark, "updating…" and failed-read note. True while there are cards. */
function paintUsageReadState() {
  const body = usageModalBody();
  if (!body) return false;
  paintUsageCards(body, usageFlow.state());
  return !!body.querySelector('[data-usage-panel]');
}

/**
 * A new OpenAI image spend state (the socket event): the kept report's
 * 'openai' card takes it, and the open modal redraws that card alone.
 */
function applyImageSpendToUsageReport(state) {
  const report = usageFlow.report();
  if (!state || !report) return;
  const index = report.providers.findIndex((card) => card?.imageSpend && normalizeUsageProvider(card.provider) === 'openai');
  if (index < 0) return;
  const card = { ...report.providers[index], imageSpend: { ...report.providers[index].imageSpend, ...state } };
  const providers = report.providers.slice();
  providers[index] = card;
  usageFlow.keep({ ...report, providers });
  const panel = usageModalBody()?.querySelector('[data-usage-panel="openai"]');
  if (!panel) return;
  panel.outerHTML = renderPlanUsageCardHtml(card, { active: !panel.hidden });
  paintUsageReadState();
}
onOpenAIImageSpendChange(applyImageSpendToUsageReport);

/**
 * Delegated because #summary-modal-body's innerHTML is replaced on every render
 * and refresh. Scoped to [data-usage-tab], which only the usage body emits, so
 * the shared shell's context/git renders never reach it.
 */
function initUsageTabControl() {
  const body = document.getElementById('summary-modal-body');
  if (!body || body.dataset.usageTabsBound === '1') return;
  body.dataset.usageTabsBound = '1';
  body.addEventListener('click', (event) => {
    const btn = runUsageCardAction(event, body, usageFlow.refresh, { post: (url) => apiFetch(url, { method: 'POST', body: '{}' }) }) ? null : event.target?.closest?.('[data-usage-tab]');
    if (!btn || !body.contains(btn) || summaryModalState.kind !== 'usage') return;
    selectUsageTab(body, btn.dataset.usageTab);
  });
}

/** DOM toggle first; a tab whose card is stale is then read live. */
function selectUsageTab(root, provider) {
  const target = String(provider || '').trim();
  if (!target) return;
  const tabs = Array.from(root.querySelectorAll('[data-usage-tab]'));
  if (!tabs.some((tab) => tab.dataset.usageTab === target)) return;
  for (const tab of tabs) {
    const active = tab.dataset.usageTab === target;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
    tab.tabIndex = active ? 0 : -1;
  }
  for (const panel of root.querySelectorAll('[data-usage-panel]')) {
    panel.hidden = panel.dataset.usagePanel !== target;
  }
  revealSelectedTabs(root);
  usageTabProviderOverride = target;
  usageFlow.select(target).catch(() => {});
}

/** Render a report into the open modal. False when it has no card to draw. */
function renderUsageReport(report) {
  const activeProvider = usageTabProviderOverride
    || normalizeUsageProvider(activeComposerProviderType());
  const planHtml = renderPlanUsageHtml(withClaudeAccount(report, usageAccount), { activeProvider });
  if (!planHtml) return false;
  initUsageTabControl();
  renderSummaryModalContent({
    title: t('app.usage.planTitle', 'Plan usage'),
    subtitle: planUsageSubtitle(report),
    bodyHtml: planHtml,
    refresh: refreshOpenUsageTab,
    kind: 'usage',
  });
  paintUsageReadState();
  // A new strip each render: its selected tab in view, its fade marked.
  watchTabStripFades();
  const body = document.getElementById('summary-modal-body');
  if (body) revealSelectedTabs(body);
  // The DeepSeek peak bar and the cards' ages follow the clock, on one tick,
  // until the modal is left.
  startDeepSeekPeakBarTick(() => document.getElementById('summary-modal-body'), { eachMinute: paintUsageReadState });
  setSummaryModalLeaveHandler('usage', stopDeepSeekPeakBarTick);
  return true;
}

/** The modal's Refresh button: the open tab live, nothing else. */
async function refreshOpenUsageTab() {
  const active = openUsageProvider();
  if (!usageFlow.report() || !active) {
    await loadUsageSummaryAndRender();
    return;
  }
  await usageFlow.refresh(active);
}

/**
 * Nothing kept and nothing drawn (a relay without the plan-usage service, or
 * one whose cache-only answer failed): one plain call with the open tab's
 * provider read live.
 */
async function loadUsageSummaryAndRender() {
  const activeProvider = usageTabProviderOverride
    || normalizeUsageProvider(activeComposerProviderType());
  const [usageResult, authResult] = await Promise.allSettled([
    loadUsageSummary({ providers: activeProvider ? [activeProvider] : null }),
    getClaudeAuthStatus(),
  ]);
  if (usageResult.status === 'rejected') throw usageResult.reason;
  const d = usageResult.value;
  if (!d) throw new Error(t('app.usage.loadFailed', 'Unable to load usage data'));
  if (authResult.status === 'fulfilled') usageAccount = claudeAccountFromAuthStatus(authResult.value);
  if (Array.isArray(d.providers)) {
    usageFlow.take(d);
    if (renderUsageReport(usageFlow.report())) return;
  }
  // Legacy relay (or a relay without the plan-usage service): fall back to the
  // Copilot-only text summary rather than showing an empty modal.
  const premium = { remaining: String(d.premiumInteractions?.remaining), entitlement: String(d.premiumInteractions?.entitlement) };
  const chatLine = d.chat?.unlimited
    ? t('app.usage.legacy.chatUnlimited', 'Chat/Completions: Unlimited ✅')
    : t('app.usage.legacy.chatRemaining', 'Chat/Completions: {remaining} remaining', { remaining: String(d.chat?.remaining) });
  const premiumLine = d.premiumInteractions?.percentRemaining != null
    ? t('app.usage.legacy.premiumPercent', 'Premium interactions: {remaining} / {entitlement} remaining ({percent}% left)', { ...premium, percent: fmtFixed(d.premiumInteractions.percentRemaining, 1) })
    : t('app.usage.legacy.premium', 'Premium interactions: {remaining} / {entitlement} remaining', premium);
  const msg = `${chatLine}\n${premiumLine}`;
  renderSummaryModalContent({
    title: t('app.usage.legacy.title', 'Copilot Usage'),
    subtitle: t('app.usage.legacy.resets', 'Resets {date}', { date: d.resetDate || t('app.usage.legacy.resetUnknown', 'unknown') }),
    bodyHtml: `<pre>${escHtml(msg)}</pre>`,
    refresh: loadUsageSummaryAndRender,
    kind: 'usage',
  });
}

// The context modal is rendered from scratch on every refresh, so the slider's
// conversation binding lives here rather than on the element.
let autoCompactControlConversationId = '';
// The save in flight, if any: saves run one after another, never side by side.
let autoCompactWindowUpdateInFlight = null;
// The server's last known window for the rendered control: what a draft is
// compared against.
let autoCompactControlStoredWindow = null;
// What the last payload said about the running session, for the notes.
let autoCompactControlSession = { activeWindow: null, deferred: null, usedTokens: null };
// The slider is a draft while the modal is open: moving it only updates the
// label and the notes, and the value is saved when the modal is left
// (setSummaryModalLeaveHandler). `window` undefined = untouched. Kept outside
// the DOM so a refresh of the open modal keeps the position.
let autoCompactDraft = { conversationId: '', window: undefined };

function autoCompactNotesOptions(draftWindow, storedWindow = autoCompactControlStoredWindow) {
  return {
    draftWindow,
    storedWindow,
    activeWindow: autoCompactControlSession.activeWindow,
    deferred: autoCompactControlSession.deferred,
    turnRunning: !!autoCompactControlConversationId && conversationHasActiveTurn(autoCompactControlConversationId),
    usedTokens: autoCompactControlSession.usedTokens,
  };
}

function trackAutoCompactDraft(slider) {
  const window = autoCompactWindowFromIndex(slider.value);
  autoCompactDraft = { conversationId: autoCompactControlConversationId, window };
  const label = document.getElementById('ctx-autocompact-value');
  if (label) label.textContent = formatAutoCompactWindowLabel(window);
  const notes = document.getElementById('ctx-autocompact-notes');
  if (notes) notes.innerHTML = renderAutoCompactNotesHtml(autoCompactNotesOptions(window));
}

/**
 * Delegated because #summary-modal-body's innerHTML is replaced on every modal
 * render (store.js renderSummaryModalContent) — a listener on the input itself
 * would die with the first refresh.
 */
function initAutoCompactWindowControl() {
  const body = document.getElementById('summary-modal-body');
  if (!body || body.dataset.autoCompactBound === '1') return;
  body.dataset.autoCompactBound = '1';
  const sliderFrom = (event) => {
    const target = event?.target;
    return target && target.id === 'ctx-autocompact-slider' ? target : null;
  };
  // Nothing is written while the modal is open; see commitAutoCompactDraft.
  for (const type of ['input', 'change']) {
    body.addEventListener(type, (event) => {
      const slider = sliderFrom(event);
      if (slider) trackAutoCompactDraft(slider);
    });
  }
}

// Runs when the context modal is left (or re-bound to another conversation):
// a draft that differs from the stored value is saved; one set back to the
// stored value sends nothing.
function commitAutoCompactDraft({ pageClosing = false } = {}) {
  const { conversationId, window } = autoCompactDraft;
  autoCompactDraft = { conversationId: '', window: undefined };
  if (!conversationId || window === undefined) return;
  if (conversationId === autoCompactControlConversationId && window === autoCompactControlStoredWindow) return;
  if (pageClosing) {
    // Kept for the next start too: the browser may drop the request below
    // with the page (auto-compact-close-save.mjs).
    if (conversationId === autoCompactControlConversationId) {
      rememberAutoCompactCloseSave(pageLocalStorage(), {
        conversationId,
        window,
        base: autoCompactControlStoredWindow,
        nowMs: Date.now(),
      });
    }
    // Sent at once, not queued behind an earlier save: the request has to
    // leave before the page does.
    void saveAutoCompactWindow(conversationId, window, '', { pageClosing: true });
    return;
  }
  const notes = autoCompactWindowNotes(autoCompactNotesOptions(window, window));
  const previous = autoCompactWindowUpdateInFlight || Promise.resolve();
  const run = previous
    .catch(() => {})
    .then(() => saveAutoCompactWindow(conversationId, window, notes.pending));
  autoCompactWindowUpdateInFlight = run;
  void run.finally(() => {
    if (autoCompactWindowUpdateInFlight === run) autoCompactWindowUpdateInFlight = null;
  });
}

function pageLocalStorage() {
  try { return window.localStorage || null; } catch { return null; }
}

// Once after start: a window slider save a closing page kept is sent again
// while the relay still holds what that page saw (auto-compact-close-save.mjs).
async function replayAutoCompactCloseSave() {
  if (appSharedMode) return;
  const storage = pageLocalStorage();
  const entry = takeAutoCompactCloseSave(storage, { nowMs: Date.now() });
  if (!entry) return;
  const payload = await loadContextSummary(entry.conversationId);
  if (!payload) {
    // No answer: kept for the next start (until it is too old).
    rememberAutoCompactCloseSave(storage, { ...entry, nowMs: entry.at });
    return;
  }
  if (autoCompactCloseSaveAction(entry, payload.autoCompactWindow ?? null) !== 'send') return;
  const previous = autoCompactWindowUpdateInFlight || Promise.resolve();
  const run = previous
    .catch(() => {})
    .then(() => updateConversationPreferences(entry.conversationId, {
      clientId: CLIENT_ID,
      autoCompactWindow: entry.window,
    }));
  autoCompactWindowUpdateInFlight = run;
  try {
    await run;
  } finally {
    if (autoCompactWindowUpdateInFlight === run) autoCompactWindowUpdateInFlight = null;
  }
}

// Same lifecycle as the auto-compact control: the modal body is re-rendered
// from scratch, so state lives here. Written on every context render.
let thinkingControlStored = { enabled: true, display: 'summarized' };
let thinkingControlUpdateInFlight = false;

function setThinkingControlValue({ enabled, display }) {
  const activeKeys = {
    enabled: thinkingEnabledToKey(enabled),
    display: String(display || 'summarized'),
  };
  for (const btn of document.querySelectorAll('.ctx-thinking-btn')) {
    const axis = btn.dataset.thinkingAxis;
    const active = btn.dataset.thinkingValue === activeKeys[axis];
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}

// The folder's commit attribution select in the 🧠 modal: one request per
// change, then the modal is re-read so the effect text matches the relay.
let attributionControlUpdateInFlight = false;
function initAttributionControl() {
  const body = document.getElementById('summary-modal-body');
  if (!body || body.dataset.attributionControlBound === 'true') return;
  body.dataset.attributionControlBound = 'true';
  body.addEventListener('change', async (event) => {
    const select = event.target?.closest?.('#ctx-attribution-select');
    if (!select) return;
    const path = String(select.dataset.workspaceRoot || '').trim();
    if (!path || attributionControlUpdateInFlight) return;
    attributionControlUpdateInFlight = true;
    select.disabled = true;
    try {
      const response = await updateWorkspaceRootAttribution(path, select.value || null);
      if (!response || response.ok === false) throw new Error(String(response?.error || t('app.prefs.refused', 'The relay refused the change')));
      showTransientRelayNotice(select.value
        ? t('app.prefs.attributionSet', 'Commit attribution for this folder: {value}.', { value: select.value })
        : t('app.prefs.attributionDefault', 'Commit attribution for this folder follows the provider setting again.'));
      await refreshSummaryModal();
    } catch (error) {
      showTransientRelayNotice(t('app.prefs.attributionFailed', 'Could not change the commit attribution: {error}', { error: String(error?.message || error) }));
      select.disabled = false;
    } finally {
      attributionControlUpdateInFlight = false;
    }
  });
}

// The owner's "agents in this conversation may start sessions" in the 🧠
// modal: one request per change; the store follows the answer (other tabs
// follow the socket event).
let agentSessionsControlUpdateInFlight = false;
function initAgentSessionsControl() {
  const body = document.getElementById('summary-modal-body');
  if (!body || body.dataset.agentSessionsControlBound === 'true') return;
  body.dataset.agentSessionsControlBound = 'true';
  body.addEventListener('change', async (event) => {
    const planOnlyBox = event.target?.closest?.('#ctx-plan-only, #ctx-keep-awake'); // Plan-only and Keep awake, for every session.
    if (planOnlyBox) {
      await (planOnlyBox.id === 'ctx-keep-awake' ? changeKeepAwake(planOnlyBox, { updateConversationPreferences, conversations, clientId: CLIENT_ID, notice: showTransientRelayNotice }) : changePlanOnly(planOnlyBox));
      return;
    }
    const box = event.target?.closest?.('#ctx-may-create-sessions');
    if (!box) return;
    const convId = String(box.dataset.conversationId || '').trim();
    if (!convId || agentSessionsControlUpdateInFlight) return;
    const wanted = box.checked === true;
    agentSessionsControlUpdateInFlight = true;
    box.disabled = true;
    try {
      const response = await updateConversationPreferences(convId, { clientId: CLIENT_ID, mayCreateSessions: wanted });
      if (!response) throw new Error(t('app.prefs.refused', 'The relay refused the change'));
      const stored = response.mayCreateSessions === true;
      if (conversations[convId]) conversations[convId] = { ...conversations[convId], mayCreateSessions: stored };
      box.checked = stored;
      showTransientRelayNotice(stored
        ? t('app.prefs.agentSessionsOn', 'Agents in this conversation may now start sessions.')
        : t('app.prefs.agentSessionsOff', 'Agents in this conversation can no longer start sessions.'));
    } catch (error) {
      box.checked = !wanted;
      showTransientRelayNotice(t('app.prefs.settingFailed', 'Could not change the setting: {error}', { error: String(error?.message || error) }));
    } finally {
      box.disabled = false;
      agentSessionsControlUpdateInFlight = false;
    }
  });
}

async function changePlanOnly(box) {
  const convId = String(box.dataset.conversationId || '').trim();
  if (!convId || agentSessionsControlUpdateInFlight) return;
  const wanted = box.checked === true;
  agentSessionsControlUpdateInFlight = true;
  box.disabled = true;
  try {
    const response = await updateConversationPreferences(convId, { clientId: CLIENT_ID, planOnly: wanted });
    if (!response) throw new Error(t('app.prefs.refused', 'The relay refused the change'));
    const stored = response.planOnly === true;
    if (conversations[convId]) conversations[convId] = { ...conversations[convId], planOnly: stored };
    box.checked = stored;
    if (convId === String(currentConvId || '').trim()) syncModeSelectPlanOnlyHint();
    showTransientRelayNotice(stored
      ? t('app.prefs.planOnlyOn', 'Plan only: agents can no longer take this session out of plan mode.')
      : t('app.prefs.planOnlyOff', 'Plan only is off: agents may switch this session to another mode.'));
  } catch (error) {
    box.checked = !wanted;
    showTransientRelayNotice(t('app.prefs.settingFailed', 'Could not change the setting: {error}', { error: String(error?.message || error) }));
  } finally {
    box.disabled = false;
    agentSessionsControlUpdateInFlight = false;
  }
}

function initThinkingControl() {
  const body = document.getElementById('summary-modal-body');
  if (!body || body.dataset.thinkingBound === '1') return;
  body.dataset.thinkingBound = '1';
  body.addEventListener('click', (event) => {
    // 🧵 Stream view and 💭 Thoughts: settings of this browser, nothing goes
    // to the relay. (The stream view's buttons share the thoughts' look.)
    const streamViewBtn = event.target?.closest?.('.ctx-stream-view-btn');
    if (streamViewBtn && body.contains(streamViewBtn)) {
      updateStreamViewSetting(streamViewBtn.dataset.streamView === 'on');
      return;
    }
    const thoughtsBtn = event.target?.closest?.('.ctx-thoughts-btn[data-thoughts-expanded]');
    if (thoughtsBtn && body.contains(thoughtsBtn)) {
      updateThoughtsExpandedSetting(thoughtsBtn.dataset.thoughtsExpanded !== 'off');
      return;
    }
    const btn = event.target?.closest?.('.ctx-thinking-btn');
    if (!btn || !body.contains(btn)) return;
    void applyThinkingSelection(btn.dataset.thinkingAxis, btn.dataset.thinkingValue);
  });
}

async function applyThinkingSelection(axis, key) {
  // The control shares the auto-compact control's conversation binding (set
  // from the same payload for every conversation with thinking controls).
  const convId = String(autoCompactControlConversationId || '').trim();
  if (!convId || thinkingControlUpdateInFlight) {
    setThinkingControlValue(thinkingControlStored);
    return;
  }
  // Only the touched axis is sent: the route keeps every unmentioned key as
  // stored, so an enabled click can never clobber the display (or the
  // composer's model/effort).
  const patch = axis === 'enabled'
    ? { thinkingEnabled: thinkingEnabledFromKey(key) }
    : { thinkingDisplay: key === 'omitted' ? 'omitted' : 'summarized' };
  thinkingControlUpdateInFlight = true;
  try {
    const response = await updateConversationPreferences(convId, {
      clientId: CLIENT_ID,
      ...patch,
    });
    if (!response) throw new Error(t('app.thinking.updateFailed', 'Failed to update the thinking setting'));
    thinkingControlStored = {
      enabled: response.thinkingEnabled !== false,
      display: response.thinkingDisplay || 'summarized',
    };
    setThinkingControlValue(thinkingControlStored);
    // Per-transition truth (probed): enabling and display changes are live on
    // the next message; disabling/reverting only reaches the CLI at its next
    // process start.
    showTransientRelayNotice(axis === 'enabled'
      ? (thinkingControlStored.enabled
        ? t('app.thinking.on', 'Thinking on; applies to the next message.')
        : t('app.thinking.off', 'Thinking off; applies when the CLI session next restarts.'))
      : (thinkingControlStored.display === 'summarized'
        ? t('app.thinking.visible', 'Thinking text visible (summarized); applies to the next message.')
        : t('app.thinking.hidden', 'Thinking text hidden; applies to the next message.')));
  } catch (error) {
    setThinkingControlValue(thinkingControlStored);
    alert(error?.message || t('app.thinking.updateFailedAlert', 'Failed to update the thinking setting.'));
  } finally {
    thinkingControlUpdateInFlight = false;
  }
}

async function saveAutoCompactWindow(convId, autoCompactWindow, pendingNote = '', { pageClosing = false } = {}) {
  try {
    // Only the window is sent: the route keeps every unmentioned preference as
    // stored, so this cannot clobber the composer's model/effort choice.
    const response = await updateConversationPreferences(convId, {
      clientId: CLIENT_ID,
      autoCompactWindow,
    }, { keepalive: pageClosing });
    // Nobody is left to tell on a page that is going away.
    if (pageClosing) return;
    if (!response) throw new Error(t('app.autoCompact.updateFailed', 'Failed to update the auto-compact window'));
    // The server, not the slider, decides what got stored (values snap to a
    // stop).
    const stored = response.autoCompactWindow ?? null;
    if (convId === autoCompactControlConversationId) autoCompactControlStoredWindow = stored;
    // No note when the running session already uses this value.
    const when = pendingNote ? ` ${pendingNote}` : '';
    showTransientRelayNotice(stored === null
      ? `${t('app.autoCompact.default', 'Auto-compact window back to the model default.')}${when}`
      : `${t('app.autoCompact.set', 'Auto-compact window set to {tokens} tokens.', { tokens: formatAutoCompactWindowLabel(stored) })}${when}`);
    // A modal reopened on this conversation meanwhile shows the new value.
    if (summaryModalState.kind === 'context' && convId === autoCompactControlConversationId) {
      await refreshSummaryModal();
    }
  } catch (error) {
    alert(error?.message || t('app.autoCompact.updateFailedAlert', 'Failed to update the auto-compact window.'));
  }
}

// The context modal's subtitle: the SDK session under its provider's name
// (plain "Session" when the relay names none), else the conversation.
function contextSummarySubtitle(providerType, sessionId, convId) {
  if (sessionId) return `${providerSessionLabel(providerType)} ${sessionId.slice(0, 8)}`;
  return convId ? t('app.context.conversation', 'Conversation {id}', { id: convId.slice(0, 8) }) : t('app.context.noConversation', 'No conversation selected');
}

async function loadContextSummaryAndRender(convId) {
  const trimmedConvId = String(convId || '').trim();
  const payload = await loadContextSummary(trimmedConvId);
  if (!payload) throw new Error(t('app.context.loadFailed', 'Unable to load context'));
  const sessionId = String(payload.copilotSessionId || payload.snapshot?.copilot_session_id || '').trim();
  const refreshLookupId = sessionId || trimmedConvId || null;
  const subtitle = contextSummarySubtitle(payload.providerType, sessionId, trimmedConvId);

  // The session fields come with the payload when the relay knows them
  // (older relays send neither, and the notes fall back to draft vs stored).
  const sessionField = (key) => payload[key] ?? payload.contextUsage?.[key] ?? null;
  const modelContextLimit = sessionField('modelContextLimit');
  // A DeepSeek, Claude API or native OpenAI chat runs the same Claude Code
  // runner, so it has the same compaction window to show and to steer.
  const runsClaudeCode = ['claude', 'deepseek', 'claude-api', ...MODEL_BRIDGE_KINDS].includes(payload.providerType);
  const usageHtml = renderContextUsageHtml(payload.contextUsage, {
    compactionWindow: runsClaudeCode,
    modelContextLimit,
  });
  // The slider's writes need the conversation id even when the modal was
  // opened through an sdk_session_id.
  const boundConversationId = String(
    payload.resolvedConversationId || (runsClaudeCode ? trimmedConvId : '') || '',
  ).trim();
  // A draft for another conversation is saved before this one takes over.
  if (autoCompactDraft.conversationId && autoCompactDraft.conversationId !== boundConversationId) {
    commitAutoCompactDraft();
  }
  autoCompactControlConversationId = boundConversationId;
  // What the server says is stored right now, refreshed every time the
  // control is re-rendered: the draft is compared against it.
  autoCompactControlStoredWindow = payload.autoCompactWindow ?? null;
  autoCompactControlSession = {
    activeWindow: sessionField('activeAutoCompactWindow'),
    deferred: sessionField('autoCompactWindowDeferred'),
    usedTokens: payload.contextUsage?.totalTokens ?? null,
  };
  const draftWindow = autoCompactDraft.conversationId === boundConversationId ? autoCompactDraft.window : undefined;
  // Claude Code only (Claude and DeepSeek chats): no other provider exposes a
  // compaction window (or any session-settings surface) to steer.
  const autoCompactHtml = runsClaudeCode
    ? renderAutoCompactControlHtml({
      autoCompactWindow: payload.autoCompactWindow ?? null,
      autoCompactThreshold: payload.contextUsage?.autoCompactThreshold ?? null,
      autocompactSource: payload.contextUsage?.autocompactSource ?? null,
      // Tri-state: only a real snapshot can say "disabled". Collapsing this to
      // a boolean made a brand-new conversation (no snapshot yet) claim
      // auto-compact was off, which is both false and self-contradictory next
      // to "Effective: — (known after the first turn)".
      isAutoCompactEnabled: payload.contextUsage
        ? (payload.contextUsage.isAutoCompactEnabled ?? null)
        : null,
      maxTokens: payload.contextUsage?.maxTokens ?? null,
      draftWindow,
      activeAutoCompactWindow: autoCompactControlSession.activeWindow,
      autoCompactWindowDeferred: autoCompactControlSession.deferred,
      turnRunning: autoCompactNotesOptions(draftWindow).turnRunning,
      usedTokens: autoCompactControlSession.usedTokens,
    })
    : '';
  const thinkingHtml = renderThinkingControlHtml({
    thinkingEnabled: payload.thinkingEnabled !== false,
    thinkingDisplay: payload.thinkingDisplay ?? null,
    providerType: payload.providerType || '',
  });
  // Every provider streams thoughts somewhere; the row mirrors the Settings
  // toggle and is this browser's own.
  const thoughtsHtml = renderThoughtsPreferenceHtml({ expanded: isThoughtsExpanded() })
    + renderStreamViewPreferenceHtml({ on: isStreamViewEnabled() });
  // What this folder's commits say, with the folder override: Claude (on
  // either billing), and a Claude Cloud chat that was started from a folder
  // (no path, no row).
  const attributionHtml = payload.providerType === 'claude' || payload.providerType === 'claude-api'
    || payload.providerType === 'claude-cloud'
    ? renderAttributionControlHtml(payload.attribution || null)
    : '';
  thinkingControlStored = {
    enabled: payload.thinkingEnabled !== false,
    display: payload.thinkingDisplay || 'summarized',
  };
  // For a session an agent started (any provider): may its agents start
  // sessions? Only meaningful there, so only shown there.
  const settingsConversationId = String(payload.resolvedConversationId || trimmedConvId || '').trim();
  const settingsConversation = settingsConversationId ? conversations[settingsConversationId] : null;
  const agentSessionsHtml = (settingsConversation?.origin
    ? renderAgentSessionsControlHtml({ conversationId: settingsConversationId, mayCreateSessions: settingsConversation.mayCreateSessions === true })
    : '')
    // Plan-only, for every session.
    + (settingsConversationId ? renderPlanOnlyControlHtml({ conversationId: settingsConversationId, planOnly: settingsConversation?.planOnly === true }) + renderKeepAwakeControlHtml({ conversationId: settingsConversationId, keepAwake: settingsConversation?.keepAwake === true, exempt: settingsConversation?.idleStopExempt || null }) : '');
  const detailText = String(payload.text || '').trim();
  // The structured breakdown is the answer; the runtime's own text dump stays
  // available underneath for the details it carries that categories don't.
  const contextHtml = usageHtml
    ? `${usageHtml}${autoCompactHtml}${thinkingHtml}${thoughtsHtml}${attributionHtml}${agentSessionsHtml}${detailText
      ? `<details class="ctx-usage-raw"><summary>${escHtml(t('app.context.rawDetails', 'Raw details'))}</summary><pre>${escHtml(detailText)}</pre></details>`
      : ''}`
    : `${autoCompactHtml}${thinkingHtml}${thoughtsHtml}${attributionHtml}${agentSessionsHtml}<pre>${escHtml(detailText || t('app.context.noData', 'No context data available.'))}</pre>`;
  // Two categories: Context (this body) and the session's Media gallery.
  const bodyHtml = wrapContextBody(contextHtml, settingsConversationId);

  renderSummaryModalContent({
    title: t('app.context.title', 'Context usage'),
    subtitle,
    bodyHtml,
    refresh: () => loadContextSummaryAndRender(refreshLookupId),
    kind: 'context',
  });
  setSummaryModalLeaveHandler('context', () => {
    commitAutoCompactDraft();
    leaveContextTab();
  });
  afterContextRender();
}

async function showUsage() {
  // A fresh open follows the current session's provider again; only a click
  // inside the modal pins a tab (for the Refresh button's sake).
  usageTabProviderOverride = null;
  // The header button and its ︙ twin both show the wait.
  const usageButtons = ['chat-menu-usage', 'usage-btn'].map((id) => document.getElementById(id)).filter(Boolean);
  const setUsageBusy = (busy) => {
    for (const button of usageButtons) {
      button.textContent = busy ? '⏳' : (button.id === 'chat-menu-usage' ? `📊 ${t('app.usage.check', 'Check Usage')}` : '📊');
      button.disabled = busy;
    }
  };
  setUsageBusy(true);
  openSummaryModal({
    title: t('app.usage.planTitle', 'Plan usage'),
    subtitle: t('app.summary.loading', 'Loading…'),
    bodyHtml: `<div class="summary-loading">${escHtml(t('app.usage.fetching', 'Fetching plan usage…'))}</div>`,
    refresh: refreshOpenUsageTab,
    kind: 'usage',
  });
  // What is kept is shown at once and the buttons are free again; the flow
  // then asks the relay what it holds and reads the open tab only when stale.
  if (usageFlow.restore()) setUsageBusy(false);
  else setSummaryModalLoading(true);
  try {
    if (!(await usageFlow.open(openUsageProvider)) && summaryModalState.kind === 'usage') await loadUsageSummaryAndRender();
  } catch (e) {
    renderSummaryModalContent({
      title: t('app.usage.planTitle', 'Plan usage'),
      subtitle: t('app.summary.unableToLoad', 'Unable to load'),
      bodyHtml: `<div class="summary-error">${escHtml(t('app.usage.fetchFailed', 'Failed to fetch usage: {error}', { error: e.message || t('app.summary.unknownError', 'Unknown error') }))}</div>`,
      refresh: loadUsageSummaryAndRender,
      kind: 'usage',
    });
  } finally {
    setUsageBusy(false);
  }
}

async function showContext({ tab = 'context' } = {}) {
  const btn = document.getElementById('context-btn');
  const convId = String(currentConvId || '').trim();
  if (!convId) {
    // /api/context has no data without a conversation, so say so rather than
    // opening a modal that can only ever render an error.
    openSummaryModal({
      title: t('app.context.title', 'Context usage'),
      subtitle: t('app.context.noConversation', 'No conversation selected'),
      bodyHtml: `<div class="summary-loading">${escHtml(t('app.context.openConversation', 'Open a conversation to see its context usage.'))}</div>`,
      kind: 'context',
    });
    return;
  }
  // A fresh open shows Context first (the composer's tools count opens Tools).
  initContextTabs();
  resetContextTab(convId, tab);
  if (btn) {
    btn.textContent = '⏳';
    btn.disabled = true;
  }
  openSummaryModal({
    title: t('app.context.title', 'Context usage'),
    subtitle: t('app.context.conversation', 'Conversation {id}', { id: convId.slice(0, 8) }),
    bodyHtml: `<div class="summary-loading">${escHtml(t('app.context.fetching', 'Fetching context snapshot…'))}</div>`,
    refresh: () => loadContextSummaryAndRender(convId),
    kind: 'context',
  });
  setSummaryModalLoading(true);
  try {
    await loadContextSummaryAndRender(convId);
  } catch (e) {
    renderSummaryModalContent({
      title: t('app.context.title', 'Context usage'),
      subtitle: t('app.summary.unableToLoad', 'Unable to load'),
      bodyHtml: `<div class="summary-error">${escHtml(t('app.context.fetchFailed', 'Failed to fetch context: {error}', { error: e.message || t('app.summary.unknownError', 'Unknown error') }))}</div>`,
      refresh: () => loadContextSummaryAndRender(convId || null),
      kind: 'context',
    });
  } finally {
    if (btn) {
      btn.textContent = '🧠';
      btn.disabled = false;
    }
  }
}

function renderSessionInstructionDocs(docs) {
  const items = Array.isArray(docs) ? docs : [];
  if (!items.length) {
    return `<div class="summary-loading">${escHtml(t('app.instructions.none', 'No session instruction files were found.'))}</div>`;
  }

  return `<div style="display:flex;flex-direction:column;gap:calc(6px * var(--ui-scale))">${
    items.map((doc) => {
      const title = String(doc?.title || doc?.sessionId || t('app.instructions.title', 'Session instructions')).trim();
      const name = String(doc?.name || '').trim();
      const gender = String(doc?.gender || '').trim();
      const summary = [name, gender].filter(Boolean).join(' · ');
      const sessionId = String(doc?.sessionId || '').trim();
      const updatedAt = String(doc?.updatedAt || '').trim();
      const content = escHtml(String(doc?.content || '').trim());
      return `
        <details open style="border:1px solid var(--border);border-radius:calc(10px * var(--ui-scale));background:var(--bg3);padding:calc(5px * var(--ui-scale)) calc(7px * var(--ui-scale))">
          <summary style="cursor:pointer;font-weight:600;outline:none">${escHtml(title)}</summary>
          <div style="margin-top:calc(3px * var(--ui-scale));font-size:0.78rem;color:var(--muted)">
            ${escHtml(summary || sessionId)}
            ${updatedAt ? ` · ${escHtml(updatedAt)}` : ''}
          </div>
          <pre style="margin-top:calc(5px * var(--ui-scale));white-space:pre-wrap;word-break:break-word">${content}</pre>
        </details>
      `;
    }).join('')
  }</div>`;
}


function startRelayQuestionPolling() {
  if (relayQuestionPollTimer) return;
  relayQuestionPollTimer = setInterval(() => {
    if (!shouldRunForegroundNetworkWork()) return;
    loadRelayQuestions(currentConvId).catch(() => {});
  }, 3000);
}

function startRelayBoardPolling() {
  if (relayBoardPollTimer) return;
  relayBoardPollTimer = setInterval(() => {
    if (!shouldRunForegroundNetworkWork()) return;
    loadRelayBoards().catch(() => {});
  }, 3000);
}

async function refreshSessionWorkerStatus() {
  const currentId = String(currentConvId || '').trim();
  const currentConversation = currentId ? conversations[currentId] : null;
  const currentSdkSessionId = String(currentConversation?.sdkSessionId || currentConversation?.sdk_session_id || '').trim();
  const previousWorkerState = currentSdkSessionId ? getSessionWorkerState(currentSdkSessionId) : null;
  const previousWorkerStatus = String(previousWorkerState?.status || '').trim().toLowerCase();
  const status = await refreshWorkspaceRootHints();
  if (!status) return;
  syncQueueStatusMenuEntry(status);
  applyPendingActionsFromStatus(status);
  applyUsageLimitFromStatus(status);
  if (setSessionWorkerStatesFromStatusPayload(status.sessionWorker)) {
    renderConvList();
    // A worker steering snapshot may have changed; the composer's Steer
    // button (gate, hold) and the pushed rows' Cancel controls derive from it.
    syncComposerButtonState();
    syncCancellableSteerButtons();
  }
  updateCliStatus();
  const nextWorkerState = currentSdkSessionId ? getSessionWorkerState(currentSdkSessionId) : null;
  const transitionedToOffline = (
    ['starting', 'ready', 'processing'].includes(previousWorkerStatus)
    && !nextWorkerState
  );
  const hasSessionUsageSummary = !!(
    currentConversation?.sessionUsageSummary
    || currentConversation?.session_usage_summary
  );
  if (transitionedToOffline && currentId && !hasSessionUsageSummary) {
    refreshCurrentView().catch(() => {});
  }
}

function startSessionWorkerStatusPolling() {
  if (sessionWorkerStatusPollTimer) return;
  sessionWorkerStatusPollTimer = setInterval(() => {
    if (!shouldRunForegroundNetworkWork()) return;
    refreshSessionWorkerStatus().catch(() => {});
  }, 4000);
}

// The live poll and refreshCurrentView both reload the END of the
// conversation. After a jump into the history (a search result, a pinned
// message) that would put the end back over the window the user asked for,
// until they have scrolled down to the newest message again. A message sent
// from that window brings the present back at once: its bubble needs the poll.
function transcriptIsInHistory(conversationId) {
  return !isConversationWindowAtTail() && !hasPendingUserMessageForConversation(conversationId);
}

// A reload of the end of the conversation on screen, when the page holds
// more rows than the answer can (the relay caps a page at 100): the answer
// is merged into the window (mergeReloadIntoWindow) rather than rendered,
// which would cut the page and its kept window down to the answer. Null
// means the plain render, as before: nothing to merge, or a transcript that
// cannot take a merge (a bubble waiting for its send, the status view, a
// held selection, a row missing from the page). Both callers merge only an
// answer no live row overtook (loadKeepingLiveRows not stale), so the window
// predates it: a newer row the answer lacks was deleted (a cancelled
// follow-up) and leaves the page.
function reloadMergeFor(conversationId, response) {
  if (IS_SHARED_VIEW) return null;
  const merge = mergeReloadIntoWindow(conversationPayloadCache.peekWindow(conversationId), response, { windowPredatesPage: true });
  if (!merge || !canMergeIntoTranscript(merge.mergeFrom, conversationId)) return null;
  return merge;
}

async function pollAuthenticatedCurrentConversationLive() {
  if (liveConversationPollInFlight) return;
  if (isSharedReaderMode()) return;
  const currentId = String(currentConvId || '').trim();
  if (!currentId) return;
  const currentConversation = conversations[currentId] || null;
  // A locally-sent message still waiting in the queue must keep the poll
  // armed: while it waits, inFlight is null, so the poll itself tears the
  // bubble down — leaving neither localTurnStatus nor an indicator to revive
  // polling once a worker finally picks the message up.
  const isProcessing = String(currentConversation?.localTurnStatus || '').trim().toLowerCase() === 'processing'
    || !!document.getElementById('thinking-indicator')
    || hasPendingUserMessageForConversation(currentId);
  if (!isProcessing) return;
  // Refreshing while the user selects or drags in the chat would rebuild the
  // DOM under the selection; the guard's release callback re-polls right away.
  if (isChatInteractionHeld()) return;
  if (transcriptIsInHistory(currentId)) return;

  liveConversationPollInFlight = true;
  try {
    const messagesEl = document.getElementById('messages');
    const wasAtBottom = isMessagesNearBottom();
    const savedScrollTop = messagesEl?.scrollTop || 0;
    const savedLoadedCount = loadConversationLoadedMessageCount(currentId);
    const requestLimit = Math.max(20, getConversationLoadedMessageCount() || 0, savedLoadedCount || 0);
    const tasksMark = backgroundTasksSnapshotMark(currentId);
    const jumpEpoch = getTranscriptJumpEpoch();
    // The finished replies this page already holds go out without their
    // tool lines and thoughts (held-details.mjs); the answer gets them back
    // from the store, or is dropped if it names one the store lacks.
    const heldDetails = heldDetailsStore.param(currentId);
    const { response, stale } = await loadKeepingLiveRows(
      () => loadConversation(currentId, { limit: requestLimit, heldDetails }),
      getTranscriptLiveRowEpoch,
    );
    if (!response) return;
    if (String(currentConvId || '').trim() !== currentId) return;
    if (!heldDetailsStore.restore(currentId, response)) return;
    // The user jumped into the history while this request was on its way: the
    // answer is the end of the conversation as it was asked for before that,
    // and would overwrite the window they jumped to. The next round asks again.
    if (getTranscriptJumpEpoch() !== jumpEpoch) return;
    // Rows kept arriving through every request: the page has them, the answer
    // does not. The next round asks again.
    if (stale) return;
    const preserveBottom = resolveLiveRefreshAtBottom(messagesEl, savedScrollTop, wasAtBottom);
    const stableSavedScrollTop = resolveStableScrollTopForLiveRefresh(messagesEl, savedScrollTop);
    // The rows are rebuilt: a reader who is not at the end keeps the text
    // they read where it is, whatever the rows above it measure now.
    const reading = preserveBottom ? null : captureReadingBlock(messagesEl);
    const merge = reloadMergeFor(currentId, response);
    applyLoadedConversationState(currentId, merge?.payload || response, {
      restoreScroll: !preserveBottom,
      savedScrollTop: preserveBottom ? null : stableSavedScrollTop,
      followLiveUpdates: preserveBottom,
      mergeFrom: merge?.mergeFrom || null,
      backgroundTasksAsOf: tasksMark,
      fromPoll: true,
    });
    // A merge does not scroll as the full render does: a reader at the end
    // is taken to the new end here.
    if (merge && preserveBottom && messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight;
    if (reading) restoreReadingBlock(messagesEl, reading);
  } finally {
    liveConversationPollInFlight = false;
  }
}

function startLiveConversationPolling() {
  if (liveConversationPollTimer || isSharedReaderMode()) return;
  liveConversationPollTimer = setInterval(() => {
    if (!shouldRunForegroundNetworkWork()) return;
    pollAuthenticatedCurrentConversationLive().catch(() => {});
  }, 900);
}

const transcriptResizeKeeper = createTranscriptResizeKeeper({
  getElement: () => document.getElementById('messages'),
});
onTranscriptEndLeft(() => transcriptResizeKeeper.recordEndLeft());

function setupViewportTracking() {
  syncViewportMetrics();
  // After the metrics: --app-height decides the transcript's height, and the
  // keeper's restore reads the post-resize layout.
  const update = () => {
    syncViewportMetrics();
    transcriptResizeKeeper.handleResize();
  };
  window.addEventListener('resize', update, { passive: true });
  window.addEventListener('orientationchange', update, { passive: true });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', update, { passive: true });
    window.visualViewport.addEventListener('scroll', update, { passive: true });
  }

  // The page root must never scroll: #app is viewport-sized and body hides its
  // scrollbar, but programmatic scrolls (scrollIntoView, focus reveals) can
  // still shift the root and push the header off-screen with no way back.
  const clampRootScroll = () => {
    if (window.scrollY || document.documentElement.scrollTop || document.body.scrollTop) {
      window.scrollTo(0, 0);
    }
  };
  clampRootScroll();
  window.addEventListener('scroll', clampRootScroll, { passive: true });

  // The relay question cards create their reply controls dynamically, so the
  // keyboard-open bookkeeping is delegated instead of bound per input.
  const isQuestionTextControl = (node) => node instanceof Element
    && (node.tagName === 'TEXTAREA' || node.tagName === 'INPUT')
    && !!node.closest('.relay-question-container');
  document.addEventListener('focusin', (event) => {
    if (!isQuestionTextControl(event.target)) return;
    document.body.classList.add('keyboard-open');
    syncViewportMetrics();
  });
  document.addEventListener('focusout', (event) => {
    if (!isQuestionTextControl(event.target)) return;
    document.body.classList.remove('keyboard-open');
    syncViewportMetrics();
  });

  const input = document.getElementById('msg-input');
  if (input && input.dataset.viewportBound !== '1') {
    input.dataset.viewportBound = '1';
    input.addEventListener('input', () => {
      syncComposerAfterUserEdit();
    }, { passive: true });
    input.addEventListener('focus', () => {
      document.body.classList.add('keyboard-open');
      syncViewportMetrics();
    }, { passive: true });
    input.addEventListener('blur', () => {
      document.body.classList.remove('keyboard-open');
      syncViewportMetrics();
      void flushConversationDraft(currentConvId);
    }, { passive: true });
  }
}

function composerAttachmentsAllowed() {
  // Shared read-only viewers must never be able to attach files.
  return !appSharedMode && !IS_SHARED_VIEW;
}

function initComposerAttachmentInput() {
  const input = document.getElementById('msg-input');
  if (input && input.dataset.pasteBound !== '1') {
    input.dataset.pasteBound = '1';
    input.addEventListener('paste', (event) => {
      if (!composerAttachmentsAllowed()) return;
      void handleComposerPaste(event);
    });
  }

  const dropZone = document.getElementById('input-area');
  if (!dropZone || dropZone.dataset.dropBound === '1') return;
  dropZone.dataset.dropBound = '1';

  // dragenter/dragleave fire for every child element, so the highlight is
  // reference counted instead of toggled, otherwise it flickers on each hover.
  let dragDepth = 0;
  const clearHighlight = () => {
    dragDepth = 0;
    dropZone.classList.remove('composer-dropzone-active');
  };

  dropZone.addEventListener('dragenter', (event) => {
    if (!composerAttachmentsAllowed() || !dataTransferHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepth += 1;
    dropZone.classList.add('composer-dropzone-active');
  });

  dropZone.addEventListener('dragover', (event) => {
    if (!composerAttachmentsAllowed() || !dataTransferHasFiles(event.dataTransfer)) return;
    // Without preventDefault the browser refuses the drop entirely.
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });

  dropZone.addEventListener('dragleave', (event) => {
    if (!dragDepth) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) dropZone.classList.remove('composer-dropzone-active');
  });

  dropZone.addEventListener('drop', (event) => {
    clearHighlight();
    if (!composerAttachmentsAllowed()) return;
    void handleComposerDrop(event);
  });

  window.addEventListener('dragend', clearHighlight);
}

// The place read is noted once per frame: it measures rows, a scroll event
// can come many times a frame. It is noted for the conversation whose rows
// are on the page, and only while that is the one open: during a switch the
// page still shows the conversation left.
let readingAnchorSaveFrame = 0;
function scheduleReadingAnchorSave() {
  if (readingAnchorSaveFrame || IS_SHARED_VIEW) return;
  readingAnchorSaveFrame = requestAnimationFrame(() => {
    readingAnchorSaveFrame = 0;
    const captured = captureConversationReadingAnchor();
    if (!captured || captured.conversationId !== String(currentConvId || '').trim()) return;
    saveConversationReadingAnchor(captured.conversationId, captured.anchor);
  });
}

function initMessageScrollPersistence() {
  const el = document.getElementById('messages');
  if (!el || el.dataset.scrollPersistenceBound === '1') return;
  el.dataset.scrollPersistenceBound = '1';
  el.addEventListener('scroll', () => {
    transcriptResizeKeeper.recordScroll();
    const convId = String(currentConvId || '').trim();
    if (!convId) return;
    saveConversationScrollTop(convId, el.scrollTop);
    scheduleReadingAnchorSave();
  }, { passive: true });
}

// The end's answer can predate a row held back below the window while it
// was on its way (stored after the request read the conversation), and its
// render lets the held rows go. The newest row held is the one to look for:
// older ones can lie before a page of the end and are not missing.
function endAnswerLacksHeldBackRow(response) {
  const newestHeld = getHeldBackLiveRowIds().slice(-1);
  if (!newestHeld.length) return false;
  return !newerPageReachesEnd({
    pageHasMore: false,
    pageMessageIds: (Array.isArray(response?.messages) ? response.messages : []).map((message) => message?.id),
    heldBackIds: newestHeld,
  });
}

// The jump-to-bottom button on a window in the middle of the history (and an
// own send from one): the end of the conversation replaces it, scrolled to
// the bottom.
async function loadCurrentConversationEnd() {
  const currentId = String(currentConvId || '').trim();
  if (!currentId) return;
  const jumpEpoch = getTranscriptJumpEpoch();
  const load = () => loadConversation(currentId, { limit: 20 });
  let response = await load();
  if (!response || String(currentConvId || '').trim() !== currentId) return;
  // A jump into the history while it was on its way wins.
  if (getTranscriptJumpEpoch() !== jumpEpoch) return;
  // Asked once more, not until it has them: a held row deleted since would
  // never come.
  if (endAnswerLacksHeldBackRow(response)) {
    const again = await load();
    if (String(currentConvId || '').trim() !== currentId || getTranscriptJumpEpoch() !== jumpEpoch) return;
    if (again) response = again;
  }
  applyLoadedConversationState(currentId, response, { restoreScroll: false });
}

async function runConversationHistoryRefresh({ source = 'menu' } = {}) {
  const currentId = String(currentConvId || '').trim();
  if (!currentId) {
    if (source !== 'pull') showTransientRelayNotice(t('app.history.selectConversation', 'Select a conversation first.'));
    return false;
  }
  const eligibility = canRefreshConversationHistory(currentId);
  if (!eligibility.ok) {
    showTransientRelayNotice(eligibility.reason);
    return false;
  }

  const messagesEl = document.getElementById('messages');
  const scrollTop = messagesEl?.scrollTop || 0;
  const savedLoadedCount = loadConversationLoadedMessageCount(currentId);
  const requestLimit = Math.max(20, getConversationLoadedMessageCount() || 0, savedLoadedCount || 0);

  setHistoryRefreshInFlight(true);
  syncRefreshHistoryMenuState();
  try {
    const refreshed = await refreshConversationHistory(currentId, { limit: requestLimit });
    if (!refreshed) {
      throw new Error(t('app.history.requestFailed', 'History refresh request failed.'));
    }
    if (String(currentConvId || '').trim() === currentId) {
      applyLoadedConversationState(currentId, refreshed, { restoreScroll: false });
    }
    await refreshConversations();
    await loadRelayQuestions(currentId);
    await loadRelayBoards();
    scheduleContextUsageRefresh(currentId, 0);

    if (messagesEl && String(currentConvId || '').trim() === currentId) {
      const savedScrollTop = loadConversationScrollTop(currentId);
      const nextScrollTop = Number.isFinite(savedScrollTop) ? savedScrollTop : scrollTop;
      messagesEl.scrollTop = nextScrollTop;
      if (Number.isFinite(nextScrollTop) && nextScrollTop >= 0) {
        saveConversationScrollTop(currentId, nextScrollTop);
      }
    }
    showTransientRelayNotice(t('app.history.refreshed', 'Conversation history refreshed.'));
    return true;
  } catch (error) {
    const message = String(error?.message || '').trim() || t('app.history.refreshFailed', 'Could not refresh conversation history.');
    showTransientRelayNotice(message);
    return false;
  } finally {
    setHistoryRefreshInFlight(false);
    syncRefreshHistoryMenuState();
  }
}

let refreshViewVersion = 0;

async function refreshCurrentView() {
  const capturedVersion = ++refreshViewVersion;
  const jumpEpoch = getTranscriptJumpEpoch();
  const messagesEl = document.getElementById('messages');
  const wasAtBottom = isMessagesNearBottom();
  const scrollTop = messagesEl?.scrollTop || 0;

  await refreshConversations();

  const currentId = String(currentConvId || '').trim();
  if (!currentId) {
    setRepoBrowserSessionInfo('', '');
    renderMessages([]);
    restoreInFlightThinking(null);
    scheduleContextUsageRefresh(null);
    syncRefreshHistoryMenuState();
    return;
  }

  const savedLoadedCount = loadConversationLoadedMessageCount(currentId);
  const requestLimit = Math.max(20, getConversationLoadedMessageCount() || 0, savedLoadedCount || 0);
  const tasksMark = backgroundTasksSnapshotMark(currentId);
  const { response: r, stale } = await loadKeepingLiveRows(
    () => loadConversation(currentId, { limit: requestLimit }),
    getTranscriptLiveRowEpoch,
  );
  if (capturedVersion < refreshViewVersion) return;
  if (String(currentConvId || '').trim() !== currentId) return;
  // The user jumped into the history, before this refresh or while it was on
  // its way: title, tasks, pins and the rest are refreshed, the transcript
  // and its scroll position are left as they are. So too when rows kept
  // arriving through every request: the page has rows the answer lacks.
  const keepTranscript = getTranscriptJumpEpoch() !== jumpEpoch || transcriptIsInHistory(currentId) || stale;
  const preserveBottom = resolveLiveRefreshAtBottom(messagesEl, scrollTop, wasAtBottom);
  const stableSavedScrollTop = resolveStableScrollTopForLiveRefresh(messagesEl, scrollTop);
  // As in the live poll: the text the reader is at stays where it is.
  const reading = preserveBottom || keepTranscript ? null : captureReadingBlock(messagesEl);
  let restoredAt = null;
  if (r) {
    const merge = keepTranscript ? null : reloadMergeFor(currentId, r);
    applyLoadedConversationState(currentId, merge?.payload || r, {
      restoreScroll: !preserveBottom,
      savedScrollTop: preserveBottom ? null : stableSavedScrollTop,
      followLiveUpdates: preserveBottom && !keepTranscript,
      keepTranscript,
      mergeFrom: merge?.mergeFrom || null,
      backgroundTasksAsOf: tasksMark,
    });
    // As in the live poll: a merge leaves the scrolling to the caller.
    if (merge && preserveBottom && messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight;
    // At once, and again below once the cards are back on the page.
    restoreReadingBlock(messagesEl, reading);
    restoredAt = { scrollTop: messagesEl?.scrollTop };
  } else {
    setRepoBrowserSessionInfo('', '');
    restoreInFlightThinking(null);
  }
  await loadRelayQuestions(currentId);
  await loadRelayBoards();
  scheduleContextUsageRefresh(currentId, 0);
  if (messagesEl && !keepTranscript && String(currentConvId || '').trim() === currentId) {
    // Two requests later: a reader who has scrolled, pressed the jump
    // button or sent something meanwhile is where they want to be.
    const readerMoved = !restoredAt
      || Math.abs(Number(messagesEl.scrollTop) - Number(restoredAt.scrollTop)) > 2;
    if (!preserveBottom && !readerMoved && !restoreReadingBlock(messagesEl, reading)
      && Number.isFinite(stableSavedScrollTop) && stableSavedScrollTop >= 0) {
      messagesEl.scrollTop = stableSavedScrollTop;
    }
    saveConversationScrollTop(currentId, messagesEl.scrollTop);
  }
  syncRefreshHistoryMenuState();
}

async function copyTextToClipboard(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  if (navigator?.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {}
  }
  try {
    const el = document.createElement('textarea');
    el.value = value;
    el.setAttribute('readonly', 'readonly');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.focus();
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return !!ok;
  } catch {
    return false;
  }
}

function initChatTitleCopy() {
  const title = document.getElementById('chat-title');
  if (!title || title.dataset.copyBound === '1') return;
  title.dataset.copyBound = '1';
  if (title.dataset.fullscreenBound) delete title.dataset.fullscreenBound;

  title.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    const sessionId = String(title.dataset.sdkSessionId || '').trim();
    if (!sessionId) return;
    copyTextToClipboard(sessionId).then((ok) => {
      if (ok) {
        const provider = providerDisplayName(title.dataset.sdkSessionProvider);
        showTransientRelayNotice(provider
          ? t('app.sessionId.copiedProvider', 'Copied {provider} session ID: {id}…', { provider, id: sessionId.slice(0, 8) })
          : t('app.sessionId.copied', 'Copied session ID: {id}…', { id: sessionId.slice(0, 8) }));
      } else {
        showTransientRelayNotice(t('app.sessionId.copyFailed', 'Could not copy session ID.'));
      }
    }).catch(() => {});
  }, true);
}

function getChatTitleElements() {
  return {
    wrap: document.getElementById('chat-title-wrap'),
    title: document.getElementById('chat-title'),
    menuBtn: document.getElementById('chat-actions-menu-btn'),
    editor: document.getElementById('chat-title-editor'),
    input: document.getElementById('chat-title-input'),
    saveBtn: document.getElementById('chat-title-save-btn'),
    cancelBtn: document.getElementById('chat-title-cancel-btn'),
  };
}

function closeChatActionsMenu() {
  const menu = document.getElementById('chat-actions-menu');
  const trigger = document.getElementById('chat-actions-menu-btn');
  const backdrop = document.getElementById('chat-actions-menu-backdrop');
  if (menu) menu.hidden = true;
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
  if (backdrop && !window.__chatActionsMenuShieldTimer) backdrop.classList.remove('visible');
}

// Writes one resolver decision to the DOM, the way the shared view hides its
// entries: `hidden` alone for the text chips, plus `disabled`, `aria-hidden`
// and the tab order for the buttons.
function applyChatActionsMenuState(state) {
  const trigger = document.getElementById('chat-actions-menu-btn');
  if (trigger && state?.trigger) {
    trigger.hidden = !!state.trigger.hidden;
    trigger.disabled = !!state.trigger.disabled;
  }
  const entries = state?.entries || {};
  for (const id of CHAT_ACTIONS_MENU_ENTRY_IDS) {
    const element = document.getElementById(id);
    const decision = entries[id];
    if (!element || !decision) continue;
    element.hidden = !!decision.hidden;
    if (CHAT_ACTIONS_MENU_META_IDS.includes(id)) continue;
    if (decision.hidden) {
      element.setAttribute('aria-hidden', 'true');
      if ('disabled' in element) element.disabled = true;
      if ('tabIndex' in element) element.tabIndex = -1;
      continue;
    }
    element.removeAttribute('aria-hidden');
    if ('disabled' in element) element.disabled = !!decision.disabled;
    if ('tabIndex' in element) element.tabIndex = 0;
  }
}

// ── Priority+ header actions ──
// Pins, hidden, search, context, Check Usage, Projects, Day/Night and fullscreen sit in the
// header while it has room, else in ︙, the last first (header-priority-actions.mjs decides).
// The twins the last fit put into ︙; null before any (the menu's old reach: Day/Night, Usage).
let headerPriorityMenuIds = null;
// The inputs of the last full fit (headerFitSignature): the same ones measure nothing.
let headerPriorityFitSignature = '';
let headerFitHold = null; // a pointer pressing on the header holds the placement

function headerPriorityActionAvailability() {
  const count = (id) => Number(document.getElementById(id)?.dataset.count || 0);
  return resolveHeaderActionAvailability({
    sharedMode: isSharedReaderMode(),
    questionCount: count('questions-btn'),
    pinCount: count('pinned-messages-btn'),
    hiddenCount: count('hidden-messages-btn'),
    fullscreenAvailable: document.getElementById('fullscreen-btn')?.dataset.headerAvailable === '1',
    quickCount: count('quick-switches-btn'),
    projectsView: document.body.classList.contains('projects-view-active'),
    pipelinesView: document.body.classList.contains('pipelines-view-active'),
  });
}

function cssPixels(value) {
  const number = parseFloat(value);
  return Number.isFinite(number) ? number : 0;
}

function isHeaderBannerOnOwnRow() {
  return typeof window.matchMedia === 'function' && window.matchMedia(HEADER_BANNER_OWN_ROW_QUERY).matches;
}

// The question banner's two widths, measured with its compact chip shown
// and then its full text: the chip ("❓ N", what the fit reserves) and the
// least the full text needs ("❓ N open questions" plus padding and border;
// the "latest in …" tail may end in an ellipsis). Zero when it does not show.
// Leaves the banner in its full form; the caller sets the mode.
function measureQuestionBanner(banner) {
  if (!banner) return { visible: false, compact: 0, fullMin: 0 };
  banner.removeAttribute('data-compact');
  if (!banner.offsetWidth) return { visible: false, compact: 0, fullMin: 0 };
  const count = banner.querySelector('.pending-question-count');
  const style = getComputedStyle(banner);
  const frame = cssPixels(style.paddingLeft) + cssPixels(style.paddingRight)
    + cssPixels(style.borderLeftWidth) + cssPixels(style.borderRightWidth);
  // Rounded up: a fraction short would cut the last letter.
  const fullMin = Math.ceil((count ? count.getBoundingClientRect().width : banner.scrollWidth) + frame);
  banner.setAttribute('data-compact', '');
  const compact = Math.ceil(banner.getBoundingClientRect().width);
  banner.removeAttribute('data-compact');
  return { visible: true, compact, fullMin };
}

// The width of everything on the header's first row that never overflows
// (headerReservedWidth): its padding, ☰, the title's minimum, ︙, a view's ✕,
// the question banner's compact chip while it shares that row, and the flex
// gaps between them. Read on every full pass: all of it moves with --font-scale.
function headerFixedWidth(header, bannerCompactWidth) {
  const style = getComputedStyle(header);
  const rootFont = cssPixels(getComputedStyle(document.documentElement).fontSize) || 16;
  return headerReservedWidth({
    padding: cssPixels(style.paddingLeft) + cssPixels(style.paddingRight),
    titleMin: HEADER_TITLE_MIN_REM * rootFont,
    toggle: document.getElementById('sidebar-toggle')?.offsetWidth || 0,
    banner: bannerCompactWidth,
    menu: document.getElementById('chat-actions-menu-wrap')?.offsetWidth || 0,
    fixed: [document.getElementById('view-close-btn')?.offsetWidth || 0],
    gap: cssPixels(style.columnGap || style.gap),
    // On a phone the banner has a row of its own (the ≤680px header CSS).
    bannerOwnRow: isHeaderBannerOnOwnRow(),
  });
}

// Everything the fit depends on, in one string: the header's width, the
// title, the banner, the counts and availability, the theme (the glyphs'
// widths), the scale and the layout. Cheap to read: no element is shown or
// hidden for it.
function headerFitSignature(header, availability) {
  const root = document.documentElement;
  const rootStyle = getComputedStyle(root);
  const title = document.getElementById('chat-title');
  const banner = document.getElementById('pending-question-banner');
  return JSON.stringify([
    header.clientWidth,
    rootStyle.fontSize,
    rootStyle.getPropertyValue('--ui-scale'),
    root.getAttribute('data-theme'),
    root.hasAttribute(PHONE_LANDSCAPE_ATTRIBUTE),
    isHeaderBannerOnOwnRow(),
    document.body.classList.contains('chat-title-editing'),
    title?.hidden, title?.textContent, document.getElementById('chat-title-meta')?.innerHTML,
    banner?.className, banner?.hidden, banner?.textContent,
    document.getElementById('sidebar-toggle')?.hidden,
    document.getElementById('chat-actions-menu-btn')?.hidden,
    document.getElementById('questions-btn')?.dataset.count,
    document.getElementById('questions-btn')?.dataset.urgent,
    document.getElementById('pinned-messages-btn')?.dataset.count,
    document.getElementById('hidden-messages-btn')?.dataset.count,
    document.getElementById('fullscreen-btn')?.textContent,
    document.getElementById('theme-toggle-btn')?.textContent,
    availability,
  ]);
}

// The last placement, minus whatever is no longer available. Measures nothing.
function keepHeaderPriorityPlacement(availability) {
  for (const action of HEADER_PRIORITY_ACTIONS) {
    const inline = document.getElementById(action.inlineId);
    if (inline && !availability[action.key]) inline.hidden = true;
  }
  if (Array.isArray(headerPriorityMenuIds)) {
    const availableMenuIds = new Set(headerPriorityMenuIdsFor(Object.keys(availability).filter((key) => availability[key])));
    headerPriorityMenuIds = headerPriorityMenuIds.filter((id) => availableMenuIds.has(id));
  }
  return headerPriorityMenuIds;
}

// Shows inline what fits and hides the rest; returns the twin ids for ︙.
// A header that cannot be measured (hidden, not laid out) keeps the last
// placement, minus whatever is no longer available. Unless `force`, a pass
// whose inputs are those of the last one keeps its placement too: the hide
// and measure below runs only when something it reads has changed.
function syncHeaderPriorityFit({ force = false } = {}) {
  const availability = headerPriorityActionAvailability();
  const header = document.getElementById('chat-header');
  const actions = document.getElementById('chat-header-actions');
  const measurable = !!(header && actions && header.clientWidth && typeof getComputedStyle === 'function');
  if (!measurable || headerFitHold?.holds()) return keepHeaderPriorityPlacement(availability);
  const signature = headerFitSignature(header, availability);
  if (!force && signature === headerPriorityFitSignature && Array.isArray(headerPriorityMenuIds)) {
    return keepHeaderPriorityPlacement(availability);
  }
  headerPriorityFitSignature = signature;
  // Un-hide every available button before measuring: a hidden one is 0 wide.
  // All of this runs in one task, so nothing is painted in between.
  const widths = {};
  for (const action of HEADER_PRIORITY_ACTIONS) {
    const inline = document.getElementById(action.inlineId);
    if (!inline) continue;
    inline.hidden = !availability[action.key];
    if (availability[action.key]) widths[action.key] = inline.offsetWidth;
  }
  const gap = cssPixels(getComputedStyle(actions).columnGap || getComputedStyle(actions).gap);
  // The question banner sits between the title and the actions. The fit
  // reserves its compact chip only, so an action goes into ︙ before the
  // banner could push it; then the banner takes what the row has left.
  const banner = document.getElementById('pending-question-banner');
  const phoneOwnRow = isHeaderBannerOnOwnRow();
  const phoneLandscape = document.documentElement.hasAttribute(PHONE_LANDSCAPE_ATTRIBUTE);
  const bannerSize = measureQuestionBanner(banner);
  const reserved = headerFixedWidth(header, phoneOwnRow ? 0 : bannerSize.compact);
  // Where ☰, the title's minimum, the chip and ︙ alone overflow the first
  // row (a narrow #main at a large zoom), the banner takes a row of its own,
  // as on a phone, and the fit no longer reserves it.
  const ownRow = phoneOwnRow || resolveQuestionBannerMode({
    visible: bannerSize.visible,
    phoneLandscape,
    room: header.clientWidth - reserved + bannerSize.compact,
    compact: bannerSize.compact,
  }) === 'row';
  const available = header.clientWidth - (ownRow ? headerFixedWidth(header, 0) : reserved);
  const fit = fitHeaderPriorityActions({
    widths,
    gap,
    available,
    availability,
  });
  const inlineKeys = new Set(fit.inline);
  for (const action of HEADER_PRIORITY_ACTIONS) {
    const inline = document.getElementById(action.inlineId);
    if (inline) inline.hidden = !inlineKeys.has(action.key);
  }
  const metaWidth = applyChatMetaInline(header, { room: available - fit.used, phoneLandscape }); // after the icons: they come first
  if (banner) {
    const headerStyle = getComputedStyle(header);
    const mode = resolveQuestionBannerMode({
      visible: bannerSize.visible,
      ownRow,
      phoneLandscape,
      room: available - fit.used - metaWidth + bannerSize.compact,
      compact: bannerSize.compact,
      contentWidth: header.clientWidth - cssPixels(headerStyle.paddingLeft) - cssPixels(headerStyle.paddingRight),
      fullMin: bannerSize.fullMin,
    });
    banner.toggleAttribute('data-compact', mode === 'compact');
    // The phone's header CSS places the banner on its own row by itself; a
    // wider header needs this attribute for it.
    banner.toggleAttribute('data-own-row', mode === 'row' && !phoneOwnRow);
  }
  headerPriorityMenuIds = headerPriorityMenuIdsFor(fit.menu);
  // Measured at least once (the e2e helpers wait for it).
  actions.dataset.headerFit = '1';
  return headerPriorityMenuIds;
}

// The pins and hidden twins carry the count their header button shows.
function syncHeaderPriorityTwinLabels() {
  const label = (buttonId, twinId, text, icon) => {
    const twin = document.getElementById(twinId);
    if (!twin) return;
    const count = Number(document.getElementById(buttonId)?.dataset.count || 0);
    twin.textContent = count ? `${icon} ${text} (${count})` : `${icon} ${text}`;
  };
  const questions = document.getElementById('questions-btn');
  const questionsTwin = document.getElementById('chat-menu-questions');
  if (questionsTwin) {
    questionsTwin.textContent = questionsTwinLabel({
      pending: Number(questions?.dataset.count || 0),
      urgent: Number(questions?.dataset.urgent || 0),
    });
  }
  label('pinned-messages-btn', 'chat-menu-pins', t('common.label.pinnedMessages', 'Pinned messages'), '📍');
  label('hidden-messages-btn', 'chat-menu-hidden', t('common.label.hiddenFromShared', 'Hidden from shared viewers'), '🙈');
}

// At most one fit per frame. A pass asked for by an observer of one of the
// fit's inputs (`force`) measures; one asked for by a header sync (every list
// paint ends in one) measures only if headerFitSignature says something
// changed. Either way it runs before the next paint.
let headerPriorityFrame = 0;
let headerPriorityForce = false;
function scheduleHeaderPrioritySync({ force = false } = {}) {
  if (force) headerPriorityForce = true;
  if (headerPriorityFrame) return;
  headerPriorityFrame = requestAnimationFrame(() => {
    headerPriorityFrame = 0;
    const forced = headerPriorityForce;
    headerPriorityForce = false;
    syncChatActionsMenuState({ fit: forced ? 'force' : 'now' });
    // The header moved or changed size: the open menu follows it.
    if (forced) placeChatActionsMenu();
  });
}

// Every reason the fit can change: the header's own box (window, drawer,
// font scale), the title, the banner, the theme (the glyph's width), a view's
// counts or fullscreen verdict (HEADER_ACTIONS_CHANGE_EVENT), the font scale
// and the phone turning. Conversation switches reach it through
// syncChatTitleControls.
function initHeaderPriorityActions({ sharedMode = false } = {}) {
  if (!sharedMode) {
    // 📓's own button toggles the list under it (questions-panel-ui.js); the
    // twin opens it under ︙.
    bindHeaderPriorityAction('questions', () => {
      openQuestionsPanel({ anchor: document.getElementById('chat-actions-menu-btn') });
    }, { inline: false });
    bindHeaderPriorityAction('pins', () => openPinnedMessagesModal(), { inline: false });
    bindHeaderPriorityAction('hidden', () => openHiddenMessagesModal(), { inline: false });
    bindHeaderPriorityAction('search', () => openMessageSearchModal(), { inline: false });
    bindHeaderPriorityAction('context', () => { void showContext(); }, { inline: false });
    bindHeaderPriorityAction('usage', () => showUsage().catch((error) => alert(error?.message || t('app.usage.loadFailedAlert', 'Failed to load usage'))));
    // 📁's own button opens Projects by its onclick (index.html); its twin here.
    bindHeaderPriorityAction('projects', () => { void window.toggleProjectsView?.(); }, { inline: false });
    // 🔀 and ⚡ likewise (pipelines-ui.js; ⚡'s twin opens its menu under ︙).
    bindHeaderPriorityAction('pipelines', () => { void window.togglePipelinesView?.(); }, { inline: false });
    bindHeaderPriorityAction('quick', () => window.toggleQuickSwitches?.({ anchor: 'chat-actions-menu-btn' }), { inline: false });
    bindHeaderPriorityAction('fullscreen', () => { void toggleFullscreen(); }, { inline: false });
  }
  if (window.__headerPriorityObserversBound) return;
  window.__headerPriorityObserversBound = true;
  const forced = () => scheduleHeaderPrioritySync({ force: true });
  const header = document.getElementById('chat-header');
  headerFitHold = holdHeaderFitWhilePressed({ header, win: window, release: forced });
  if (header && typeof ResizeObserver === 'function') {
    new ResizeObserver(forced).observe(header);
  } else {
    window.addEventListener('resize', forced);
  }
  // The open ︙ menu stays inside the window (a turn, the keyboard).
  window.addEventListener('resize', () => placeChatActionsMenu());
  if (typeof MutationObserver === 'function') {
    new MutationObserver(forced)
      .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const title = document.getElementById('chat-title');
    if (title) {
      new MutationObserver(forced)
        .observe(title, { childList: true, characterData: true, subtree: true });
    }
    // The question banner and the meta chips can share the first row: each
    // takes room when it shows or changes (on a phone the banner has its own).
    for (const node of [document.getElementById('pending-question-banner'), document.getElementById('chat-title-meta')]) {
      if (node) new MutationObserver(forced).observe(node, { attributes: true, attributeFilter: ['class', 'hidden'], childList: true, characterData: true, subtree: true });
    }
  }
  window.addEventListener(HEADER_ACTIONS_CHANGE_EVENT, forced);
  window.addEventListener(FONT_SCALE_CHANGE_EVENT, forced);
  window.addEventListener(PHONE_LANDSCAPE_CHANGE_EVENT, forced);
  document.addEventListener('fullscreenchange', forced);
  syncChatActionsMenuState({ fit: 'force' });
}

// The meta line's chips the conversation on screen has, for their ︙
// stand-ins in phone landscape (where that line is hidden), with the labels.
function chatActionsMenuMetaChips(convId) {
  if (!convId || isSharedReaderMode()) return { chips: {}, labels: null };
  const watching = relayWatchingChipText(convId);
  const schedules = relayScheduleChipText(convId);
  const origin = conversationOriginMenuEntry();
  return {
    chips: { watching: !!watching, schedules: !!schedules, origin: !!origin },
    labels: chatActionsMenuMetaChipLabels({ watching, origin: origin?.label || '' }),
  };
}

function syncChatActionsMenuMetaChipLabels(labels) {
  if (!labels) return;
  for (const [chip, id] of Object.entries(CHAT_ACTIONS_MENU_META_CHIP_IDS)) {
    const entry = document.getElementById(id);
    if (entry && labels[chip] && entry.textContent !== labels[chip]) entry.textContent = labels[chip];
  }
}

// The ︙ menu as it should look right now: the trigger and every entry,
// decided in chat-actions-menu-state.mjs from the conversation on screen.
// `fit`: 'schedule' (the default) keeps the twins the last fit chose and asks
// for a fit before the next paint; 'now' fits first if any of its inputs
// changed; 'force' fits first whatever.
function syncChatActionsMenuState({ fit = 'schedule' } = {}) {
  const convId = String(currentConvId || '').trim();
  const conversation = convId ? (conversations[convId] || null) : null;
  const isCloud = !!convId && isCurrentConversationClaudeCloud();
  let headerMenuIds;
  if (fit === 'now' || fit === 'force') {
    headerMenuIds = syncHeaderPriorityFit({ force: fit === 'force' });
  } else {
    headerMenuIds = keepHeaderPriorityPlacement(headerPriorityActionAvailability());
    scheduleHeaderPrioritySync();
  }
  syncHeaderPriorityTwinLabels();
  const metaChips = chatActionsMenuMetaChips(convId);
  syncChatActionsMenuMetaChipLabels(metaChips.labels);
  const fullscreenBtn = document.getElementById('fullscreen-btn');
  const state = resolveChatActionsMenuState({
    sharedMode: isSharedReaderMode(),
    conversationId: convId,
    conversation,
    sdkSessionId: String(conversation?.sdkSessionId || '').trim(),
    isCloud,
    cloudSessionUrl: isCloud ? buildCloudLineModel(conversation?.cloud)?.sessionUrl || null : null,
    editing: !!convId && chatTitleEditingConversationId === convId,
    suspendVisible: isSuspendHostActionVisible(),
    hasActiveShare: hasActiveShare(convId),
    headerMenuIds,
    // As the header button: disabled where the browser cannot go fullscreen.
    fullscreenSupported: !fullscreenBtn?.disabled,
    phoneLandscape: document.documentElement.hasAttribute(PHONE_LANDSCAPE_ATTRIBUTE),
    metaChips: metaChips.chips,
  });
  const trigger = document.getElementById('chat-actions-menu-btn');
  const triggerWasHidden = !!trigger?.hidden;
  applyChatActionsMenuState(state);
  // ︙ coming or going changes the room the fit has (the shared view's menu
  // empties once Day/Night fits): one more pass settles it.
  if (trigger && !!trigger.hidden !== triggerWasHidden) scheduleHeaderPrioritySync({ force: true });
  return state;
}

// The menu follows the relay's share list (made, renewed, stopped anywhere).
subscribeShares(() => syncChatActionsMenuState());

// Keeps the open ︙ menu inside the viewport and #main (never off-screen,
// never under the sidebar) and caps its height at what is left below it,
// where it scrolls (resolveChatActionsMenuPlacement decides).
function placeChatActionsMenu() {
  const menu = document.getElementById('chat-actions-menu');
  if (!menu || menu.hidden) return;
  // Measured as CSS places it; where the reader scrolled to stays.
  const scrollTop = menu.scrollTop;
  menu.style.right = '';
  menu.style.maxWidth = '';
  menu.style.maxHeight = '';
  const rect = menu.getBoundingClientRect();
  if (!rect.width && !rect.height) return;
  const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
  const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
  const main = document.getElementById('main')?.getBoundingClientRect?.();
  const bounds = {
    left: Math.max(0, main && main.width ? main.left : 0),
    right: Math.min(viewportWidth, main && main.width ? main.right : viewportWidth),
    bottom: Math.min(viewportHeight, main && main.height ? main.bottom : viewportHeight),
  };
  // 8px from the edges and a 120px floor at 100 %, scaled with the zoom.
  const scale = getUiScale();
  const placement = resolveChatActionsMenuPlacement({ rect, bounds, margin: 8 * scale, minHeight: 120 * scale });
  if (placement.right) menu.style.right = `${placement.right}px`;
  if (placement.maxWidth !== null) menu.style.maxWidth = `${placement.maxWidth}px`;
  menu.style.maxHeight = `${placement.maxHeight}px`;
  if (scrollTop) menu.scrollTop = scrollTop;
}

function toggleChatActionsMenu() {
  const menu = document.getElementById('chat-actions-menu');
  const trigger = document.getElementById('chat-actions-menu-btn');
  if (!menu || !trigger) return;
  // The entries match the moment of the tap, as Refresh history already does.
  syncChatActionsMenuState({ fit: 'now' });
  if (trigger.hidden || trigger.disabled) return;
  syncRefreshHistoryMenuState();
  syncThemeMenuLabel();
  syncAboutMenuLabel();
  const willOpen = !!menu.hidden;
  // An image chat's cost, asked from the relay each time the menu opens.
  if (willOpen) {
    void syncChatMenuImageCost({
      conversationId: currentConvId,
      imageChat: isComposerImageChat(activeComposerProviderType(), document.getElementById('model-select')?.value || ''), provider: imageProviderFor(activeComposerProviderType()),
    }).then(() => { if (!menu.hidden) placeChatActionsMenu(); });
  }
  menu.hidden = !willOpen;
  trigger.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
  if (willOpen) {
    placeChatActionsMenu();
    menu.scrollTop = 0;
  }
}

function isConversationLocallyProcessing(conversation) {
  if (!conversation || typeof conversation !== 'object') return false;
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

function canRefreshConversationHistory(conversationId) {
  const currentId = String(conversationId || '').trim();
  if (!currentId) {
    return { ok: false, reason: t('app.history.selectConversation', 'Select a conversation first.') };
  }
  if (isHistoryRefreshInFlight()) {
    return { ok: false, reason: t('app.history.running', 'History refresh is already running.') };
  }
  if (isSendInFlight()) {
    return { ok: false, reason: t('app.history.waitSend', 'Wait for the current send to finish before refreshing history.') };
  }
  const conversation = conversations[currentId] || null;
  if (isConversationLocallyProcessing(conversation)) {
    return { ok: false, reason: t('app.history.waitTurn', 'Wait for the current turn to finish before refreshing history.') };
  }
  return { ok: true };
}

function syncRefreshHistoryMenuState() {
  const button = document.getElementById('chat-menu-refresh-history');
  if (!button) return;
  if (button.hidden || button.getAttribute('aria-hidden') === 'true') {
    button.disabled = true;
    button.tabIndex = -1;
    button.setAttribute('aria-disabled', 'true');
    return;
  }
  if (isHistoryRefreshInFlight()) {
    button.disabled = true;
    button.title = t('app.history.refreshing', 'Refreshing conversation history');
    return;
  }
  const eligibility = canRefreshConversationHistory(currentConvId);
  button.disabled = !eligibility.ok;
  button.title = eligibility.ok ? t('app.history.rebuildHint', 'Rebuild this conversation history from SDK events.') : eligibility.reason;
}

function lockChatActionsMenuShield(ms = 300) {
  const backdrop = document.getElementById('chat-actions-menu-backdrop');
  if (!backdrop) return;
  if (window.__chatActionsMenuShieldTimer) {
    window.clearTimeout(window.__chatActionsMenuShieldTimer);
  }
  backdrop.classList.add('visible');
  window.__chatActionsMenuShieldTimer = window.setTimeout(() => {
    window.__chatActionsMenuShieldTimer = null;
    const menu = document.getElementById('chat-actions-menu');
    if (menu?.hidden) backdrop.classList.remove('visible');
  }, Math.max(150, Number(ms) || 300));
}


function syncChatTitleControls() {
  const { title, editor, input } = getChatTitleElements();
  const convId = String(currentConvId || '').trim();
  // No conversation open (deleted, new chat): its 📍 and 🙈 buttons go with it.
  if (!convId) {
    setPinsConversation(null);
    setHiddenMessagesConversation(null);
    setQuestionsConversation(null);
  }
  const conversation = convId ? (conversations[convId] || null) : null;
  const sdkSessionId = String(conversation?.sdkSessionId || '').trim();
  if (title) {
    if (!convId || !conversation) {
      delete title.dataset.uiState;
      delete title.dataset.working;
    } else {
      const pendingByConversation = getPendingQuestionCountsByConversation();
      const pendingCount = Number(pendingByConversation[convId] || 0);
      const workerState = sdkSessionId ? getSessionWorkerState(sdkSessionId) : null;
      const uiState = resolveConversationUiState({
        conversation,
        workerState,
        hasPendingQuestion: pendingCount > 0,
      });
      title.dataset.uiState = uiState;
      // Bright green while it works, the darker green while idle, as its row.
      title.toggleAttribute('data-working', isConversationWorking(conversation));
    }
  }
  if (chatTitleEditingConversationId && chatTitleEditingConversationId !== convId) {
    chatTitleEditingConversationId = null;
  }
  const editing = convId && chatTitleEditingConversationId === convId;
  document.body.classList.toggle('chat-title-editing', !!editing);
  if (title) title.hidden = editing;
  // The ︙ trigger and its entries: relay-wide ones stay with no conversation
  // open, so Settings is always one tap away. The header's fit is only asked
  // for here (once per frame at most, and it measures only when its inputs
  // changed): every list paint ends in this call.
  syncChatActionsMenuState();
  const archiveBtn = document.getElementById('chat-menu-archive');
  if (archiveBtn) {
    archiveBtn.textContent = conversation?.archived === true
      ? `📂 ${t('app.menu.unarchive', 'Unarchive conversation')}`
      : `🗄️ ${t('app.menu.archive', 'Archive conversation')}`;
  }
  if (editor) {
    editor.hidden = !editing;
  }
  if (input) {
    input.maxLength = CHAT_TITLE_MAX_LENGTH;
  }
  if (!convId && chatTitleEditingConversationId) {
    chatTitleEditingConversationId = null;
  }
  if (!editing && editor && !editor.hidden) {
    editor.hidden = true;
  }
  if (!isStatusViewActive()) {
    syncChatHeaderWorkspaceLabel();
  }
  // Cloud line, hidden controls and the image-only attach button all follow
  // the conversation on screen, like the header does.
  syncClaudeCloudConversationUi();
  // "via agent": the conversation an agent on this relay started this one from.
  syncConversationOriginHeader();
  // Relay events: "watching N sessions" on a watcher, "watched" on a watched one.
  syncRelayEventHeader();
  // Relay schedules: "N scheduled" with its list and Cancel buttons.
  syncRelayScheduleHeader();
  syncChatTitleWatcherIndicator();
}

function openChatTitleEditor() {
  const convId = String(currentConvId || '').trim();
  if (!convId) return;
  const { title, menuBtn, editor, input } = getChatTitleElements();
  closeChatActionsMenu();
  const currentTitle = String(conversations[convId]?.title || title?.textContent || convId).trim() || convId;
  chatTitleEditingConversationId = convId;
  document.body.classList.add('chat-title-editing');
  if (title) title.hidden = true;
  if (menuBtn) menuBtn.disabled = true;
  if (editor) editor.hidden = false;
  if (input) {
    input.maxLength = CHAT_TITLE_MAX_LENGTH;
    input.value = currentTitle;
    requestAnimationFrame(() => {
      if (chatTitleEditingConversationId !== convId) return;
      window.setTimeout(() => {
        if (chatTitleEditingConversationId !== convId) return;
        input.focus({ preventScroll: true });
        input.select();
      }, 50);
    });
  }
}

function closeChatTitleEditor() {
  chatTitleEditingConversationId = null;
  document.body.classList.remove('chat-title-editing');
  const { title, editor, input } = getChatTitleElements();
  closeChatActionsMenu();
  if (editor) editor.hidden = true;
  if (title) title.hidden = !String(currentConvId || '').trim();
  // The trigger is decided by the syncChatTitleControls() call below.
  if (input) {
    const convId = String(currentConvId || '').trim();
    input.value = convId ? String(conversations[convId]?.title || title?.textContent || convId) : '';
  }
  syncChatTitleControls();
}

function applyConversationTitleUpdate(conversationId, title, updatedAt) {
  const id = String(conversationId || '').trim();
  const nextTitle = String(title || '').trim();
  if (!id || !nextTitle) return;
  const existing = conversations[id] || { id, archived: false, messageCount: 0 };
  conversations[id] = {
    ...existing,
    title: nextTitle,
    updatedAt: String(updatedAt || existing.updatedAt || new Date().toISOString()),
  };
  if (currentConvId === id) {
    const titleEl = document.getElementById('chat-title');
    if (titleEl) titleEl.textContent = nextTitle;
    syncSessionDocumentTitle();
  }
  renderConvList();
}

function applyConversationWorkspaceRootUpdate(payload = {}) {
  const conversationId = String(payload.conversationId || '').trim();
  if (!conversationId) return;
  const existing = conversations[conversationId] || { id: conversationId, archived: false, messageCount: 0 };
  const previousCurrentPath = String(existing.currentWorkspaceRootPath || '').trim();
  // A relaunch into a new CWD must not keep the old runtime root alive through
  // the `existing` fallback: the payload is the post-relaunch truth.
  const nextRuntimePath = Object.prototype.hasOwnProperty.call(payload, 'runtimeWorkspaceRootPath')
    ? String(payload.runtimeWorkspaceRootPath || '').trim()
    : String(existing.runtimeWorkspaceRootPath || '').trim();
  const nextRuntimeName = Object.prototype.hasOwnProperty.call(payload, 'runtimeWorkspaceRootName')
    ? String(payload.runtimeWorkspaceRootName || '').trim()
    : String(existing.runtimeWorkspaceRootName || '').trim();
  conversations[conversationId] = {
    ...existing,
    configuredWorkspaceRootPath: String(payload.configuredWorkspaceRootPath || existing.configuredWorkspaceRootPath || '').trim() || null,
    configuredWorkspaceRootName: String(payload.configuredWorkspaceRootName || existing.configuredWorkspaceRootName || '').trim() || null,
    runtimeWorkspaceRootPath: nextRuntimePath || null,
    runtimeWorkspaceRootName: nextRuntimeName || null,
    currentWorkspaceRootPath: String(payload.currentWorkspaceRootPath || existing.currentWorkspaceRootPath || '').trim() || null,
    currentWorkspaceRootName: String(payload.currentWorkspaceRootName || existing.currentWorkspaceRootName || '').trim() || null,
  };
  if (currentConvId !== conversationId) return;
  syncChatHeaderWorkspaceLabel();
  const nextCurrentPath = String(conversations[conversationId].currentWorkspaceRootPath || '').trim();
  const rootChanged = nextCurrentPath.toLowerCase() !== previousCurrentPath.toLowerCase();
  if (rootChanged) {
    resetWorkspaceRepoBrowserForRootChange();
  } else if (repoBrowserState.activeRoot === 'workspace' && repoBrowserState.open) {
    // Same root: refresh through the restoring path so open folders and the
    // current selection survive.
    refreshRepoBrowser();
  }
}

async function submitChatTitleEditor() {
  const convId = String(chatTitleEditingConversationId || currentConvId || '').trim();
  if (!convId) return;
  const { input } = getChatTitleElements();
  const nextTitle = String(input?.value || '').replace(/[\r\n]+/g, ' ').trim();
  if (!nextTitle) {
    setModelBanner(`⚠️ ${t('app.title.empty', 'Conversation title cannot be empty.')}`);
    input?.focus();
    return;
  }
  if (nextTitle.length > CHAT_TITLE_MAX_LENGTH) {
    setModelBanner(`⚠️ ${t('app.title.tooLong', 'Conversation title must be {max} characters or fewer.', { max: String(CHAT_TITLE_MAX_LENGTH) })}`);
    input?.focus();
    return;
  }

  const result = await updateConversationTitle(convId, nextTitle);
  if (!result) {
    alert(t('app.title.updateFailed', 'Failed to update conversation title'));
    return;
  }

  applyConversationTitleUpdate(result.conversationId || convId, result.title || nextTitle, result.updatedAt);
  closeChatTitleEditor();
}


initSocketHandlers({
  refreshCurrentView,
  refreshSessionWorkerStatus,
  refreshModelCatalog,
  updateModelCatalogState,
  reconcileOpenModelVariantModal,
  openSelectModelsModal,
  applyConversationWorkspaceRootUpdate,
  applyConversationTitleUpdate,
  syncChatTitleControls,
  applyConversationPreferencesForConversation,
  askRelayForPreferences,
  applyOpenAISettingsState,
  applyClaudeSettingsState,
  applyGrokSettingsState,
  applyCursorSettingsState,
  applyDeepSeekSettingsState,
  applyClaudeApiSettingsState,
});

initCwdPicker({
  applyConversationWorkspaceRootUpdate,
  refreshSessionWorkerStatus,
});

initActionConfirmations({
  lockChatActionsMenuShield,
  closeChatActionsMenu,
  syncQueueStatusMenuEntry,
  refreshSessionWorkerStatus,
  exposeOnWindow: false,
});
// The composer's model list of a cloud conversation comes from the Claude
// Cloud settings, which load (and change) independently of the catalog.
function refreshClaudeCloudComposerModels() {
  if (isSharedReaderMode()) return;
  if (normalizeModelSelectorProviderType(activeComposerProviderType()) !== CLAUDE_CLOUD_PROVIDER) return;
  const select = document.getElementById('model-select');
  // Without a healthy catalog there is nothing to rebuild from (and a rebuild
  // would raise the metadata blocker); the next catalog load builds the list
  // with whatever settings have arrived by then.
  if (!select || !isModelMetadataHealthy()) return;
  // Dropping the scope makes syncAutoModelAvailability rebuild the options.
  delete select.dataset.providerScope;
  syncAutoModelAvailability();
}

function showAuthGate(error = '') {
  document.getElementById('auth-gate').style.display = 'flex';
  document.getElementById('app').classList.remove('visible');
  showAuthError(error);
  // Opened from a paired relay's Inbox (?answer=): say what signing in is for.
  const context = document.getElementById('auth-context');
  if (context) {
    const text = answerThereSignInHint(window.location.href, window.__COPILOT_APP_CONFIG?.relayName);
    context.textContent = text;
    context.hidden = !text;
  }
  // The start screen hands its logo over to the box first (installed app);
  // focusing earlier would open the keyboard and move the box under it.
  const focusToken = () => document.getElementById('token-input')?.focus();
  const handover = window.__startupSplash?.toAuth?.();
  if (handover && window.__startupSplash.animated) void handover.then(focusToken);
  else focusToken();
}

// Runs before anything reads MODEL_STORAGE_KEY so the first load after an
// upgrade already sees the model the user last picked in the New Chat modal.
function migrateLegacyModelStorageKey() {
  try {
    const legacy = String(localStorage.getItem(LEGACY_MODEL_STORAGE_KEY) || '').trim();
    if (!legacy) return;
    if (!String(localStorage.getItem(MODEL_STORAGE_KEY) || '').trim()) {
      localStorage.setItem(MODEL_STORAGE_KEY, legacy);
    }
    localStorage.removeItem(LEGACY_MODEL_STORAGE_KEY);
  } catch {}
}

async function initApp() {
  migrateLegacyModelStorageKey();
  initClientDiagnostics();
  installExternalLinkPolicy({ onFallback: showExternalLinkFallback });
  const sharedMode = isSharedReaderMode();
  // Files by path load natively with a file capability (`k`), asked for
  // with the session's key; a shared page has no session to ask with.
  configureFileCapabilities({
    base: BASE,
    mint: (urls) => apiFetch('/api/files/capability', { method: 'POST', body: JSON.stringify({ urls }) }),
  });
  if (!sharedMode) installFileCapabilityPolicy();
  appSharedMode = sharedMode;
  initNetworkLifecycleHandling();
  setForegroundNetworkWorkEnabled(document.visibilityState === 'visible');
  initTheme();
  initScrollbarHover();
  initThemeMenuToggle();
  initFontScaling();
  if (!sharedMode) {
    clearLegacyKnownCwdHistoryStorage();
  }
  syncPwaVersionMenuEntry();
  syncQueueStatusMenuEntry();
  if (!sharedMode) syncAboutMenuLabel();
  if (!sharedMode) {
    syncSuspendHostVisibility();
    syncScrollOnSendToggle();
    syncThoughtsExpandedToggle();
    syncLiveActivityCapSlider();
    syncStreamViewToggle();
    syncWindowRetentionSlider();
    initHostSuspendUi();
    initUsageLimitUi();
    // After a switch the chat's provider changed: its model list, lock note
    // and list pill follow.
    initClaudeBillingToggle({
      isSharedReaderMode,
      onConversationProviderChanged: (conversationId) => {
        if (conversationId === currentConvId) syncAutoModelAvailability();
        renderConvList();
      },
    });
    // The ⚙ panel and the label row above the message box.
    initComposerSettings({ isSharedReaderMode, showContext, readToolsOff: () => contextToolsOffCount(currentConvId) });
    // A phone turned sideways: its typing mode folds the label row, with the
    // task chip in it, into floating buttons while the keyboard is up.
    initPhoneLandscape({ isSharedReaderMode });
  }
  setupViewportTracking();
  bindChatSelectionGuard();
  chatSelectionGuard.onRelease(() => {
    flushDeferredMessageRender();
    pollAuthenticatedCurrentConversationLive().catch(() => {});
  });
  window.addEventListener('pagehide', () => {
    stopSharedModeTimers();
    // The direct flush below can be killed mid-flight by the browser; the
    // queued copy survives and is replayed by Background Sync. If the direct
    // write wins, the replay hits a draft version conflict and is dropped.
    if (!appSharedMode) {
      void enqueueDraftFlushForBackgroundSync(currentConvId, {
        afterPendingSend: isConversationDraftHeldBySend(currentConvId),
      });
    }
    void flushConversationDraft(currentConvId);
  });
  // The start screen lies over the app and leaves once its animation is done.
  void window.__startupSplash?.finish?.();
  document.getElementById('auth-gate').style.display = 'none';
  document.getElementById('app').classList.add('visible');
  initSidebarLayout();
  const chatActionsMenuBtn = document.getElementById('chat-actions-menu-btn');
  bindTapAction(chatActionsMenuBtn, (event) => {
    event.preventDefault();
    event.stopPropagation();
    toggleChatActionsMenu();
  });
  // Header buttons and their ︙ twins (Check Usage among them), and the
  // passes that decide which of them fit.
  initHeaderPriorityActions({ sharedMode });
  if (!sharedMode) {
    const chatMenuEditBtn = document.getElementById('chat-menu-edit-title');
    bindMenuAction(chatMenuEditBtn, (event) => {
      event.preventDefault();
      event.stopPropagation();
      lockChatActionsMenuShield(350);
      closeChatActionsMenu();
      openChatTitleEditor();
    });
    // Phone landscape hides the meta line: these stand in for its chips and
    // do what a tap on the chip does. The lists open under ︙, the chip
    // having no box to hang from.
    const metaChipAction = (id, run) => bindMenuAction(document.getElementById(id), (event) => {
      event.preventDefault();
      event.stopPropagation();
      lockChatActionsMenuShield(350);
      closeChatActionsMenu();
      run();
    });
    metaChipAction(CHAT_ACTIONS_MENU_META_CHIP_IDS.watching, () => {
      openRelayWatchPanel({ anchor: document.getElementById('chat-actions-menu-btn') });
    });
    metaChipAction(CHAT_ACTIONS_MENU_META_CHIP_IDS.schedules, () => {
      openRelaySchedulePanel({ anchor: document.getElementById('chat-actions-menu-btn') });
    });
    metaChipAction(CHAT_ACTIONS_MENU_META_CHIP_IDS.origin, () => {
      const origin = conversationOriginMenuEntry();
      if (origin) void openOriginConversation(null, { dataset: { originConversationId: origin.conversationId } });
    });
    const chatMenuCompactBtn = document.getElementById('chat-menu-compact');
    if (chatMenuCompactBtn && !chatMenuCompactBtn.hidden && !chatMenuCompactBtn.disabled) {
      bindMenuAction(chatMenuCompactBtn, (event) => {
        event.preventDefault();
        event.stopPropagation();
        lockChatActionsMenuShield(350);
        closeChatActionsMenu();
        compactCurrentConversation().catch((error) => {
          alert(error?.message || t('app.menu.compactFailed', 'Failed to compact conversation'));
        });
      });
    }
    // "Session group…": the picker for the open conversation, reachable on
    // the phone with the drawer closed.
    bindMenuAction(document.getElementById('chat-menu-group'), (event) => {
      event.preventDefault();
      event.stopPropagation();
      lockChatActionsMenuShield(350);
      closeChatActionsMenu();
      const convId = String(currentConvId || '').trim();
      if (convId) openConversationGroupPicker(convId);
    });
    const chatMenuArchiveBtn = document.getElementById('chat-menu-archive');
    bindMenuAction(chatMenuArchiveBtn, (event) => {
      event.preventDefault();
      event.stopPropagation();
      lockChatActionsMenuShield(350);
      closeChatActionsMenu();
      const convId = String(currentConvId || '').trim();
      if (!convId) return;
      const archived = conversations[convId]?.archived === true;
      void (archived ? unarchiveConv(null, convId) : archiveConv(null, convId));
    });
    const chatMenuShareConversationBtn = document.getElementById('chat-menu-share-conversation');
    bindMenuAction(chatMenuShareConversationBtn, (event) => {
      event.preventDefault();
      event.stopPropagation();
      lockChatActionsMenuShield(350);
      closeChatActionsMenu();
      const convId = String(currentConvId || '').trim();
      if (!convId) {
        showTransientRelayNotice(t('app.history.selectConversation', 'Select a conversation first.'));
        return;
      }
      createConversationShareLink(convId).then(async (result) => {
        const shareUrl = String(result?.shareUrl || '').trim();
        if (!shareUrl) {
          showTransientRelayNotice(result?.error || t('app.share.createFailed', 'Could not create share link.'));
          return;
        }
        const copied = await copyTextToClipboard(shareUrl);
        showTransientRelayNotice(copied ? t('app.share.copied', 'Share link copied to clipboard.') : shareUrl);
        void refreshShares().catch(() => {});
      }).catch((error) => {
        showTransientRelayNotice(error?.message || t('app.share.createFailed', 'Could not create share link.'));
      });
    });
    // "Stop sharing": only shown while the open conversation has a live link.
    bindMenuAction(document.getElementById('chat-menu-stop-sharing'), (event) => {
      event.preventDefault();
      event.stopPropagation();
      lockChatActionsMenuShield(350);
      closeChatActionsMenu();
      const convId = String(currentConvId || '').trim();
      if (!convId) return;
      openStopSharingConfirmation(convId, conversations[convId]?.title || '');
    });
    const chatMenuPreviewSharedBtn = document.getElementById('chat-menu-preview-shared');
    bindMenuAction(chatMenuPreviewSharedBtn, (event) => {
      event.preventDefault();
      event.stopPropagation();
      lockChatActionsMenuShield(350);
      closeChatActionsMenu();
      const convId = String(currentConvId || '').trim();
      if (!convId) {
        showTransientRelayNotice(t('app.history.selectConversation', 'Select a conversation first.'));
        return;
      }
      // Never creates a share link: the preview reads through the owner's route.
      window.open(`${BASE}/share-preview/${encodeURIComponent(convId)}`, '_blank', 'noopener');
    });
    const chatMenuRefreshHistoryBtn = document.getElementById('chat-menu-refresh-history');
    if (chatMenuRefreshHistoryBtn && !chatMenuRefreshHistoryBtn.hidden && !chatMenuRefreshHistoryBtn.disabled) {
      bindMenuAction(chatMenuRefreshHistoryBtn, (event) => {
        event.preventDefault();
        event.stopPropagation();
        lockChatActionsMenuShield(350);
        closeChatActionsMenu();
        runConversationHistoryRefresh({ source: 'menu' }).catch(() => {});
      });
    }
    const chatMenuSelectModelsBtn = document.getElementById('chat-menu-select-models');
    bindMenuAction(chatMenuSelectModelsBtn, (event) => {
      event.preventDefault();
      event.stopPropagation();
      lockChatActionsMenuShield(350);
      closeChatActionsMenu();
      openSelectModelsModal().catch((error) => {
        alert(error?.message || t('app.selectModels.openFailed', 'Failed to open model selector'));
      });
    });
    const chatMenuChangeCwdBtn = document.getElementById('chat-menu-change-cwd');
    bindMenuAction(chatMenuChangeCwdBtn, (event) => {
      event.preventDefault();
      event.stopPropagation();
      lockChatActionsMenuShield(350);
      closeChatActionsMenu();
      openChangeCwdModal();
    });
    const chatMenuGitChangesBtn = document.getElementById('chat-menu-git-changes');
    bindMenuAction(chatMenuGitChangesBtn, (event) => {
      event.preventDefault();
      event.stopPropagation();
      lockChatActionsMenuShield(350);
      closeChatActionsMenu();
      openGitChangesModal();
    });
    const chatMenuOpenCloudSessionBtn = document.getElementById('chat-menu-open-cloud-session');
    bindMenuAction(chatMenuOpenCloudSessionBtn, (event) => {
      event.preventDefault();
      event.stopPropagation();
      lockChatActionsMenuShield(350);
      closeChatActionsMenu();
      openCurrentCloudSession(showExternalLinkFallback);
    });
    // The global Media view: every session's pictures, in the transcript's place.
    bindMenuAction(document.getElementById('chat-menu-media'), (event) => {
      event.preventDefault();
      event.stopPropagation();
      lockChatActionsMenuShield(350);
      closeChatActionsMenu();
      void window.toggleMediaView();
    });
    const chatMenuSettingsBtn = document.getElementById('chat-menu-settings');
    bindMenuAction(chatMenuSettingsBtn, (event) => {
      event.preventDefault();
      event.stopPropagation();
      lockChatActionsMenuShield(350);
      closeChatActionsMenu();
      openSettingsModal();
    });
    const chatMenuAboutBtn = document.getElementById('chat-menu-about');
    bindMenuAction(chatMenuAboutBtn, (event) => {
      event.preventDefault();
      event.stopPropagation();
      lockChatActionsMenuShield(350);
      closeChatActionsMenu();
      void showAbout();
    });
    const chatMenuRestartRelayBtn = document.getElementById('chat-menu-restart-relay');
    bindMenuAction(chatMenuRestartRelayBtn, (event) => {
      event.preventDefault();
      event.stopPropagation();
      lockChatActionsMenuShield(350);
      closeChatActionsMenu();
      openRestartRelayConfirmation();
    });
    const chatMenuEmptyQueueBtn = document.getElementById('chat-menu-empty-queue');
    bindMenuAction(chatMenuEmptyQueueBtn, (event) => {
      event.preventDefault();
      event.stopPropagation();
      openEmptyQueueConfirmation();
    });
    const chatMenuKillBtn = document.getElementById('chat-menu-kill-session');
    bindMenuAction(chatMenuKillBtn, (event) => {
      event.preventDefault();
      event.stopPropagation();
      lockChatActionsMenuShield(350);
      closeChatActionsMenu();
      openKillSessionConfirmation();
    });
  }
  const sidebarToggleBtn = document.getElementById('sidebar-toggle');
  bindTapAction(sidebarToggleBtn, (event) => {
    event.preventDefault();
    event.stopPropagation();
    toggleSidebar();
  });
  if (!window.__chatActionsMenuBound) {
    window.__chatActionsMenuBound = true;
    document.addEventListener('click', (event) => {
      const menuWrap = document.getElementById('chat-actions-menu-wrap');
      if (!menuWrap) return;
      if (menuWrap.contains(event.target)) return;
      closeChatActionsMenu();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      closeChatActionsMenu();
    });
  }
  const chatTitleEditor = document.getElementById('chat-title-editor');
  if (chatTitleEditor && chatTitleEditor.dataset.bound !== '1') {
    chatTitleEditor.dataset.bound = '1';
    chatTitleEditor.addEventListener('submit', (event) => {
      event.preventDefault();
      submitChatTitleEditor().catch((error) => {
        alert(error?.message || t('app.title.updateFailed', 'Failed to update conversation title'));
      });
    });
  }
  const chatTitleInput = document.getElementById('chat-title-input');
  if (chatTitleInput && chatTitleInput.dataset.bound !== '1') {
    chatTitleInput.dataset.bound = '1';
    chatTitleInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeChatTitleEditor();
      }
    });
  }
  const chatTitleCancelBtn = document.getElementById('chat-title-cancel-btn');
  if (chatTitleCancelBtn && chatTitleCancelBtn.dataset.bound !== '1') {
    chatTitleCancelBtn.dataset.bound = '1';
    chatTitleCancelBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      closeChatTitleEditor();
    });
  }
  if (sharedMode) {
    initFullscreenButton();
    initConversationHistoryLazyLoading();
    initBubbleActionHandlers();
    initMessageScrollPersistence();
    initTranscriptJumpToBottom();
    initSubagentViewer();
    syncChatTitleControls();
    await initSharedConversationReader();
    return;
  }
  initAutoCompactWindowControl();
  initThinkingControl();
  initAttributionControl();
  initAgentSessionsControl();
  initModeSelector();
  initModelSelector();
  initReasoningSelector();
  initContextTierSelector();
  const modelMetadataRetryBtn = document.getElementById('model-metadata-retry-btn');
  if (modelMetadataRetryBtn && modelMetadataRetryBtn.dataset.bound !== '1') {
    modelMetadataRetryBtn.dataset.bound = '1';
    modelMetadataRetryBtn.addEventListener('click', () => {
      void retryModelMetadataRefresh();
    });
  }
  syncModelMetadataBlocker();
  initQuestionsPanel(); // Before any wait: the Inbox's "open" of an ask needs 📓's hooks.
  const pushConversationId = consumePushConversationDeepLink(); // Also before any wait: the address follows the person's open.
  const settingsLink = consumeSettingsDeepLink();
  const status = await refreshWorkspaceRootHints();
  syncQueueStatusMenuEntry(status);
  setSessionWorkerStatesFromStatusPayload(status?.sessionWorker || null);
  const openAISettings = await refreshOpenAISettingsState();
  const cursorSettings = await refreshCursorSettingsState();
  const grokSettings = await refreshGrokSettingsState();
  // Loaded here for provider readiness: whether any provider can run a chat
  // decides what the empty screen, New Chat and the composer offer.
  const claudeSettings = await refreshClaudeSettingsState();
  // null on a relay without DeepSeek: not offered, as for Claude Cloud.
  const deepseekSettings = await refreshDeepSeekSettingsState();
  // The same for Claude API; its state also decides the composer's billing toggle.
  const claudeApiSettings = await refreshClaudeApiSettingsState();
  updateProviderReadinessInputs({
    openai: openAISettings || null,
    cursor: cursorSettings || null,
    grok: grokSettings || null,
    claude: claudeSettings || null,
    deepseek: deepseekSettings || null,
    claudeApi: claudeApiSettings || null,
  });
  // Not awaited: only a Claude Cloud conversation needs it (its model list),
  // and the subscription below rebuilds that list when the answer arrives. A
  // relay without the provider answers nothing and nothing changes.
  subscribeClaudeCloudSettings(refreshClaudeCloudComposerModels);
  // The bridge providers: not awaited either; each read feeds provider readiness itself.
  void refreshModelBridgeSettingsStates();
  void refreshClaudeCloudSettingsState().then((state) => {
    updateProviderReadinessInputs({ claudeCloud: state || null });
  });
  // Not awaited either: a provider whose SDK failed to install is not ready,
  // and the read passes the snapshot to provider readiness itself. A missing
  // answer changes nothing.
  void refreshAgentSdkRows();
  await refreshModelCatalog(true);
  initFullscreenButton();
  initInstallButton();
  syncRefreshHistoryMenuState();
  initChatTitleCopy();
  initEmojiPicker();
  initSlashAutocomplete();
  initMentionAutocomplete();
  initConversationListLazyLoading();
  initConversationFilter();
  initConversationHistoryLazyLoading();
  initBubbleActionHandlers();
  initMessageScrollPersistence();
  initTranscriptJumpToBottom({ loadEnd: loadCurrentConversationEnd });
  initComposerAttachmentInput();
  initMessageSearchView({ openConversation });
  initSubagentViewer();
  initTaskConsole();
  initWorkerLogView({ closeMenu: () => { lockChatActionsMenuShield(350); closeChatActionsMenu(); } });
  initPinnedMessagesView({
    openConversation,
    focusMessage: focusConversationMessageById,
    syncRenderedPinState,
  });
  initHiddenMessagesView({ syncRenderedShareVisibility });
  initGitChangesView();
  syncChatTitleControls();
  // A provider turned on or off (a Settings save, a catalog change) redraws
  // the empty screen and the composer without a reload.
  subscribeProviderReadiness(() => {
    renderNoConversationState();
    syncComposerButtonState();
    syncComposerPlaceholder();
  });
  connectSocket();
  startRelayConnectionWatchdog();
  startDeviceVisibilityHeartbeat();
  startRelayQuestionPolling();
  startRelayBoardPolling();
  startSessionWorkerStatusPolling();
  startLiveConversationPolling();
  initPushNotificationClientHooks();
  // Browsers without Background Sync replay the outbox from the page instead.
  void initOutboxFallbackReplay();
  // The security notices (a new relay token recommended, the token changed
  // outside OAR, new sign-ins): the person's own page only, never a shared
  // view. Asked for before a conversation opens, so their row is in place
  // when the transcript is first laid out instead of pushing it down a
  // moment later; a slow answer does not hold the start up for long.
  await Promise.race([
    startSecurityNotices().catch(() => []),
    new Promise((resolve) => { setTimeout(resolve, SECURITY_NOTICES_START_WAIT_MS); }),
  ]);
  await loadConversations({ openLast: !pushConversationId });
  // The sidebar's "watched" badges follow the subscriptions.
  onRelayEventSubscriptionsChanged(() => renderConvList());
  void loadRelayEventSubscriptions();
  // The sidebar's "scheduled" markers follow the schedules.
  onRelaySchedulesChanged(() => renderConvList());
  void loadRelaySchedules();
  // The Inbox's count, and the cards of questions that don't block.
  startInbox();
  startProjectsView();
  startPipelinesView();
  if (pushConversationId && !conversationOpenedByPerson()) await openConversation(pushConversationId, { history: 'replace', automatic: true }).catch(() => {});
  await loadRelayQuestions(currentConvId);
  await loadRelayBoards();
  updateCompactButton();
  // Nothing opened (fresh client, fresh relay, a last conversation that is
  // gone): the static markup gives way to the real empty screen.
  renderNoConversationState();
  syncComposerButtonState();
  syncComposerPlaceholder();
  // A phone shows no keyboard for this focus, but the next tap that keeps it
  // (the transcript's ⌄) would raise one.
  if (shouldAutofocusComposerOnLoad({
    coarsePointer: !!window.matchMedia?.('(pointer: coarse)')?.matches,
    phoneLayout: isMobileComposerViewport(),
  })) {
    document.getElementById('msg-input').focus();
  }
  // Links that open UI over the app: Settings at a tab, a question to answer
  // (a popup from a paired relay's Inbox), or a project's page (projects-ui.js:
  // a paired relay's "Open there"; the session opened above is its way back).
  openSettingsDeepLink(settingsLink);
  void startAnswerThereFromLocation();
  void openProjectFromAddress();
  void openPipelineFromAddress();
}

async function doAuth() {
  const tokenInput = document.getElementById('token-input');
  const val = tokenInput.value.trim() || getTokenFromUrl();
  if (!val) return showAuthError(t('app.auth.enterToken', 'Please enter a token'));
  const result = await verifyToken(val);
  if (result?.ok) {
    setToken('');
    tokenInput.value = '';
    // Signed in again after "This browser was signed out": start afresh.
    if (appStartedOnce) {
      window.location.reload();
      return;
    }
    await startAppWithErrorHandling();
  } else {
    showAuthError(resolveAuthErrorMessage(result));
  }
}

async function bootstrap() {
  if (ensureTrailingSlashPath()) return;
  const sharedMode = isSharedReaderMode();
  // The preview runs in the owner's own browser: their app's service worker
  // (and its push subscription) stays.
  if (sharedMode && !IS_SHARE_PREVIEW && navigator.serviceWorker?.getRegistrations) {
    navigator.serviceWorker.getRegistrations()
      .then((registrations) => Promise.all(registrations.map((registration) => registration.unregister().catch(() => false))))
      .catch(() => {});
  }
  if (!sharedMode) {
    registerPwaShell();
    initInstallButton();
  }
  if (sharedMode) {
    await startAppWithErrorHandling();
    return;
  }
  onSignedOut(handleSignedOut);
  const urlToken = getTokenFromUrl() || getSignInCodeFromUrl();
  if (urlToken) stripTokenFromUrl();
  // Back and forward walk the sessions opened, and back closes an open
  // overlay first (session-history.mjs).
  initSessionHistory({
    openConversation,
    openSidebar,
    closeSidebar,
    closeComposerSettings,
    closeChatActionsMenu,
    closeSummaryModal,
    closeSettingsModal,
    closeMessageSearchModal,
    closeRepoBrowser,
    closeNewConversationModelModal,
    // Leaving the Inbox goes back to the conversation it was opened from.
    // Opened from Status it stored none: `returnTo` is the session history stands on.
    closeInboxView: ({ returnTo = '' } = {}) => { if (isInboxViewActive()) void toggleInboxView({ returnTo }); },
    closeMediaView: ({ returnTo = '' } = {}) => { if (isMediaViewActive()) void toggleMediaView({ returnTo }); },
    // Projects likewise (main-views.js installs its button).
    closeProjectsView,
    closePipelinesView,
    closeChangeCwdMenu: () => closeChangeCwdMenu({ focusTrigger: true }),
    closeGitChangesModal,
    closeGitDiffViewer,
    closeAnnotateEditor,
    closeRelayWatchPanel,
    closeQuestionsPanel,
    closeRelaySchedulePanel,
    closeEmojiPicker,
  });
  // In the installed app the system back button must never close the app;
  // a tab keeps its own back button. After the token is gone from the
  // address, so the entries the guard lays down carry the clean one.
  armBackGuardOnFirstInteraction({
    history: window.history,
    enabled: isInstalledAppMode(),
    target: window,
    onFloor: () => showTransientRelayNotice(t('app.backGuard.pressAgain', 'Press back again to close the app'), 2500),
    entryAgain: sessionHistoryEntryAgain,
  });
  // Armed after the guard: on a phone the session list lies above its floor.
  armSessionHistoryOnFirstInteraction(window);
  const persistedToken = consumeLegacyPersistedAuthToken();
  const bootstrapToken = String(urlToken || persistedToken || '').trim();
  const existingSession = await verifyExistingSession(bootstrapToken);
  if (existingSession?.ok) {
    setToken('');
    // Once after start: a session made without this browser's device id
    // (an old browser's upgrade) learns it.
    await startAppWithErrorHandling(announceDeviceId);
    return;
  }
  if (bootstrapToken) {
    setToken('');
    document.getElementById('token-input').value = '';
    showAuthGate(resolveAuthErrorMessage(existingSession));
    return;
  }
  // The cookie this browser had no longer counts (signed out elsewhere,
  // expired, or the relay token was replaced), or it came without its
  // session key (site data cleared): signed out, never a new key for it.
  const signedOutCode = ['AUTH_SIGNED_OUT', 'AUTH_SESSION_PROOF'].includes(existingSession?.payload?.code);
  showAuthGate(signedOutCode ? signedOutMessage() : '');
}

window.updateTheme = updateTheme;
window.updateFontScaleFromSelect = updateFontScaleFromSelect;
window.updatePwaAppName = updatePwaAppName;
window.updateDefaultSessionWorkspaceRootSetting = updateDefaultSessionWorkspaceRootSetting;
window.saveOpenAISettings = saveOpenAISettings;
window.removeOpenAISettings = removeOpenAISettings;
window.toggleOpenAIProvider = toggleOpenAIProvider;
window.saveClaudeSettings = saveClaudeSettings;
window.toggleClaudeProvider = toggleClaudeProvider;
window.startClaudeRelogin = startClaudeRelogin;
window.submitClaudeLoginCodeFromInput = submitClaudeLoginCodeFromInput;
window.handleClaudeLoginCodeKey = handleClaudeLoginCodeKey;
window.cancelClaudeRelogin = cancelClaudeRelogin;
window.copyClaudeLoginUrl = copyClaudeLoginUrl;
window.openClaudeLogoutConfirmation = openClaudeLogoutConfirmation;
window.confirmClaudeLogout = confirmClaudeLogout;
window.startGrokSignIn = startGrokSignIn;
window.cancelGrokSignIn = cancelGrokSignIn;
window.copyGrokLoginUrl = copyGrokLoginUrl;
window.openGrokLogoutConfirmation = openGrokLogoutConfirmation;
window.confirmGrokLogout = confirmGrokLogout;
window.confirmCliInstall = confirmCliInstall;
window.runCliInstall = runCliInstall;
window.cancelCliInstallRun = cancelCliInstallRun;
window.updateAutoCheckSetting = updateAutoCheckSetting;
window.checkForUpdatesNow = checkForUpdatesNow;
window.applyAvailableUpdate = applyAvailableUpdate;
window.cancelRunningUpdate = cancelRunningUpdate;
window.dismissAvailableUpdate = dismissAvailableUpdate;
window.dismissUpdateOutcome = dismissUpdateOutcome;
window.saveDeepSeekSettings = saveDeepSeekSettings;
window.removeDeepSeekSettings = removeDeepSeekSettings;
window.toggleDeepSeekProvider = toggleDeepSeekProvider;
window.importDeepSeekUsageExport = importDeepSeekUsageExport;
window.saveClaudeApiSettings = saveClaudeApiSettings;
window.removeClaudeApiSettings = removeClaudeApiSettings;
window.toggleClaudeApiProvider = toggleClaudeApiProvider;
window.refreshClaudeApiModels = refreshClaudeApiModels;
window.openClaudeTabFromClaudeApi = openClaudeTabFromClaudeApi;
window.saveOpenAIApiSettings = saveOpenAIApiSettings;
window.toggleOpenAIApiProvider = toggleOpenAIApiProvider;
window.testOpenAIApiSettings = testOpenAIApiSettings;
window.refreshOpenAIApiModels = refreshOpenAIApiModels;
window.resetOpenAIApiLevers = resetOpenAIApiLevers;
window.toggleGrokProvider = toggleGrokProvider;
window.saveClaudeCloudSettings = saveClaudeCloudSettings;
window.toggleClaudeCloudProvider = toggleClaudeCloudProvider;
window.openClaudeCloudLoginTab = openClaudeCloudLoginTab;
window.saveCursorSettings = saveCursorSettings;
window.removeCursorSettings = removeCursorSettings;
window.saveCursorAllowanceSettings = saveCursorAllowanceSettings;
window.resetCursorAllowanceAccounting = resetCursorAllowanceAccounting;
window.saveCursorDashboardToken = saveCursorDashboardToken;
window.removeCursorDashboardToken = removeCursorDashboardToken;
window.saveGrokAllowanceSettings = saveGrokAllowanceSettings;
window.resetGrokAllowanceAccounting = resetGrokAllowanceAccounting;
window.toggleCursorProvider = toggleCursorProvider;
window.updateShowSuspendHostSetting = updateShowSuspendHostSetting;
window.updateScrollOnSendSetting = (enabled) => updateScrollOnSendSetting(enabled);
window.updateThoughtsExpandedSetting = (expanded) => updateThoughtsExpandedSetting(expanded);
window.updateStreamViewSetting = (on) => updateStreamViewSetting(on);
// The transcript and the live bubble take the other layout at once.
window.addEventListener(STREAM_VIEW_CHANGE_EVENT, () => refreshStreamViewLayout());
window.previewLiveActivityCap = (position) => previewLiveActivityCap(position);
window.updateLiveActivityCap = (position) => updateLiveActivityCap(position);
window.previewConversationWindowRetention = (position) => previewWindowRetention(position);
// A lower cap cuts the kept windows down now; the open conversation's is cut
// when it is left.
window.updateConversationWindowRetention = (position) => updateWindowRetention(position, {
  onChange: (cap) => conversationPayloadCache.trimAll(cap, loadConversationReadingAnchor, { except: currentConvId }),
});
window.updateWindowsAutostartMode = updateWindowsAutostartMode;
window.previewTurnCeilingSetting = previewTurnCeilingSetting;
window.updateTurnCeilingSetting = updateTurnCeilingSetting;
window.previewBackgroundTaskTimeoutSetting = previewBackgroundTaskTimeoutSetting;
window.updateBackgroundTaskTimeoutSetting = updateBackgroundTaskTimeoutSetting;
window.previewTaskStallMinutesSetting = previewTaskStallMinutesSetting;
window.updateTaskStallMinutesSetting = updateTaskStallMinutesSetting;
window.updateRestartResumeSettingFromToggle = updateRestartResumeSettingFromToggle;
window.updateSubagentRecordRetentionSetting = updateSubagentRecordRetentionSetting;
window.updateModelRefreshAutoSetting = updateModelRefreshAutoSetting;
window.updateModelRefreshIntervalSetting = updateModelRefreshIntervalSetting;
window.togglePushOnThisDevice = togglePushOnThisDevice;
window.updatePushPreferencesFromControls = updatePushPreferencesFromControls;
window.openSettingsModal = openSettingsModal;
window.closeSettingsModal = closeSettingsModal;
window.addRemoteRelayFromForm = addRemoteRelayFromForm;
window.showRemoteRelayTokenField = showRemoteRelayTokenField;
window.saveRemoteRelayPublicUrl = saveRemoteRelayPublicUrl;
window.toggleRemoteRelayInbound = toggleRemoteRelayInbound;
window.toggleAgentSessions = toggleAgentSessions;
window.previewAgentSessionsMaxWait = previewAgentSessionsMaxWait;
window.saveAgentSessionsMaxWait = saveAgentSessionsMaxWait;
window.doAuth = doAuth;
window.initApp = initApp;
window.connectSocket = connectSocket;
window.openSidebar = openSidebar;
window.closeSidebar = closeSidebar;
window.toggleSidebar = toggleSidebar;
window.showUsage = showUsage;
window.openChangeCwdModal = openChangeCwdModal;
window.confirmChangeCwd = confirmChangeCwd;
window.confirmChangeCwdAndLaunch = confirmChangeCwdAndLaunch;
window.showContext = showContext;
window.promptInstallApp = promptInstallApp;
window.toggleFullscreen = toggleFullscreen;
window.syncAutoModelAvailability = syncAutoModelAvailability;
window.openRepoBrowser = openRepoBrowser;
window.closeRepoBrowser = closeRepoBrowser;
window.loadRepoBrowserTree = loadRepoBrowserTree;
window.refreshRepoBrowser = refreshRepoBrowser;
window.initModeSelector = initModeSelector;
window.initModelSelector = initModelSelector;
window.refreshModelCatalog = refreshModelCatalog;
window.retryModelMetadataRefresh = retryModelMetadataRefresh;
window.isModelMetadataBlocked = () => (modelMetadataBlocked || !isModelMetadataHealthy()) && imageProviderFor(activeComposerProviderType()) !== 'qwen'; // a Qwen chat reads no catalog
window.saveSelectedModelsFromModal = saveSelectedModelsFromModal;
window.selectedModelValue = selectedModelValue;
window.selectedReasoningEffortValue = selectedReasoningEffortValue;
window.getPreferredModelSelection = () => selectedModelValue();
window.applyConversationPreferences = applyConversationPreferencesForConversation;
window.applyModelCatalogState = updateModelCatalogState;
window.updateCliStatus = updateCliStatus;
window.showAuthError = showAuthError;
window.registerPwaShell = registerPwaShell;
window.newConversation = newConversation;
window.confirmNewConversationModel = confirmNewConversationModel;
window.closeNewConversationModelModal = closeNewConversationModelModal;
window.deleteConv = deleteConv;
window.archiveConv = archiveConv;
window.openConversationGroupPicker = openConversationGroupPicker;
window.toggleConversationGroupFold = toggleConversationGroupFold;
window.toggleAllConversationGroupFolds = toggleAllConversationGroupFolds;
window.unarchiveConv = unarchiveConv;
window.toggleArchivedConversations = toggleArchivedConversations;
window.refreshNewConversationCloudRepoList = refreshNewConversationCloudRepoList;
window.openConversation = openConversation;
window.openOriginConversation = openOriginConversation;
// The Inbox and Status share the transcript's place: opening one leaves the other.
// Closed by its button, one opened from the other goes back to the session
// history stands on.
window.toggleStatusView = () => {
  if (!leaveViews('inbox', 'media', 'projects', 'pipelines')) return null;
  return toggleStatusView({ returnTo: sessionHistoryConversation() });
};
window.toggleInboxView = () => {
  if (!leaveViews('media', 'projects', 'pipelines')) return null;
  return toggleInboxView({ returnTo: sessionHistoryConversation() });
};
// The global Media view shares that place too.
window.toggleMediaView = () => toggleMediaView({
  returnTo: sessionHistoryConversation(),
  leaveOthers: () => leaveViews('inbox', 'status', 'projects', 'pipelines'),
});
window.refreshConversations = refreshConversations;
window.renderConvList = renderConvList;
window.handleAttachmentInput = handleAttachmentInput;
window.retryAttachmentUpload = retryAttachmentUpload;
window.removeAttachment = removeAttachment;
window.clearAttachments = clearAttachments;
window.openUploadedAttachmentViewer = openUploadedAttachmentViewer;
window.openAnnotateEditorForPending = openAnnotateEditorForPending;
window.openAnnotateEditorForPreview = openAnnotateEditorForPreview;
window.setFilePreviewMode = setFilePreviewMode;
window.toggleFilePreviewHtml = toggleFilePreviewHtml;
window.copyFilePreviewImage = copyFilePreviewImage;
window.closeFilePreview = closeFilePreview;
window.goBackFilePreview = goBackFilePreview;
window.openWorkspaceFilePreview = openWorkspaceFilePreview;
window.openWorkspaceFilePreviewFromRepo = openWorkspaceFilePreviewFromRepo;
window.setRepoBrowserRoot = setRepoBrowserRoot;
window.setRepoBrowserViewMode = setRepoBrowserViewMode;
window.toggleRepoBrowserHidden = toggleRepoBrowserHidden;
window.toggleRepoBrowserHeavy = toggleRepoBrowserHeavy;
window.focusRepoTree = focusRepoTree;
window.setRepoCurrentPath = setRepoCurrentPath;
window.startRepoNewFolder = startRepoNewFolder;
window.confirmRepoBrowserCwdPick = confirmRepoBrowserCwdPick;
window.toggleEmojiPicker = toggleEmojiPicker;
window.submitRelayQuestionChoice = submitRelayQuestionChoice;
window.submitRelayQuestionAnswer = submitRelayQuestionAnswer;
window.submitRelayQuestionMultiSelect = submitRelayQuestionMultiSelect;
window.submitRelayStructuredAnswer = submitRelayStructuredAnswer;
window.onRelayQuestionDraftInput = onRelayQuestionDraftInput;
window.onRelayQuestionMultiSelectChange = onRelayQuestionMultiSelectChange;
window.setRelayQuestionMultiMode = setRelayQuestionMultiMode;
window.handleRelayQuestionKey = handleRelayQuestionKey;
window.openPendingQuestionFromBanner = openPendingQuestionFromBanner;
window.submitRelayBoardAction = submitRelayBoardAction;
window.compactCurrentConversation = compactCurrentConversation;
window.sendMessage = sendMessage;
window.syncComposerButtonState = syncComposerButtonState;
window.syncComposerPlaceholder = syncComposerPlaceholder;
window.persistComposerAttachments = persistComposerAttachments;
window.appendMessage = appendMessage;
window.loadOlderConversationMessages = loadOlderConversationMessages;
window.handleKey = handleKey;
window.setImageEditTarget = setImageEditTarget;
window.clearImageEditTarget = clearImageEditTarget;
window.jumpToImageParent = jumpToImageParent;
window.autoResize = autoResize;
window.updateComposerSlashMenu = updateComposerSlashMenu;
window.closeSummaryModal = closeSummaryModal;
window.refreshSummaryModal = refreshSummaryModal;
window.renderSummaryModalContent = renderSummaryModalContent;
window.setSummaryModalLoading = setSummaryModalLoading;
window.openSummaryModal = openSummaryModal;
window.syncChatTitleControls = syncChatTitleControls;
window.closeChatActionsMenu = closeChatActionsMenu;
window.openSuspendHostConfirmation = openSuspendHostConfirmation;
window.confirmKillCurrentSession = confirmKillCurrentSession;
// The conversation list's context menu reaches these for the open conversation.
window.openKillSessionConfirmation = openKillSessionConfirmation;
window.openChatTitleEditor = openChatTitleEditor;
window.confirmRestartWebRelay = confirmRestartWebRelay;
window.confirmSuspendHost = confirmSuspendHost;
window.cancelQueuedHostSuspend = cancelQueuedHostSuspend;
window.confirmEmptyQueue = confirmEmptyQueue;
window.openMessageSearchModal = openMessageSearchModal;
window.closeMessageSearchModal = closeMessageSearchModal;
window.openGitChangesModal = openGitChangesModal;
window.closeGitChangesModal = closeGitChangesModal;
window.openGitDiffViewer = openGitDiffViewer;
window.closeGitDiffViewer = closeGitDiffViewer;
window.setGitDiffMode = setGitDiffMode;
window.copyExternalLinkUrl = copyExternalLinkUrl;
window.retryExternalLinkOpen = retryExternalLinkOpen;

window.addEventListener('copilot:external-link-fallback', (event) => {
  showExternalLinkFallback(event.detail?.url);
});

bootstrap();
