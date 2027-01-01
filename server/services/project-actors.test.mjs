import test from 'node:test';
import assert from 'node:assert/strict';

import { AGENT_BYLINE_WITH_SESSION, noteByline } from './project-actors.mjs';

const HOME = 'relay-home-instance';
const PAIRED = 'relay-paired-instance';

test('noteByline: the owner; an agent here by its session; a paired relay\'s agent by its relay alone', () => {
  assert.equal(noteByline({ kind: 'person', relayId: HOME }, { homeRelayId: HOME }), 'the owner');
  assert.equal(noteByline({ kind: 'person', relayId: HOME, via: PAIRED }, { homeRelayId: HOME }), 'the owner');
  assert.equal(noteByline({ kind: 'agent', relayId: HOME, conversationId: 'conv-home', relayName: 'bench' }, { homeRelayId: HOME }), 'agent conv-home on bench');
  assert.equal(noteByline({ kind: 'agent', relayId: HOME, conversationId: null, relayName: '' }, { homeRelayId: HOME }), 'agent unknown');
  assert.equal(noteByline({ kind: 'agent', relayId: PAIRED, conversationId: 'conv-far', relayName: 'shed' }, { homeRelayId: HOME }), 'agent on shed');
  assert.equal(noteByline({ kind: 'agent', relayId: PAIRED, conversationId: 'conv-far', relayName: '' }, { homeRelayId: HOME }), 'agent of a paired relay');
  // A pipeline step's writer is this relay's own, by its run.
  assert.equal(noteByline({ kind: 'agent', relayId: HOME, conversationId: 'pipeline run run_1', relayName: '' }, { homeRelayId: HOME }), 'agent pipeline run run_1');
});

test('AGENT_BYLINE_WITH_SESSION finds the session of an agent signed with a relay, at a line start only', () => {
  const rewrite = (notes) => notes.replace(AGENT_BYLINE_WITH_SESSION, '$1 on ');
  assert.equal(rewrite('_2026-12-01 10:00Z, agent conv-far on shed:_ Done.'), '_2026-12-01 10:00Z, agent on shed:_ Done.');
  assert.equal(rewrite('_2026-12-01 10:00Z, agent a b on shed:_ Done.'), '_2026-12-01 10:00Z, agent on shed:_ Done.', 'a session with a space too');
  for (const kept of [
    '_2026-12-01 10:00Z, the owner:_ Done.',
    '_2026-12-01 10:00Z, agent pipeline run run_1:_ Done.',
    '_2026-12-01 10:00Z, agent conv-home:_ Seen, agent x on y:_ mid-line.',
    'Said so, agent x on y:_ mid-line.',
    '\\_2026-12-01 10:00Z, agent x on y:_ escaped.',
  ]) assert.equal(rewrite(kept), kept);
});
