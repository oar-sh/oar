import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  MOVE_STUCK_TEXT,
  moveOutcomeText,
  moveText,
  readSettingsForm,
  renderProjectSettings,
  settingsChanges,
  settingsModel,
  targetsModel,
} from './project-settings-view.mjs';

const { window } = new JSDOM('<!doctype html><body></body>');
const doc = window.document;
const formatDate = (iso) => `[${iso.slice(0, 10)}]`;
const HOSTILE = '<img src=x onerror=alert(1)>';

function page(project = {}, extra = {}) {
  return {
    project: {
      id: 'p-quince-0001',
      key: 'quince',
      name: 'Quince',
      goal: 'Ship the orchard',
      state: 'active',
      version: 7,
      repo: { url: 'https://git.example.test/orchard.git', branch: 'main' },
      staleDays: 14,
      ...project,
    },
    home: { self: true, relayId: 'relay-a' },
    move: null,
    pendingVerifications: 0,
    ...extra,
  };
}

test('the fold shows only on a project of this relay that is not a draft', () => {
  assert.equal(settingsModel(null), null);
  assert.equal(settingsModel({ project: {} }), null);
  assert.equal(settingsModel(page({}, { home: { self: false, relayId: 'relay-b' } })), null);
  assert.equal(settingsModel(page({}, { home: null })), null);
  assert.equal(settingsModel(page({}, { readOnlyReason: 'draft' })), null);
  assert.equal(renderProjectSettings(doc, page({}, { readOnlyReason: 'draft' })), null);
  assert.equal(settingsModel(page()).mode, 'edit');
});

test('an archived project shows Unarchive alone', () => {
  const fold = renderProjectSettings(doc, page({ archived: true }, { readOnlyReason: 'archived' }));
  assert.equal(fold.dataset.mode, 'archived');
  const actions = [...fold.querySelectorAll('button')].map((node) => node.dataset.pageAction);
  assert.deepEqual(actions, ['settings-unarchive']);
  assert.equal(fold.querySelector('.project-settings-form'), null);
});

test('the edit form carries the values, and hostile text stays text', () => {
  const fold = renderProjectSettings(doc, page({ name: HOSTILE, goal: HOSTILE, pauseNote: HOSTILE, state: 'paused', pausedUntil: '2027-01-05T00:00:00.000Z' }));
  assert.equal(fold.dataset.mode, 'edit');
  assert.equal(fold.dataset.version, '7');
  assert.equal(fold.dataset.projectId, 'p-quince-0001');
  assert.equal(fold.querySelector('img'), null);
  const form = readSettingsForm(fold);
  assert.deepEqual(form, {
    name: HOSTILE,
    goal: HOSTILE,
    key: 'quince',
    state: 'paused',
    pausedUntil: '2027-01-05',
    pauseNote: HOSTILE,
    repoUrl: 'https://git.example.test/orchard.git',
    repoBranch: 'main',
    staleDays: '14',
  });
  const actions = [...fold.querySelectorAll('button')].map((node) => node.dataset.pageAction);
  assert.deepEqual(actions, ['settings-save', 'settings-archive', 'settings-targets']);
  assert.match(fold.querySelector('.project-settings-home-line').textContent, /Home relay: this relay/);
});

test('waiting Verify cards warn before a new repository', () => {
  assert.equal(settingsModel(page()).repoWarning, '');
  assert.match(settingsModel(page({}, { pendingVerifications: 1 })).repoWarning, /^1 Verify card waits on you\. .*withdraws it/);
  const fold = renderProjectSettings(doc, page({}, { pendingVerifications: 3 }));
  assert.match(fold.querySelector('.project-settings-warning').textContent, /^3 Verify cards wait on you\. .*withdraws them/);
});

test('a save sends only what changed, with the version shown', () => {
  const model = settingsModel(page());
  const form = readSettingsForm(renderProjectSettings(doc, page()));
  assert.deepEqual(settingsChanges(model, form), { changes: {}, version: 7, repoChanged: false });
  assert.deepEqual(settingsChanges(model, { ...form, name: 'Quince two', staleDays: ' 30 ' }), {
    changes: { name: 'Quince two', staleDays: 30 },
    version: 7,
    repoChanged: false,
  });
  // A pause date and note go only with a paused state.
  assert.deepEqual(settingsChanges(model, { ...form, pausedUntil: '2027-02-01', pauseNote: 'later' }).changes, {});
  assert.deepEqual(settingsChanges(model, { ...form, state: 'paused', pausedUntil: '2027-02-01', pauseNote: 'later' }).changes, {
    state: 'paused',
    pausedUntil: '2027-02-01',
    pauseNote: 'later',
  });
  const paused = settingsModel(page({ state: 'paused', pausedUntil: '2027-02-01', pauseNote: 'later' }));
  assert.deepEqual(settingsChanges(paused, { ...readSettingsForm(renderProjectSettings(doc, page({ state: 'paused', pausedUntil: '2027-02-01', pauseNote: 'later' }))), pausedUntil: '' }).changes, { pausedUntil: null });
  // The repository: both fields, or none.
  assert.deepEqual(settingsChanges(model, { ...form, repoBranch: ' release ' }), {
    changes: { repo: { url: 'https://git.example.test/orchard.git', branch: 'release' } },
    version: 7,
    repoChanged: true,
  });
  assert.deepEqual(settingsChanges(model, { ...form, repoUrl: '', repoBranch: '' }).changes, { repo: null });
});

test('a moving project shows where to, since when, and Resolve now', () => {
  const moving = page({ moving: true }, { readOnlyReason: 'moving', move: { toRelayId: 'relay-elm-123456', toRelayName: HOSTILE, since: '2026-11-30T10:00:00.000Z', stuck: null } });
  const fold = renderProjectSettings(doc, moving, { formatDate });
  assert.equal(fold.dataset.mode, 'moving');
  assert.equal(fold.open, true);
  assert.equal(fold.querySelector('img'), null);
  assert.equal(fold.querySelector('.project-settings-moving').textContent, `Moving to ${HOSTILE} since [2026-11-30]. It is read-only here until the move settles.`);
  assert.equal(fold.querySelector('.project-settings-stuck'), null);
  assert.deepEqual([...fold.querySelectorAll('button')].map((node) => node.dataset.pageAction), ['settings-resolve']);
  assert.equal(moveText({ toRelayId: 'relay-elm-123456' }).text, 'Moving to relay-el. It is read-only here until the move settles.');
  assert.equal(moveText(null).text, 'Moving to another relay. It is read-only here until the move settles.');
});

test('a stuck move says why, for each case', () => {
  for (const [stuckCase, words] of Object.entries({ no_answer: MOVE_STUCK_TEXT.no_answer, unpaired: MOVE_STUCK_TEXT.unpaired, too_old: MOVE_STUCK_TEXT.too_old, null: MOVE_STUCK_TEXT.unknown })) {
    const text = moveText({ toRelayName: 'elm', stuck: { since: '2026-12-01T00:00:00.000Z', case: stuckCase === 'null' ? null : stuckCase } }, { formatDate }).stuckText;
    assert.equal(text, `Stuck since [2026-12-01]: ${words}.`);
  }
  const fold = renderProjectSettings(doc, page({ moving: true }, { readOnlyReason: 'moving', move: { toRelayName: 'elm', stuck: { case: 'no_answer' } } }), { formatDate });
  assert.equal(fold.querySelector('.project-settings-stuck').textContent, `Stuck: ${MOVE_STUCK_TEXT.no_answer}.`);
});

test('the move answers in words: moved, cancelled, still moving, refused, unresolved', () => {
  assert.equal(moveOutcomeText({ ok: true, response: { state: 'moved', relay: { name: 'elm' } } }), 'Moved to elm.');
  assert.equal(moveOutcomeText({ ok: true, response: { state: 'moved', homeRelayId: 'relay-elm-123456' } }), 'Moved to relay-el.');
  assert.equal(moveOutcomeText({ ok: true, response: { ok: true, state: 'cancelled', code: 'PROJECT_MOVE_UNRESOLVED' } }), 'Cancelled: the project stays here.');
  assert.match(moveOutcomeText({ ok: true, response: { state: 'moving', unresolved: true } }), /has not answered yet/);
  assert.equal(moveOutcomeText({ ok: false, code: 'PROJECT_MOVE_REFUSED', details: { reason: 'not_paired' } }), 'Not moved: that relay is not paired with this one now. The project stays here.');
  assert.equal(moveOutcomeText({ ok: false, code: 'PROJECT_MOVE_REFUSED', details: { reason: 'target_refused', code: 'PROJECT_KEY_TAKEN' } }), 'Not moved: that relay already has a project with this key. The project stays here.');
  assert.equal(moveOutcomeText({ ok: false, code: 'PROJECT_MOVE_REFUSED', details: { reason: 'not_moving' } }), 'The project is not moving any more.');
  assert.equal(moveOutcomeText({ ok: false, code: 'PROJECT_MOVE_UNRESOLVED', refusal: 'The other relay still has not answered.' }), 'The other relay still has not answered.');
  assert.equal(moveOutcomeText({ ok: false }), 'No answer from this relay.');
});

test('the picker offers the relays that can take it, and says why the others cannot', () => {
  const answer = {
    targets: [
      { relayId: 'relay-elm', name: 'elm', offered: true },
      { relayId: 'relay-fig-123456', name: '', offered: false, reason: 'it does not answer' },
      { relayId: '', name: 'no id', offered: true },
      { relayId: 'relay-yew', name: HOSTILE, offered: false },
    ],
  };
  assert.deepEqual(targetsModel(answer), {
    offered: [{ relayId: 'relay-elm', label: 'elm' }],
    others: [
      { relayId: 'relay-fig-123456', label: 'relay-fi', reason: 'it does not answer' },
      { relayId: 'relay-yew', label: HOSTILE, reason: 'not offered' },
    ],
    emptyText: '',
  });
  assert.equal(targetsModel({ targets: [] }).emptyText, 'No paired relay to move it to.');
  assert.equal(targetsModel(null).emptyText, 'No paired relay to move it to.');

  const fold = renderProjectSettings(doc, page(), { targets: { answer } });
  assert.equal(fold.querySelector('img'), null);
  assert.deepEqual([...fold.querySelectorAll('select[name="toRelayId"] option')].map((node) => [node.value, node.textContent]), [['relay-elm', 'elm']]);
  assert.deepEqual([...fold.querySelectorAll('.project-settings-other')].map((node) => node.textContent), ['relay-fi: it does not answer', `${HOSTILE}: not offered`]);
  // The picker's select is not a setting: a save does not read it.
  assert.equal('toRelayId' in readSettingsForm(fold), false);
  assert.match(renderProjectSettings(doc, page(), { targets: { loading: true } }).textContent, /Asking the paired relays/);
});
