// SQLite schema DDL and upgrade migrations for the copilot-remote database.
//
// Extracted verbatim from server-runtime.mjs so tests can build a real replica
// of the production schema instead of hand-copying CREATE TABLE statements.
// applySchema(db) runs the exact same code path production boot uses: the
// CREATE TABLE IF NOT EXISTS block for fresh databases, then the ALTER TABLE
// upgrade sequence for existing ones. On a fresh :memory: database the ALTERs
// are all no-ops (every column already exists), so the end state is the true
// final schema either way.
import { rebuildRecentWorkspaceRootsTable } from './migrations/0002-recent-workspace-roots-path-key.mjs';
import { ensurePushSubscriptionsTable } from './migrations/0003-push-subscriptions.mjs';
import { migrateSteerSettleMarkers } from './migrations/0004-steer-settle-markers.mjs';
import { migrateRemoteRelays } from './migrations/0005-remote-relays.mjs';
import { migrateWorkspaceRootSettings } from './migrations/0006-workspace-root-settings.mjs';
import { migrateClaudeCloud } from './migrations/0007-claude-cloud.mjs';
import { migrateMessagePins } from './migrations/0008-message-pins.mjs';
import { migrateSubagentTimeline } from './migrations/0009-subagent-timeline.mjs';
import { migrateSubagentTimelinePruning } from './migrations/0010-subagent-timeline-pruning.mjs';
import { migrateRelayEventSubscriptions } from './migrations/0011-relay-event-subscriptions.mjs';
import { migrateCrossRelayEventSubscriptions } from './migrations/0012-cross-relay-event-subscriptions.mjs';
import { migratePreviews } from './migrations/0013-previews.mjs';
import { migrateConversationGroups } from './migrations/0014-conversation-groups.mjs';
import { migrateConversationGroupPosition } from './migrations/0015-conversation-group-position.mjs';
import { migrateShareAccessLog } from './migrations/0016-share-access-log.mjs';
import { migrateConversationHistoryIndexes } from './migrations/0017-conversation-history-indexes.mjs';
import { migrateBackgroundTaskRows } from './migrations/0018-background-task-rows.mjs';
import { migrateRelayEventSubscriptionOptions } from './migrations/0019-relay-event-subscription-options.mjs';
import { migrateConversationMayCreateSessions } from './migrations/0020-conversation-may-create-sessions.mjs';
import { migrateConversationGroupAgentMarks } from './migrations/0021-conversation-group-agent-marks.mjs';
import { migrateRelaySchedules } from './migrations/0022-relay-schedules.mjs';
import { migrateRelayAsks } from './migrations/0023-relay-asks.mjs';
import { migrateDeepSeekUsageTotals } from './migrations/0024-deepseek-usage-totals.mjs';
import { migrateDeepSeekUsageRequestsDaily } from './migrations/0025-deepseek-usage-requests-daily.mjs';
import { migrateDeepSeekUsageServedModels } from './migrations/0026-deepseek-usage-served-models.mjs';
import { migrateDeepSeekUsageCheckpointRuns } from './migrations/0027-deepseek-usage-checkpoint-runs.mjs';
import { migrateDeepSeekUsageCheckpointRequestRuns } from './migrations/0028-deepseek-usage-checkpoint-request-runs.mjs';
import { migrateDeepSeekBalanceRises } from './migrations/0029-deepseek-balance-rises.mjs';
import { migrateDeepSeekUsageActuals } from './migrations/0030-deepseek-usage-actuals.mjs';
import { migrateQueueProvider } from './migrations/0031-queue-provider.mjs';
import { migrateRuntimeSessionBillingSwitch } from './migrations/0032-runtime-session-billing-switch.mjs';
import { migrateClaudeApiUsageCheckpoints } from './migrations/0033-claude-api-usage-checkpoints.mjs';
import { migrateClaudeApiUsageTotals } from './migrations/0034-claude-api-usage-totals.mjs';
import { migrateConversationPlanOnly } from './migrations/0035-conversation-plan-only.mjs';
import { migrateTokenUsage } from './migrations/0036-token-usage.mjs';
import { migrateRelayAsksQueueId } from './migrations/0037-relay-asks-queue-id.mjs';
import { migrateTurnSeq } from './migrations/0038-turn-seq.mjs';
import { migrateMediaIndex } from './migrations/0039-media-index.mjs';
import { migrateImageSessionDefaults } from './migrations/0040-image-session-defaults.mjs';
import { migrateBrowserSessions } from './migrations/0041-browser-sessions.mjs';
import { migrateLateReplies } from './migrations/0042-late-replies.mjs';
import { migrateCopilotEnabled } from './migrations/0043-copilot-enabled.mjs';
import { migrateProjects } from './migrations/0044-projects.mjs';
import { migrateSessionProjectRef } from './migrations/0045-session-project-ref.mjs';
import { migrateProjectOutbox } from './migrations/0046-project-outbox.mjs';
import { migrateProjectFilings } from './migrations/0047-project-filings.mjs';
import { migrateProjectMoves } from './migrations/0048-project-moves.mjs';
import { migrateProjectMoveOffers } from './migrations/0049-project-move-offers.mjs';
import { migrateProjectUsage } from './migrations/0050-project-usage.mjs';
import { migrateBrowserLinks } from './migrations/0051-browser-links.mjs';
import { migrateSliceMerged } from './migrations/0052-project-slice-merged.mjs';
import { migratePlanStubs } from './migrations/0053-project-plan-stubs.mjs';
import { migrateBots } from './migrations/0054-bots.mjs';
import { migrateBotMessages } from './migrations/0055-bot-messages.mjs';
import { migrateOldChatModels, oldChatModelsLogLine } from './migrations/0056-old-chat-models.mjs';
import { migrateClaimReleases } from './migrations/0059-project-claim-releases.mjs';
import { migrateHeldAnswers } from './migrations/0060-relay-held-answers.mjs';
import { migratePipelines } from './migrations/0061-pipelines.mjs';
import { migratePipelineRuns } from './migrations/0062-pipeline-runs.mjs';
import { migratePipelineExecutors } from './migrations/0063-pipeline-executors.mjs';
import { migrateRelaySecrets } from './migrations/0064-relay-secrets.mjs';
import { migratePipelineTriggers } from './migrations/0066-pipeline-triggers.mjs';
import { migratePipelineFiles } from './migrations/0067-pipeline-files.mjs';
import { migrateGroupLinks } from './migrations/0068-project-group-links.mjs';
import { migrateConversationToolsPolicy } from './migrations/0070-conversation-tools-policy.mjs';
import { migratePipelineControls } from './migrations/0072-pipeline-controls.mjs';
import { migratePipelineAgentAccess } from './migrations/0073-pipeline-agent-access.mjs';
import { migrateQueueTurnStarted } from './migrations/0074-queue-turn-started.mjs';
import { migrateConversationTools } from './migrations/0075-conversation-tools.mjs';
import { migratePipelineScripts } from './migrations/0076-pipeline-scripts.mjs';
import { migrateRelaySecretDescription } from './migrations/0077-relay-secret-description.mjs';
import { migrateBotLinkMode } from './migrations/0078-bot-link-mode.mjs';
import { migrateSliceTarget } from './migrations/0079-project-slice-target.mjs';
import { migrateConversationKeepAwake } from './migrations/0080-conversation-keep-awake.mjs';
import { migratePipelineMaintainer } from './migrations/0081-pipeline-maintainer.mjs';
import { migrateMcpServers } from './migrations/0082-mcp-servers.mjs';
import { migrateDeepSeekFreeSearches } from './migrations/0083-deepseek-free-searches.mjs';
import { migrateReleaseGroups } from './migrations/0084-project-release-groups.mjs';
import { migratePipelineAgentEdits } from './migrations/0085-pipeline-agent-edits-keep.mjs';
import { migrateMcpAgentChanges } from './migrations/0086-mcp-agent-changes.mjs';
import { migrateRelaySecretMakers } from './migrations/0087-relay-secret-makers.mjs';
import { migratePipelineOrganizer } from './migrations/0088-pipeline-organizer.mjs';
import { migratePipelineOrgGroups } from './migrations/0089-pipeline-org-groups.mjs';
import { migratePipelineOrgAgentChanges } from './migrations/0090-pipeline-org-agent-changes.mjs';
import { STEP_SESSIONS_MCP_OFF_VERSION, migrateStepSessionsMcpOff, needsStepSessionsMcpOff } from './migrations/0091-step-sessions-mcp-off.mjs';
import { migrateMcpServerOwnerGate } from './migrations/0092-mcp-server-owner-gate.mjs';
import { migrateProjectBackfills } from './migrations/0094-project-backfills.mjs';
import { migratePipelineHookRunTokens } from './migrations/0096-pipeline-hook-run-tokens.mjs';
import { noteCopilotSwitchMigrationFailed } from './services/copilot-settings-service.mjs';
import { migrateImageConversationSchema } from './repositories/image-conversation-repository.mjs';

// Mirrors DEFAULT_RELAY_MODE in server-runtime.mjs; used only by the one-time
// legacy per-mode preference carry-over below.
const DEFAULT_RELAY_MODE = 'agent';

// The number of the newest migration file in server/migrations. applySchema
// stamps it into the database header (PRAGMA user_version), so an older OAR
// can tell that a newer one has written the database. 0 is a database no
// stamping OAR has opened yet.
export const SCHEMA_VERSION = 96;

export function readSchemaVersion(db) {
  return Number(db.pragma('user_version', { simple: true })) || 0;
}

// Read only, before anything writes: a database stamped newer than this OAR
// knows is refused (`refusal` is the line to log, exit 78). An unstamped or
// older one is migrated and stamped by applySchema as usual.
export function checkSchemaVersion(db) {
  const found = readSchemaVersion(db);
  if (found <= SCHEMA_VERSION) return { ok: true, found, known: SCHEMA_VERSION, refusal: null };
  return {
    ok: false,
    code: 'DB_SCHEMA_NEWER',
    found,
    known: SCHEMA_VERSION,
    refusal: `[data] Not starting (DB_SCHEMA_NEWER): this database was written by a newer OAR (schema ${found}, this OAR knows ${SCHEMA_VERSION}). Start the newer OAR, or restore a backup.`,
  };
}

// The start's check of a database that is there, through a read-only handle
// before anything opens it for writing (the WAL switch would rewrite the
// header of a newer database in rollback mode): the refusal line, or null.
// A database this cannot read is said; the open that follows checks it then
// (openRelayDatabase check), before its WAL switch.
export function newerSchemaRefusal(Database, dbPath, { logger = console } = {}) {
  let db;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    return checkSchemaVersion(db).refusal;
  } catch (error) {
    logger?.warn?.(`[data] The schema version of ${dbPath} could not be read read-only (${error?.code || error?.message || error}); it is checked once the database opens.`);
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

// Base DDL for a fresh database. Existing databases reach the same shape via
// the upgrade sequence in applySchema below.
export const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS conversations (
    id         TEXT PRIMARY KEY,
    title      TEXT NOT NULL,
    title_source TEXT NOT NULL DEFAULT 'auto',
    sdk_session_id TEXT,
    preferred_relay_mode TEXT,
    preferred_model TEXT,
    preferred_reasoning_effort TEXT,
    auto_compact_window INTEGER,
    thinking_enabled INTEGER,
    thinking_display TEXT,
    configured_workspace_root_path TEXT,
    runtime_workspace_root_path TEXT,
    archived   INTEGER NOT NULL DEFAULT 0,
    status     TEXT NOT NULL DEFAULT 'active',
    compacted_into TEXT,
    compacted_from TEXT,
    summary_seed TEXT,
    seed_pending INTEGER NOT NULL DEFAULT 0,
    draft_text TEXT,
    draft_updated_at TEXT,
    draft_updated_by_client_id TEXT,
    draft_attachments TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS messages (
    id              TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    role            TEXT NOT NULL,
    text            TEXT NOT NULL,
    model           TEXT,
    mode            TEXT,
    attachments     TEXT,
    model_requested TEXT,
    model_actual    TEXT,
    model_origin    TEXT,
    hidden_from_shares INTEGER NOT NULL DEFAULT 0,
    share_hidden_at TEXT,
    timestamp       TEXT NOT NULL,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, timestamp);

  CREATE TABLE IF NOT EXISTS queue (
    id                  TEXT PRIMARY KEY,
    conversation_id     TEXT NOT NULL,
    runtime_session_id  TEXT,
    is_new_conversation INTEGER NOT NULL DEFAULT 0,
    model               TEXT,
    model_variant_id    TEXT,
    reasoning_effort    TEXT,
    context_tier        TEXT,
    relay_mode          TEXT NOT NULL DEFAULT 'agent',
    text                TEXT NOT NULL,
    attachments         TEXT,
    status              TEXT NOT NULL DEFAULT 'pending',
    timestamp           TEXT NOT NULL,
    processing_at       TEXT,
    response_message_id TEXT,
    response            TEXT,
    retry_count         INTEGER NOT NULL DEFAULT 0,
    next_attempt_at     TEXT,
    owner_sdk_session_id TEXT,
    owner_assigned_at   TEXT,
    owner_lease_expires_at TEXT,
    owner_last_claimed_at TEXT,
    parked_at           TEXT,
    parked_target_session_id TEXT,
    parked_transaction_id TEXT,
    parked_reason       TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_queue_status ON queue(status, timestamp);

  CREATE TABLE IF NOT EXISTS message_usage_snapshots (
    response_message_id TEXT PRIMARY KEY,
    queue_message_id TEXT,
    conversation_id TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'live',
    stale INTEGER NOT NULL DEFAULT 0,
    premium_remaining REAL,
    premium_entitlement REAL,
    premium_used_percent REAL,
    premium_delta_used REAL,
    chat_remaining REAL,
    chat_entitlement REAL,
    chat_used_percent REAL,
    chat_delta_used REAL,
    plan_remaining REAL,
    plan_entitlement REAL,
    plan_used_percent REAL,
    plan_delta_used REAL,
    captured_at TEXT NOT NULL,
    FOREIGN KEY (response_message_id) REFERENCES messages(id) ON DELETE CASCADE,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_message_usage_conv_time ON message_usage_snapshots(conversation_id, captured_at DESC);
  CREATE INDEX IF NOT EXISTS idx_message_usage_queue_id ON message_usage_snapshots(queue_message_id);

  CREATE TABLE IF NOT EXISTS runtime_sessions (
    id              TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL UNIQUE,
    sdk_session_id  TEXT,
    strategy        TEXT NOT NULL DEFAULT 'isolated',
    runtime_key     TEXT NOT NULL,
    model           TEXT,
    provider_type   TEXT NOT NULL DEFAULT 'github',
    provider_model  TEXT,
    status          TEXT NOT NULL DEFAULT 'active',
    created_at      TEXT NOT NULL,
    last_used_at    TEXT NOT NULL,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_runtime_sessions_last_used ON runtime_sessions(last_used_at DESC);

  CREATE TABLE IF NOT EXISTS deleted_sdk_sessions (
    sdk_session_id TEXT PRIMARY KEY,
    deleted_at     TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sdk_delete_requests (
    sdk_session_id TEXT PRIMARY KEY,
    conversation_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    requested_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    processing_at TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    last_error TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_sdk_delete_requests_status
    ON sdk_delete_requests(status, requested_at, next_attempt_at);

  CREATE TABLE IF NOT EXISTS sdk_session_imports (
    sdk_session_id TEXT PRIMARY KEY,
    conversation_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    attempt_count INTEGER NOT NULL DEFAULT 0,
    started_at TEXT,
    completed_at TEXT,
    source_started_at TEXT,
    source_modified_at TEXT,
    updated_at TEXT NOT NULL,
    last_error TEXT,
    origin TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_sdk_session_imports_status
    ON sdk_session_imports(status, updated_at);

  -- Copilot SDK sessions the relay created as execution vehicles for existing
  -- conversations. The startup import sweep must never surface these as new
  -- conversations: their history already lives in the conversation they ran
  -- for (that duplication is how "shadow" conversations like a stray
  -- "procees" appeared in the conversation list).
  CREATE TABLE IF NOT EXISTS relay_session_links (
    sdk_session_id  TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    created_at      TEXT NOT NULL
  );

  -- path_key is the dedupe key: on Windows it is the whole path lower-cased, so
  -- "C:\Git\Repo" and "c:\git\repo" occupy one row instead of two. See
  -- migrations/0002-recent-workspace-roots-path-key.mjs for existing databases.
  CREATE TABLE IF NOT EXISTS recent_workspace_roots (
    path_key     TEXT PRIMARY KEY,
    path         TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_recent_workspace_roots_last_seen
    ON recent_workspace_roots(last_seen_at DESC);

  CREATE TABLE IF NOT EXISTS app_settings (
    key        TEXT PRIMARY KEY,
    value      TEXT,
    updated_at TEXT NOT NULL
  );

  -- Web Push subscriptions, one row per subscribed browser installation. See
  -- migrations/0003-push-subscriptions.mjs for existing databases.
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id             TEXT PRIMARY KEY,
    device_id      TEXT NOT NULL,
    device_label   TEXT,
    endpoint       TEXT NOT NULL UNIQUE,
    keys_json      TEXT NOT NULL,
    preferences_json TEXT NOT NULL,
    user_agent     TEXT,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    last_success_at TEXT,
    last_error     TEXT,
    failure_count  INTEGER NOT NULL DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_push_subscriptions_device
    ON push_subscriptions(device_id);

  CREATE TABLE IF NOT EXISTS model_selector_state (
    id           INTEGER PRIMARY KEY CHECK (id = 1),
    source       TEXT,
    refreshed_at TEXT,
    error        TEXT,
    updated_at   TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS model_variants (
    variant_id       TEXT PRIMARY KEY,
    base_model_id    TEXT NOT NULL,
    provider         TEXT NOT NULL,
    label            TEXT NOT NULL,
    release_status   TEXT,
    reasoning_effort TEXT,
    context_limit_tokens INTEGER,
    long_context_limit_tokens INTEGER,
    pricing_json     TEXT,
    metadata_json    TEXT,
    enabled          INTEGER NOT NULL DEFAULT 1,
    sort_order       INTEGER NOT NULL DEFAULT 0,
    updated_at       TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_model_variants_enabled
    ON model_variants(enabled, provider, sort_order, variant_id);

  CREATE TABLE IF NOT EXISTS relay_control_requests (
    id              TEXT PRIMARY KEY,
    type            TEXT NOT NULL,
    conversation_id TEXT,
    queue_message_id TEXT,
    sdk_session_id  TEXT,
    status          TEXT NOT NULL DEFAULT 'pending',
    request         TEXT,
    result          TEXT,
    error           TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    completed_at    TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_relay_control_requests_status
    ON relay_control_requests(status, sdk_session_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_relay_control_requests_queue
    ON relay_control_requests(queue_message_id, type, status, created_at);

  CREATE TABLE IF NOT EXISTS relay_questions (
    id              TEXT PRIMARY KEY,
    queue_id        TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    message_id      TEXT NOT NULL,
    relay_mode      TEXT NOT NULL DEFAULT 'agent',
    prompt          TEXT NOT NULL,
    choices         TEXT,
    request         TEXT,
    status          TEXT NOT NULL DEFAULT 'pending',
    answer          TEXT,
    structured_answer TEXT,
    request_schema  TEXT,
    sdk_session_id  TEXT,
    owner_worker_id TEXT,
    continuation_id TEXT,
    continuation_question_id TEXT,
    created_at      TEXT NOT NULL,
    answered_at     TEXT,
    expires_at      TEXT NOT NULL,
    FOREIGN KEY (queue_id) REFERENCES queue(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_relay_questions_status ON relay_questions(status, expires_at, created_at);
  CREATE INDEX IF NOT EXISTS idx_relay_questions_conversation ON relay_questions(conversation_id, status, created_at);

  CREATE TABLE IF NOT EXISTS relay_boards (
    id                TEXT PRIMARY KEY,
    queue_id          TEXT NOT NULL,
    conversation_id   TEXT NOT NULL,
    message_id        TEXT NOT NULL,
    board_type        TEXT NOT NULL,
    relay_mode        TEXT NOT NULL DEFAULT 'agent',
    title             TEXT NOT NULL,
    body              TEXT NOT NULL,
    actions_json      TEXT,
    recommended_action TEXT,
    context_json      TEXT,
    status            TEXT NOT NULL DEFAULT 'pending',
    selected_action   TEXT,
    acted_at          TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    FOREIGN KEY (queue_id) REFERENCES queue(id) ON DELETE CASCADE,
    UNIQUE(message_id, board_type)
  );

  CREATE INDEX IF NOT EXISTS idx_relay_boards_status ON relay_boards(status, created_at);
  CREATE INDEX IF NOT EXISTS idx_relay_boards_conversation ON relay_boards(conversation_id, status, created_at);

  CREATE TABLE IF NOT EXISTS relay_activity (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    queue_message_id    TEXT NOT NULL,
    response_message_id TEXT,
    conversation_id     TEXT NOT NULL,
    relay_mode          TEXT NOT NULL DEFAULT 'agent',
    text                TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    metadata_json       TEXT,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_relay_activity_queue ON relay_activity(queue_message_id, id);
  CREATE INDEX IF NOT EXISTS idx_relay_activity_response ON relay_activity(response_message_id, id);

  CREATE TABLE IF NOT EXISTS relay_stream_events (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    queue_message_id    TEXT NOT NULL,
    response_message_id TEXT,
    conversation_id     TEXT NOT NULL,
    relay_mode          TEXT NOT NULL DEFAULT 'agent',
    seq                 INTEGER NOT NULL,
    text                TEXT NOT NULL DEFAULT '',
    done                INTEGER NOT NULL DEFAULT 0,
    created_at          TEXT NOT NULL,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
    UNIQUE(queue_message_id, seq)
  );

  CREATE INDEX IF NOT EXISTS idx_relay_stream_events_queue
    ON relay_stream_events(queue_message_id, seq);
  CREATE INDEX IF NOT EXISTS idx_relay_stream_events_response
    ON relay_stream_events(response_message_id, seq);
  CREATE INDEX IF NOT EXISTS idx_relay_stream_events_conversation
    ON relay_stream_events(conversation_id, queue_message_id, seq);

  CREATE TABLE IF NOT EXISTS relay_thought (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    queue_message_id    TEXT NOT NULL,
    response_message_id TEXT,
    conversation_id     TEXT NOT NULL,
    relay_mode          TEXT NOT NULL DEFAULT 'agent',
    reasoning_id        TEXT,
    seq                 INTEGER NOT NULL,
    text                TEXT NOT NULL,
    done                INTEGER NOT NULL DEFAULT 0,
    created_at          TEXT NOT NULL,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
    UNIQUE(queue_message_id, seq)
  );

  CREATE INDEX IF NOT EXISTS idx_relay_thought_queue
    ON relay_thought(queue_message_id, seq);
  CREATE INDEX IF NOT EXISTS idx_relay_thought_response
    ON relay_thought(response_message_id, seq);

  CREATE TABLE IF NOT EXISTS subagent_runs (
    id                  TEXT PRIMARY KEY,
    queue_message_id    TEXT NOT NULL,
    conversation_id     TEXT NOT NULL,
    parent_subagent_id  TEXT,
    display_name        TEXT,
    status              TEXT NOT NULL DEFAULT 'running',
    started_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,
    completed_at        TEXT,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_subagent_runs_queue
    ON subagent_runs(queue_message_id, started_at);
  CREATE INDEX IF NOT EXISTS idx_subagent_runs_conversation
    ON subagent_runs(conversation_id, status);

  -- Final workflow digests attached to the assistant message that reports a
  -- background workflow's completion (the transcript's "Finished background
  -- task" card). Written inside the /api/response finalize transaction, so the
  -- rows key directly on the response message id — no queue-id resolution
  -- needed. digest_json is the sanitized workflowProgress contract, ≤ a few KB.
  -- Also declared in the upgrade db.exec below for existing databases.
  CREATE TABLE IF NOT EXISTS workflow_runs (
    id                  TEXT PRIMARY KEY,
    response_message_id TEXT NOT NULL,
    conversation_id     TEXT NOT NULL,
    run_index           INTEGER NOT NULL DEFAULT 0,
    digest_json         TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_workflow_runs_response
    ON workflow_runs(response_message_id, run_index);
  CREATE INDEX IF NOT EXISTS idx_workflow_runs_conversation
    ON workflow_runs(conversation_id);

  -- Previews published mid-turn, pinned to the transcript. Snapshot JSON, not a
  -- registry reference: the card must still render after the preview closes
  -- (or after a restart dropped it as no longer valid). Written with the
  -- queue id (the response id does not exist yet mid-turn) and linked to the
  -- response at finalize, exactly like relay_activity.
  CREATE TABLE IF NOT EXISTS preview_cards (
    id                  TEXT PRIMARY KEY,
    queue_message_id    TEXT NOT NULL,
    response_message_id TEXT,
    conversation_id     TEXT NOT NULL,
    preview_json        TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_preview_cards_response
    ON preview_cards(response_message_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_preview_cards_queue
    ON preview_cards(queue_message_id);

  -- Published previews, restored at boot so their public links survive a
  -- restart. Existing databases get the table from migration 0013 (same
  -- columns; a test keeps the two declarations equal). Times are epoch ms.
  -- Its index comes from the migration only, which skips a previews table of
  -- other columns instead of failing the boot over it.
  CREATE TABLE IF NOT EXISTS previews (
    token           TEXT PRIMARY KEY,
    mode            TEXT NOT NULL,
    conversation_id TEXT,
    label           TEXT NOT NULL,
    target_host     TEXT,
    target_port     INTEGER,
    root_dir        TEXT,
    created_at      INTEGER NOT NULL,
    last_hit_at     INTEGER,
    host_boot_id    TEXT
  );

  CREATE TABLE IF NOT EXISTS uploaded_files (
    sha256        TEXT PRIMARY KEY,
    original_name TEXT,
    mime_type     TEXT,
    size_bytes    INTEGER NOT NULL,
    created_at    TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS upload_refs (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    file_sha256     TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    message_id      TEXT NOT NULL,
    created_at      TEXT NOT NULL,
    UNIQUE(file_sha256, message_id),
    FOREIGN KEY (file_sha256) REFERENCES uploaded_files(sha256) ON DELETE CASCADE,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_upload_refs_conv ON upload_refs(conversation_id, file_sha256);
  CREATE INDEX IF NOT EXISTS idx_upload_refs_sha ON upload_refs(file_sha256);

  CREATE TABLE IF NOT EXISTS conversation_shares (
    token            TEXT PRIMARY KEY,
    conversation_id  TEXT NOT NULL,
    created_at       TEXT NOT NULL,
    last_accessed_at TEXT,
    revoked_at       TEXT,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_conversation_shares_conversation
    ON conversation_shares(conversation_id, revoked_at, created_at DESC);

  CREATE TABLE IF NOT EXISTS status_events (
    id           TEXT PRIMARY KEY,
    timestamp    INTEGER NOT NULL,
    type         TEXT NOT NULL,
    source       TEXT NOT NULL,
    payload_json TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_status_events_timeline
    ON status_events(timestamp DESC, id DESC);
`;

// Creates all tables/indexes/triggers and runs the column-backfill migrations.
// Byte-for-byte the schema/migration section previously inlined in
// server-runtime.mjs — same statements, same order, same tolerance for
// already-migrated databases.
export function applySchema(db) {
db.exec(SCHEMA_SQL);
db.exec(`
  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts
  USING fts5(text, content='messages', content_rowid='rowid');

  CREATE TRIGGER IF NOT EXISTS messages_fts_after_insert
  AFTER INSERT ON messages
  BEGIN
    INSERT INTO messages_fts(rowid, text)
    VALUES (new.rowid, new.text);
  END;

  CREATE TRIGGER IF NOT EXISTS messages_fts_after_delete
  AFTER DELETE ON messages
  BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text)
    VALUES ('delete', old.rowid, old.text);
  END;

  CREATE TRIGGER IF NOT EXISTS messages_fts_after_update
  AFTER UPDATE OF text ON messages
  BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text)
    VALUES ('delete', old.rowid, old.text);
    INSERT INTO messages_fts(rowid, text)
    VALUES (new.rowid, new.text);
  END;
`);
// The history queue the removed Copilot CLI extension served is superseded by the local SDK importer.
db.exec(`DROP TABLE IF EXISTS sdk_history_fetch_requests`);
// Only rebuild the FTS index if the virtual table is empty (first migration or new DB).
// A full rebuild is O(N) in message count and blocks the sync event loop, so we skip it
// when existing trigger-maintained rows are already present.
{
  const ftsRowCount = db.prepare(`SELECT COUNT(*) AS cnt FROM messages_fts`).get()?.cnt || 0;
  if (ftsRowCount === 0) {
    db.exec(`INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')`);
  }
}

// Backfill schema for pre-model databases.
const messageColumns = db.prepare(`PRAGMA table_info(messages)`).all().map((c) => c.name);
if (!messageColumns.includes('attachments')) {
  db.exec(`ALTER TABLE messages ADD COLUMN attachments TEXT`);
}
if (!messageColumns.includes('mode')) {
  db.exec(`ALTER TABLE messages ADD COLUMN mode TEXT`);
}
if (!messageColumns.includes('model_requested')) {
  db.exec(`ALTER TABLE messages ADD COLUMN model_requested TEXT`);
}
if (!messageColumns.includes('model_actual')) {
  db.exec(`ALTER TABLE messages ADD COLUMN model_actual TEXT`);
}
if (!messageColumns.includes('model_origin')) {
  db.exec(`ALTER TABLE messages ADD COLUMN model_origin TEXT`);
}
if (!messageColumns.includes('hidden_from_shares')) {
  db.exec(`ALTER TABLE messages ADD COLUMN hidden_from_shares INTEGER NOT NULL DEFAULT 0`);
}
if (!messageColumns.includes('share_hidden_at')) {
  db.exec(`ALTER TABLE messages ADD COLUMN share_hidden_at TEXT`);
}
if (!messageColumns.includes('executed_provider')) {
  // Which provider actually ran the turn, derived from the authenticated
  // responder identity — never from the response payload. A value that
  // differs from the conversation's provider marks a cross-provider
  // execution (e.g. the Copilot relay answering a Cursor conversation).
  db.exec(`ALTER TABLE messages ADD COLUMN executed_provider TEXT`);
}
if (!messageColumns.includes('kind')) {
  // 'continuation' marks an assistant message the CLI produced on its own
  // after a background task settled (no user prompt); the client badges it.
  db.exec(`ALTER TABLE messages ADD COLUMN kind TEXT`);
}
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_messages_share_visibility
  ON messages(conversation_id, hidden_from_shares, timestamp)
`);

const sdkSessionImportColumns = db.prepare(`PRAGMA table_info(sdk_session_imports)`).all().map((c) => c.name);
if (!sdkSessionImportColumns.includes('source_started_at')) {
  db.exec(`ALTER TABLE sdk_session_imports ADD COLUMN source_started_at TEXT`);
}
if (!sdkSessionImportColumns.includes('source_modified_at')) {
  db.exec(`ALTER TABLE sdk_session_imports ADD COLUMN source_modified_at TEXT`);
}
if (!sdkSessionImportColumns.includes('origin')) {
  // 'imported' = the importer created the conversation's runtime binding, so a
  // later re-import/refresh is safe; 'relay' = the relay queued or executed a
  // turn, making the relay's history authoritative (re-importing would replace
  // it with the raw CLI transcript, instruction preambles included). Completed
  // rows predating the column were written by the importer (relay-born
  // conversations never get a ledger row — the import guards skip them before
  // claiming), so backfilling 'imported' restores refreshability; any that the
  // relay has since continued are re-flagged 'relay' from queue/worker evidence
  // on their next import attempt.
  db.exec(`ALTER TABLE sdk_session_imports ADD COLUMN origin TEXT`);
  db.exec(`UPDATE sdk_session_imports SET origin = 'imported' WHERE status = 'completed'`);
}

const queueColumns = db.prepare(`PRAGMA table_info(queue)`).all().map((c) => c.name);
if (!queueColumns.includes('model')) {
  db.exec(`ALTER TABLE queue ADD COLUMN model TEXT`);
}
if (!queueColumns.includes('model_variant_id')) {
  db.exec(`ALTER TABLE queue ADD COLUMN model_variant_id TEXT`);
}
if (!queueColumns.includes('reasoning_effort')) {
  db.exec(`ALTER TABLE queue ADD COLUMN reasoning_effort TEXT`);
}
if (!queueColumns.includes('context_tier')) {
  db.exec(`ALTER TABLE queue ADD COLUMN context_tier TEXT`);
}
if (!queueColumns.includes('runtime_session_id')) {
  db.exec(`ALTER TABLE queue ADD COLUMN runtime_session_id TEXT`);
}
if (!queueColumns.includes('relay_mode')) {
  db.exec(`ALTER TABLE queue ADD COLUMN relay_mode TEXT NOT NULL DEFAULT 'agent'`);
}
if (!queueColumns.includes('attachments')) {
  db.exec(`ALTER TABLE queue ADD COLUMN attachments TEXT`);
}
if (!queueColumns.includes('retry_count')) {
  db.exec(`ALTER TABLE queue ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0`);
}
if (!queueColumns.includes('next_attempt_at')) {
  db.exec(`ALTER TABLE queue ADD COLUMN next_attempt_at TEXT`);
}
if (!queueColumns.includes('owner_sdk_session_id')) {
  db.exec(`ALTER TABLE queue ADD COLUMN owner_sdk_session_id TEXT`);
}
if (!queueColumns.includes('owner_assigned_at')) {
  db.exec(`ALTER TABLE queue ADD COLUMN owner_assigned_at TEXT`);
}
if (!queueColumns.includes('owner_lease_expires_at')) {
  db.exec(`ALTER TABLE queue ADD COLUMN owner_lease_expires_at TEXT`);
}
if (!queueColumns.includes('owner_last_claimed_at')) {
  db.exec(`ALTER TABLE queue ADD COLUMN owner_last_claimed_at TEXT`);
}
if (!queueColumns.includes('response_message_id')) {
  db.exec(`ALTER TABLE queue ADD COLUMN response_message_id TEXT`);
}
if (!queueColumns.includes('parked_at')) {
  db.exec(`ALTER TABLE queue ADD COLUMN parked_at TEXT`);
}
if (!queueColumns.includes('parked_target_session_id')) {
  db.exec(`ALTER TABLE queue ADD COLUMN parked_target_session_id TEXT`);
}
if (!queueColumns.includes('consumed_at')) {
  // Set when the Claude CLI has provably taken a row's prompt (a steer still
  // pending when the turn it was pushed into finished). A consumed row is
  // at-most-once: every recovery path fails it terminally instead of
  // requeueing it, because a re-delivery would run the prompt a second time.
  db.exec(`ALTER TABLE queue ADD COLUMN consumed_at TEXT`);
}
if (!queueColumns.includes('kind')) {
  // 'continuation' rows are synthetic turns for the Claude worker's
  // background-task continuations: born 'processing', never deliverable, and
  // torn down (not requeued) when their worker disappears.
  db.exec(`ALTER TABLE queue ADD COLUMN kind TEXT`);
}
if (!queueColumns.includes('attempt_id')) {
  // One processing attempt = one attempt_id: minted on every pending->processing
  // transition (and at continuation birth), cleared by every requeue/recovery,
  // kept on terminal rows so forensics can name the attempt that finalized.
  // Writers that echo it are fenced; writers that omit it (older workers)
  // ride legacy semantics.
  db.exec(`ALTER TABLE queue ADD COLUMN attempt_id TEXT`);
}
if (!queueColumns.includes('continuation_op_id')) {
  // Worker-supplied idempotency key for POST /api/continuation-turn: a retry
  // after a lost response must find the row it already created, not mint a twin.
  db.exec(`ALTER TABLE queue ADD COLUMN continuation_op_id TEXT`);
}
if (!queueColumns.includes('usage_limit_pause')) {
  // Set on the follow-up the relay queues when a Claude turn is refused at the
  // subscription's usage limit (JSON: which window, its reset, when to send).
  // While such a row is pending with next_attempt_at ahead, the turn is
  // paused: it is held back, keeps no worker warm and blocks no restart.
  db.exec(`ALTER TABLE queue ADD COLUMN usage_limit_pause TEXT`);
}

// recent_workspace_roots gained a case-normalized primary key (path_key). The
// CREATE TABLE IF NOT EXISTS above only covers fresh databases, so upgrade an
// existing one in place before any statement referencing path_key is prepared.
const recentWorkspaceRootsRebuild = rebuildRecentWorkspaceRootsTable(db);
if (recentWorkspaceRootsRebuild.applied) {
  console.log(`[workspace-root] rebuilt recent CWD history: ${recentWorkspaceRootsRebuild.rowsBefore} row(s) -> ${recentWorkspaceRootsRebuild.rowsAfter} distinct directory/ies`);
}
// The CREATE TABLE IF NOT EXISTS above covers fresh databases; this upgrades
// an existing one before the push dispatch service prepares its statements.
const pushSubscriptionsMigration = ensurePushSubscriptionsTable(db);
if (pushSubscriptionsMigration.applied) {
  console.log(`[push] created push_subscriptions table`);
}
if (!queueColumns.includes('parked_transaction_id')) {
  db.exec(`ALTER TABLE queue ADD COLUMN parked_transaction_id TEXT`);
}
if (!queueColumns.includes('parked_reason')) {
  db.exec(`ALTER TABLE queue ADD COLUMN parked_reason TEXT`);
}
db.exec(`UPDATE queue SET relay_mode = 'agent' WHERE relay_mode IS NULL OR relay_mode = ''`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_queue_next_attempt ON queue(status, next_attempt_at, timestamp)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_queue_owner_pending ON queue(status, owner_sdk_session_id, next_attempt_at, timestamp)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_queue_parked_release ON queue(status, parked_transaction_id, parked_target_session_id, parked_at, timestamp)`);
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_continuation_op ON queue(continuation_op_id) WHERE continuation_op_id IS NOT NULL`);
migrateImageConversationSchema(db);
// After the queue's response_message_id exists: the source-link backfill
// reads it. Not boot-critical — every reader of its columns tolerates their
// absence — so a failure (e.g. SQLITE_BUSY) is logged and retried next boot
// instead of keeping the relay down.
try {
  const steerSettleMarkersMigration = migrateSteerSettleMarkers(db);
  if (steerSettleMarkersMigration.foldStubsRekinded) {
    console.log(`[steering] re-kinded ${steerSettleMarkersMigration.foldStubsRekinded} fold stub(s) as 'folded'`);
  }
} catch (error) {
  console.warn(`[steering] migration 0004 failed; retrying on next boot: ${error?.message || error}`);
}
// Remote relays: additive columns and the unlock table. Readers tolerate their
// absence, so a failure is logged and retried next boot like 0004.
try {
  migrateRemoteRelays(db);
} catch (error) {
  console.warn(`[remote-relays] migration 0005 failed; retrying on next boot: ${error?.message || error}`);
}
// Per-folder settings (commit attribution override). Readers tolerate the
// table's absence, so a failure is logged and retried next boot like 0005.
try {
  migrateWorkspaceRootSettings(db);
} catch (error) {
  console.warn(`[workspace-root-settings] migration 0006 failed; retrying on next boot: ${error?.message || error}`);
}
// Claude Cloud conversations: the cloud session binding and what it clones.
// Additive columns whose readers tolerate their absence, so a failure is
// logged and retried next boot like 0006.
try {
  migrateClaudeCloud(db);
} catch (error) {
  console.warn(`[claude-cloud] migration 0007 failed; retrying on next boot: ${error?.message || error}`);
}
// Pinned messages: one additive column and its partial index. Readers tolerate
// their absence (no pins), so a failure is logged and retried next boot like 0007.
try {
  migrateMessagePins(db);
} catch (error) {
  console.warn(`[message-pins] migration 0008 failed; retrying on next boot: ${error?.message || error}`);
}
// Sub-agent viewer: the timeline table and the run header columns. Readers
// tolerate their absence (runs fall back to the activity, thought and stream
// rows), so a failure is logged and retried next boot like 0008.
try {
  migrateSubagentTimeline(db);
} catch (error) {
  console.warn(`[subagent-timeline] migration 0009 failed; retrying on next boot: ${error?.message || error}`);
}
// Sub-agent record retention: the pruned marker and the sweep's index. The
// sweep checks for the column and does nothing without it, so a failure is
// logged and retried next boot like 0009.
try {
  migrateSubagentTimelinePruning(db);
} catch (error) {
  console.warn(`[subagent-timeline] migration 0010 failed; retrying on next boot: ${error?.message || error}`);
}
// Relay event subscriptions: two new tables. The event service checks for
// them and stays off without them, so a failure is logged and retried next
// boot like 0010.
try {
  migrateRelayEventSubscriptions(db);
} catch (error) {
  console.warn(`[relay-events] migration 0011 failed; retrying on next boot: ${error?.message || error}`);
}
// Relay event subscriptions across paired relays: columns on 0011's table and
// the link table. Without them the event service keeps to this relay's own
// sessions, so a failure is logged and retried next boot like 0011.
try {
  migrateCrossRelayEventSubscriptions(db);
} catch (error) {
  console.warn(`[relay-events] migration 0012 failed; retrying on next boot: ${error?.message || error}`);
}
// Persisted previews: one new table. The preview store checks for it and keeps
// previews in memory only without it, so a failure is logged and retried next
// boot like 0012.
try {
  migratePreviews(db);
} catch (error) {
  console.warn(`[previews] migration 0013 failed; retrying on next boot: ${error?.message || error}`);
}

// Session groups: the group table and the conversations' group column. The
// group repository checks for them and sees no groups without them, so a
// failure is logged and retried next boot like 0012.
try {
  migrateConversationGroups(db);
} catch (error) {
  console.warn(`[session-groups] migration 0014 failed; retrying on next boot: ${error?.message || error}`);
}

// A hand order inside a session group: one column. The group repository
// checks for it and keeps the activity order without it, so a failure is
// logged and retried next boot like 0014.
try {
  migrateConversationGroupPosition(db);
} catch (error) {
  console.warn(`[session-groups] migration 0015 failed; retrying on next boot: ${error?.message || error}`);
}

// Share lineages and the share access log: one column, one table. The share
// repository checks for them; without them a renew starts a fresh lineage and
// no open is logged, so a failure is logged and retried next boot like 0015.
try {
  migrateShareAccessLog(db);
} catch (error) {
  console.warn(`[shares] migration 0016 failed; retrying on next boot: ${error?.message || error}`);
}

// Two indexes for the history of long conversations. Only speed depends on
// them, so a failure is logged and retried next boot like 0016.
try {
  migrateConversationHistoryIndexes(db);
} catch (error) {
  console.warn(`[history] migration 0017 failed; retrying on next boot: ${error?.message || error}`);
}

// The task console's rows across a restart: one new table. The task store
// checks for it and keeps its rows in memory only without it, so a failure is
// logged and retried next boot like 0017.
try {
  migrateBackgroundTaskRows(db);
} catch (error) {
  console.warn(`[background-tasks] migration 0018 failed; retrying on next boot: ${error?.message || error}`);
}

// Options of relay event subscriptions (digest, quiet hours, exclude) and the
// watcher's own prompts: columns on 0011's table and one table. The event
// service checks for them and refuses the options without them, so a failure
// is logged and retried next boot like 0018.
try {
  migrateRelayEventSubscriptionOptions(db);
} catch (error) {
  console.warn(`[relay-events] migration 0019 failed; retrying on next boot: ${error?.message || error}`);
}

// The owner's "agents in this conversation may start sessions": one column.
// Without it nobody can turn the switch on (the preferences route refuses
// it) and the one-level rule holds for every session, so a failure is logged
// and retried next boot like 0019.
try {
  migrateConversationMayCreateSessions(db);
} catch (error) {
  console.warn(`[remote-relays] migration 0020 failed; retrying on next boot: ${error?.message || error}`);
}

// What an agent's update_session may do to a group: two columns. Without
// them an owner's group an agent emptied is kept until the next boot repair
// only, so a failure is logged and retried next boot like 0020.
try {
  migrateConversationGroupAgentMarks(db);
} catch (error) {
  console.warn(`[session-groups] migration 0021 failed; retrying on next boot: ${error?.message || error}`);
}

// Relay schedules: one new table. The schedule service checks for it and
// refuses the schedule actions without it, so a failure is logged and
// retried next boot like 0021.
try {
  migrateRelaySchedules(db);
} catch (error) {
  console.warn(`[relay-schedules] migration 0022 failed; retrying on next boot: ${error?.message || error}`);
}

// Questions that don't block (relay_tool ask): one new table. The ask
// service checks for it and refuses the ask actions without it, so a failure
// is logged and retried next boot like 0022.
try {
  migrateRelayAsks(db);
} catch (error) {
  console.warn(`[relay-asks] migration 0023 failed; retrying on next boot: ${error?.message || error}`);
}

// DeepSeek usage totals: one new table. The plan usage service creates it
// itself as well, so a failure here is logged and retried next boot like 0023.
try {
  migrateDeepSeekUsageTotals(db);
} catch (error) {
  console.warn(`[deepseek-usage] migration 0024 failed; retrying on next boot: ${error?.message || error}`);
}

// DeepSeek search/fetch counts, daily spend and balance reference: four
// columns on 0024's table and two tables, handled like 0024.
try {
  migrateDeepSeekUsageRequestsDaily(db);
} catch (error) {
  console.warn(`[deepseek-usage] migration 0025 failed; retrying on next boot: ${error?.message || error}`);
}

// DeepSeek usage booked under a Claude model name is folded into the DeepSeek
// model that served it, handled like 0024.
try {
  migrateDeepSeekUsageServedModels(db);
} catch (error) {
  console.warn(`[deepseek-usage] migration 0026 failed; retrying on next boot: ${error?.message || error}`);
}

// The DeepSeek usage checkpoint learns the worker process's run id and its
// search and fetch counts: three columns on 0024's table, handled like 0024.
try {
  migrateDeepSeekUsageCheckpointRuns(db);
} catch (error) {
  console.warn(`[deepseek-usage] migration 0027 failed; retrying on next boot: ${error?.message || error}`);
}

// The checkpoint's search and fetch counts get a run id of their own: one
// column on 0024's table, handled like 0024.
try {
  migrateDeepSeekUsageCheckpointRequestRuns(db);
} catch (error) {
  console.warn(`[deepseek-usage] migration 0028 failed; retrying on next boot: ${error?.message || error}`);
}

// The balance reference notes when the balance last rose: one column on
// 0025's table, handled like 0025.
try {
  migrateDeepSeekBalanceRises(db);
} catch (error) {
  console.warn(`[deepseek-usage] migration 0029 failed; retrying on next boot: ${error?.message || error}`);
}

// The imported figures of DeepSeek's usage export: a table of its own, handled
// like 0024.
try {
  migrateDeepSeekUsageActuals(db);
} catch (error) {
  console.warn(`[deepseek-usage] migration 0030 failed; retrying on next boot: ${error?.message || error}`);
}

const runtimeSessionColumns = db.prepare(`PRAGMA table_info(runtime_sessions)`).all().map((c) => c.name);
if (runtimeSessionColumns.length) {
  if (!runtimeSessionColumns.includes('strategy')) {
    db.exec(`ALTER TABLE runtime_sessions ADD COLUMN strategy TEXT NOT NULL DEFAULT 'isolated'`);
  }
  if (!runtimeSessionColumns.includes('sdk_session_id')) {
    db.exec(`ALTER TABLE runtime_sessions ADD COLUMN sdk_session_id TEXT`);
  }
  if (!runtimeSessionColumns.includes('runtime_key')) {
    db.exec(`ALTER TABLE runtime_sessions ADD COLUMN runtime_key TEXT NOT NULL DEFAULT ''`);
    db.exec(`UPDATE runtime_sessions SET runtime_key = id WHERE runtime_key IS NULL OR runtime_key = ''`);
  }
  if (!runtimeSessionColumns.includes('model')) {
    db.exec(`ALTER TABLE runtime_sessions ADD COLUMN model TEXT`);
  }
  if (!runtimeSessionColumns.includes('provider_type')) {
    db.exec(`ALTER TABLE runtime_sessions ADD COLUMN provider_type TEXT NOT NULL DEFAULT 'github'`);
  }
  if (!runtimeSessionColumns.includes('provider_model')) {
    db.exec(`ALTER TABLE runtime_sessions ADD COLUMN provider_model TEXT`);
  }
  if (!runtimeSessionColumns.includes('claude_native_session_id')) {
    // Native Claude Agent SDK session id captured from the worker's first
    // turn; passed back as `resume` so Claude conversations survive worker
    // restarts.
    db.exec(`ALTER TABLE runtime_sessions ADD COLUMN claude_native_session_id TEXT`);
  }
  if (!runtimeSessionColumns.includes('cursor_agent_id')) {
    // Cursor Agent SDK durable agent id; replayed on queue messages so Cursor
    // conversations survive worker restarts.
    db.exec(`ALTER TABLE runtime_sessions ADD COLUMN cursor_agent_id TEXT`);
  }
  if (!runtimeSessionColumns.includes('grok_native_session_id')) {
    // ACP session id from Grok agent session/new; replayed via session/load so
    // Grok conversations survive worker restarts.
    db.exec(`ALTER TABLE runtime_sessions ADD COLUMN grok_native_session_id TEXT`);
  }
  if (!runtimeSessionColumns.includes('context_usage_json')) {
    // Latest context-window breakdown reported by the Claude Agent SDK. Claude
    // sessions have no Copilot events.jsonl to tail, so this is the only source
    // of context data for them.
    db.exec(`ALTER TABLE runtime_sessions ADD COLUMN context_usage_json TEXT`);
  }
  if (!runtimeSessionColumns.includes('context_usage_captured_at')) {
    db.exec(`ALTER TABLE runtime_sessions ADD COLUMN context_usage_captured_at TEXT`);
  }
  if (!runtimeSessionColumns.includes('status')) {
    db.exec(`ALTER TABLE runtime_sessions ADD COLUMN status TEXT NOT NULL DEFAULT 'active'`);
  }
  if (!runtimeSessionColumns.includes('created_at')) {
    db.exec(`ALTER TABLE runtime_sessions ADD COLUMN created_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now'))`);
  }
  if (!runtimeSessionColumns.includes('last_used_at')) {
    db.exec(`ALTER TABLE runtime_sessions ADD COLUMN last_used_at TEXT NOT NULL DEFAULT (STRFTIME('%Y-%m-%dT%H:%M:%fZ', 'now'))`);
  }
}

// The Claude billing switch: the billing a queue row runs on, and the chat's
// last switch. After runtime_sessions has provider_type: 0031's back-fill
// reads it. Every reader and writer of these columns checks for them, so a
// failure is logged and retried next boot like 0004.
try {
  migrateQueueProvider(db);
} catch (error) {
  console.warn(`[claude-billing] migration 0031 failed; retrying on next boot: ${error?.message || error}`);
}
try {
  migrateRuntimeSessionBillingSwitch(db);
} catch (error) {
  console.warn(`[claude-billing] migration 0032 failed; retrying on next boot: ${error?.message || error}`);
}

// Claude API usage: the checkpoints across both Claude billings and the
// booked totals per day and model, handled like 0024.
try {
  migrateClaudeApiUsageCheckpoints(db);
} catch (error) {
  console.warn(`[claude-api-usage] migration 0033 failed; retrying on next boot: ${error?.message || error}`);
}
try {
  migrateClaudeApiUsageTotals(db);
} catch (error) {
  console.warn(`[claude-api-usage] migration 0034 failed; retrying on next boot: ${error?.message || error}`);
}

// A plan-only conversation, handled like 0020.
try {
  migrateConversationPlanOnly(db);
} catch (error) {
  console.warn(`[plan-only] migration 0035 failed; retrying on next boot: ${error?.message || error}`);
}

// Tokens per turn and per day for every provider, with a one-time
// copy of the Claude API and DeepSeek days. After 0025 and 0034: a missing
// source throws here, so it is logged and retried next boot like 0034.
try {
  migrateTokenUsage(db);
} catch (error) {
  console.warn(`[token-usage] migration 0036 failed; retrying on next boot: ${error?.message || error}`);
}

// The turn an ask was made in: one column on 0023's table. The ask service
// works without it, so a failure is logged and retried next boot like 0023.
try {
  migrateRelayAsksQueueId(db);
} catch (error) {
  console.warn(`[relay-asks] migration 0037 failed; retrying on next boot: ${error?.message || error}`);
}

// One order across a turn's thoughts and tool lines (the stream view). The
// repository checks for the column and works without it (no numbers, the
// grouped layout), so a failure is logged and retried next boot.
try {
  migrateTurnSeq(db);
} catch (error) {
  console.warn(`[turn-seq] migration 0038 failed; retrying on next boot: ${error?.message || error}`);
}

// The media gallery index: tables, the two queue triggers on messages and a
// one-time seed of the queue. The gallery works without it (empty), so a
// failure is logged and retried next boot.
try {
  migrateMediaIndex(db);
} catch (error) {
  console.warn(`[media-index] migration 0039 failed; retrying on next boot: ${error?.message || error}`);
}

// An image session's own size/quality/count defaults. Image turns run on the
// built-in defaults without it, so a failure is logged and retried next boot.
try {
  migrateImageSessionDefaults(db);
} catch (error) {
  console.warn(`[image-sessions] migration 0040 failed; retrying on next boot: ${error?.message || error}`);
}

// Browser sessions (the cookie holds a session secret, the table its hash).
// Without the table the relay still takes Bearer sign-ins but cannot keep a
// browser signed in, so a failure is logged and retried next boot.
try {
  migrateBrowserSessions(db);
} catch (error) {
  console.warn(`[auth] migration 0041 failed; retrying on next boot: ${error?.message || error}`);
}

// Late replies: the state of a sent prompt's reply on 0019's own-prompts
// table. Without it no late reply is delivered and turn_ends go as before,
// so a failure is logged and retried next boot.
try {
  migrateLateReplies(db);
} catch (error) {
  console.warn(`[relay-events] migration 0042 failed; retrying on next boot: ${error?.message || error}`);
}

// The Copilot switch stays on for a relay that was in use. A failure is
// logged and retried next boot; until then an unset switch reads as off and
// nothing decides it (copilot-settings-service.mjs), so the retry still finds
// it unset.
try {
  migrateCopilotEnabled(db);
} catch (error) {
  noteCopilotSwitchMigrationFailed();
  console.warn(`[copilot] migration 0043 failed; retrying on next boot. Until then Copilot stays switched off unless it is switched on in Settings → Providers → Copilot: ${error?.message || error}`);
}

// Projects on their home relay (the tracker's tables). Nothing reads them
// until a project is made, so a failure is logged and retried next boot.
try {
  migrateProjects(db);
} catch (error) {
  console.warn(`[projects] migration 0044 failed; retrying on next boot: ${error?.message || error}`);
}

// The project slice a session works on: one column on conversations. Without
// it a session takes no project (the routes answer 503 for one), so a failure
// is logged and retried next boot.
try {
  migrateSessionProjectRef(db);
} catch (error) {
  console.warn(`[projects] migration 0045 failed; retrying on next boot: ${error?.message || error}`);
}

// The tracker outbox: updates for a paired relay that did not answer. Without
// it such an update answers that the relay is offline, as before, so a
// failure is logged and retried next boot.
try {
  migrateProjectOutbox(db);
} catch (error) {
  console.warn(`[projects] migration 0046 failed; retrying on next boot: ${error?.message || error}`);
}

// Cards filed under their session's project slice, and a subscription's
// project. Without them cards are filed under nothing and project_changed
// cannot be subscribed to, so a failure is logged and retried next boot.
try {
  migrateProjectFilings(db);
} catch (error) {
  console.warn(`[projects] migration 0047 failed; retrying on next boot: ${error?.message || error}`);
}

// Project moves to another home relay. Without it a move is refused (the
// table is checked first), so a failure is logged and retried next boot.
try {
  migrateProjectMoves(db);
} catch (error) {
  console.warn(`[projects] migration 0048 failed; retrying on next boot: ${error?.message || error}`);
}

// A move's offer on the relay it goes to, until its person answers the card.
// Without it a move to this relay is refused (it never lands without the
// card), so a failure is logged and retried next boot.
try {
  migrateProjectMoveOffers(db);
} catch (error) {
  console.warn(`[projects] migration 0049 failed; retrying on next boot: ${error?.message || error}`);
}

// The usage of the turns run under a project. Without it no turn is filed
// (the booking skips it and the page shows none), so a failure is logged and
// retried next boot.
try {
  migrateProjectUsage(db);
} catch (error) {
  console.warn(`[projects] migration 0050 failed; retrying on next boot: ${error?.message || error}`);
}

// The browsers linked to this relay. Without it no browser can pair (the
// service answers that), so a failure is logged and retried next boot.
try {
  migrateBrowserLinks(db);
} catch (error) {
  console.warn(`[browser-link] migration 0051 failed; retrying on next boot: ${error?.message || error}`);
}

// The merged mark of a project slice. Without it the tracker cannot write a
// slice (its column list names it), so a failure is logged and retried next
// boot.
try {
  migrateSliceMerged(db);
} catch (error) {
  console.warn(`[projects] migration 0052 failed; retrying on next boot: ${error?.message || error}`);
}

// Plan stubs in the tracker: the stub of a slice and the relay's stub counter.
// Without them ask { stub: true } is refused, the owner cannot set a stub
// floor, and a project moved in is refused (the import writes stub_floor and
// stub_json), so a failure is logged and retried next boot.
try {
  migratePlanStubs(db);
} catch (error) {
  console.warn(`[projects] migration 0053 failed; retrying on next boot: ${error?.message || error}`);
}

// The relay's chat bots and their session links. Nothing reads them before
// the bot service does, so a failure is logged and retried next boot.
try {
  migrateBots(db);
} catch (error) {
  console.warn(`[bots] migration 0054 failed; retrying on next boot: ${error?.message || error}`);
}

// The messages the bots sent, for a reply to one of them. Without the table
// the bots still send; only the record is left out. Logged, retried next boot.
try {
  migrateBotMessages(db);
} catch (error) {
  console.warn(`[bots] migration 0055 failed; retrying on next boot: ${error?.message || error}`);
}

// A paired relay's project claims held by this relay's sessions, released
// there when a session ends. Without the table nothing is released there.
try {
  migrateClaimReleases(db);
} catch (error) {
  console.warn(`[projects] migration 0059 failed; retrying on next boot: ${error?.message || error}`);
}

// Cards answered across a pairing: answers held for a relay that does not
// answer, and the answers paired relays delivered here. Without the tables
// a paired relay's card is answered only while it answers.
try {
  migrateHeldAnswers(db);
} catch (error) {
  console.warn(`[relay-asks] migration 0060 failed; retrying on next boot: ${error?.message || error}`);
}

// Pipelines, their revisions and their grants. Without the tables no
// pipeline can be stored; the rest of the relay runs. Logged, retried next boot.
try {
  migratePipelines(db);
} catch (error) {
  console.warn(`[pipelines] migration 0061 failed; retrying on next boot: ${error?.message || error}`);
}

// Pipeline runs and their steps, and the pipeline filter of relay event
// subscriptions. Without them no run starts; the rest of the relay runs.
try {
  migratePipelineRuns(db);
} catch (error) {
  console.warn(`[pipelines] migration 0062 failed; retrying on next boot: ${error?.message || error}`);
}

// Executor sessions, the pipeline ref of a session and the resource queue.
// Without them no executor session is made; the rest of the relay runs.
try {
  migratePipelineExecutors(db);
} catch (error) {
  console.warn(`[pipelines] migration 0063 failed; retrying on next boot: ${error?.message || error}`);
}

// The relay's secret store (HTTP segments' {{secret.NAME}}). Without it no
// secret is set or filled; the rest of the relay runs.
try {
  migrateRelaySecrets(db);
} catch (error) {
  console.warn(`[secrets] migration 0064 failed; retrying on next boot: ${error?.message || error}`);
}

// Pipeline triggers: schedules that start runs, webhook secrets, the count
// of events a pipeline caused itself. After 0022 (relay_schedules) and 0062.
try {
  migratePipelineTriggers(db);
} catch (error) {
  console.warn(`[pipelines] migration 0066 failed; retrying on next boot: ${error?.message || error}`);
}

// The file registry of pipeline runs, their copies between relays and the
// pipeline columns of image bookings. Without them no file output is
// registered; the rest of the relay runs.
try {
  migratePipelineFiles(db);
} catch (error) {
  console.warn(`[pipelines] migration 0067 failed; retrying on next boot: ${error?.message || error}`);
}

// The projects on paired relays that this relay's groups are attached to.
// Without the table the sidebar shows no such line and notices are dropped.
try {
  migrateGroupLinks(db);
} catch (error) {
  console.warn(`[projects] migration 0068 failed; retrying on next boot: ${error?.message || error}`);
}

// A conversation's tools policy (decision-only executor sessions). Without it
// no such session is made: its bootstrap write fails; the rest of the relay runs.
try {
  migrateConversationToolsPolicy(db);
} catch (error) {
  console.warn(`[pipelines] migration 0070 failed; retrying on next boot: ${error?.message || error}`);
}

// The values of the pipelines' controls and their flips. Without them every
// control reads its default and a flip is refused; the rest of the relay runs.
try {
  migratePipelineControls(db);
} catch (error) {
  console.warn(`[pipelines] migration 0072 failed; retrying on next boot: ${error?.message || error}`);
}

// The pipelines' "Agents may run and control" switch. Without it every
// pipeline reads off (a run asks for a grant) and the owner's set is refused.
try {
  migratePipelineAgentAccess(db);
} catch (error) {
  console.warn(`[pipelines] migration 0073 failed; retrying on next boot: ${error?.message || error}`);
}

// What a worker reported of a turn it started, and the releases of a relay
// event. Without them a started turn whose worker is gone is run again, as
// before, and a failed relay-event row keeps its events; the rest runs.
try {
  migrateQueueTurnStarted(db);
} catch (error) {
  console.warn(`[queue] migration 0074 failed; retrying on next boot: ${error?.message || error}`);
}

// A conversation's tool selection. Without it every session reads every tool
// on, and a write that names tools answers 503 until the relay restarts.
try {
  migrateConversationTools(db);
} catch (error) {
  console.warn(`[tools] migration 0075 failed; retrying on next boot: ${error?.message || error}`);
}

// A pipeline's own scripts and their revisions, and what a run uses of them.
// Without them a pipeline reads no scripts (a script step that names one has
// the problem script_unknown) and a script write fails; the rest runs.
try {
  migratePipelineScripts(db);
} catch (error) {
  console.warn(`[pipelines] migration 0076 failed; retrying on next boot: ${error?.message || error}`);
}

// A description per relay secret. Without it the secrets list shows none and
// a description write answers 503; setting, filling and deleting run.
try {
  migrateRelaySecretDescription(db);
} catch (error) {
  console.warn(`[secrets] migration 0077 failed; retrying on next boot: ${error?.message || error}`);
}

// A bot link's mode and the channel a message came from. Without them every
// linked session sends everything to its bots, as before; the rest runs.
try {
  migrateBotLinkMode(db);
} catch (error) {
  console.warn(`[bots] migration 0078 failed; retrying on next boot: ${error?.message || error}`);
}

// A project slice's own target branch. Without it a slice cannot name one
// (that write is refused) and every slice is checked against the project's
// target, as before; the tracker's other writes run.
try {
  migrateSliceTarget(db);
} catch (error) {
  console.warn(`[projects] migration 0079 failed; retrying on next boot: ${error?.message || error}`);
}

// A conversation kept awake: the idle stop never stops its worker. Without
// it nothing is exempt by the flag; the rest runs.
try {
  migrateConversationKeepAwake(db);
} catch (error) {
  console.warn(`[keep-awake] migration 0080 failed; retrying on next boot: ${error?.message || error}`);
}

// A pipeline's maintainer: its cases and the owner's Allow. Without it the
// maintainer stays off (no Allow, no cases); the rest runs.
try {
  migratePipelineMaintainer(db);
} catch (error) {
  console.warn(`[pipelines] migration 0081 failed; retrying on next boot: ${error?.message || error}`);
}

// Settings → MCP servers and the sessions' MCP allow-lists. Without it the
// registry answers 503 and a secret delete checks no server; the rest runs.
try {
  migrateMcpServers(db);
} catch (error) {
  console.warn(`[mcp-servers] migration 0082 failed; retrying on next boot: ${error?.message || error}`);
}

// DeepSeek web searches cost nothing from 2026-11-19 on: the booked search
// cost of those days goes, handled like 0026.
try {
  migrateDeepSeekFreeSearches(db);
} catch (error) {
  console.warn(`[deepseek-usage] migration 0083 failed; retrying on next boot: ${error?.message || error}`);
}

// Release groups of a project. Without them the project page shows no
// Releases section and next_slice ranks as before; the rest runs.
try {
  migrateReleaseGroups(db);
} catch (error) {
  console.warn(`[projects] migration 0084 failed; retrying on next boot: ${error?.message || error}`);
}

// A pipeline's "Agent edits keep agents may run" setting and the open card of
// an agent edit that turned its switch off. Without it every agent edit turns
// the switch off and raises no card; the rest runs.
try {
  migratePipelineAgentEdits(db);
} catch (error) {
  console.warn(`[pipelines] migration 0085 failed; retrying on next boot: ${error?.message || error}`);
}

// The Inbox notices of agent changes to MCP servers. Without it agents
// cannot manage servers (MCP_UNAVAILABLE); the rest runs.
try {
  migrateMcpAgentChanges(db);
} catch (error) {
  console.warn(`[mcp] migration 0086 failed; retrying on next boot: ${error?.message || error}`);
}

// Who made a relay secret and whether agents may replace one the owner made.
// Without it agents cannot set secrets (SECRET_STORE_UNAVAILABLE); the owner's
// store runs as before.
try {
  migrateRelaySecretMakers(db);
} catch (error) {
  console.warn(`[secrets] migration 0087 failed; retrying on next boot: ${error?.message || error}`);
}

// The pipeline organizer (pins, tags, Quick switches) and the owner's pause
// switch. Without it the organizer answers PIPELINE_ORG_UNAVAILABLE, the
// overview shows the plain list and no switch pauses; pipelines keep working.
try {
  migratePipelineOrganizer(db);
} catch (error) {
  console.warn(`[pipelines] pipeline organizer migration failed (0088); retrying on next boot: ${error?.message || error}`);
}

// The owner's pipeline groups. Without them the overview lists ungrouped.
try {
  migratePipelineOrgGroups(db);
} catch (error) {
  console.warn(`[pipelines] pipeline organizer migration failed (0089); retrying on next boot: ${error?.message || error}`);
}

// Agents' organizer changes for the owner's Inbox. Without it agents cannot organize.
try {
  migratePipelineOrgAgentChanges(db);
} catch (error) {
  console.warn(`[pipelines] pipeline organizer migration failed (0090); retrying on next boot: ${error?.message || error}`);
}

// An MCP server an agent placed waits for the owner while it names their
// secret. Without it agents cannot change MCP servers (MCP_REGISTRY_UNAVAILABLE);
// the owner's servers run as before.
try {
  migrateMcpServerOwnerGate(db);
} catch (error) {
  console.warn(`[mcp] migration 0092 failed; retrying on next boot: ${error?.message || error}`);
}

// Pending backfills of projects. Without the table an agent's backfill is
// refused (PROJECT_INVALID); everything else works as before.
try {
  migrateProjectBackfills(db);
} catch (error) {
  console.warn(`[projects] migration 0094 failed; retrying on next boot: ${error?.message || error}`);
}

// Run tokens of webhook runs (hashed). Without the table a webhook call still
// starts its run; its answer carries no run token.
try {
  migratePipelineHookRunTokens(db);
} catch (error) {
  console.warn(`[pipelines] migration 0096 failed; retrying on next boot: ${error?.message || error}`);
}

const conversationColumns = db.prepare(`PRAGMA table_info(conversations)`).all().map((c) => c.name);
if (!conversationColumns.includes('archived')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`);
}
if (!conversationColumns.includes('sdk_session_id')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN sdk_session_id TEXT`);
}
if (!conversationColumns.includes('preferred_relay_mode')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN preferred_relay_mode TEXT`);
}
if (!conversationColumns.includes('preferred_model')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN preferred_model TEXT`);
}
if (!conversationColumns.includes('preferred_reasoning_effort')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN preferred_reasoning_effort TEXT`);
  // One-time carry-over from the retired per-mode preference maps: seed the flat
  // preference from the entry stored for the conversation's preferred mode.
  if (conversationColumns.includes('preferred_models_by_mode')) {
    const legacyRows = db.prepare(`
      SELECT id, preferred_relay_mode, preferred_models_by_mode, preferred_reasoning_by_mode
      FROM conversations
      WHERE preferred_models_by_mode IS NOT NULL OR preferred_reasoning_by_mode IS NOT NULL
    `).all();
    const seedFlatPreference = db.prepare(`UPDATE conversations SET preferred_model = ?, preferred_reasoning_effort = ? WHERE id = ?`);
    for (const legacyRow of legacyRows) {
      let modelsByMode = {};
      let reasoningByMode = {};
      try { modelsByMode = JSON.parse(legacyRow.preferred_models_by_mode || '{}') || {}; } catch { modelsByMode = {}; }
      try { reasoningByMode = JSON.parse(legacyRow.preferred_reasoning_by_mode || '{}') || {}; } catch { reasoningByMode = {}; }
      const mode = String(legacyRow.preferred_relay_mode || '').trim() || DEFAULT_RELAY_MODE;
      const model = String(modelsByMode?.[mode] || '').trim() || null;
      const effort = String(reasoningByMode?.[mode] || '').trim().toLowerCase() || null;
      if (model || effort) seedFlatPreference.run(model, effort, legacyRow.id);
    }
  }
}
if (!conversationColumns.includes('auto_compact_window')) {
  // Token count (not a percent); NULL = "Auto", i.e. the model-tuned default
  // the Claude CLI picks on its own. See shared/auto-compact-window.mjs.
  db.exec(`ALTER TABLE conversations ADD COLUMN auto_compact_window INTEGER`);
}
if (!conversationColumns.includes('thinking_enabled')) {
  // NULL = never set (read back as the relay default, which is ON),
  // 1 = on, 0 = off. See shared/claude-thinking.mjs.
  db.exec(`ALTER TABLE conversations ADD COLUMN thinking_enabled INTEGER`);
}
if (!conversationColumns.includes('thinking_display')) {
  // NULL = never set (read back as the relay default, 'summarized' —
  // visible thought bubbles), or 'summarized' / 'omitted'.
  // See shared/claude-thinking.mjs.
  db.exec(`ALTER TABLE conversations ADD COLUMN thinking_display TEXT`);
}
if (!conversationColumns.includes('configured_workspace_root_path')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN configured_workspace_root_path TEXT`);
}
if (!conversationColumns.includes('runtime_workspace_root_path')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN runtime_workspace_root_path TEXT`);
}
if (!conversationColumns.includes('compacted_into')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN compacted_into TEXT`);
}
if (!conversationColumns.includes('compacted_from')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN compacted_from TEXT`);
}
if (!conversationColumns.includes('summary_seed')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN summary_seed TEXT`);
}
if (!conversationColumns.includes('seed_pending')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN seed_pending INTEGER NOT NULL DEFAULT 0`);
}
if (!conversationColumns.includes('status')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN status TEXT NOT NULL DEFAULT 'active'`);
}
if (!conversationColumns.includes('title_source')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN title_source TEXT NOT NULL DEFAULT 'auto'`);
}
if (!conversationColumns.includes('draft_text')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN draft_text TEXT`);
}
if (!conversationColumns.includes('draft_updated_at')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN draft_updated_at TEXT`);
}
if (!conversationColumns.includes('draft_updated_by_client_id')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN draft_updated_by_client_id TEXT`);
}
if (!conversationColumns.includes('draft_attachments')) {
  db.exec(`ALTER TABLE conversations ADD COLUMN draft_attachments TEXT`);
}

db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_sessions_sdk_session_id ON runtime_sessions(sdk_session_id) WHERE sdk_session_id IS NOT NULL AND sdk_session_id != ''`);

const relayQuestionColumns = db.prepare(`PRAGMA table_info(relay_questions)`).all().map((c) => c.name);
if (relayQuestionColumns.length && !relayQuestionColumns.includes('sdk_session_id')) {
  db.exec(`ALTER TABLE relay_questions ADD COLUMN sdk_session_id TEXT`);
}
if (relayQuestionColumns.length && !relayQuestionColumns.includes('owner_worker_id')) {
  db.exec(`ALTER TABLE relay_questions ADD COLUMN owner_worker_id TEXT`);
}
if (relayQuestionColumns.length && !relayQuestionColumns.includes('continuation_id')) {
  db.exec(`ALTER TABLE relay_questions ADD COLUMN continuation_id TEXT`);
}
if (relayQuestionColumns.length && !relayQuestionColumns.includes('continuation_question_id')) {
  db.exec(`ALTER TABLE relay_questions ADD COLUMN continuation_question_id TEXT`);
}
if (relayQuestionColumns.length && !relayQuestionColumns.includes('structured_answer')) {
  db.exec(`ALTER TABLE relay_questions ADD COLUMN structured_answer TEXT`);
}
if (relayQuestionColumns.length && !relayQuestionColumns.includes('request_schema')) {
  db.exec(`ALTER TABLE relay_questions ADD COLUMN request_schema TEXT`);
}
if (relayQuestionColumns.length && !relayQuestionColumns.includes('attempt_id')) {
  // Stamped from the queue row at creation so stale-question cleanup can cancel
  // cards left behind by a superseded processing attempt.
  db.exec(`ALTER TABLE relay_questions ADD COLUMN attempt_id TEXT`);
}
db.exec(`CREATE INDEX IF NOT EXISTS idx_relay_questions_continuation ON relay_questions(continuation_id, continuation_question_id, status, created_at)`);

db.exec(`
  CREATE TABLE IF NOT EXISTS subagent_runs (
    id                  TEXT PRIMARY KEY,
    queue_message_id    TEXT NOT NULL,
    conversation_id     TEXT NOT NULL,
    parent_subagent_id  TEXT,
    display_name        TEXT,
    status              TEXT NOT NULL DEFAULT 'running',
    started_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,
    completed_at        TEXT,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_subagent_runs_queue
    ON subagent_runs(queue_message_id, started_at);
  CREATE INDEX IF NOT EXISTS idx_subagent_runs_conversation
    ON subagent_runs(conversation_id, status);
`);

// Existing databases pick up the workflow_runs side table here; fresh ones get
// it from the main schema block above (same dual-declaration pattern as
// subagent_runs).
db.exec(`
  CREATE TABLE IF NOT EXISTS workflow_runs (
    id                  TEXT PRIMARY KEY,
    response_message_id TEXT NOT NULL,
    conversation_id     TEXT NOT NULL,
    run_index           INTEGER NOT NULL DEFAULT 0,
    digest_json         TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_workflow_runs_response
    ON workflow_runs(response_message_id, run_index);
  CREATE INDEX IF NOT EXISTS idx_workflow_runs_conversation
    ON workflow_runs(conversation_id);
`);

// Existing databases pick up preview_cards here; fresh ones get it from the
// main schema block above (same dual-declaration pattern as workflow_runs).
db.exec(`
  CREATE TABLE IF NOT EXISTS preview_cards (
    id                  TEXT PRIMARY KEY,
    queue_message_id    TEXT NOT NULL,
    response_message_id TEXT,
    conversation_id     TEXT NOT NULL,
    preview_json        TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_preview_cards_response
    ON preview_cards(response_message_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_preview_cards_queue
    ON preview_cards(queue_message_id);
`);

const relayActivityColumns = db.prepare(`PRAGMA table_info(relay_activity)`).all().map((c) => c.name);
if (relayActivityColumns.length && !relayActivityColumns.includes('subagent_run_id')) {
  db.exec(`ALTER TABLE relay_activity ADD COLUMN subagent_run_id TEXT`);
}
// Structured payload for activity rows that the transcript renders as more
// than prose — today only the Claude compaction boundary
// ({kind:'compact_boundary', preTokens, postTokens}), which becomes a
// full-width break row instead of a line inside the tool-activity details.
if (relayActivityColumns.length && !relayActivityColumns.includes('metadata_json')) {
  db.exec(`ALTER TABLE relay_activity ADD COLUMN metadata_json TEXT`);
}
const relayThoughtColumns = db.prepare(`PRAGMA table_info(relay_thought)`).all().map((c) => c.name);
if (relayThoughtColumns.length && !relayThoughtColumns.includes('subagent_run_id')) {
  db.exec(`ALTER TABLE relay_thought ADD COLUMN subagent_run_id TEXT`);
}
db.exec(`
  DELETE FROM relay_thought
  WHERE id IN (
    SELECT older.id
    FROM relay_thought AS older
    JOIN relay_thought AS newer
      ON older.queue_message_id = newer.queue_message_id
     AND older.reasoning_id = newer.reasoning_id
     AND older.reasoning_id IS NOT NULL
     AND older.reasoning_id != ''
     AND (
       older.seq < newer.seq
       OR (older.seq = newer.seq AND older.id < newer.id)
     )
  )
`);
db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_thought_queue_reasoning
    ON relay_thought(queue_message_id, reasoning_id)
    WHERE reasoning_id IS NOT NULL AND reasoning_id != ''
`);
const relayStreamEventColumns = db.prepare(`PRAGMA table_info(relay_stream_events)`).all().map((c) => c.name);
if (relayStreamEventColumns.length && !relayStreamEventColumns.includes('subagent_run_id')) {
  db.exec(`ALTER TABLE relay_stream_events ADD COLUMN subagent_run_id TEXT`);
}
const modelVariantColumns = db.prepare(`PRAGMA table_info(model_variants)`).all().map((c) => c.name);
if (modelVariantColumns.length && !modelVariantColumns.includes('context_limit_tokens')) {
  db.exec(`ALTER TABLE model_variants ADD COLUMN context_limit_tokens INTEGER`);
}
if (modelVariantColumns.length && !modelVariantColumns.includes('long_context_limit_tokens')) {
  db.exec(`ALTER TABLE model_variants ADD COLUMN long_context_limit_tokens INTEGER`);
}
if (modelVariantColumns.length && !modelVariantColumns.includes('pricing_json')) {
  db.exec(`ALTER TABLE model_variants ADD COLUMN pricing_json TEXT`);
}
// Per-model catalog metadata (vendor, picker category, real context window,
// runtime-reported reasoning efforts, ...) persisted with the variant rows so a
// restart serves it before the next worker/discovery snapshot arrives.
if (modelVariantColumns.length && !modelVariantColumns.includes('metadata_json')) {
  db.exec(`ALTER TABLE model_variants ADD COLUMN metadata_json TEXT`);
}

// Old live chats with no model keep their provider's former default, once.
// After the conversation columns it reads. Until it runs such a chat's turns
// fail with "Choose a model in ⚙", so a failure is logged and retried next boot.
try {
  const oldChatModels = migrateOldChatModels(db);
  if (oldChatModels.applied) console.log(oldChatModelsLogLine(oldChatModels));
} catch (error) {
  console.warn(`[models] migration 0056 failed; retrying on next boot: ${error?.message || error}`);
}

// Pipeline step sessions made before executor `mcp` get no MCP server they
// were not given, once: only for a database stamped below 91 (the stamp is
// written just below), so a later step session keeps the servers it names.
// A failure keeps the stamp below 91, so the next boot tries it again.
let stampVersion = SCHEMA_VERSION;
const stampedBefore = readSchemaVersion(db);
if (needsStepSessionsMcpOff(stampedBefore)) {
  try {
    const stepSessions = migrateStepSessionsMcpOff(db);
    if (stepSessions.applied) console.log(`[pipelines] migration 0091: MCP servers off in ${stepSessions.sessions} step session(s) made before executor mcp`);
  } catch (error) {
    stampVersion = Math.min(SCHEMA_VERSION, STEP_SESSIONS_MCP_OFF_VERSION - 1);
    console.warn(`[pipelines] migration 0091 failed; retrying on next boot: ${error?.message || error}`);
  }
}

// Last: stamped once every step above has been attempted. A step that only
// logs its failure (0056) is tried again on the next boot, stamp or not.
db.pragma(`user_version = ${stampVersion}`);
}
