import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { PROJECT_LIMITS } from '../../services/project-service.mjs';
import {
  PROJECT_SETTINGS_CSS,
  MOVE_STUCK_ENDS_TEXT,
  MOVE_STUCK_TEXT,
  RULES_HELP_TEXT,
  RULES_KEPT_TEXT,
  RULES_MAX,
  RULES_NEAR,
  SETTINGS_DIALOG_TITLE,
  SETTINGS_MOVING_TEXT,
  keepTypedRules,
  moveOutcomeText,
  moveText,
  readSettingsForm,
  renderMoveStatus,
  renderProjectSettings,
  settingsDialogNode,
  settingsChanges,
  rulesCount,
  settingsModel,
  syncRulesCount,
  targetsModel,
} from './project-settings-view.mjs';
import { tEn } from './i18n-test-helper.mjs';
import { setActiveLocale } from './i18n-core.mjs';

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

test('the settings show only on a project of this relay that is not a draft', () => {
  assert.equal(settingsModel(null), null);
  assert.equal(settingsModel({ project: {} }), null);
  assert.equal(settingsModel(page({}, { home: { self: false, relayId: 'relay-b' } })), null);
  assert.equal(settingsModel(page({}, { home: null })), null);
  assert.equal(settingsModel(page({}, { readOnlyReason: 'draft' })), null);
  assert.equal(renderProjectSettings(doc, page({}, { readOnlyReason: 'draft' })), null);
  assert.equal(renderMoveStatus(doc, page({}, { readOnlyReason: 'draft' })), null);
  assert.equal(renderMoveStatus(doc, page()), null, 'no move, no status');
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
    externalChecked: false,
    staleDays: '14',
    rules: '',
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

test('the external evidence switch: shown as stored, off for a new line, disabled without a repository, sent in the repo line when it changes or is on', () => {
  const url = 'https://git.example.test/orchard.git';
  const box = (fold) => fold.querySelector('input[name="externalChecked"]');
  const offFold = renderProjectSettings(doc, page());
  assert.deepEqual([box(offFold).type, box(offFold).checked, box(offFold).disabled], ['checkbox', false, false]);
  assert.match(offFold.textContent, /Only checked evidence from other repositories/);
  const off = settingsModel(page());
  const offForm = readSettingsForm(offFold);
  assert.deepEqual(settingsChanges(off, { ...offForm, repoBranch: 'release' }).changes, { repo: { url, branch: 'release' } }, 'off stays out of the line');
  assert.deepEqual(settingsChanges(off, { ...offForm, externalChecked: true }), { changes: { repo: { url, branch: 'main', externalChecked: true } }, version: 7, repoChanged: true });
  const onPage = page({ repo: { url, branch: 'main', externalChecked: true } });
  const onFold = renderProjectSettings(doc, onPage);
  assert.equal(box(onFold).checked, true);
  const on = settingsModel(onPage);
  const onForm = readSettingsForm(onFold);
  assert.deepEqual(settingsChanges(on, onForm).changes, {});
  assert.deepEqual(settingsChanges(on, { ...onForm, externalChecked: false }).changes, { repo: { url, branch: 'main', externalChecked: false } });
  assert.deepEqual(settingsChanges(on, { ...onForm, repoBranch: 'release' }).changes, { repo: { url, branch: 'release', externalChecked: true } });
  assert.deepEqual(settingsChanges(on, { ...onForm, repoUrl: '', repoBranch: '' }).changes, { repo: null }, 'clearing the repo clears it');
  const barePage = page({ repo: null });
  const bareFold = renderProjectSettings(doc, barePage);
  assert.equal(box(bareFold).disabled, true);
  assert.deepEqual(settingsChanges(settingsModel(barePage), { ...readSettingsForm(bareFold), externalChecked: true }).changes, {}, 'never without a repository');
});

test('a moving project shows where to, since when, Resolve now and Cancel move on the page; the dialog says so in a line', () => {
  const moving = page({ moving: true }, { readOnlyReason: 'moving', move: { toRelayId: 'relay-elm-123456', toRelayName: HOSTILE, since: '2026-11-30T10:00:00.000Z', stuck: null } });
  const settings = renderProjectSettings(doc, moving, { formatDate });
  assert.equal(settings.dataset.mode, 'moving');
  assert.equal(settings.textContent, SETTINGS_MOVING_TEXT);
  assert.equal(settings.querySelector('button'), null, 'nothing to change while it moves');
  const fold = renderMoveStatus(doc, moving, { formatDate });
  assert.equal(fold.tagName, 'SECTION');
  assert.equal(fold.className, 'project-move-status');
  assert.equal(fold.dataset.projectId, 'p-quince-0001');
  assert.equal(fold.querySelector('img'), null);
  assert.equal(fold.querySelector('.project-settings-moving').textContent, `Moving to ${HOSTILE} since [2026-11-30]. It is read-only here until the move settles.`);
  assert.equal(fold.querySelector('.project-settings-stuck'), null);
  assert.deepEqual([...fold.querySelectorAll('button')].map((node) => node.dataset.pageAction), ['settings-resolve', 'settings-cancel-move']);
  assert.equal(moveText({ toRelayId: 'relay-elm-123456' }).text, 'Moving to relay-el. It is read-only here until the move settles.');
  assert.equal(moveText(null).text, 'Moving to another relay. It is read-only here until the move settles.');
});

test('a stuck move says why and what ends it, for each case', () => {
  for (const [stuckCase, key] of Object.entries({ no_answer: 'no_answer', unpaired: 'unpaired', too_old: 'too_old', null: 'unknown', other: 'unknown' })) {
    const text = moveText({ toRelayName: 'elm', stuck: { since: '2026-12-01T00:00:00.000Z', case: stuckCase === 'null' ? null : stuckCase } }, { formatDate }).stuckText;
    assert.equal(text, `Stuck since [2026-12-01]: ${MOVE_STUCK_TEXT[key]}. ${MOVE_STUCK_ENDS_TEXT[key]}`);
  }
  assert.equal(MOVE_STUCK_ENDS_TEXT.unpaired, tEn('projects.move.endsUnpaired'));
  assert.equal(MOVE_STUCK_ENDS_TEXT.too_old, tEn('projects.move.endsTooOld'));
  const fold = renderMoveStatus(doc, page({ moving: true }, { readOnlyReason: 'moving', move: { toRelayName: 'elm', stuck: { case: 'no_answer' } } }), { formatDate });
  assert.equal(fold.querySelector('.project-settings-stuck').textContent, `Stuck: ${MOVE_STUCK_TEXT.no_answer}. ${MOVE_STUCK_ENDS_TEXT.no_answer}`);
});

test('the move answers in words: moved, cancelled, still moving, refused, unresolved', () => {
  assert.equal(moveOutcomeText({ ok: true, response: { state: 'moved', relay: { name: 'elm' } } }), 'Moved to elm.');
  assert.equal(moveOutcomeText({ ok: true, response: { state: 'moved', homeRelayId: 'relay-elm-123456' } }), 'Moved to relay-el.');
  assert.equal(moveOutcomeText({ ok: true, response: { ok: true, state: 'cancelled', code: 'PROJECT_MOVE_UNRESOLVED' } }), tEn('projects.move.cancelled'));
  assert.match(moveOutcomeText({ ok: true, response: { state: 'moving', unresolved: true } }), /has not answered yet/);
  assert.equal(moveOutcomeText({ ok: false, code: 'PROJECT_MOVE_REFUSED', details: { reason: 'not_paired' } }), 'Not moved: that relay is not paired with this one now. The project stays here.');
  assert.equal(moveOutcomeText({ ok: false, code: 'PROJECT_MOVE_REFUSED', details: { reason: 'target_refused', code: 'PROJECT_KEY_TAKEN' } }), 'Not moved: that relay already has a project with this key. The project stays here.');
  assert.equal(moveOutcomeText({ ok: false, code: 'PROJECT_MOVE_REFUSED', details: { reason: 'target_refused', code: 'PROJECT_MOVE_REFUSED', targetReason: 'too_many_offers' } }), 'Not moved: that relay holds too many moves its owner has not answered yet; try again later. The project stays here.');
  assert.equal(moveOutcomeText({ ok: false, code: 'PROJECT_MOVE_REFUSED', details: { reason: 'not_moving' } }), tEn('projects.move.notMoving'));
  assert.equal(moveOutcomeText({ ok: false, code: 'PROJECT_MOVE_UNRESOLVED', refusal: 'The other relay still has not answered.' }), 'The other relay still has not answered.');
  assert.equal(moveOutcomeText({ ok: false }), tEn('projects.move.noAnswer'));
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
      { relayId: 'relay-yew', label: HOSTILE, reason: tEn('projects.move.notOffered') },
    ],
    emptyText: '',
  });
  assert.equal(targetsModel({ targets: [] }).emptyText, tEn('projects.move.noTargets'));
  assert.equal(targetsModel(null).emptyText, tEn('projects.move.noTargets'));

  const fold = renderProjectSettings(doc, page(), { targets: { answer } });
  assert.equal(fold.querySelector('img'), null);
  assert.deepEqual([...fold.querySelectorAll('select[name="toRelayId"] option')].map((node) => [node.value, node.textContent]), [['relay-elm', 'elm']]);
  assert.deepEqual([...fold.querySelectorAll('.project-settings-other')].map((node) => node.textContent), ['relay-fi: it does not answer', `${HOSTILE}: not offered`]);
  // The picker's select is not a setting: a save does not read it.
  assert.equal('toRelayId' in readSettingsForm(fold), false);
  assert.match(renderProjectSettings(doc, page(), { targets: { loading: true } }).textContent, /Asking the paired relays/);
});

test('a move that waits for the other relay\'s owner says so, not that it is stuck', () => {
  const moving = page({ moving: true }, { readOnlyReason: 'moving', move: { toRelayName: HOSTILE, awaiting: 'owner', stuck: null } });
  const fold = renderMoveStatus(doc, moving, { formatDate });
  assert.equal(fold.querySelector('img'), null);
  assert.equal(fold.querySelector('.project-settings-awaiting').textContent, `Waiting for the owner of ${HOSTILE} to accept it.`);
  assert.equal(moveText({ toRelayName: 'elm' }).awaitingText, '');
  assert.match(moveOutcomeText({ ok: true, response: { state: 'moving', awaiting: 'owner' } }), /Waiting for the other relay's owner/);
});

test('a refusal by the other relay\'s owner reads with its reason, clipped; a move that still waits reads with the relay\'s reason', () => {
  assert.equal(moveOutcomeText({ ok: true, response: { state: 'cancelled', by: 'owner', note: 'Not now' } }), 'Refused by the other relay\'s owner: Not now The project stays here.');
  assert.equal(moveOutcomeText({ ok: true, response: { state: 'cancelled', by: 'owner', note: '' } }), tEn('projects.move.ownerRefused'));
  assert.equal(moveOutcomeText({ ok: true, response: { state: 'cancelled', by: 'owner', note: 'y'.repeat(900) } }).length, 'Refused by the other relay\'s owner: '.length + 500 + ' The project stays here.'.length);
  // The relay's words for why it waits and what ends it: nothing to confirm, no cancel here alone.
  assert.equal(moveOutcomeText({ ok: false, code: 'PROJECT_MOVE_UNRESOLVED', refusal: 'It stays moving until the relays are paired again.', details: { case: 'unpaired' } }), 'It stays moving until the relays are paired again.');
});

test('the picker names a relay that takes the project at once', () => {
  const list = targetsModel({ targets: [{ relayId: 'relay-elm', name: 'elm', offered: true, note: 'it takes the project at once' }] });
  assert.deepEqual(list.offered, [{ relayId: 'relay-elm', label: 'elm (it takes the project at once)' }]);
});

test('the standing rules: a box of at most the server\'s 4,000 characters, the owner\'s text as text, a counter and what sessions get', () => {
  assert.equal(RULES_MAX, PROJECT_LIMITS.rules);
  assert.equal(RULES_MAX, 4000);
  const fold = renderProjectSettings(doc, page({ rules: `${HOSTILE}\nRun the tests first.` }));
  const box = fold.querySelector('.project-settings-form textarea[name="rules"]');
  assert.equal(box.maxLength, 4000);
  assert.equal(box.value, `${HOSTILE}\nRun the tests first.`);
  assert.equal(box.defaultValue, box.value, 'what the box shows counts as not typed');
  assert.equal(fold.querySelector('img'), null);
  assert.equal(readSettingsForm(fold).rules, box.value);
  const row = box.closest('.project-settings-rules-field');
  assert.equal(row.querySelector('.project-settings-label').textContent, tEn('projects.settings.rules'));
  assert.equal(row.querySelector('.project-settings-hint').textContent, RULES_HELP_TEXT);
  assert.match(RULES_HELP_TEXT, /first prompt/);
  assert.match(RULES_HELP_TEXT, /read_project/);
  const shown = row.querySelector('.project-settings-count');
  assert.equal(shown.textContent, `${box.value.length} / 4,000 characters`);
  assert.equal(shown.getAttribute('aria-hidden'), 'true', 'the counter is seen, not read out');
  const live = row.querySelector('.project-settings-live');
  assert.equal(live.getAttribute('aria-live'), 'polite');
  assert.equal(live.textContent, '');
  // The box is not inside the label with the counter: the box's name stays the label's.
  assert.equal(box.closest('label').querySelector('.project-settings-live'), null);
  // A project without rules: an empty box.
  assert.equal(renderProjectSettings(doc, page()).querySelector('textarea[name="rules"]').value, '');
});

test('the rules counter: seen at every key, read out only near the limit and at it', () => {
  assert.deepEqual(rulesCount(0), { text: '0 / 4,000 characters', band: 'under', live: '' });
  assert.deepEqual(rulesCount(1234), { text: '1,234 / 4,000 characters', band: 'under', live: '' });
  assert.equal(RULES_NEAR, 3600);
  assert.deepEqual(rulesCount(3599).band, 'under');
  assert.deepEqual(rulesCount(3600), { text: '3,600 / 4,000 characters', band: 'near', live: '400 characters left of 4,000.' });
  assert.deepEqual(rulesCount(4000), { text: '4,000 / 4,000 characters', band: 'at', live: 'The limit is 4,000 characters.' });
  const fold = renderProjectSettings(doc, page());
  const box = fold.querySelector('textarea[name="rules"]');
  const shown = fold.querySelector('.project-settings-count');
  const live = fold.querySelector('.project-settings-live');
  // What each key press leaves in the live region, and how often it changed.
  const observed = new window.MutationObserver(() => {});
  observed.observe(live, { childList: true, characterData: true, subtree: true });
  const type = (value) => {
    box.value = value;
    box.dispatchEvent(new window.Event('input', { bubbles: true }));
    return [shown.textContent, live.textContent];
  };
  assert.deepEqual(type('a'.repeat(10)), ['10 / 4,000 characters', '']);
  assert.deepEqual(type('a'.repeat(3000)), ['3,000 / 4,000 characters', '']);
  assert.deepEqual(type('a'.repeat(3600)), ['3,600 / 4,000 characters', '400 characters left of 4,000.']);
  assert.deepEqual(type('a'.repeat(3700)), ['3,700 / 4,000 characters', '400 characters left of 4,000.'], 'within the band, nothing new is read out');
  assert.deepEqual(type('a'.repeat(4000)), ['4,000 / 4,000 characters', 'The limit is 4,000 characters.']);
  assert.deepEqual(type('a'.repeat(20)), ['20 / 4,000 characters', '']);
  const changes = observed.takeRecords().length;
  observed.disconnect();
  assert.equal(changes, 3, 'the live region changed once per band: near, at, under');
  // The counter's band, for its colour: the warning colour at the limit.
  assert.equal(shown.dataset.band, 'under');
  type('a'.repeat(4000));
  assert.equal(shown.dataset.band, 'at');
  assert.equal(renderProjectSettings(doc, page()).querySelector('.project-settings-count').dataset.band, 'under');
  assert.match(PROJECT_SETTINGS_CSS, /\.project-settings-count\[data-band="at"\] \{ color: var\(--warn\);/);
  syncRulesCount(null);
});

test('a save sends the standing rules when they changed, as typed', () => {
  const model = settingsModel(page({ rules: 'Run the tests first.' }));
  const form = readSettingsForm(renderProjectSettings(doc, page({ rules: 'Run the tests first.' })));
  assert.deepEqual(settingsChanges(model, form).changes, {});
  assert.deepEqual(settingsChanges(model, { ...form, rules: 'Run the tests first.\nNo force pushes.' }).changes, { rules: 'Run the tests first.\nNo force pushes.' });
  assert.deepEqual(settingsChanges(model, { ...form, rules: '' }).changes, { rules: '' });
});

test('rules typed while the project changed stay in the box of the newer version, with the warning', () => {
  const fold = renderProjectSettings(doc, page({ rules: 'Theirs', version: 8 }));
  assert.equal(keepTypedRules(fold, { typed: 'Mine', shown: 'Old' }), true);
  assert.equal(fold.querySelector('textarea[name="rules"]').value, 'Mine');
  assert.equal(fold.querySelector('.project-settings-rules-kept').textContent, RULES_KEPT_TEXT);
  assert.equal(fold.querySelector('.project-settings-count').textContent, '4 / 4,000 characters');
  // Nothing typed, or typed what is saved now: nothing kept, no warning.
  const plain = renderProjectSettings(doc, page({ rules: 'Theirs', version: 8 }));
  assert.equal(keepTypedRules(plain, null), false);
  assert.equal(keepTypedRules(plain, { typed: 'Theirs', shown: 'Old' }), false);
  assert.equal(plain.querySelector('.project-settings-rules-kept'), null);
  assert.equal(plain.querySelector('textarea[name="rules"]').value, 'Theirs');
});

test('a waiting repository proposal: who proposed it, the line as text, Confirm, Edit, Dismiss; none without one', () => {
  const proposal = { proposalId: 'rpo_quince01', url: 'https://example.com/fork.git', branch: 'release', proposedByText: 'Setup pass' };
  const fold = renderProjectSettings(doc, page({}, { repoProposal: proposal }), { open: true });
  const node = fold.querySelector('.project-settings-proposal');
  assert.ok(node);
  assert.equal(node.dataset.proposalId, 'rpo_quince01');
  assert.equal(node.querySelector('.project-settings-proposal-line').textContent, 'Proposed by Setup pass: https://example.com/fork.git on release');
  assert.match(node.textContent, /Not in use until you confirm it: commit checks use the repository below/);
  assert.equal(node.querySelector('a'), null, 'never a link');
  assert.deepEqual([...node.querySelectorAll('button')].map((b) => [b.textContent, b.dataset.pageAction, b.dataset.projectId, b.dataset.proposalId]), [
    [tEn('common.action.confirm'), 'settings-repo-confirm', 'p-quince-0001', 'rpo_quince01'],
    [tEn('common.action.edit'), 'settings-repo-edit', 'p-quince-0001', 'rpo_quince01'],
    [tEn('projects.settings.dismiss'), 'settings-repo-dismiss', 'p-quince-0001', 'rpo_quince01'],
  ]);
  // It comes before the confirmed line's fields, which stay as they are.
  assert.ok(node.compareDocumentPosition(fold.querySelector('[name="repoUrl"]')) & window.Node.DOCUMENT_POSITION_FOLLOWING);
  assert.equal(fold.querySelector('[name="repoUrl"]').value, 'https://git.example.test/orchard.git');
  // Hostile text stays one line of text.
  const hostile = renderProjectSettings(doc, page({}, { repoProposal: { ...proposal, url: `${HOSTILE}‮\nx`, proposedByText: HOSTILE } }));
  assert.equal(hostile.querySelector('img'), null);
  assert.equal(hostile.querySelector('.project-settings-proposal-url').textContent, `${HOSTILE} x`);
  for (const none of [undefined, null, {}, { proposalId: 'rpo_x' }, { url: 'https://example.com/a.git' }]) {
    assert.equal(renderProjectSettings(doc, page({}, { repoProposal: none })).querySelector('.project-settings-proposal'), null, JSON.stringify(none));
  }
});

test('the settings dialog: a titled native dialog with a ✕ and a body; the CSS lets its body scroll and keeps Save in sight', () => {
  const dialog = settingsDialogNode(doc);
  assert.equal(dialog.tagName, 'DIALOG');
  assert.equal(dialog.className, 'project-settings-dialog');
  const title = dialog.querySelector('h2');
  assert.equal(title.textContent, SETTINGS_DIALOG_TITLE);
  assert.equal(dialog.getAttribute('aria-labelledby'), title.id);
  const close = dialog.querySelector('[data-settings-close]');
  assert.equal(close.type, 'button');
  assert.equal(close.getAttribute('aria-label'), tEn('common.action.close'));
  assert.ok(dialog.querySelector('.project-settings-dialog-body'));
  assert.equal(dialog.open, false, 'closed until the gear opens it');
  assert.match(PROJECT_SETTINGS_CSS, /\.project-settings-dialog\[open\] \{ display: flex; \}/);
  assert.match(PROJECT_SETTINGS_CSS, /\.project-settings-dialog-body \{ overflow: auto;/);
  assert.match(PROJECT_SETTINGS_CSS, /\.project-settings-form > \.project-settings-actions \{\s*position: sticky;/);
  assert.match(PROJECT_SETTINGS_CSS, /@media \(max-width: 680px\)[^]*\.project-settings-dialog-close \{ min-height: 44px; min-width: 44px; \}/);
  assert.doesNotMatch(PROJECT_SETTINGS_CSS, /\.project-settings-head\b/, 'no fold summary any more');
});

test('the rules counter keeps en-US digits on an English page and takes the page language otherwise', () => {
  assert.equal(rulesCount(1234).text, '1,234 / 4,000 characters');
  setActiveLocale('fr', {});
  try {
    const n = new Intl.NumberFormat('fr');
    assert.equal(rulesCount(1234).text, `${n.format(1234)} / ${n.format(4000)} characters`);
  } finally {
    setActiveLocale('en');
  }
  // An English page in a de-DE browser formats in de-DE elsewhere, yet keeps en-US digits here.
  setActiveLocale('en', {}, 'de-DE');
  try {
    assert.equal(rulesCount(1234).text, '1,234 / 4,000 characters');
  } finally {
    setActiveLocale('en');
  }
});
