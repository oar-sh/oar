import nodeFs from 'node:fs';
import nodePath from 'node:path';
import { randomUUID } from 'crypto';

import { buildClaudeUserContent } from './claude-attachments.mjs';
import {
  compactBoundaryActivityAction,
  compactCancelledActivityAction,
  compactPendingActivityAction,
  createSdkMessageNormalizer,
  displayToolName,
  formatApiRetryNotice,
  isSubagentToolName,
  summarizeToolInput,
} from './sdk-message-normalizer.mjs';
import { digestFromRunRecord, digestFromJournal } from './workflow-progress-digest.mjs';
import { createClaudeSessionRootResolver } from '../services/claude-session-root-service.mjs';
import {
  startClaudeSession,
  createCanUseTool,
  isPersonOnlyAsk,
  isSensitiveFileAsk,
  readContextUsage,
  readPlanUsage,
  normalizeClaudeEffort,
  claudeUltracodeFlagSettings,
  claudeAttributionFlagSettings,
  claudeThinkingFlagSettings,
  applyThinkingDisplay,
  normalizeAutoCompactWindow,
  permissionModeForRelayMode,
} from './claude-sdk-adapter.mjs';
import { parseThinkingDisplay, parseThinkingEnabled } from '../../shared/claude-thinking.mjs';
import { sameClaudeAttribution } from '../../shared/claude-attribution.mjs';
import { formatAutoCompactWindowLabel } from '../../shared/auto-compact-window.mjs';
import { relocateClaudeTranscriptForCwd } from './claude-transcript-relocator.mjs';
import {
  attemptFields,
  buildSteerSettleFailure,
  createClaudeTurnPublisher,
  isStaleAttemptError,
} from './claude-turn-publisher.mjs';
import { createSubagentTimelineRecorder } from './subagent-timeline-recorder.mjs';
import { SUBAGENT_TASK_TYPES } from '../../shared/subagent-timeline.mjs';
import { createAskUserBridge } from '../../shared/ask-user-bridge.mjs';
import { createRemoteRelayToolGate } from '../../shared/remote-relay-tool-core.mjs';
import { buildRelayStopFailure } from '../../shared/relay-stop-failure.mjs';
import { createClaudeQuietTurnWatch } from './claude-quiet-turn.mjs';
import { abortCliProcess, killWindowsProcessTree } from './claude-cli-process.mjs';
import { createKeptPosts } from '../../shared/worker-runtime/kept-posts.mjs';
import { explainLaunchFailure, missingWorkingDirectoryError } from '../../shared/worker-runtime/working-directory.mjs';
import {
  ANSWERED_ELSEWHERE_KIND,
  DELIVERY_ANSWERED_ELSEWHERE_TEXT,
  STEER_FOLDED_TEXT,
  STEER_STOPPED_TEXT,
} from '../../shared/steer-settle-markers.mjs';
import { stripSteerNote, withSteerNoteContent } from '../../shared/steer-note.mjs';
import { isRelayAutomatedDelivery } from '../../shared/relay-events.mjs';
import {
  stripSlashCommandGuard,
  stripSlashCommandGuardContent,
  withSlashCommandGuardContent,
} from '../../shared/slash-command-guard.mjs';
import { createUsageLimitTracker } from '../../shared/claude-usage-limit.mjs';
import {
  discoverTaskOutputPaths, shellCommandsOf, exitCodeFromSummary, isShellTaskType, outputDirOf, usableOutputPath,
} from './task-output-discovery.mjs';
import {
  checkClaudeSubscriptionInit,
  describeClaudeSubscriptionFailure,
  isKnownApiKeySource,
} from './claude-subscription-key-check.mjs';

/**
 * Which system-prompt append a relay mode gets (claude-sdk-adapter's
 * MODE_SYSTEM_PROMPT_APPEND). The append is fixed at process spawn, so a mode
 * change across turns only forces a process recycle when the append class
 * differs AND nothing (background tasks, queued continuations) would die with
 * the process; otherwise the turn runs with the previous append and the
 * functionally important switch (permission mode) is applied live.
 */
function modeAppendClass(relayMode) {
  const mode = String(relayMode || 'agent').trim().toLowerCase();
  return mode === 'ask' || mode === 'autopilot' ? mode : 'none';
}

export { STEER_FOLDED_TEXT, STEER_STOPPED_TEXT };

const MAX_TASK_TOOL_CALL_CHARS = 300;
/** Output paths remembered per process (one per backgrounded shell). */
const MAX_TASK_OUTPUT_PATHS = 200;

// ---------------------------------------------------------------------------
// Workflow progress sources (CLI 2.1.226 on-disk formats)
//
// A `local_workflow` task's tree lives under the native session's project
// directory: `<sessionDir>/subagents/workflows/<runId>/journal.jsonl` is
// appended live while the run executes, and `<sessionDir>/workflows/
// <runId>.json` (the run record, the only place carrying `taskId`) is written
// only at completion. The poller reads the journal mid-run and switches to the
// run record the moment it exists.

/** Run ids and agent ids are joined into paths, so both are validated first. */
const WORKFLOW_FS_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/**
 * Mid-run nothing on disk maps runId→taskId, so run directories are matched
 * to the task by time instead: the task's startedAt is worker wall clock while
 * dir mtimes come from the filesystem, and this slack absorbs the skew.
 */
const WORKFLOW_RUN_MATCH_SLACK_MS = 15_000;
const MAX_WORKFLOW_RECORDS_SCANNED = 25;
const MAX_WORKFLOW_JOURNAL_BYTES = 2 * 1024 * 1024;
const MAX_WORKFLOW_RECORD_BYTES = 8 * 1024 * 1024;
const AGENT_LABEL_READ_BYTES = 8_192;

function workflowMtimeMs(candidate) {
  try {
    return Number(nodeFs.statSync(candidate).mtimeMs) || 0;
  } catch {
    return 0;
  }
}

/** Up to `maxBytes` of a file as utf8, or null when it cannot be read. */
function readBoundedUtf8(filePath, maxBytes) {
  let fd = null;
  try {
    fd = nodeFs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(maxBytes);
    const bytes = nodeFs.readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.toString('utf8', 0, bytes);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { nodeFs.closeSync(fd); } catch {}
    }
  }
}

/** Parse `<sessionDir>/workflows/<runId>.json`, or null. */
function readWorkflowRunRecord(sessionDir, runId) {
  if (!WORKFLOW_FS_NAME_PATTERN.test(runId)) return null;
  const text = readBoundedUtf8(nodePath.join(sessionDir, 'workflows', `${runId}.json`), MAX_WORKFLOW_RECORD_BYTES);
  if (!text) return null;
  try {
    const record = JSON.parse(text);
    return record && typeof record === 'object' ? record : null;
  } catch {
    return null;
  }
}

/**
 * Find the run record whose `taskId` matches — the only authoritative
 * runId↔taskId join, available once the record is written (completion). Only
 * records touched since the task started (minus slack) are parsed, so a
 * session's pile of past run records costs one stat each, not a parse.
 */
function scanWorkflowRunRecords({ sessionDir, taskId, startedAt }) {
  const workflowsDir = nodePath.join(sessionDir, 'workflows');
  let entries = [];
  try {
    entries = nodeFs.readdirSync(workflowsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const runId = entry.name.slice(0, -'.json'.length);
    if (!WORKFLOW_FS_NAME_PATTERN.test(runId)) continue;
    const modifiedAt = workflowMtimeMs(nodePath.join(workflowsDir, entry.name));
    if (startedAt && modifiedAt < startedAt - WORKFLOW_RUN_MATCH_SLACK_MS) continue;
    candidates.push({ runId, modifiedAt });
  }
  candidates.sort((a, b) => b.modifiedAt - a.modifiedAt);
  for (const candidate of candidates.slice(0, MAX_WORKFLOW_RECORDS_SCANNED)) {
    const record = readWorkflowRunRecord(sessionDir, candidate.runId);
    if (record && String(record.taskId || '').trim() === taskId) return record;
  }
  return null;
}

/**
 * Locate the LIVE run directory for a task, heuristically: among the run
 * directories under `<sessionDir>/subagents/workflows/`, keep those whose own
 * mtime or journal mtime is at or after the task's startedAt minus the slack,
 * and pick the newest. The caller caches the match per taskId; a later run record
 * whose taskId disagrees clears that cache (concurrent workflows can tie the
 * newest-dir pick to the wrong task until their records land).
 */
function findLiveWorkflowRunId({ sessionDir, startedAt }) {
  const runsDir = nodePath.join(sessionDir, 'subagents', 'workflows');
  let entries = [];
  try {
    entries = nodeFs.readdirSync(runsDir, { withFileTypes: true });
  } catch {
    return '';
  }
  let bestRunId = '';
  let bestModifiedAt = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !WORKFLOW_FS_NAME_PATTERN.test(entry.name)) continue;
    const runDir = nodePath.join(runsDir, entry.name);
    const modifiedAt = Math.max(
      workflowMtimeMs(runDir),
      workflowMtimeMs(nodePath.join(runDir, 'journal.jsonl')),
    );
    if (startedAt && modifiedAt < startedAt - WORKFLOW_RUN_MATCH_SLACK_MS) continue;
    if (modifiedAt > bestModifiedAt) {
      bestModifiedAt = modifiedAt;
      bestRunId = entry.name;
    }
  }
  return bestRunId;
}

/** Parsed lines of a run directory's journal.jsonl, or null when unreadable. */
function readWorkflowJournal(runDir) {
  const text = readBoundedUtf8(nodePath.join(runDir, 'journal.jsonl'), MAX_WORKFLOW_JOURNAL_BYTES);
  if (text === null) return null;
  const entries = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // A half-appended (or truncated-by-cap) line parses on a later poll.
    }
  }
  return entries;
}

/** JSON string body → text, tolerating a fragment cut mid-escape-sequence. */
function unescapeJsonStringFragment(fragment) {
  for (let cut = 0; cut < 6 && cut < fragment.length; cut += 1) {
    try {
      return JSON.parse(`"${fragment.slice(0, fragment.length - cut)}"`);
    } catch {
      // The tail may be a split escape sequence; trim one char and retry.
    }
  }
  return '';
}

/**
 * The live label for one workflow agent: the first line of its
 * `agent-<agentId>.jsonl` is `{"type":"user","message":{role,content},...}`
 * where `message.content` is the agent's prompt — its first ~160 chars are
 * the best mid-run label (the run record's `label` only exists at
 * completion). Only the first ~8KB is read; a first line longer than that is
 * recovered via a raw `"content":"…"` match on the chunk.
 */
function readWorkflowAgentLabel(runDir, agentId) {
  if (!WORKFLOW_FS_NAME_PATTERN.test(agentId)) return '';
  const chunk = readBoundedUtf8(nodePath.join(runDir, `agent-${agentId}.jsonl`), AGENT_LABEL_READ_BYTES);
  if (!chunk) return '';
  const newlineIndex = chunk.indexOf('\n');
  const firstLine = newlineIndex === -1 ? chunk : chunk.slice(0, newlineIndex);
  let content = null;
  try {
    content = JSON.parse(firstLine)?.message?.content;
  } catch {
    const match = /"content"\s*:\s*"((?:[^"\\]|\\.){1,400})/.exec(firstLine);
    if (match) content = unescapeJsonStringFragment(match[1]);
  }
  if (Array.isArray(content)) {
    content = content.find((block) => block?.type === 'text')?.text;
  }
  if (typeof content !== 'string') return '';
  return content.replace(/\s+/g, ' ').trim().slice(0, 160);
}

/**
 * Default session-dir resolution for the workflow poller: the same
 * `<configRoot>/projects/<slug(cwd)>/<nativeSessionId>/` derivation the
 * transcript relocator uses, via the shared session-root resolver (which owns
 * the cwd slug, the CLAUDE_CONFIG_DIR/~/.claude root order, the scan fallback,
 * and caching). Injectable so tests can point the poller at a temp dir.
 */
function createDefaultWorkflowSessionDirResolver() {
  let resolver = null;
  return ({ nativeSessionId, cwd }) => {
    if (!resolver) resolver = createClaudeSessionRootResolver();
    const resolved = resolver.resolveClaudeSessionRoot({
      claudeNativeSessionId: nativeSessionId,
      workspaceRootPath: cwd,
    });
    return resolved?.sessionRootPath || '';
  };
}

/** The text a user content payload streams as — the replay-matching key. */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text')
    .map((block) => String(block.text || ''))
    .join('\n');
}

/**
 * A turn-opening user message in the SDK stream: top-level (not a subagent's),
 * carrying prompt text rather than tool_result blocks. Both our own pushed
 * messages and the CLI's task-notification continuations replay this way.
 */
function turnOpeningUserSignature(sdkMessage) {
  if (sdkMessage?.type !== 'user' || sdkMessage?.parent_tool_use_id) return null;
  const content = sdkMessage?.message?.content;
  // A steered push carries the hidden steer note, and a "/x" the slash-command
  // guard (shared/slash-command-guard.mjs); every comparison is against the
  // user's own text, so both are stripped here, once, for all of them.
  if (typeof content === 'string') return stripSteerNote(stripSlashCommandGuard(content));
  if (!Array.isArray(content)) return null;
  if (content.some((block) => block?.type === 'tool_result')) return null;
  // Unlike turnOpeningUserText this keeps '' — an attachment-only message
  // replays with an empty text block, and the absorbed-steering match must
  // still recognize it (expectedText is '' for those too).
  return stripSteerNote(contentText(stripSlashCommandGuardContent(content)));
}

function turnOpeningUserText(sdkMessage) {
  const text = turnOpeningUserSignature(sdkMessage);
  return text || null;
}

/**
 * The CLI synthesizes a user-role message when a background task settles. The
 * SDK stamps its provenance structurally: `SDKUserMessage.origin` is an
 * `SDKMessageOrigin`, and a settled task's continuation carries
 * `{ kind: 'task-notification' }` (sdk.d.ts). The compaction's own summary
 * replay carries no `origin` at all (incident transcript row 1514).
 *
 * The `<task-notification>` opening tag — which the CLI documents to the model
 * as the way to recognize these ("they look like user messages but are not") —
 * is kept as a fallback for emitters that predate the field. It can only push
 * the answer toward "not the compaction's replay", which is the safe
 * direction: not adopting merely restores the pre-fix behaviour, while a wrong
 * adoption closes the user's row with another turn's answer.
 */
const TASK_NOTIFICATION_TAG_PREFIX = '<task-notification';

/**
 * The first text block's raw text, or null when there is none to read. Real
 * notification rows carry `content` as a plain string (242 of them on disk),
 * not a block array, so both spellings are read.
 */
function firstTextBlock(sdkMessage) {
  const content = sdkMessage?.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const first = content[0];
  return first?.type === 'text' ? String(first.text || '') : null;
}

/** A settled background task's continuation, by origin or by leading tag. */
function isTaskNotificationReplay(sdkMessage) {
  if (String(sdkMessage?.origin?.kind || '') === 'task-notification') return true;
  const text = firstTextBlock(sdkMessage);
  return text !== null && text.trimStart().startsWith(TASK_NOTIFICATION_TAG_PREFIX);
}

/**
 * The CLI's own record of a command that ran locally, replayed on the stream
 * as a user-role message. The one the relay causes is the model switch:
 * `set_model` on a conversation another model already answered writes the
 * "/model" breadcrumbs into the transcript and replays the
 * `<local-command-stdout>Set model to …` one (`isReplay: true`, string
 * content, no `origin`) BEFORE it answers the control request — read in the
 * CLI binaries 2.1.261 to 2.1.283. A session that was never answered gets no
 * breadcrumb, which is why a probe on a fresh session only ever shows the
 * re-init. Only the two output tags count, and only on a replay the CLI wrote
 * itself (no origin, not inside a subagent): output is never a prompt, so it
 * never opens a turn. A `<command-name>` record is left alone on purpose: it
 * heads prompt-type slash commands and skills, which do open one.
 */
const LOCAL_COMMAND_OUTPUT_TAG_PREFIXES = Object.freeze([
  '<local-command-stdout>',
  '<local-command-stderr>',
]);

function isLocalCommandReplay(sdkMessage) {
  if (sdkMessage?.isReplay !== true) return false;
  if (sdkMessage.origin || sdkMessage.parent_tool_use_id) return false;
  const text = firstTextBlock(sdkMessage);
  if (text === null) return false;
  const trimmed = text.trimStart();
  return LOCAL_COMMAND_OUTPUT_TAG_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

/**
 * Whether a turn the CLI opened by itself may be the compaction re-opening a
 * delivered turn, rather than something else the CLI decided to say.
 *
 * Tested POSITIVELY, and it has to be: `SDKMessageOrigin` is a nine-member
 * union (`human`, `channel`, `peer`, `task-notification`, `coordinator`,
 * `unclassified`, `observer`, …), so "not a task notification" is fail-OPEN —
 * a cross-session `peer` message or an `auto-continuation` would be read as
 * the compaction's summary and would permanently steal the delivered row. The
 * compact summary is the CLI's own synthesized replay and carries NO `origin`
 * at all (incident transcript row 1514: `origin=None`), so any stamped
 * provenance disqualifies it. The `<task-notification>` tag stays as a second
 * disqualifier for emitters that predate `origin`.
 *
 * Failing closed costs only the pre-fix behaviour (the row waits for its own
 * replay); failing open closes a user's row with another turn's answer.
 */
function isCompactionReplayCandidate(sdkMessage) {
  if (firstTextBlock(sdkMessage) === null) return false;
  if (sdkMessage?.origin !== undefined && sdkMessage?.origin !== null) return false;
  return !isTaskNotificationReplay(sdkMessage);
}

/**
 * The bookkeeping result a resumed session emits after replaying an
 * orphaned-task notification: zero API work, nothing to publish. Detected at
 * the process level (in addition to the normalizer's own skip) so it can never
 * open or close a turn context.
 */
function isPhantomResult(sdkMessage) {
  return sdkMessage?.type === 'result'
    && sdkMessage.subtype === 'success'
    && sdkMessage.is_error !== true
    && Number(sdkMessage.num_turns) === 0
    && Number(sdkMessage.duration_api_ms) === 0;
}

/**
 * Run a relay conversation against ONE persistent Claude CLI process.
 *
 * The pre-existing runner spawned a CLI per turn and held its stdin open
 * ("input gate linger") while background subagents ran — which meant
 * backgrounded Bash/Monitor tasks died seconds after each reply and their
 * "you will be notified" continuations never happened (incident conv
 * `2353a9eb`). Here the process outlives turns: delivered relay messages are
 * pushed into the same streaming-input query, background tasks keep running
 * between turns, and the continuation turns the CLI dequeues when a task
 * settles are published as their own relay turns (synthetic queue rows via
 * POST /api/continuation-turn).
 *
 * Lifecycle: the process stays alive while a turn is active or queued, any
 * background task is live, a settled task's continuation is still due, or a
 * canUseTool round-trip (question / permission) is pending. With none of
 * those it idles out after `idleShutdownMs` and the CLI exits; the next
 * delivered message respawns it with `resume`. `getBackgroundTaskTimeoutMs`
 * (0 = unlimited) caps how long tasks alone may hold the process — on expiry
 * every live task is stopped via the SDK and the wind-down proceeds through
 * the normal notification/continuation path.
 */

// A Claude chat's billing named by a delivered row or a worker kind: the
// subscription ('claude') or the saved API key ('claude-api'); '' otherwise.
function claudeBillingOf(value) {
  const billing = String(value || '').trim().toLowerCase();
  return billing === 'claude' || billing === 'claude-api' ? billing : '';
}
export function createClaudeSessionRunner({
  api,
  sdkSessionId,
  cwd,
  defaultModel = '',
  controlPoller,
  pathToClaudeCodeExecutable = '',
  startClaudeSessionImpl = startClaudeSession,
  readContextUsageImpl = readContextUsage,
  readPlanUsageImpl = readPlanUsage,
  scanPlanBehaviorsImpl = undefined, // the transcript scan's own process (claude-turn-publisher.mjs's default)
  relocateTranscriptImpl = relocateClaudeTranscriptForCwd,
  // The error a spawn in `cwd` fails with up front, or null (shared/worker-runtime/working-directory.mjs).
  checkWorkingDirectoryImpl = missingWorkingDirectoryError,
  idleShutdownMs = 10 * 60_000,
  getBackgroundTaskTimeoutMs = () => 0,
  // The per-conversation auto-compact window (token count, null = Auto). Read
  // per turn rather than captured: the CLI only takes it at spawn, so a
  // slider change picked up on the next delivery respawns an idle process
  // (adaptProcess).
  getAutoCompactWindow = () => null,
  // What this session's commits say (shared/claude-attribution.mjs); null
  // leaves the CLI's own attribution. Piggybacked on deliveries like the
  // window above.
  getAttribution = () => null,
  // How long a backgrounded Bash command may run without its own timeout
  // (ms; the relay's Claude setting). Read at spawn only: the CLI takes it
  // from its environment, so a change applies to the next process.
  getBackgroundCommandLimitMs = () => null,
  // The per-conversation thinking state ({enabled, display}); read per turn
  // like the window, so a settings change reaches a running process on its
  // next delivery.
  getThinking = () => ({ enabled: null, display: '' }),
  lifecyclePollMs = 5_000,
  // The quiet-turn watchdog's windows, the grace an interrupted turn has to
  // end, and what counts as a clock jump: see claude-quiet-turn.mjs.
  quietTurnWindowsMs = undefined,
  interruptGraceMs = 60_000,
  clockJumpMs = undefined,
  // Windows only: ends the CLI's process tree when the worker stops the CLI.
  platform = process.platform,
  killCliTreeImpl = killWindowsProcessTree,
  // A settled task's continuation normally begins within ~1s; when nothing
  // arrives inside this window the notification was silent (skip_transcript)
  // and must stop pinning the process.
  notificationGraceMs = 60_000,
  // How long a delivered entry may sit unattached (no active turn, no live
  // tasks, quiet stream) before the watchdog fails its row over. Must exceed
  // the slowest cold start observed; the primary absorbed-steering fix in
  // resolveContext should make this fire only for unknown variants.
  pendingDeliveredTimeoutMs = 5 * 60_000,
  // How long a STEERED entry (pushed while a turn was already running) may sit
  // unattached once the process goes idle before it is settled as merged into
  // the turn it was folded into. The CLI folds a mid-turn push into the running
  // turn and answers with one result on that turn, without replaying the
  // steered text — so a short grace after idle (long enough to rule out the CLI
  // opening its own turn for it, which it does immediately if at all) is all it
  // takes to distinguish a fold from a queued run. Far below the watchdog so a
  // folded row settles as answered, not failed with a "resend" error.
  steeredFoldGraceMs = 2_000,
  // How long a NON-steered entry may sit unattached after a continuation that
  // opened over it has published its answer, with the stream quiet and no
  // turn starting, before it is settled as answered by that continuation. The
  // CLI starts the turn of a message queued behind another one when that
  // turn ends, and every turn opens with an init, which takes the entry out
  // of this settle for good. So the window only has to outlast the gap up to
  // that init (input processing, hooks); it is sized well above it because a
  // settle that comes too early costs the user the real answer's place.
  // Without the settle the row held every later message out of the worker
  // until the watchdog failed it minutes later. 0 = disabled.
  strandedSettleMs = 45_000,
  // Backstop for the compaction hold. A compaction is announced ONCE by
  // `status: 'compacting'` (the CLI's periodic re-emit is gated on the
  // remote-control client's activity callback, which the plain SDK `query()`
  // never registers) and is released by the boundary, by a terminating status,
  // or by the process dying — this cap only matters when none of those ever
  // arrives. It gates the pending-delivered watchdog, idle shutdown and the
  // mode-change recycle, so it is sized far above any plausible compaction
  // (measured: 133 s for 614k tokens) rather than tightly: releasing late
  // leaves an idle CLI up a few minutes longer, releasing early kills a live
  // compaction mid-flight.
  compactionStaleMs = 10 * 60_000,
  // How long after a compaction signal a delivered message may still adopt the
  // turn the CLI opens by itself. The replay follows the boundary within
  // milliseconds; this only has to outlast that gap, and the window is spent
  // by the first turn to open regardless.
  compactReplayAdoptionMs = 60_000,
  continuationRetryDelayMs = 500,
  // How long a delivered turn that opens over a finished continuation waits
  // for that continuation's row to register, so its answer publishes first.
  continuationRegistrationWaitMs = 10_000,
  // Backoff between attempts to save a consumed steer's settle marker (~31 s
  // in all); after the last one the row fails terminally instead.
  settleRetryDelaysMs = [1_000, 2_000, 4_000, 8_000, 8_000, 8_000],
  // How many times the terminal failure itself is posted before the worker
  // stops trying and hands the row to the relay via the heartbeat's
  // `settleFailed` (a persistent HTTP error — say a 401 after a token change —
  // would otherwise spin forever).
  maxTerminalSettleAttempts = 5,
  // After a Stop that cut off pushed steers, the CLI immediately opens a
  // follow-up turn for them (a bare init, no user replay) that re-runs the
  // interrupted tool call before answering (SDK probe 2026-09-24, CLI
  // 2.1.281). A turn starting within this window of the Stop — or of the
  // previous suppressed turn's end — is interrupted before it can do anything.
  stopFollowUpWindowMs = 3_000,
  // How long a stopped turn's row stays reported to the heartbeat after its
  // interrupt and final publishes resolved (the abort ack is still landing),
  // and the hard cap on that linger.
  stoppedRowLingerMs = 5_000,
  stoppedRowLingerMaxMs = 60_000,
  // False while the connected relay does not understand the `steering-held`
  // hand-back (a worker updated on disk before the relay restarted): a held
  // delivery is then pushed the legacy way instead of being handed back into
  // a retry-and-backoff requeue.
  canHandBackHeldDelivery = () => true,
  workflowPollMs = 2_000,
  resolveWorkflowSessionDirImpl = null,
  askUserBridgeOptions = {},
  // Called with `true`/`false` whenever the runner flips between accepting
  // deliveries and holding them (see isDeliveryHeld). The worker wires it to
  // the socket link: a hold withdraws the relay's readiness, and its end
  // re-arms it at once so a held message steers into the resumed turn.
  onDeliveryReadinessChange = () => {},
  // The relay turned this worker's newest task set away (`stale`): the
  // worker asks for a heartbeat, on which the relay learns which process
  // holds the session and asks for the set again.
  onBackgroundTaskSetStale = () => {},
  // Whether CLI processes carry the relay's `relay_tool` tool
  // (shared/remote-relay-tool-core.mjs). Default: ask the relay.
  remoteRelayToolGate = null,
  // Records every sub-agent's frames as its timeline, run-scoped (see
  // subagent-timeline-recorder.mjs). Injectable for tests.
  subagentTimelineRecorder = null,
  // Another endpoint for the CLI (../deepseek-worker/deepseek-claude-backend.mjs):
  // its spawn environment, model ids and effort, and what it reports. null is
  // Claude through the host's login.
  backend = null,
  dbg = () => {},
} = {}) {
  // The backend that maps models, effort, thinking and images into its own
  // terms. A backend on Claude's own models (`claudeModels`, the Claude API
  // backend) brings only its environment, its failures and what it reports:
  // everything model-shaped stays exactly as the Claude worker has it.
  const modelBackend = backend && backend.claudeModels !== true ? backend : null;
  // The kind of worker this runner is part of: 'claude' on the host's login,
  // else the backend's provider ('claude-api', 'deepseek').
  const workerKind = String(backend?.providerType || backend?.id || 'claude').trim().toLowerCase();
  // A relay-announced billing swap is noted once per worker.
  let billingSwapNoted = false;
  let readOnlyImport = false;
  // Neither Claude's plan windows nor its usage limit exist on another backend.
  const readPlanUsageForTurn = backend && !backend.reportsPlanUsage ? async () => null : readPlanUsageImpl;
  const timelineRecorder = subagentTimelineRecorder || createSubagentTimelineRecorder({ api, conversationId: sdkSessionId, dbg });
  const publisher = createClaudeTurnPublisher({
    api,
    dbg,
    takeWorkflowRuns: () => drainSettledWorkflowRuns(),
    scanPlanBehaviorsImpl,
    // Both Claude billings report to the Claude API booking; DeepSeek has its own.
    ...(claudeBillingOf(workerKind) ? { billingUsageRoute: '/api/claude-api-usage', billingKind: workerKind } : {}),
    // Every Claude-family worker books its turns' tokens.
    turnTokenProvider: workerKind,
    ...(typeof backend?.turnTokenCost === 'function' ? { turnTokenCost: backend.turnTokenCost } : {}),
    ...(backend
      ? {
          describeFailure: backend.describeFailure,
          runtimeLabel: backend.label || 'DeepSeek',
          failureCodePrefix: backend.id || 'deepseek',
          reportsPlanUsage: backend.reportsPlanUsage !== false,
          usageRoute: backend.usageRoute || null,
          ...(modelBackend
            ? {
                usageModelKey: modelBackend.relayModel,
                relayModel: (value) => (value ? modelBackend.relayModel(value) : value),
              }
            : {}),
        }
      // The subscription worker's own refusal: a turn that came up on an API key.
      : { describeFailure: describeClaudeSubscriptionFailure }),
  });
  // A running turn that went quiet, and an interrupt the CLI does not act on.
  const quietTurn = createClaudeQuietTurnWatch({
    getProc: () => proc, api, publisher, controlPoller, dbg, quietTurnWindowsMs, interruptGraceMs, clockJumpMs,
    lifecyclePollMs, isCompacting, syncDeliveryReadiness, hardAbortProcess, closeContext,
  });
  // `relay_tool` is registered only while this relay has paired remotes.
  // Asked once when the worker starts, and again whenever a CLI process winds
  // down, so a remote paired later reaches the next process. A cold spawn
  // waits for the pending answer (handlePendingPayload): the tool list is
  // fixed per process, and the first delivery can beat the startup GET.
  const remoteRelayGate = remoteRelayToolGate || createRemoteRelayToolGate({ api });
  void remoteRelayGate.refresh();
  // The subscription's usage limit as the CLI reports it. Runner-level: the
  // limit is the account's, not the CLI process's.
  const usageLimit = backend && !backend.reportsUsageLimit
    ? { observe: () => null, classifyResult: () => null, classifyException: () => null }
    : createUsageLimitTracker();
  const resolveWorkflowSessionDir = resolveWorkflowSessionDirImpl || createDefaultWorkflowSessionDirResolver();
  let claudeNativeSessionId = '';
  let proc = null;
  // Turn-opening deliveries between entry and push (adaptProcess and a cold
  // spawn await in between); counted so a second delivery arriving in that
  // gap is held instead of racing the first into the CLI.
  let admittingDeliveries = 0;
  // Settings re-inits (see the init handler). The window opens at
  // adaptProcess's first control request — never when nothing changes — and
  // closes when the delivery it serves is registered in pendingDelivered; the
  // count is how many bare inits inside it are our own. A count, not a flag:
  // a continuation the CLI opens inside the same window inits the same way,
  // and ignoring every init there swallowed its boundary and swapped its
  // answer with the delivered one. Over-counting (a request that never
  // re-inits) only degrades to that. Some CLI paths merely mark the init
  // stale and re-init when the pushed input is dequeued; that init lands
  // after the window, in the delivered-row branch. Known gap: when that
  // happens AND a continuation inits inside the window, the continuation's
  // init is taken for ours and its answer attaches to the delivered row —
  // the same misattribution as a continuation whose init follows the push.
  let settingsReinitsOwed = 0;
  let settingsWindowOpen = false;
  // Row publishes that the process-level bookkeeping of one SDK message
  // decided on (the compaction entries); handleSdkMessage drains them right
  // after it, before the message's own actions.
  const queuedProcessActions = [];
  let lastReportedDeliveryReady = true;
  // Rows whose prompt the CLI consumed and whose settle marker is being saved
  // (id → relay message). Runner-level, not per process: a process dying
  // mid-settle must not drop them from the heartbeat's owned set.
  const settlingMessages = new Map();
  // id → terminalError for settling rows the worker gave up posting; reported
  // in the heartbeat's `settleFailed` until the relay confirms it failed them.
  const settleFailedTerminals = new Map();
  // Settle notices of background tasks whose post failed (the relay was
  // away): sent again after the next heartbeat it answers.
  // Every post of the task set carries its place in this worker's order:
  // two posts can overtake each other on the way, and the relay applies the
  // newer one only. `epoch` tells this process from one before it.
  const taskSetEpoch = Date.now();
  let taskSetSeq = 0;
  const nextTaskSetOrder = () => ({ epoch: taskSetEpoch, seq: ++taskSetSeq });
  let taskSetStaleNotedAt = 0;
  /**
   * The relay's answer to a set post. `stale` for the newest one means the
   * relay holds no current set of this worker; an older one was simply
   * overtaken. At most one extra heartbeat per ten seconds: the periodic
   * beat repeats the request anyway.
   */
  function noteTaskSetAnswer(answer, order) {
    if (answer?.stale !== true || order.seq !== taskSetSeq) return;
    dbg('the relay dropped the newest background task set', answer.reason || '');
    if (Date.now() - taskSetStaleNotedAt < 10_000) return;
    taskSetStaleNotedAt = Date.now();
    try { onBackgroundTaskSetStale(); } catch {}
  }
  const postTaskSet = (body) => {
    const order = nextTaskSetOrder();
    return api('POST', '/api/background-tasks', { conversationId: sdkSessionId, ...body, order })
      .then((answer) => noteTaskSetAnswer(answer, order));
  };
  const keptTaskSettles = createKeptPosts({ api, dbg: (...args) => dbg('background task settle:', ...args) });
  // Row id → the latest in-flight /api/queue-consumed POST touching it.
  const consumedMarkChains = new Map();

  /**
   * `cliStartedAt` (ms) is a backend CLI's spawn time, sent at its first
   * init even when the session id is the known one: the relay records each
   * CLI start of a DeepSeek session to find its shell snapshot on delete.
   */
  async function persistNativeSessionId(conversationId, sessionId, { cliStartedAt = null } = {}) {
    const normalized = String(sessionId || '').trim();
    if (!normalized || (normalized === claudeNativeSessionId && !cliStartedAt)) return;
    try {
      await api('POST', '/api/claude-native-session', {
        conversationId,
        claudeNativeSessionId: normalized,
        ...(cliStartedAt ? { cliStartedAt } : {}),
      });
      // Only cache after the server accepted it, so a failed persist is
      // retried on the next init — resume across worker restarts depends on
      // the server-side copy.
      claudeNativeSessionId = normalized;
    } catch (error) {
      dbg('claude native session persist failed', error?.message || String(error));
    }
  }

  function resolvePerTurnModel(message) {
    // Per-message model wins so the composer can switch Claude models between
    // turns; the conversation's provider model and worker default are fallbacks.
    const requestedModel = String(message.model || '').trim();
    const ownModel = modelBackend ? modelBackend.isModel(requestedModel) : requestedModel.toLowerCase().startsWith('claude-');
    const perTurnModel = requestedModel.toLowerCase() !== 'auto' && ownModel
      ? requestedModel
      : '';
    return perTurnModel
      || String(message.providerModel || '').trim()
      || defaultModel;
  }

  function getActiveQueueMessageId() {
    if (!proc) return '';
    return String(proc.activeCtx?.message?.id || proc.pendingDelivered[0]?.ctx.message?.id || '');
  }

  // Every queue row this worker currently owes work for, as { id, attemptId }
  // entries: the running turn (delivered or continuation), any delivered
  // message queued behind it, and every consumed steer whose settle marker is
  // still being saved. The heartbeat reports all of them (id-only — its call
  // site unwraps) so the server's owner-recovery never replays a row the
  // worker still holds; the crash guard takes the entries whole so its
  // requeues stay fenced to this attempt — and a settling row carries the
  // terminal failure the guard must send instead of a requeue, because its
  // prompt must never run twice.
  function getActiveQueueMessageIds() {
    const live = [
      ...(proc ? [proc.activeCtx?.message, ...proc.pendingDelivered.map((entry) => entry.ctx.message)] : []),
      ...quietTurn.handingBackMessages(),
    ];
    const entries = live.map((message) => ({
      id: String(message?.id || '').trim(),
      attemptId: message?.attemptId || null,
    }));
    // A stopped row whose abort ack has not landed yet: the crash guard (and
    // SIGTERM) must fail it the way the ack would, never requeue it — that
    // would re-run a prompt the user explicitly stopped.
    for (const { message } of lingeringStopped.values()) {
      entries.push({
        id: String(message?.id || '').trim(),
        attemptId: message?.attemptId || null,
        terminalError: buildRelayStopFailure(),
      });
    }
    for (const { message, variant } of settlingMessages.values()) {
      entries.push({
        id: String(message?.id || '').trim(),
        attemptId: message?.attemptId || null,
        terminalError: buildSteerSettleFailure(message, { variant, agentLabel: 'Claude' }),
      });
    }
    return entries.filter((entry) => entry.id);
  }

  /**
   * Claim a consumed row as settling — synchronously, BEFORE whatever detaches
   * it from pendingDelivered/activeCtx, so no heartbeat can see it unowned.
   * `variant` picks the terminal wording should its settle never land.
   */
  function claimSettling(message, variant = 'folded') {
    const id = String(message?.id || '').trim();
    if (id && !settlingMessages.has(id)) settlingMessages.set(id, { message, variant });
  }

  /**
   * Mark rows whose prompt the CLI has taken as consumed on the relay, for the
   * paths where no response carries the mark (a stopped turn, a handoff).
   * Best-effort: the worker's own settle still owns these rows while it lives;
   * the mark only protects them when it does not.
   */
  function markConsumed(conversationId, entries = [], { consumed = true } = {}) {
    const rows = entries
      .map((entry) => ({ id: String(entry?.id || '').trim(), attemptId: entry?.attemptId || null }))
      .filter((entry) => entry.id);
    if (!rows.length) return Promise.resolve();
    // Per-row ordering: a stopped turn's mark and the un-mark of a steer that
    // then runs its own turn are separate fire-and-forget POSTs, and must
    // reach the relay in the order they were decided.
    const previous = Promise.allSettled(rows.map((row) => consumedMarkChains.get(row.id)).filter(Boolean));
    const post = previous.then(() => api('POST', '/api/queue-consumed', {
      conversationId: String(conversationId || sdkSessionId || ''),
      entries: rows,
      ...(consumed ? {} : { consumed: false }),
    })).catch((error) => {
      dbg('consumed mark failed', rows.map((entry) => entry.id).join(','), error?.message || String(error));
    });
    for (const row of rows) consumedMarkChains.set(row.id, post);
    post.then(() => {
      for (const row of rows) if (consumedMarkChains.get(row.id) === post) consumedMarkChains.delete(row.id);
    });
    return post;
  }


  /** Release a settled row — unless it was handed to the relay to fail. */
  function releaseSettling(id) {
    const key = String(id || '').trim();
    if (!settleFailedTerminals.has(key)) settlingMessages.delete(key);
  }

  /** Heartbeat payload: rows whose terminal failure the relay must post. */
  function getSettleFailed() {
    return [...settleFailedTerminals.entries()].map(([id, terminalError]) => ({
      id,
      attemptId: settlingMessages.get(id)?.message?.attemptId || null,
      terminalError,
    }));
  }

  function acknowledgeSettleFailed(ids = []) {
    for (const id of ids) {
      const key = String(id || '').trim();
      if (!settleFailedTerminals.delete(key)) continue;
      settlingMessages.delete(key);
    }
  }

  function isTurnActive() {
    return Boolean(proc && (proc.activeCtx || proc.pendingDelivered.length));
  }

  // ---------------------------------------------------------------------------
  // Turn contexts

  function createContext(kind, message) {
    return {
      kind, // 'delivered' | 'continuation'
      message,
      normalizer: createSdkMessageNormalizer(),
      state: {
        result: null,
        resultTexts: [],
        lastStreamedText: '',
        responseModel: '',
        contextUsage: null,
        planUsage: null,
        modelUsage: null,
      },
      planBoardPosted: false,
      // The CLI handed a plan over (ExitPlanMode), whether or not a card came of it.
      planBoardRequested: false,
      // The CLI process the turn ran in, as its usage report names it: taken
      // from the process here and again when the context is made active, and
      // read from the context at finalize — a late continuation flush
      // finalizes after the process died, when `proc` is null or a newer one.
      runId: proc?.runId || '',
      resumedSessionId: proc?.resumedSessionId || '',
      // Set only on a context attached by post-compaction adoption, and only
      // until that turn produces output — see handBackAdoptedContext.
      adoptedFromCompaction: false,
      // The pendingDelivered entry this context was attached from, kept so a
      // handed-back adoption can restore it verbatim.
      deliveredEntry: null,
      // When the provisional adoption's quiet clock started (see
      // reapSilentProvisionalAdoption).
      provisionalSince: 0,
      interrupted: false,
      // For claude-quiet-turn.mjs: when the interrupt was asked for, the
      // watchdog's error when it asked, and a context opened for a question
      // card between turns (no turn of the CLI behind it yet).
      interruptedAt: 0,
      stalled: null,
      openedForCard: false,
      discarded: false,
      registered: kind === 'delivered',
      bufferedActions: [],
      resultBuffered: false,
      controlState: null,
      finalized: false,
      resolveDone: null,
      rejectDone: null,
      done: null,
    };
  }

  function createDeliveredContext(message) {
    const ctx = createContext('delivered', message);
    ctx.done = new Promise((resolve, reject) => {
      ctx.resolveDone = resolve;
      ctx.rejectDone = reject;
    });
    return ctx;
  }

  function activateContext(ctx) {
    proc.activeCtx = ctx;
    // A turn is running again: what is still pending from a turn the
    // quiet-turn watchdog ended is this turn's, under the ordinary rules.
    for (const entry of proc.pendingDelivered) entry.stalledWithTurn = false;
    ctx.runId = proc.runId || '';
    ctx.resumedSessionId = proc.resumedSessionId || '';
    proc.lastBoundary = null;
    proc.continuationInitPending = false;
    proc.notificationPendingAt = 0;
    proc.taskSettledAt = 0;
    proc.lastApiRetryAt = 0;
    if (proc.initModel && !ctx.state.responseModel) ctx.state.responseModel = proc.initModel;
    ctx.controlState = controlPoller?.start?.({
      queueMessageId: ctx.message?.id || '',
      onAbortTurn: () => interruptActiveTurn(ctx),
    }) || null;
    // One-shot: a compaction's replay window is spent by the turn that
    // consumes it, and a turn that opened for any other reason retires it too
    // — a boundary must never be able to adopt a second turn (see
    // resolveContext).
    proc.compactReplayUntil = 0;
    // Orphan/settled-task notification lines that arrived between turns belong
    // to the turn they triggered.
    const carried = proc.pendingActivities.splice(0);
    // A compaction's buffered boundary lands on this turn. Shown as running
    // on another row (a delivery still waiting), it is cancelled there.
    if (proc.compactionNotice?.boundaryCarried) {
      if (proc.compactionNotice.ctx === ctx) proc.compactionNotice = null;
      else {
        const cancel = takeCompactionCancel();
        if (cancel) void publishProcessAction(cancel);
      }
    }
    if (carried.length) {
      const actions = carried.map((entry) => (typeof entry === 'string'
        ? { channel: 'activity', payload: { text: entry, subagentRunId: null } }
        : entry));
      if (ctx.registered) {
        (async () => {
          for (const action of actions) await publisher.dispatchAction(ctx.message, action, ctx.state);
        })().catch(() => {});
      } else {
        ctx.bufferedActions.push(...actions);
      }
    }
  }

  /**
   * Attach the delivered entry at `index` — the head unless a replay matched a
   * later one. The CLI normally dequeues in order, but two messages pushed
   * back to back can replay out of order, and pairing by position alone would
   * answer each with the other's turn.
   */
  function attachDeliveredContext(index = 0, { provisional = false } = {}) {
    const [entry] = proc.pendingDelivered.splice(index, 1);
    entry.ctx.deliveredEntry = entry;
    // It has a turn now; an adoption that is unwound puts it back unmarked.
    entry.overtakenBy = null;
    entry.stalledWithTurn = false;
    // A provisional (post-compaction) attach may still be unwound back onto
    // the queue; its un-mark waits for the adoption to commit.
    if (!provisional) unmarkConsumedOnOwnTurn(entry);
    activateContext(entry.ctx);
    return entry.ctx;
  }

  /**
   * A steer marked consumed by the turn it was pushed into, now running as a
   * turn of its own: from here it is an ordinary in-flight row, and a worker
   * death mid-turn must not fail it with "check the reply above".
   */
  function unmarkConsumedOnOwnTurn(entry) {
    if (!entry?.consumedMarked) return;
    entry.consumedMarked = false;
    markConsumed(entry.ctx.message?.conversationId, [entry.ctx.message], { consumed: false });
  }

  /** A provisional post-compaction adoption became final. */
  function commitAdoption(ctx) {
    ctx.adoptedFromCompaction = false;
    unmarkConsumedOnOwnTurn(ctx.deliveredEntry);
  }

  /**
   * Undo a post-compaction adoption: this turn was never the delivered
   * message's, and nothing has published on it (the provisional flag is
   * cleared by the turn's first real output, so every caller runs strictly
   * before that).
   *
   * The entry goes back to the HEAD of the queue — it is still the next thing
   * the CLI owes a replay for, and anything queued behind it must stay behind
   * it — with its unattached clock reset, exactly as `armCompactReplayAdoption`
   * leaves it. The control poller is stopped because `activateContext` started
   * one and will start another when the entry attaches for real.
   *
   * The adoption window is deliberately NOT re-armed: the replay to come
   * carries the message's own text and attaches by the ordinary match, so
   * re-arming would only widen the chance of adopting yet another turn.
   */
  function restoreAdoptedContext(ctx) {
    // A context that has begun settling must never go back on the queue:
    // `finalizeContext` marks `finalized` before its awaited publishes, and a
    // finalized entry re-attached by a later turn returns from `finalizeContext`
    // immediately — so `closeContext` never runs and `activeCtx` is pinned to a
    // corpse for the life of the process (the 2026-08-18 deadlock shape).
    if (ctx.finalized) return;
    detachActiveContext(ctx);
    ctx.adoptedFromCompaction = false;
    ctx.provisionalSince = 0;
    // `activateContext` started a control poller keyed on this row, so the
    // provisional window is the one moment a still-QUEUED message is
    // Stoppable. An abort taken there belongs to the turn that was running,
    // not to the row: left set, `finalizeContext` would take its interrupted
    // branch when the row finally runs for real and publish no response at all.
    ctx.interrupted = false;
    ctx.interruptedAt = 0;
    ctx.stalled = null;
    // Nothing will close this context as a stopped turn now, so a Stop guard
    // armed by that abort opens its window here instead.
    anchorStopFollowUpWindow();
    controlPoller?.stop?.(ctx.controlState);
    ctx.controlState = null;
    const entry = ctx.deliveredEntry;
    if (!entry) return;
    entry.unattachedSince = 0;
    proc.pendingDelivered.unshift(entry);
  }

  /**
   * The adopted turn turned out to belong to a settled task's continuation,
   * which replayed its notification into the same turn after the compaction
   * summary opened it. Give the row back and register the continuation the
   * turn actually is.
   */
  function handBackAdoptedContext(ctx) {
    restoreAdoptedContext(ctx);
    dbg('post-compaction adoption handed back to a task continuation', ctx.message?.id || '(no id)');
    return openContinuationContext({ evidence: 'a task notification replayed into the adopted turn' });
  }

  /**
   * Mark the next turn as one the CLI opened by itself. `corroborated` says
   * whether the signal proves that on its own (a turn opener's replay, the
   * Stop guard standing down) or only suggests it (a bare init, which the CLI
   * also emits for reasons of its own). Sticky until the boundary is spent: a
   * weaker signal behind a proven one does not take the proof back.
   *
   * Every marking starts with nothing superseding it, a re-marking of an
   * armed boundary included. A bare init marks only with nothing queued, so
   * it precedes any later push; and a boundary can stay armed with the flag
   * set, when the message whose init set it was failed by the watchdog
   * without a turn ever opening. Left standing, that flag made the next turn
   * the CLI opened by itself look superseded by an init it never saw.
   */
  function markSelfOpenedBoundary(reason, { corroborated = false } = {}) {
    if (proc.lastBoundary === 'self-opened' && proc.boundaryCorroborated) return;
    proc.lastBoundary = 'self-opened';
    proc.boundarySuperseded = false;
    proc.boundaryCorroborated = corroborated;
    proc.boundaryReason = reason;
  }

  /**
   * What says the CLI really opened the turn the boundary announces, or ''
   * when nothing does. Beyond the signal itself:
   *  - a task settled and no continuation has opened since. Counted, not
   *    timed, and not reset by a turn ending: a task that settles early in a
   *    long turn has its continuation open after that turn, by which time
   *    both the notification grace and `settleSeqAtTurnEnd` have moved on.
   *    Over-long by design: a settle whose notification was silent or folded
   *    into another turn stays evidence until the next continuation opens,
   *    which only keeps a boundary the way it was always kept;
   *  - a live task, which can report back without settling;
   *  - order: the init that armed the boundary came before the waiting
   *    message was pushed (an init arms it only with nothing queued), so that
   *    turn is not the message's own, and no later init has started another
   *    turn in its place (see `boundarySuperseded`).
   */
  function selfOpenedEvidence() {
    if (proc.boundaryCorroborated) return proc.boundaryReason;
    if (proc.taskSettleSeq !== proc.settleSeqAtContinuationOpen) {
      return 'a background task settled and no continuation has opened since';
    }
    if (proc.liveTasks.size > 0) return 'a live background task can report back';
    if (!proc.boundarySuperseded) return 'its init came before the message was pushed and no turn has started since';
    return '';
  }

  /**
   * A self-opened boundary diverts the next turn's answer to a continuation
   * row. One armed by a bare init stays armed until a turn opens, however
   * long that takes, and the CLI inits for reasons of its own: read as
   * self-opened, a settings re-init published the user's answer on a
   * continuation and left the delivered row unattached, holding every later
   * message out until the watchdog failed it (see the init handler).
   *
   * Every turn opens with an init, so what tells a stale boundary from a live
   * one is what follows the push. Traffic with no init in between belongs to
   * the turn the armed init opened: a continuation, as before. A SECOND init,
   * after the push, starts a newer turn; the armed one never produced
   * anything, and unless a task corroborates it the boundary is dropped here
   * and the turn attaches to the waiting message, as if it had never been
   * marked. Steered entries do not count: they settle by the fold reaper. A
   * boundary marked by a replay is never dropped; if that one is false, the
   * settle in reapOvertakenDeliveredEntries recovers.
   */
  function disownUnprovenBoundary() {
    if (proc.lastBoundary !== 'self-opened') return;
    const waiting = proc.pendingDelivered.find((entry) => !entry.steered);
    if (!waiting || selfOpenedEvidence()) return;
    dbg(
      'self-opened boundary has no corroboration; the turn goes to the waiting message',
      shortMessageId(waiting.ctx.message),
      `boundary=${proc.boundaryReason}`,
    );
    proc.lastBoundary = null;
  }

  function shortMessageId(message) {
    return String(message?.id || '').slice(0, 8) || '(no id)';
  }

  /**
   * The CLI started a turn on its own (a background task's notification).
   * Register a synthetic relay turn for it; actions buffer until the server
   * hands back a message id, then flush in order. A failed registration
   * discards the turn's relay output (it still lands in the native
   * transcript) rather than failing the process.
   */
  function openContinuationContext({ evidence = '' } = {}) {
    const ctx = createContext('continuation', {
      id: null,
      conversationId: sdkSessionId,
      relayMode: proc.relayMode,
      model: '',
    });
    ctx.registered = false;
    // Delivered messages this turn opens over. Remembered on the entry: if
    // this turn turns out to have taken their prompt, nothing will ever open
    // for them (see reapOvertakenDeliveredEntries). Read before the
    // activation below spends the boundary.
    const overtaken = proc.pendingDelivered.filter((entry) => !entry.steered);
    if (overtaken.length) {
      const selfOpened = proc.lastBoundary === 'self-opened';
      dbg(
        'continuation opens while a delivered message waits unattached',
        overtaken.map((entry) => shortMessageId(entry.ctx.message)).join(','),
        `boundary=${selfOpened ? proc.boundaryReason : 'none'}`,
        `reason=${evidence || (selfOpened && selfOpenedEvidence()) || 'none'}`,
      );
      for (const entry of overtaken) {
        entry.overtakenBy = ctx;
        entry.overtakenSince = 0;
      }
    }
    // Whatever settled up to here has its continuation now.
    proc.settleSeqAtContinuationOpen = proc.taskSettleSeq;
    activateContext(ctx);
    (async () => {
      // One idempotency key for the whole loop: a retry whose predecessor was
      // created server-side but whose response was lost must get the SAME row
      // back, not mint a sibling nobody will ever settle.
      const operationId = randomUUID();
      let response = null;
      // Retry on any registration that produced no message id — a truthy but
      // empty response body must not end the loop early.
      for (let attempt = 0; attempt < 3 && !response?.messageId; attempt += 1) {
        // Handed off / settled before a row was created: stop before making one.
        if (ctx.finalized || ctx.discarded) return;
        response = await api('POST', '/api/continuation-turn', {
          conversationId: sdkSessionId,
          sdkSessionId,
          relayMode: ctx.message.relayMode,
          trigger: 'background_task',
          operationId,
        }).catch((error) => {
          dbg('continuation turn registration failed', error?.message || String(error));
          return null;
        });
        if (!response?.messageId) await new Promise((resolve) => setTimeout(resolve, continuationRetryDelayMs));
      }
      if (!response?.messageId) {
        ctx.discarded = true;
        ctx.bufferedActions = [];
        controlPoller?.stop?.(ctx.controlState);
        ctx.controlState = null;
        dbg('continuation turn discarded (no relay message id)');
        return;
      }
      const attemptId = String(response.attemptId || '') || null;
      if (ctx.discarded || ctx.finalized) {
        // The context was handed off or settled while registration was in
        // flight; drop the just-created server row (requeue fails a
        // processing continuation quietly) instead of leaving it orphaned.
        await api('POST', '/api/requeue', {
          messageId: String(response.messageId),
          ...(attemptId ? { attemptId } : {}),
        }).catch(() => {});
        controlPoller?.stop?.(ctx.controlState);
        ctx.controlState = null;
        dbg('continuation turn dropped (handed off during registration)');
        return;
      }
      ctx.message.id = String(response.messageId);
      // The attempt the row was minted under; every publish echoes it, exactly
      // as a delivered row echoes the attempt id its delivery carried.
      ctx.message.attemptId = attemptId;
      // The route reports which conversation the synthetic row landed on;
      // trusting it beats assuming worker session id === conversation id.
      if (String(response.conversationId || '').trim()) {
        ctx.message.conversationId = String(response.conversationId).trim();
      }
      // Restart the control poller now that the turn has its real queue id.
      controlPoller?.stop?.(ctx.controlState);
      ctx.controlState = controlPoller?.start?.({
        queueMessageId: ctx.message.id,
        onAbortTurn: () => interruptActiveTurn(ctx),
      }) || null;
      // Drain in arrival order; anything the consumer adds while a batch is in
      // flight keeps buffering (registered is still false) so a later action
      // can never overtake an earlier one.
      while (ctx.bufferedActions.length) {
        const batch = ctx.bufferedActions.splice(0);
        for (const action of batch) {
          await publisher.dispatchAction(ctx.message, action, ctx.state);
          if (action.channel === 'result') await finalizeContext(ctx);
        }
      }
      ctx.registered = true;
    })().catch((error) => {
      dbg('continuation flush failed', error?.message || String(error));
    });
    return ctx;
  }

  /** Wait until a continuation context has its relay queue row (or gave up). */
  async function waitForContextRegistration(ctx, timeoutMs = continuationRegistrationWaitMs) {
    const deadline = Date.now() + timeoutMs;
    while (!ctx.registered && !ctx.discarded && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /**
   * Decide which turn context an SDK message belongs to, opening or attaching
   * one when the message begins a turn. Delivered turns attach on their user
   * replay (matched by text) or, when no replay precedes assistant traffic, on
   * that traffic; anything the CLI starts by itself becomes a continuation.
   */
  function resolveContext(sdkMessage) {
    if (proc.activeCtx) {
      // The CLI dequeues a message pushed mid-turn INTO the running turn
      // (steering) instead of opening a new turn after it: the replay arrives
      // while another context is active, so the turn's single result would
      // land on that context and the delivered row would stay `processing`
      // forever while its lease renews (conv f93135ac row 962c36b1,
      // 2026-08-18). Detect the absorbed replay and hand the turn off — the
      // active context settles with what it already streamed, and everything
      // from the replay on, including the result, belongs to the delivered
      // message it answers.
      if (proc.pendingDelivered.length) {
        const signature = turnOpeningUserSignature(sdkMessage);
        const absorbed = signature === null
          ? -1
          : proc.pendingDelivered.findIndex((entry) => entry.expectedText === signature);
        if (absorbed >= 0) {
          const outgoing = proc.activeCtx;
          const restored = outgoing.adoptedFromCompaction;
          // A continuation whose turn already ENDED — its result is buffered,
          // only waiting on its row's registration — was not interrupted by
          // this replay: the replay opens the delivered message's own turn.
          // Handing off would discard the continuation and its buffered
          // answer with it. Let the registration publish that answer on the
          // continuation row first; the delivered message gets a fresh turn.
          const finishedContinuation = !restored
            && outgoing.kind === 'continuation'
            && !outgoing.registered
            && !outgoing.discarded
            && outgoing.resultBuffered === true;
          if (finishedContinuation) {
            detachActiveContext(outgoing);
            proc.handoffSettling = waitForContextRegistration(outgoing);
            return attachDeliveredContext(absorbed);
          }
          if (restored) {
            // The outgoing context was only PROVISIONALLY adopted and has
            // published nothing. Settling it as an absorbed turn would tell
            // the user their message was "merged into the next reply" and
            // refuse to requeue it — but the CLI never consumed that prompt,
            // so it is still owed a replay. Unwind the adoption instead; the
            // row goes back to the queue and attaches for real later.
            restoreAdoptedContext(outgoing);
          } else {
            // onSdkMessage awaits this before dispatching the new context's
            // actions, so the handed-off row's publishes stay ordered ahead
            // of the absorbed turn's.
            proc.handoffSettling = handoffAbsorbedTurn(outgoing);
          }
          const ctx = attachDeliveredContext(
            proc.pendingDelivered.findIndex((entry) => entry.expectedText === signature),
          );
          // Continuity: open thinking blocks and tool_use/tool_result pairing
          // must survive the boundary — the stream did not restart. Only for a
          // genuine hand-off, where the outgoing context is settled and never
          // used again: a RESTORED one goes back on the queue and will run its
          // own turn later, and a shared normalizer would then publish this
          // turn's streamed text as that row's answer (its `streamText` is only
          // reset by a `message_start`, so it outlives the result).
          if (!restored) ctx.normalizer = outgoing.normalizer;
          if (!restored) quietTurn.carryStall(outgoing, ctx);
          return ctx;
        }
      }
      // The turn was adopted for a delivered message on the strength of an
      // untagged post-compaction replay — and now a task notification replays
      // into the same turn. The compaction happened INSIDE a continuation the
      // CLI had already opened for a settled task, so the summary row was
      // never the delivered message's: the turn belongs to the task. Hand it
      // back before anything publishes (see handBackAdoptedContext).
      if (proc.activeCtx.adoptedFromCompaction) {
        const signature = turnOpeningUserSignature(sdkMessage);
        // The adopted message's OWN replay: the CLI has now proved it dequeued
        // exactly this prompt, so the guess is confirmed and the turn is the
        // row's for good. Every unwind path rests on "the CLI never consumed
        // this prompt" — after this replay that premise is false, and putting
        // the row back would fail or re-run a message the CLI already took.
        if (signature !== null && signature === proc.activeCtx.deliveredEntry?.expectedText) {
          commitAdoption(proc.activeCtx);
          return proc.activeCtx;
        }
        if (signature !== null && isTaskNotificationReplay(sdkMessage)) {
          return handBackAdoptedContext(proc.activeCtx);
        }
        // A phantom result closes the turn with nothing published. Committed,
        // it would leave the adopted context active forever — no result to
        // finalize it, no queue entry left for the watchdog to fail over, and
        // `handlePendingPayload` never resolving. Give the row back and let
        // the ordinary phantom skip run.
        if (isPhantomResult(sdkMessage)) {
          restoreAdoptedContext(proc.activeCtx);
          proc.lastBoundary = null;
          return null;
        }
        // The adoption commits on the turn's first real OUTPUT, and only
        // that. `system` frames publish nothing, and the compaction's own
        // `compact_result` status routinely lands between the summary row and
        // a notification replay. Nor does a background subagent's stream
        // count: it arrives at top level carrying `parent_tool_use_id`, it is
        // a LIVE task's chatter rather than this turn's answer, and a task
        // running while the user's message is queued is the ordinary state of
        // the conversation this bug came from — committing on it would leave
        // the hand-back unreachable in exactly the order it exists for.
        const type = String(sdkMessage?.type || '');
        // A `result` counts too. It is not "output" in the streaming sense —
        // it is the turn ENDING — but leaving the flag set through
        // `finalizeContext`'s several awaited relay round-trips gives the
        // lifecycle timer a window to reap a context that is already settling.
        if (!sdkMessage?.parent_tool_use_id
          && (type === 'assistant' || type === 'stream_event' || type === 'result')) {
          commitAdoption(proc.activeCtx);
        }
      }
      return proc.activeCtx;
    }
    const type = String(sdkMessage?.type || '');

    const openingText = turnOpeningUserText(sdkMessage);
    if (openingText !== null) {
      const matched = proc.pendingDelivered.findIndex((entry) => entry.expectedText === openingText);
      if (matched >= 0) return attachDeliveredContext(matched);
      // The CLI's record of a local command is not a turn, and no traffic
      // follows it. Read as a self-opened boundary, the "/model" breadcrumb a
      // setModel leaves stayed armed through the push that followed: the
      // delivered message's answer opened a continuation row, and its own row
      // sat unattached, holding every later message out until the watchdog
      // failed it or the session was killed (seen live 2026-09-27; the
      // re-init handling alone cannot cover it). Checked after the match, so
      // a user who sends such a text still gets their turn.
      if (isLocalCommandReplay(sdkMessage)) {
        dbg('local command replay ignored as a turn boundary');
        return null;
      }
      // A compaction just replayed the conversation: the CLI re-opens the turn
      // with its own summary message ("This session is being continued…"),
      // whose text matches no delivered entry, and then answers the delivered
      // message on that turn. Without adoption the answer publishes as a
      // synthetic continuation and the real row orphans until the watchdog
      // fails it — the user loses the message on a turn that succeeded (conv
      // 563e252e, 2026-08-20). The turn is identified directly rather than by
      // bookkeeping about what the CLI might owe: a settled task's
      // continuation announces itself through `origin.kind` (see
      // isTaskNotificationReplay), and everything else inside the window is
      // the compaction's own replay. Only the no-active-context path adopts (a
      // compaction mid-turn must leave the running turn alone), and the window
      // is one-shot — attachDeliveredContext clears it through
      // activateContext, so one boundary can never adopt two turns.
      //
      // `lastBoundary === 'self-opened'` is the turn-level half of the same
      // question: the CLI had already begun a turn of its own (a task
      // continuation, or a resumed init) and merely had not produced traffic
      // yet, so a compaction inside THAT turn emits its untagged summary row
      // into a turn that was never the delivered message's. The tag says which
      // MESSAGE this is; the boundary says which TURN it belongs to, and
      // adoption needs both.
      if (
        proc.pendingDelivered.length
        && proc.lastBoundary !== 'self-opened'
        && !proc.continuationInitPending
        && Date.now() < proc.compactReplayUntil
        && isCompactionReplayCandidate(sdkMessage)
      ) {
        const ctx = attachDeliveredContext(0, { provisional: true });
        // Provisional: the summary row alone cannot rule out a continuation
        // whose notification replays after it (see the hand-back above).
        ctx.adoptedFromCompaction = true;
        return ctx;
      }
      // A turn the CLI opened on its own (task-notification replay). The
      // context opens lazily on its first real traffic so a bookkeeping
      // replay that ends in a phantom result never creates a relay turn.
      // A turn opener that matched no delivered message proves the turn is
      // the CLI's own, tagged or not: the adoption rules above rest on that.
      const originKind = String(sdkMessage?.origin?.kind || '').trim();
      markSelfOpenedBoundary(
        isTaskNotificationReplay(sdkMessage)
          ? 'a task notification replay'
          : `an unmatched user replay (origin ${originKind || 'none'})`,
        { corroborated: true },
      );
      turnStartedForWaitingDeliveries();
      return null;
    }

    if (type === 'assistant' || type === 'stream_event' || type === 'user') {
      disownUnprovenBoundary();
      if (proc.lastBoundary !== 'self-opened') {
        // A background subagent's frames arrive at top level carrying
        // `parent_tool_use_id` (same marker the adoption commit checks): they
        // are a LIVE task's chatter, not the delivered message's turn, and
        // attaching on them would both publish the wrong output and splice the
        // entry out of the fold reaper's reach.
        if (proc.pendingDelivered.length && !sdkMessage?.parent_tool_use_id) return attachDeliveredContext();
        // Between-turn chatter — a background subagent's stream, a stray
        // top-level tool_result — is not a turn of its own. Only traffic that
        // follows a self-opened boundary (the CLI's task-notification replay)
        // may open a continuation; without that boundary there is no top-level
        // result coming to ever close the context, and an open context wedges
        // the process. The dropped frames still land in the native transcript.
        return null;
      }
      return openContinuationContext();
    }

    if (type === 'result') {
      if (isPhantomResult(sdkMessage)) {
        proc.lastBoundary = null;
        return null;
      }
      disownUnprovenBoundary();
      if (proc.lastBoundary !== 'self-opened' && proc.pendingDelivered.length && !sdkMessage?.parent_tool_use_id) {
        return attachDeliveredContext();
      }
      if (proc.lastBoundary === 'self-opened') return openContinuationContext();
      return null;
    }

    return null;
  }

  async function dispatchToContext(ctx, action) {
    // Background-task membership is process state, observed from the raw
    // stream; the normalizer's mirror actions must not reach the relay APIs.
    if (action.channel === 'background_tasks' || action.channel === 'background_task_settled') return;
    if (ctx.discarded) {
      // The turn's relay output is deliberately dropped, but the turn still
      // ends: its result must release the active slot, or every later message
      // routes into this dead context and the process can never idle out.
      if (action.channel === 'result') closeContext(ctx, false);
      return;
    }
    if (!ctx.registered) {
      ctx.bufferedActions.push(action);
      // Kept as a flag, not read off the buffer: the registration drain
      // splices batches out of it while they publish.
      if (action.channel === 'result') ctx.resultBuffered = true;
      return;
    }
    await publisher.dispatchAction(ctx.message, action, ctx.state);
    if (action.channel === 'result') await finalizeContext(ctx);
  }

  async function finalizeContext(ctx) {
    if (ctx.finalized) return;
    ctx.finalized = true;
    controlPoller?.stop?.(ctx.controlState);
    // A late continuation flush can land after the process died; usage reads
    // and model fallbacks must survive that. The process the report names is
    // the context's own (set when it was made active), never the one that
    // happens to be current now.
    const turnRef = proc?.turn || null;
    const procModel = proc?.model || null;
    const runId = ctx.runId || '';
    const resumedSessionId = ctx.resumedSessionId || '';
    // Ended by the quiet-turn watchdog: this result is the interrupt's. The
    // steers pushed into the turn are not marked consumed: it answered none.
    if (ctx.stalled) return quietTurn.finalizeStalled(ctx, { model: ctx.state.responseModel || procModel });
    // Steers pushed into this turn and still unsettled: the CLI has their
    // prompts, so the relay marks them consumed with this turn's commit and
    // never re-runs them even if this worker dies before settling them.
    // Only while this turn is still the active one: a continuation finalizing
    // late from its registration drain (see the finished-continuation path in
    // resolveContext) no longer owns the steers pending behind a newer turn.
    const consumedEntries = (proc?.activeCtx === ctx ? proc.pendingDelivered : []).filter((entry) => entry.steered);
    for (const entry of consumedEntries) entry.consumedMarked = true;
    const consumedSteerIds = consumedEntries
      .map((entry) => ({ id: String(entry.ctx.message?.id || '').trim(), attemptId: entry.ctx.message?.attemptId || null }))
      .filter((entry) => entry.id);

    if (ctx.interrupted || proc?.aborted) {
      // A stopped turn closes FIRST and publishes after, off the stream loop:
      // the CLI opens its follow-up turn for any pushed steers right after
      // the interrupt, and the Stop guard can only kill that turn at its init
      // if the loop reaches the init promptly — the usage reads (an
      // experimental control request with a 10 s timeout) and relay POSTs
      // would otherwise sit in front of it. Same shape as the per-turn
      // runner's abort path otherwise: surface what streamed, let the
      // server-side abort control own the queue row's fate.
      markConsumed(ctx.message?.conversationId, consumedSteerIds);
      const publishChain = (async () => {
        await publisher.publishFinalStream(ctx.message, ctx.state.lastStreamedText);
        const [contextUsage, planUsage] = await Promise.all([
          readContextUsageImpl(turnRef, dbg),
          readPlanUsageForTurn(turnRef, dbg),
        ]);
        ctx.state.contextUsage = contextUsage;
        ctx.state.planUsage = planUsage;
        await publisher.publishContextUsage({ message: ctx.message, state: ctx.state, model: procModel, sdkSessionId });
        await publisher.publishPlanUsage({ message: ctx.message, state: ctx.state, sdkSessionId, runId, resumedSessionId });
      })().catch((error) => dbg('stopped-turn publish failed', error?.message || String(error)));
      lingerStoppedRow(ctx, publishChain);
      closeContext(ctx, true);
      return;
    }

    // The control transport is alive for the process's whole life now, but
    // the snapshot still belongs to this turn's finalize so the composer
    // indicator updates with each reply.
    const [contextUsage, planUsage] = await Promise.all([
      readContextUsageImpl(turnRef, dbg),
      readPlanUsageForTurn(turnRef, dbg),
    ]);
    ctx.state.contextUsage = contextUsage;
    ctx.state.planUsage = planUsage;
    const responseModel = ctx.state.responseModel || procModel || null;
    await publisher.publishContextUsage({ message: ctx.message, state: ctx.state, model: procModel, sdkSessionId });
    await publisher.publishPlanUsage({ message: ctx.message, state: ctx.state, sdkSessionId, runId, resumedSessionId });

    if (ctx.state.result?.isError) {
      await publisher.publishErrorResult({ message: ctx.message, state: ctx.state, responseModel, consumedSteerIds });
    } else {
      await publisher.publishCompletedTurn({
        message: ctx.message,
        state: ctx.state,
        responseModel,
        planBoardPosted: ctx.planBoardPosted,
        planBoardRequested: ctx.planBoardRequested,
        consumedSteerIds,
      });
    }
    closeContext(ctx, true);
  }

  /** The SDK stream ended while this turn was still open (no result seen). */
  async function finalizeContextOnStreamEnd(ctx, { aborted = false, model = null, lostTasks = 0 } = {}) {
    if (ctx.finalized) return;
    ctx.finalized = true;
    controlPoller?.stop?.(ctx.controlState);
    if (ctx.discarded) {
      closeContext(ctx, true);
      return;
    }
    // The transport is gone, so nothing new can be read — but usage already
    // captured on this context (a result seen before the stream died) still
    // reaches the relay, under the process the context ran in. Best-effort by
    // definition of this path.
    if (ctx.state.contextUsage || ctx.state.planUsage) {
      await publisher.publishContextUsage({ message: ctx.message, state: ctx.state, model, sdkSessionId }).catch(() => {});
      await publisher.publishPlanUsage({
        message: ctx.message,
        state: ctx.state,
        sdkSessionId,
        runId: ctx.runId || '',
        resumedSessionId: ctx.resumedSessionId || '',
      }).catch(() => {});
    }
    // The quiet-turn watchdog ended the turn and the CLI went with it. No
    // Stop of the user settles this row.
    if (ctx.stalled) {
      return quietTurn.finalizeStalled(ctx, {
        model: ctx.state.responseModel || model, streamEnded: true, cliStopped: aborted, lostTasks,
      });
    }
    if (ctx.interrupted || aborted) {
      await publisher.publishFinalStream(ctx.message, ctx.state.lastStreamedText);
      closeContext(ctx, true);
      return;
    }
    const fallbackText = String(ctx.state.lastStreamedText || ctx.normalizer.finalStreamText() || '').trim();
    if (fallbackText) {
      await publisher.publishFinalStream(ctx.message, fallbackText);
      await publisher.publishResponse(ctx.message, {
        text: fallbackText,
        model: ctx.state.responseModel || model || null,
      });
    } else if (ctx.message?.id) {
      await api('POST', '/api/requeue', { messageId: ctx.message.id, ...attemptFields(ctx.message) })
        .catch((error) => {
          // Superseded attempt: the row already belongs to a newer delivery,
          // so there is nothing left for this one to put back.
          if (isStaleAttemptError(error)) dbg('requeue refused as stale_attempt', ctx.message.id);
        });
    }
    closeContext(ctx, true);
  }

  function detachActiveContext(ctx) {
    if (proc && proc.activeCtx === ctx) {
      proc.activeCtx = null;
      proc.lastBoundary = null;
      proc.settleSeqAtTurnEnd = proc.taskSettleSeq;
    }
  }

  function closeContext(ctx, handled) {
    // The Stop guard's window runs from the stopped turn's END: the CLI opens
    // its follow-up right after the interrupted result, and anything slow in
    // between must not eat the window.
    if (ctx.interrupted) anchorStopFollowUpWindow();
    detachActiveContext(ctx);
    ctx.resolveDone?.(handled);
    evaluateLifecycle();
    syncDeliveryReadiness();
  }

  /**
   * The active turn absorbed a delivered message (steering): settle the
   * active context NOW. The caller attaches the delivered context
   * synchronously; onSdkMessage awaits the returned promise before
   * dispatching the new context's actions so the two rows' publishes stay
   * ordered. That promise resolves after the settle's FIRST publish attempt,
   * not the whole retry ladder: onSdkMessage runs inside the SDK stream loop,
   * and waiting out ~30 s of retries there froze the new turn's stream. A
   * failed first attempt keeps retrying in the background with the row still
   * owned (settling).
   */
  function handoffAbsorbedTurn(ctx) {
    // Claimed as settling BEFORE the detach: from the detach on nothing else
    // reports this row, and a heartbeat landing in between would recover it
    // and re-run a prompt the CLI already consumed.
    const delivered = ctx.kind === 'delivered' && Boolean(ctx.message?.id);
    if (delivered) {
      claimSettling(ctx.message, 'handoff');
      markConsumed(ctx.message.conversationId, [ctx.message]);
    }
    detachActiveContext(ctx);
    if (ctx.kind === 'continuation' && !ctx.registered) {
      // Registration (or its buffered-action drain) is still in flight:
      // discard, and empty the buffer so the drain loop halts instead of
      // writing to a row that is about to be dropped. The registration path
      // drops the server row itself when the id arrives after this.
      ctx.discarded = true;
      ctx.bufferedActions = [];
    }
    // Captured synchronously: the incoming context inherits this normalizer,
    // so reading it later would see the absorbed turn's text too.
    const fallbackText = String(ctx.state.lastStreamedText || ctx.normalizer.finalStreamText() || '').trim();
    dbg('active turn absorbed a delivered message; handing off', ctx.message?.id || '(unregistered continuation)');
    let releaseOrder = () => {};
    const firstAttempt = new Promise((resolve) => { releaseOrder = resolve; });
    settleHandedOffContext(ctx, fallbackText, { onFirstAttempt: () => releaseOrder() }).catch((error) => {
      dbg('absorbed-turn handoff settle failed', error?.message || String(error));
    }).finally(() => {
      releaseOrder();
      if (delivered) releaseSettling(ctx.message.id);
    });
    return firstAttempt;
  }

  async function settleHandedOffContext(ctx, fallbackText, { onFirstAttempt = () => {} } = {}) {
    if (ctx.finalized) return;
    ctx.finalized = true;
    controlPoller?.stop?.(ctx.controlState);
    if (ctx.discarded) {
      // A discarded continuation that already has its server row must still
      // drop it (requeue fails a processing continuation quietly).
      if (ctx.message?.id) {
        await api('POST', '/api/requeue', { messageId: ctx.message.id, ...attemptFields(ctx.message) })
          .catch((error) => {
            if (isStaleAttemptError(error)) dbg('requeue refused as stale_attempt', ctx.message.id);
          });
      }
      closeContext(ctx, true);
      return;
    }
    const model = ctx.state.responseModel || proc?.model || null;
    if (ctx.kind === 'delivered') {
      // NEVER requeue an absorbed delivered row: the CLI already consumed
      // the prompt into the running turn — re-delivery would execute it a
      // second time (and the requeue route marks the healthy worker errored).
      // `absorbed: true` becomes `kind='absorbed'` on the assistant message,
      // and the transcript renders the reply as continuing through the next
      // (steered) user message — so the text carries no prose note when
      // something streamed; the empty case keeps one so an exported or
      // marker-blind view still explains the stub.
      const text = fallbackText || '_(Answered together with the next message.)_';
      await publisher.publishFinalStream(ctx.message, text);
      await publishSettleMarker(ctx.message, { text, model, kind: 'absorbed', variant: 'handoff', onFirstAttempt });
    } else if (fallbackText) {
      await publisher.publishFinalStream(ctx.message, fallbackText);
      await publisher.publishResponse(ctx.message, { text: fallbackText, model });
    } else if (ctx.message?.id) {
      await api('POST', '/api/requeue', { messageId: ctx.message.id, ...attemptFields(ctx.message) })
        .catch((error) => {
          if (isStaleAttemptError(error)) dbg('requeue refused as stale_attempt', ctx.message.id);
        });
    }
    closeContext(ctx, true);
  }

  function anchorStopFollowUpWindow() {
    if (!proc?.stopFollowUp || proc.stopFollowUp.anchored) return;
    proc.stopFollowUp.anchored = true;
    proc.stopFollowUp.until = Date.now() + stopFollowUpWindowMs;
  }

  /**
   * The stopped turn's row until the Stop has fully landed: the context closes
   * on the interrupted result, but the row stays `processing` until the
   * control poller's abort ack reaches the relay — sent only after the
   * interrupt call resolves, which races that result. Reported to the
   * heartbeat meanwhile, or an owner-heartbeat recovery in the gap fails a
   * streamed row with the wrong wording, or requeues (re-runs) one that
   * produced nothing yet.
   */
  const lingeringStopped = new Map();

  function lingerStoppedRow(ctx, publishChain) {
    const id = String(ctx.message?.id || '').trim();
    if (!id || ctx.kind !== 'delivered') return;
    const token = {};
    lingeringStopped.set(id, { message: ctx.message, token });
    const release = () => {
      if (lingeringStopped.get(id)?.token === token) lingeringStopped.delete(id);
    };
    const cap = setTimeout(release, stoppedRowLingerMaxMs);
    cap.unref?.();
    Promise.allSettled([publishChain, ctx.interruptDone || Promise.resolve()])
      // The ack POST starts right after the interrupt resolves; give it time.
      .then(() => new Promise((resolve) => {
        const timer = setTimeout(resolve, stoppedRowLingerMs);
        timer.unref?.();
      }))
      .then(() => {
        clearTimeout(cap);
        release();
      });
  }

  function interruptActiveTurn(ctx) {
    ctx.interruptDone = runInterrupt(ctx);
    return ctx.interruptDone;
  }

  async function runInterrupt(ctx) {
    const processRef = proc;
    ctx.interrupted = true;
    // The CLI's grace to end the turn runs from here; a second Stop does not
    // start it over.
    if (!ctx.interruptedAt) ctx.interruptedAt = Date.now();
    // Steers already pushed into the turn being stopped went with it: if the
    // CLI does not open a turn of its own for one, it settles as 'stopped',
    // not as handled by the reply the Stop cut short. Still never requeued —
    // the CLI saw the prompt (2026-09-20 decision).
    let stoppedSteers = 0;
    for (const entry of proc?.pendingDelivered || []) {
      if (!entry.steered) continue;
      entry.stoppedWithTurn = true;
      // The user's Stop outranks the quiet-turn watchdog: not handed back.
      entry.stalledWithTurn = false;
      stoppedSteers += 1;
    }
    if (proc && stoppedSteers) {
      // The CLI re-opens a turn for the queued steers right after the
      // interrupt — re-running the stopped tool call — so the Stop would not
      // stick. Arm the guard that interrupts those follow-up turns (see
      // maybeSuppressStopFollowUp). The window opens when the stopped turn
      // closes (closeContext anchors it). A task that settled before the Stop
      // may have its continuation queued in the CLI already: then the next
      // turn is ambiguous and the guard only stands down (it is never killed).
      proc.stopFollowUp = {
        settleSeq: proc.taskSettleSeq,
        until: Number.POSITIVE_INFINITY,
        anchored: false,
        remaining: stoppedSteers,
        standDown: isContinuationImminent(),
      };
    }
    // A late abort (the control poller does not re-check after its GET) can
    // land on a context that has already closed: nothing will anchor the
    // window at close, so it opens now.
    if (ctx.finalized || ctx !== proc?.activeCtx) anchorStopFollowUpWindow();
    syncDeliveryReadiness();
    try {
      await processRef.turn.interrupt();
    } catch (error) {
      // No interrupt support (or a dead transport): fall back to killing the
      // process, which is exactly the pre-persistent abort behavior. Only the
      // process the Stop was for, and not after the worker's own stop of it:
      // an unanswered interrupt rejects then, as that stop's echo.
      if (processRef.aborted) return;
      dbg('interrupt failed, aborting process', error?.message || String(error));
      if (proc === processRef) hardAbortProcess();
    }
  }

  function hardAbortProcess() {
    if (!proc || proc.aborted) return;
    proc.aborted = true;
    // The SDK's abort; on Windows the CLI's process tree first.
    abortCliProcess(proc, { platform, killTreeImpl: killCliTreeImpl, dbg });
  }

  // ---------------------------------------------------------------------------
  // Process-level stream observation

  /**
   * Ship the live task set (enriched with per-task progress) to the relay,
   * which renders it as the composer's background-tasks panel. Membership
   * changes post immediately; chatty progress updates are trailing-edge
   * throttled. Advisory: failures must never disturb the stream consumer.
   *
   * `resync`: the relay asked for the set again on a heartbeat, because its
   * own set for this worker differs (it restarted, or a post was lost). The
   * same set, flagged, and "no tasks" is an answer too. Returns the post.
   */
  function publishBackgroundTasks({ throttled = false, resync = false } = {}) {
    const processRef = proc;
    if (!processRef) {
      if (!resync) return Promise.resolve();
      return postTaskSet({ tasks: [], resync: true }).catch((error) => {
        dbg('background task resync failed', error?.message || String(error));
      });
    }
    const send = () => {
      processRef.taskPublishTimer = null;
      const tasks = [...processRef.liveTasks.entries()].map(([taskId, task]) => {
        // The SDK's task events never carry a model (verified against
        // 0.3.226): a pinned one lives on the spawning tool_use block
        // (subagentSpawns, keyed by the task's tool_use_id); without a pin an
        // agent-like task runs on the session model. Resolved at publish
        // time so the spawn block landing after task_started still heals on
        // the next publish. Bash & co. get no model at all.
        const agentLike = SUBAGENT_TASK_TYPES.has(String(task.taskType || ''));
        const pinnedModel = (task.toolUseId && processRef.subagentSpawns.get(task.toolUseId)) || '';
        const activity = (task.toolUseId && processRef.subagentActivity.get(task.toolUseId)) || {};
        const knownModel = agentLike ? (activity.model || pinnedModel || processRef.initModel || null) : null;
        // A backend's CLI names a sub-agent's model in Claude's terms (the
        // spawn's "opus", a Claude id of a CLI without the alias pins): the
        // badge shows the backend's model that runs it.
        const model = knownModel && modelBackend?.subagentModel
          ? (modelBackend.subagentModel(knownModel, processRef.initModel || processRef.model) || knownModel)
          : knownModel;
        return {
          taskId,
          taskType: task.taskType,
          description: task.description,
          startedAt: task.startedAt || null,
          summary: task.summary || null,
          lastToolName: task.lastToolName || null,
          lastToolCall: (agentLike && activity.lastToolCall) || null,
          totalTokens: task.totalTokens ?? null,
          toolUseId: task.toolUseId || null,
          ...(task.taskRunId ? { taskRunId: task.taskRunId } : {}),
          subagentType: task.subagentType || null,
          model,
          modelInherited: Boolean(model && !pinnedModel && !activity.model),
          // The workflow digest (poller below) rides the same row; the relay
          // sanitizer whitelists and re-clamps it before storing.
          ...(task.workflowProgress ? { workflowProgress: task.workflowProgress } : {}),
          ...(agentLike && Number.isInteger(task.steps) ? { steps: task.steps } : {}),
          // Where the relay reads the task's console from, and the command
          // line the console reads a `| tail` off.
          ...(isShellTaskType(task.taskType) ? taskOutputFields(processRef, taskId) : {}),
          ...(isShellTaskType(task.taskType) && taskCommand(processRef, taskId, task) ? { command: taskCommand(processRef, taskId, task) } : {}),
        };
      });
      return postTaskSet({ tasks, ...(resync ? { resync: true } : {}) }).catch((error) => {
        dbg('background task publish failed', error?.message || String(error));
      });
    };
    if (!throttled) {
      if (processRef.taskPublishTimer) {
        clearTimeout(processRef.taskPublishTimer);
        processRef.taskPublishTimer = null;
      }
      return send();
    }
    if (processRef.taskPublishTimer) return Promise.resolve();
    processRef.taskPublishTimer = setTimeout(send, 2_000);
    processRef.taskPublishTimer.unref?.();
    return Promise.resolve();
  }

  // ---------------------------------------------------------------------------
  // Task output files
  //
  // The relay reads a shell task's console straight from the file the CLI
  // writes (`<tasks dir>/<taskId>.output`); the worker only names it. Bash
  // results announce the path (task-output-discovery.mjs); a Monitor result
  // does not, but its file follows the same scheme next to any known one, and
  // is named only once it exists. Without a path the relay falls back to the
  // CLI's `getTaskOutput` snapshot (task_output_snapshot control).

  function rememberTaskOutputPath(processRef, taskId, outputPath) {
    const id = String(taskId || '').trim();
    const usable = usableOutputPath(outputPath);
    if (!id || !usable) return false;
    const dir = outputDirOf(usable);
    if (dir) processRef.taskOutputDir = dir;
    // The first path a task names wins, here as on the relay.
    if (processRef.taskOutputPaths.has(id)) return false;
    processRef.taskOutputPaths.set(id, usable);
    while (processRef.taskOutputPaths.size > MAX_TASK_OUTPUT_PATHS) {
      processRef.taskOutputPaths.delete(processRef.taskOutputPaths.keys().next().value);
    }
    return true;
  }

  function taskOutputFields(processRef, taskId) {
    const known = processRef.taskOutputPaths.get(taskId);
    if (known) return { outputPath: known, outputKind: 'file' };
    if (processRef.taskOutputDir) {
      const candidate = nodePath.join(processRef.taskOutputDir, `${taskId}.output`);
      let exists = false;
      try { exists = nodeFs.existsSync(candidate); } catch {}
      if (exists && rememberTaskOutputPath(processRef, taskId, candidate)) {
        return { outputPath: candidate, outputKind: 'file' };
      }
    }
    return { outputKind: 'snapshot' };
  }

  /** A backgrounded Bash/Monitor result: note its file, and show it on the live row. */
  function recordTaskOutputPaths(sdkMessage) {
    let liveChanged = false;
    for (const { taskId, outputPath, toolUseId } of discoverTaskOutputPaths(sdkMessage)) {
      if (toolUseId && !proc.taskToolUses.has(taskId)) {
        proc.taskToolUses.set(taskId, toolUseId);
        capMap(proc.taskToolUses, MAX_TASK_OUTPUT_PATHS);
        if (proc.liveTasks.has(taskId) && proc.shellCommands.has(toolUseId)) liveChanged = true;
      }
      if (rememberTaskOutputPath(proc, taskId, outputPath) && proc.liveTasks.has(taskId)) liveChanged = true;
    }
    if (liveChanged) publishBackgroundTasks();
  }

  function capMap(map, max) {
    while (map.size > max) map.delete(map.keys().next().value);
  }

  // The command line of each Bash or Monitor call, by its tool_use id: a
  // shell task's row names it (task_started's tool_use_id, or the call whose
  // result announced the task's file).
  function recordShellCommands(sdkMessage) {
    for (const { toolUseId, command } of shellCommandsOf(sdkMessage)) {
      proc.shellCommands.set(toolUseId, command);
      capMap(proc.shellCommands, MAX_TASK_OUTPUT_PATHS);
    }
  }

  // A task's command, pinned to its id once found: the 200 newest calls
  // the map by tool_use id keeps may move past a long-running task's call.
  function taskCommand(processRef, taskId, task) {
    const pinned = processRef.taskCommands.get(taskId);
    if (pinned) return pinned;
    const toolUseId = task?.toolUseId || processRef.taskToolUses.get(taskId) || '';
    const command = (toolUseId && processRef.shellCommands.get(toolUseId)) || '';
    if (command && (processRef.liveTasks.has(taskId) || processRef.departedTasks.has(taskId))) processRef.taskCommands.set(taskId, command);
    return command;
  }

  // Pinned commands go with their task: live or departed until its settle.
  function prunePinnedCommands(processRef) {
    for (const taskId of [...processRef.taskCommands.keys()]) {
      if (!processRef.liveTasks.has(taskId) && !processRef.departedTasks.has(taskId)) processRef.taskCommands.delete(taskId);
    }
  }

  /**
   * The relay's fallback for a shell task with no file: the CLI's last 8 KiB
   * (`Query.getTaskOutput`, implemented in sdk.mjs though sdk.d.ts does not
   * declare it), posted for the relay to serve. Asked once per viewer open.
   */
  async function snapshotTaskOutput(taskId) {
    const id = String(taskId || '').trim();
    const processRef = proc;
    if (!id || typeof processRef?.turn?.getTaskOutput !== 'function') {
      dbg('task output snapshot unavailable', id || '(no task)');
      return false;
    }
    let answer;
    try {
      answer = await processRef.turn.getTaskOutput(id);
    } catch (error) {
      dbg('getTaskOutput failed', id, error?.message || String(error));
      return false;
    }
    const output = typeof answer?.output === 'string' ? answer.output : '';
    const totalBytes = Number(answer?.total_bytes);
    try {
      await api('POST', `/api/background-tasks/${encodeURIComponent(id)}/output-snapshot`, {
        conversationId: sdkSessionId,
        output,
        totalBytes: Number.isFinite(totalBytes) && totalBytes >= 0 ? totalBytes : Buffer.byteLength(output),
        truncated: answer?.truncated === true,
      });
      return true;
    } catch (error) {
      dbg('task output snapshot post failed', id, error?.message || String(error));
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Workflow progress poller
  //
  // A `local_workflow` task is ONE opaque row on the task-events path; its
  // per-agent tree lives on disk (see the module-level readers above). While
  // such a task is live, an interval polls the tree, digests it, and attaches
  // the digest to the task's published row as `workflowProgress` — publishing
  // only when the digest actually changed. Same lifecycle discipline as
  // taskPublishTimer: unref'd, cleared on settle and in cleanupProcess.

  function workflowSessionDirFor(processRef) {
    const nativeSessionId = String(processRef.nativeSessionId || claudeNativeSessionId || '').trim();
    if (!nativeSessionId) return '';
    try {
      return String(resolveWorkflowSessionDir({ nativeSessionId, cwd }) || '');
    } catch {
      return '';
    }
  }

  function getWorkflowState(processRef, taskId) {
    let state = processRef.workflowStates.get(taskId);
    if (!state) {
      state = { runId: '', labels: new Map(), digestJson: '' };
      processRef.workflowStates.set(taskId, state);
    }
    return state;
  }

  /**
   * The freshest digest for one workflow task, or null. The run record wins
   * whenever it exists (it is written at completion and carries the full
   * tree); until then the live journal is the source. `recordOnly` is the
   * settle-time final read, where a journal re-read could only regress.
   */
  function buildWorkflowDigest(processRef, sessionDir, taskId, task, { recordOnly = false } = {}) {
    const state = getWorkflowState(processRef, taskId);
    const startedAt = Number(task.startedAt) || 0;

    if (state.runId) {
      const record = readWorkflowRunRecord(sessionDir, state.runId);
      if (record) {
        const recordTaskId = String(record.taskId || '').trim();
        if (recordTaskId && recordTaskId !== taskId) {
          // The mtime heuristic bound this task to another task's run; the
          // record's taskId is authoritative, so drop the binding and let the
          // taskId scan re-match on a later poll.
          state.runId = '';
        } else {
          const digest = digestFromRunRecord(record);
          if (digest) return digest;
        }
      }
    }
    if (!state.runId) {
      const record = scanWorkflowRunRecords({ sessionDir, taskId, startedAt });
      const digest = record ? digestFromRunRecord(record) : null;
      if (digest) {
        state.runId = digest.runId;
        return digest;
      }
    }
    if (recordOnly) return null;

    if (!state.runId) state.runId = findLiveWorkflowRunId({ sessionDir, startedAt });
    if (!state.runId) return null;
    const runDir = nodePath.join(sessionDir, 'subagents', 'workflows', state.runId);
    const entries = readWorkflowJournal(runDir);
    if (!entries) return null;
    for (const entry of entries) {
      const agentId = String(entry?.agentId || '').trim();
      if (!agentId || state.labels.has(agentId)) continue;
      // Cache label hits only: a miss may just be a first line still being
      // flushed, and re-reading 8KB per poll until it lands is cheap.
      const label = readWorkflowAgentLabel(runDir, agentId);
      if (label) state.labels.set(agentId, label);
    }
    return digestFromJournal({
      entries,
      labelsByAgentId: state.labels,
      workflowName: null,
      runId: state.runId,
    });
  }

  function stopWorkflowPoller(processRef) {
    if (processRef.workflowPollTimer) {
      clearInterval(processRef.workflowPollTimer);
      processRef.workflowPollTimer = null;
    }
  }

  function pollWorkflowProgress(processRef) {
    if (processRef !== proc || processRef.closing) {
      stopWorkflowPoller(processRef);
      return;
    }
    const workflowTasks = [...processRef.liveTasks.entries()]
      .filter(([, task]) => String(task.taskType || '') === 'local_workflow');
    if (!workflowTasks.length) {
      stopWorkflowPoller(processRef);
      return;
    }
    const sessionDir = workflowSessionDirFor(processRef);
    if (!sessionDir) return;
    let changed = false;
    for (const [taskId, task] of workflowTasks) {
      let digest = null;
      try {
        digest = buildWorkflowDigest(processRef, sessionDir, taskId, task);
      } catch {
        // Advisory by contract: a digest failure must never disturb the turn.
      }
      if (!digest) continue;
      const digestJson = JSON.stringify(digest);
      const state = getWorkflowState(processRef, taskId);
      if (state.digestJson === digestJson) continue;
      state.digestJson = digestJson;
      task.workflowProgress = digest;
      changed = true;
    }
    if (changed) publishBackgroundTasks();
  }

  /** Start/stop the poller to match the live task set; prune settled state. */
  function syncWorkflowPoller(processRef) {
    for (const taskId of [...processRef.workflowStates.keys()]) {
      if (!processRef.liveTasks.has(taskId)) processRef.workflowStates.delete(taskId);
    }
    const hasWorkflowTask = [...processRef.liveTasks.values()]
      .some((task) => String(task.taskType || '') === 'local_workflow');
    if (!hasWorkflowTask) {
      stopWorkflowPoller(processRef);
      return;
    }
    if (processRef.workflowPollTimer || processRef.closing) return;
    processRef.workflowPollTimer = setInterval(() => pollWorkflowProgress(processRef), workflowPollMs);
    processRef.workflowPollTimer.unref?.();
  }

  // How many settled workflows can wait for their summarizing response at
  // once — matches the relay-side cap on `workflowRuns` per message.
  const MAX_SETTLED_WORKFLOW_RUNS = 5;

  /** True for any status that names an outcome (not in-flight, not absent). */
  function isSettledWorkflowStatus(value) {
    const status = String(value || '').trim().toLowerCase();
    return Boolean(status) && status !== 'running';
  }

  /**
   * Remember a settled workflow's final digest for the next /api/response
   * publish (the "Finished background task" card on the summarizing turn).
   * The run record's digest is authoritative; a run that never wrote one
   * (stopped early) settles with its last live digest, whose stale 'running'
   * status is replaced by the settle notification's ('stopped', 'failed').
   * Both settle signals may call this for the same task in either order —
   * a terminal status, once seen, is never downgraded.
   */
  function bufferSettledWorkflowRun(taskId, task, notificationStatus = '') {
    if (!proc || !task || String(task.taskType || '') !== 'local_workflow') return;
    try {
      const sessionDir = workflowSessionDirFor(proc);
      const recordDigest = sessionDir
        ? buildWorkflowDigest(proc, sessionDir, taskId, task, { recordOnly: true })
        : null;
      const digest = recordDigest
        || (task.workflowProgress && typeof task.workflowProgress === 'object' ? task.workflowProgress : null);
      if (!digest) return;
      const previous = proc.settledWorkflowDigests.get(taskId) || null;
      const status = [digest.status, notificationStatus, previous?.digest?.status]
        .find(isSettledWorkflowStatus) || digest.status || null;
      proc.settledWorkflowDigests.delete(taskId);
      proc.settledWorkflowDigests.set(taskId, {
        digest: { ...digest, status },
        // A journal-snapshot digest gets one more record-read attempt at
        // drain time (the CLI can flush the run record moments after the
        // settle signals); startedAt is what the taskId scan needs then.
        fromRecord: Boolean(recordDigest),
        startedAt: Number(task.startedAt) || 0,
      });
      while (proc.settledWorkflowDigests.size > MAX_SETTLED_WORKFLOW_RUNS) {
        proc.settledWorkflowDigests.delete(proc.settledWorkflowDigests.keys().next().value);
      }
    } catch {
      // Advisory by contract: buffering must never disturb the settle path.
    }
  }

  /**
   * Removal-first settle order: the digest was already buffered when the task
   * left the live set, but only the late task_notification knows how it ended.
   */
  function refineSettledWorkflowStatus(taskId, notificationStatus) {
    const status = String(notificationStatus || '').trim();
    const buffered = proc?.settledWorkflowDigests.get(taskId);
    if (!buffered || !status) return;
    if (!isSettledWorkflowStatus(buffered.digest.status)) buffered.digest.status = status;
  }

  /**
   * Hand the buffered digests to the response publish and clear the buffer.
   * Entries that settled on a journal snapshot (record not on disk yet — the
   * CLI flushes it moments after the settle signals, observed live as a card
   * frozen with a "running" verify agent) retry the authoritative record read
   * here: the summarizing response publishes seconds later, when the record
   * exists.
   */
  function drainSettledWorkflowRuns() {
    if (!proc || !proc.settledWorkflowDigests.size) return null;
    const entries = [...proc.settledWorkflowDigests.entries()];
    proc.settledWorkflowDigests.clear();
    const sessionDir = workflowSessionDirFor(proc);
    return entries.map(([taskId, entry]) => {
      if (!entry.fromRecord && sessionDir) {
        try {
          const record = buildWorkflowDigest(
            proc,
            sessionDir,
            taskId,
            { startedAt: entry.startedAt },
            { recordOnly: true },
          );
          if (record) {
            return isSettledWorkflowStatus(record.status)
              ? record
              : { ...record, status: entry.digest.status };
          }
        } catch {
          // Advisory: the snapshot digest below is still a valid card.
        }
      }
      return entry.digest;
    });
  }

  /**
   * Settle-time final read: the run record lands at completion, so the
   * task_notification is the one moment the completed tree (final states,
   * tokens, logs) can still ride the row before it clears.
   */
  function publishFinalWorkflowDigest(taskId, notificationStatus = '') {
    const task = proc?.liveTasks.get(taskId);
    if (!task || String(task.taskType || '') !== 'local_workflow') {
      refineSettledWorkflowStatus(taskId, notificationStatus);
      return;
    }
    bufferSettledWorkflowRun(taskId, task, notificationStatus);
    try {
      const sessionDir = workflowSessionDirFor(proc);
      if (!sessionDir) return;
      const digest = buildWorkflowDigest(proc, sessionDir, taskId, task, { recordOnly: true });
      if (!digest) return;
      const digestJson = JSON.stringify(digest);
      const state = getWorkflowState(proc, taskId);
      if (state.digestJson === digestJson) return;
      state.digestJson = digestJson;
      task.workflowProgress = digest;
      publishBackgroundTasks();
    } catch {
      // Advisory: a failed final read leaves the last live digest standing.
    }
  }

  // Remember the model each subagent spawn pinned explicitly: only the
  // spawning Agent/Task tool_use block carries it (input.model), and
  // task_started.tool_use_id links that block to its task. Capped so a
  // long-lived process holding many spawns can't grow the map unbounded.
  function recordSubagentSpawns(sdkMessage) {
    const blocks = Array.isArray(sdkMessage?.message?.content) ? sdkMessage.message.content : [];
    for (const block of blocks) {
      if (block?.type !== 'tool_use' || !isSubagentToolName(block.name)) continue;
      const toolUseId = String(block.id || '').trim();
      const model = String(block.input?.model || '').trim();
      if (!toolUseId || !model) continue;
      proc.subagentSpawns.set(toolUseId, model);
      while (proc.subagentSpawns.size > 100) {
        proc.subagentSpawns.delete(proc.subagentSpawns.keys().next().value);
      }
    }
  }

  // A subagent's own assistant frames (parent_tool_use_id = the spawning
  // tool_use id, the same key as task.toolUseId) carry what the task events
  // never do: the API model that actually answers (a spawn pin is only an
  // alias like "opus") and the full input of the tool it is calling now.
  // Single-lined and capped: the panel crops it to its width.
  function recordSubagentActivity(sdkMessage) {
    const parentId = timelineRecorder.runIdFor(sdkMessage?.parent_tool_use_id);
    if (!parentId) return;
    const entry = proc.subagentActivity.get(parentId) || {};
    const before = `${entry.model || ''}\n${entry.lastToolCall || ''}`;
    const model = String(sdkMessage?.message?.model || '').trim();
    if (model && model !== '<synthetic>') entry.model = model;
    const blocks = Array.isArray(sdkMessage?.message?.content) ? sdkMessage.message.content : [];
    for (const block of blocks) {
      if (block?.type === 'tool_use') {
        const toolName = displayToolName(block.name) || 'tool';
        const summary = summarizeToolInput(toolName, block.input).replace(/\s+/g, ' ').trim();
        entry.lastToolCall = (summary ? `Tool (${toolName}): ${summary}` : `Tool (${toolName})`)
          .slice(0, MAX_TASK_TOOL_CALL_CHARS);
      } else if (block?.type === 'text' && String(block.text || '').trim()) {
        // Writing prose means the last tool call is over; the panel falls
        // back to the SDK's progress summary instead of a stale command.
        entry.lastToolCall = null;
      }
    }
    proc.subagentActivity.delete(parentId);
    proc.subagentActivity.set(parentId, entry);
    while (proc.subagentActivity.size > 100) {
      proc.subagentActivity.delete(proc.subagentActivity.keys().next().value);
    }
    // Foreground subagents stream the same frames; only a change on a live
    // background task is worth a publish (and a panel re-render).
    if (before === `${entry.model || ''}\n${entry.lastToolCall || ''}`) return;
    const ownsLiveTask = [...proc.liveTasks.values()].some((task) => task.toolUseId === parentId);
    if (ownsLiveTask) publishBackgroundTasks({ throttled: true });
  }

  // Between-turn notices carried into the next activated context, as either a
  // plain line or a prepared publisher action (a compaction boundary has to
  // keep the structured metadata the transcript's break row is built from —
  // as prose it would render as an ordinary tool-activity line). Capped —
  // api_retry made this the only accumulator a retry storm could grow
  // unboundedly (subagentSpawns and settledWorkflowDigests already cap).
  const MAX_PENDING_ACTIVITIES = 50;
  function carryPendingActivity(entry) {
    const carried = entry && typeof entry === 'object'
      ? entry
      : String(entry || '').trim().slice(0, 2000);
    if (!carried) return;
    proc.pendingActivities.push(carried);
    // Drop the OLDEST PROSE line first, and a structured entry only when
    // nothing else is left: the cap exists to bound a retry storm's chatter,
    // while a structured entry carries transcript geometry no later line can
    // restore (a compaction boundary buffered between turns, then 50 task
    // notifications, used to lose its break row silently). The relay's
    // capRelayActivityEntries protects structured rows too and keeps the
    // newest prose of each thread; here too the newest lines are the
    // informative ones.
    while (proc.pendingActivities.length > MAX_PENDING_ACTIVITIES) {
      const proseIndex = proc.pendingActivities.findIndex((carried) => typeof carried === 'string');
      proc.pendingActivities.splice(proseIndex === -1 ? 0 : proseIndex, 1);
    }
  }

  // ---------------------------------------------------------------------------
  // Compaction
  //
  // Compaction is a long, completely silent stretch of CLI work — 133 s on a
  // 614k-token session resumed against a 100k window (conv 563e252e,
  // 2026-08-20) — that produces no turn context of its own. Two things must
  // survive it: the process (nothing else is "live" while it runs) and the
  // delivered message that triggered it (the CLI answers it AFTER the
  // boundary, on a stream the runner would otherwise read as self-opened).

  function isCompacting() {
    return Boolean(proc?.compactingSince) && Date.now() - proc.compactingSince < compactionStaleMs;
  }

  /**
   * Whether a between-turn notice can reach the relay through the active
   * context, or has to be buffered for the next one. A discarded context is
   * active but publishes nothing (dispatchToContext drops it), so it counts as
   * no context at all.
   */
  function activeContextPublishes() {
    return Boolean(proc.activeCtx) && !proc.activeCtx.discarded;
  }

  /**
   * The row a running compaction is shown on: the active turn's, else the
   * delivered message waiting for the turn the CLI compacts before. A
   * compaction between turns with nothing waiting has no row to show it on.
   */
  function compactionNoticeContext() {
    if (activeContextPublishes()) return proc.activeCtx;
    return proc.pendingDelivered.find((entry) => !entry.steered)?.ctx || null;
  }

  /**
   * `status: 'compacting'` puts a `pending` compaction entry on that row, at
   * most once per compaction. Queued, not published here: handleSdkMessage
   * publishes it ahead of the frame's own actions, so it stays in stream
   * order with the boundary that replaces it.
   */
  function noteCompactionStarted() {
    if (proc.compactionNotice && !proc.compactionNotice.boundaryCarried) return;
    // An earlier compaction whose boundary still waits for a turn: its line
    // gives way to this one.
    const superseded = takeCompactionCancel();
    if (superseded) queuedProcessActions.push(superseded);
    const ctx = compactionNoticeContext();
    if (!ctx) return;
    proc.compactionNotice = { ctx };
    queuedProcessActions.push({ ctx, action: compactPendingActivityAction() });
  }

  /**
   * A compaction that ended without a boundary (failed, compacted nothing,
   * went stale, or its process died): the row that shows it as running gets a
   * `cancelled` entry, which takes the line away again. Nothing when no
   * pending entry was published, or when the boundary already followed it.
   */
  function takeCompactionCancel(processRef = proc) {
    const notice = processRef?.compactionNotice;
    if (!notice) return null;
    processRef.compactionNotice = null;
    if (notice.ctx.finalized || notice.ctx.discarded) return null;
    return { ctx: notice.ctx, action: compactCancelledActivityAction() };
  }

  async function publishProcessAction({ ctx, action }) {
    await dispatchToContext(ctx, action).catch((error) => {
      dbg('compaction entry publish failed', error?.message || String(error));
    });
  }

  /**
   * The CLI is compacting, or just did: a delivered turn is still coming.
   * Armed only while a delivered entry is actually waiting; which turn the
   * window may then be spent on is decided when that turn opens, by reading
   * the message itself (isCompactionReplayCandidate).
   */
  function armCompactReplayAdoption() {
    if (!proc.pendingDelivered.length) return;
    proc.compactReplayUntil = Date.now() + compactReplayAdoptionMs;
    // Whatever the entries waited through, they were not idle: the CLI is
    // about to replay the turn they belong to.
    for (const entry of proc.pendingDelivered) entry.unattachedSince = 0;
  }

  function observeProcessLevel(sdkMessage) {
    const type = String(sdkMessage?.type || '');
    if (type === 'assistant') {
      recordShellCommands(sdkMessage);
      recordSubagentSpawns(sdkMessage);
      recordSubagentActivity(sdkMessage);
      return;
    }
    if (type === 'user') {
      // Any agent's backgrounded shell, the main thread's or a subagent's.
      recordTaskOutputPaths(sdkMessage);
      return;
    }
    if (type !== 'system') return;
    const subtype = String(sdkMessage.subtype || '');
    if (subtype === 'init') {
      // The CLI emits an init at the start of EVERY turn, after it has taken
      // the turn's input and before the API request (read in the CLI, 2.1.282):
      // a delivered message's own turn opens init → traffic, with no user
      // replay, exactly like a continuation the CLI opens by itself. The
      // FIRST init of a process is the spawn's, and a spawn is always driven
      // by a delivered message.
      const firstInit = !proc.sawInit;
      proc.sawInit = true;
      // A turn is starting while delivered messages wait, and it may be
      // theirs: they leave the overtaken settle for good. Whether a context is
      // still active does not matter. A continuation whose result arrived
      // while its row was still registering is active when the next turn's
      // init lands, and skipping that init settled the message with a pointer
      // and dropped its real answer.
      if (!firstInit && proc.pendingDelivered.length) turnStartedForWaitingDeliveries();
      persistNativeSessionId(sdkSessionId, sdkMessage.session_id, {
        cliStartedAt: backend && firstInit ? proc.spawnedAt : null,
      }).catch(() => {});
      // Tracked on the process too (not only through the persist round-trip):
      // the workflow poller needs the native id to find the session dir even
      // when the persist call is still in flight or failed.
      proc.nativeSessionId = String(sdkMessage.session_id || '').trim() || proc.nativeSessionId;
      // Init always lands before any context is active, so the per-context
      // normalizer never sees it — capture the CLI's actual model here and
      // seed it into every context at activation. Without this, a composer
      // set to `auto` published responses with model: null.
      // A backend's CLI names the model in its own terms ("deepseek-flash[1m]").
      const initModel = String(sdkMessage.model || '').trim();
      proc.initModel = (modelBackend && initModel ? modelBackend.relayModel(initModel) : initModel) || proc.initModel;
      // A fresh init with no active turn AND nothing queued to deliver is the CLI
      // opening a turn on its own — a background-task continuation ("you will be
      // notified"). The real SDK does NOT emit a user-message replay for these
      // (verified against the live SDK: the settle is background_tasks_changed +
      // task_notification, then a bare init, then assistant/result), so without
      // marking the boundary here resolveContext() drops the continuation's
      // assistant frames as between-turn chatter and nothing publishes. A
      // delivered turn always has its row in pendingDelivered before its init is
      // processed (spawnProcess + pendingDelivered.push run synchronously ahead
      // of the async stream consumer), so it is correctly excluded here.
      //
      if (!proc.activeCtx && !proc.pendingDelivered.length) {
        // Not a re-init a settings change caused: setModel /
        // setPermissionMode / applyFlagSettings make the CLI re-init (live
        // probe, CLI 2.1.281), and adaptProcess issues them BEFORE the
        // delivery they belong to is registered and pushed. Reading that
        // init as self-opened routed the whole answer to a continuation row
        // and stranded the delivered message (conv dad758cd, 2026-09-25,
        // right after a /model switch). Inside that window an init beyond the
        // ones owed is a continuation only if a task settled since the last
        // turn ended — a stray extra re-init must not strand the delivery the
        // same way.
        if (settingsReinitsOwed > 0) settingsReinitsOwed -= 1;
        else if (!settingsWindowOpen || proc.taskSettleSeq !== proc.settleSeqAtTurnEnd) {
          markSelfOpenedBoundary('a bare init with nothing queued');
        }
      } else if (!proc.activeCtx && !firstInit) {
        // A LATER init, with a delivered row waiting: a turn is starting, and
        // the init cannot say whose. It may be the CLI opening a turn of its
        // own (the live-verified continuation shape is a bare init with no
        // user replay at all) or the waiting message's own turn, which opens
        // with an init just the same. For a compaction inside that turn the
        // flag errs toward the continuation: adopting the queued row for a
        // turn that was the CLI's own closes it with another turn's answer,
        // and in this shape nothing later replays to correct it. When the
        // turn was the message's own, its answer publishes on a continuation
        // row instead and the row is settled with a pointer to it (see
        // reapOvertakenDeliveredEntries).
        //
        // Structural, not a clock. Gating this on "a task settled recently"
        // fails twice over: the grace (60 s) is shorter than a compaction
        // (133 s measured), and `activateContext` zeroes the settle timestamps,
        // so any turn attaching in between erases the signal for good. Every
        // freshness-clock design in this fix's history failed the same way.
        //
        // Deliberately NOT `lastBoundary`: that flag also diverts assistant
        // traffic away from a waiting delivered row, and a settle timestamp is
        // far too weak to justify that (it stays fresh for the whole
        // notification grace after ANY task settles, compaction or not, and
        // would fail the row over while publishing its answer on a synthetic
        // continuation). This suppresses adoption and nothing else; if the turn
        // really is the delivered message's, it attaches exactly as before.
        proc.continuationInitPending = true;
        // A boundary an earlier init armed announced a turn that never
        // produced anything: this init starts a newer one in its place.
        if (proc.lastBoundary === 'self-opened') proc.boundarySuperseded = true;
      }
      return;
    }
    if (subtype === 'status') {
      // The status line is the compaction hold's only in-progress signal, so
      // every spelling that is NOT a permission-mode notice releases it:
      // `{status:null, compact_result}` is the normal terminator, a BARE
      // `{status:null}` is what an early-compact-start that produced no
      // compaction emits (no result, no boundary — the hold would otherwise
      // stand until the staleness cap, delaying the watchdog and blocking the
      // mode-change recycle), and 'requesting' comes from the main loop's
      // stream_request_start, which by definition means the CLI is past
      // compacting (the compaction fork reports progress as `stream_mode`,
      // which the SDK drops). `{status:null, permissionMode}` is a mode-change
      // notice that says nothing about compaction and is ignored.
      if (String(sdkMessage.status || '') === 'compacting') {
        proc.compactingSince = Date.now();
        armCompactReplayAdoption();
        noteCompactionStarted();
      } else if (sdkMessage.permissionMode === undefined) {
        proc.compactingSince = 0;
        // The boundary (which clears the notice) comes BEFORE this terminator
        // when the compaction produced one; a notice still open here means
        // it did not (a boundary buffered for the next turn keeps its notice).
        const cancel = proc.compactionNotice?.boundaryCarried ? null : takeCompactionCancel();
        if (cancel) queuedProcessActions.push(cancel);
        // A compaction that failed produces no boundary and no replay: the
        // turn just carries on uncompacted and attaches the normal way, so
        // leaving the adoption window open would only widen the chance of a
        // later self-opened turn being adopted.
        if (String(sdkMessage.compact_result || '') === 'failed' || sdkMessage.compact_error !== undefined) {
          proc.compactReplayUntil = 0;
        }
      }
      evaluateLifecycle();
      return;
    }
    if (subtype === 'compact_boundary') {
      proc.compactingSince = 0;
      // The boundary entry supersedes the pending one on the row it lands on.
      // A pending entry on another row (a waiting delivery, while the
      // boundary goes to the turn the CLI opened itself) would show that row
      // as compacting for its whole turn, so it is cancelled there.
      // A buffered boundary has no row yet: the notice waits for the turn
      // that takes it (activateContext).
      if (proc.compactionNotice) {
        if (!activeContextPublishes()) {
          proc.compactionNotice.boundaryCarried = true;
        } else {
          if (proc.compactionNotice.ctx !== proc.activeCtx) {
            const cancel = takeCompactionCancel();
            if (cancel) queuedProcessActions.push(cancel);
          }
          proc.compactionNotice = null;
        }
      }
      armCompactReplayAdoption();
      // The boundary is a per-turn normalizer action, but a compaction at
      // resume — exactly what lowering the window causes — lands with no
      // context to publish onto and would be dropped. Buffer it for the next
      // one; with a turn active the normalizer publishes it (resolveContext
      // routes system messages to the active context and nowhere else), so
      // the two paths can never both fire. An already-discarded context is
      // routed here too: it is still `activeCtx`, but dispatchToContext drops
      // everything it is handed. That does not cover every way a boundary can
      // still be lost — a context discarded AFTER buffering it (a continuation
      // whose registration fails all three attempts) drops the whole turn's
      // output, boundary included — but those paths lose the turn itself, so
      // the break row is the least of what is missing.
      if (!activeContextPublishes()) {
        carryPendingActivity(compactBoundaryActivityAction(sdkMessage));
      }
      return;
    }
    if (subtype === 'model_refusal_fallback') {
      // The CLI retried a safeguards-refused request on a fallback model
      // (Fable 5 → Opus 4.8 in conv 3366b9d3). Track it at process level:
      // later contexts must seed the model that is actually running, and a
      // session-scoped switch must be undone on the next delivered turn when
      // the composer pinned a model (adaptProcess repins via setModel). An
      // `auto` composer keeps the CLI's own behavior — only the recorded
      // model follows the switch.
      const reportedFallback = String(sdkMessage.fallbackModel || '').trim();
      const fallbackModel = modelBackend && reportedFallback ? modelBackend.relayModel(reportedFallback) : reportedFallback;
      if (fallbackModel) {
        proc.initModel = fallbackModel;
        if (String(sdkMessage.scope || '').trim().toLowerCase() === 'session') {
          proc.modelFallback = fallbackModel;
        }
      }
      // With a turn active the normalizer surfaces the CLI's notice (and the
      // attribution update); between turns the notice carries to the next one.
      if (!proc.activeCtx) {
        const notice = String(sdkMessage.content || '').trim()
          || `Model switched to ${fallbackModel || 'a fallback model'} after a refusal.`;
        carryPendingActivity(notice);
      }
      return;
    }
    if (subtype === 'api_retry') {
      // With a turn active the normalizer surfaces this as an activity on
      // that turn. Otherwise: a delivered row waiting on this very request
      // gets the notice NOW — buffering it until attach would publish the
      // explanation only after the stall is over (silent 529 retries read
      // as relay freezes on 2026-08-18). With no addressable row, carry it,
      // collapsing consecutive retry lines — only the latest matters.
      if (!proc.activeCtx) {
        const notice = formatApiRetryNotice(sdkMessage);
        const waiting = proc.pendingDelivered[0]?.ctx.message;
        if (waiting?.id) {
          publisher.postActivity(waiting, notice);
        } else {
          const last = proc.pendingActivities[proc.pendingActivities.length - 1];
          if (typeof last === 'string' && last.startsWith('Anthropic API')) proc.pendingActivities.pop();
          carryPendingActivity(notice);
        }
        // A retry with no active turn means the CLI is mid-request for a turn
        // it is about to open — likely for a pending delivered entry. Hold the
        // fold clock so the entry is not settled as "merged" out from under
        // the turn that will answer it. The hold must be a freshness window,
        // not just a clock reset: a 529 backoff routinely exceeds the 2s fold
        // grace, so a reset alone would re-arm and fire between notices.
        proc.lastApiRetryAt = Date.now();
        for (const entry of proc.pendingDelivered) {
          entry.foldSince = 0;
          entry.unattachedSince = 0;
        }
      }
      return;
    }
    if (subtype === 'background_tasks_changed') {
      const tasks = Array.isArray(sdkMessage.tasks) ? sdkMessage.tasks : [];
      const previous = proc.liveTasks;
      proc.liveTasks = new Map(tasks
        .filter((task) => String(task?.task_id || '').trim())
        .map((task) => {
          const taskId = String(task.task_id).trim();
          const runId = String(task?.run_id || '').trim();
          // Another run of a task still listed (resumed at once): its own row.
          const listed = previous.get(taskId) || {};
          const known = runId && listed.taskRunId && listed.taskRunId !== runId ? {} : listed;
          return [taskId, {
            ...known,
            taskType: String(task?.task_type || '').trim() || known.taskType || '',
            description: String(task?.description || '').trim() || known.description || '',
            taskRunId: runId || known.taskRunId || '',
            startedAt: known.startedAt || Date.now(),
          }];
        }));
      for (const taskId of proc.liveTasks.keys()) {
        // A task started after an expiry deserves its own timeout budget —
        // the one-shot latch would otherwise never cap it.
        if (!previous.has(taskId)) {
          proc.tasksExpired = false;
          proc.tasksExpiredAt = 0;
          proc.heldForTasksSince = 0;
        }
        proc.knownTasks.add(taskId);
      }
      // A task the process knew about just left the live set: it settled, and
      // the CLI is likely about to dequeue its continuation turn ("you will be
      // notified"). Pin the process for the grace window so it can't idle out in
      // the gap before that continuation's first traffic arrives. This is the
      // reliable "continuation imminent" signal and does not depend on the
      // settling task_notification (which may be silent — skip_transcript — or
      // arrive after this message); the notification-based pin is secondary.
      for (const taskId of previous.keys()) {
        if (!proc.liveTasks.has(taskId)) {
          proc.taskSettledAt = Date.now();
          proc.taskSettleSeq += 1;
          break;
        }
      }
      // The live SDK usually drops a settled task's row BEFORE its
      // task_notification arrives, so this removal is the reliable moment to
      // capture a settling workflow's final digest for the transcript card
      // (the notification then refines the status when it lands).
      for (const [taskId, task] of previous) {
        if (proc.liveTasks.has(taskId)) continue;
        bufferSettledWorkflowRun(taskId, task);
        // What the task was, for its settle notice: the row is gone by the
        // time the notification says how it ended.
        proc.departedTasks.set(taskId, task);
        if (proc.departedTasks.size > 50) proc.departedTasks.delete(proc.departedTasks.keys().next().value);
      }
      syncWorkflowPoller(proc);
      publishBackgroundTasks();
      prunePinnedCommands(proc);
      evaluateLifecycle();
      return;
    }
    if (subtype === 'task_started') {
      const taskId = String(sdkMessage.task_id || '').trim();
      if (!taskId) return;
      const known = proc.liveTasks.get(taskId);
      if (known) {
        known.description = String(sdkMessage.description || '').trim() || known.description;
        known.taskType = String(sdkMessage.task_type || '').trim() || known.taskType;
        known.subagentType = String(sdkMessage.subagent_type || '').trim() || known.subagentType || '';
        // The task's spawning tool_use id is the same identity the subagent
        // bubbles key on — recorded so the panel and the bubbles can be
        // correlated (and a targeted stop can find its task). A resumed agent
        // names the call that resumed it (SendMessage); the recorder leads
        // that back to the agent's run.
        const toolUseId = String(sdkMessage.tool_use_id || '').trim();
        known.toolUseId = timelineRecorder.runIdFor(toolUseId) || known.toolUseId || '';
        // Which run of the task this is: the SDK's run id, else (an older
        // CLI) the tool use that started it, which differs per run too.
        known.taskRunId = String(sdkMessage.run_id || '').trim() || known.taskRunId || toolUseId;
        // task_started can be the first event carrying the task_type; a
        // workflow revealed here must start its poller too.
        syncWorkflowPoller(proc);
        publishBackgroundTasks({ throttled: true });
      }
      return;
    }
    if (subtype === 'task_progress') {
      const taskId = String(sdkMessage.task_id || '').trim();
      const known = taskId ? proc.liveTasks.get(taskId) : null;
      if (known) {
        known.summary = String(sdkMessage.summary || '').trim() || known.summary;
        known.lastToolName = String(sdkMessage.last_tool_name || '').trim() || known.lastToolName;
        known.subagentType = String(sdkMessage.subagent_type || '').trim() || known.subagentType || '';
        known.toolUseId = timelineRecorder.runIdFor(sdkMessage.tool_use_id) || known.toolUseId || '';
        const totalTokens = Number(sdkMessage.usage?.total_tokens);
        if (Number.isFinite(totalTokens)) known.totalTokens = totalTokens;
        // The sub-agent's tool calls so far: the panel row's step count.
        const toolUses = Number(sdkMessage.usage?.tool_uses);
        if (Number.isFinite(toolUses) && toolUses >= 0) known.steps = Math.floor(toolUses);
        publishBackgroundTasks({ throttled: true });
      }
      return;
    }
    if (subtype === 'task_notification') {
      const taskId = String(sdkMessage.task_id || '').trim();
      // A settling workflow gets one final run-record read so the completed
      // tree publishes before the row clears (best-effort: the CLI may have
      // already removed the task via background_tasks_changed).
      if (taskId) publishFinalWorkflowDigest(taskId, String(sdkMessage.status || '').trim());
      // How the task ended, for the relay's task status and the watchers of
      // this session (the live set only says it is gone). Ambient tasks are
      // not activity. Advisory: a failed post never disturbs the stream.
      if (taskId && sdkMessage.ambient !== true) {
        // A task that was in the published set is described too, so that a
        // relay which no longer knows it (it restarted meanwhile) can still
        // tell its watchers the end. A failed post is kept and sent again.
        const published = proc.liveTasks.get(taskId) || proc.departedTasks.get(taskId) || null;
        proc.departedTasks.delete(taskId);
        // A shell's file and exit code make the relay's ended row: its
        // console stays readable after the task is gone.
        rememberTaskOutputPath(proc, taskId, sdkMessage.output_file);
        const shellLike = isShellTaskType(published?.taskType);
        const outputPath = shellLike ? (proc.taskOutputPaths.get(taskId) || '') : '';
        const command = shellLike ? taskCommand(proc, taskId, { toolUseId: String(sdkMessage.tool_use_id || published?.toolUseId || '').trim() }) : '';
        proc.taskCommands.delete(taskId);
        const exitCode = shellLike ? exitCodeFromSummary(sdkMessage.summary) : null;
        const toolUses = Number(sdkMessage.usage?.tool_uses);
        const steps = SUBAGENT_TASK_TYPES.has(String(published?.taskType || '')) && Number.isFinite(toolUses) && toolUses >= 0
          ? Math.floor(toolUses)
          : null;
        const settledRunId = String(sdkMessage.run_id || published?.taskRunId || '').trim();
        void keptTaskSettles.post('/api/background-task-settled', {
          conversationId: sdkSessionId,
          taskId,
          toolUseId: timelineRecorder.runIdFor(sdkMessage.tool_use_id) || published?.toolUseId || null,
          ...(settledRunId ? { taskRunId: settledRunId } : {}),
          status: String(sdkMessage.status || '').trim() || 'completed',
          summary: String(sdkMessage.summary || '').trim().slice(0, 500) || null,
          ...(sdkMessage.reason ? { reason: String(sdkMessage.reason).slice(0, 40) } : {}),
          ...(published?.description ? {
            description: String(published.description).slice(0, 500),
            taskType: String(published.taskType || ''),
            startedAt: published.startedAt || null,
          } : {}),
          ...(outputPath ? { outputPath } : {}),
          ...(command ? { command } : {}),
          ...(exitCode !== null ? { exitCode } : {}),
          ...(steps !== null ? { steps } : {}),
        });
      }
      // A settled session-level task means the CLI is about to dequeue a
      // continuation turn — the process must not idle out under it. The SDK
      // flags silent notifications explicitly: skip_transcript means no
      // continuation is coming, so nothing should pin the process for one.
      if (taskId && proc.knownTasks.has(taskId) && sdkMessage.skip_transcript !== true) {
        proc.notificationPendingAt = Date.now();
        proc.taskSettleSeq += 1;
      }
      if (!activeContextPublishes()) {
        const status = String(sdkMessage.status || '').trim() || 'unknown';
        const summary = String(sdkMessage.summary || '').trim();
        carryPendingActivity(`Background task ${taskId || 'unknown'} ${status}: ${summary}`);
      }
      return;
    }
    if (subtype === 'session_state_changed') {
      evaluateLifecycle();
    }
  }

  /**
   * A turn the CLI opens by itself right now would follow the Stop: the
   * guard is live, no turn is active, and everything still pending was
   * stopped with the turn (a message delivered after the Stop is held, never
   * pushed — and pushing one disarms the guard).
   */
  function isStopFollowUpPosition(now = Date.now()) {
    const guard = proc?.stopFollowUp;
    if (!guard || guard.remaining <= 0 || now >= guard.until) return false;
    if (proc.activeCtx) return false;
    return proc.pendingDelivered.length > 0 && proc.pendingDelivered.every((entry) => entry.stoppedWithTurn);
  }

  /**
   * ...and that turn can only be the follow-up for the stopped steers: no
   * background task has settled since the Stop, and none was about to
   * continue when it happened (either one's continuation opens the same
   * bare-init way, and must run).
   */
  function isStopFollowUpArmed(now = Date.now()) {
    if (!isStopFollowUpPosition(now)) return false;
    const guard = proc.stopFollowUp;
    // A counter, not the settle timestamps: a settle in the Stop's own
    // millisecond must still count as after it.
    return !guard.standDown && proc.taskSettleSeq === guard.settleSeq;
  }

  function isStopFollowUpPending(now = Date.now()) {
    return Boolean(proc?.suppressingTurn) || isStopFollowUpArmed(now);
  }

  /**
   * Kill the CLI's follow-up turn for steers the user stopped. Without this
   * the Stop does not stick: the follow-up re-runs the interrupted tool call
   * and answers the steers on a phantom continuation. Interrupting it at its
   * init ends it with an error result and no model output (SDK probe
   * 2026-09-24). Everything that turn emits is swallowed — its error result
   * must not settle a stopped steer as a failed turn — except process-level
   * frames (task bookkeeping, background subagents' streams). Returns
   * 'swallow', 'observe-only', 'continuation' (the guard stood down: the turn
   * is a task's continuation and must open as one rather than attach to a
   * stopped steer's row), or null for a message to handle normally.
   */
  function maybeSuppressStopFollowUp(sdkMessage) {
    const type = String(sdkMessage?.type || '');
    const subtype = String(sdkMessage?.subtype || '');
    if (proc.suppressingTurn) {
      // A background subagent's frames belong to a live task, not the turn.
      if (sdkMessage?.parent_tool_use_id) return 'observe-only';
      if (type === 'result') {
        proc.suppressingTurn = false;
        // Several stopped steers may come back as several turns: the next
        // one gets its own window from this one's end.
        if (proc.stopFollowUp) proc.stopFollowUp.until = Date.now() + stopFollowUpWindowMs;
        dbg('stopped-steer follow-up turn ended');
        return 'swallow';
      }
      return type === 'system' && subtype !== 'init' ? 'observe-only' : 'swallow';
    }
    if (type !== 'system' || subtype !== 'init' || !isStopFollowUpPosition()) return null;
    if (!isStopFollowUpArmed()) {
      // Stood down for a task continuation: spent, and the turn is the task's.
      proc.stopFollowUp = null;
      dbg('stop guard stood down for a task continuation');
      return 'continuation';
    }
    proc.suppressingTurn = true;
    proc.suppressingSince = Date.now();
    proc.stopFollowUp.remaining -= 1;
    dbg('interrupting the CLI follow-up turn for steers the user stopped');
    const turnRef = proc.turn;
    Promise.resolve()
      .then(() => turnRef?.interrupt?.())
      .catch((error) => dbg('follow-up interrupt failed', error?.message || String(error)));
    return 'swallow';
  }

  async function onSdkMessage(processRef, sdkMessage) {
    // A superseded process (push-race respawn, mode-recycle timeout) may still
    // be draining its stream; its late messages must not mutate the state of
    // the process that replaced it. Its own open contexts are settled by
    // cleanupProcess when the old stream ends.
    if (!proc || proc !== processRef) return;
    proc.lastEventAt = Date.now();
    quietTurn.observe(sdkMessage);
    // Counted for as long as this message is being handled: the stream is
    // not read meanwhile, so the silence is this worker's, not the CLI's.
    processRef.dispatching += 1;
    try {
      await handleSdkMessage(sdkMessage);
    } finally {
      processRef.dispatching -= 1;
      if (proc === processRef) proc.liveness.traffic('handled');
    }
  }

  async function handleSdkMessage(sdkMessage) {
    // Before any turn takes the frame: a background agent's frames arrive
    // between turns too, and belong to the run, not to whichever turn is open.
    timelineRecorder.observe(sdkMessage);
    const usageLimitReport = usageLimit.observe(sdkMessage);
    if (usageLimitReport) publisher.publishUsageLimitReport({ conversationId: sdkSessionId, sdkSessionId, report: usageLimitReport });
    const suppressed = maybeSuppressStopFollowUp(sdkMessage);
    if (suppressed === 'swallow') return;
    observeProcessLevel(sdkMessage);
    for (const queued of queuedProcessActions.splice(0)) await publishProcessAction(queued);
    if (suppressed === 'observe-only') return;
    // Its traffic opens a continuation of its own instead of attaching to the
    // stopped steer waiting in pendingDelivered (which still settles stopped).
    if (suppressed === 'continuation') {
      markSelfOpenedBoundary('the stop guard stood down for a task continuation', { corroborated: true });
    }
    const ctx = resolveContext(sdkMessage);
    if (proc.handoffSettling) {
      // An absorbed-steering handoff just settled the previous context;
      // publishes for the incoming context must not overtake it.
      const settling = proc.handoffSettling;
      proc.handoffSettling = null;
      await settling;
    }
    if (!ctx) return;
    timelineRecorder.claimSpawns(sdkMessage, ctx);
    // A background agent spawned by an earlier turn: its frames are not this
    // turn's, and published here they would be filed under it. Its record
    // goes to its own run through the recorder above.
    const subagentParent = String(sdkMessage?.parent_tool_use_id || '').trim();
    if (subagentParent && timelineRecorder.isForeignRun(subagentParent, ctx)) return;
    const actions = ctx.normalizer.normalize(sdkMessage);
    for (const action of actions) {
      // Decided here, while the reports the turn ran under are the latest.
      if (action.channel === 'result') action.payload.usageLimit = usageLimit.classifyResult(sdkMessage);
      await dispatchToContext(ctx, action);
    }
  }

  // ---------------------------------------------------------------------------
  // Process lifecycle

  /**
   * A background task settled and the CLI is about to dequeue a turn of its
   * own ("you will be notified"). Both signals are used: the task leaving the
   * live set (reliable, see background_tasks_changed) and the settling
   * task_notification (secondary — it may be silent or late).
   */
  function isContinuationImminent() {
    if (!proc) return false;
    const fresh = (at) => Boolean(at) && Date.now() - at < notificationGraceMs;
    return fresh(proc.notificationPendingAt) || fresh(proc.taskSettledAt);
  }

  /**
   * The CLI recently reported an API retry with no turn open: it is
   * mid-request for a turn it has not opened yet (retry backoffs run tens of
   * seconds), so the fold/stale reapers must not settle a pending delivered
   * entry out from under it. Cleared when a turn opens (activateContext).
   */
  function isApiRetryPending() {
    if (!proc) return false;
    return Boolean(proc.lastApiRetryAt) && Date.now() - proc.lastApiRetryAt < notificationGraceMs;
  }

  function hasLiveWork() {
    if (!proc) return false;
    return Boolean(
      proc.activeCtx
      || proc.pendingDelivered.length
      || proc.liveTasks.size
      || isContinuationImminent()
      // A compaction produces no stream traffic for minutes; an idle shutdown
      // under it would kill the CLI mid-flight.
      || isCompacting()
      || proc.pendingControlRequests > 0,
    );
  }

  /**
   * Watchdog: a delivered entry whose replay never attached — the CLI
   * absorbed the message into a turn that already ended, or dropped it —
   * would renew its queue row's lease forever while blocking every later
   * message (the 2026-08-18 deadlock's failure mode). With no active turn,
   * no live tasks, no control round-trip in flight, and a quiet stream,
   * nothing can attach it anymore: reject its ctx.done so
   * handlePendingPayload's catch publishes a terminal error and the row
   * fails over instead of wedging the conversation.
   */
  /**
   * Adoption splices a delivered entry out of `pendingDelivered` on an
   * inference, which also takes it out of the watchdog's reach: if the turn
   * the CLI opened then produces nothing at all (a retry storm, a dropped
   * turn), `activeCtx` pins the process, nothing can fail the row over, and
   * the queue row renews its lease forever — the 2026-08-18 deadlock shape.
   * The three ways an adoption unwinds all need the CLI to say *something*,
   * so silence gets its own: a provisional adoption that never produces
   * output puts the row back, and the ordinary watchdog takes it from there.
   */
  function reapSilentProvisionalAdoption(now) {
    const ctx = proc?.activeCtx;
    if (!ctx?.adoptedFromCompaction) return;
    if (!(pendingDeliveredTimeoutMs > 0)) return;
    if (isCompacting() || proc.liveTasks.size || proc.pendingControlRequests > 0) {
      ctx.provisionalSince = now;
      return;
    }
    if (!ctx.provisionalSince) {
      ctx.provisionalSince = now;
      return;
    }
    if (now - ctx.provisionalSince < pendingDeliveredTimeoutMs) return;
    dbg('provisional adoption produced nothing; returning the row to the queue', ctx.message?.id || '(no id)');
    restoreAdoptedContext(ctx);
  }

  /**
   * Settle steered entries the CLI folded into a turn without replaying them.
   * A mid-turn push is folded into the running turn and answered by that turn's
   * single result — the steered entry never gets its own replay, so
   * resolveContext's absorbed-steering handoff never fires and the entry would
   * otherwise sit until the 5-minute watchdog fails it with a bogus "resend".
   * Once nothing turn-shaped could still attach the entry (no active turn, no
   * control round-trip, no compaction, no imminent task continuation — but
   * deliberately NOT "no live background tasks", see the gate comment) for the
   * short fold grace, settle it as merged into the reply it was folded into.
   */
  function reapFoldedSteeredEntries(now) {
    if (!proc || !proc.pendingDelivered.length) return;
    if (!(steeredFoldGraceMs > 0)) return;
    if (!proc.sawInit) return;
    // Live background tasks deliberately do NOT hold the fold clock: a task
    // can run for an hour and the CLI opens turns for pushed messages
    // regardless, so a steered entry folded into an already-finished turn
    // would otherwise sit `processing` — steer slot occupied, worker.ready
    // suppressed, every later message in the conversation stuck behind it —
    // until the task exits (live 2026-09-20: a hung 35-minute Bash task
    // wedged exactly this way). If the CLI is instead going to open a real
    // turn for the push, it does so within the grace, tasks or no tasks.
    // A task that just SETTLED is different: its continuation turn is about
    // to dequeue and may replay the steered text, so that window holds the
    // clock (isContinuationImminent). So does a fresh API retry notice: the
    // CLI is mid-request for a turn it has not opened yet.
    if (proc.activeCtx || proc.pendingControlRequests > 0 || isCompacting() || isContinuationImminent()
      || isApiRetryPending() || isStopFollowUpPending(now)) {
      // Not idle: the CLI may still open a turn for it (the ordinary
      // delivered-attach path), so the fold clock has not started.
      for (const entry of proc.pendingDelivered) entry.foldSince = 0;
      return;
    }
    const folded = [];
    let unanswered = false;
    proc.pendingDelivered = proc.pendingDelivered.filter((entry) => {
      // A non-steered entry (pushed with no turn active) is a genuine queued
      // turn or a real drop — that stays the watchdog's to resolve.
      if (!entry.steered) return true;
      if (!entry.foldSince) { entry.foldSince = now; return true; }
      if (now - entry.foldSince < steeredFoldGraceMs) return true;
      // Steered into a turn the quiet-turn watchdog ended, which answered
      // nothing: handed back on a stopped CLI (below), or settled as stopped.
      if (quietTurn.unansweredSteer(entry) === 'hand-back') {
        unanswered = true;
        return true;
      }
      folded.push(entry);
      // Moved, not dropped: the row stays in the heartbeat's owned set until
      // its marker is committed (see publishSettleMarker).
      claimSettling(entry.ctx.message, entry.stoppedWithTurn ? 'stopped' : 'folded');
      return false;
    });
    if (unanswered) quietTurn.stopForUnansweredSteers();
    if (!folded.length) return;
    // Settle sequentially, in push order: concurrent publishes could commit a
    // later steer's merge stub before an earlier one's, and the transcript
    // order is part of the multi-steer contract.
    void (async () => {
      for (const entry of folded) {
        dbg('steered message folded into the finished turn; settling as merged', entry.ctx.message?.id || '(no id)');
        try {
          await settleFoldedSteeredEntry(entry);
        } catch (error) {
          dbg('folded-steer settle failed', error?.message || String(error));
        }
      }
    })();
  }

  async function settleFoldedSteeredEntry(entry) {
    const ctx = entry.ctx;
    if (ctx.finalized) {
      releaseSettling(ctx.message?.id);
      return;
    }
    ctx.finalized = true;
    controlPoller?.stop?.(ctx.controlState);
    const model = ctx.state.responseModel || proc?.model || null;
    // No streamed text of its own — the answer lives on the turn it was folded
    // into, and kind='folded' renders it as a compact marker on its own
    // message (never 'absorbed': that says the reply continues through the
    // NEXT message, and mis-merged the next ordinary turn). A steer pushed
    // into a turn the user then stopped was never answered: kind='stopped'
    // says so (and the client offers to resend it) instead of claiming the
    // stopped reply handled it.
    const stopped = entry.stoppedWithTurn === true;
    const text = stopped ? STEER_STOPPED_TEXT : STEER_FOLDED_TEXT;
    try {
      await publishSettleMarker(ctx.message, {
        text,
        model,
        kind: stopped ? 'stopped' : 'folded',
        variant: stopped ? 'stopped' : 'folded',
      });
    } finally {
      // The entry is already spliced out of pendingDelivered, so nothing else
      // can resolve this delivery — resolveDone must run even if the publish
      // threw, or handlePendingPayload's `await ctx.done` would hang forever.
      ctx.resolveDone?.(true);
    }
  }

  /**
   * A turn is starting while delivered messages wait. Whatever opened over
   * them before, they are no longer known to be left behind: this turn may be
   * theirs, and its first traffic can take longer than the settle window.
   */
  function turnStartedForWaitingDeliveries() {
    for (const entry of proc.pendingDelivered) entry.overtakenBy = null;
  }

  /** The continuation ran to a clean end and its answer is on the relay. */
  function publishedItsAnswer(ctx) {
    return Boolean(ctx)
      && ctx.finalized
      && ctx.registered
      && !ctx.discarded
      && !ctx.interrupted
      && Boolean(ctx.message?.id)
      && Boolean(ctx.state.result)
      && !ctx.state.result.isError;
  }

  /**
   * Settle delivered messages whose prompt a continuation's turn took. A
   * continuation opened over a waiting NON-steered entry either ran ahead of
   * the entry's own turn, which then follows at once, or WAS that turn: a
   * false boundary published the answer on the continuation row, or the CLI
   * folded the queued prompt into the turn it had already begun. In the
   * second case nothing attaches the entry anymore, and it held every later
   * message out of the worker until the watchdog failed it with a "resend"
   * error for a message that had been answered (seen live 2026-09-27).
   *
   * Told apart by silence: the continuation published its answer, no turn
   * started since (any init takes the entry out, see the init handler), and
   * the stream stayed quiet for the settle window, counted from whichever is
   * latest: the continuation's end, the entry's push, the last stream event.
   * Same gates as the fold reaper, so never during a compaction, an API
   * retry, an open control round-trip or a task continuation that is due. A
   * continuation that was stopped, failed or never reached the relay settles
   * nothing: the marker points at its reply, and the watchdog keeps those
   * rows.
   */
  function reapOvertakenDeliveredEntries(now) {
    if (!proc || !proc.pendingDelivered.length) return;
    if (!(strandedSettleMs > 0)) return;
    if (proc.activeCtx || proc.pendingControlRequests > 0 || isCompacting() || isContinuationImminent()
      || isApiRetryPending() || isStopFollowUpPending(now)) {
      for (const entry of proc.pendingDelivered) entry.overtakenSince = 0;
      return;
    }
    const answered = [];
    proc.pendingDelivered = proc.pendingDelivered.filter((entry) => {
      if (entry.steered || !publishedItsAnswer(entry.overtakenBy)) return true;
      if (!entry.overtakenSince) { entry.overtakenSince = now; return true; }
      // Any stream event restarts the wait: a CLI that still talks is not done.
      const quietSince = Math.max(entry.overtakenSince, entry.pushedAt || 0, proc.lastEventAt);
      if (now - quietSince < strandedSettleMs) return true;
      answered.push(entry);
      // Owned until the marker is committed (same claim as a folded steer).
      claimSettling(entry.ctx.message, 'answeredElsewhere');
      return false;
    });
    if (!answered.length) return;
    void (async () => {
      for (const entry of answered) {
        dbg(
          'delivered message was answered on a continuation row; settling it',
          shortMessageId(entry.ctx.message),
          `continuation=${shortMessageId(entry.overtakenBy.message)}`,
        );
        try {
          await settleOvertakenDeliveredEntry(entry);
        } catch (error) {
          dbg('overtaken-delivery settle failed', error?.message || String(error));
        }
      }
    })();
  }

  async function settleOvertakenDeliveredEntry(entry) {
    const ctx = entry.ctx;
    if (ctx.finalized) {
      releaseSettling(ctx.message?.id);
      return;
    }
    ctx.finalized = true;
    const model = entry.overtakenBy.state.responseModel || proc?.model || null;
    try {
      // Marked consumed BEFORE the first publish attempt: should the worker
      // die while the marker is retried, the relay fails the row instead of
      // running its prompt again. Never rejects (best-effort).
      await markConsumed(ctx.message?.conversationId, [ctx.message]);
      // The row closes with a pointer to the answer, under a kind of its own:
      // a marker, not a reply. Not requeued (the prompt would run twice) and
      // not failed (it was answered).
      await publishSettleMarker(ctx.message, {
        text: DELIVERY_ANSWERED_ELSEWHERE_TEXT,
        model,
        kind: ANSWERED_ELSEWHERE_KIND,
        variant: 'answeredElsewhere',
      });
    } finally {
      // Spliced out of pendingDelivered already: nothing else resolves it.
      ctx.resolveDone?.(true);
    }
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /**
   * Save the settle marker of a steered message the CLI already consumed —
   * at most once. The row stays in `settlingMessages`, and so in every
   * heartbeat, until the relay commits the marker: reporting it gone first
   * let owner-heartbeat recovery put the row back to pending (and a heartbeat
   * between splice and publish nulled its attempt, 409-ing the publish), and
   * the CLI ran the prompt twice. A marker that cannot be saved within the
   * retry budget ends as a terminal failure — never a requeue — and if even
   * that cannot be posted, the heartbeat hands the row to the relay to fail.
   * `onFirstAttempt` fires once the first publish attempt has returned, for
   * callers that must order other publishes behind it without waiting out
   * the retries.
   */
  async function publishSettleMarker(message, { text, model, kind, variant = 'folded', onFirstAttempt = () => {} }) {
    const id = String(message?.id || '').trim();
    if (!id) {
      onFirstAttempt();
      return;
    }
    claimSettling(message, variant);
    let firstAttemptReported = false;
    const reportFirstAttempt = () => {
      if (firstAttemptReported) return;
      firstAttemptReported = true;
      onFirstAttempt();
    };
    // Drained once and reused by every attempt: a digest drained by a failed
    // attempt would otherwise be lost.
    const workflowRuns = publisher.drainWorkflowRuns();
    try {
      for (let attempt = 0; ; attempt += 1) {
        // Never requeued, with or without a kind: the CLI has the prompt.
        const outcome = await publisher.publishResponse(message, {
          text,
          model,
          kind,
          workflowRuns,
          requeueOnFailure: false,
        });
        reportFirstAttempt();
        if (outcome !== 'failed') return;
        if (attempt >= settleRetryDelaysMs.length) break;
        await sleep(settleRetryDelaysMs[attempt]);
      }
      dbg('settle marker could not be saved; failing the row terminally', id);
      const terminalError = buildSteerSettleFailure(message, { variant, agentLabel: 'Claude' });
      const retryMs = Math.max(100, Number(settleRetryDelaysMs.at(-1)) || 0);
      for (let attempt = 0; attempt < Math.max(1, maxTerminalSettleAttempts); attempt += 1) {
        if (attempt) await sleep(retryMs);
        const outcome = await publisher.publishResponse(message, {
          text: terminalError.message,
          model,
          terminalError,
          requeueOnFailure: false,
          workflowRuns: null,
        });
        if (outcome !== 'failed') return;
        // Second channel: the requeue route fails a row outright when handed
        // a terminal error.
        const failedViaRequeue = await api('POST', '/api/requeue', {
          messageId: id,
          terminalError,
          ...attemptFields(message),
        }).then(() => true, (error) => isStaleAttemptError(error));
        if (failedViaRequeue) return;
      }
      // Still owned (the lease keeps renewing) and reported as settleFailed:
      // the relay fails it from the next heartbeat that gets through.
      dbg('terminal settle could not be posted; handing it to the heartbeat', id);
      settleFailedTerminals.set(id, terminalError);
    } finally {
      reportFirstAttempt();
      releaseSettling(id);
    }
  }

  function reapStalePendingDelivered(now) {
    if (!proc || !proc.pendingDelivered.length) return;
    if (!(pendingDeliveredTimeoutMs > 0)) return; // 0 = watchdog disabled
    // A silent cold boot (no init yet) is slow, not wedged: a CLI that never
    // inits dies on its own and cleanupProcess rejects the contexts then.
    if (!proc.sawInit) return;
    // Same gate as the fold reaper, for the same reason: a live background
    // task does not stop the CLI opening turns for pushed messages, so it
    // must not pin this clock either — a dropped entry under an hour-long
    // task would otherwise block the conversation for the hour instead of
    // failing over after the timeout. Just-settled tasks (continuation
    // imminent) and in-flight API retries still hold it.
    if (proc.activeCtx || proc.pendingControlRequests > 0 || isCompacting() || isContinuationImminent()
      || isApiRetryPending() || isStopFollowUpPending(now)) {
      // A turn, control round-trip, or compaction may still attach these
      // entries — the unattached clock starts over once the process actually
      // goes quiet. A compaction is silent work, not idleness: the CLI replays
      // the turn these entries belong to once it finishes.
      for (const entry of proc.pendingDelivered) entry.unattachedSince = 0;
      return;
    }
    const stale = [];
    proc.pendingDelivered = proc.pendingDelivered.filter((entry) => {
      if (!entry.unattachedSince) {
        entry.unattachedSince = now;
        return true;
      }
      if (now - entry.unattachedSince < pendingDeliveredTimeoutMs) return true;
      stale.push(entry);
      return false;
    });
    // A CLI that has said nothing since the push hangs between turns: it is
    // stopped and the row handed back, once (claude-quiet-turn.mjs).
    for (const entry of quietTurn.handBackSilentDeliveries(stale)) {
      dbg('pending delivered watchdog fired', entry.ctx.message?.id || '(no id)');
      entry.ctx.finalized = true;
      entry.ctx.rejectDone?.(new Error(
        `claude worker watchdog: the CLI never opened a turn for this message within ${Math.round(pendingDeliveredTimeoutMs / 1000)}s of going idle (absorbed or dropped); the row is failed — resend the message to retry`,
      ));
    }
  }

  function evaluateLifecycle() {
    runLifecycle();
    // The reapers and the compaction staleness cap change what a delivery
    // would meet, and this tick is the backstop for every such change.
    syncDeliveryReadiness();
  }

  function runLifecycle() {
    if (!proc || proc.closing) return;
    const now = Date.now();
    // The Stop guard lives exactly as long as the steers it protects.
    if (proc.stopFollowUp && !proc.suppressingTurn && !proc.pendingDelivered.some((entry) => entry.stoppedWithTurn)) {
      proc.stopFollowUp = null;
    }
    quietTurn.tick(now);
    if (proc.aborted) return;
    reapSilentProvisionalAdoption(now);
    // Before the 5-minute watchdog: a folded steered entry settles as merged
    // within the short fold grace instead of failing over.
    reapFoldedSteeredEntries(now);
    // Also before the watchdog: a message a continuation answered settles as
    // answered instead of failing over minutes later.
    reapOvertakenDeliveredEntries(now);
    reapStalePendingDelivered(now);
    // A compaction past the staleness cap is no longer held for; neither is
    // the line that shows it running.
    if (proc.compactionNotice && !proc.compactionNotice.boundaryCarried && !isCompacting()) {
      const cancel = takeCompactionCancel();
      if (cancel) void publishProcessAction(cancel);
    }
    if (hasLiveWork()) {
      // Track how long background tasks alone have held the process, for the
      // user-configurable timeout (0 = unlimited).
      const heldByTasksOnly = !proc.activeCtx && !proc.pendingDelivered.length && proc.liveTasks.size > 0;
      if (heldByTasksOnly) {
        if (!proc.heldForTasksSince) proc.heldForTasksSince = now;
        const timeoutMs = Number(getBackgroundTaskTimeoutMs()) || 0;
        if (timeoutMs > 0 && now - proc.heldForTasksSince >= timeoutMs) {
          expireBackgroundTasks(timeoutMs).catch(() => {});
        }
        // Hard backstop: stopTask only *requests* the stops. If the CLI
        // still reports the tasks live well past the expiry, drop them from
        // the local set so the hold releases and the normal idle wind-down
        // (endInput → CLI exit) enforces the timeout for real.
        if (proc.tasksExpired && proc.tasksExpiredAt && now - proc.tasksExpiredAt >= 60_000) {
          dbg('background tasks still live after expiry; forcing the hold release', [...proc.liveTasks.keys()].join(','));
          proc.liveTasks = new Map();
          publishBackgroundTasks();
        }
      } else {
        proc.heldForTasksSince = 0;
      }
      return;
    }
    proc.heldForTasksSince = 0;
    // A turn of this CLI went quiet and had to be ended. What stopped it from
    // answering may still be wrong in the process: the next message gets a new one.
    if (proc.recycleWhenIdle && canReleaseForRespawn()) {
      gracefulShutdown('after-quiet-turn');
      return;
    }
    if (now - proc.lastEventAt >= idleShutdownMs) {
      dbg('claude session process idling out', sdkSessionId.slice(0, 8));
      gracefulShutdown('idle');
    }
  }

  async function expireBackgroundTasks(timeoutMs) {
    if (!proc || proc.tasksExpired) return;
    proc.tasksExpired = true;
    proc.tasksExpiredAt = Date.now();
    dbg('background task timeout reached', `${Math.round(timeoutMs / 60000)}min`, [...proc.liveTasks.keys()].join(','));
    for (const taskId of proc.liveTasks.keys()) {
      // Each stop emits a task_notification (status 'stopped') — the CLI's own
      // continuation turn is what tells the user, through the normal path.
      await Promise.resolve(proc.turn.stopTask?.(taskId)).catch((error) => {
        dbg('stopTask failed', taskId, error?.message || String(error));
      });
    }
  }

  function gracefulShutdown(reason) {
    if (!proc || proc.closing) return;
    proc.closing = true;
    dbg('releasing claude session process', reason);
    try {
      proc.turn.endInput?.();
    } catch {}
  }

  function stopLifecycleTimer(processRef) {
    if (processRef.lifecycleTimer) {
      clearInterval(processRef.lifecycleTimer);
      processRef.lifecycleTimer = null;
    }
  }

  async function cleanupProcess(processRef, streamError) {
    const wasCurrent = proc === processRef;
    // The next spawn reads the registration decision; refresh it now.
    if (wasCurrent) void remoteRelayGate.refresh();
    // Agents die with their process: their runs end, what streamed closes.
    if (wasCurrent) {
      void timelineRecorder.processEnded().catch((error) => dbg('subagent timeline flush failed', error?.message || String(error)));
    }
    stopLifecycleTimer(processRef);
    if (processRef.taskPublishTimer) {
      clearTimeout(processRef.taskPublishTimer);
      processRef.taskPublishTimer = null;
    }
    stopWorkflowPoller(processRef);
    // A compaction the process died in never ends with a boundary. Published
    // before the contexts below are settled, so the entry lands on a row that
    // is still open.
    const compactionCancel = takeCompactionCancel(processRef);
    // The process took its background tasks with it; clear the panel — but
    // only when this process still owns it. A superseded process clearing the
    // panel would blank the replacement's live task set.
    const lostTasks = processRef.liveTasks.size;
    if (processRef.liveTasks.size) {
      processRef.liveTasks = new Map();
      if (wasCurrent) {
        postTaskSet({ tasks: [] }).catch(() => {});
      }
    }
    // Steers pushed into a turn the user stopped: if the Stop fell back to
    // killing the process (no interrupt support), they settle as 'stopped'
    // here rather than being left processing for recovery to re-run.
    const stoppedSteers = processRef.pendingDelivered.filter((entry) => entry.stoppedWithTurn && !entry.ctx.finalized);
    // What a turn the quiet-turn watchdog ended left unanswered goes back to
    // the queue.
    const stalledSteers = quietTurn.takeUnanswered(processRef, stoppedSteers);
    const openContexts = [
      ...(processRef.activeCtx ? [processRef.activeCtx] : []),
      ...processRef.pendingDelivered
        .filter((entry) => !stoppedSteers.includes(entry) && !stalledSteers.includes(entry))
        .map((entry) => entry.ctx),
    ];
    processRef.pendingDelivered = [];
    for (const entry of stoppedSteers) claimSettling(entry.ctx.message, 'stopped');
    processRef.activeCtx = null;
    if (proc === processRef) proc = null;
    if (compactionCancel) await publishProcessAction(compactionCancel);
    for (const ctx of openContexts) {
      if (ctx.finalized) continue;
      if (streamError && !processRef.aborted && !ctx.interrupted) {
        controlPoller?.stop?.(ctx.controlState);
        ctx.finalized = true;
        if (ctx.kind === 'delivered') {
          // handlePendingPayload's catch publishes the turn-failed response,
          // preserving the per-turn runner's error contract.
          ctx.rejectDone?.(streamError);
        } else if (ctx.registered && ctx.message?.id) {
          await publisher.publishTurnException({
            message: ctx.message,
            errorText: String(streamError?.message || streamError || 'unknown error'),
            usageLimit: usageLimit.classifyException(streamError),
            error: streamError,
          }).catch(() => {});
        }
        continue;
      }
      await finalizeContextOnStreamEnd(ctx, { aborted: processRef.aborted, model: processRef.model, lostTasks }).catch(() => {});
    }
    await quietTurn.handBackAll(stalledSteers);
    for (const entry of stoppedSteers) {
      await settleFoldedSteeredEntry(entry).catch((error) => {
        dbg('stopped-steer settle failed', error?.message || String(error));
      });
    }
    syncDeliveryReadiness();
  }

  // ---------------------------------------------------------------------------
  // Spawn / adapt

  function spawnProcess(message, { resume: resumeOverride = '' } = {}) {
    // A spawn in a folder that is gone fails with ENOENT, which the SDK
    // reports as a native binary that does not match the libc. Thrown here,
    // the delivery fails with the folder's name instead (handlePendingPayload).
    const missingFolder = checkWorkingDirectoryImpl(cwd);
    if (missingFolder) throw missingFolder;
    const relayMode = message.relayMode || 'agent';
    const model = resolvePerTurnModel(message);
    // A backend's effort is its own (DeepSeek: low/high/max), and so is its
    // thinking switch (DeepSeek: always on).
    const effort = modelBackend ? modelBackend.effortFor(message.reasoningEffort) : normalizeClaudeEffort(message.reasoningEffort);
    const autoCompactWindow = normalizeAutoCompactWindow(getAutoCompactWindow());
    const thinkingState = getThinking() || {};
    const thinkingEnabled = modelBackend ? modelBackend.thinkingEnabled(effort) : parseThinkingEnabled(thinkingState.enabled);
    const thinkingDisplay = parseThinkingDisplay(thinkingState.display);
    const attribution = getAttribution() || null;
    const backgroundCommandLimitMs = getBackgroundCommandLimitMs() ?? null;
    const abortController = new AbortController();
    const processRef = {
      turn: null,
      abortController,
      // Names this CLI process in its usage reports: the relay tells a
      // report that fell behind one of the same process from a process
      // that started counting over.
      runId: randomUUID(),
      // When the CLI was spawned, reported with its first init (see
      // persistNativeSessionId).
      spawnedAt: Date.now(),
      model,
      relayMode,
      effort,
      autoCompactWindow,
      attribution,
      // Seeded from what the process is SPAWNED with, so the adapt diff is
      // against reality rather than against a delivered setting the CLI may
      // never have honored.
      thinkingEnabled,
      thinkingDisplay,
      // No budget pin exists today, but `setMaxThinkingTokens`' first
      // argument is positional and re-sent on every display change — thread
      // the tracked value so a future budget feature cannot be silently
      // cleared by a display toggle.
      thinkingBudget: null,
      appendClass: modeAppendClass(relayMode),
      permissionMode: permissionModeForRelayMode(relayMode),
      // What only a fresh CLI of the backend takes (adaptProcess compares it).
      spawnKey: modelBackend ? modelBackend.spawnKey(message, { model }) : '',
      importSpawn: readOnlyImport, // spawned with the import hold (adaptProcess compares it)
      // Whether the API answered since the last result (noteApiTraffic), and
      // the error a backend's init check ended the process with.
      trafficSinceResult: false,
      failClosed: null,
      liveTasks: new Map(),
      knownTasks: new Set(),
      // taskId → the row of a task that left the live set, until its
      // notification arrives.
      departedTasks: new Map(),
      // taskId → the file a shell task's output goes to (first named wins),
      // and the directory of the last one seen: a Monitor task's file sits
      // next to it.
      taskOutputPaths: new Map(),
      taskOutputDir: '',
      // tool_use id → the command line of a Bash or Monitor call, and taskId
      // → the call whose result announced the task: a shell row's command.
      shellCommands: new Map(),
      taskToolUses: new Map(),
      // taskId → its command, pinned while the task is live or departed.
      taskCommands: new Map(),
      // taskId → { runId, labels, digestJson } for live local_workflow tasks;
      // pruned by syncWorkflowPoller when a task leaves the live set.
      workflowStates: new Map(),
      // taskId → final digest of a workflow that settled, waiting to ride the
      // next /api/response publish as `workflowRuns` (the transcript's
      // "Finished background task" card). Capped at 5, drained on attach; if
      // the process dies before a response publishes, these are lost (v1).
      settledWorkflowDigests: new Map(),
      // The freshest native session id the process itself has seen (seeded
      // from `resume`, updated on init) — the workflow poller's key into
      // `~/.claude/projects`.
      nativeSessionId: '',
      // The session the process was spawned to resume ('' for a fresh one).
      resumedSessionId: '',
      // tool_use id → explicitly pinned model of a subagent spawn block; the
      // task panel's model column resolves through this at publish time.
      subagentSpawns: new Map(),
      subagentActivity: new Map(),
      initModel: '',
      // Set when the CLI reported a session-scoped refusal fallback; the next
      // delivered turn repins the composer's model instead of trusting
      // `model !== proc.model` (the relay's request never changed — the CLI
      // drifted underneath it).
      modelFallback: '',
      notificationPendingAt: 0,
      // When the CLI last said it was compacting (0 = not) and how long a
      // delivered entry may still adopt the turn the CLI re-opens afterwards.
      compactingSince: 0,
      compactReplayUntil: 0,
      // { ctx } of the row a `pending` compaction entry was published on,
      // until the boundary or a `cancelled` entry closes it.
      compactionNotice: null,
      // A non-spawn init that opened a turn while a delivered row waited: the
      // turn is the CLI's own, so no compaction inside it may adopt that row.
      continuationInitPending: false,
      pendingActivities: [],
      sawInit: false,
      handoffSettling: null,
      // Stop guard (see maybeSuppressStopFollowUp): armed by a Stop that cut
      // off pushed steers; suppressingTurn while a follow-up turn is killed.
      stopFollowUp: null,
      suppressingTurn: false,
      suppressingSince: 0, // when its interrupt was asked for
      activeCtx: null,
      pendingDelivered: [],
      lastBoundary: null,
      // What marked the boundary, and whether that alone proves the CLI
      // opened the turn; read only while lastBoundary is 'self-opened'.
      boundaryReason: '',
      boundaryCorroborated: false,
      // An init arrived after the boundary was armed, with a delivered
      // message waiting: a newer turn started in place of the announced one.
      boundarySuperseded: false,
      // taskSettleSeq when a continuation context last opened: a settle since
      // then still has its continuation coming.
      settleSeqAtContinuationOpen: 0,
      pendingControlRequests: 0,
      lastEventAt: Date.now(),
      // The quiet-turn watchdog's state, and messages being handled right now.
      ...quietTurn.newProcessState(),
      dispatching: 0,
      heldForTasksSince: 0,
      taskSettledAt: 0,
      // Bumped by every task-settle signal; the Stop guard compares it.
      taskSettleSeq: 0,
      // taskSettleSeq when the last turn ended: a settle since then is what
      // makes an unowed init inside a settings window a continuation.
      settleSeqAtTurnEnd: 0,
      lastApiRetryAt: 0,
      tasksExpired: false,
      tasksExpiredAt: 0,
      aborted: false,
      closing: false,
      lifecycleTimer: null,
      taskPublishTimer: null,
      workflowPollTimer: null,
      consumer: null,
    };

    const askUserBridge = createAskUserBridge({
      api,
      sdkSessionId,
      getActiveMessage: () => processRef.activeCtx?.message || processRef.pendingDelivered[0]?.ctx.message || null,
      dbg,
      ...askUserBridgeOptions,
    });
    const baseCanUseTool = createCanUseTool({
      askUserBridge,
      readOnlyImport: () => readOnlyImport,
      importRoot: cwd, // the CLI's spawn folder: an import reads nothing outside it
      dbg,
      onExitPlanMode: async (input) => {
        const ctx = processRef.activeCtx || processRef.pendingDelivered[0]?.ctx || null;
        if (!ctx?.message?.id) return false;
        ctx.planBoardRequested = true;
        const posted = await publisher.publishPlanBoard(ctx.message, input);
        if (posted) ctx.planBoardPosted = true;
        return posted;
      },
    });
    const canUseTool = async (toolName, input, options) => {
      // In-flight canUseTool round-trips (AskUserQuestion, permission prompts)
      // pin the process: a pending question produces no stream traffic while
      // the human thinks, and an idle shutdown under it would reject the
      // request with "Tool permission stream closed".
      processRef.pendingControlRequests += 1;
      syncDeliveryReadiness();
      try {
        // A question from a background agent between turns has no active turn
        // to attach to, and /api/relay-question requires a processing queue
        // row — without one the bridge 409s and the question is silently
        // denied. Register a continuation turn first: it is born processing,
        // gives the card a real queue row, and the flow's eventual top-level
        // result (or stream end) closes it like any other continuation.
        // A person-only safety ask and a sensitive-file edit ask are
        // question cards too.
        if (
          (toolName === 'AskUserQuestion' || isPersonOnlyAsk(options) || isSensitiveFileAsk(options))
          && proc === processRef
          && !processRef.activeCtx
          && !processRef.pendingDelivered.length
        ) {
          const ctx = openContinuationContext();
          ctx.openedForCard = true; // no turn of the CLI runs under it
          await waitForContextRegistration(ctx);
        }
        return await baseCanUseTool(toolName, input, options);
      } finally {
        processRef.pendingControlRequests -= 1;
        processRef.lastEventAt = Date.now();
        // The card was answered (or the prompt resolved): a message held
        // behind it steers into the resumed turn within one round-trip.
        syncDeliveryReadiness();
      }
    };

    const resume = String(resumeOverride || message.claudeNativeSessionId || claudeNativeSessionId || '').trim();
    processRef.nativeSessionId = resume;
    // The session this process continues, for its usage reports: the CLI's first
    // result then carries that session's earlier totals (claude-turn-publisher.mjs, runningCounts).
    processRef.resumedSessionId = resume;
    // The CLI resolves `resume` inside the project directory for *this* CWD, so
    // a session whose workspace root changed has to bring its transcript along
    // or every turn from here on fails with "No conversation found".
    if (resume) relocateTranscriptImpl({ nativeSessionId: resume, cwd, dbg });

    processRef.turn = startClaudeSessionImpl({
      content: null,
      cwd,
      model,
      resume,
      relayMode,
      reasoningEffort: effort,
      autoCompactWindow,
      thinkingEnabled,
      thinkingDisplay,
      attribution,
      backgroundCommandLimitMs,
      abortController,
      canUseTool,
      pathToClaudeCodeExecutable,
      // Counted while a relay tool call is open (claude-quiet-turn.mjs).
      api: quietTurn.relayToolApi(processRef),
      // Resolved per tool call: one CLI process serves many turns, and a
      // continuation's row can land on a different conversation than the
      // worker's session id.
      getConversationId: () => String(
        processRef.activeCtx?.message?.conversationId
        || processRef.pendingDelivered[0]?.ctx.message?.conversationId
        || sdkSessionId
        || '',
      ),
      remoteRelayTool: remoteRelayGate.isEnabled(),
      readOnlyImport: () => readOnlyImport,
      backend,
      dbg,
    });
    processRef.lifecycleTimer = setInterval(() => evaluateLifecycle(), lifecyclePollMs);
    processRef.lifecycleTimer.unref?.();
    processRef.consumer = (async () => {
      let streamError = null;
      try {
        for await (const sdkMessage of processRef.turn) {
          // A backend that checks the CLI's credential (the Claude API
          // backend: the key's source on every init) stops the process on a
          // wrong one before the init is handled: the open turns fail with
          // its note (cleanupProcess), and nothing more is read.
          const refused = refuseOnInit(processRef, sdkMessage);
          if (refused) {
            streamError = refused;
            abortController.abort();
            break;
          }
          noteApiTraffic(processRef, sdkMessage);
          await onSdkMessage(processRef, sdkMessage);
          syncDeliveryReadiness();
        }
      } catch (error) {
        // A launch that failed because the folder went away after the check
        // above is told as that, too.
        if (!processRef.aborted && !abortController.signal.aborted) {
          streamError = explainLaunchFailure(error, cwd, { check: checkWorkingDirectoryImpl });
        }
      } finally {
        try {
          processRef.turn.endInput?.();
        } catch {}
        // The CLI refused a backend's live flag settings (its key and
        // endpoint pins, claude-sdk-adapter.mjs): nothing was sent, and the
        // SDK aborted the query, which reads like a stop. The open turns fail
        // with that note instead.
        if (!streamError && processRef.turn?.liveFlagSettingsError) streamError = processRef.turn.liveFlagSettingsError;
        await cleanupProcess(processRef, streamError);
      }
    })();
    proc = processRef;
    return processRef;
  }

  /**
   * The backend's verdict on a `system/init` (`checkInit`): null to go on, or
   * the Error that ends the process. `afterTraffic` says whether the turn had
   * already talked to the API since the last result.
   */
  function refuseOnInit(processRef, sdkMessage) {
    // A backend checks its own credential; the subscription worker checks
    // that the CLI took no API key (claude-subscription-key-check.mjs).
    const checkInit = typeof backend?.checkInit === 'function'
      ? backend.checkInit
      : (backend ? null : checkClaudeSubscriptionInit);
    if (typeof checkInit !== 'function') return null;
    if (sdkMessage?.type !== 'system' || sdkMessage?.subtype !== 'init') return null;
    if (!backend && sdkMessage.apiKeySource !== undefined && !isKnownApiKeySource(sdkMessage.apiKeySource) && !processRef.unknownKeySourceLogged) {
      processRef.unknownKeySourceLogged = true;
      dbg('init names an API key source this relay does not know; the subscription turn goes on', String(sdkMessage.apiKeySource).slice(0, 40));
    }
    let refused = null;
    try {
      refused = checkInit(sdkMessage, { afterTraffic: processRef.trafficSinceResult === true });
    } catch (error) {
      refused = error instanceof Error ? error : new Error(String(error));
    }
    if (!refused) return null;
    processRef.failClosed = refused;
    dbg('init refused by the backend', refused.code || '', refused.message);
    return refused;
  }

  /** Whether the API has answered since the last result: a stream event or an assistant frame. */
  function noteApiTraffic(processRef, sdkMessage) {
    const type = sdkMessage?.type;
    if (type === 'stream_event' || type === 'assistant') processRef.trafficSinceResult = true;
    else if (type === 'result') processRef.trafficSinceResult = false;
  }

  function expectSettingsReinit() {
    settingsReinitsOwed += 1;
    settingsWindowOpen = true;
  }

  /**
   * Whether the process may be released for a fresh one right now: nothing
   * would die with it or be cut off by it — no turn, no delivery in flight, no
   * open question, no compaction, no adoption window, no background agents or
   * shells (nor a continuation one of them just announced), no Stop guard.
   */
  function canReleaseForRespawn() {
    if (!proc || proc.closing || proc.aborted) return false;
    if (hasLiveWork() || proc.liveTasks.size) return false;
    if (Date.now() < proc.compactReplayUntil) return false;
    return !proc.suppressingTurn;
  }

  /**
   * What keeps the live process from being released now, for the relay's
   * billing swap ('' when nothing does, or there is no process): 'question',
   * 'compaction', 'turn' or 'background'. The same conditions as
   * canReleaseForRespawn, named.
   */
  function releaseHold() {
    // A delivered message on its way in (waiting for a draining process or
    // a cold spawn): a turn, though no process may exist yet.
    if (admittingDeliveries > 0) return 'turn';
    if (!proc || proc.closing || proc.aborted) return '';
    if (proc.pendingControlRequests > 0) return 'question';
    if (isCompacting() || Date.now() < proc.compactReplayUntil) return 'compaction';
    if (proc.activeCtx || proc.pendingDelivered.length || proc.suppressingTurn) return 'turn';
    if (proc.liveTasks.size || isContinuationImminent()) return 'background';
    return '';
  }

  /**
   * The running CLI's compaction window (the one it was spawned with) and
   * whether background work would block the respawn that applies another
   * one. Rides the steering snapshot; the relay compares it with the stored
   * window to tell the modal when a change applies. Null with no process.
   */
  function autoCompactWindowState() {
    if (!proc || proc.closing || proc.aborted) return null;
    return {
      active: proc.autoCompactWindow,
      backgroundWork: proc.liveTasks.size > 0 || isContinuationImminent(),
    };
  }

  // Releases the process for a fresh one (logged with `reason`). A drain that times out forces
  // the old CLI down so it cannot keep streaming next to the replacement the caller spawns.
  async function releaseForRespawn(reason) {
    gracefulShutdown(reason);
    await drainClosingProcess(10_000);
    return null;
  }

  /**
   * Prepare a live process for a turn-opening delivery. Returns null when the
   * process was released instead (the caller cold-starts a fresh one).
   * `delivery` is the delivery's own record: a window respawn is noted on it,
   * and at most one is taken per delivery.
   */
  async function adaptProcess(message, delivery = {}) {
    const relayMode = message.relayMode || 'agent';
    const model = resolvePerTurnModel(message);
    const effort = modelBackend ? modelBackend.effortFor(message.reasoningEffort) : normalizeClaudeEffort(message.reasoningEffort);

    // A backend's effort, and the model its CLI pins Claude Code's aliases
    // to, are read by the CLI at spawn only: a change takes a fresh process
    // on the same session, when nothing lives in the old one. Busy, the
    // delivery runs on the old process (setModel below) and the next
    // turn-opening one tries again.
    if (modelBackend && modelBackend.spawnKey(message, { model }) !== proc.spawnKey && canReleaseForRespawn()) {
      return releaseForRespawn('backend-spawn');
    }

    // An import's first delivery to a CLI spawned without its hold: a fresh one loads no settings file (background tasks end).
    if (readOnlyImport && !proc.importSpawn) return releaseForRespawn(`import (background tasks: ${proc.liveTasks.size})`);

    // A mode change that would alter the spawn-time system prompt append gets
    // a fresh process — but only when nothing lives in the old one.
    if (modeAppendClass(relayMode) !== proc.appendClass && !hasLiveWork() && !proc.liveTasks.size) {
      return releaseForRespawn('mode-change');
    }

    // The window is spawn-only: a running CLI ignores a flag-layer
    // autoCompactWindow in either direction (probe 2026-10-03). A changed
    // window is applied by releasing the process the way an idle release does
    // and letting this delivery cold-start a fresh one on the same session.
    // Nothing else is set on the old process first — the new one is spawned
    // with every current setting. Blocked (background work), the delivery
    // runs on the old process and the next turn-opening one tries again.
    const autoCompactWindow = normalizeAutoCompactWindow(getAutoCompactWindow());
    if (autoCompactWindow !== proc.autoCompactWindow && !delivery.windowRespawn && canReleaseForRespawn()) {
      delivery.windowRespawn = { from: proc.autoCompactWindow, to: autoCompactWindow, resume: String(proc.nativeSessionId || '').trim() };
      return releaseForRespawn('compact-window');
    }

    const permissionMode = permissionModeForRelayMode(relayMode);
    if (permissionMode !== proc.permissionMode) {
      expectSettingsReinit();
      await Promise.resolve(proc.turn.setPermissionMode?.(permissionMode)).catch((error) => {
        dbg('setPermissionMode failed', error?.message || String(error));
      });
      proc.permissionMode = permissionMode;
    }
    // A falsy model/effort is a real setting too: switching the composer back
    // to `auto` (model '') or effort `none` must reset the live process to the
    // SDK default — setModel(undefined) and effortLevel null exist for exactly
    // that. The old truthiness gate left the previous pin in place forever.
    // A session-scoped refusal fallback moved the CLI off the pinned model
    // without the relay's request ever changing, so `model !== proc.model`
    // alone can never see the drift — a pinned (non-auto) model is re-asserted
    // on the next delivered turn. The flagged request itself stays on the
    // fallback (that retry already happened, by API policy); this only stops
    // the whole session from silently staying there. An `auto` composer
    // (model '') keeps whatever the CLI chose.
    const repinAfterFallback = Boolean(proc.modelFallback) && Boolean(model);
    if (model !== proc.model || repinAfterFallback) {
      expectSettingsReinit();
      const cliModel = modelBackend && model ? modelBackend.cliModel(model) : model;
      await Promise.resolve(proc.turn.setModel?.(cliModel || undefined)).catch((error) => {
        dbg('setModel failed', error?.message || String(error));
      });
      proc.model = model;
      if (model) proc.modelFallback = '';
    }
    if (!modelBackend && effort !== proc.effort) {
      // 'ultracode' is not an effortLevel the CLI accepts — it maps to the
      // session-scoped ultracode/enableWorkflows flags (with the effort pinned
      // to the xhigh the flag implies); every other change clears those flags
      // alongside the new effortLevel.
      expectSettingsReinit();
      await Promise.resolve(proc.turn.applyFlagSettings?.(claudeUltracodeFlagSettings(effort))).catch((error) => {
        dbg('applyFlagSettings effort failed', error?.message || String(error));
      });
      proc.effort = effort;
    }
    // Attribution: a changed value (a settings change, a model switch that
    // renames the trailer) reaches the live CLI through the flag layer, before
    // the turn that may commit.
    const attribution = getAttribution() || null;
    if (!sameClaudeAttribution(attribution, proc.attribution)) {
      if (attribution === null) {
        // Back to the CLI's own attribution. A value the process was spawned
        // with cannot be unset through the flag layer (probe 2026-10-01), so
        // the honest way is a fresh process without the key — taken when
        // nothing lives in the old one; a busy process keeps the old text and
        // the next delivery tries again.
        if (!hasLiveWork() && !proc.liveTasks.size) {
          gracefulShutdown('attribution-vanilla');
          await drainClosingProcess(10_000);
          return null;
        }
      } else {
        expectSettingsReinit();
        await Promise.resolve(proc.turn.applyFlagSettings?.(claudeAttributionFlagSettings(attribution))).catch((error) => {
          dbg('applyFlagSettings attribution failed', error?.message || String(error));
        });
        proc.attribution = attribution;
      }
    }
    // Thinking is not symmetric either: the probe
    // (2026-08-26, docs/plans/claude-thinking-control.md) showed the two
    // directions of the on/off axis are not equally reachable mid-session.
    const thinkingState = getThinking() || {};
    const thinkingEnabled = parseThinkingEnabled(thinkingState.enabled);
    const thinkingDisplay = parseThinkingDisplay(thinkingState.display);
    let reassertDisplay = false;
    // A backend's thinking is fixed at spawn (above).
    if (!modelBackend && thinkingEnabled !== proc.thinkingEnabled) {
      if (thinkingEnabled === true) {
        // Enabling applies live. The display MUST be re-sent afterwards, in
        // this order: a session spawned with thinking off carries no display
        // mode, so enabling without it yields visible-but-empty thinking.
        expectSettingsReinit();
        await Promise.resolve(proc.turn.applyFlagSettings?.(claudeThinkingFlagSettings(true))).catch((error) => {
          dbg('applyFlagSettings thinkingEnabled failed', error?.message || String(error));
        });
        proc.thinkingEnabled = true;
        reassertDisplay = true;
      } else {
        // Disabling: the CLI accepts the flag
        // call and silently ignores it (probe 2026-08-26), so both sending it
        // and recording it as applied would be lies — the second would desync
        // `proc.thinkingEnabled` from reality and make the next enable a
        // no-op diff. Nothing needs to be remembered here: the request is not
        // lost, because `spawnProcess` re-reads `getThinking()` and the next
        // process is born with it. Deliberately no bookkeeping field — an
        // earlier revision carried one that nothing ever read.
      }
    }
    if (thinkingDisplay !== proc.thinkingDisplay || reassertDisplay) {
      expectSettingsReinit();
      await applyThinkingDisplay(proc.turn, thinkingDisplay, { budget: proc.thinkingBudget, dbg });
      proc.thinkingDisplay = thinkingDisplay;
    }
    proc.relayMode = relayMode;
    return proc;
  }

  // ---------------------------------------------------------------------------
  // Relay contract

  /**
   * Whether a new delivered message may be pushed into the live turn
   * (mid-turn steering) instead of waiting in the relay queue for the
   * result. The CLI dequeues a mid-turn push into the running turn; the
   * absorbed-steering handoff in resolveContext is the receiving end.
   * Deliberately narrow — every exclusion here guards an invariant that
   * already exists:
   *  - a pending canUseTool round-trip (AskUserQuestion, plan approval)
   *    holds steering entirely, so the bridge reply and a steered push can
   *    never race in the CLI (a deliberate product decision, 2026-09-19);
   *  - a compaction replays the turn when it finishes, and a push into that
   *    window would land inside the replay;
   *  - a provisional post-compaction adoption may still be unwound on the
   *    premise that the CLI never consumed the row's prompt — steering
   *    another message in would spend that premise for it;
   *  - a NON-steered pending entry means a turn-opening delivery is still
   *    mid-flight (pushed with no turn active, replay not yet arrived) — a
   *    steer would race the very turn that entry is about to open.
   * The number of steered entries in flight is deliberately unbounded
   * (Claude Code parity — the CLI queues any number of mid-turn messages and
   * folds or replays them in push order; attach matches by expectedText,
   * oldest first, and the fold reaper settles every leftover as merged).
   */
  function canAcceptSteering() {
    if (!proc || proc.closing || proc.aborted) return false;
    const ctx = proc.activeCtx;
    if (!ctx || ctx.finalized || ctx.discarded || ctx.interrupted) return false;
    if (ctx.adoptedFromCompaction) return false;
    if (proc.pendingDelivered.some((entry) => !entry.steered)) return false;
    if (proc.pendingControlRequests > 0) return false;
    if (isCompacting()) return false;
    return true;
  }

  /**
   * The one steering gate. A delivery arriving now is held — handed back to
   * the queue instead of pushed — when a turn is live (a context, anything
   * pushed and not yet settled, or an open control round-trip) and that turn
   * cannot accept a steer. The socket link consults this for its readiness
   * too, idle or mid-delivery: a continuation holding a question card is not a
   * delivery, so the link's own in-flight bookkeeping cannot see it.
   */
  function isDeliveryHeld() {
    if (admittingDeliveries > 0) return true;
    if (!proc || proc.closing || proc.aborted) return false;
    if (!isTurnActive() && !(proc.pendingControlRequests > 0)) return false;
    return !canAcceptSteering();
  }

  function syncDeliveryReadiness() {
    const ready = !isDeliveryHeld();
    if (ready === lastReportedDeliveryReady) return;
    lastReportedDeliveryReady = ready;
    try {
      onDeliveryReadinessChange(ready);
    } catch (error) {
      dbg('delivery readiness listener failed', error?.message || String(error));
    }
  }

  /**
   * Give a held delivery back to the queue with no retry penalty. The relay
   * re-delivers it once this worker signals ready again, i.e. when the hold
   * ends — the message then steers into the resumed turn. Pushing it into the
   * hold instead would bypass the question card or land inside a compaction's
   * replay.
   */
  async function handBackHeldDelivery(message) {
    dbg('steering held; handing the delivery back to the queue', message.id || '(no id)');
    if (!message.id) return false;
    await api('POST', '/api/requeue', {
      messageId: message.id,
      class: 'steering-held',
      ...attemptFields(message),
    }).catch((error) => {
      if (isStaleAttemptError(error)) {
        dbg('steering-held hand-back refused as stale_attempt', message.id);
        return;
      }
      dbg('steering-held hand-back failed', message.id, error?.message || String(error));
    });
    return false;
  }

  /**
   * Composer-facing steering snapshot: whether a turn is live, whether a
   * message typed now would steer into it, and — when it would not — why.
   * Rides the worker heartbeat to the relay's worker registry, so the client
   * can disable the Steer button during holds instead of silently queueing.
   * holdReason is a coarse enum, not a diagnostic: 'question' (a canUseTool
   * round-trip — question card / plan approval — is open), 'compaction',
   * 'adoption' (provisional post-compaction adoption), 'delivery' (a
   * turn-opening delivery is still mid-flight).
   */
  function steeringState() {
    // A closing/aborted process is about to die — nothing about its last turn
    // should hold the composer of the worker that replaces it.
    // `releasable`: the relay may replace this worker now (a billing swap):
    // no CLI process and no delivery on its way in, or a process
    // canReleaseForRespawn would let go of.
    // `cliAlive`: the CLI child is still up. The relay's recycle replaces a
    // stale worker only once it is releasable AND its CLI is gone; a
    // releasable worker whose CLI is up sits in the idle window, where a
    // scheduled job may still wake it, and is left to its own idle-out. A
    // closing process is not gone yet, so it still counts as alive.
    if (!proc || proc.closing || proc.aborted) {
      const admitting = admittingDeliveries > 0;
      return {
        turnActive: false, canSteer: false, holdReason: null, messageId: null, supported: true, autoCompactWindow: null,
        releasable: !admitting, releaseHold: admitting ? 'turn' : null, backgroundTaskCount: 0,
        cliAlive: Boolean(proc),
      };
    }
    const ctx = proc.activeCtx || null;
    const ctxLive = Boolean(ctx && !ctx.finalized && !ctx.discarded && !ctx.interrupted);
    // A turn-opening delivery in flight (pushed with no active ctx, replay not
    // yet arrived) reads as an active turn to the user — the row is already
    // `processing` — so it must report as one here, with a 'delivery' hold.
    const openingDelivery = proc.pendingDelivered.find((entry) => !entry.steered) || null;
    const turnActive = ctxLive || Boolean(openingDelivery);
    const canSteer = canAcceptSteering();
    const autoCompactWindow = autoCompactWindowState();
    let holdReason = null;
    if (turnActive && !canSteer) {
      if (proc.pendingControlRequests > 0) holdReason = 'question';
      else if (isCompacting()) holdReason = 'compaction';
      else if (ctxLive && ctx.adoptedFromCompaction) holdReason = 'adoption';
      else if (openingDelivery) holdReason = 'delivery';
      else holdReason = 'other';
    }
    // The turn this snapshot describes, so a client can discard a stale hold
    // that belongs to a previous turn.
    const messageId = String(
      (ctxLive ? ctx.message?.id : '') || openingDelivery?.ctx?.message?.id || '',
    ).trim() || null;
    // `supported` is the worker-advertised opt-in the client's composer reads
    // (the same flag the Copilot SDK worker publishes) — its only steering
    // gate, so every snapshot carries it, idle ones included.
    const hold = releaseHold();
    return {
      turnActive,
      canSteer,
      holdReason,
      messageId,
      supported: true,
      autoCompactWindow,
      releasable: !hold,
      releaseHold: hold || null,
      backgroundTaskCount: proc.liveTasks.size,
      cliAlive: true,
    };
  }

  /**
   * A closing process drains on its own; wait (bounded) so two CLIs never
   * share the native session transcript, then make sure it is gone.
   */
  async function drainClosingProcess(timeoutMs = 15_000) {
    const previous = proc;
    if (!previous) return;
    let timer = null;
    await Promise.race([
      previous.consumer,
      new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    clearTimeout(timer);
    if (proc === previous) {
      try { previous.turn.close?.(); } catch {}
      proc = null;
    }
  }

  async function handlePendingPayload(pending) {
    const message = pending?.message || null;
    if (!message) return false;
    // A Claude chat's row runs only on a worker of its billing: one of the
    // other kind (a relay that missed a switch) goes back to the queue, with
    // no retry penalty, for the worker the switch brings up.
    const deliveredBilling = claudeBillingOf(message.billing || message.providerType);
    if (deliveredBilling && claudeBillingOf(workerKind) && deliveredBilling !== workerKind) {
      dbg('delivery of another billing handed back', message.id || '(no id)', `${deliveredBilling} != ${workerKind}`);
      if (message.id) {
        await api('POST', '/api/requeue', { messageId: message.id, class: 'kind-mismatch', ...attemptFields(message) }).catch((error) => {
          if (isStaleAttemptError(error)) dbg('kind-mismatch hand-back refused as stale_attempt', message.id);
          else dbg('kind-mismatch hand-back failed', message.id, error?.message || String(error));
        });
      }
      return false;
    }
    // An older relay (the worker updated on disk before the relay restarted)
    // treats the hand-back as a failed delivery — retry, backoff, worker
    // marked errored — so against one the message is pushed the legacy way.
    if (isDeliveryHeld() && canHandBackHeldDelivery() !== false) return handBackHeldDelivery(message);
    // The latest delivery says whether this is a read-only import session (claude-sdk-adapter.mjs).
    readOnlyImport = message.readOnlyImport === true;
    // A turn-opening delivery awaits (adaptProcess, a draining process, a
    // spawn) before it pushes; until then it counts as admitting, so nothing
    // else is let in behind it. A steer pushes synchronously and needs none.
    let admitting = !(proc && !proc.closing && !proc.aborted && proc.activeCtx);
    if (admitting) admittingDeliveries += 1;
    const endAdmission = () => {
      if (!admitting) return;
      admitting = false;
      admittingDeliveries -= 1;
      syncDeliveryReadiness();
    };
    syncDeliveryReadiness();
    // The relay replaced the previous worker for a billing switch: said once,
    // on the first message this worker runs.
    const billingSwap = pending?.settings?.billingSwap;
    if (billingSwap && typeof billingSwap === 'object' && !billingSwapNoted) {
      billingSwapNoted = true;
      const to = claudeBillingOf(billingSwap.to) || workerKind;
      publisher.postActivity(
        message,
        to === 'claude-api'
          ? 'Restarted the session on the Claude API key (billing switch)'
          : 'Restarted the session on the Claude subscription (billing switch)',
        null,
        { kind: 'billing_switch_respawn', from: claudeBillingOf(billingSwap.from) || null, to },
      );
    }
    // This delivery's own record: a window respawn taken for it (one at most).
    const delivery = { windowRespawn: null };
    // Its note goes on this message's row, once, whichever delivery's spawn
    // the message then runs on.
    let respawnNoted = false;
    const noteWindowRespawn = () => {
      if (!delivery.windowRespawn || respawnNoted) return;
      respawnNoted = true;
      const { from, to } = delivery.windowRespawn;
      publisher.postActivity(
        message,
        `Restarted the session to apply the compaction window (${formatAutoCompactWindowLabel(from)} → ${formatAutoCompactWindowLabel(to)})`,
        null,
        { kind: 'compact_window_respawn', from, to },
      );
    };
    try {
      // A steered delivery (a turn is live) must not run the settings diffs:
      // setModel/effort/mode against a mid-flight turn would disturb the very
      // turn the message is steering into, and the mode-change recycle is
      // refused under live work anyway. The next between-turns delivery
      // re-runs adaptProcess with the then-current settings, so nothing is
      // lost — the steered message's own model/mode intent applies from the
      // next turn on, same as Claude Code.
      if (proc && !proc.closing && !proc.aborted && !proc.activeCtx) {
        await adaptProcess(message, delivery);
      }
      if (!proc || proc.closing || proc.aborted) {
        // Awaited only when there is one: a cold spawn with the decision
        // already in pushes synchronously.
        if (proc) await drainClosingProcess();
        // The tool set is fixed per CLI process: let the relay_tool
        // decision settle first. The worker's first delivery can arrive
        // before its startup GET has answered (seen live: 180 ms after the
        // spawn). ready() never rejects and is bounded by the gate's timeout.
        if (!remoteRelayGate.isSettled?.()) await remoteRelayGate.ready();
        // Another delivery spawned while this one waited: join that process
        // like any delivery (between turns: adapt; mid-turn: steer below).
        if (proc && !proc.closing && !proc.aborted && !proc.activeCtx) await adaptProcess(message, delivery);
        // What it joined may be gone by now: that adapt can recycle the
        // process (a mode change), and a process can wind down under any of
        // these waits. Only a live one takes the push below.
        if (proc && (proc.closing || proc.aborted)) await drainClosingProcess();
        // A window respawn resumes the session the released process ran.
        const respawnResume = delivery.windowRespawn?.resume || '';
        if (!proc) spawnProcess(message, { resume: respawnResume });
        noteWindowRespawn();
        // A cold start is the one moment a turn can sit silent for many
        // seconds (transcript load + first request); say so instead of
        // showing bare dots. Posted once here — not in spawnProcess — so a
        // push-race respawn cannot duplicate the line.
        // In a DeepSeek chat the CLI is Claude Code talking to DeepSeek; the
        // line names the backend so the wait is not read as a Claude turn.
        const startingWhat = backend ? `Claude Code for ${backend.label || 'DeepSeek'}` : 'the Claude CLI';
        publisher.postActivity(message, (respawnResume || message.claudeNativeSessionId || claudeNativeSessionId)
          ? `Starting ${startingWhat} (cold start — resuming the session transcript)…`
          : `Starting ${startingWhat} (cold start)…`);
      }
      // Released for the window, then joined a process another delivery
      // spawned in the meantime.
      noteWindowRespawn();
      // A model that takes no image input gets every image by its path.
      const content = buildClaudeUserContent(message, {
        embedImages: modelBackend ? modelBackend.acceptsImages(resolvePerTurnModel(message)) : true,
      });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const procRef = proc;
        const ctx = createDeliveredContext(message);
        // A message pushed while a turn is already active is a steered
        // delivery. The CLI folds it into that running turn and answers
        // everything with ONE result on the turn it was already running —
        // it does NOT necessarily replay the steered text as a turn-opening
        // user message, so the absorbed-steering handoff in resolveContext
        // (which needs that replay) may never fire. Mark the entry so the
        // fold reaper can settle it as merged once the turn it joined ends,
        // instead of leaving its queue row stuck `processing` until the
        // 5-minute watchdog fails it with a bogus "resend" error.
        const steered = Boolean(procRef.activeCtx);
        // A steer carries a hidden note that it adds to the running request
        // rather than replacing it (shared/steer-note.mjs). expectedText stays
        // the user's own text: the replay signatures strip the note before
        // any comparison, so matching works whether or not the CLI echoes it.
        // Not into a continuation: there the running work is the CLI's own
        // follow-up to a background task, not a request of the user's.
        // Whatever is left starting with "/" — a "/x" delivered between turns,
        // on a first turn, or into a continuation — gets the slash-command
        // guard, or the CLI would run it as a command instead of handing the
        // model the text the user sent (shared/slash-command-guard.mjs). A
        // noted steer no longer starts with "/" and is pushed as noted. The
        // replay signatures strip the guard too, so expectedText stays the
        // user's own text here as well.
        // Nor into a message the relay wrote (an event, a scheduled prompt):
        // the note speaks as the user, that message must not (shared/relay-events.mjs).
        const pushedContent = withSlashCommandGuardContent(steered && procRef.activeCtx?.kind !== 'continuation' && !isRelayAutomatedDelivery(message)
          ? withSteerNoteContent(content)
          : content);
        // `stalledWithTurn`: pushed into a turn the quiet-turn watchdog is
        // ending (only against a relay that takes no hand-back).
        procRef.pendingDelivered.push({
          ctx, expectedText: contentText(content), pushedAt: Date.now(), steered, cliMessagesAtPush: procRef.cliMessages,
          ...(steered && procRef.activeCtx?.stalled ? { stalledWithTurn: true } : {}),
        });
        // Registered: from here a later init takes the delivered-row branch.
        settingsReinitsOwed = 0;
        settingsWindowOpen = false;
        try {
          procRef.turn.pushUserMessage(pushedContent);
        } catch (pushError) {
          // The stream ended under us (process wound down between the
          // liveness check and the push): retire this context and respawn.
          procRef.pendingDelivered = procRef.pendingDelivered.filter((entry) => entry.ctx !== ctx);
          dbg('push raced process teardown', pushError?.message || String(pushError));
          if (proc === procRef) proc = null;
          // Belt and braces: the stream was already ending, but make sure the
          // superseded CLI cannot linger next to its replacement.
          try { procRef.turn.close?.(); } catch {}
          spawnProcess(message, { resume: delivery.windowRespawn?.resume || '' });
          continue;
        }
        // Pushed: the pending entry now holds the gate on its own.
        endAdmission();
        // A genuinely new message reached the CLI (only possible against an
        // older relay): the next turn may be its, so the Stop guard must not
        // kill it.
        if (procRef.stopFollowUp) procRef.stopFollowUp = null;
        return await ctx.done;
      }
      throw new Error('claude session process closed while accepting the message');
    } catch (error) {
      endAdmission();
      settingsReinitsOwed = 0;
      settingsWindowOpen = false;
      const errorText = String(error?.message || error || 'unknown error');
      dbg('claude turn failed', message.id, errorText);
      await publisher.publishTurnException({ message, errorText, usageLimit: usageLimit.classifyException(error), error });
      return true;
    } finally {
      endAdmission();
    }
  }

  async function shutdown({ graceful = true } = {}) {
    const processRef = proc;
    if (!processRef) return;
    if (graceful && !hasLiveWork()) {
      gracefulShutdown('worker-shutdown');
      await Promise.race([
        processRef.consumer,
        new Promise((resolve) => setTimeout(resolve, 5_000)),
      ]);
    }
    try { processRef.turn.close?.(); } catch {}
    try { processRef.abortController.abort(); } catch {}
  }

  /** Stop one live background task (the panel's per-task Stop button). */
  async function stopBackgroundTask(taskId) {
    const normalized = String(taskId || '').trim();
    if (!normalized || !proc?.turn?.stopTask) return false;
    try {
      await proc.turn.stopTask(normalized);
      return true;
    } catch (error) {
      dbg('stopTask failed', normalized, error?.message || String(error));
      return false;
    }
  }

  /**
   * Targeted subagent stop: the relay's subagentRunId IS the spawning
   * tool_use id, and task_started/task_progress report the same id per task —
   * so a BACKGROUNDED subagent maps to a stoppable SDK task. In-turn
   * subagents have no task id and remain full-turn-Stop only.
   */
  async function stopBackgroundTaskByToolUseId(toolUseId) {
    const normalized = timelineRecorder.runIdFor(toolUseId);
    if (!normalized || !proc) return false;
    for (const [taskId, task] of proc.liveTasks.entries()) {
      if (String(task?.toolUseId || '').trim() === normalized) {
        return stopBackgroundTask(taskId);
      }
    }
    return false;
  }

  /** The ids of the live background tasks, for the heartbeat's digest. */
  function backgroundTaskIds() {
    return proc ? [...proc.liveTasks.keys()] : [];
  }

  /** The relay asked for the task set again (heartbeat answer). */
  function resyncBackgroundTasks() {
    return publishBackgroundTasks({ resync: true });
  }

  /** The relay answered a heartbeat: settle notices kept for it go out. */
  function flushKeptTaskSettles() {
    return keptTaskSettles.flush();
  }

  return {
    workerKind,
    handlePendingPayload,
    canAcceptSteering,
    isDeliveryHeld,
    steeringState,
    getActiveQueueMessageId,
    getActiveQueueMessageIds,
    getSettleFailed,
    acknowledgeSettleFailed,
    isTurnActive,
    stopBackgroundTask,
    stopBackgroundTaskByToolUseId,
    snapshotTaskOutput,
    backgroundTaskIds,
    resyncBackgroundTasks,
    flushKeptTaskSettles,
    // Settle notices still kept for the relay: the keepalive stays busy.
    keptTaskSettleCount: () => keptTaskSettles.size(),
    shutdown,
    // Test seams / observability.
    _getProcess: () => proc,
  };
}
