import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { REMOTE_RELAY_ERROR_CODES as CODES, validateRemoteRelayToolInput } from '../../shared/remote-relay-contract.mjs';
import { withPrincipal, agentPrincipal } from './relay-principal-test-harness.mjs';
import { failure } from './remote-relay-replies.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import { createPipelineTool } from './pipeline-tool.mjs';
import { createRelayAskService } from './relay-ask-service.mjs';

// The switch-off card of an agent's save ("Agents may run and control"):
// its text when there is much to say, and the pipelines "Turn on again"
// leaves off because one they call is off from an agent's change.

const QUIET = { warn() {}, log() {}, info() {} };
const OWNER = { kind: 'person' };
const AGENT_A = { kind: 'agent', relayId: 'relay-a', conversationId: 'conv-a' };
const LIMIT = 1990;

/** An agent pipeline `key`; with `calls`, one pipeline segment per called key before it. */
const PIPELINE = (key, calls = []) => ['---', `pipeline: ${key}`, 'version: 1', 'inputs:', '  - { name: topic, type: text }', 'segments:',
  ...calls.map((called, index) => `  call${index}: { type: pipeline, pipeline: ${called}, inputs: { topic: inputs.topic } }`),
  '  write: { type: agent, inputs: { topic: inputs.topic }, outputs: [{ name: draft, type: text }] }',
  'outputs: [{ name: draft, type: text, from: write.draft }]', '---', ''].join('\n');

/** One relay with its own cards and the pipeline tool; a session's grant card is answered with `state.answer`. */
function makeRelay({ titles = {} } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const stamp = '2026-12-01T10:00:00.000Z';
  for (const id of ['conv-a', 'conv-b']) {
    db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, titles[id] || id, stamp, stamp);
  }
  const state = { answer: { approved: true, scope: 'session' } };
  const grantCards = [];
  let parts = null;
  const asks = createRelayAskService({ db, onSystemAnswer: (ask) => parts.cardAnswered(ask), onSystemClosed: (ask) => parts.cardClosed(ask), logger: QUIET });
  parts = createPipelineParts({
    db,
    selfRelayId: () => 'relay-a',
    relayAsks: () => asks,
    emit: () => {},
    mirrorRoot: () => null,
    requestApproval: async (request) => {
      grantCards.push(request);
      return state.answer;
    },
    logger: QUIET,
  });
  parts.engine().registerHandler('agent', { start() {}, onEvent() {}, cancel() {} });
  const tool = createPipelineTool({
    parts,
    agentRights: () => ({ ensureRight: async () => ({ allowed: true, asked: true, scope: 'once' }) }),
    getCallerContext: async (conversationId) => ({ conversationId, hops: 0 }),
    consumeRateLimit: () => null,
    auditWrite: () => {},
    localTarget: async () => ({ name: 'alpha' }),
    registry: { get: () => null, resolve: async () => null, list: async () => [] },
    client: { request: async () => { throw new Error('no client'); } },
    relayAccess: () => ({ open: true }),
    buildOrigin: async (ctx) => ({ conversationId: ctx.conversationId, relayName: 'alpha' }),
    mapRemoteError: (error, relay) => failure(502, error.code, error.message, { relay: relay.name }),
    logger: QUIET,
  });
  const call = (conversationId, action, input = {}) => {
    const checked = validateRemoteRelayToolInput({ action, ...input });
    assert.ok(checked.ok, JSON.stringify(checked));
    return tool.run({ conversationId, action, args: checked.args, req: withPrincipal({ body: {}, headers: {} }, agentPrincipal(conversationId)) });
  };
  const service = parts.service();
  const pending = () => asks.listHere().filter((ask) => ask.system === 'pipeline_access' && ask.status === 'pending');
  const card = (key) => pending().find((ask) => ask.pipeline.key === key);
  return {
    db, service, state, grantCards, asks, pending, card,
    /** The owner makes these pipelines, active, with the switch on. */
    make(texts) {
      for (const text of texts) {
        const made = service.create(OWNER, { text, state: 'active' });
        service.setAgentsMayRun(OWNER, made.key, true);
      }
    },
    /** An agent's save of `key`: its text through `change`. */
    agentSave(key, change) {
      const now = service.read(key);
      return service.update(AGENT_A, key, { version: now.version, text: change(now.text) });
    },
    turnOnAgain: (key) => asks.answer(card(key).id, { choice: 'Turn on again' }),
    switches: (keys) => Object.fromEntries(keys.map((key) => [key, service.read(key).agentsMayRun])),
    /** A session without a grant, the owner saying no, asks to run `key`: true when it was refused after asking. */
    async runRefused(key) {
      state.answer = { approved: false };
      const asked = grantCards.length;
      const run = await call('conv-b', 'run_pipeline', { pipeline: key, inputs: { topic: 'x' } });
      state.answer = { approved: true, scope: 'session' };
      return run.status !== 200 && run.body?.code !== CODES.notFound && grantCards.length === asked + 1;
    },
    done() {
      parts.close();
      db.close();
    },
  };
}

const titled = (title) => (text) => (text.includes('title: ') ? text.replace(/title: .*/, `title: ${title}`) : text.replace('version: 1', `version: 1\ntitle: ${title}`));
const longBody = (text) => `${text}${'A long line of the body.\n'.repeat(120)}`;
const NOTICE = /^Diff clipped\. 1 agent save\(s\): kid rev 1 to rev 2\. Open History to see everything\.\n/;

test('a switch-off card for many callers is raised: the clip notice first and whole, the keys that fit named and the rest counted', () => {
  const relay = makeRelay();
  try {
    const callers = Array.from({ length: 42 }, (unused, index) => `caller-${String(index).padStart(2, '0')}-${'n'.repeat(30)}`);
    assert.equal(callers[0].length, 40);
    relay.make([PIPELINE('kid'), ...callers.map((key) => PIPELINE(key, ['kid']))]);
    relay.agentSave('kid', longBody);
    assert.deepEqual(Object.values(relay.switches(callers)).filter(Boolean), []);
    assert.equal(relay.pending().length, 1, 'the card was raised');
    const { detail } = relay.card('kid');
    assert.match(detail, NOTICE);
    assert.match(detail, /\nAgents now need a grant again to run or control kid(, caller-\d\d-n{30}){7} and 35 more\.\n/);
    assert.ok(detail.length <= LIMIT, `${detail.length} characters`);
    assert.match(detail, /\n…$/);
    // Four pipelines are all named.
    const few = makeRelay();
    try {
      few.make([PIPELINE('kid'), ...['one', 'two', 'three'].map((key) => PIPELINE(key, ['kid']))]);
      few.agentSave('kid', titled('Kid'));
      assert.match(few.card('kid').detail, /run or control kid, (one|two|three), (one|two|three), (one|two|three)\.\n/);
      assert.doesNotMatch(few.card('kid').detail, /clipped|more\.|stays? off:/);
      few.turnOnAgain('kid');
      assert.deepEqual(few.switches(['kid', 'one', 'two', 'three']), { kid: true, one: true, two: true, three: true });
    } finally {
      few.done();
    }
  } finally {
    relay.done();
  }
});

test('a switch-off card whose text before the diff is past the limit is still raised, cut to the limit, the notice first', () => {
  const relay = makeRelay({ titles: { 'conv-a': `Session ${'t'.repeat(2100)}` } });
  try {
    relay.make([PIPELINE('kid'), PIPELINE('top', ['kid'])]);
    relay.agentSave('kid', titled('Kid'));
    assert.equal(relay.pending().length, 1, 'the card was raised');
    const { detail } = relay.card('kid');
    assert.match(detail, NOTICE);
    assert.equal(detail.length, LIMIT);
    relay.turnOnAgain('kid');
    assert.deepEqual(relay.switches(['kid', 'top']), { kid: true, top: true });
  } finally {
    relay.done();
  }
});

/** extra, kid and top (which calls kid), all on; an agent changes extra, then makes kid call it. */
function heldScene() {
  const relay = makeRelay();
  relay.make([PIPELINE('extra'), PIPELINE('kid'), PIPELINE('top', ['kid'])]);
  relay.agentSave('extra', titled('Extra changed'));
  assert.deepEqual(relay.switches(['extra', 'kid', 'top']), { extra: false, kid: true, top: true });
  relay.agentSave('kid', (text) => text.replace('segments:', 'segments:\n  more: { type: pipeline, pipeline: extra, inputs: { topic: inputs.topic } }'));
  assert.deepEqual(relay.switches(['extra', 'kid', 'top']), { extra: false, kid: false, top: false });
  return relay;
}
const HELD = /\nkid, top stay off: extra is off with unreviewed agent changes\. Turn extra on first\.\n/;
const ALL = ['extra', 'kid', 'top'];

test('Turn on again leaves a pipeline off while one it calls is off from an agent\'s change: the card names it and comes again, and no session runs it without a grant', async () => {
  const relay = heldScene();
  try {
    assert.equal(relay.pending().length, 2);
    assert.match(relay.card('kid').detail, HELD);
    assert.doesNotMatch(relay.card('kid').detail, /off: kid is off/, 'top is not held by kid, which the same card turns on');
    assert.doesNotMatch(relay.card('extra').detail, /stays? off:/);
    const first = relay.card('kid').id;
    relay.turnOnAgain('kid');
    assert.deepEqual(relay.switches(ALL), { extra: false, kid: false, top: false });
    assert.equal(await relay.runRefused('kid'), true);
    assert.equal(await relay.runRefused('top'), true);
    assert.notEqual(relay.card('kid').id, first, 'the card came again');
    assert.match(relay.card('kid').detail, HELD);
    assert.match(relay.card('kid').detail, /\+  more: \{ type: pipeline, pipeline: extra/, 'with its diff');

    // The owner dismisses extra's card: extra is still off from the agent's change, and still holds them back.
    relay.asks.dismiss(relay.card('extra').id);
    assert.equal(relay.card('extra'), undefined);
    relay.turnOnAgain('kid');
    assert.deepEqual(relay.switches(ALL), { extra: false, kid: false, top: false });
    assert.equal(await relay.runRefused('kid'), true);
    assert.match(relay.card('kid').detail, HELD);

    // The owner's way out, by hand: extra on, and the card turns kid and top on by the normal rule.
    relay.service.setAgentsMayRun(OWNER, 'extra', true);
    relay.turnOnAgain('kid');
    assert.deepEqual(relay.switches(ALL), { extra: true, kid: true, top: true });
    assert.equal(relay.pending().length, 0);
  } finally {
    relay.done();
  }
});

test('the hold ends when the owner accepts the called pipeline\'s change on its card, or turns the held pipeline on by hand; a change after the card still counts', async () => {
  const relay = heldScene();
  try {
    relay.turnOnAgain('kid');
    relay.turnOnAgain('extra');
    assert.deepEqual(relay.switches(ALL), { extra: true, kid: false, top: false });
    relay.turnOnAgain('kid');
    assert.deepEqual(relay.switches(ALL), { extra: true, kid: true, top: true });
    assert.equal(relay.pending().length, 0);
  } finally {
    relay.done();
  }
  // By hand on the held pipeline itself: the owner's switch asks no card.
  const second = heldScene();
  try {
    second.service.setAgentsMayRun(OWNER, 'kid', true);
    assert.deepEqual(second.switches(ALL), { extra: false, kid: true, top: false });
  } finally {
    second.done();
  }
  // Held, then extra changed again and turned on by hand: kid's card showed another extra, so the normal rule keeps kid off.
  const third = heldScene();
  try {
    third.turnOnAgain('kid');
    third.agentSave('extra', titled('Extra changed again'));
    third.service.setAgentsMayRun(OWNER, 'extra', true);
    third.turnOnAgain('kid');
    assert.deepEqual(third.switches(ALL), { extra: true, kid: false, top: false });
    assert.equal(third.card('kid'), undefined, 'nothing holds it: no card comes again');
    assert.equal(await third.runRefused('kid'), true);
  } finally {
    third.done();
  }
});

test('a pipeline the owner turned off, or one never on, holds no caller back', () => {
  const relay = makeRelay();
  try {
    relay.make([PIPELINE('extra'), PIPELINE('kid'), PIPELINE('top', ['kid'])]);
    relay.service.create(OWNER, { text: PIPELINE('plain'), state: 'active' });
    relay.service.setAgentsMayRun(OWNER, 'extra', false);
    relay.agentSave('kid', (text) => text.replace('segments:', 'segments:\n  more: { type: pipeline, pipeline: extra, inputs: { topic: inputs.topic } }\n  less: { type: pipeline, pipeline: plain, inputs: { topic: inputs.topic } }'));
    assert.doesNotMatch(relay.card('kid').detail, /stays? off:/);
    relay.turnOnAgain('kid');
    assert.deepEqual(relay.switches(['extra', 'plain', 'kid', 'top']), { extra: false, plain: false, kid: true, top: true });
  } finally {
    relay.done();
  }
});

test('Turn on again turns on a caller listed before a pipeline of the same card that it calls', () => {
  const relay = makeRelay();
  try {
    // above calls kid and below, and below calls kid: the card lists above before below.
    relay.make([PIPELINE('kid'), PIPELINE('below', ['kid']), PIPELINE('above', ['kid', 'below'])]);
    relay.agentSave('kid', titled('Kid'));
    const all = ['kid', 'below', 'above'];
    const stored = JSON.parse(relay.db.prepare('SELECT off_card_json FROM pipeline_agent_edits WHERE off_card_json IS NOT NULL').get().off_card_json);
    const order = stored.ids.map((id) => relay.service.read(id).key);
    assert.ok(order.indexOf('above') < order.indexOf('below'), order.join(' '));
    assert.doesNotMatch(relay.card('kid').detail, /stays? off:/);
    relay.turnOnAgain('kid');
    assert.deepEqual(relay.switches(all), { kid: true, below: true, above: true });
    assert.equal(relay.pending().length, 0);
  } finally {
    relay.done();
  }
});

test('Show diff compares with the base: the card\'s ref has the rev before the agents\' saves, and the revision read diffs from it', () => {
  const relay = makeRelay();
  try {
    relay.make([PIPELINE('kid'), PIPELINE('top', ['kid'])]);
    relay.agentSave('kid', titled('Kid one'));
    relay.agentSave('kid', (text) => `${text}A body note.\n`);
    assert.deepEqual(relay.card('kid').pipeline, { id: relay.service.read('kid').id, key: 'kid', rev: 3, baseRev: 1 });
    const since = relay.service.revision('kid', 3, { from: 1 });
    assert.equal(since.from, 1);
    assert.match(since.diff, /^--- kid \(revision 1\)\n\+\+\+ kid \(revision 3\)[^]*\+title: Kid one[^]*\+A body note\./);
    assert.doesNotMatch(relay.service.revision('kid', 3).diff, /\+title: Kid one/, 'without from: the save before');
    for (const from of [2, 3, 0, null]) assert.equal(relay.service.revision('kid', 3, { from }).from, undefined, `from ${from}: the diff to the one before`);
  } finally {
    relay.done();
  }
});

test('a script-only card names the script\'s revs, not the pipeline\'s, in its lines', () => {
  const relay = makeRelay();
  try {
    relay.make([PIPELINE('kid'), PIPELINE('top', ['kid'])]);
    relay.service.scripts.create(OWNER, 'kid', { name: 'room.py', code: 'one\n' });
    relay.service.scripts.update(AGENT_A, 'kid', 'room.py', { code: 'two\n', version: 1 });
    const { detail, pipeline } = relay.card('kid');
    assert.match(detail, /\nBelow: all changes since the switch went off \(script room\.py rev 1 to rev 2\), 1 agent save\(s\)\.\n/);
    assert.doesNotMatch(detail, /kid rev \d+ to rev|from rev/);
    assert.equal(pipeline.baseRev, undefined, 'the pipeline\'s text did not change: History has nothing to compare');
  } finally {
    relay.done();
  }
});

/** kid; holders h0..h{n-1}, each off from an agent's change; callers c{i} call kid and h{i} (and `extra`: key → calls), on again by the owner's hand. */
function holderScene(count, extra = {}) {
  const relay = makeRelay();
  const holders = Array.from({ length: count }, (unused, index) => `h${index}`);
  const callers = { ...Object.fromEntries(holders.map((key, index) => [`c${index}`, ['kid', key]])), ...extra };
  relay.make([PIPELINE('kid'), ...holders.map((key) => PIPELINE(key)), ...Object.entries(callers).map(([key, calls]) => PIPELINE(key, calls))]);
  for (const key of holders) relay.agentSave(key, titled(`${key} changed`));
  for (const key of Object.keys(callers)) relay.service.setAgentsMayRun(OWNER, key, true);
  relay.agentSave('kid', titled('Kid'));
  return relay;
}

test('many holders: three hold lines and a count of the rest, so Turn on again and the diff stay on the card', () => {
  const relay = holderScene(14);
  try {
    const { detail } = relay.card('kid');
    assert.equal(detail.match(/ stays? off: /g).length, 3);
    assert.match(detail, /\nAnd 11 more held back by other pipelines that are off\.\nTurn on again: agents may run and control these 15 without a grant again/);
    assert.match(detail, /\nBelow: all changes since the switch went off \(kid rev 1 to rev 2\)[^]*\+title: Kid/);
    assert.ok(detail.length <= LIMIT);
  } finally {
    relay.done();
  }
});

test('a pipeline held by two names both', () => {
  const relay = holderScene(2, { both: ['kid', 'h0', 'h1'] });
  try {
    assert.match(relay.card('kid').detail, /\nboth stays off: h0, h1 are off with unreviewed agent changes\. Turn h0, h1 on first\.\n/);
  } finally {
    relay.done();
  }
});
