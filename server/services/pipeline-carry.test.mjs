import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { CARRY_LIMITS, carriedBlock, clipCarried, createCarry, withSentMessage } from './pipeline-carry.mjs';
import { BOARD_FOLLOWUP_MESSAGE_KIND, HOST_SCRIPT_MESSAGE_KIND, PIPELINE_MAINTAINER_MESSAGE_KIND, PIPELINE_STEP_MESSAGE_KIND, RELAY_EVENT_MESSAGE_KIND } from '../../shared/relay-events.mjs';
import { RELAY_SCHEDULE_MESSAGE_KIND } from '../../shared/relay-schedules.mjs';
import { USAGE_LIMIT_KIND } from '../../shared/claude-usage-limit.mjs';
import { RESTART_RESUME_KIND } from './restart-resume-service.mjs';

// What a new attempt of a step is told about the earlier ones: the kept
// nudges and the owner's own messages, the block and its limits.

const HEAD = 'Messages to earlier attempts of this step (newest last):';

test('clipCarried cuts with a marker and never leaves half a surrogate pair', () => {
  assert.equal(clipCarried('  short  '), 'short');
  assert.equal(clipCarried('x'.repeat(CARRY_LIMITS.messageChars)), 'x'.repeat(CARRY_LIMITS.messageChars));
  assert.equal(clipCarried('x'.repeat(2001)), `${'x'.repeat(2000)}… [clipped, 2001 chars]`);
  const odd = `${'x'.repeat(4)}\u{1F600}yy`;
  assert.equal(clipCarried(odd, 5), 'xxxx… [clipped, 8 chars]');
});

test('withSentMessage keeps the executor state and adds the clipped message', () => {
  const state = withSentMessage({ queueMessageIds: ['m1'] }, { at: '2026-12-20T10:00:00.000Z', text: 'y'.repeat(2400) });
  assert.deepEqual(state.queueMessageIds, ['m1']);
  assert.equal(state.sentMessages.length, 1);
  assert.equal(state.sentMessages[0].by, 'maintainer');
  assert.match(state.sentMessages[0].text, /… \[clipped, 2400 chars\]$/);
  assert.equal(withSentMessage(state, { at: 'b', by: 'owner', text: 'two' }).sentMessages.length, 2);
  assert.deepEqual(withSentMessage(null, { at: 'c', text: 'three' }).sentMessages, [{ at: 'c', by: 'maintainer', text: 'three' }]);
});

test('carriedBlock: nothing is no block; the newest 10 within 4000 characters, the rest counted', () => {
  assert.equal(carriedBlock([]), '');
  assert.equal(carriedBlock(undefined), '');
  assert.equal(carriedBlock([{ at: 'x', text: '  ' }]), '');
  assert.equal(carriedBlock([{ at: '2026-12-20T10:05:09.000Z', by: 'owner', text: 'go' }]), `${HEAD}\n— owner, 2026-12-20 10:05: go`);
  const eleven = Array.from({ length: 11 }, (_, i) => ({ at: '2026-12-20T10:00:00.000Z', text: `m${i + 1}` }));
  const lines = carriedBlock(eleven).split('\n');
  assert.equal(lines[1], '(1 earlier message left out)');
  assert.equal(lines.length, 12);
  assert.match(lines[2], /: m2$/);
  // Three of 1900 characters: two fit in 4000.
  const big = Array.from({ length: 3 }, (_, i) => ({ at: '2026-12-20T10:00:00.000Z', text: `${i}${'z'.repeat(1899)}` }));
  const kept = carriedBlock(big).split('\n');
  assert.equal(kept[1], '(1 earlier message left out)');
  assert.deepEqual(kept.slice(2).map((line) => line.split(': ')[1][0]), ['1', '2']);
  // One alone past the size still goes.
  assert.equal(carriedBlock([{ at: 'a', text: 'q'.repeat(4500) }]).split('\n').length, 2);
});

function relay() {
  const db = new Database(':memory:');
  applySchema(db);
  const stamp = '2026-12-20T09:00:00.000Z';
  for (const id of ['conv-old', 'conv-new', 'conv-other']) db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, id, stamp, stamp);
  let serial = 0;
  const message = (conversationId, body, at, { kind = null, origin = null, role = 'user', id = `msg-${serial += 1}` } = {}) => {
    db.prepare('INSERT INTO messages (id, conversation_id, role, text, timestamp, kind, origin_json) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, conversationId, role, body, at, kind, origin);
    return id;
  };
  return { db, message };
}

test('collect: after the step prompt, the user turns of the attempt\'s session (and of the session it continues in), not its prompt, a reply or the pipeline\'s', () => {
  const { db, message } = relay();
  message('conv-old', 'before the step', '2026-12-20T09:59:00.000Z');
  const prompt = message('conv-old', 'work on a', '2026-12-20T10:00:00.000Z', { kind: 'pipeline-step' });
  message('conv-old', 'typed by the owner', '2026-12-20T10:01:00.000Z');
  message('conv-old', 'an agent', '2026-12-20T10:02:00.000Z', { origin: '{"conversationId":"conv-far"}' });
  message('conv-old', 'a reply', '2026-12-20T10:03:00.000Z', { role: 'assistant' });
  message('conv-old', 'the maintainer', '2026-12-20T10:04:00.000Z', { kind: 'pipeline-maintainer' });
  message('conv-new', 'after a compaction', '2026-12-20T10:05:00.000Z');
  message('conv-other', 'another session', '2026-12-20T10:06:00.000Z');
  const carry = createCarry({ db, live: (id) => (id === 'conv-old' ? 'conv-new' : id) });
  const row = {
    attempt: 1,
    conversation_id: 'conv-old',
    started_at: '2026-12-20T09:00:00.000Z',
    handler_json: JSON.stringify({ __executor: { queueMessageIds: [prompt], sentMessages: [{ at: '2026-12-20T10:04:00.000Z', by: 'maintainer', text: 'the maintainer' }] } }),
  };
  assert.deepEqual(carry.collect([row]).map((one) => `${one.by}: ${one.text}`), [
    'owner: typed by the owner',
    'agent: an agent',
    'maintainer: the maintainer',
    'owner: after a compaction',
  ]);
  // No prompt id: from the step's start.
  const started = { ...row, handler_json: '{}', started_at: '2026-12-20T09:58:00.000Z' };
  assert.deepEqual(carry.collect([started]).map((one) => one.text), ['before the step', 'typed by the owner', 'an agent', 'after a compaction']);
  // No session (a script step): nothing.
  assert.deepEqual(carry.collect([{ ...row, conversation_id: null, handler_json: null }]), []);
});

test('collect: oldest attempt first, a message kept and read twice goes once; a failed read keeps the kept ones', () => {
  const { db, message } = relay();
  message('conv-old', 'same', '2026-12-20T10:01:00.000Z');
  const kept = (at, text) => JSON.stringify({ __executor: { sentMessages: [{ at, by: 'owner', text }] } });
  const rows = [
    { attempt: 2, conversation_id: '', handler_json: kept('2026-12-20T11:00:00.000Z', 'second') },
    { attempt: 1, conversation_id: 'conv-old', started_at: '2026-12-20T10:00:00.000Z', handler_json: kept('2026-12-20T10:01:00.000Z', 'same') },
  ];
  assert.deepEqual(createCarry({ db }).collect(rows).map((one) => one.text), ['same', 'second']);
  const broken = createCarry({ db, live: () => { throw new Error('no'); } });
  assert.deepEqual(broken.collect(rows).map((one) => one.text), ['same', 'second']);
});

test('collect: only up to the attempt\'s end, the earlier of ended and superseded', () => {
  const { db, message } = relay();
  message('conv-old', 'during the attempt', '2026-12-20T10:01:00.000Z');
  message('conv-old', 'at its end', '2026-12-20T10:02:00.000Z');
  message('conv-old', 'to the next segment', '2026-12-20T10:03:00.000Z');
  const carry = createCarry({ db });
  const base = { attempt: 1, conversation_id: 'conv-old', started_at: '2026-12-20T10:00:00.000Z', handler_json: '{}' };
  const texts = (row) => carry.collect([row]).map((one) => one.text);
  assert.deepEqual(texts({ ...base, ended_at: '2026-12-20T10:02:00.000Z' }), ['during the attempt', 'at its end']);
  assert.deepEqual(texts({ ...base, ended_at: '2026-12-20T10:05:00.000Z', superseded_at: '2026-12-20T10:01:30.000Z' }), ['during the attempt']);
  assert.deepEqual(texts({ ...base, superseded_at: '2026-12-20T10:02:30.000Z' }), ['during the attempt', 'at its end']);
  assert.deepEqual(texts(base), ['during the attempt', 'at its end', 'to the next segment'], 'still running: no end yet');
});

test('collect: a failed attempt keeps what the owner typed after its end, up to the send-back or the Retry', () => {
  const { db, message } = relay();
  message('conv-old', 'during the attempt', '2026-12-20T10:01:00.000Z');
  message('conv-old', 'guidance after the failure', '2026-12-20T10:03:00.000Z');
  message('conv-old', 'after the send-back', '2026-12-20T10:05:00.000Z');
  const carry = createCarry({ db });
  const failed = { attempt: 1, state: 'failed', conversation_id: 'conv-old', started_at: '2026-12-20T10:00:00.000Z', ended_at: '2026-12-20T10:02:00.000Z', handler_json: '{}' };
  const texts = (row) => carry.collect([row]).map((one) => one.text);
  // A Retry leaves the failed row as it is: up to now, as the new attempt starts.
  assert.deepEqual(texts(failed), ['during the attempt', 'guidance after the failure', 'after the send-back']);
  // A send-back supersedes it: up to then.
  assert.deepEqual(texts({ ...failed, superseded_at: '2026-12-20T10:04:00.000Z' }), ['during the attempt', 'guidance after the failure']);
  // A succeeded attempt still ends at its end (its session may go on to the next segment).
  assert.deepEqual(texts({ ...failed, state: 'succeeded', superseded_at: '2026-12-20T10:04:00.000Z' }), ['during the attempt']);
});

test('collect: a failed attempt ends where the next attempt starts, so a later segment\'s text in the same session is not carried', () => {
  // A1 fails, Retry, A2 succeeds, B runs in the same conversation, the owner
  // types to B, B sends back to A (superseding A1 and A2): A3 is not told "to B".
  const { db, message } = relay();
  message('conv-old', 'to A1', '2026-12-20T10:03:00.000Z');
  message('conv-old', 'to B', '2026-12-20T10:20:00.000Z');
  const carry = createCarry({ db });
  const sent = '2026-12-20T10:30:00.000Z';
  const a1 = { attempt: 1, state: 'failed', conversation_id: 'conv-old', started_at: '2026-12-20T10:00:00.000Z', ended_at: '2026-12-20T10:02:00.000Z', superseded_at: sent, handler_json: '{}' };
  const a2 = { attempt: 2, state: 'succeeded', conversation_id: 'conv-old', created_at: '2026-12-20T10:04:00.000Z', started_at: '2026-12-20T10:05:00.000Z', ended_at: '2026-12-20T10:10:00.000Z', superseded_at: sent, handler_json: '{}' };
  const texts = (rows) => carry.collect(rows).map((one) => one.text);
  assert.deepEqual(texts([a2, a1]), ['to A1']);
  // A next attempt cancelled before it started: bounded by its created_at.
  message('conv-old', 'between', '2026-12-20T10:04:30.000Z');
  assert.deepEqual(texts([a1, { ...a2, started_at: null }]), ['to A1']);
  // A lone failed attempt (the Retry that is starting now) stays open up to its send-back.
  assert.deepEqual(texts([a1]), ['to A1', 'between', 'to B']);
});

test('collect: a user row with any kind is the relay\'s own and stays out, whatever the kind', () => {
  const kinds = [
    RELAY_EVENT_MESSAGE_KIND,
    RELAY_SCHEDULE_MESSAGE_KIND,
    RESTART_RESUME_KIND,
    USAGE_LIMIT_KIND,
    PIPELINE_STEP_MESSAGE_KIND,
    PIPELINE_MAINTAINER_MESSAGE_KIND,
    'a-kind-added-later',
  ];
  for (const kind of kinds) {
    const { db, message } = relay();
    message('conv-old', 'typed by the owner', '2026-12-20T10:01:00.000Z');
    message('conv-old', 'automated', '2026-12-20T10:02:00.000Z', { kind });
    const row = { attempt: 1, conversation_id: 'conv-old', started_at: '2026-12-20T10:00:00.000Z', handler_json: '{}' };
    assert.deepEqual(createCarry({ db }).collect([row]).map((one) => one.text), ['typed by the owner'], kind);
  }
});

test('collect: a host script\'s send and another agent\'s are "agent", a plan card\'s follow-up "plan card", never "owner"', () => {
  const { db, message } = relay();
  message('conv-old', 'typed by the owner', '2026-12-20T10:01:00.000Z');
  message('conv-old', 'from a host script', '2026-12-20T10:02:00.000Z', { kind: HOST_SCRIPT_MESSAGE_KIND });
  message('conv-old', 'the card text', '2026-12-20T10:03:00.000Z', { kind: BOARD_FOLLOWUP_MESSAGE_KIND });
  message('conv-old', 'from another relay', '2026-12-20T10:04:00.000Z', { origin: '{"relayName":"relay A"}' });
  message('conv-old', 'an event', '2026-12-20T10:05:00.000Z', { kind: RELAY_EVENT_MESSAGE_KIND, origin: '{"relayName":"relay A"}' });
  message('conv-old', 'a step prompt', '2026-12-20T10:06:00.000Z', { kind: PIPELINE_STEP_MESSAGE_KIND });
  const row = { attempt: 1, conversation_id: 'conv-old', started_at: '2026-12-20T10:00:00.000Z', handler_json: '{}' };
  const carried = createCarry({ db }).collect([row]);
  assert.deepEqual(carried.map((one) => `${one.by}: ${one.text}`), [
    'owner: typed by the owner',
    'agent: from a host script',
    'card: the card text',
    'agent: from another relay',
  ]);
  assert.deepEqual(carriedBlock(carried).split('\n').slice(1), [
    '— owner, 2026-12-20 10:01: typed by the owner',
    '— agent, 2026-12-20 10:02: from a host script',
    '— plan card, 2026-12-20 10:03: the card text',
    '— agent, 2026-12-20 10:04: from another relay',
  ]);
  // A kept message keeps its label; an unknown or inherited one is the maintainer's.
  const kept = (by) => JSON.stringify({ __executor: { sentMessages: [{ at: '2026-12-20T09:00:00.000Z', by, text: 'kept' }] } });
  for (const [by, want] of [['agent', 'agent'], ['card', 'card'], ['constructor', 'maintainer'], ['someone', 'maintainer']]) {
    assert.equal(createCarry({ db }).collect([{ attempt: 1, conversation_id: '', handler_json: kept(by) }])[0].by, want, by);
  }
  assert.equal(carriedBlock([{ at: 'a', by: 'toString', text: 'x' }]), `${HEAD}\n— maintainer, a: x`);
});
