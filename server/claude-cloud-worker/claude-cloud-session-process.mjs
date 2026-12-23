import crypto from 'node:crypto';
import fs from 'node:fs';

import { createAskUserBridge } from '../../shared/ask-user-bridge.mjs';
import { createRelayQuestion } from '../../shared/question-wait.mjs';
import { DEFAULT_QUESTION_TIMEOUT_MS } from '../../shared/question-timeout.mjs';
import { readApprovalAnswer } from '../../shared/question-answer-rule.mjs';
import { EMPTY_TURN_COMPLETION_NOTE } from '../../shared/empty-turn-completion.mjs';
import { stripModelTierSuffix } from '../../shared/claude-cloud/repo-url.mjs';
import { resolveDeliveredAttribution, sameClaudeAttribution } from '../../shared/claude-attribution.mjs';
import { buildUsageLimitFailure, createUsageLimitTracker } from '../../shared/claude-usage-limit.mjs';
import { buildClaudeAttachmentContent } from '../claude-worker/claude-attachments.mjs';
import { classifyClaudeResultFailure } from '../claude-worker/claude-turn-failure.mjs';
import {
  attemptFields,
  createClaudeTurnPublisher,
  isStaleAttemptError,
} from '../claude-worker/claude-turn-publisher.mjs';
import { summarizeToolInput } from '../claude-worker/sdk-message-normalizer.mjs';
import { createFinishedTurnStore } from '../../shared/worker-runtime/finished-turns.mjs';
import { registerContinuationRow } from '../../shared/worker-runtime/continuation-registration.mjs';
import {
  cloudSessionTokenTotals,
  createClaudeCloudEventNormalizer,
  readCloudResult,
  readCloudSessionUsage,
  toCloudSequence,
} from './claude-cloud-event-normalizer.mjs';

const PERMISSION_ALLOW = 'Allow';
const PERMISSION_DENY = 'Deny';
const QUESTION_UNANSWERED_MESSAGE = 'The user did not answer. Continue without this, or end the turn and say what you need.';
const PERMISSION_DENIED_MESSAGE = 'The user denied this tool use.';
const PERMISSION_UNREADABLE_MESSAGE = 'The permission card was answered with neither Allow nor Deny, so the tool use is not allowed.';
// A catch-up after a worker restart reads the events of one unfinished turn;
// the cap only stops a cursor that never advances.
const MAX_CATCH_UP_PAGES = 200;
const ATTRIBUTION_NOT_APPLIED_NOTE = 'Cloud: the commit attribution setting could not be applied; '
  + 'commits of this turn may carry Claude Code\'s own attribution lines.';

// Failures of the event stream that reconnecting cannot cure.
const FATAL_STREAM_CODES = new Set([
  'login_missing',
  'login_expired',
  'not_found',
  'bad_request',
  'github_not_connected',
  'repo_access_denied',
  'environment_missing',
]);

// What the user can do about a failure the cloud client names. `message` says
// what happened, `guidance` what to do; the relay prints both.
const KNOWN_ERROR_REPLIES = Object.freeze({
  login_missing: {
    message: 'Claude Cloud needs the Claude login of this relay host, and there is none.',
    guidance: 'Log in on Settings → Providers → Claude, then send the message again.',
  },
  login_expired: {
    message: 'The Claude login of this relay host has expired.',
    guidance: 'Log in again on Settings → Providers → Claude, then send the message again.',
  },
  github_not_connected: {
    message: 'GitHub is not connected to the Claude account of this relay host.',
    guidance: 'Connect it at https://claude.ai/connect-github, then send the message again.',
  },
  repo_access_denied: {
    message: 'The Claude GitHub app has no access to this repository.',
    guidance: 'Add the repository to the Claude GitHub app\'s repository access '
      + '(GitHub → Settings → Applications → Claude → Configure), then send the message again.',
  },
  environment_missing: {
    message: 'The cloud environment of this conversation is missing.',
    guidance: 'Choose an environment on Settings → Providers → Claude Cloud, then send the message again.',
  },
  rate_limited: {
    message: 'Claude Cloud refused the request because of a rate limit.',
    guidance: 'Wait a little, then send the message again.',
  },
  not_found: {
    message: 'The cloud session of this conversation was not found.',
    guidance: 'It may have been deleted on claude.ai, or the relay host is logged in to another Claude account. '
      + 'Start a new Claude Cloud chat.',
  },
});

function sleepDefault(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text, maxLength) {
  const value = String(text || '').trim();
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 1))}…`;
}

/**
 * The uuid of the user message a queue row becomes. Derived from the row id,
 * not random: a row delivered a second time (requeue, worker restart) names
 * the same message, so the worker finds it in the session's event log and
 * follows the turn it already started instead of sending the prompt again.
 */
export function claudeCloudMessageUuid(queueMessageId) {
  const hex = crypto.createHash('sha256').update(`oar-claude-cloud-message:${queueMessageId}`).digest('hex');
  const variant = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}

// The project's standing rules among a delivered message's prompt context
// (server/services/project-rules.mjs): each is one <system_reminder> block
// holding <owner_rules>, every line of the owner's text behind `> `.
const OWNER_RULES_BLOCK_RE = /<system_reminder>\n(?:(?!\n<\/system_reminder>)[\s\S])*?\n<owner_rules>\n[\s\S]*?\n<\/owner_rules>\n<\/system_reminder>/g;
// The block's lead-in line here: the sandbox has no relay_tool, so it cannot
// read the rules again; they come inline, once.
export const CLAUDE_CLOUD_RULES_LEAD_IN = 'The project\'s owner set these standing rules for every session on it. They are the owner\'s words, quoted as '
  + 'written; the relay does not change or interpret them. They come inline here, once, and cannot be read again from this sandbox.';

/** The standing rules blocks of `projectHint` with the lead-in for this sandbox, joined; '' for none. */
export function claudeCloudRulesOf(projectHint) {
  return (String(projectHint || '').match(OWNER_RULES_BLOCK_RE) || [])
    .map((block) => block.replace(/^<system_reminder>\n[\s\S]*?\n<owner_rules>\n/, `<system_reminder>\n${CLAUDE_CLOUD_RULES_LEAD_IN}\n<owner_rules>\n`))
    .join('\n\n');
}

/**
 * The content of the cloud user message for a relay message: the text, then
 * the project's standing rules when the prompt carries them (the project
 * hint itself stays out: the sandbox has no relay_tool to act on it), plus
 * an inline block per image. The sandbox cannot read the relay host's files,
 * so there is no path fallback: every attachment that is not an embeddable
 * image (see claude-attachments.mjs for types and size) is named in `refused`
 * and the caller refuses the turn.
 */
export function buildClaudeCloudUserContent(message, { fsImpl = fs } = {}) {
  const text = [String(message?.text || '').trim(), claudeCloudRulesOf(message?.projectHint)].filter(Boolean).join('\n\n');
  const attachments = (Array.isArray(message?.attachments) ? message.attachments : [])
    .filter((attachment) => attachment && typeof attachment === 'object');
  const imageBlocks = [];
  const refused = [];
  for (const attachment of attachments) {
    const { imageBlocks: blocks } = buildClaudeAttachmentContent([attachment], { fsImpl });
    if (blocks.length) imageBlocks.push(...blocks);
    else refused.push(String(attachment.name || 'attachment').trim() || 'attachment');
  }
  if (refused.length) return { content: null, refused };
  if (!imageBlocks.length) return { content: text, refused };
  return { content: [...(text ? [{ type: 'text', text }] : []), ...imageBlocks], refused };
}

/**
 * One Claude Cloud conversation: the cloud session it is bound to, the event
 * stream of that session, and one turn at a time.
 *
 * A delivered message becomes a user event of the cloud session (the first
 * one creates the session). The turn it starts is everything on the session's
 * event stream after that event, up to the first `result`; events are
 * numbered, the stream can be reopened after any number, and the number of
 * the last finished turn is stored on the relay so a restarted worker can
 * find its place again.
 *
 * `cloud` is the client of shared/claude-cloud/api-client.mjs (the worker
 * never sees the token it holds), `api` the relay api client.
 */
export function createClaudeCloudSessionRunner({
  api,
  cloud,
  sdkSessionId = '',
  defaultModel = '',
  controlPoller = null,
  dbg = () => {},
  now = Date.now,
  sleep = sleepDefault,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  fsImpl = fs,
  questionTimeoutMs = DEFAULT_QUESTION_TIMEOUT_MS,
  askUserBridgeOptions = {},
  reconnectMinMs = 1_000,
  reconnectMaxMs = 15_000,
  reconnectGiveUpMs = 5 * 60_000,
  // The event stream is kept open while the process lives (0 = never
  // closed for idleness): the session may take a turn of its own at any
  // time, and the chat should show it. A value closes it after that long
  // without a turn; the next delivery reopens it.
  idleCloseMs = 0,
  interruptGraceMs = 30_000,
  sessionReadTimeoutMs = 10_000,
  // No byte for this long, keepalives included, and the stream is taken for
  // dead and reopened.
  streamIdleTimeoutMs = 120_000,
  // How often a turn the session starts by itself (see followStrayTurn) is
  // registered again when the relay does not answer.
  continuationRetryDelayMs = 1_000,
  // While the relay cannot be reached or answers 5xx, that registration goes
  // on for this long, the pause doubling up to its cap; a relay that answers
  // without a row gets three tries.
  continuationOutageWindowMs = 30 * 60_000,
  continuationOutageMaxDelayMs = 60_000,
  // The turns this worker finished, kept until the relay has their result
  // (shared/worker-runtime/finished-turns.mjs).
  finishedTurns: finishedTurnsOption = null,
  // Reports a delivered turn's start and first tool call to the relay
  // (shared/worker-runtime/turn-started.mjs); the publisher builds one when absent.
  turnStartReporter = null,
  // How long a turn stays open for background work of the cloud agent (a
  // subagent, a long command) after the agent ended its own turn; the relay's
  // background-task timeout replaces it when a delivery carries one.
  backgroundHoldMs = 60 * 60_000,
  // Background work is over and nothing has moved for this long: ask the
  // session whether the agent is still going to say something.
  backgroundQuietMs = 45_000,
  // Between turns, while the cloud may still be working on something no
  // relay turn owns (its last known status was not idle, or a turn ended here
  // without its `result`), the session is read again this often: the relay
  // waits on that answer before it replaces this worker (releaseHold).
  statusRecheckMs = 20_000,
  // A session that stays not idle this long is no longer read (one warning
  // line); the next delivery starts the reads again. The hold stays: the
  // relay does not replace a worker whose session it last saw working.
  statusRecheckGiveUpMs = 2 * 60 * 60_000,
  // How often the stored binding is asked for again at start when the relay
  // does not answer (attachOnStart); three tries in all.
  bindingRetryMs = 5_000,
} = {}) {
  const finishedTurns = finishedTurnsOption || createFinishedTurnStore({ api, dbg });
  const publisher = createClaudeTurnPublisher({ api, dbg, finishedTurns, turnStartReporter });
  // The account's usage limit as the sandbox's Claude Code reports it: the
  // same events as a local session's, so the same tracker decides when a
  // failed turn was refused at the limit (the relay then pauses the
  // conversation until the reset instead of failing the turn).
  const usageLimit = createUsageLimitTracker({ now });
  const askUserBridge = createAskUserBridge({
    api,
    getActiveMessage: () => turn?.message || null,
    sdkSessionId,
    sleep,
    questionTimeoutMs,
    questionRationale: 'Claude Cloud requested clarification to continue this turn.',
    dbg,
    ...askUserBridgeOptions,
  });

  // The cloud session this conversation is bound to:
  // - `lastSeq`: the last event handled; older ones are replays and skipped.
  // - `cursorSeq`: the `result` of the last finished turn, which is what the
  //   relay stores. Never a point inside a turn: a restarted worker reads on
  //   from it to find the message it already sent.
  // - `attached`: this process has read the session's log up to `lastSeq`.
  // - `sent`: user messages posted whose turn has not ended (uuid → sequence).
  // - `unfinishedTurns`: turns that ended here without their `result` and may
  //   still run in the cloud.
  // - `attribution`: the commit attribution this process handed to the
  //   sandbox (null: Claude Code's own); undefined while it does not know
  //   what the sandbox has, as after a worker restart.
  // - `attributionRequestId`: the request whose answer is still to come.
  // - `model`: the model this process last gave the sandbox (the create's,
  //   or a later set_model); undefined while it does not know.
  // - `workerStatus`: the session's `worker_status` at the last read of it
  //   ('idle' when the cloud has nothing running), null while unknown.
  let session = null;
  let turn = null;
  let stream = null;
  let idleTimer = null;
  let statusTimer = null;
  // A read of the session between turns that may attach it (syncSession):
  // a delivery waits for it, so the two never read the log at once.
  let pendingSync = null;
  // When the current run of status rechecks began (null: none runs), and
  // whether it was given up (statusRecheckGiveUpMs).
  let recheckSince = null;
  let recheckGivenUp = false;
  // A turn the session started by itself is being registered with the relay.
  let openingStrayTurn = false;
  let disposed = false;
  // Events are handled one at a time and in order; posting a user message
  // takes a place in the same line, so no event of the turn it starts is
  // looked at before the turn's start is known.
  let chain = Promise.resolve();

  function enqueue(task) {
    const run = chain.then(task);
    chain = run.catch((error) => dbg('cloud event handling failed', error?.message || String(error)));
    return run;
  }

  function withTimeout(promise, ms) {
    let timer = null;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeoutImpl(() => reject(new Error(`no answer within ${ms} ms`)), ms);
        timer?.unref?.();
      }),
    ]).finally(() => clearTimeoutImpl(timer));
  }

  function newSession(id, { url = null, cursor = 0, attached = false } = {}) {
    return {
      id,
      url,
      lastSeq: cursor,
      cursorSeq: cursor,
      attached,
      sent: new Map(),
      unfinishedTurns: 0,
      attribution: undefined,
      attributionRequestId: null,
      model: undefined,
      workerStatus: null,
    };
  }

  function resolveModel(message) {
    const requested = String(message?.model || '').trim();
    const perTurn = requested && requested.toLowerCase() !== 'auto' ? requested : '';
    // The delivered message names the conversation's current model; the launch
    // model is what it was when the worker started. A change after the first
    // message is applied before the next one (applyModel).
    return stripModelTierSuffix(String(message?.providerModel || '').trim() || perTurn || defaultModel);
  }

  function getActiveQueueMessageId() {
    return turn ? String(turn.message?.id || '') : '';
  }

  // Crash-guard shape: the attempt id fences the dying worker's requeue.
  function getActiveQueueAttempt() {
    if (!turn?.message?.id) return null;
    return { id: String(turn.message.id), attemptId: turn.message.attemptId || null, ...publisher.turnStarts.requeueFields(turn.message) };
  }

  function isTurnActive() {
    return Boolean(turn);
  }

  /**
   * Why the relay may not stop this worker and launch a fresh one now, or ''
   * when it may (the hold names of the relay's STEERING_RELEASE_HOLDS):
   * - 'turn': a turn runs here, delivered or one the session started itself
   *   (from the moment the relay is asked for its row).
   * - 'background': no turn runs here, but the cloud may still be working on
   *   one: a turn that ended here without its `result` (a Stop the cloud did
   *   not confirm, the background-hold ceiling, a turn the relay would not
   *   register), or a session whose last known status is not idle. A worker
   *   replaced then would lose what that work still writes: the count lives
   *   only in this process, and a fresh one reads on from the stored cursor
   *   as if nothing were running.
   * A session this process has not read yet holds nothing.
   */
  function releaseHold() {
    if (turn || openingStrayTurn) return 'turn';
    if (!session) return '';
    if (session.unfinishedTurns > 0) return 'background';
    if (session.workerStatus && session.workerStatus !== 'idle') return 'background';
    return '';
  }

  /** Remember what a read of the session said about the cloud's work. */
  function noteSessionRead(workerStatus) {
    if (session) session.workerStatus = workerStatus || null;
  }

  // ---------------------------------------------------------------------------
  // Relay-facing publishing

  /**
   * Tell the relay which cloud session the conversation is bound to and how
   * far it got. Advisory for the turn: a failed report costs the stored
   * binding (this process keeps its own), never the reply.
   */
  async function reportSession(message, extra = {}) {
    if (!session?.id) return;
    await api('POST', '/api/claude-cloud-session', {
      conversationId: message.conversationId,
      cloudSessionId: session.id,
      ...(session.url ? { sessionUrl: session.url } : {}),
      lastSequence: String(session.cursorSeq),
      ...extra,
    }).catch((error) => dbg('cloud session report failed', error?.message || String(error)));
  }

  function buildTerminalError(message, { code, text, guidance = null, detail = null }) {
    return {
      kind: 'claude-cloud-turn-failed',
      code,
      stableCode: `claude-cloud.${code}`,
      message: text,
      ...(guidance ? { guidance } : {}),
      ...(detail ? { detail } : {}),
      failedAt: new Date(now()).toISOString(),
      queueMessageId: String(message?.id || '') || null,
    };
  }

  async function requeue(message) {
    await api('POST', '/api/requeue', { messageId: message.id, ...attemptFields(message), ...publisher.turnStarts.requeueFields(message) }).catch((error) => {
      if (isStaleAttemptError(error)) dbg('requeue refused as stale_attempt', message.id);
    });
  }

  async function refuseAttachments(message, refused) {
    const names = refused.map((name) => `"${name}"`).join(', ');
    const text = `Claude Cloud takes images only, sent inline (JPEG, PNG, GIF or WebP, up to 5 MB each). Not sent: ${names}.`;
    await publisher.publishResponse(message, {
      text: `System note: ${text} The message was not sent to the cloud session.`,
      model: null,
      terminalError: buildTerminalError(message, {
        code: 'attachment-unsupported',
        text,
        guidance: 'Remove the attachment, or put what the agent needs into the repository or the message, then send it again.',
      }),
    });
  }

  // ---------------------------------------------------------------------------
  // The turn

  function openTurn(message) {
    let resolve = null;
    const done = new Promise((resolvePromise) => { resolve = resolvePromise; });
    return {
      message,
      uuid: claudeCloudMessageUuid(message.id),
      model: resolveModel(message),
      // What the commits of this turn should say (shared/claude-attribution.mjs):
      // the settings object, null for Claude Code's own lines, undefined when
      // the delivery did not say.
      attribution: undefined,
      // The sequence number the turn starts after (create: 0, send: the
      // number of the user event); null until the message is in the session.
      startSeq: null,
      // A turn the session started by itself (openStrayTurn): nothing was
      // delivered for it, and it is published under a continuation row.
      stray: false,
      sent: false,
      settled: false,
      interrupted: false,
      interruptSent: false,
      graceTimer: null,
      // Background work the cloud agent left running (see holdForBackground).
      backgroundTasks: 0,
      interim: null,
      // The sandbox's line about the usage limit, when a turn is refused at it.
      usageLimitLine: '',
      holdMs: backgroundHoldMs,
      holdTimer: null,
      quietTimer: null,
      controlState: null,
      normalizer: createClaudeCloudEventNormalizer(),
      // The Claude worker's publisher reads and writes this.
      state: {
        responseModel: '',
        lastStreamedText: '',
        result: null,
        modelUsage: null,
        resultTexts: [],
        contextUsage: null,
        planUsage: null,
      },
      permissions: new Map(), // request id -> { controller, silent, responded }
      done,
      resolve,
    };
  }

  /**
   * End the wait of a turn: `result` (the cloud finished it), `stopped` (Stop
   * before anything was sent), `stop-unconfirmed` (Stop, and no `result`
   * within the grace period), `gave-up` (the event stream stayed away) or
   * `error`.
   */
  function settleTurn(t, outcome) {
    if (t.settled) return;
    t.settled = true;
    if (t.graceTimer) clearTimeoutImpl(t.graceTimer);
    t.graceTimer = null;
    clearBackgroundTimers(t);
    // The cloud cannot be told to forget a turn: one that ends here without
    // its `result` may still write, and its `result` still comes. A turn
    // given up for a lost stream is not one of them — it is delivered again
    // and followed from where it started.
    if (outcome.kind !== 'result' && outcome.kind !== 'gave-up' && t.sent && session) {
      session.unfinishedTurns += 1;
    }
    t.resolve(outcome);
  }

  function clearBackgroundTimers(t) {
    if (t.holdTimer) clearTimeoutImpl(t.holdTimer);
    if (t.quietTimer) clearTimeoutImpl(t.quietTimer);
    t.holdTimer = null;
    t.quietTimer = null;
  }

  /**
   * The cloud agent ended its turn while work it started in the background
   * (a subagent, a long command) still runs. When that work finishes the agent
   * takes another turn of its own, with a `result` of its own, and that turn
   * carries the real answer. The relay turn therefore stays open: ending it on
   * the first `result` would publish "still working on it" as the reply and
   * lose everything the agent says afterwards, because nothing listens between
   * relay turns.
   */
  async function holdForBackground(t, result) {
    const first = !t.interim;
    t.interim = { result };
    if (!t.holdTimer) {
      t.holdTimer = setTimeoutImpl(() => {
        t.holdTimer = null;
        enqueue(() => endBackgroundHold(t, 'ceiling')).catch(() => {});
      }, t.holdMs);
      t.holdTimer?.unref?.();
    }
    if (first) {
      const count = t.backgroundTasks;
      await publisher.postActivity(
        t.message,
        `Cloud: the agent paused while ${count} background task${count === 1 ? '' : 's'} `
          + `${count === 1 ? 'is' : 'are'} still running; waiting for the result.`,
      );
    }
  }

  /**
   * The background work is over. Normally the agent now takes its closing
   * turn; a background command that simply ends may leave it silent. Nothing
   * new for a while and an idle session mean the interim reply was the last
   * word.
   */
  function scheduleQuietCheck(t) {
    if (t.quietTimer) clearTimeoutImpl(t.quietTimer);
    const seenAt = session?.lastSeq ?? 0;
    t.quietTimer = setTimeoutImpl(() => {
      t.quietTimer = null;
      enqueue(async () => {
        if (t.settled || !t.interim || t.backgroundTasks > 0 || !session) return;
        if (session.lastSeq !== seenAt) {
          scheduleQuietCheck(t);
          return;
        }
        let workerStatus = '';
        try {
          ({ workerStatus } = readCloudSessionUsage(await withTimeout(cloud.getSession(session.id), sessionReadTimeoutMs)));
          noteSessionRead(workerStatus);
        } catch (error) {
          dbg('cloud session read failed', error?.message || String(error));
        }
        if (t.settled) return;
        if (workerStatus === 'idle' && session.lastSeq === seenAt) await endBackgroundHold(t, 'quiet');
        else scheduleQuietCheck(t);
      }).catch(() => {});
    }, backgroundQuietMs);
    t.quietTimer?.unref?.();
  }

  /** End a held turn on the reply the agent gave before it paused. */
  async function endBackgroundHold(t, reason) {
    if (t.settled || !t.interim || !session) return;
    if (reason === 'ceiling') {
      // The background work still runs and its closing turn is still to come:
      // that `result` belongs to this turn, not to the next message.
      session.unfinishedTurns += 1;
      await publisher.postActivity(
        t.message,
        `Cloud: background work is still running after ${Math.round(t.holdMs / 60_000)} min. The turn ends here; `
          + `send a message to see how it went${session.url ? ` (${session.url})` : ''}.`,
      );
    }
    t.state.result = t.interim.result;
    t.state.modelUsage = t.interim.result.modelUsage;
    session.cursorSeq = Math.max(session.cursorSeq, session.lastSeq);
    settleTurn(t, { kind: 'result' });
  }

  function inTurn(t, sequence) {
    return Boolean(t) && t.startSeq !== null && (sequence === null || sequence > t.startSeq);
  }

  /**
   * Whether an event opens a turn nobody here asked for: a user message from
   * another client (claude.ai), or the agent speaking (a closing turn after
   * background work). Tool results, keepalive-ish system events and the
   * clients' own control traffic do not.
   */
  function startsStrayTurn(event, payload, type) {
    if (type === 'user') {
      const content = payload?.message?.content;
      const blocks = Array.isArray(content) ? content : [];
      return typeof content === 'string' || blocks.some((block) => block?.type === 'text');
    }
    if (type === 'assistant') return true;
    if (type === 'system') return ['init', 'background_tasks_changed'].includes(String(payload?.subtype || ''));
    return false;
  }

  /**
   * Register a turn the session started by itself with the relay (a
   * continuation row, like the local workers') and follow it from this
   * event on. Null when the relay gives no row: the turn is then skipped
   * until its `result`, which the next delivery's bookkeeping accounts for.
   */
  async function openStrayTurn(sequence, payload, type) {
    const { response, outcome } = await registerContinuationRow({
      api,
      body: {
        conversationId: sdkSessionId,
        sdkSessionId,
        relayMode: 'agent',
        trigger: type === 'user' ? 'cloud_client_message' : 'cloud_turn',
      },
      retryDelayMs: continuationRetryDelayMs,
      outageWindowMs: continuationOutageWindowMs,
      outageMaxDelayMs: continuationOutageMaxDelayMs,
      pauseAfterLastRefusal: true,
      onFailure: (error) => dbg('stray turn registration failed', error?.message || String(error)),
      now,
      sleep,
    });
    if (outcome !== 'registered') {
      dbg('stray cloud turn not registered; skipping it until its result');
      session.unfinishedTurns += 1;
      // No turn here will end the wait on its `result`; the session's
      // status will.
      scheduleStatusRecheck();
      return null;
    }
    const message = {
      id: String(response.messageId),
      attemptId: response.attemptId ? String(response.attemptId) : null,
      conversationId: sdkSessionId,
      relayMode: 'agent',
      kind: 'continuation',
      text: '',
    };
    const t = openTurn(message);
    t.stray = true;
    t.startSeq = sequence - 1;
    t.sent = true;
    turn = t;
    clearIdleClose();
    t.controlState = controlPoller?.start?.({ queueMessageId: message.id, onAbortTurn: () => abortTurn(t) });
    if (type === 'user') {
      const content = payload?.message?.content;
      const text = typeof content === 'string'
        ? content
        : (Array.isArray(content) ? content : []).filter((block) => block?.type === 'text').map((block) => String(block.text || '')).join('');
      await publisher.postActivity(message, `Cloud: message sent on claude.ai: ${truncate(text, 400)}`);
    } else {
      await publisher.postActivity(message, 'Cloud: the agent continued on its own.');
    }
    // Runs beside the event line: the turn ends on its `result` like any other.
    (async () => {
      try {
        await finishTurn(t, await t.done);
      } catch (error) {
        settleTurn(t, { kind: 'error', error });
        await failTurn(t, error).catch(() => {});
      } finally {
        endTurn(t);
        if (turn === t) turn = null;
        scheduleIdleClose();
        scheduleStatusRecheck();
      }
    })();
    return t;
  }

  async function handleEvent(event, sequence, { answered = null } = {}) {
    if (!session) return;
    if (sequence !== null) {
      // The stream replays from the start when opened without a position,
      // and a reconnect may repeat what was already seen.
      if (sequence <= session.lastSeq) return;
      session.lastSeq = sequence;
    }
    const payload = event?.payload && typeof event.payload === 'object' ? event.payload : {};
    const type = String(payload.type || event?.event_type || '');
    let t = turn && !turn.settled ? turn : null;

    // No turn of ours, and the session is working: a turn the session
    // started by itself (the agent's closing turn after its background work
    // outlived the hold, or a message sent on claude.ai). It is followed as a
    // continuation of its own, so the chat shows it.
    if (!t && session.attached && sequence !== null && session.unfinishedTurns === 0
      && sequence > session.cursorSeq && startsStrayTurn(event, payload, type)) {
      // The relay is asked for a row first: the turn runs already, and the
      // release holds meanwhile as it will once the row is there.
      openingStrayTurn = true;
      try {
        t = await openStrayTurn(sequence, payload, type);
      } finally {
        openingStrayTurn = false;
      }
      if (!t) return;
    }

    if (type === 'control_response' && session.attributionRequestId
      && String(payload.response?.request_id || '') === session.attributionRequestId) {
      session.attributionRequestId = null;
      if (String(payload.response?.subtype || '') !== 'success') {
        // Not taken: the next message tries again.
        session.attribution = undefined;
        dbg('cloud attribution refused by the sandbox', String(payload.response?.error || ''));
        if (t) await publisher.postActivity(t.message, ATTRIBUTION_NOT_APPLIED_NOTE);
      }
      return;
    }

    if (type === 'user' && t && t.startSeq === null && sequence !== null
      && (String(payload.uuid || '') === t.uuid || String(event?.event_id || '') === t.uuid)) {
      // The delivered message is in the session already (this row was
      // delivered before): its turn starts here.
      t.startSeq = sequence;
      return;
    }

    if (inTurn(t, sequence) && session.unfinishedTurns === 0) {
      const report = usageLimit.observe(payload);
      if (report) publisher.publishUsageLimitReport({ conversationId: t.message.conversationId, sdkSessionId, report });
      // The sandbox's own line about the limit arrives as an assistant
      // message (the result carries no text): kept apart, so the relay's
      // note does not repeat it under what the turn had written.
      if (type === 'assistant' && String(payload.error || '') === 'rate_limit') {
        t.usageLimitLine = (Array.isArray(payload.message?.content) ? payload.message.content : [])
          .filter((block) => block?.type === 'text').map((block) => String(block.text || '')).join('').trim();
      }
    }

    if (type === 'result') {
      // One `result` per user message, in the order the messages were sent:
      // the first ones belong to turns that ended here without theirs.
      if (session.unfinishedTurns > 0) {
        session.unfinishedTurns -= 1;
        return;
      }
      if (!inTurn(t, sequence)) return;
      const result = readCloudResult(payload);
      result.usageLimit = usageLimit.classifyResult(payload);
      if (t.backgroundTasks > 0 && !t.interrupted && !result.isError && !result.interrupted) {
        await holdForBackground(t, result);
        return;
      }
      t.state.result = result;
      t.state.modelUsage = result.modelUsage;
      session.cursorSeq = Math.max(session.cursorSeq, sequence ?? session.lastSeq);
      settleTurn(t, { kind: 'result' });
      return;
    }

    if (type === 'system' && String(payload.subtype || '') === 'background_tasks_changed'
      && inTurn(t, sequence) && session.unfinishedTurns === 0) {
      t.backgroundTasks = Array.isArray(payload.tasks) ? payload.tasks.length : 0;
      if (t.interim) {
        if (t.backgroundTasks === 0) scheduleQuietCheck(t);
        else if (t.quietTimer) {
          clearTimeoutImpl(t.quietTimer);
          t.quietTimer = null;
        }
      }
    }

    // What an unfinished earlier turn still writes is not this turn's output.
    if (!inTurn(t, sequence) || session.unfinishedTurns > 0) return;
    for (const action of t.normalizer.normalize(event, { sequence })) {
      await dispatchAction(t, action, { answered });
    }
  }

  async function dispatchAction(t, action, { answered = null } = {}) {
    const { channel, payload } = action;
    // A turn the session started by itself (a continuation row) reports nothing.
    if (t.message.kind !== 'continuation') publisher.noteTurnAction(t.message, action);
    if (channel === 'push') {
      await reportSession(t.message, { pushedBranch: payload.branch });
      return;
    }
    if (channel === 'permission') {
      // Read back from the log after a restart: a request answered further
      // down must not open a card.
      if (!answered?.has(payload.requestId)) startPermissionRequest(t, payload);
      return;
    }
    if (channel === 'permission_settled') {
      const entry = t.permissions.get(payload.requestId);
      if (entry && !entry.responded) {
        // Answered from another client (claude.ai): the card here is moot.
        entry.silent = true;
        entry.controller.abort();
      }
      return;
    }
    await publisher.dispatchAction(t.message, action, t.state);
  }

  // ---------------------------------------------------------------------------
  // Questions and permission prompts

  async function askPermission(t, request, signal) {
    const message = t.message;
    const display = String(request.displayName || request.toolName || 'a tool').trim();
    const summary = truncate(summarizeToolInput(request.toolName, request.input), 400);
    const questionId = await createRelayQuestion({
      api,
      sleep,
      signal,
      dbg,
      payload: {
        queueId: message.id,
        messageId: message.id,
        conversationId: message.conversationId,
        mode: message.relayMode || 'agent',
        prompt: [`Claude Cloud asks for permission to use ${display}.`, summary].filter(Boolean).join('\n\n'),
        choices: [PERMISSION_ALLOW, PERMISSION_DENY],
        allowFreeform: false,
        sdk_session_id: sdkSessionId || undefined,
        attemptId: message.attemptId || undefined,
        timeout_ms: questionTimeoutMs,
        context: {
          source: 'ClaudeCloudPermission',
          rationale: 'The cloud agent needs your approval to continue this turn.',
          queueMessageId: message.id || null,
          conversationId: message.conversationId || null,
          relayMode: message.relayMode || 'agent',
        },
      },
    });
    const result = await askUserBridge.waitForRelayQuestionAnswer(questionId, { signal });
    if (result.timedOut || signal.aborted) return { behavior: 'deny', message: QUESTION_UNANSWERED_MESSAGE };
    const decision = readApprovalAnswer(result.answer, { approve: PERMISSION_ALLOW, deny: PERMISSION_DENY });
    if (decision === 'approve') return { behavior: 'allow', updatedInput: request.input };
    if (decision === 'deny') return { behavior: 'deny', message: PERMISSION_DENIED_MESSAGE };
    // The relay takes only the choices on this card; anything else is no
    // decision of the user's, and the agent is told so.
    return { behavior: 'deny', message: PERMISSION_UNREADABLE_MESSAGE };
  }

  async function askUser(t, request, signal) {
    if (request.toolName !== 'AskUserQuestion') return askPermission(t, request, signal);
    // Same cards as the Claude worker's: one per question, options as
    // buttons (checkmarks for multiSelect, whose labels the card joins with
    // ", "), answers keyed by the question text.
    const { answers, timedOut } = await askUserBridge.handleAskUserQuestion(request.input, { signal });
    if (timedOut || signal.aborted) return { behavior: 'deny', message: QUESTION_UNANSWERED_MESSAGE };
    return { behavior: 'allow', updatedInput: { ...request.input, answers } };
  }

  /**
   * The agent waits for the user. Runs beside the event line, not in it: a
   * card may stay open for hours, and the `result` of a turn stopped
   * meanwhile has to get through.
   */
  function startPermissionRequest(t, request) {
    const requestId = String(request.requestId || '').trim();
    if (!requestId || t.permissions.has(requestId)) return;
    const entry = { controller: new AbortController(), silent: false, responded: false };
    t.permissions.set(requestId, entry);
    (async () => {
      let response = null;
      try {
        response = await askUser(t, request, entry.controller.signal);
      } catch (error) {
        dbg('cloud question bridge failed', request.toolName, error?.message || String(error));
        response = {
          behavior: 'deny',
          message: `Relay bridge failed for ${request.toolName || 'the request'}: ${error?.message || error}`,
        };
      }
      if (entry.silent) return;
      entry.responded = true;
      await cloud.sendControlResponse(session.id, { requestId, response });
    })()
      .catch((error) => dbg('cloud control response failed', error?.message || String(error)))
      .finally(() => {
        if (t.permissions.get(requestId) === entry) t.permissions.delete(requestId);
      });
  }

  // ---------------------------------------------------------------------------
  // Stop

  async function sendInterruptOnce(t) {
    if (t.interruptSent || t.settled || !t.sent || !session) return;
    t.interruptSent = true;
    try {
      await cloud.sendInterrupt(session.id);
    } catch (error) {
      dbg('cloud interrupt failed', error?.message || String(error));
    }
    if (t.settled) return;
    // The interrupted turn ends with its own `result`, normally at once. The
    // sandbox cannot be stopped from here, so without one the turn ends
    // locally and says so.
    t.graceTimer = setTimeoutImpl(() => settleTurn(t, { kind: 'stop-unconfirmed' }), interruptGraceMs);
    t.graceTimer?.unref?.();
  }

  async function abortTurn(t) {
    if (t.settled) return;
    t.interrupted = true;
    // Open cards end as unanswered, which the agent is told as a denial.
    for (const entry of t.permissions.values()) entry.controller.abort();
    // Before the message is in the session there is nothing to interrupt
    // yet; startCloudTurn looks at the flag.
    await sendInterruptOnce(t);
  }

  // ---------------------------------------------------------------------------
  // Event stream

  async function handleFrame(frame) {
    // session_update, delivery_update and ephemeral_event frames carry
    // nothing a turn needs.
    if (String(frame?.kind || '') !== 'client_event') return;
    const event = frame.data && typeof frame.data === 'object' ? frame.data : null;
    if (!event) return;
    await handleEvent(event, toCloudSequence(frame.id) ?? toCloudSequence(event.sequence_num));
  }

  /**
   * Follow the session's events for as long as a turn waits on them. The
   * client does not reconnect by itself: it throws when the stream cannot be
   * opened and resolves when an open one ends, whatever the reason. Mid-turn
   * either is a drop, and the stream is reopened after the last event
   * handled, with a growing pause, until it has stayed away for
   * `reconnectGiveUpMs`. Between turns a stream that ends is left closed; the
   * next delivery opens it again.
   */
  async function followStream(entry) {
    const { signal } = entry.controller;
    let delay = reconnectMinMs;
    let downSince = null;
    try {
      while (!signal.aborted) {
        let failure = null;
        let ended = null;
        try {
          ended = await cloud.openEventStream(session.id, {
            lastEventId: session.lastSeq > 0 ? String(session.lastSeq) : null,
            signal,
            idleTimeoutMs: streamIdleTimeoutMs,
            onOpen: () => { downSince = null; },
            // Not awaited by the client: the frame takes its place in the
            // line and the stream is read on.
            onEvent: (frame) => {
              if (signal.aborted) return;
              downSince = null;
              delay = reconnectMinMs;
              enqueue(() => handleFrame(frame)).catch(() => {});
            },
          });
        } catch (error) {
          failure = error;
        }
        // What the stream delivered is handled before the turn is looked at.
        await chain;
        if (signal.aborted) return;
        const t = turn;
        const code = String(failure?.code || '').trim();
        if (failure && FATAL_STREAM_CODES.has(code)) {
          if (t && !t.settled) settleTurn(t, { kind: 'error', error: failure });
          return;
        }
        // Between turns the stream is kept too: the session may take a turn
        // of its own (followStream is left alone by the idle close until the
        // session has been quiet for idleCloseMs).
        if (!t || t.settled) {
          if (downSince === null) downSince = now();
          else if (now() - downSince >= reconnectGiveUpMs) return;
          await sleep(delay);
          delay = Math.min(delay * 2, reconnectMaxMs);
          continue;
        }
        if (downSince === null) {
          downSince = now();
        } else if (now() - downSince >= reconnectGiveUpMs) {
          settleTurn(t, { kind: 'gave-up' });
          return;
        }
        dbg(
          'cloud event stream dropped mid-turn; reconnecting',
          `reason=${failure ? 'not-opened' : (ended?.reason || 'ended')}`,
          `after=${session.lastSeq}`,
          `in=${delay}ms`,
          String(failure?.message || ended?.error?.message || ''),
        );
        await sleep(delay);
        delay = Math.min(delay * 2, reconnectMaxMs);
      }
    } finally {
      // In the same breath as the decision to stop: a delivery that arrives
      // next must see that there is no stream and open one.
      if (stream === entry) stream = null;
    }
  }

  function ensureStream() {
    if (stream || !session?.id) return;
    const entry = { controller: new AbortController(), loop: null };
    stream = entry;
    entry.loop = followStream(entry).catch((error) => {
      dbg('cloud event stream loop failed', error?.message || String(error));
    });
  }

  async function closeStream() {
    const entry = stream;
    stream = null;
    entry?.controller.abort();
    // Frames it had already handed over are still handled, in order.
    await chain;
  }

  function clearIdleClose() {
    if (idleTimer) clearTimeoutImpl(idleTimer);
    idleTimer = null;
  }

  function scheduleIdleClose() {
    clearIdleClose();
    if (!stream || !(idleCloseMs > 0)) return;
    idleTimer = setTimeoutImpl(() => {
      idleTimer = null;
      if (turn) return;
      dbg('closing the idle cloud event stream');
      void closeStream();
    }, idleCloseMs);
    idleTimer?.unref?.();
  }

  /**
   * After a worker restart: read the session's log on from the stored
   * position. If the delivered message is in it, its turn was started by the
   * previous worker, and everything that turn wrote so far is published
   * again under this attempt.
   */
  async function catchUp() {
    const events = [];
    let cursor = session.lastSeq > 0 ? String(session.lastSeq) : null;
    for (let page = 0; page < MAX_CATCH_UP_PAGES; page += 1) {
      const result = await cloud.listEvents(session.id, { ...(cursor ? { cursor } : {}), sortOrder: 'asc' });
      const batch = Array.isArray(result?.events) ? result.events : [];
      events.push(...batch);
      const next = result?.nextCursor ?? null;
      if (!batch.length || next === null || String(next) === String(cursor)) break;
      cursor = String(next);
    }
    const answered = new Set(events
      .filter((event) => String(event?.payload?.type || event?.event_type || '') === 'control_response')
      .map((event) => String(event?.payload?.response?.request_id || '').trim())
      .filter(Boolean));
    await enqueue(async () => {
      for (const event of events) {
        await handleEvent(event, toCloudSequence(event?.sequence_num), { answered });
      }
    });
  }

  /**
   * A turn that ended here without its `result` is only still to be reckoned
   * with while the cloud is working: an idle session has no `result` left to
   * send, and waiting for one would swallow the next turn's.
   */
  async function confirmUnfinishedTurns() {
    try {
      const { workerStatus } = readCloudSessionUsage(await withTimeout(cloud.getSession(session.id), sessionReadTimeoutMs));
      noteSessionRead(workerStatus);
      if (workerStatus === 'idle') session.unfinishedTurns = 0;
    } catch (error) {
      dbg('cloud session read failed', error?.message || String(error));
    }
  }

  // ---------------------------------------------------------------------------
  // Between turns: the session's status, and the attach at start

  /**
   * The session's status, read once (bounded); null when the read failed, in
   * which case what was known before stays.
   */
  async function readWorkerStatus() {
    try {
      const { workerStatus } = readCloudSessionUsage(await withTimeout(cloud.getSession(session.id), sessionReadTimeoutMs));
      noteSessionRead(workerStatus);
      return workerStatus || null;
    } catch (error) {
      dbg('cloud session read failed', error?.message || String(error));
      return null;
    }
  }

  /**
   * Read the session again later while it holds the release with no turn
   * here to end the wait (a turn's end schedules this itself), or while the
   * session bound at start is not attached yet.
   */
  function scheduleStatusRecheck() {
    if (statusTimer || disposed || !session || turn) return;
    if (session.attached && !releaseHold()) {
      recheckSince = null;
      return;
    }
    if (recheckGivenUp) return;
    if (recheckSince === null) {
      recheckSince = now();
    } else if (now() - recheckSince >= statusRecheckGiveUpMs) {
      // Not forever: a session stuck in a working state would be read every
      // statusRecheckMs for the life of the worker.
      recheckGivenUp = true;
      dbg(
        `warning: the cloud session has not been idle for ${Math.round(statusRecheckGiveUpMs / 60_000)} min;`,
        'no more status reads until the next delivery, and the relay does not replace this worker meanwhile',
      );
      return;
    }
    statusTimer = setTimeoutImpl(() => {
      statusTimer = null;
      void syncSession();
    }, statusRecheckMs);
    statusTimer?.unref?.();
  }

  function clearStatusRecheck() {
    if (statusTimer) clearTimeoutImpl(statusTimer);
    statusTimer = null;
  }

  /**
   * Between turns: read the session, and act on an idle one. An idle cloud
   * has no `result` left to send, so the turns that ended here without one
   * are done with (as confirmUnfinishedTurns does before a send). An idle
   * session bound at start but not attached yet is read on from the stored
   * cursor up to now and its stream opened, so a turn the session starts by
   * itself from here on is followed as a continuation, as the worker before
   * this one did. A session that is working is not attached: the turn it
   * runs may be a delivered one a dead worker left behind, which the relay
   * delivers again and the delivery follows from the log (catchUp); taken
   * for a turn of the session's own, it would be published twice.
   * A delivery waits for this (pendingSync).
   */
  function syncSession() {
    if (pendingSync) return pendingSync;
    if (disposed || !session || turn || openingStrayTurn) return Promise.resolve(false);
    const run = (async () => {
      let attachedNow = false;
      const status = await readWorkerStatus();
      if (!disposed && session && !turn && status === 'idle') {
        session.unfinishedTurns = 0;
        if (!session.attached) {
          await catchUp();
          if (!disposed && session && !session.attached) {
            session.attached = true;
            ensureStream();
            attachedNow = true;
            dbg('cloud event stream opened between turns', `after=${session.lastSeq}`);
          }
        }
      }
      return attachedNow;
    })();
    pendingSync = run
      .catch((error) => {
        dbg('cloud session sync failed', error?.message || String(error));
        return false;
      })
      .finally(() => {
        pendingSync = null;
        scheduleStatusRecheck();
      });
    return pendingSync;
  }

  /** The binding the relay stores for this conversation, or null. */
  async function readStoredBinding() {
    const routePath = `/api/claude-cloud-session?conversationId=${encodeURIComponent(sdkSessionId)}`;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await api('GET', routePath);
      } catch (error) {
        // A relay without the route answers 404 for good: the first delivery
        // binds the session, as before.
        if (Number(error?.status) === 404 || attempt >= 3 || disposed) {
          dbg('stored cloud session not read', error?.message || String(error));
          return null;
        }
        await sleep(bindingRetryMs);
      }
    }
  }

  /**
   * At worker start: bind the cloud session the relay stores for this
   * conversation and open its event stream from the stored cursor, before
   * any delivery. The worker this one replaces kept its stream open for its
   * whole life (idleCloseMs = 0) and so mirrored the turns the session
   * starts by itself (a message sent on claude.ai, the agent's closing turn
   * after background work); without this a fresh worker would see none of
   * them until its first delivery. A conversation with no cloud session yet
   * has nothing to attach: its first delivery creates one. A session that is
   * working at start is read again every statusRecheckMs and attached once
   * idle (syncSession says why not before).
   *
   * Resolves true when the stream was opened.
   */
  async function attachOnStart() {
    if (session || turn || disposed || pendingSync) return false;
    const run = (async () => {
      const binding = await readStoredBinding();
      const id = String(binding?.sessionId || '').trim();
      if (!id || session || disposed) return false;
      session = newSession(id, { cursor: toCloudSequence(binding.lastSequence) ?? 0 });
      return true;
    })();
    // A delivery that arrives meanwhile waits until the binding is known.
    pendingSync = run.catch(() => false).finally(() => { pendingSync = null; });
    if (!await pendingSync) return false;
    return syncSession();
  }

  /**
   * Before a message goes into a session that exists: hand the sandbox the
   * commit attribution the relay delivered, unless this process already did.
   * The sandbox's Claude Code takes it as a session setting, the way a local
   * one takes `applyFlagSettings`, and null takes it out again. A request the
   * API refuses outright costs the setting, not the turn; every other failure
   * would stop the message too and is left to the turn's own handling.
   */
  async function applyAttribution(t) {
    if (t.attribution === undefined) return;
    if (session.attribution !== undefined && sameClaudeAttribution(session.attribution, t.attribution)) return;
    try {
      const sent = await cloud.applyFlagSettings(session.id, { attribution: t.attribution });
      session.attribution = t.attribution;
      session.attributionRequestId = String(sent?.requestId || '').trim() || null;
    } catch (error) {
      if (String(error?.code || '').trim() !== 'bad_request') throw error;
      dbg('cloud attribution request refused', error?.message || String(error));
      await publisher.postActivity(t.message, ATTRIBUTION_NOT_APPLIED_NOTE);
    }
  }

  /**
   * Before a message goes into a session that exists: switch the sandbox's
   * model when the conversation's model is not the one this process last
   * gave it (a `set_model` control request; the sandbox re-initialises with
   * the new model and the next turn runs on it). A request the API refuses
   * outright costs the switch, not the turn.
   */
  async function applyModel(t) {
    const model = String(t.model || '').trim();
    if (!model) return;
    if (session.model !== undefined && session.model === model) return;
    try {
      await cloud.setModel(session.id, model);
      session.model = model;
    } catch (error) {
      if (String(error?.code || '').trim() !== 'bad_request') throw error;
      dbg('cloud set_model refused', error?.message || String(error));
      await publisher.postActivity(t.message, `Cloud: the model could not be switched to ${model}; the turn runs on the session's model.`);
    }
  }

  /** Put the delivered message into the cloud session, unless it is there already. */
  async function startCloudTurn(t, binding, content) {
    const message = t.message;
    const boundId = String(binding.sessionId || '').trim() || session?.id || '';

    if (!boundId) {
      // The client refuses a create without environment, repository or
      // model with the code the reply below is built from.
      const created = await cloud.createSession({
        title: String(binding.title || '').trim(),
        environmentId: String(binding.environmentId || '').trim(),
        model: t.model,
        repoUrl: String(binding.repoUrl || '').trim(),
        branch: String(binding.branch || '').trim() || null,
        content,
        uuid: t.uuid,
        // With the message, and before it: the first commit already carries it.
        ...(t.attribution ? { flagSettings: { attribution: t.attribution } } : {}),
      });
      session = newSession(String(created?.id || '').trim(), {
        url: String(created?.sessionUrl || '').trim() || null,
        attached: true,
      });
      if (!session.id) {
        session = null;
        throw new Error('The cloud did not return a session id.');
      }
      t.startSeq = 0;
      t.sent = true;
      session.sent.set(t.uuid, 0);
      // A new sandbox without the setting writes Claude Code's own lines.
      session.attribution = t.attribution ?? null;
      session.model = t.model;
      session.attributionRequestId = String(created?.flagSettingsRequestId || '').trim() || null;
      await reportSession(message, t.model ? { model: t.model } : {});
      return;
    }

    if (!session || session.id !== boundId) {
      await closeStream();
      session = newSession(boundId, { cursor: toCloudSequence(binding.lastSequence) ?? 0 });
    }

    const sentAt = session.sent.get(t.uuid);
    if (sentAt !== undefined) {
      // The same row again (requeued after the stream stayed away): the cloud
      // has the message. Replay its turn from the start so this attempt
      // publishes all of it, instead of sending the prompt twice.
      await closeStream();
      session.lastSeq = Math.min(session.lastSeq, sentAt);
      t.startSeq = sentAt;
      t.sent = true;
      return;
    }

    if (!session.attached) {
      await catchUp();
      session.attached = true;
      if (t.startSeq !== null) {
        t.sent = true;
        session.sent.set(t.uuid, t.startSeq);
        return;
      }
    }

    if (t.interrupted) {
      settleTurn(t, { kind: 'stopped' });
      return;
    }
    if (session.unfinishedTurns > 0) await confirmUnfinishedTurns();
    let alreadyInSession = false;
    await enqueue(async () => {
      await applyAttribution(t);
      await applyModel(t);
      const sent = await cloud.sendUserMessage(session.id, content, { uuid: t.uuid });
      const sequence = toCloudSequence(sent?.sequence);
      // No event is handled while the message is posted, so a new message is
      // numbered after everything seen. One that is not was in the session
      // before (the cloud recognised its uuid).
      alreadyInSession = sequence !== null && sequence <= session.lastSeq;
      if (t.startSeq === null) t.startSeq = sequence ?? session.lastSeq;
      t.sent = true;
      session.sent.set(t.uuid, t.startSeq);
    });
    if (alreadyInSession) {
      await closeStream();
      session.lastSeq = Math.min(session.lastSeq, t.startSeq);
    }
  }

  async function publishResult(t) {
    const { message, state } = t;
    const result = state.result;
    const responseModel = state.responseModel || t.model || null;
    const streamed = String(state.lastStreamedText || '').trim();

    if (t.interrupted) {
      // Stopped from the relay: surface what streamed and let the relay's
      // abort control own the row's fate, as the other workers do.
      await publisher.publishFinalStream(message, streamed);
      return;
    }
    if (result.interrupted) {
      // Stopped from another client. No abort control exists on the relay
      // for this row, so it needs its answer.
      const text = streamed || 'System note: the cloud turn was stopped from another client before it wrote a reply.';
      await publisher.publishFinalStream(message, text);
      await publisher.publishResponse(message, { text, model: responseModel });
      return;
    }
    if (result.usageLimit) {
      // Refused at the usage limit: the relay pauses the turn until the reset.
      // What the turn had written stays above the relay's note, without the
      // sandbox's own line about the limit.
      const refusalText = String(result.usageLimit.text || t.usageLimitLine || '').trim();
      let written = streamed;
      if (refusalText && written.endsWith(refusalText)) written = written.slice(0, -refusalText.length).trim();
      await publisher.publishFinalStream(message, streamed);
      await publisher.publishResponse(message, {
        text: result.text || refusalText || result.errors[0] || 'Claude usage limit reached.',
        model: responseModel,
        terminalError: buildUsageLimitFailure(message, result.usageLimit),
        partialText: written,
      });
      return;
    }
    if (result.isError) {
      const failure = classifyClaudeResultFailure(result);
      const errorText = result.text || result.errors[0]
        || `Claude Cloud turn failed (${result.subtype || 'unknown error'}).`;
      await publisher.publishFinalStream(message, streamed);
      await publisher.publishResponse(message, {
        text: errorText,
        model: responseModel,
        terminalError: buildTerminalError(message, { code: failure.code, text: errorText, guidance: failure.guidance }),
      });
      return;
    }
    // A turn that ends on tool activity alone is a completed turn, not a
    // failed delivery (see empty-turn-completion.mjs).
    const text = result.text || streamed || EMPTY_TURN_COMPLETION_NOTE;
    await publisher.publishFinalStream(message, text);
    await publisher.publishResponse(message, { text, model: responseModel });
  }

  /**
   * After the reply: store how far the session got, and read the session
   * once for what the events do not carry (context occupancy, the session's
   * cost so far). Advisory, and bounded: it runs inside the turn, so the
   * next delivery waits for it.
   */
  async function publishUsage(t) {
    const { message, state } = t;
    const model = state.responseModel || t.model || '';
    let usage = { contextUsage: null, costUsd: null, sessionUrl: null };
    try {
      usage = readCloudSessionUsage(await withTimeout(cloud.getSession(session.id), sessionReadTimeoutMs), { model });
    } catch (error) {
      dbg('cloud session read failed', error?.message || String(error));
    }
    if (usage.sessionUrl) session.url = usage.sessionUrl;
    if (usage.workerStatus !== undefined) noteSessionRead(usage.workerStatus);
    const costUsd = usage.costUsd ?? state.result?.totalCostUsd ?? null;
    await reportSession(message, {
      ...(costUsd !== null ? { costUsd } : {}),
      ...(model ? { model } : {}),
    });
    state.contextUsage = usage.contextUsage;
    await publisher.publishContextUsage({ message, state, model, sdkSessionId });
    await publisher.publishPlanUsage({ message, state, sdkSessionId });
    await publishTurnTokens(message, state, usage.tokens);
  }

  // A worker process names its run once: a turn requeued onto a restarted
  // worker is another run of it (POST /api/turn-token-usage).
  const tokenRunId = crypto.randomUUID();

  /**
   * The session's running token totals per model (the result's
   * `modelUsage`), under the turn: the relay books what they grew by since
   * the session's other turns. Advisory; nothing without `modelUsage`.
   */
  async function publishTurnTokens(message, state, sessionTokens) {
    const sessionTotals = cloudSessionTokenTotals(state.result?.modelUsage, sessionTokens);
    if (!sessionTotals.length || !session.id) return;
    await api('POST', '/api/turn-token-usage', {
      conversationId: message.conversationId,
      turnId: String(message.id || ''),
      runId: tokenRunId,
      provider: 'claude-cloud',
      nativeSessionId: session.id,
      at: new Date().toISOString(),
      sessionTotals,
    }).catch((error) => {
      dbg('turn token publish failed', error?.message || String(error));
    });
  }

  async function finishTurn(t, outcome) {
    const { message, state } = t;
    const streamed = String(state.lastStreamedText || '').trim();
    if (outcome.kind === 'result') {
      session.sent.delete(t.uuid);
      await publishResult(t);
      await publishUsage(t);
      return;
    }
    if (outcome.kind === 'gave-up') {
      if (t.stray) {
        // Nothing to deliver again: the row ends on what was seen.
        await publisher.publishFinalStream(message, streamed);
        await publisher.publishResponse(message, { text: streamed || EMPTY_TURN_COMPLETION_NOTE, model: state.responseModel || t.model || null });
        return;
      }
      // The message stays in `session.sent`: delivered again, its turn is
      // followed from the start instead of being sent a second time.
      await publisher.postActivity(
        message,
        'Cloud: the connection to the cloud session stayed away; the turn is picked up again.',
      );
      await requeue(message);
      return;
    }
    if (outcome.kind === 'error') throw outcome.error;
    session?.sent.delete(t.uuid);
    if (outcome.kind === 'stop-unconfirmed') {
      await publisher.postActivity(
        message,
        `Cloud: no confirmation of the stop within ${Math.round(interruptGraceMs / 1000)} s. The turn ends here; `
          + `the cloud agent may still be working${session?.url ? ` (${session.url})` : ''}.`,
      );
    }
    await publisher.publishFinalStream(message, streamed);
  }

  async function failTurn(t, error) {
    const message = t.message;
    const code = String(error?.code || '').trim();
    const detailText = String(error?.message || error || 'unknown error');
    dbg('cloud turn failed', code || 'error', detailText);
    if (code === 'transient' && !t.state.result) {
      await requeue(message);
      return;
    }
    session?.sent.delete(t.uuid);
    const known = KNOWN_ERROR_REPLIES[code] || null;
    // A 429 may say how long to wait.
    const waitSeconds = Math.ceil(Number(error?.retryAfterMs) / 1000);
    const guidance = known && code === 'rate_limited' && waitSeconds > 0
      ? `Wait about ${waitSeconds} s, then send the message again.`
      : known?.guidance;
    await publisher.publishResponse(message, {
      text: known
        ? `System note: ${known.message} ${guidance}`
        : `System note: the Claude Cloud turn failed (${detailText}). Retry or send a new message.`,
      model: null,
      terminalError: buildTerminalError(message, known
        ? { code, text: known.message, guidance, detail: error?.detail ? String(error.detail) : null }
        : { code: 'turn-error', text: detailText }),
    });
  }

  async function runTurn(t) {
    const message = t.message;
    const binding = message.claudeCloud && typeof message.claudeCloud === 'object' ? message.claudeCloud : {};
    const { content, refused } = buildClaudeCloudUserContent(message, { fsImpl });
    if (refused.length) {
      await refuseAttachments(message, refused);
      return true;
    }
    t.controlState = controlPoller?.start?.({
      queueMessageId: message.id,
      onAbortTurn: () => abortTurn(t),
    });
    await startCloudTurn(t, binding, content);
    if (!t.settled) ensureStream();
    if (t.interrupted) await sendInterruptOnce(t);
    await finishTurn(t, await t.done);
    return true;
  }

  function endTurn(t) {
    controlPoller?.stop?.(t.controlState);
    if (t.graceTimer) clearTimeoutImpl(t.graceTimer);
    t.graceTimer = null;
    clearBackgroundTimers(t);
    for (const entry of t.permissions.values()) {
      // The turn is over: a card still open is closed without an answer to
      // the cloud. One the Stop already closed still sends its denial.
      if (entry.controller.signal.aborted) continue;
      entry.silent = true;
      entry.controller.abort();
    }
  }

  /**
   * Run one delivered message as one cloud turn. Single-flight: a delivery
   * while a turn runs is not accepted (the cloud would queue it as a turn of
   * its own, but v1 has no steering).
   */
  async function handlePendingPayload(pending) {
    const message = pending?.message || pending;
    if (!message?.id) return false;
    if (turn) {
      dbg('turn already active; rejecting concurrent deliver', message.id);
      return false;
    }
    // The session is being read between turns (the attach at start, or a
    // status check): this delivery binds and reads it after that, never
    // beside it. A turn the session started meanwhile takes precedence.
    while (pendingSync) await pendingSync;
    if (turn) {
      dbg('turn already active; rejecting concurrent deliver', message.id);
      return false;
    }
    clearIdleClose();
    clearStatusRecheck();
    // A delivery starts the status reads afresh, also after they were given up.
    recheckSince = null;
    recheckGivenUp = false;
    const t = openTurn(message);
    const relayHoldMs = Number(pending?.settings?.backgroundTaskTimeoutMs);
    if (Number.isFinite(relayHoldMs) && relayHoldMs > 0) t.holdMs = relayHoldMs;
    const settings = pending?.settings;
    if (settings && typeof settings === 'object' && Object.prototype.hasOwnProperty.call(settings, 'attribution')) {
      t.attribution = resolveDeliveredAttribution(null, settings);
    }
    turn = t;
    try {
      return await runTurn(t);
    } catch (error) {
      settleTurn(t, { kind: 'error', error });
      await failTurn(t, error);
      return true;
    } finally {
      endTurn(t);
      turn = null;
      scheduleIdleClose();
      scheduleStatusRecheck();
    }
  }

  async function dispose() {
    disposed = true;
    clearIdleClose();
    clearStatusRecheck();
    if (turn) endTurn(turn);
    const entry = stream;
    stream = null;
    entry?.controller.abort();
  }

  return {
    finishedTurns,
    handlePendingPayload,
    getActiveQueueMessageId,
    getActiveQueueAttempt,
    isTurnActive,
    releaseHold,
    attachOnStart,
    dispose,
  };
}
