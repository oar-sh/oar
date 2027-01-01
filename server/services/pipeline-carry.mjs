'use strict';

// What a new attempt of a step is told about the earlier ones (send_back,
// retry_step, failure.retries): the maintainer's nudges, kept on each
// attempt under `__executor.sentMessages`, and the owner's own messages
// typed into that attempt's session. The engine (pipeline-engine.mjs)
// collects them into the new attempt's `__carried` when it inserts it; the
// executors (pipeline-executors.mjs) add the block to the prompt of a step
// that starts in a new session. A reused session already has them.

import { BOARD_FOLLOWUP_MESSAGE_KIND, HOST_SCRIPT_MESSAGE_KIND } from '../../shared/relay-events.mjs';

export const CARRY_LIMITS = Object.freeze({
  // One nudge as kept on its attempt.
  messageChars: 2000,
  // The block of a new attempt: the newest messages within both.
  messages: 10,
  chars: 4000,
});

// How the block names who said a carried message.
const CARRY_BY = Object.freeze({ owner: 'owner', agent: 'agent', card: 'plan card' });
// Only a string label names one: an inherited key (constructor, __proto__) is no string.
const byName = (by) => (typeof by === 'string' && typeof CARRY_BY[by] === 'string' ? CARRY_BY[by] : '');

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value.trim() : '');

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/** `value` cut at `max` characters with a marker, never inside a surrogate pair. */
export function clipCarried(value, max = CARRY_LIMITS.messageChars) {
  const said = text(value);
  if (said.length <= max) return said;
  let end = max;
  if (/[\uD800-\uDBFF]/.test(said[end - 1] || '')) end -= 1;
  return `${said.slice(0, end)}… [clipped, ${said.length} chars]`;
}

/** The step's `__executor` state with `{ at, by, text }` added to its sent messages. */
export function withSentMessage(executor, { at, by = 'maintainer', text: said }) {
  const kept = isMap(executor) ? executor : {};
  const sent = Array.isArray(kept.sentMessages) ? kept.sentMessages : [];
  return { ...kept, sentMessages: [...sent, { at, by, text: clipCarried(said) }] };
}

/**
 * The block for a new attempt's prompt (newest last), '' when there is
 * nothing. Older messages go first past the count or the size, with a line
 * that says how many.
 */
export function carriedBlock(messages) {
  const all = (Array.isArray(messages) ? messages : []).filter((one) => isMap(one) && text(one.text));
  if (!all.length) return '';
  const line = (one) => `— ${byName(one.by) || 'maintainer'}, ${text(one.at).slice(0, 16).replace('T', ' ')}: ${text(one.text)}`;
  const kept = [];
  let size = 0;
  for (const one of [...all].reverse()) {
    const next = line(one);
    if (kept.length >= CARRY_LIMITS.messages || (kept.length && size + next.length > CARRY_LIMITS.chars)) break;
    kept.unshift(next);
    size += next.length;
  }
  const left = all.length - kept.length;
  return ['Messages to earlier attempts of this step (newest last):', ...(left ? [`(${left} earlier message${left === 1 ? '' : 's'} left out)`] : []), ...kept].join('\n');
}

/**
 * Reads what earlier attempts were sent. `db` is the relay's database,
 * `live(id)` a conversation's id now (after a compaction it continues in another).
 */
export function createCarry({ db, live = (id) => id }) {
  const hasColumn = (table, name) => db.prepare(`PRAGMA table_info(${table})`).all().some((column) => column.name === name);
  const hasOrigin = hasColumn('messages', 'origin_json');
  const hasKind = hasColumn('messages', 'kind');
  // What reached the worker as a user's turn: the person's rows (no kind, no
  // origin), another agent's (an origin), a host script's and a plan card's
  // follow-up. Every other kind on a user row is the relay's own (events,
  // schedules, pipeline prompts, restart resumes, usage-limit follow-ups,
  // worker notes) and stays out.
  const kept = hasKind ? `AND COALESCE(kind, '') IN ('', '${BOARD_FOLLOWUP_MESSAGE_KIND}', '${HOST_SCRIPT_MESSAGE_KIND}')` : '';
  const timeOf = db.prepare('SELECT timestamp FROM messages WHERE id = ?');
  const owners = db.prepare(`SELECT id, text, timestamp, ${hasKind ? 'kind' : 'NULL AS kind'}, ${hasOrigin ? 'origin_json' : 'NULL AS origin_json'} FROM messages WHERE conversation_id IN (?, ?) AND role = 'user' AND timestamp > ? AND (? = '' OR timestamp <= ?) ${kept} ORDER BY timestamp ASC, rowid ASC`);
  // Who a carried row is by: the person, an agent (a host script, another
  // relay or session) or the plan card's text the person picked.
  const byOf = (message) => (message.kind === BOARD_FOLLOWUP_MESSAGE_KIND ? 'card'
    : message.kind === HOST_SCRIPT_MESSAGE_KIND || text(message.origin_json) ? 'agent' : 'owner');

  function ownerMessages(row, executor, nextStart) {
    const stored = text(row.conversation_id);
    if (!stored) return [];
    const first = text((Array.isArray(executor.queueMessageIds) ? executor.queueMessageIds : [])[0]);
    const since = (first && timeOf.get(first)?.timestamp) || text(row.started_at);
    if (!since) return [];
    const ids = new Set([first, ...(Array.isArray(executor.queueMessageIds) ? executor.queueMessageIds : [])].filter(Boolean));
    // A failed attempt's session waits for the owner: what they type there
    // up to a send-back (superseded), the next attempt's start or a Retry
    // (now, as the new attempt starts) is said to this attempt. Any other
    // attempt ends at its end: what was typed later (a reused session's
    // next segment) was not.
    const until = [text(row.superseded_at), row.state === 'failed' ? nextStart : text(row.ended_at)].filter(Boolean).sort()[0] || '';
    return owners.all(stored, text(live(stored)) || stored, since, until, until)
      .filter((message) => !ids.has(message.id))
      .map((message) => ({ at: message.timestamp, by: byOf(message), text: clipCarried(message.text) }));
  }

  /**
   * The messages of `rows` (the earlier attempts of one segment and item),
   * oldest first, a message both kept and read only once.
   */
  function collect(rows) {
    const out = [];
    const seen = new Set();
    const sorted = [...rows].sort((a, b) => a.attempt - b.attempt);
    for (const [index, row] of sorted.entries()) {
      const next = sorted[index + 1];
      const executor = parseJson(row.handler_json, {})?.__executor;
      const state = isMap(executor) ? executor : {};
      const mine = [];
      for (const one of Array.isArray(state.sentMessages) ? state.sentMessages : []) {
        if (isMap(one) && text(one.text)) mine.push({ at: text(one.at), by: byName(one.by) ? one.by : 'maintainer', text: text(one.text) });
      }
      try {
        mine.push(...ownerMessages(row, state, next ? text(next.started_at) || text(next.created_at) : ''));
      } catch {
        // The messages are not read: the kept ones still go.
      }
      mine.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
      for (const one of mine) {
        const key = `${one.at}\u0000${one.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(one);
      }
    }
    return out;
  }

  return { collect };
}
