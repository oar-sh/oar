'use strict';

// The relay_tool dispatcher's helpers that need none of its state: how a
// remote reply is settled and shaped for the agent, what a turn in flight
// and a session are doing, list cursors and clipping, and the shapes of its
// errors and refusals (remote-relay-dispatcher.mjs).

import { clipLine, effortLevels, isPlainObject, toText } from './remote-relay-info.mjs';

import { matchFailureNote } from '../../shared/failure-note-text.mjs';
import {
  REMOTE_RELAY_ERROR_CODES,
  REMOTE_RELAY_LIMITS,
  REMOTE_RELAY_PROVIDERS,
  isRemoteRelayApprovalQuestion,
} from '../../shared/remote-relay-contract.mjs';
import { IMAGE_INPUT_REFUSED_CODE, formatOpenAIImageSummary } from '../../shared/openai-image-options.mjs';
import { formatOpenAIImageUsd } from '../../shared/openai-image-spend.mjs';
import { QWEN_IMAGE_USAGE_FIELD } from '../../shared/qwen-image-spend.mjs';
import { schemaFields } from '../../shared/question-schema.mjs';
import { stallMinutes } from '../../shared/task-output-text.mjs';
import { ANSWERED_ELSEWHERE_KIND } from '../../shared/steer-settle-markers.mjs';
import { RELAY_ASK_KIND, isPersonOnlyQuestion, relayQuestionKind } from '../../shared/relay-asks.mjs';

const PROGRESS_TEXT_MAX = 600;
const PROGRESS_ACTIVITY_COUNT = 5;
const ACTIVITY_LINE_MAX = 300;
const ACTIVITY_LINES_PER_MESSAGE = 20;
const REPLY_TEXT_MAX = REMOTE_RELAY_LIMITS.perMessageChars * 2;
// The images one message lists (an image turn makes at most four).
const REPLY_IMAGES_MAX = 8;
// Terminal turn failures are stored as ordinary assistant rows; these are the
// texts the relay writes for them (buildTerminalFailureTextForChat and the two
// recovery-limit paths in messages-routes / server-runtime). Each is the whole
// reply and opens with its marker, or (the stable-code form) with a short
// message followed by "Error code: relay.<code>." in the same paragraph. So a
// marker counts only there: a normal reply that quotes a relay error further
// down is a reply, not a failure.
const FAILURE_TEXT_PATTERNS = Object.freeze([
  /^relay recovery limit reached after \d+ attempts/i,
  /^relay timeout after \d+ attempts/i,
]);
// POST /api/conversation/bootstrap refuses an effort its model does not take
// with this code (400); POST /api/message sends the same 400 without a code,
// but with the list below.
const EFFORT_UNSUPPORTED_CODE = 'REASONING_EFFORT_UNSUPPORTED';
const EFFORT_SUPPORTED_FIELD = 'supportedReasoningEfforts';

export function isBusyState(state) {
  return state === 'running_turn' || state === 'background_only';
}

export function shortId(value) {
  return toText(value).slice(0, 8) || '-';
}

/** A session item's `worker` field, left out when the relay has no worker registered for it. */
export function workerField(worker) {
  return worker ? { worker: { ...worker } } : {};
}

/** Keeps the head and the tail of a long text: the context and the conclusion. */
export function clipMiddle(value, max) {
  const text = String(value ?? '');
  if (text.length <= max) return { text, truncated: false };
  const marker = ` … [${text.length - max} characters trimmed] … `;
  const room = Math.max(0, max - marker.length);
  const head = Math.ceil(room * 0.6);
  return { text: `${text.slice(0, head)}${marker}${text.slice(text.length - (room - head))}`, truncated: true };
}

/** The newest part of a text that is still growing (a live stream). */
function clipTail(value, max) {
  const text = String(value ?? '');
  return text.length <= max ? text : `…${text.slice(text.length - (max - 1))}`;
}

export function firstLine(value, max) {
  const line = String(value ?? '').split(/\r?\n/).map((part) => part.trim()).find(Boolean) || '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function encodeCursor(cursor) {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

/** The cursor object the agent passed back, or null when it is not one of ours. */
export function decodeCursor(value, keys) {
  try {
    const parsed = JSON.parse(Buffer.from(toText(value), 'base64url').toString('utf8'));
    if (!isPlainObject(parsed)) return null;
    const cursor = {};
    for (const key of keys) {
      const text = toText(parsed[key]);
      if (text) cursor[key] = text.slice(0, 200);
    }
    return Object.keys(cursor).length ? cursor : null;
  } catch {
    return null;
  }
}

export function compactQuery(query = {}) {
  const out = {};
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    out[key] = value;
  }
  return out;
}

// The failure note of a turn the person stopped on its relay (shared/relay-stop-failure.mjs).
const STOPPED_STABLE_CODE = 'relay.turn-aborted';
const STOPPED_BY_NOTE = Object.freeze({ status: 'stopped', note: 'The remote turn was stopped on its relay before it finished.' });

/** 'stopped' for the note of a stopped turn, 'failed' for any other failure text, else null. */
function failureOf(text) {
  const value = toText(text);
  const note = matchFailureNote(value);
  if (note) return note.stableCode === STOPPED_STABLE_CODE ? 'stopped' : 'failed';
  return FAILURE_TEXT_PATTERNS.some((pattern) => pattern.test(value)) ? 'failed' : null;
}

export function normalizeProvider(value) {
  const provider = toText(value).toLowerCase();
  return REMOTE_RELAY_PROVIDERS.includes(provider) ? provider : '';
}

/** True when the remote answered 400 because its model does not take the effort we sent. */
export function isEffortRejection(error) {
  const body = isPlainObject(error?.remoteBody) ? error.remoteBody : null;
  if (!body || Number(error?.status) !== 400) return false;
  return toText(body.code) === EFFORT_UNSUPPORTED_CODE || Array.isArray(body[EFFORT_SUPPORTED_FIELD]);
}

export function supportedEffortsOf(error) {
  return effortLevels(error?.remoteBody?.[EFFORT_SUPPORTED_FIELD]);
}

export function supportedEffortsText(levels) {
  return levels.length ? ` (it takes: ${levels.join(', ')})` : '';
}

export function isRemoteRelayError(error) {
  return error?.name === 'RemoteRelayError' || /^REMOTE_/.test(toText(error?.code));
}

/** A failure that says nothing about whether the request got through: no connection, a timeout, a 5xx. */
export function isTransientRemoteError(error) {
  if (!isRemoteRelayError(error)) return false;
  return toText(error.code) === REMOTE_RELAY_ERROR_CODES.offline || Number(error.status) >= 500;
}

// POST /api/message answers a replayed messageId with this (409).
const DUPLICATE_MESSAGE_ID_CODE = 'DUPLICATE_MESSAGE_ID';

export function imageInputRefusalText(error) {
  const body = isPlainObject(error?.remoteBody) ? error.remoteBody : null;
  if (toText(body?.code) !== IMAGE_INPUT_REFUSED_CODE) return null;
  return toText(body.error).replace(/[.\s]+$/, '') || 'refused';
}

/** A route the target does not have: an OAR from before it. */
export function isMissingRemoteRoute(error) {
  return Number(error?.status) === 404 || toText(error?.code) === REMOTE_RELAY_ERROR_CODES.notFound;
}

/**
 * The spend state of a target's OpenAI images as the agent reads it (the
 * `usage` action's entry), or null for a state that says nothing.
 */
export function openAIImageSpendEntry(state) {
  return imageSpendEntry(state, { label: 'OpenAI images', turns: 'image turns' });
}

/**
 * The same for the target's Qwen images, against their own cap (the answer's
 * `qwen` state): null when the target has none, or Qwen is not set up there
 * and nothing was booked this month.
 */
export function qwenImageSpendEntry(answer) {
  const state = isPlainObject(answer) ? answer[QWEN_IMAGE_USAGE_FIELD] : null;
  if (!isPlainObject(state)) return null;
  const booked = [state.spentUsd, state.reservedUsd, state.monthUsd].some((value) => Number(value) > 0);
  if (state.configured !== true && !booked) return null;
  return imageSpendEntry(state, { label: 'Qwen images', turns: 'Qwen image turns' });
}

function imageSpendEntry(state, { label, turns }) {
  if (!isPlainObject(state)) return null;
  const number = (value) => {
    const parsed = Number(value);
    return value !== null && value !== undefined && value !== '' && Number.isFinite(parsed) ? parsed : null;
  };
  const used = Math.round(((number(state.spentUsd) ?? 0) + (number(state.reservedUsd) ?? 0)) * 100) / 100;
  const cap = number(state.capUsd);
  const capUsd = cap !== null && cap > 0 ? cap : null;
  const remaining = capUsd === null ? null : Math.max(0, Math.round((capUsd - used) * 100) / 100);
  const allowedToday = state.allowedToday === true;
  const reached = capUsd !== null && state.reached === true;
  const text = capUsd === null
    ? `today ${formatOpenAIImageUsd(used)}, no daily cap`
    : `today ${formatOpenAIImageUsd(used)} of the daily cap of ${formatOpenAIImageUsd(capUsd)} (${Math.round((used / capUsd) * 100)} %), ${formatOpenAIImageUsd(remaining)} left`
      + (reached ? (allowedToday ? '; past the cap, allowed for today by the owner' : `; new ${turns} are refused until tomorrow (relay time) or until the owner allows more for today`) : '');
  return {
    label,
    day: toText(state.day) || null,
    usedUsd: used,
    capUsd,
    remainingUsd: remaining,
    ...(number(state.monthUsd) !== null ? { monthUsd: number(state.monthUsd) } : {}),
    warning: state.warning === true,
    reached,
    allowedToday,
    text,
  };
}

export function isOwnDuplicateMessage(error, messageId) {
  const body = isPlainObject(error?.remoteBody) ? error.remoteBody : null;
  if (Number(error?.status) !== 409 || toText(body?.code) !== DUPLICATE_MESSAGE_ID_CODE) return false;
  return !toText(body.messageId) || toText(body.messageId) === messageId;
}

/** A refusal decided on this relay, with the status and code the agent sees. */
export class DispatchFailure extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'DispatchFailure';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function failure(status, code, error, extra = {}) {
  return { status, body: { ok: false, code, error, ...extra } };
}

// A paired relay that refused a call on the permission it gives this relay
// (its pipelines' and projects' peer routes): the refusal in this side's
// words, or null for any other answer.
export function homePermissionRefusal(error, relay, action) {
  const body = isPlainObject(error?.remoteBody) ? error.remoteBody : null;
  if (toText(body?.code) !== REMOTE_RELAY_ERROR_CODES.forbidden) return null;
  const permission = toText(body.permission);
  const needed = toText(body.needed);
  if (!permission || !needed) return null;
  return failure(403, REMOTE_RELAY_ERROR_CODES.forbidden,
    `Relay "${relay.name}" gives this relay the permission "${permission}"; ${action} needs "${needed}" there. Nothing was read or changed there. Its owner can change this in Settings → Relays on that relay.`,
    { relay: relay.name, remoteCode: REMOTE_RELAY_ERROR_CODES.forbidden, permission, needed });
}

export function invalidInput(error) {
  return new DispatchFailure(400, REMOTE_RELAY_ERROR_CODES.invalidInput, error);
}

/**
 * list_relays' note for a relay with nothing paired and its agent sessions
 * off: every session carries the tool, so the agent reads why the other
 * actions are refused instead of retrying them. `{}` otherwise.
 */
export function bareRelayNote(pairedCount, agentSessionsOn) {
  if (pairedCount || agentSessionsOn) return {};
  return {
    note: 'No relay is paired and this relay\'s agent sessions are off; the owner sets this in Settings → Relays. '
      + 'Until then only ask, read_worker_log, browser and the projects work here; do not retry the other actions.',
  };
}

export function relayTarget(relay) {
  return { id: relay.id, name: relay.name, url: relay.url, ...(relay.local ? { local: true } : {}) };
}

/**
 * The question card's view of a relay question: what the agent needs to answer
 * it. Null for the remote's own remote-relay approval cards, which only its
 * user may answer (the remote hides them from us as well), and for a Claude
 * session's Safety check card, which only the user may answer.
 */
export function mapPendingQuestion(question) {
  if (!isPlainObject(question) || !toText(question.id)) return null;
  if (isRemoteRelayApprovalQuestion(question)) return null;
  if (isPersonOnlyQuestion(question.context)) return null;
  const kind = relayQuestionKind(question);
  if (kind === RELAY_ASK_KIND) {
    // A question that does not block: the user's to answer, the session works on.
    return {
      id: toText(question.id),
      kind,
      question: toText(question.question || question.prompt),
      options: (Array.isArray(question.options) ? question.options : []).map((option) => toText(option)).filter(Boolean),
      ...(toText(question.recommendation) ? { recommendation: toText(question.recommendation) } : {}),
      ...(question.urgency === 'now' ? { urgency: 'now' } : {}),
      ...(isPlainObject(question.askedBy) ? { askedBy: question.askedBy } : {}),
      createdAt: question.createdAt || null,
      note: 'Asked with ask: it does not block the session, and only the user answers it.',
    };
  }
  const context = isPlainObject(question.context) ? question.context : {};
  const fields = schemaFields(question.requestSchema);
  return {
    id: toText(question.id),
    kind,
    question: toText(question.prompt),
    header: toText(context.header) || null,
    options: Array.isArray(question.choices) ? question.choices.map((choice) => toText(choice)).filter(Boolean) : [],
    multiSelect: context.multiSelect === true,
    allowFreeform: question.allowFreeform !== false,
    ...(fields.length ? {
      fields: fields.map((field) => ({
        name: field.name,
        title: field.title,
        type: field.type,
        required: field.required,
        ...(field.choices.length ? { options: field.choices.map((choice) => String(choice.value)) } : {}),
      })),
    } : {}),
    message_id: toText(question.messageId) || null,
    expiresAt: question.expiresAt || null,
  };
}

export function activityTexts(activities, { max = ACTIVITY_LINES_PER_MESSAGE, fromEnd = false } = {}) {
  const lines = (Array.isArray(activities) ? activities : [])
    .map((entry) => (typeof entry === 'string' ? entry : entry?.text))
    .map((line) => clipLine(line, ACTIVITY_LINE_MAX))
    .filter(Boolean);
  return fromEnd ? lines.slice(-max) : lines.slice(0, max);
}

/**
 * What a turn in flight is doing: its last main-thread stream text and its
 * last activity lines. `messageId` names the message the caller waits for, so
 * the snapshot can say whether that message's own turn is running.
 */
export function progressSnapshot(inFlight, messageId = '') {
  if (!isPlainObject(inFlight)) return null;
  const events = Array.isArray(inFlight.streamEvents) ? inFlight.streamEvents : [];
  const mainThread = events.filter((event) => !event?.subagentRunId);
  const lastEvent = (mainThread.length ? mainThread : events).at(-1);
  const turnMessageId = toText(inFlight.messageId) || null;
  const own = !messageId || turnMessageId === messageId;
  return {
    status: own ? 'running' : 'waiting_behind_turn',
    turnMessageId,
    startedAt: inFlight.processingAt || inFlight.timestamp || null,
    text: clipTail(toText(lastEvent?.text), PROGRESS_TEXT_MAX),
    activities: activityTexts(inFlight.activities, { max: PROGRESS_ACTIVITY_COUNT, fromEnd: true }),
  };
}

const FINISHED_TASK_STATUSES = new Set(['completed', 'complete', 'done', 'failed', 'stopped', 'killed', 'cancelled', 'canceled']);

/**
 * Whether the remote agent keeps working after it answered `replyMessageId`:
 * a Claude agent often starts a background task, ends its turn with an
 * interim reply ("started it in the background"), and answers for real in a
 * follow-up turn (kind `continuation`) once the task reports back. `rows` are
 * the rows after the sent message, oldest first; `page` is the conversation
 * read they came with. A later user message ends the follow-up: from there
 * the session is working for someone else.
 */
export function remoteFollowUpState(rows, replyMessageId, page, { sawBackgroundWork = false, sentMessageId = '' } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const start = list.findIndex((row) => toText(row?.id) === replyMessageId);
  const afterReply = start === -1 ? [] : list.slice(start + 1);
  const nextUser = afterReply.findIndex((row) => row?.role === 'user');
  const window = nextUser === -1 ? afterReply : afterReply.slice(0, nextUser);
  const followUps = window.filter((row) => row?.role === 'assistant' && toText(row?.kind).toLowerCase() === 'continuation');
  const tasks = (Array.isArray(page?.backgroundTasks) ? page.backgroundTasks : [])
    .filter((task) => !FINISHED_TASK_STATUSES.has(toText(task?.status).toLowerCase()));
  const handedOver = nextUser !== -1;
  // A queued follow-up turn shows only as activeTurn (between a task's end and
  // the follow-up turn starting); on its own, activeTurn is too weak a sign, so
  // it counts once background work or a follow-up was seen for this message.
  // A turn in flight that belongs to no user message (not the sent one, and no
  // later one exists) is a turn the agent opened itself: a follow-up that is
  // running right now, whether or not a background task was ever published
  // (subagents the agent waits for are not).
  const turnInFlight = isPlainObject(page?.inFlight) ? toText(page.inFlight.messageId) : '';
  const ownTurnInFlight = !!turnInFlight && !handedOver && !!sentMessageId && turnInFlight !== sentMessageId;
  const backgroundSeen = sawBackgroundWork || tasks.length > 0 || followUps.length > 0 || ownTurnInFlight;
  const working = !handedOver && (
    tasks.length > 0
    || (isPlainObject(page?.inFlight) && backgroundSeen)
    || (page?.activeTurn === true && backgroundSeen)
  );
  return {
    backgroundSeen,
    working,
    latest: followUps.at(-1) || null,
    followUpCount: followUps.length,
    tasks: tasks.slice(0, 5).map((task) => clipLine(task?.description || task?.summary || task?.title || task?.taskId || 'background task', 120)),
    taskCount: tasks.length,
  };
}

function positiveIntOrNull(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function generatedImageAttachments(row) {
  return (Array.isArray(row?.attachments) ? row.attachments : []).filter((entry) => isPlainObject(entry?.generatedImage));
}

/**
 * The images an assistant message made, as the agent reads them: their files
 * on the target relay (which a later send there can attach), size and type.
 * A relay that does not give the path (an older one, a file gone) lists none.
 */
export function replyImagesOf(row) {
  const images = [];
  for (const attachment of generatedImageAttachments(row)) {
    const path = toText(attachment.generatedImage.path);
    if (!path) continue;
    images.push({
      path,
      width: positiveIntOrNull(attachment.width),
      height: positiveIntOrNull(attachment.height),
      mime: toText(attachment.type) || null,
    });
    if (images.length >= REPLY_IMAGES_MAX) break;
  }
  return images;
}

/**
 * An assistant message's text, or for an image turn whose model wrote none
 * the line on what it made ("1 image · 1536x1024 · gpt-image-2"): newer
 * relays store that line as the text, older messages have nothing.
 */
export function assistantText(row, model = '') {
  const text = String(row?.text ?? '');
  if (text.trim()) return text;
  const generated = generatedImageAttachments(row);
  if (!generated.length) return text;
  return formatOpenAIImageSummary({
    images: generated.map((attachment) => ({ width: positiveIntOrNull(attachment.width), height: positiveIntOrNull(attachment.height) })),
    model: toText(row?.model) || toText(model),
  });
}

export function replyOf(row, extra = {}) {
  const clipped = clipMiddle(toText(assistantText(row)), REPLY_TEXT_MAX);
  const images = replyImagesOf(row);
  return {
    text: clipped.text,
    model: toText(row?.model) || null,
    messageId: toText(row?.id) || null,
    ...(clipped.truncated ? { truncated: true } : {}),
    ...(images.length ? { images } : {}),
    ...extra,
  };
}

/**
 * The outcome for `messageId` from the rows after it (oldest first), or null
 * while there is none yet. `{ foldedWithoutReply:true }` means the message was
 * folded into a turn whose reply has not appeared (yet).
 */
export function settleRemoteReply(messages, messageId) {
  const rows = Array.isArray(messages) ? messages : [];
  const own = rows.find((row) => row?.role === 'assistant' && toText(row?.sourceMessageId) === messageId);
  if (!own) return null;
  const kind = toText(own.kind).toLowerCase();
  if (kind === 'stopped') {
    return { status: 'stopped', note: 'The remote turn was stopped before it answered this message.' };
  }
  if (kind === 'folded') {
    const answer = rows.find((row) => row?.role === 'assistant'
      && row !== own
      && (!toText(row.kind) || toText(row.kind).toLowerCase() === 'absorbed'));
    if (!answer) return { foldedWithoutReply: true };
    const note = 'The message was steered into the turn that was already running; this is that turn\'s reply.';
    const failure = failureOf(answer.text);
    if (failure === 'stopped') return { ...STOPPED_BY_NOTE };
    if (failure) return { status: 'failed', reply: replyOf(answer, { folded: true }), note };
    return { status: 'done', reply: replyOf(answer, { folded: true }), note };
  }
  if (kind === ANSWERED_ELSEWHERE_KIND) {
    // The marker only points at the answer, which the remote published as a
    // background turn BEFORE it closed the message: the nearest continuation
    // reply above the marker. The marker's own text is never the reply — it
    // tells a human to resend, and a calling agent would run the prompt twice.
    const answer = rows.slice(0, rows.indexOf(own)).reverse().find((row) => row?.role === 'assistant'
      && toText(row.kind).toLowerCase() === 'continuation');
    if (!answer) {
      return {
        status: 'done',
        note: 'The remote agent answered this message in a background turn, but that reply was not found after the message; use read_session to see it. Do not send the message again.',
      };
    }
    const note = 'The remote relay published the answer to this message as a background turn; this is that turn\'s reply.';
    const failure = failureOf(answer.text);
    if (failure === 'stopped') return { ...STOPPED_BY_NOTE };
    if (failure) {
      return { status: 'failed', reply: replyOf(answer, { answeredElsewhere: true }), note };
    }
    return { status: 'done', reply: replyOf(answer, { answeredElsewhere: true }), note };
  }
  const failure = failureOf(own.text);
  // A Stop on the remote relay ends the message with its failure note: the turn was stopped, not failed.
  if (failure === 'stopped') return { ...STOPPED_BY_NOTE };
  if (failure) {
    return { status: 'failed', reply: replyOf(own), note: 'The remote turn failed; the reply is the relay\'s failure text.' };
  }
  if (kind === 'absorbed') {
    return {
      status: 'done',
      reply: replyOf(own, { absorbed: true }),
      note: 'The remote agent picked up a later message mid-reply, so the turn continued there; read_session shows the rest.',
    };
  }
  return { status: 'done', reply: replyOf(own) };
}

// What a session is doing (list_sessions, read_session).
export const SESSION_STATES = new Set(['running_turn', 'background_only', 'idle']);

/**
 * The console facts read_session adds to a task (`row` is the conversation
 * payload): `taskId` for read_task_output, `output` whether there is any to
 * read, and `health` (minutes since the last output, the quiet threshold,
 * test-run counts) for a task with an output file.
 */
function taskConsoleFields(row, id, nowMs) {
  const taskId = toText(id);
  if (!taskId || !isPlainObject(row)) return {};
  const live = (Array.isArray(row.backgroundTasks) ? row.backgroundTasks : []).find((task) => toText(task?.taskId) === taskId);
  const ended = live ? null : (Array.isArray(row.endedBackgroundTasks) ? row.endedBackgroundTasks : []).find((task) => toText(task?.taskId) === taskId);
  const task = live || ended;
  if (!task) return {};
  const kind = toText(task.outputKind) || (toText(task.outputPath) ? 'file' : 'none');
  const health = isPlainObject(task.health) ? task.health : null;
  const quietAfter = Number(row.taskStallMinutes) || null;
  const minutes = live && health ? stallMinutes(health.lastOutputAt, nowMs) : null;
  // The command line comes scrubbed: the relay cleans it when the worker posts it.
  const command = toText(task.command);
  return {
    taskId,
    output: kind !== 'none',
    ...(command ? { command: clipLine(command, 500) } : {}),
    ...(health ? {
      health: {
        ...(minutes !== null ? { minutesSinceOutput: minutes } : {}),
        ...(quietAfter && minutes !== null ? { quiet: minutes >= quietAfter, quietAfterMinutes: quietAfter } : {}),
        ...(isPlainObject(health.counts) ? { counts: { runner: toText(health.runner) || null, ...health.counts } } : {}),
      },
    } : {}),
  };
}

/**
 * `state` (running_turn | background_only | idle), `tasks[]` and
 * `lastActivityAt` of a session, from the relay's `sessionState` /
 * `sessionTasks`. A relay that predates them gives none.
 * `nowMs` dates a task's last output (with `console`).
 */
export function sessionActivityFields(row, { console: withConsole = false, nowMs = Date.now() } = {}) {
  const state = toText(row?.sessionState);
  if (!SESSION_STATES.has(state)) return {};
  const tasks = (Array.isArray(row?.sessionTasks) ? row.sessionTasks : [])
    .filter(isPlainObject)
    .slice(0, 20)
    .map((task) => ({
      kind: toText(task.kind) || 'subagent',
      description: clipLine(task.description, 200),
      startedAt: task.startedAt || null,
      lastActivityAt: task.lastActivityAt || null,
      status: toText(task.status) || 'running',
      ...(Number.isInteger(task.exitCode) ? { exitCode: task.exitCode } : {}),
      ...(task.statusReported === false ? { statusReported: false } : {}),
      ...(toText(task.summary) && toText(task.status) !== 'running' ? { summary: clipLine(task.summary, 200) } : {}),
      ...(task.endedAt ? { endedAt: task.endedAt } : {}),
      ...(toText(task.id) ? { id: toText(task.id) } : {}),
      ...(withConsole ? taskConsoleFields(row, task.id, nowMs) : {}),
    }));
  return {
    state,
    tasks,
    ...(row?.lastActivityAt ? { lastActivityAt: row.lastActivityAt } : {}),
  };
}
