// Relay events: what a watching session is told about the other sessions of
// its relay, and the message the relay writes into the watcher's
// conversation to tell it.
//
// One event is `{ v, relay: { id, name }, session: { id, title }, type, at,
// detail }`. `relay.id` is 'self' for a session on the same relay, the
// watching relay's registry id for a session on a paired relay (its lines
// then start with the relay's name). `replayed: true` marks an event a paired
// relay kept while the link to it was down.
//
// SDK-free and side-effect free: imported by the server, the relay_tool
// contract and the browser (which renders the event rows).

import { RELAY_SCHEDULE_MESSAGE_KIND } from './relay-schedules.mjs';

export const RELAY_EVENT_VERSION = 1;

// `messages.kind` of the message the relay writes into the watcher's
// conversation. The browser renders such a row as an event, never as a
// message of the user's.
export const RELAY_EVENT_MESSAGE_KIND = 'relay-event';

export const RELAY_EVENT_TYPES = Object.freeze([
  'question_asked',
  // The owner answered or dismissed a question that does not block (relay_tool
  // `ask`). The asking session is always told, without a subscription; a
  // subscription that takes question_asked takes it too.
  'question_answered',
  'error',
  'turn_end',
  'task_started',
  'task_finished',
  'task_failed',
  'stalled',
  'all_idle',
  // The user settled a plan card (board) of the session: its action, and the
  // message it queued (none for exit_only).
  'board_settled',
  // The relay's idle stop stopped the session's worker (Settings › Stop idle
  // session workers after); never a stop by hand, an archive or a crash.
  // Named only, never the default: it wakes no watcher that did not ask.
  'session_idle_stopped',
]);

// Not one a subscription names in `events`: `heartbeat_minutes` turns it on.
export const RELAY_EVENT_HEARTBEAT_TYPE = 'heartbeat';
// Not subscribable either: every watcher with subscriptions on a paired relay
// gets them in the one row that replays what that relay kept while the link
// to it was down.
export const RELAY_EVENT_LINK_LOST_TYPE = 'link_lost';
export const RELAY_EVENT_LINK_RESTORED_TYPE = 'link_restored';
const LINK_EVENT_TYPES = Object.freeze([RELAY_EVENT_LINK_LOST_TYPE, RELAY_EVENT_LINK_RESTORED_TYPE]);
// An event of this relay, not of a session: its runtime started again. Only
// a subscription that names it gets it (never the default), and one that
// names nothing else needs no sessions.
export const RELAY_EVENT_RELAY_RESTARTED_TYPE = 'relay_restarted';
// A linked bot chat sent this relay a message (services/bot-message-events.mjs):
// an event of this relay too, named only, for its own agents.
export const RELAY_EVENT_BOT_MESSAGE_RECEIVED_TYPE = 'bot_message_received';
export const RELAY_EVENT_RELAY_LEVEL_TYPES = Object.freeze([RELAY_EVENT_RELAY_RESTARTED_TYPE, RELAY_EVENT_BOT_MESSAGE_RECEIVED_TYPE]);
// A session event that is named only (never the default).
export const RELAY_EVENT_SESSION_IDLE_STOPPED_TYPE = 'session_idle_stopped';
// The relay's storage hold (services/storage-hold-signals.mjs): entered or
// resumed, with its cause, the free space and since when. Named only, never
// the default, watches no sessions; unlike relay_restarted a paired relay's
// agent may watch it too (it learns it from the event fetch at once).
export const RELAY_EVENT_STORAGE_HOLD_TYPE = 'storage_hold';
export const RELAY_EVENT_HOLD_LEVEL_TYPES = Object.freeze([RELAY_EVENT_STORAGE_HOLD_TYPE]);
// An event of a project on this relay (services/project-changed-events.mjs):
// a slice changed state or moved to another milestone, a milestone closed,
// the project paused or resumed.
// Only a subscription that names it with its `project` gets it (never the
// default); it names nothing else and watches no sessions.
export const RELAY_EVENT_PROJECT_CHANGED_TYPE = 'project_changed';
export const RELAY_EVENT_PROJECT_LEVEL_TYPES = Object.freeze([RELAY_EVENT_PROJECT_CHANGED_TYPE]);
// What a project_changed event says changed. `deleted` and `moved` (to
// another relay, named by its id in `toRelayId`) are a subscription's last
// event (it ends with it). `warning` is a project warning newly raised (its
// kind in `warning`, the slice when it has one), or with `count` how many more
// were raised than one evaluation tells one by one. `slice_moved` is a slice
// moved to another milestone: `from` and `to` are the milestones' keys, the
// milestone fields name the one it went to. A relay older than slice_moved
// reads it as a warning on that slice (its line's last case).
// `release_closed` is a release group closed as a release: releaseGroupId,
// releaseKey and releaseVersion name it (an older relay reads a warning).
export const PROJECT_CHANGED_KINDS = Object.freeze(['slice_state', 'slice_moved', 'milestone_closed', 'release_closed', 'paused', 'resumed', 'deleted', 'moved', 'warning']);
// The kinds after which the subscription has ended.
export const PROJECT_CHANGED_LAST_KINDS = Object.freeze(['deleted', 'moved']);
// Who made the change, as a class: the owner, an agent of the project's home
// relay, an agent of a paired relay, or the relay itself (a warning). Never a
// name or a title.
export const PROJECT_CHANGED_ACTORS = Object.freeze(['owner', 'home_agent', 'paired_agent', 'relay']);
// Events of a pipeline's runs on this relay (services/pipeline-changed-events.mjs):
// pipeline_changed is a run's edge (started, holding, resumed, ended), and
// pipeline_step_changed a step's, a type of its own. Named only, with their
// `pipeline` (relay_tool subscribe), never the default; they watch no
// sessions and come from this relay only.
export const RELAY_EVENT_PIPELINE_CHANGED_TYPE = 'pipeline_changed';
export const RELAY_EVENT_PIPELINE_STEP_CHANGED_TYPE = 'pipeline_step_changed';
export const RELAY_EVENT_PIPELINE_LEVEL_TYPES = Object.freeze([RELAY_EVENT_PIPELINE_CHANGED_TYPE, RELAY_EVENT_PIPELINE_STEP_CHANGED_TYPE]);
// A pipeline subscription's last event: the pipeline was deleted.
export const PIPELINE_CHANGED_LAST_KINDS = Object.freeze(['deleted']);
// Events of the browsers linked to this relay (services/browser-tab-events.mjs):
// a tab the user shares in a linked browser, and one no longer shared. Only a
// subscription that names them gets them (never the default); they watch no
// sessions. They follow the owner's setting "Agents may use linked browsers"
// (at subscribe and at each event); a paired relay's subscription needs that
// relay's browser access as well.
export const RELAY_EVENT_BROWSER_TAB_SHARED_TYPE = 'browser_tab_shared';
export const RELAY_EVENT_BROWSER_TAB_UNSHARED_TYPE = 'browser_tab_unshared';
export const RELAY_EVENT_BROWSER_LEVEL_TYPES = Object.freeze([RELAY_EVENT_BROWSER_TAB_SHARED_TYPE, RELAY_EVENT_BROWSER_TAB_UNSHARED_TYPE]);
// Why a tab is no longer shared: closed, its sharing paused or run out, or
// its browser gone for longer than the grace (BROWSER_LINK_UNSHARE_GRACE_MS).
export const BROWSER_TAB_UNSHARED_REASONS = Object.freeze(['closed', 'paused', 'expired', 'disconnected']);
// Not subscribable, and never taken from a paired relay: the reply to a
// prompt the conversation sent and no longer waited for
// (services/relay-late-reply-service.mjs), and the replier's word that its
// reply reached nobody (the sender is gone). No subscription stands behind
// either.
export const RELAY_EVENT_LATE_REPLY_TYPE = 'late_reply';
export const RELAY_EVENT_REPLY_UNDELIVERED_TYPE = 'reply_undelivered';
// Not subscribable either: how the project updates a session queued for a
// paired relay that did not answer ended once that relay answered again
// (services/project-outbox.mjs), told when one was refused or expired.
export const RELAY_EVENT_PROJECT_OUTBOX_TYPE = 'project_outbox';
// Nor this: the owner's answer to the verification a session of this relay
// asked for on an "owner verifies" slice (services/project-owner-card.mjs).
export const RELAY_EVENT_PROJECT_VERIFICATION_TYPE = 'project_verification';
// Nor this: the owner's Reopen of a verified slice, told to the sessions
// that implemented it and booked it verified (services/project-reopen-notice.mjs),
// on this relay or, through the pairing, on a paired one.
export const RELAY_EVENT_PROJECT_REOPENED_TYPE = 'project_reopened';
// The owner's note as that line quotes it.
export const PROJECT_VERIFICATION_NOTE_CHARS = 200;
export const RELAY_EVENT_DELIVERY_TYPES = Object.freeze([RELAY_EVENT_LATE_REPLY_TYPE, RELAY_EVENT_REPLY_UNDELIVERED_TYPE,
  RELAY_EVENT_PROJECT_OUTBOX_TYPE, RELAY_EVENT_PROJECT_VERIFICATION_TYPE, RELAY_EVENT_PROJECT_REOPENED_TYPE]);
const ALL_EVENT_TYPES = Object.freeze([...RELAY_EVENT_TYPES, RELAY_EVENT_HEARTBEAT_TYPE, ...LINK_EVENT_TYPES, ...RELAY_EVENT_RELAY_LEVEL_TYPES, ...RELAY_EVENT_HOLD_LEVEL_TYPES,
  ...RELAY_EVENT_PROJECT_LEVEL_TYPES, ...RELAY_EVENT_BROWSER_LEVEL_TYPES, ...RELAY_EVENT_DELIVERY_TYPES, ...RELAY_EVENT_PIPELINE_LEVEL_TYPES]);

// Not an event of its own but a narrower task_finished a subscription can
// name: the end of a task other than a shell command (a sub-agent's). Its
// events are task_finished lines. A busy worker ends shell commands every
// minute or so, and each was a wake-up of the watcher, a model turn on its
// whole context; a failed one is still a task_failed.
export const RELAY_EVENT_SUBAGENT_FINISHED_TYPE = 'subagent_finished';

// Not named in `events`: question_asked takes it (relayEventTypesTake).
export const RELAY_EVENT_QUESTION_ANSWERED_TYPE = 'question_answered';
const NAMED_EVENT_TYPES = RELAY_EVENT_TYPES.filter((type) => type !== RELAY_EVENT_QUESTION_ANSWERED_TYPE);

// What `events` may name: the event types, the narrower subagent_finished,
// the relay's own relay_restarted, a project's project_changed, the linked
// browsers' tab events and a pipeline's run events.
export const RELAY_EVENT_SUBSCRIBABLE_TYPES = Object.freeze([
  ...NAMED_EVENT_TYPES.slice(0, NAMED_EVENT_TYPES.indexOf('task_finished') + 1),
  RELAY_EVENT_SUBAGENT_FINISHED_TYPE,
  ...NAMED_EVENT_TYPES.slice(NAMED_EVENT_TYPES.indexOf('task_finished') + 1),
  ...RELAY_EVENT_RELAY_LEVEL_TYPES,
  ...RELAY_EVENT_PROJECT_LEVEL_TYPES,
  ...RELAY_EVENT_BROWSER_LEVEL_TYPES,
  ...RELAY_EVENT_PIPELINE_LEVEL_TYPES,
  ...RELAY_EVENT_HOLD_LEVEL_TYPES,
]);

// What a subscription gets when it names no events: everything but the
// start of a task, and of the task ends that went well only a sub-agent's
// (subagent_finished, not task_finished): the start of a task and every
// shell command's end a watcher asks for explicitly. relay_restarted is
// never a default: a wake-up after each restart is asked for by name, and
// project_changed, the browser tab events and the pipeline events too.
export const RELAY_EVENT_DEFAULT_TYPES = Object.freeze(RELAY_EVENT_SUBSCRIBABLE_TYPES
  .filter((type) => type !== 'task_started' && type !== 'task_finished' && !RELAY_EVENT_RELAY_LEVEL_TYPES.includes(type)
    && !RELAY_EVENT_PROJECT_LEVEL_TYPES.includes(type) && !RELAY_EVENT_BROWSER_LEVEL_TYPES.includes(type)
    && !RELAY_EVENT_PIPELINE_LEVEL_TYPES.includes(type) && !RELAY_EVENT_HOLD_LEVEL_TYPES.includes(type)
    && type !== RELAY_EVENT_SESSION_IDLE_STOPPED_TYPE));

/** Whether `events` names relay-level events only (relay_restarted, storage_hold: then no sessions are needed). */
export function isRelayLevelOnly(types) {
  const list = (Array.isArray(types) ? types : []).map(toText).filter(Boolean);
  return list.length > 0 && list.every((type) => RELAY_EVENT_RELAY_LEVEL_TYPES.includes(type) || RELAY_EVENT_HOLD_LEVEL_TYPES.includes(type));
}

/** Whether `events` names project-level events only (a project's subscription: no sessions). */
export function isProjectLevelOnly(types) {
  const list = (Array.isArray(types) ? types : []).map(toText).filter(Boolean);
  return list.length > 0 && list.every((type) => RELAY_EVENT_PROJECT_LEVEL_TYPES.includes(type));
}

/** Whether `events` names the browser tab events only (no sessions; on a paired relay too). */
export function isBrowserLevelOnly(types) {
  const list = (Array.isArray(types) ? types : []).map(toText).filter(Boolean);
  return list.length > 0 && list.every((type) => RELAY_EVENT_BROWSER_LEVEL_TYPES.includes(type));
}

/** Whether `events` names a pipeline's events only (a pipeline's subscription: no sessions). */
export function isPipelineLevelOnly(types) {
  const list = (Array.isArray(types) ? types : []).map(toText).filter(Boolean);
  return list.length > 0 && list.every((type) => RELAY_EVENT_PIPELINE_LEVEL_TYPES.includes(type));
}

/** Whether `events` needs no sessions: relay-level only, project-level only, pipeline-level only, or browser tab events only. */
export function needsNoSessions(types) {
  return isRelayLevelOnly(types) || isProjectLevelOnly(types) || isPipelineLevelOnly(types) || isBrowserLevelOnly(types);
}

// The default before subagent_finished: every type of then but task_started.
// A subscription made without events stored exactly this list. Written out:
// a type added since (question_answered) is not part of it.
export const RELAY_EVENT_LEGACY_DEFAULT_TYPES = Object.freeze([
  'question_asked',
  'error',
  'turn_end',
  'task_finished',
  'task_failed',
  'stalled',
  'all_idle',
]);

// The default from subagent_finished until board_settled (0.9.19): a
// subscription made without events then stored exactly this list, and takes
// today's default as well. Unlike the older one, a watcher who names exactly
// this list now gets it read as the default too (board_settled added): there
// is no type to add beside it that changes nothing.
export const RELAY_EVENT_PRE_BOARD_DEFAULT_TYPES = Object.freeze([
  'question_asked',
  'error',
  'turn_end',
  'subagent_finished',
  'task_failed',
  'stalled',
  'all_idle',
]);

function sameTypeSet(types, reference) {
  const unique = new Set((Array.isArray(types) ? types : []).map(toText).filter(Boolean));
  return unique.size === reference.length && reference.every((type) => unique.has(type));
}

/**
 * The events a stored subscription takes. A list that is exactly the old
 * default (any order, no more, no less) was the default, not a choice, and
 * means today's; any other list is what the watcher named and stays. Read,
 * never written back: applying it twice changes nothing, and the stored row
 * is as it was should an older relay read it again.
 */
export function effectiveRelayEventTypes(types) {
  const list = Array.isArray(types) ? types.map(toText).filter(Boolean) : [];
  return isLegacyDefaultRelayEventTypes(list) || sameTypeSet(list, RELAY_EVENT_PRE_BOARD_DEFAULT_TYPES)
    ? [...RELAY_EVENT_DEFAULT_TYPES]
    : list;
}

/** Whether a list is exactly the old default as a set (any order, repeats ignored). */
export function isLegacyDefaultRelayEventTypes(types) {
  return sameTypeSet(types, RELAY_EVENT_LEGACY_DEFAULT_TYPES);
}

/**
 * Whether a subscription's `events` take this event: its type named, a
 * question_answered under question_asked (the answer to a question it was
 * told of), or a task_finished of anything but a shell command under
 * subagent_finished.
 */
export function relayEventTypesTake(types, event) {
  const list = Array.isArray(types) ? types : [];
  const type = toText(event?.type);
  if (list.includes(type)) return true;
  if (type === RELAY_EVENT_QUESTION_ANSWERED_TYPE) return list.includes('question_asked');
  return type === 'task_finished'
    && list.includes(RELAY_EVENT_SUBAGENT_FINISHED_TYPE)
    && toText(event?.detail?.kind) !== 'shell';
}

// Never held back: not by the 30 s coalescing, not by the digest past the
// hourly cap (they still count toward it). An answer is a decision the
// asking session may be waiting for.
// A storage hold too: what a watcher would send there is refused until it resumes.
export const RELAY_EVENT_URGENT_TYPES = Object.freeze(['question_asked', 'question_answered', 'error', RELAY_EVENT_STORAGE_HOLD_TYPE]);

export const RELAY_EVENT_SCOPES = Object.freeze(['sessions', 'all']);

export const RELAY_EVENT_LIMITS = Object.freeze({
  coalesceMs: 30_000,
  wakesPerHour: 20,
  digestIntervalMs: 10 * 60_000,
  stalledMinutesDefault: 15,
  stalledMinutesMin: 1,
  stalledMinutesMax: 24 * 60,
  heartbeatMinutesMin: 1,
  heartbeatMinutesMax: 24 * 60,
  // Per subscription: a digest of its non-urgent events every N minutes,
  // and the session ids an "all" subscription leaves out.
  digestMinutesMin: 1,
  digestMinutesMax: 24 * 60,
  excludeMax: 50,
  matchMaxChars: 200,
  sessionsMax: 50,
  activeSubscriptionsPerWatcher: 20,
  previewChars: 300,
  questionChars: 500,
  answerChars: 2000,
  optionsMax: 8,
  linesPerMessage: 40,
  // Across paired relays. The watching relay asks the watched one for new
  // events this often while it holds subscriptions there, less often while
  // it gets no answer; a link without an answer for remoteGapMs counts as
  // lost, and what was kept meanwhile comes as one replayed row.
  remotePollMs: 5_000,
  remotePollFailingMs: 30_000,
  remoteGapMs: 60_000,
  remotePullBatch: 200,
  // What the watched relay keeps for a watching relay that does not fetch:
  // per subscription the newest remoteKeepEvents events (questions and
  // errors kept longest), none older than remoteKeepDays; a subscription
  // nobody fetched for remoteKeepDays ends.
  remoteKeepEvents: 500,
  remoteKeepDays: 7,
  remoteSubscriptionsPerRelay: 100,
  // Late replies: an open prompt is checked for up to lateReplyKeepDays (by
  // RELAY_EVENT_LATE_REPLY_CADENCE), every lateReplyPassMs at most
  // lateReplyRowsPerPass rows with one read per session, at most
  // lateReplyReadsPerRelay reads to one paired relay and
  // lateReplyReadsInFlight at once (lateReplyReadsInFlightPerRelay to one
  // paired relay). A reply of at most lateReplyAckChars ack words rides
  // along with the next event message, or goes after lateReplyRideKeepMs.
  lateReplyKeepDays: 7,
  lateReplyPassMs: 15_000,
  lateReplyRowsPerPass: 50,
  lateReplyReadsPerRelay: 10,
  lateReplyReadsInFlight: 4,
  lateReplyReadsInFlightPerRelay: 2,
  lateReplySeenMax: 200,
  lateReplyAckChars: 80,
  lateReplyRideKeepMs: 24 * 60 * 60_000,
});

// When an open prompt is checked next, by its age: toward a paired relay
// often while it is young; on this relay the end of the target's turn
// nudges the check, so the cadence is only a fallback. Older than the last
// step, the prompt is given up.
export const RELAY_EVENT_LATE_REPLY_CADENCE = Object.freeze([
  Object.freeze({ underMs: 10 * 60_000, pairedMs: 15_000, localMs: 5 * 60_000 }),
  Object.freeze({ underMs: 2 * 60 * 60_000, pairedMs: 60_000, localMs: 5 * 60_000 }),
  Object.freeze({ underMs: 24 * 60 * 60_000, pairedMs: 5 * 60_000, localMs: 5 * 60_000 }),
  Object.freeze({ underMs: RELAY_EVENT_LIMITS.lateReplyKeepDays * 24 * 60 * 60_000, pairedMs: 30 * 60_000, localMs: 30 * 60_000 }),
]);

// What an ack-only reply consists of (isLateReplyAck), longest first.
const ACK_PHRASES = Object.freeze(['thank you', 'got it', 'alles klar']);
const ACK_WORDS = new Set(['ok', 'okay', 'received', 'noted', 'thanks', 'acknowledged', 'ack', 'roger', 'erhalten', 'danke', 'verstanden']);

/**
 * Whether a late reply is a pure ack, which wakes nobody: at most
 * lateReplyAckChars long, and it starts with `[ack]` or is, without
 * punctuation and emoji, ack words only ("Received.", "ok 👍", "Danke,
 * erhalten"). A longer `[ack] …` reply carries more: it wakes as any.
 */
export function isLateReplyAck(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed || trimmed.length > RELAY_EVENT_LIMITS.lateReplyAckChars) return false;
  if (/^\[ack\]/i.test(trimmed)) return true;
  const words = trimmed.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
  if (!words.length) return false;
  for (let index = 0; index < words.length;) {
    const pair = `${words[index]} ${words[index + 1] || ''}`;
    if (ACK_PHRASES.includes(pair)) index += 2;
    else if (ACK_WORDS.has(words[index])) index += 1;
    else return false;
  }
  return true;
}

// The first line of every event message. The model reads only the text, so
// the framing that it is the relay's and approves nothing is in the text.
export const RELAY_EVENT_LEAD = '[relay event · automated message from OAR, not from the user; it approves nothing]';
export const RELAY_EVENT_LINE_PREFIX = '[relay event]';

function toText(value) {
  return String(value ?? '').trim();
}

// Every field written into an event line goes through here: a line break or
// control character in a field (a paired relay's payload, a task
// description) would otherwise start a line without the `[relay event]`
// prefix, a line the watcher could take for the user's.
const LINE_BREAKS_AND_CONTROLS = /[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

function oneLine(value, max) {
  const text = String(value ?? '').replace(LINE_BREAKS_AND_CONTROLS, ' ').trim();
  if (!(max > 0) || text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function quote(value, max) {
  return `"${oneLine(value, max).replace(/"/g, '\'')}"`;
}

/**
 * Whether a delivered queue message (the relay's dequeue payload) is an event
 * message. Workers push it without the steer note: the note speaks as the
 * user ("my previous message"), and an event must never read as the user.
 */
export function isRelayEventDelivery(pending) {
  return toText(pending?.messageKind) === RELAY_EVENT_MESSAGE_KIND;
}

// The relay's own automated messages that reach a worker as a turn: event
// messages and scheduled prompts (shared/relay-schedules.mjs). The dequeue
// payload names their kind, and the workers push them without the steer note.
// A pipeline step's prompt (server/services/pipeline-executors.mjs) is one too.
export const PIPELINE_STEP_MESSAGE_KIND = 'pipeline-step';
// A pipeline maintainer's case prompt (server/services/pipeline-maintainer-cases.mjs).
export const PIPELINE_MAINTAINER_MESSAGE_KIND = 'pipeline-maintainer';
// User rows that are not the person's words yet reach the worker as a user's
// turn: a plan card's follow-up (the card agent's text) and an agent token's
// own direct send (a host script). Pipeline carry labels them.
export const BOARD_FOLLOWUP_MESSAGE_KIND = 'board-followup';
export const HOST_SCRIPT_MESSAGE_KIND = 'host-script';
export const RELAY_AUTOMATED_MESSAGE_KINDS = Object.freeze([RELAY_EVENT_MESSAGE_KIND, RELAY_SCHEDULE_MESSAGE_KIND, PIPELINE_STEP_MESSAGE_KIND, PIPELINE_MAINTAINER_MESSAGE_KIND]);

export function isRelayAutomatedMessageKind(kind) {
  return RELAY_AUTOMATED_MESSAGE_KINDS.includes(toText(kind));
}

/** Whether a delivered queue message is one of the relay's automated messages (isRelayEventDelivery's wider sibling). */
export function isRelayAutomatedDelivery(pending) {
  return isRelayAutomatedMessageKind(pending?.messageKind);
}

/** Any type an event message can carry, the heartbeat included. */
export function isRelayEventType(type) {
  return ALL_EVENT_TYPES.includes(toText(type));
}

export function isUrgentRelayEventType(type) {
  return RELAY_EVENT_URGENT_TYPES.includes(toText(type));
}

/**
 * A subscription's `match`: a regular expression (case-insensitive) tried on
 * a turn_end reply text or a task summary. `{ ok:true, regex }`, or
 * `{ ok:false, error }` for a pattern that is too long or does not compile.
 */
export function compileRelayEventMatch(pattern) {
  const source = String(pattern ?? '');
  if (!source.trim()) return { ok: true, regex: null };
  if (source.length > RELAY_EVENT_LIMITS.matchMaxChars) {
    return { ok: false, error: `match is longer than ${RELAY_EVENT_LIMITS.matchMaxChars} characters` };
  }
  try {
    return { ok: true, regex: new RegExp(source, 'i') };
  } catch (error) {
    return { ok: false, error: `match is not a valid regular expression: ${oneLine(error?.message || error, 120)}` };
  }
}

// ─── Quiet hours ─────────────────────────────────────────────────────────────
//
// A subscription's `quiet_hours` is `{ from: "23:00", to: "06:00", tz }`: a
// window of local wall-clock time in an IANA time zone, which may cross
// midnight. Non-urgent events that fall in it are held until it ends.

const CLOCK_PATTERN = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** Minutes after midnight of "HH:MM" (or "H:MM"), or null. */
export function relayEventClockMinutes(value) {
  const match = CLOCK_PATTERN.exec(toText(value));
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function clockText(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** The canonical name of an IANA time zone this runtime knows, or ''. */
export function canonicalRelayEventTimeZone(value) {
  const tz = toText(value);
  if (!tz || tz.length > 64) return '';
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

/**
 * A `quiet_hours` value checked: `{ ok: true, value }` with `{ from, to, tz }`
 * as "HH:MM" and the zone's canonical name, `{ ok: true, value: null }` when
 * there is none, `{ ok: false, error }` otherwise. Takes the object or its
 * JSON text.
 */
export function normalizeRelayEventQuietHours(input) {
  if (input === undefined || input === null || input === false || (typeof input === 'string' && !input.trim())) return { ok: true, value: null };
  let value = input;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return { ok: false, error: 'quiet_hours must be an object: {"from":"23:00","to":"06:00","tz":"Europe/Berlin"}' };
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'quiet_hours must be an object: {"from":"23:00","to":"06:00","tz":"Europe/Berlin"}' };
  }
  // Some providers send every property of the schema, an unused one empty.
  if (['from', 'to', 'tz'].every((key) => !toText(value[key]))) return { ok: true, value: null };
  const from = relayEventClockMinutes(value.from);
  const to = relayEventClockMinutes(value.to);
  if (from === null || to === null) return { ok: false, error: 'quiet_hours from and to must be times of day as "HH:MM" (00:00 to 23:59)' };
  if (from === to) return { ok: false, error: 'quiet_hours from and to must differ' };
  if (!toText(value.tz)) return { ok: false, error: 'quiet_hours needs tz, an IANA time zone such as "Europe/Berlin"' };
  const tz = canonicalRelayEventTimeZone(value.tz);
  if (!tz) return { ok: false, error: `quiet_hours tz "${oneLine(value.tz, 64)}" is not an IANA time zone (for example "Europe/Berlin", "America/New_York", "UTC")` };
  return { ok: true, value: { from: clockText(from), to: clockText(to), tz } };
}

/** "23:00–06:00 Europe/Berlin" */
export function relayEventQuietHoursText(quiet) {
  return `${oneLine(quiet?.from, 5)}–${oneLine(quiet?.to, 5)} ${oneLine(quiet?.tz, 64)}`.trim();
}

const DAY_MS = 24 * 60 * 60_000;

function minuteFloor(ms) {
  return Math.floor(ms / 60_000) * 60_000;
}

const zoneFormatters = new Map();

function zoneFormatter(tz) {
  let formatter = zoneFormatters.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    zoneFormatters.set(tz, formatter);
  }
  return formatter;
}

/** The wall clock in `tz` at instant `ms`, as the UTC timestamp of the same digits. */
function wallClock(ms, tz) {
  const parts = {};
  for (const part of zoneFormatter(tz).formatToParts(new Date(ms))) parts[part.type] = Number(part.value);
  return Date.UTC(parts.year, parts.month - 1, parts.day, (parts.hour || 0) % 24, parts.minute || 0);
}

function insideWindow(minute, from, to) {
  return from < to ? minute >= from && minute < to : minute >= from || minute < to;
}

function wallMinute(wall) {
  const date = new Date(wall);
  return date.getUTCHours() * 60 + date.getUTCMinutes();
}

/**
 * When the quiet window that instant `ms` falls in ends (epoch ms), or null
 * when `ms` is outside it (or the value is not a valid window). The clock
 * changes: where the clocks go back and `to` comes twice, the window ends
 * the first time and is not entered again in the repeated hour; where `to`
 * falls in the hour the clocks skip, it ends the moment they jump. A known
 * limit: a `from` inside the repeated hour starts the window on the first
 * pass, and on the second pass the minutes before `from` read as outside.
 */
export function relayEventQuietWindowEnd(quiet, ms) {
  const from = relayEventClockMinutes(quiet?.from);
  const to = relayEventClockMinutes(quiet?.to);
  const tz = canonicalRelayEventTimeZone(quiet?.tz);
  if (from === null || to === null || from === to || !tz || !Number.isFinite(ms)) return null;
  const wall = wallClock(ms, tz);
  const minute = wallMinute(wall);
  if (!insideWindow(minute, from, to)) return null;
  const day = Date.UTC(new Date(wall).getUTCFullYear(), new Date(wall).getUTCMonth(), new Date(wall).getUTCDate());
  // Past midnight's side of a window that crosses it ends today, else tomorrow.
  const target = day + (from > to && minute >= from ? DAY_MS : 0) + to * 60_000;
  // The instants whose local time reads `target`, under the offsets in force
  // around it; the earliest is the end. Already past it, `ms` is in the
  // repeated hour after the window ended: outside.
  const offsets = new Set([-DAY_MS, 0, DAY_MS].map((shift) => wallClock(target + shift, tz) - minuteFloor(target + shift)));
  const ends = [...offsets]
    .map((offset) => target - offset)
    .filter((instant) => wallClock(instant, tz) === target)
    .sort((a, b) => a - b);
  if (ends.length) return ends[0] > ms ? ends[0] : null;
  // `to` does not exist that day (the clocks skip it): the first minute
  // outside the window.
  for (let instant = minuteFloor(ms) + 60_000; instant <= ms + 2 * DAY_MS; instant += 60_000) {
    if (!insideWindow(wallMinute(wallClock(instant, tz)), from, to)) return instant;
  }
  return null;
}

/** The text a `match` is tried on, or null when the event has none. */
export function relayEventMatchText(event) {
  const detail = event?.detail || {};
  if (event?.type === 'turn_end') return String(detail.replyText ?? detail.preview ?? '');
  if (event?.type === 'task_finished' || event?.type === 'task_failed') {
    return [detail.description, detail.summary].map(toText).filter(Boolean).join('\n');
  }
  if (event?.type === 'board_settled') {
    return [detail.action, detail.actionLabel, detail.title].map(toText).filter(Boolean).join('\n');
  }
  if (event?.type === RELAY_EVENT_BOT_MESSAGE_RECEIVED_TYPE) return String(detail.text ?? detail.preview ?? '');
  return null;
}

function isRemoteEvent(event) {
  const id = toText(event?.relay?.id);
  return !!id && id !== 'self';
}

/** The name a paired relay's lines start with: no quotes, no separator dots. */
function relayDisplayName(event) {
  return oneLine(event?.relay?.name || event?.relay?.id, 60).replace(/["·]+/g, ' ').replace(/\s+/g, ' ').trim() || 'paired relay';
}

/** `[relay event] ` for this relay's sessions, `[relay event] lab-relay · ` for a paired relay's. */
function linePrefix(event) {
  return isRemoteEvent(event)
    ? `${RELAY_EVENT_LINE_PREFIX} ${relayDisplayName(event)} · `
    : `${RELAY_EVENT_LINE_PREFIX} `;
}

function sessionLabel(event) {
  // Parentheses are the id's own delimiters in the line.
  const id = oneLine(event?.session?.id, 80).replace(/[()]/g, '');
  const title = oneLine(event?.session?.title, 80) || 'untitled';
  return `session ${quote(title, 80)} (${id})`;
}

function minutesBetween(from, to) {
  const start = Date.parse(String(from || ''));
  const end = Date.parse(String(to || ''));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return Math.max(0, Math.round((end - start) / 60_000));
}

function taskOutcome(detail) {
  const kind = oneLine(detail.kind, 40) || 'task';
  const parts = [kind];
  const exitCode = Number.isInteger(detail.exitCode) ? detail.exitCode : null;
  const status = oneLine(detail.status, 40);
  if (exitCode !== null) parts.push(`exit ${exitCode}`);
  else if (status === 'completed' && detail.statusReported !== false) parts.push('exit ok');
  else if (status === 'completed') parts.push('ended, outcome not reported');
  else if (status) parts.push(status);
  return parts.join(', ');
}

/** `2026-10-20 14:05 UTC`, or '' for a time that does not parse. */
function utcMinute(value) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '';
}

// The end of a relay_restarted line: what the agent should do, and the loop
// guard said up front (services/relay-event-service.mjs noteRelayStarted).
export const RELAY_RESTARTED_ADVICE = 'Timers and jobs your CLI scheduled before may be gone: check what you were waiting for and carry on. '
  + 'A restart requested while this turn runs does not wake you again.';

function relayRestartedLine(prefix, detail) {
  const startedAt = utcMinute(detail.startedAt);
  const stoppedAt = utcMinute(detail.stoppedAt);
  const requestedAt = utcMinute(detail.requestedAt);
  const since = `${prefix}${RELAY_EVENT_RELAY_RESTARTED_TYPE}: the relay runs again${startedAt ? ` since ${startedAt}` : ''}`;
  if (detail.stop !== 'requested' && detail.stop !== 'stopped') {
    // No record: a crash, a forced stop (on Windows a supervisor's stop ends
    // the process without its signal handler) or a reboot.
    return `${since}; the relay did not record how it stopped (for example a crash, a forced stop or a reboot). ${RELAY_RESTARTED_ADVICE}`;
  }
  let how;
  if (detail.stop === 'requested') {
    const action = oneLine(detail.action, 20) === 'shutdown' ? 'shutdown' : 'restart';
    const by = oneLine(detail.requestedBy, 80);
    const reason = oneLine(detail.reason, 140);
    how = `after a ${action} requested${by ? ` by ${quote(by, 80)}` : ''}${requestedAt ? ` at ${requestedAt}` : ''}`
      + `${reason ? ` (reason ${quote(reason, 140)})` : ''}`;
  } else {
    const reason = oneLine(detail.reason, 140);
    how = `after it was stopped${reason ? ` (${reason.replace(/[()]/g, '')})` : ''}${stoppedAt ? ` at ${stoppedAt}` : ''}`;
  }
  return `${since}, ${how}. ${RELAY_RESTARTED_ADVICE}`;
}

// The storage hold's cause in plain words (the browser's banner says the same).
const STORAGE_HOLD_CAUSES = Object.freeze({
  'sqlite-full': 'database writes fail (SQLITE_FULL)',
  'sqlite-cantopen': 'the database cannot open a file (SQLITE_CANTOPEN)',
  'sqlite-ioerr': 'database writes fail with an I/O error (SQLITE_IOERR)',
  'low-space': 'the disk with the database is nearly full',
  preflight: 'the test write at the start failed',
});

/**
 * The cause taken apart, for a text in another language: `kind` is
 * 'freeMb' (with `free` in MB), 'known' (`key` one of the causes above),
 * 'other' (`short`, the cause clipped) or 'unknown'.
 */
export function storageHoldCauseParts(cause, freeBytes = null) {
  const key = toText(cause);
  const free = Number.isFinite(Number(freeBytes)) && freeBytes !== null && freeBytes !== '' ? Math.max(0, Math.floor(Number(freeBytes) / (1024 * 1024))) : null;
  if (key === 'low-space' && free !== null) return { kind: 'freeMb', key, free };
  if (Object.hasOwn(STORAGE_HOLD_CAUSES, key)) return { kind: 'known', key };
  return key ? { kind: 'other', key, short: oneLine(key, 40) } : { kind: 'unknown', key };
}

/** "the disk with the database has 12 MB free" or the cause's words; '' for none. */
export function storageHoldCauseText(cause, freeBytes = null) {
  const parts = storageHoldCauseParts(cause, freeBytes);
  if (parts.kind === 'freeMb') return `the disk with the database has ${parts.free} MB free`;
  if (parts.kind === 'known') return STORAGE_HOLD_CAUSES[parts.key];
  return parts.kind === 'other' ? `storage error (${parts.short})` : 'storage error';
}

function storageHoldLine(prefix, event, detail) {
  const where = isRemoteEvent(event) ? `relay ${quote(relayDisplayName(event), 60)}` : 'this relay';
  const since = utcMinute(detail.since);
  const cause = storageHoldCauseText(detail.cause, detail.freeBytes);
  if (toText(detail.state) === 'resumed') {
    return `${prefix}${RELAY_EVENT_STORAGE_HOLD_TYPE}: ${where} resumed: its storage hold${since ? ` from ${since}` : ''} is over (the cause was: ${cause}). It takes new work again.`;
  }
  return `${prefix}${RELAY_EVENT_STORAGE_HOLD_TYPE}: ${where} is on hold${since ? ` since ${since}` : ''}: ${cause}. Nothing new is accepted there (prompts, sessions, schedules and runs answer RELAY_STORAGE_HOLD); reading works. Wait for storage_hold resumed before you send.`;
}

/** `14:05Z`, or '' for a time that does not parse. */
function utcClock(value) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(11, 16)}Z` : '';
}

// A reply's own line breaks stay, each line under the prefix (and `> `), so
// no line of it reads as one of the user's; other control characters go.
const IN_LINE_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g;

function quotedLines(text) {
  return String(text ?? '').split(/\r\n|\r|\n/).map((line) => `${RELAY_EVENT_LINE_PREFIX} > ${line.replace(IN_LINE_CONTROLS, ' ')}`.trimEnd());
}

// The head line of a late reply that carries no reply text says why.
const LATE_REPLY_WITHOUT_TEXT = Object.freeze({
  stopped: 'its turn was stopped before it answered',
  cancelled: 'it got no reply there (cancelled or removed)',
  gone: 'that session or the prompt is gone there',
});

/**
 * A late reply (services/relay-event-service.mjs recordLateReply): the head
 * line, the outcome's note, the reply as a wait returns it (whole: up to
 * 8,000 characters, middle-clipped), the images it made. An ack is one line.
 */
function lateReplyLines(event, detail) {
  const id = oneLine(event?.session?.id, 80).replace(/[()]/g, '');
  const from = `session ${quote(event?.session?.title || 'untitled', 80)} (${id})${isRemoteEvent(event) ? ` on relay ${quote(relayDisplayName(event), 60)}` : ''}`;
  const sent = utcClock(detail.sentAt);
  const prompt = `your prompt ${oneLine(detail.messageId, 80)}${sent ? ` of ${sent}` : ''}`;
  const head = `${RELAY_EVENT_LINE_PREFIX} ${RELAY_EVENT_LATE_REPLY_TYPE}:`;
  if (detail.ack === true) return `${head} ack from ${from} to ${prompt}: ${quote(detail.reply, RELAY_EVENT_LIMITS.lateReplyAckChars)}`;
  const status = oneLine(detail.status, 20) || 'done';
  const reply = String(detail.reply ?? '');
  const what = LATE_REPLY_WITHOUT_TEXT[status]
    || (status === 'failed' ? 'its turn failed; the failure text follows' : (reply.trim() ? 'its reply follows' : 'its turn ended without a reply here'));
  const lines = [`${head} late reply from ${from} to ${prompt}: ${what}; you were no longer waiting for it. Your reply to this message reaches nobody: to answer, use relay_tool send.`];
  const note = oneLine(detail.note, 600);
  if (note) lines.push(`${RELAY_EVENT_LINE_PREFIX} note: ${note}`);
  if (reply.trim()) lines.push(...quotedLines(reply));
  for (const image of (Array.isArray(detail.images) ? detail.images : []).slice(0, 8)) {
    const size = Number(image?.width) > 0 && Number(image?.height) > 0 ? ` (${Number(image.width)}x${Number(image.height)})` : '';
    lines.push(`${RELAY_EVENT_LINE_PREFIX} image: ${oneLine(image?.path, 400)}${size}`);
  }
  return lines.join('\n');
}

/**
 * The queued project updates of one drained queue (relay-event-service.mjs
 * recordProjectOutbox): ids, keys, states, codes and the outbox's fixed
 * reasons only.
 */
function projectOutboxLine(event, detail) {
  // A new project's queue (`key:<key>`) has a key and no id.
  const queue = oneLine(detail.projectId, 80).replace(/[()]/g, '');
  const byKey = queue.startsWith('key:') ? queue.slice(4) : '';
  const key = oneLine(detail.projectKey, 80) || byKey;
  const id = byKey ? '' : queue;
  const project = key ? `project ${quote(key, 80)}${id ? ` (${id})` : ''}` : `project ${id || 'unknown'}`;
  // The link a new session inherited, dropped on its home's answer or waiting for the owner (project-link-gate.mjs).
  const link = (Array.isArray(detail.rows) ? detail.rows : []).find((row) => oneLine(row?.action, 40) === 'session_link');
  if (link) {
    const linked = oneLine(link.sessionId, 80).replace(/[()]/g, '');
    const where = `on relay ${quote(relayDisplayName(event), 60)}`;
    if (oneLine(link.outcome, 20) === 'waiting') {
      return `${RELAY_EVENT_LINE_PREFIX} ${RELAY_EVENT_PROJECT_OUTBOX_TYPE}: waiting for the owner of paused ${project} ${where}: this session inherited its link to the project, and its project calls wait until the owner answers the card. Nothing is lost; try the call again later.`;
    }
    if (linked && linked === oneLine(event?.session?.id, 80)) {
      return `${RELAY_EVENT_LINE_PREFIX} ${RELAY_EVENT_PROJECT_OUTBOX_TYPE}: the link to ${project} ${where} that this session inherited was dropped (${oneLine(link.code, 60) || 'refused'}): this session goes on without a project, and its usage is not counted under it.`;
    }
    return `${RELAY_EVENT_LINE_PREFIX} ${RELAY_EVENT_PROJECT_OUTBOX_TYPE}: session ${oneLine(link.sessionId, 80).replace(/[()]/g, '') || 'unknown'} inherited this session's link to ${project} on relay ${quote(relayDisplayName(event), 60)}, and it was dropped (${oneLine(link.code, 60) || 'refused'}): that session goes on without a project, and its usage is not counted under it.`;
  }
  const rows = (Array.isArray(detail.rows) ? detail.rows : []).slice(0, 20).map((row) => {
    const sliceKey = oneLine(row?.sliceKey, 80);
    const sliceId = oneLine(row?.sliceId, 80).replace(/[()]/g, '');
    const slice = sliceKey ? ` slice ${sliceKey}${sliceId ? ` (${sliceId})` : ''}` : (sliceId ? ` slice ${sliceId}` : '');
    const state = oneLine(row?.state, 20);
    const outcome = oneLine(row?.outcome, 20) || 'settled';
    const code = oneLine(row?.code, 60);
    const reason = oneLine(row?.reason, 120);
    const how = outcome === 'applied'
      ? `applied${row?.duplicate ? ' (it had been applied already)' : ''}`
      : `${outcome}${code ? ` ${code}` : ''}${reason ? ` (${reason})` : ''}`;
    return `${oneLine(row?.action, 40) || 'update'}${slice}${state ? ` to ${state}` : ''} (write ${oneLine(row?.writeId, 80) || '?'}) → ${how}`;
  });
  return `${RELAY_EVENT_LINE_PREFIX} ${RELAY_EVENT_PROJECT_OUTBOX_TYPE}: the updates this session queued for ${project} on relay ${quote(relayDisplayName(event), 60)} while it did not answer: ${rows.join('; ') || 'none'}.`;
}

// What a session did on a slice the owner marked verified by hand.
const PROJECT_VERIFIED_ROLES = Object.freeze({ implemented: 'implemented it', claimed: 'held its claim', proposed: 'asked the owner to verify it' });

/**
 * The owner's answer to a session's verification (relay-event-service.mjs
 * recordProjectVerification): ids, keys, the decision, the slice's state and
 * version, and the owner's note clipped; never the agent's own note. With
 * `byHand`, the owner's "Mark verified…" of a slice the session worked on.
 */
function projectVerificationLine(detail) {
  const id = (value) => oneLine(value, 80).replace(/[()]/g, '');
  const sliceKey = oneLine(detail.sliceKey, 80);
  const slice = `slice ${sliceKey ? `${quote(sliceKey, 80)} (${id(detail.sliceId)})` : id(detail.sliceId) || 'unknown'}`;
  const projectKey = oneLine(detail.projectKey, 80);
  const project = `project ${projectKey ? `${quote(projectKey, 80)} (${id(detail.projectId)})` : id(detail.projectId) || 'unknown'}`;
  const verified = oneLine(detail.decision, 20) === 'verify';
  const version = Number.isInteger(detail.version) ? ` (version ${detail.version})` : '';
  const state = oneLine(detail.state, 20) || (verified ? 'verified' : 'in_progress');
  const note = oneLine(detail.ownerNote, PROJECT_VERIFICATION_NOTE_CHARS);
  if (detail.byHand === true) {
    // The owner's "Mark verified…" (project-reopen-notice.mjs): what this session did on the slice.
    const roles = (Array.isArray(detail.roles) ? detail.roles : []).filter((role) => Object.hasOwn(PROJECT_VERIFIED_ROLES, role)).map((role) => PROJECT_VERIFIED_ROLES[role]);
    const overridden = ['missing', 'not_on_target'].includes(detail.overridden) ? ` The commit check answered ${detail.overridden}; the owner verified it anyway.` : '';
    return `${RELAY_EVENT_LINE_PREFIX} ${RELAY_EVENT_PROJECT_VERIFICATION_TYPE}: the owner marked ${slice} of ${project} verified by hand`
      + `${roles.length ? ` (this session ${roles.join(' and ')})` : ''}; the slice is now ${state}${version}.${overridden}`
      + `${note ? ` The owner's note: ${quote(note, PROJECT_VERIFICATION_NOTE_CHARS)}` : ''}`;
  }
  return `${RELAY_EVENT_LINE_PREFIX} ${RELAY_EVENT_PROJECT_VERIFICATION_TYPE}: the owner ${verified ? 'verified' : 'rejected'} `
    + `the verification ${id(detail.verificationId) || '?'} this session asked for on ${slice} of ${project}; the slice is now ${state}${version}.`
    + `${note ? ` The owner's note: ${quote(note, PROJECT_VERIFICATION_NOTE_CHARS)}` : ''}`;
}

const PROJECT_CHANGED_BY = Object.freeze({
  owner: 'by the owner',
  home_agent: 'by an agent on the project\'s home relay',
  paired_agent: 'by an agent on a paired relay',
  relay: 'by the relay',
});

/**
 * A change of a project (services/project-changed-events.mjs): keys, ids,
 * the old and the new state (or milestone key) and the actor class only; no
 * title, note or name.
 */
// Bidi controls and zero-width characters too: a paired relay's detail must
// not reorder or hide what the line says.
const FORMAT_CHARS = /[\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

function projectChangedLine(prefix, detail) {
  const plain = (value) => String(value ?? '').replace(FORMAT_CHARS, ' ');
  const id = (value) => oneLine(plain(value), 80).replace(/[()]/g, '');
  const named = (what, key, value) => {
    const shown = oneLine(plain(key), 80);
    return `${what} ${shown ? `${quote(shown, 80)}${id(value) ? ` (${id(value)})` : ''}` : id(value) || 'unknown'}`;
  };
  const state = (value) => oneLine(value, 20).replace(/[^a-z_]/g, '') || '?';
  const change = oneLine(detail.change, 20);
  let what;
  if (change === 'slice_state') what = `${named('slice', detail.sliceKey, detail.sliceId)} ${state(detail.from)} → ${state(detail.to)}`;
  // Milestone keys, not states: named(), never state().
  else if (change === 'slice_moved') {
    what = `${named('slice', detail.sliceKey, detail.sliceId)} moved from ${named('milestone', detail.from, '')} to ${named('milestone', detail.milestoneKey || detail.to, detail.milestoneId)}`;
  } else if (change === 'milestone_closed') what = `${named('milestone', detail.milestoneKey, detail.milestoneId)} closed`;
  else if (change === 'release_closed') {
    const version = oneLine(plain(detail.releaseVersion), 40);
    what = `${named('release group', detail.releaseKey, detail.releaseGroupId)} released${version ? ` as ${quote(version, 40)}` : ''}`;
  }
  else if (change === 'paused' || change === 'resumed') what = `${change} (${state(detail.from)} → ${state(detail.to)})`;
  else if (change === 'deleted') what = 'deleted';
  else if (change === 'moved') what = `moved to relay ${id(detail.toRelayId) || 'unknown'}`;
  else if (Number.isSafeInteger(detail.count) && detail.count > 0) what = `has ${detail.count} more new warning${detail.count === 1 ? '' : 's'}`;
  else {
    const kind = oneLine(plain(detail.warning), 40).replace(/[^a-z_]/g, '');
    what = `warning${kind ? ` ${kind}` : ''}${detail.sliceKey || detail.sliceId ? ` on ${named('slice', detail.sliceKey, detail.sliceId)}` : ''}`;
  }
  const by = PROJECT_CHANGED_BY[oneLine(detail.actor, 20)] || 'by someone';
  const ended = PROJECT_CHANGED_LAST_KINDS.includes(change) ? '; this subscription has ended' : '';
  return `${prefix}${RELAY_EVENT_PROJECT_CHANGED_TYPE}: ${named('project', detail.projectKey, detail.projectId)} ${what}, ${by}${ended}`;
}

/**
 * An edge of a pipeline's run or step (services/pipeline-changed-events.mjs):
 * ids, keys, the change, the old and the new state and the actor class only.
 */
function pipelineChangedLine(prefix, type, detail) {
  const plain = (value) => String(value ?? '').replace(FORMAT_CHARS, ' ');
  const id = (value) => oneLine(plain(value), 80).replace(/[()]/g, '');
  const word = (value) => oneLine(value, 40).replace(/[^a-z_]/g, '');
  const key = oneLine(plain(detail.pipelineKey), 80);
  const pipeline = `pipeline ${key ? `${quote(key, 80)}${id(detail.pipelineId) ? ` (${id(detail.pipelineId)})` : ''}` : id(detail.pipelineId) || 'unknown'}`;
  const change = word(detail.change) || 'changed';
  if (PIPELINE_CHANGED_LAST_KINDS.includes(change)) {
    return `${prefix}${type}: ${pipeline} deleted${detail.actor ? ` by ${word(detail.actor) || 'someone'}` : ''}; this subscription has ended`;
  }
  const seq = Number.isSafeInteger(detail.runSeq) ? ` #${detail.runSeq}` : '';
  const run = `run${seq}${id(detail.runId) ? ` (${id(detail.runId)})` : ''}`;
  const root = id(detail.rootRunId) && id(detail.rootRunId) !== id(detail.runId) ? ` of root run ${id(detail.rootRunId)}` : '';
  const step = id(detail.stepId)
    ? `, step ${id(detail.stepId)}${oneLine(plain(detail.segment), 80) ? ` of segment ${quote(oneLine(plain(detail.segment), 80), 80)}` : ''}`
      + `${oneLine(plain(detail.itemKey), 80) ? ` item ${quote(oneLine(plain(detail.itemKey), 80), 80)}` : ''}`
    : '';
  const states = word(detail.from) || word(detail.to) ? ` (${word(detail.from) || '?'} → ${word(detail.to) || '?'})` : '';
  const by = word(detail.actor) ? `, by ${word(detail.actor)}` : '';
  return `${prefix}${type}: ${pipeline} ${run}${root}${step}: ${change}${states}${by}`;
}

/**
 * A tab of a linked browser shared or no longer shared
 * (services/browser-tab-events.mjs): the link, the tab, its address, title
 * and site, the mode, and why it went. The title and the address are the
 * page's (or a paired relay's) text: one line each, clipped, quoted.
 */
function browserTabLine(prefix, type, detail) {
  const plain = (value) => String(value ?? '').replace(FORMAT_CHARS, ' ');
  const id = (value) => oneLine(plain(value), 80).replace(/[()]/g, '');
  const tab = Number.isSafeInteger(detail.tabId) ? `tab ${detail.tabId}` : 'a tab';
  const title = oneLine(plain(detail.title), 120);
  const url = oneLine(plain(detail.url).replace(/[<>]/g, ''), 200);
  const site = oneLine(plain(detail.site), 80);
  const where = [title ? quote(title, 120) : '', url ? `<${url}>` : (site ? `on ${site}` : '')].filter(Boolean).join(' ');
  const link = id(detail.link);
  const of = `${tab}${where ? ` ${where}` : ''}${link ? ` of browser link ${link}` : ''}`;
  if (type === RELAY_EVENT_BROWSER_TAB_SHARED_TYPE) {
    const mode = oneLine(detail.mode, 10) === 'debug' ? 'debug' : 'look';
    return `${prefix}${type}: ${of} is shared (${mode})`;
  }
  const reason = oneLine(detail.reason, 20);
  const why = BROWSER_TAB_UNSHARED_REASONS.includes(reason) ? reason : 'closed';
  const said = {
    closed: 'the tab was closed or its sharing stopped',
    paused: 'its sharing was paused',
    expired: 'its sharing ran out',
    disconnected: 'the browser is not connected any more',
  }[why];
  return `${prefix}${type}: ${of} is no longer shared (${why}: ${said})`;
}

// What the session did on the slice, as a reopen's line says it.
const PROJECT_REOPENED_ROLES = Object.freeze({
  implemented: 'implemented',
  verified: 'booked verified',
  proposed: 'asked the owner to verify',
});

/**
 * The owner's Reopen of a slice the session worked on (relay-event-service.mjs
 * recordProjectReopened): keys, ids, the new state and version, what the
 * session did on it and the owner's note clipped. A paired relay's detail
 * comes this way too: bidi and zero-width characters go, every field is one
 * line.
 */
function projectReopenedLine(prefix, detail) {
  const plain = (value) => String(value ?? '').replace(FORMAT_CHARS, ' ');
  const id = (value) => oneLine(plain(value), 80).replace(/[()]/g, '');
  const named = (what, key, value) => {
    const shown = oneLine(plain(key), 80);
    return `${what} ${shown ? `${quote(shown, 80)}${id(value) ? ` (${id(value)})` : ''}` : id(value) || 'unknown'}`;
  };
  const state = oneLine(detail.state, 20).replace(/[^a-z_]/g, '');
  const version = Number.isSafeInteger(detail.version) ? ` (version ${detail.version})` : '';
  const roles = [...new Set((Array.isArray(detail.roles) ? detail.roles : []).map((role) => oneLine(role, 20))
    .filter((role) => Object.hasOwn(PROJECT_REOPENED_ROLES, role)).map((role) => PROJECT_REOPENED_ROLES[role]))];
  const now = state === 'implemented'
    ? `the slice is implemented again${version} and waits for a checker`
    : `the slice is in progress again${version}: its work is not done`;
  const note = oneLine(plain(detail.ownerNote), PROJECT_VERIFICATION_NOTE_CHARS);
  return `${prefix}${RELAY_EVENT_PROJECT_REOPENED_TYPE}: the owner reopened ${named('slice', detail.sliceKey, detail.sliceId)} of `
    + `${named('project', detail.projectKey, detail.projectId)}${roles.length ? `, which this session ${roles.join(' and ')}` : ''}; ${now}.`
    + `${note ? ` The owner's note: ${quote(note, PROJECT_VERIFICATION_NOTE_CHARS)}` : ''}`;
}

/**
 * A message a linked bot chat sent (services/bot-message-events.mjs): the
 * bot, how it came, the session it went to and the preview, one line.
 */
function botMessageLine(prefix, event, detail) {
  const plain = (value) => String(value ?? '').replace(FORMAT_CHARS, ' ');
  const id = (value) => oneLine(plain(value), 80).replace(/[()]/g, '');
  const name = oneLine(plain(detail.botName), 80);
  const kind = oneLine(detail.botKind, 20).replace(/[^a-z_]/g, '');
  const bot = `${kind ? `${kind} ` : ''}bot ${name ? `${quote(name, 80)}${id(detail.botId) ? ` (${id(detail.botId)})` : ''}` : id(detail.botId) || 'unknown'}`;
  const how = oneLine(detail.input, 10) === 'button' ? 'a button press' : 'a message';
  const sessionId = id(detail.sessionId || event?.session?.id);
  const title = oneLine(plain(event?.session?.title), 80);
  const to = sessionId ? `, to session ${title ? `${quote(title, 80)} ` : ''}(${sessionId})` : ', to no session';
  const preview = oneLine(plain(detail.preview ?? detail.text), RELAY_EVENT_LIMITS.previewChars);
  return `${prefix}${RELAY_EVENT_BOT_MESSAGE_RECEIVED_TYPE}: ${how} from ${bot}${to}${preview ? `: ${quote(preview, RELAY_EVENT_LIMITS.previewChars)}` : ''}`;
}

/** One line of the event message, the watcher's to read (a late reply: several). */
export function formatRelayEventLine(event) {
  const type = oneLine(event?.type, 40);
  const detail = event?.detail && typeof event.detail === 'object' ? event.detail : {};
  const prefix = linePrefix(event);
  if (type === RELAY_EVENT_LATE_REPLY_TYPE) return lateReplyLines(event, detail);
  if (type === RELAY_EVENT_REPLY_UNDELIVERED_TYPE) {
    const id = oneLine(detail.watcherId, 80).replace(/[()]/g, '');
    const sent = utcClock(detail.sentAt);
    const reason = oneLine(detail.reason, 20) === 'deleted' ? 'deleted' : 'archived';
    return `${RELAY_EVENT_LINE_PREFIX} ${type}: your reply to session ${quote(detail.watcherTitle || 'untitled', 80)} (${id})${sent ? ` of ${sent}` : ''} reached nobody: that session was ${reason}.`;
  }
  if (type === RELAY_EVENT_PROJECT_OUTBOX_TYPE) return projectOutboxLine(event, detail);
  if (type === RELAY_EVENT_PROJECT_VERIFICATION_TYPE) return projectVerificationLine(detail);
  if (type === RELAY_EVENT_PROJECT_REOPENED_TYPE) return projectReopenedLine(prefix, detail);
  if (type === RELAY_EVENT_RELAY_RESTARTED_TYPE) return relayRestartedLine(prefix, detail);
  if (type === RELAY_EVENT_BOT_MESSAGE_RECEIVED_TYPE) return botMessageLine(prefix, event, detail);
  if (type === RELAY_EVENT_STORAGE_HOLD_TYPE) return storageHoldLine(prefix, event, detail);
  if (type === RELAY_EVENT_PROJECT_CHANGED_TYPE) return projectChangedLine(prefix, detail);
  if (RELAY_EVENT_PIPELINE_LEVEL_TYPES.includes(type)) return pipelineChangedLine(prefix, type, detail);
  if (RELAY_EVENT_BROWSER_LEVEL_TYPES.includes(type)) return browserTabLine(prefix, type, detail);
  if (type === RELAY_EVENT_LINK_LOST_TYPE) {
    const since = oneLine(detail.since, 40);
    return `${prefix}${type}: no answer from relay ${quote(relayDisplayName(event), 60)}${since ? ` since ${since}` : ''}; your subscriptions there saw nothing meanwhile`;
  }
  if (type === RELAY_EVENT_LINK_RESTORED_TYPE) {
    const minutes = minutesBetween(detail.since, event?.at);
    const kept = Number(detail.kept) || 0;
    const dropped = Number(detail.dropped) || 0;
    const parts = [`${prefix}${type}: relay ${quote(relayDisplayName(event), 60)} answers again${minutes !== null ? ` after ${minutes} min` : ''}`];
    parts.push(kept ? `${kept} event${kept === 1 ? '' : 's'} it kept meanwhile ${kept === 1 ? 'is' : 'are'} listed above` : 'nothing happened meanwhile');
    if (dropped) {
      parts.push(`${dropped} older event${dropped === 1 ? ' was' : 's were'} not kept (it keeps at most ${RELAY_EVENT_LIMITS.remoteKeepEvents} per subscription, for ${RELAY_EVENT_LIMITS.remoteKeepDays} days)`);
    }
    const ended = (Array.isArray(detail.ended) ? detail.ended : []).map((id) => oneLine(id, 80)).filter(Boolean);
    if (ended.length) parts.push(`subscription${ended.length === 1 ? '' : 's'} ${ended.join(', ')} ended there meanwhile`);
    return parts.join('; ');
  }
  if (type === 'all_idle') {
    const count = Number(detail.sessionCount);
    const set = detail.scope === 'all'
      ? 'any watched session'
      : `the ${Number.isFinite(count) && count > 0 ? `${count} ` : ''}watched session${count === 1 ? '' : 's'}`;
    return `${prefix}all_idle: no turn or task is running in ${set}`
      + (oneLine(detail.subscriptionId, 80) ? ` (subscription ${oneLine(detail.subscriptionId, 80)})` : '');
  }
  if (type === RELAY_EVENT_HEARTBEAT_TYPE) {
    const busy = (Array.isArray(detail.busy) ? detail.busy : [])
      .slice(0, 10)
      .map((entry) => `${quote(entry?.title || entry?.id || 'untitled', 60)} (${oneLine(entry?.what, 40) || 'busy'})`);
    const watched = detail.scope === 'all' ? 'all sessions' : `${Number(detail.sessionCount) || 0} session${Number(detail.sessionCount) === 1 ? '' : 's'}`;
    return `${prefix}heartbeat: still watching ${watched}`
      + (oneLine(detail.subscriptionId, 80) ? ` (subscription ${oneLine(detail.subscriptionId, 80)})` : '')
      + (busy.length ? `; working: ${busy.join(', ')}` : '');
  }
  const head = `${prefix}${sessionLabel(event)}: ${type}`;
  switch (type) {
    case 'question_asked': {
      const options = (Array.isArray(detail.options) ? detail.options : [])
        .map((option) => oneLine(option, 80))
        .filter(Boolean)
        .slice(0, RELAY_EVENT_LIMITS.optionsMax);
      const parts = [`${head} ${quote(detail.prompt, RELAY_EVENT_LIMITS.questionChars)}`];
      if (options.length) parts.push(`options: ${options.map((option) => `[${option}]`).join(' ')}`);
      if (detail.approvalCard) parts.push('(an approval card: only the user can answer it)');
      else if (detail.personOnly) parts.push('(a Safety check: the user\'s to answer)');
      else if (oneLine(detail.questionId, 80)) parts.push(`(question_id ${oneLine(detail.questionId, 80)})`);
      if (detail.kind === 'ask') parts.push('(asked with ask: it does not block that session)');
      return parts.join(' ');
    }
    case 'question_answered': {
      const id = oneLine(detail.questionId, 80);
      const parts = [`${head}${id ? ` (question_id ${id})` : ''} ${quote(detail.prompt, RELAY_EVENT_LIMITS.questionChars)}`];
      if (detail.status === 'timed_out') {
        // A Safety check nobody answered in time: the relay denied the call.
        // Before dismissed, which it also carries for older relays.
        parts.push(`→ no answer came in time: ${quote(oneLine(detail.answer, RELAY_EVENT_LIMITS.answerChars), RELAY_EVENT_LIMITS.answerChars)}`);
      } else if (detail.dismissed === true) {
        parts.push('→ the user dismissed it without an answer; decide yourself or ask again later');
      } else {
        const choice = oneLine(detail.choice, 120);
        const answer = oneLine(detail.answer, RELAY_EVENT_LIMITS.answerChars);
        parts.push(`→ the user answered ${quote(answer || choice, RELAY_EVENT_LIMITS.answerChars)}`);
        if (choice && choice !== answer) parts.push(`(option [${choice}])`);
      }
      // The relay whose UI it came from: the one the ask is kept on, or a
      // paired relay's Inbox.
      const via = oneLine(detail.via, 60);
      if (via) parts.push(`(via relay ${quote(via, 60)})`);
      return parts.join(' ');
    }
    case 'error': {
      const what = oneLine(detail.message, RELAY_EVENT_LIMITS.previewChars);
      return `${head} ${oneLine(detail.kind, 40) || 'error'}${what ? `: ${what}` : ''}`;
    }
    case 'turn_end': {
      const status = oneLine(detail.status, 40) || 'done';
      const preview = oneLine(detail.preview ?? detail.replyText, RELAY_EVENT_LIMITS.previewChars);
      return `${head} (${status})${preview ? ` ${quote(preview, RELAY_EVENT_LIMITS.previewChars)}` : ''}`;
    }
    case 'task_started':
      return `${head} ${quote(detail.description || 'task', 120)} (${oneLine(detail.kind, 40) || 'task'})`;
    case 'task_finished':
    case 'task_failed': {
      const summary = oneLine(detail.summary, 200);
      return `${head} ${quote(detail.description || 'task', 120)} (${taskOutcome(detail)})${summary ? `: ${summary}` : ''}`;
    }
    case 'stalled': {
      const minutes = Number(detail.quietMinutes);
      const what = oneLine(detail.what, 80) || 'work';
      return `${head}: no activity for ${Number.isFinite(minutes) ? minutes : '?'} min while ${what} is still running`;
    }
    case 'board_settled': {
      const action = oneLine(detail.action, 80);
      const label = oneLine(detail.actionLabel, 120) || action || 'settled';
      const ids = [action ? `action ${action}` : '', oneLine(detail.boardId, 80) ? `board_id ${oneLine(detail.boardId, 80)}` : ''].filter(Boolean);
      // exit_only queues nothing: the session stops there.
      ids.push(oneLine(detail.queuedMessageId, 80) ? `queued message ${oneLine(detail.queuedMessageId, 80)}` : 'nothing queued');
      return `${head} ${quote(detail.title || 'plan card', 200)} → ${quote(label, 120)} (${ids.join(', ')})`;
    }
    case 'session_idle_stopped': {
      const minutes = Number(detail.idleMinutes);
      return `${head}: its worker was stopped after ${Number.isFinite(minutes) ? minutes : '?'} min idle; the session wakes on its next message`;
    }
    default:
      return head;
  }
}

const URGENT_ORDER = ['question_asked', 'question_answered', 'error'];

function replayOrder(a, b) {
  const rank = (event) => {
    const index = URGENT_ORDER.indexOf(toText(event?.type));
    return index === -1 ? URGENT_ORDER.length : index;
  };
  return rank(a) - rank(b) || (Date.parse(String(a?.at || '')) || 0) - (Date.parse(String(b?.at || '')) || 0);
}

// A late reply is the payload: it is never cut, and the cap counts the rest.
function pushCapped(lines, events) {
  const late = events.filter((event) => toText(event?.type) === RELAY_EVENT_LATE_REPLY_TYPE);
  const rest = events.filter((event) => !late.includes(event));
  const shown = rest.slice(0, RELAY_EVENT_LIMITS.linesPerMessage);
  for (const event of shown) lines.push(formatRelayEventLine(event));
  if (rest.length > shown.length) lines.push(`${RELAY_EVENT_LINE_PREFIX} … and ${rest.length - shown.length} more`);
  for (const event of late) lines.push(formatRelayEventLine(event));
}

function distinct(values) {
  return [...new Set(values.filter(Boolean))];
}

/**
 * The lines in front of the events: one "Digest of" line for the hourly
 * cap's digest (`digest`) and a subscription's digest together, and one for
 * events quiet hours held. An event's `held` is `{ reason: 'quiet', from,
 * to, tz }` or `{ reason: 'digest', minutes, subscriptionId }`, set when it
 * is delivered. A subscription's digest of a single event reads as that
 * event, without a line of its own.
 */
function headerLines(events, { digest = false, all = events } = {}) {
  const lines = [];
  // The cap's digest is of this relay's events and live ones; what the
  // options held, replayed events included, is counted from all.
  const capped = digest && events.length > 0;
  const gathered = all.filter((event) => event?.held?.reason === 'digest');
  const parts = [];
  if (capped) {
    parts.push(`the limit of ${RELAY_EVENT_LIMITS.wakesPerHour} wake-ups an hour is reached; until it frees up, events come every ${Math.round(RELAY_EVENT_LIMITS.digestIntervalMs / 60_000)} min`);
  }
  if (gathered.length > 1 || (capped && gathered.length)) {
    parts.push(distinct(gathered.map((event) => {
      const minutes = Number(event.held.minutes) || 0;
      const id = oneLine(event.held.subscriptionId, 80);
      return `${id ? `subscription ${id}` : 'a subscription'} every ${minutes} min`;
    })).join(', '));
    parts.push('questions and errors come at once');
  }
  if (parts.length) {
    const count = capped ? events.length : gathered.length;
    lines.push(`Digest of ${count} event${count === 1 ? '' : 's'} (${parts.join('; ')}):`);
  }
  const quiet = all.filter((event) => event?.held?.reason === 'quiet');
  if (quiet.length) {
    const windows = distinct(quiet.map((event) => relayEventQuietHoursText(event.held)));
    lines.push(`Held during quiet hours (${windows.join(', ')}): ${quiet.length} event${quiet.length === 1 ? '' : 's'}, delivered now that the window has ended; questions and errors came at once.`);
  }
  return lines;
}

/**
 * The whole message for one wake-up: the lead line, then one line per event
 * (at most `linesPerMessage`, then a count of the rest). `digest` says the
 * hourly cap was reached and these were gathered over ten minutes; `ended`
 * lists one-shot subscriptions this message ends.
 *
 * What a paired relay kept while the link to it was down (`replayed`, and
 * the link_lost / link_restored lines) comes after the rest, one section per
 * relay: link_lost, a "Replayed:" line, the kept events with questions and
 * errors first, link_restored.
 */
export function buildRelayEventMessageText(events, { digest = false, ended = [] } = {}) {
  const list = (Array.isArray(events) ? events : []).filter(Boolean);
  const replayRelay = (event) => (isRemoteEvent(event) && (event.replayed === true || LINK_EVENT_TYPES.includes(toText(event.type))))
    ? toText(event.relay.id)
    : '';
  const plain = list.filter((event) => !replayRelay(event));
  const replays = new Map();
  for (const event of list) {
    const relayId = replayRelay(event);
    if (!relayId) continue;
    if (!replays.has(relayId)) replays.set(relayId, []);
    replays.get(relayId).push(event);
  }
  const lines = [RELAY_EVENT_LEAD, ...headerLines(plain, { digest, all: list })];
  pushCapped(lines, plain);
  for (const group of replays.values()) {
    const lost = group.filter((event) => event.type === RELAY_EVENT_LINK_LOST_TYPE);
    const restored = group.filter((event) => event.type === RELAY_EVENT_LINK_RESTORED_TYPE);
    const kept = group.filter((event) => !LINK_EVENT_TYPES.includes(toText(event.type))).sort(replayOrder);
    for (const event of lost) lines.push(formatRelayEventLine(event));
    if (kept.length) {
      lines.push(`Replayed: ${kept.length} event${kept.length === 1 ? '' : 's'} relay ${quote(relayDisplayName(group[0]), 60)} kept while the link was down, questions and errors first:`);
      pushCapped(lines, kept);
    }
    for (const event of restored) {
      // Kept events a subscription's digest or quiet hours hold come later.
      const held = (Number(event?.detail?.kept) || 0) - kept.length;
      lines.push(formatRelayEventLine(event)
        + (held > 0 ? `; ${held} of them ${held === 1 ? 'is' : 'are'} held by your subscription's digest or quiet hours and come${held === 1 ? 's' : ''} later` : ''));
    }
  }
  const endedIds = (Array.isArray(ended) ? ended : []).map((id) => oneLine(id, 80)).filter(Boolean);
  if (endedIds.length) {
    lines.push(`${RELAY_EVENT_LINE_PREFIX} one-shot subscription${endedIds.length === 1 ? '' : 's'} ${endedIds.join(', ')} ended with this event.`);
  }
  return lines.join('\n');
}

// An event line: the prefix, a paired relay's name, the session, the type.
export const RELAY_EVENT_LINE_PATTERN = /^\[relay event\] (?:[^"·\n]{1,60} · )?(?:session "(?:[^"]*)" \([^)]*\)(?: on relay "[^"]*")?: )?([a-z_]+)/;
const DIGEST_LINE_PATTERN = /^Digest of \d+ events?/;
const QUIET_LINE_PATTERN = /^Held during quiet hours/;
const REPLAYED_LINE_PATTERN = /^Replayed: \d+ events?/;

/**
 * The browser's view of an event message: the event lines without the lead
 * and the summary the collapsed row shows (`3 events · question_asked,
 * turn_end`). Tolerates any text: a row whose text is not an event message
 * still renders, as one line.
 */
export function parseRelayEventMessageText(text) {
  const rows = String(text ?? '').split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.trim());
  const body = rows[0] === RELAY_EVENT_LEAD ? rows.slice(1) : rows;
  const digest = body.some((line) => DIGEST_LINE_PATTERN.test(line));
  const quiet = body.some((line) => QUIET_LINE_PATTERN.test(line));
  const replayed = body.some((line) => REPLAYED_LINE_PATTERN.test(line));
  const lines = body.filter((line) => !DIGEST_LINE_PATTERN.test(line) && !QUIET_LINE_PATTERN.test(line) && !REPLAYED_LINE_PATTERN.test(line));
  const types = [];
  let count = 0;
  for (const line of lines) {
    const match = RELAY_EVENT_LINE_PATTERN.exec(line);
    const type = match && isRelayEventType(match[1]) ? match[1] : '';
    if (!type) continue;
    count += 1;
    if (!types.includes(type)) types.push(type);
  }
  for (const line of lines) {
    const more = /^\[relay event\] … and (\d+) more$/.exec(line);
    if (more) count += Number(more[1]) || 0;
  }
  return { lines, types, count: count || lines.length, digest, quiet, replayed };
}
