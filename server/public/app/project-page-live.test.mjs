import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import {
  LIVE_CSS,
  LIVE_STATE_TEXT,
  activitySlot,
  agentsActiveNode,
  agentsActiveText,
  liveCountText,
  liveModel,
  liveNode,
  liveWhere,
} from './project-page-live.mjs';
import { PROJECT_PAGE_CSS, pageModel, renderProjectPage } from './project-page-view.mjs';
import { tEn } from './i18n-test-helper.mjs';

// Who works on a project now, on its page: the chip of a slice's row, the
// count for several, the milestone's line and a pipeline step. Invented
// relays and sessions only.

const { window } = new JSDOM('<!doctype html><body></body>');
const doc = window.document;
const SELF = 'instance-bench';
const FAR = 'instance-lab';
const AT = '2026-12-03T11:59:00.000Z';
const RELAYS = [
  { id: 'self', self: true, relayId: SELF, sessions: [], cards: [] },
  { id: 'r-lab', relayId: FAR, name: 'relay A', url: 'https://relay-a.example.test', self: false, reachable: true, sessions: [], cards: [] },
];
const far = (session, extra = {}) => ({ session, root: session, relayId: FAR, relay: 'relay A', role: 'implementer', model: 'model-x', state: 'working', lastActivityAt: AT, ...extra });
const own = (session, extra = {}) => ({ session, root: session, relayId: SELF, relay: 'relay home', here: true, role: 'checker', model: '', state: 'waiting', lastActivityAt: AT, ...extra });

function page({ soil = [], seeds = [], milestone = [], agentsActive } = {}) {
  const slice = (key, activity) => ({
    id: `slc_${key}`, key, title: `Slice ${key}`, state: 'in_progress', version: 1, claimed: null, verified: null, commitCheck: 'none', awaitingOwner: false,
    ...(activity.length ? { activity } : {}),
  });
  return {
    relay: { id: SELF },
    project: { id: 'prj_garden', key: 'garden', name: 'Garden', state: 'active', pausedUntil: null, archived: false },
    readOnly: false,
    progress: { verified: 0, total: 2, dropped: 0, pendingChecks: 0, label: '0 of 2 verified' },
    currentMilestoneId: 'mst_beds',
    milestones: [{
      id: 'mst_beds', key: 'beds', title: 'Raised beds', state: 'open', progress: { verified: 0, total: 2, dropped: 0, label: '0 of 2 verified' },
      ...(milestone.length ? { activity: milestone } : {}),
      ...(agentsActive ? { agentsActive } : {}),
      slices: [slice('soil', soil), slice('seeds', seeds)],
    }],
    links: [], groups: [], verifications: [], activity: RELAYS,
    history: { entries: [], before: 0, more: false },
    moveStuck: null,
  };
}

const render = (data) => renderProjectPage(doc, data, { now: Date.parse('2026-12-03T12:00:00.000Z') });

test('a chip says the state, the relay, what the session does and its model', () => {
  const where = liveWhere(RELAYS, null);
  assert.deepEqual(liveModel([far('conv-far')], where), [{
    id: 'conv-far', state: 'working', text: 'working · relay A · implementing (model-x)', sessionId: '',
    url: liveModel([far('conv-far')], where)[0].url,
  }]);
  const texts = (entries) => liveModel(entries, where).map((chip) => chip.text);
  assert.deepEqual(texts([
    own('conv-own'),
    far('conv-step', { role: 'implement', step: 'implement' }),
    far('conv-lead', { role: 'orchestrator', state: 'stale', model: '' }),
    far('conv-help', { role: 'helper' }),
    far('conv-odd', { role: 'review-two' }),
  ]), [
    'waiting on a card · this relay · checking',
    'working · relay A · step implement (model-x)',
    'no news · relay A · orchestrating',
    'working · relay A · helping (model-x)',
    'working · relay A · review-two (model-x)',
  ]);
  assert.deepEqual(Object.keys(LIVE_STATE_TEXT), ['working', 'waiting', 'stale']);
  // Not an entry: no session, or a state the page does not know.
  assert.deepEqual(liveModel([{ ...far(''), session: '' }, far('conv-x', { state: 'idle' }), null, 'x'], where), []);
  assert.deepEqual(liveModel(undefined), []);
});

test('a session of this relay opens here, one of a paired relay there, one of an unknown relay not at all', () => {
  const where = liveWhere(RELAYS, null);
  assert.deepEqual(where(own('conv-own')), { relay: tEn('project.relay.this'), sessionId: 'conv-own', url: '' });
  const there = where(far('conv-far'));
  assert.equal(there.sessionId, '');
  assert.match(there.url, /^https:\/\/relay-a\.example\.test\//);
  assert.ok(there.url.includes('conv-far'));
  assert.deepEqual(where(far('conv-gone', { relayId: 'instance-other', relay: 'relay B' })), { relay: 'relay B', sessionId: '', url: '' });
  assert.equal(where(far('conv-gone', { relayId: 'instance-other', relay: '' })).relay, tEn('project.relay.another'));
  // A relay's address that is no http(s) address opens nothing.
  const odd = liveWhere([{ id: 'r-odd', relayId: FAR, name: 'relay A', url: 'javascript:alert(1)', self: false }], null);
  assert.equal(odd(far('conv-far')).url, '');

  // A paired relay's page: the home's own sessions are not this relay's.
  const paired = liveWhere([{ id: 'self', self: true, relayId: FAR }], { self: false, name: 'relay home', url: 'https://relay-home.example.test' });
  assert.equal(paired(far('conv-mine')).sessionId, 'conv-mine', 'this relay\'s own session opens here');
  const atHome = paired(own('conv-theirs', { relay: '' }));
  assert.deepEqual([atHome.relay, atHome.sessionId], ['relay home', '']);
  assert.match(atHome.url, /^https:\/\/relay-home\.example\.test\//);
});

test('the count and the milestone line in words', () => {
  const chips = liveModel([far('a'), far('b'), far('c', { state: 'waiting' }), far('d', { state: 'stale' })], liveWhere(RELAYS, null));
  assert.equal(liveCountText(chips), '4 agents: 2 working, 1 waiting on a card, 1 no news');
  assert.equal(liveCountText(chips.slice(0, 2)), '2 agents: 2 working');
  assert.deepEqual([0, 1, 2, 12, -1, 1.5, '3', undefined].map(agentsActiveText), ['', '1 agent active', '2 agents active', '12 agents active', '', '', '', '']);
  assert.equal(agentsActiveNode(doc, 0), null);
  assert.equal(agentsActiveNode(doc, 3).textContent, '3 agents active');
});

test('one chip stands alone: a button for a session here, a link for one there, plain text otherwise', () => {
  const where = liveWhere(RELAYS, null);
  const here = liveNode(doc, liveModel([own('conv-own')], where));
  assert.equal(here.className, 'project-live');
  assert.equal(here.children.length, 1);
  const button = here.firstChild;
  assert.equal(button.tagName, 'BUTTON');
  assert.equal(button.className, 'project-live-chip is-waiting');
  assert.deepEqual({ ...button.dataset }, { pageAction: 'open', sessionId: 'conv-own' });

  const link = liveNode(doc, liveModel([far('conv-far')], where)).firstChild;
  assert.equal(link.tagName, 'A');
  assert.equal(link.target, '_blank');
  assert.equal(link.rel, 'noopener noreferrer');
  assert.ok(link.href.includes('conv-far'));
  assert.equal(link.title, '');

  const stale = liveNode(doc, liveModel([far('conv-gone', { relayId: 'instance-other', relay: 'relay B', state: 'stale' })], where)).firstChild;
  assert.equal(stale.tagName, 'SPAN');
  assert.equal(stale.className, 'project-live-chip is-stale');
  assert.equal(stale.title, tEn('project.live.staleTitle'));
});

test('several sessions stack as a count that unfolds to a chip each', () => {
  const where = liveWhere(RELAYS, null);
  const box = liveNode(doc, liveModel([far('conv-1', { state: 'waiting' }), own('conv-2'), far('conv-3', { state: 'stale' })], where), { className: 'is-milestone' });
  assert.equal(box.className, 'project-live is-milestone');
  const stack = box.querySelector('details.project-live-stack');
  assert.equal(stack.open, false);
  const summary = stack.querySelector('summary');
  assert.equal(summary.textContent, '3 agents: 2 waiting on a card, 1 no news');
  assert.equal(summary.className, 'project-live-chip project-live-count is-waiting', 'the count takes the best state');
  const items = [...stack.querySelectorAll('.project-live-list > .project-live-item > .project-live-chip')];
  assert.deepEqual(items.map((node) => node.tagName), ['A', 'BUTTON', 'A']);
  const working = liveNode(doc, liveModel([far('conv-1', { state: 'stale' }), far('conv-2')], where));
  assert.ok(working.querySelector('summary').classList.contains('is-working'));
});

test('on the page: a slice\'s chip sits in its row, a milestone\'s under its head with "N agents active"; without activity nothing is added', () => {
  const plain = render(page());
  assert.equal(plain.querySelector('.project-live'), null);
  assert.equal(plain.querySelector('.project-milestone-agents'), null);

  const data = page({
    soil: [far('conv-far', { role: 'implement', step: 'implement' })],
    seeds: [far('conv-a'), own('conv-b')],
    milestone: [far('conv-lead', { role: 'orchestrator' })],
    agentsActive: 4,
  });
  const [beds] = pageModel(data).blocks.milestones.milestones;
  assert.deepEqual(beds.slices.map((slice) => slice.live.length), [1, 2]);
  assert.equal(beds.live.length, 1);
  assert.equal(beds.agentsActive, 4);
  const root = render(data);
  const soil = root.querySelector('[data-slice-id="slc_soil"]');
  assert.equal(soil.querySelectorAll('.project-live').length, 1);
  assert.equal(soil.querySelector('.project-live-chip').textContent, 'working · relay A · step implement (model-x)');
  const seeds = root.querySelector('[data-slice-id="slc_seeds"]');
  assert.equal(seeds.querySelector('.project-live-count').textContent, '2 agents: 1 working, 1 waiting on a card');
  assert.equal(seeds.querySelector('.project-live-item [data-page-action="open"]').dataset.sessionId, 'conv-b');

  const fold = root.querySelector('.project-milestone-fold');
  assert.equal(fold.querySelector('summary .project-milestone-agents').textContent, '4 agents active');
  const lead = fold.querySelector(':scope > .project-live.is-milestone');
  assert.ok(lead, 'the milestone\'s own sessions sit right under its head');
  assert.equal(lead.querySelector('.project-live-chip').textContent, 'working · relay A · orchestrating (model-x)');
  // A chip adds no activity slot: the rows keep their columns.
  assert.equal(root.querySelectorAll('.project-activity-slot').length, plain.querySelectorAll('.project-activity-slot').length);
});

test('a chip\'s text is text: a relay or model name with markup stays as written', () => {
  const hostile = '<img src=x onerror="window.hit=1">';
  const root = render(page({ soil: [far('conv-far', { relay: hostile, model: hostile })] }));
  const chip = root.querySelector('.project-live-chip');
  assert.ok(chip.textContent.includes(hostile));
  assert.equal(chip.querySelector('img'), null);
});

test('the styles: the page carries them, with a mark of its own for a waiting and a stale chip', () => {
  assert.ok(PROJECT_PAGE_CSS.includes(LIVE_CSS));
  for (const name of ['.project-live-chip', '.is-waiting', '.is-stale', '.project-live-count', '.project-milestone-agents']) {
    assert.ok(LIVE_CSS.includes(name), name);
  }
  assert.equal(activitySlot(doc, null).childNodes.length, 0);
});
