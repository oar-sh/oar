import test from 'node:test';
import assert from 'node:assert/strict';

import { REMOTE_OWNER_WRITE_OPS } from '../../shared/remote-relay-contract.mjs';
import { cleanOwnerPage, ownerOpsAllowed } from './project-owner-page.mjs';

// The home's page as relay B's owner page gets it (project-owner-page.mjs):
// relative to the home, never 'self'; a third relay (C) by its name and
// counts alone.

const HOME = 'relay-a-instance';
const VIEWER = 'relay-b-instance';
const THIRD = 'relay-c-instance';
const NOW = '2026-12-01T10:00:00.000Z';
const NAMES = { [VIEWER]: 'relay B', [THIRD]: 'relay C' };
const OPS = Object.keys(REMOTE_OWNER_WRITE_OPS);

// A page as createProjectPage().read answers it on the home.
function homePage() {
  return {
    relay: { id: HOME },
    project: {
      id: 'prj_alpha', key: 'alpha', name: 'Alpha', goal: '', state: 'active', rules: 'Run the tests first.', repo: null, version: 7,
      createdBy: { kind: 'person' }, createdAt: '2026-11-01T08:00:00.000Z', updatedAt: NOW, archived: false, moving: false,
      repoProposal: { id: 'rep_1', url: 'https://example.com/alpha.git', proposedBy: { relayId: HOME, conversationId: 'conv-a' } },
    },
    readOnly: false,
    readOnlyReason: null,
    progress: { done: 1, total: 4 },
    currentMilestoneId: 'mil_1',
    milestones: [{
      id: 'mil_1', key: 'm1', title: 'First', version: 3, closedBy: { kind: 'agent', relayId: THIRD, conversationId: 'conv-c-close', relayName: 'relay C' },
      slices: [
        { id: 'slc_1', key: 's1', claimed: { relayId: HOME, conversationId: 'conv-a', at: NOW, local: true, title: 'Home session', relayName: '' } },
        { id: 'slc_2', key: 's2', claimed: { relayId: VIEWER, conversationId: 'conv-b', at: NOW, local: false, title: null, relayName: 'relay B' } },
        {
          id: 'slc_3', key: 's3',
          claimed: { relayId: THIRD, conversationId: 'conv-c', at: NOW, local: false, title: null, relayName: 'relay C' },
          implementers: [{ relayId: THIRD, conversationId: 'conv-c-impl', title: 'Their work', relayName: 'relay C' }, { relayId: HOME, conversationId: 'conv-a', title: 'Home work' }],
          warnings: [{ kind: 'stale_claim', sliceId: 'slc_3', sliceKey: 's3', since: NOW, text: 'Claimed on this relay for 3 days.', extra: 'dropped' }],
        },
        { id: 'slc_4', key: 's4', claimed: null },
      ],
    }],
    warnings: [{ kind: 'stale', since: NOW, text: 'Nothing moved on this relay for a week.' }],
    links: [
      { id: 1, kind: 'url', ref: 'https://example.com/notes', title: 'Notes' },
      { id: 2, kind: 'session', relayId: HOME, ref: 'conv-a', title: 'Home session' },
      { id: 3, kind: 'session', relayId: THIRD, ref: 'conv-c', title: 'Their session' },
      { id: 4, kind: 'ask', relayId: THIRD, ref: 'ask_c', title: 'Their ask' },
      { id: 5, kind: 'question', relayId: THIRD, ref: 'q_c', title: 'Their question' },
      { id: 6, kind: 'board', relayId: THIRD, ref: 'b_c', title: 'Their board' },
      { id: 7, kind: 'ask', relayId: VIEWER, ref: 'ask_b', title: 'Viewer ask' },
    ],
    groups: [
      { relayId: HOME, groupId: 'grp-a', addedAt: NOW, name: 'Raised beds' },
      { relayId: VIEWER, groupId: 'grp-b', addedAt: NOW, name: 'Viewer beds' },
      { relayId: THIRD, groupId: 'grp-c', addedAt: NOW, name: 'Third beds' },
    ],
    verifications: [
      { id: 'ver_1', session: { id: 'conv-a', title: 'Asking here', relayId: 'self' }, requestedBy: { relayName: 'relay C', relayId: THIRD, conversationId: 'conv-c-ask' } },
      { id: 'ver_2', session: { id: 'conv-a2', title: null }, requestedBy: { relayName: 'relay B', relayId: VIEWER, conversationId: 'conv-b-ask' } },
    ],
    activity: [
      { id: 'self', self: true, reachable: true, sessions: [{ id: 'conv-a', title: 'Home session', working: true }], cards: [], usage: { tokens: 3 } },
      { id: 'r-b', relayId: VIEWER, name: 'relay B', url: 'https://relay-b.example.test', self: false, reachable: true, seenAt: NOW, sessions: [{ id: 'conv-b' }], cards: [] },
      {
        id: 'r-c', relayId: THIRD, name: 'relay C', url: 'https://relay-c.example.test', self: false, reachable: false, seenAt: NOW, error: 'offline',
        sessions: [{ id: 'conv-c', title: 'Their session', working: true }, { id: 'conv-c2', title: 'Idle', working: false }],
        cards: [{ kind: 'ask', id: 'ask_c', conversationId: 'conv-c' }],
      },
    ],
    usage: { total: 3 },
    history: { entries: [{ seq: 4, who: 'paired_agent', before: { relayId: THIRD, conversationId: 'conv-c', title: 'x' }, after: {} }], before: 4, more: false },
    moveStuck: null,
    home: { self: true, relayId: HOME },
    move: null,
    pendingVerifications: 2,
    repoProposal: { id: 'rep_1', url: 'https://example.com/alpha.git', proposedBy: { relayId: HOME, conversationId: 'conv-a' }, sessionId: 'conv-a', proposedByText: 'a session here' },
    importPending: false,
    importState: null,
    importConversationId: 'conv-import',
  };
}

const clean = (page = homePage(), options = {}) => cleanOwnerPage(page, {
  home: { relayId: HOME, name: 'relay A' }, viewerRelayId: VIEWER, relayNameOf: (id) => NAMES[id] || '', now: NOW, ops: OPS, ...options,
});

test('ownerOpsAllowed: read none, prompt and full all; none while the level is unset', () => {
  assert.deepEqual(ownerOpsAllowed('read'), []);
  assert.deepEqual(ownerOpsAllowed('prompt'), OPS);
  assert.deepEqual(ownerOpsAllowed('full'), OPS);
  assert.deepEqual(ownerOpsAllowed(undefined), OPS, 'the default permission is full');
  assert.deepEqual(ownerOpsAllowed('full', { levelSet: false }), []);
});

test('the home is named by its id, never self; its own sessions are not marked self on the viewer', () => {
  const page = clean();
  assert.deepEqual(page.relay, { id: HOME });
  assert.deepEqual(page.home, { self: false, relayId: HOME, name: 'relay A' });
  assert.deepEqual(page.activity[0], {
    relayId: HOME, name: 'relay A', self: false, home: true, reachable: true,
    sessions: [{ id: 'conv-a', title: 'Home session', working: true }], cards: [], usage: { tokens: 3 },
  });
  assert.equal(page.now, NOW);
  assert.deepEqual(page.remoteAllowed, { ops: OPS });
});

test('the project keeps the page\'s fields; createdBy, the import and the proposal\'s session are dropped', () => {
  const page = clean();
  assert.equal('createdBy' in page.project, false);
  assert.equal(page.project.version, 7);
  assert.deepEqual(page.repoProposal, { id: 'rep_1', url: 'https://example.com/alpha.git', proposedByText: 'a session here', sessionId: null });
  assert.deepEqual(page.project.repoProposal, page.repoProposal);
  assert.equal('importConversationId' in page, false);
  assert.equal('importState' in page, false);
  assert.equal(page.importPending, false);
  assert.equal(page.pendingVerifications, 2);
});

test('claims: the home\'s with its title, the viewer\'s marked, a third relay\'s by its relay alone', () => {
  const [home, viewer, third, none] = clean().milestones[0].slices.map((slice) => slice.claimed);
  assert.deepEqual(home, { relayId: HOME, conversationId: 'conv-a', at: NOW, local: false, title: 'Home session', relayName: 'relay A' });
  assert.deepEqual(viewer, { relayId: VIEWER, conversationId: 'conv-b', at: NOW, local: false, title: null, relayName: 'relay B', viewer: true });
  assert.deepEqual(third, { relayId: THIRD, conversationId: null, at: NOW, local: false, title: null, relayName: 'relay C' });
  assert.equal(none, null);
});

test('any record of a third relay\'s session loses the session; the home\'s keeps it', () => {
  const page = clean();
  const [milestone] = page.milestones;
  assert.deepEqual(milestone.closedBy, { kind: 'agent', relayId: THIRD, conversationId: null, relayName: 'relay C' });
  assert.deepEqual(milestone.slices[2].implementers, [
    { relayId: THIRD, conversationId: null, title: null, relayName: 'relay C' },
    { relayId: HOME, conversationId: 'conv-a', title: 'Home work' },
  ]);
  assert.deepEqual(page.history.entries[0].before, { relayId: THIRD, conversationId: null, title: null });
});

test('links to a third relay\'s session or card lose ref and title (R10); others stay', () => {
  const links = clean().links;
  assert.deepEqual(links[0], { id: 1, kind: 'url', ref: 'https://example.com/notes', title: 'Notes' });
  assert.deepEqual(links[1], { id: 2, kind: 'session', relayId: HOME, ref: 'conv-a', title: 'Home session' });
  for (const [index, kind] of [[2, 'session'], [3, 'ask'], [4, 'question'], [5, 'board']]) {
    assert.deepEqual(links[index], { id: index + 1, kind, relayId: THIRD, relayName: 'relay C' });
  }
  assert.deepEqual(links[6], { id: 7, kind: 'ask', relayId: VIEWER, ref: 'ask_b', title: 'Viewer ask' });
});

test('warnings say the home\'s name for "this relay" and keep their own fields', () => {
  const page = clean();
  assert.deepEqual(page.warnings, [{ kind: 'stale', since: NOW, text: 'Nothing moved on relay A for a week.' }]);
  assert.deepEqual(page.milestones[0].slices[2].warnings, [{ kind: 'stale_claim', sliceId: 'slc_3', sliceKey: 's3', since: NOW, text: 'Claimed on relay A for 3 days.' }]);
});

test('groups: the home\'s by id and name, the viewer\'s by id (it names its own), a third relay\'s by its name', () => {
  assert.deepEqual(clean().groups, [
    { relayId: HOME, groupId: 'grp-a', addedAt: NOW, name: 'Raised beds' },
    { relayId: VIEWER, groupId: 'grp-b', addedAt: NOW, viewer: true },
    { relayId: THIRD, relayName: 'relay C' },
  ]);
  const whole = JSON.stringify(clean());
  for (const hidden of ['Viewer beds', 'Third beds']) assert.equal(whole.includes(hidden), false, `${hidden} is not in the page`);
});

test('the Verify cards: the asking session is the home\'s; a third relay\'s agent by its relay', () => {
  const [first, second] = clean().verifications;
  assert.deepEqual(first.session, { id: 'conv-a', title: 'Asking here', relayId: HOME });
  assert.deepEqual(first.requestedBy, { relayName: 'relay C', relayId: THIRD, conversationId: null });
  assert.deepEqual(second.session, { id: 'conv-a2', title: null, relayId: HOME });
  assert.deepEqual(second.requestedBy, { relayName: 'relay B', relayId: VIEWER, conversationId: 'conv-b-ask' });
});

test('activity: the viewer\'s own entry is its seenAt; a third relay is its name and counts; no registry id or address', () => {
  const page = clean();
  assert.deepEqual(page.activity[1], { relayId: VIEWER, viewer: true, seenAt: NOW });
  assert.deepEqual(page.activity[2], { relayId: THIRD, name: 'relay C', reachable: false, seenAt: NOW, counts: { sessionsRunning: 1, sessionsTotal: 2, cardsOpen: 1 } });
  const whole = JSON.stringify(page);
  for (const hidden of ['r-b', 'r-c', 'example.test', 'conv-c"', 'conv-c2', 'ask_c', 'grp-c', 'conv-c-ask', 'conv-c-impl', 'conv-c-close', 'conv-import']) {
    assert.equal(whole.includes(hidden), false, `${hidden} is not in the page`);
  }
});

test('an open move names the relay it goes to', () => {
  const page = clean({ ...homePage(), move: { toRelayId: THIRD, toRelayName: '', since: NOW } });
  assert.deepEqual(page.move, { toRelayId: THIRD, toRelayName: 'relay C' });
});

test('a note signed by an agent on another relay keeps the relay, not the session; the viewer\'s too', () => {
  const page = homePage();
  page.milestones[0].slices[0].notes = [
    '_2026-12-01 09:00Z, agent conv-c on relay C:_ From the third.',
    '_2026-12-01 09:01Z, agent conv-b on relay B:_ From the viewer.',
    '_2026-12-01 09:02Z, agent conv-a:_ Here, agent x on y:_ mid-line.',
    '_2026-12-01 09:03Z, the owner:_ Owner.',
    '\\_2026-12-01 09:04Z, agent conv-z on relay Z:_ escaped look-alike.',
    // Signed with a relay's name, the home's own too: the name cannot tell.
    '_2026-12-01 09:05Z, agent conv-a on relay A:_ Home, named.',
  ].join('\n\n');
  const notes = clean(page).milestones[0].slices[0].notes.split('\n\n');
  assert.deepEqual(notes, [
    '_2026-12-01 09:00Z, agent on relay C:_ From the third.',
    '_2026-12-01 09:01Z, agent on relay B:_ From the viewer.',
    '_2026-12-01 09:02Z, agent conv-a:_ Here, agent x on y:_ mid-line.',
    '_2026-12-01 09:03Z, the owner:_ Owner.',
    '\\_2026-12-01 09:04Z, agent conv-z on relay Z:_ escaped look-alike.',
    '_2026-12-01 09:05Z, agent on relay A:_ Home, named.',
  ]);
  assert.equal(clean().milestones[0].slices[0].notes, undefined, 'no notes, none added');
});

test('a live row of a third relay keeps its relay, not its session; the viewer\'s keeps its own', () => {
  const page = homePage();
  page.milestones[0].slices[2].activity = [
    { session: 'conv-c-live', root: 'conv-c', relayId: THIRD, relay: 'relay C', role: 'implementer' },
    { session: 'conv-b-live', root: 'conv-b', relayId: VIEWER, relay: 'relay B', role: 'helper' },
  ];
  assert.deepEqual(clean(page).milestones[0].slices[2].activity, [
    { session: null, root: null, relayId: THIRD, relay: 'relay C', role: 'implementer' },
    { session: 'conv-b-live', root: 'conv-b', relayId: VIEWER, relay: 'relay B', role: 'helper' },
  ]);
});
