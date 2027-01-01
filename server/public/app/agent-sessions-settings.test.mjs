import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AGENT_RIGHTS,
  AGENT_RIGHT_DESCRIPTIONS,
  AGENT_RIGHT_LEVELS,
} from '../../../shared/remote-relay-contract.mjs';
import {
  AGENT_RIGHT_HELP,
  AGENT_RIGHT_LABELS,
  AGENT_SESSIONS_DEFAULT_LIMITS,
  AGENT_SESSIONS_DEFAULT_WAIT_SECONDS,
  AGENT_SESSIONS_SOCKET_EVENT,
  agentRightGrantsHtml,
  agentRightLabel,
  agentRightLevelSavedText,
  agentRightLevelsHtml,
  agentRightRevokedText,
  agentSessionsSavedText,
  agentSessionsViewModel,
  clampAgentPrompts,
  clampWaitSeconds,
  classifyAgentSessionsLoad,
  formatAgentPromptsLabel,
  formatWaitMinutesLabel,
  loopGuardOffListHtml,
  normalizeAgentRights,
  normalizeAgentSessionsLimits,
  normalizeAgentSessionsSettings,
} from './agent-sessions-settings.mjs';
import { tEn } from './i18n-test-helper.mjs';

// The loop guard's range rides along in the same limits.
const PROMPT_LIMITS = { minAgentPrompts: 10, maxAgentPrompts: 500, agentPromptsStep: 10 };
const LIMITS = { minWaitSeconds: 120, maxWaitSeconds: 3600, stepSeconds: 60, ...PROMPT_LIMITS };
const SETTINGS = { enabled: true, maxWaitSeconds: 600, agentPromptsBeforeAsking: 30, loopGuardOff: [], rights: null, limits: LIMITS, maxActiveSessions: 4 };

test('the socket event and the defaults are the ones the relay documents', () => {
  assert.equal(AGENT_SESSIONS_SOCKET_EVENT, 'agent_sessions_settings_updated');
  assert.equal(AGENT_SESSIONS_DEFAULT_WAIT_SECONDS, 600);
  assert.deepEqual({ ...AGENT_SESSIONS_DEFAULT_LIMITS }, LIMITS);
});

test('seconds read as minutes', () => {
  assert.equal(formatWaitMinutesLabel(600), '10 min');
  assert.equal(formatWaitMinutesLabel(120), '2 min');
  assert.equal(formatWaitMinutesLabel(3600), '60 min');
  assert.equal(formatWaitMinutesLabel('900'), '15 min');
  // A step below a minute still gets a truthful label.
  assert.equal(formatWaitMinutesLabel(150), '2.5 min');
  assert.equal(formatWaitMinutesLabel(100), '1.7 min');
  for (const value of [null, undefined, '', 'soon', 0, -60, NaN, true]) {
    assert.equal(formatWaitMinutesLabel(value), '');
  }
});

test('a wait is clamped to the limits and lands on a step', () => {
  assert.equal(clampWaitSeconds(600, LIMITS), 600);
  assert.equal(clampWaitSeconds('1800', LIMITS), 1800);
  assert.equal(clampWaitSeconds(30, LIMITS), 120);
  assert.equal(clampWaitSeconds(99999, LIMITS), 3600);
  assert.equal(clampWaitSeconds(629, LIMITS), 600);
  assert.equal(clampWaitSeconds(631, LIMITS), 660);
  // Steps count from the minimum, as a range input does.
  assert.equal(clampWaitSeconds(200, { minWaitSeconds: 90, maxWaitSeconds: 600, stepSeconds: 60 }), 210);
  // A maximum off the grid is never overshot.
  assert.equal(clampWaitSeconds(1000, { minWaitSeconds: 100, maxWaitSeconds: 250, stepSeconds: 100 }), 200);
  // Not a number: the fallback, clamped the same way.
  assert.equal(clampWaitSeconds('', LIMITS, 900), 900);
  assert.equal(clampWaitSeconds(undefined, LIMITS), 600);
  assert.equal(clampWaitSeconds(null, LIMITS, 30), 120);
  // No limits yet: the documented defaults.
  assert.equal(clampWaitSeconds(7200), 3600);
  assert.equal(clampWaitSeconds(10, null), 120);
});

test('unusable limits fall back to the defaults', () => {
  assert.deepEqual(normalizeAgentSessionsLimits(null), LIMITS);
  assert.deepEqual(normalizeAgentSessionsLimits({ minWaitSeconds: 'x', maxWaitSeconds: -5, stepSeconds: 0 }), LIMITS);
  assert.deepEqual(
    normalizeAgentSessionsLimits({ minWaitSeconds: 60, maxWaitSeconds: 1800, stepSeconds: 30 }),
    { minWaitSeconds: 60, maxWaitSeconds: 1800, stepSeconds: 30, ...PROMPT_LIMITS },
  );
  // A maximum below the minimum would make a slider that cannot move.
  assert.deepEqual(
    normalizeAgentSessionsLimits({ minWaitSeconds: 600, maxWaitSeconds: 300, stepSeconds: 60 }),
    { minWaitSeconds: 600, maxWaitSeconds: 600, stepSeconds: 60, ...PROMPT_LIMITS },
  );
});

test('the state takes the payload and keeps what a partial one leaves out', () => {
  assert.deepEqual(normalizeAgentSessionsSettings(SETTINGS), SETTINGS);
  // The POST answer's extra fields are not state.
  assert.deepEqual(normalizeAgentSessionsSettings({ ok: true, status: 200, ...SETTINGS }), SETTINGS);
  assert.deepEqual(normalizeAgentSessionsSettings({ enabled: false }, SETTINGS), { ...SETTINGS, enabled: false });
  assert.deepEqual(normalizeAgentSessionsSettings({ maxWaitSeconds: 1200 }, SETTINGS), { ...SETTINGS, maxWaitSeconds: 1200 });
  // The first payload without the rest: off, and the documented defaults.
  assert.deepEqual(normalizeAgentSessionsSettings({}), {
    enabled: false,
    maxWaitSeconds: 600,
    agentPromptsBeforeAsking: 30,
    loopGuardOff: [],
    rights: null,
    limits: LIMITS,
    maxActiveSessions: null,
  });
  // Only `true` switches it on.
  assert.equal(normalizeAgentSessionsSettings({ enabled: 'yes' }).enabled, false);
  for (const payload of [null, undefined, 'x', 7, []]) {
    assert.equal(normalizeAgentSessionsSettings(payload, SETTINGS), SETTINGS);
    assert.equal(normalizeAgentSessionsSettings(payload), null);
  }
});

test('a 404 means an older relay, anything else that fails is only a failed read', () => {
  assert.equal(classifyAgentSessionsLoad({ ok: true, status: 200, ...SETTINGS }), 'loaded');
  assert.equal(classifyAgentSessionsLoad({ ok: true, status: 200, ...SETTINGS, enabled: false }), 'loaded');
  assert.equal(classifyAgentSessionsLoad({ ok: false, status: 404, error: 'Request failed (404)' }), 'unsupported');
  // A 200 that is not the settings (a catch-all answered) is no newer relay either.
  assert.equal(classifyAgentSessionsLoad({ ok: true, status: 200 }), 'unsupported');
  assert.equal(classifyAgentSessionsLoad({ ok: false, status: 500, error: 'boom' }), 'failed');
  assert.equal(classifyAgentSessionsLoad({ ok: false, status: 401, error: 'Unauthorized' }), 'failed');
  assert.equal(classifyAgentSessionsLoad({ ok: false, status: 0, code: 'NETWORK', error: 'offline' }), 'failed');
  // Network requests paused.
  assert.equal(classifyAgentSessionsLoad(null), 'failed');
});

test('the section is hidden until the relay answers, and for good on an older relay', () => {
  assert.equal(agentSessionsViewModel().hidden, true);
  assert.equal(agentSessionsViewModel({ unsupported: true }).hidden, true);
  assert.equal(agentSessionsViewModel({ settings: SETTINGS, unsupported: true }).hidden, true);
  assert.equal(agentSessionsViewModel({ settings: SETTINGS }).hidden, false);
  // The first read failed: shown, but nothing can be changed.
  const failed = agentSessionsViewModel({ loadFailed: true });
  assert.equal(failed.hidden, false);
  assert.equal(failed.toggle.checked, false);
  assert.equal(failed.toggle.disabled, true);
  assert.equal(failed.slider.disabled, true);
  assert.equal(failed.capText, '');
});

test('the slider takes range, step and value from the settings and is off with the switch', () => {
  const on = agentSessionsViewModel({ settings: SETTINGS });
  assert.deepEqual(on.toggle, { checked: true, disabled: false });
  assert.deepEqual(on.slider, { min: 120, max: 3600, step: 60, value: 600, label: '10 min', disabled: false });
  assert.equal(on.capText, tEn('claude.sessions.cap', { count: 4 }));

  const off = agentSessionsViewModel({ settings: { ...SETTINGS, enabled: false, maxWaitSeconds: 1800 } });
  assert.deepEqual(off.toggle, { checked: false, disabled: false });
  // The wait limit also applies to paired relays, so it stays adjustable.
  assert.equal(off.slider.disabled, false);
  // Still showing what is stored.
  assert.equal(off.slider.value, 1800);
  assert.equal(off.slider.label, '30 min');

  const saving = agentSessionsViewModel({ settings: SETTINGS, saving: true });
  assert.equal(saving.toggle.disabled, true);
  assert.equal(saving.slider.disabled, true);

  const other = agentSessionsViewModel({
    settings: { enabled: true, maxWaitSeconds: 300, limits: { minWaitSeconds: 60, maxWaitSeconds: 900, stepSeconds: 30 }, maxActiveSessions: null },
  });
  assert.deepEqual(other.slider, { min: 60, max: 900, step: 30, value: 300, label: '5 min', disabled: false });
  assert.equal(other.capText, '');
});

test('the status line says what was saved', () => {
  assert.equal(agentSessionsSavedText('enabled', SETTINGS), tEn('claude.sessions.enabled'));
  assert.equal(
    agentSessionsSavedText('enabled', { ...SETTINGS, enabled: false }),
    tEn('claude.sessions.disabled'),
  );
  assert.equal(
    agentSessionsSavedText('maxWaitSeconds', { ...SETTINGS, maxWaitSeconds: 1500 }),
    tEn('claude.wait.saved', { wait: tEn('claude.wait.minutes', { minutes: 25 }) }),
  );
});

// ─── The loop guard ──────────────────────────────────────────────────────────

const LOOP_LIMITS = { ...LIMITS, minAgentPrompts: 10, maxAgentPrompts: 500, agentPromptsStep: 10 };

test('the loop guard number: its view model, "Never ask" at 0, and what a typed value becomes', () => {
  const view = (agentPromptsBeforeAsking) => agentSessionsViewModel({ settings: normalizeAgentSessionsSettings({ ...SETTINGS, limits: LOOP_LIMITS, agentPromptsBeforeAsking }) }).agentPrompts;
  assert.deepEqual(view(30), { min: 0, max: 500, step: 10, value: 30, label: tEn('claude.loopGuard.askAfter', { count: 30 }), disabled: false });
  assert.deepEqual(view(0), { min: 0, max: 500, step: 10, value: 0, label: tEn('claude.loopGuard.never'), disabled: false });
  assert.equal(formatAgentPromptsLabel(120), tEn('claude.loopGuard.askAfter', { count: 120 }));
  // An older relay that sends no number: the default, and a partial payload keeps it.
  const older = normalizeAgentSessionsSettings(SETTINGS);
  assert.equal(older.agentPromptsBeforeAsking, 30);
  assert.deepEqual(older.loopGuardOff, []);
  assert.equal(normalizeAgentSessionsSettings({ enabled: false }, { ...older, agentPromptsBeforeAsking: 0 }).agentPromptsBeforeAsking, 0);
  assert.equal(agentSessionsViewModel({ settings: null, loadFailed: true }).agentPrompts.disabled, true);
  assert.equal(agentSessionsViewModel({ settings: older, saving: true }).agentPrompts.disabled, true);

  for (const [typed, sent] of [[0, 0], ['4', 0], [5, 10], [14, 10], [15, 20], [499, 500], [9000, 500], ['', 30], ['x', 30], [null, 30]]) {
    assert.equal(clampAgentPrompts(typed, LOOP_LIMITS, 30), sent, String(typed));
  }
  assert.equal(agentSessionsSavedText('agentPromptsBeforeAsking', { agentPromptsBeforeAsking: 0 }), tEn('claude.loopGuard.savedNever'));
  assert.equal(agentSessionsSavedText('agentPromptsBeforeAsking', { agentPromptsBeforeAsking: 50 }), tEn('claude.loopGuard.saved', { count: 50 }));
  assert.equal(agentSessionsSavedText('loopGuardOff', {}), tEn('claude.loopGuard.revoked'));
});

test('the off-list renders one row per session with Revoke, its titles escaped', () => {
  const settings = normalizeAgentSessionsSettings({
    ...SETTINGS,
    loopGuard: { off: [{ conversationId: 'c-lead', title: '<img src=x onerror=alert(1)> & "Lead"', since: '2026-11-14T10:00:00.000Z' }, { conversationId: 'c-untitled-1234', title: '' }, { title: 'no id' }] },
  });
  assert.equal(settings.loopGuardOff.length, 2, 'an entry without an id is dropped');
  const { html, hidden } = agentSessionsViewModel({ settings }).loopGuardOff;
  assert.equal(hidden, false);
  assert.match(html, /Loop guard off for: <strong>&lt;img src=x onerror=alert\(1\)&gt; &amp; &quot;Lead&quot;<\/strong>/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /data-loop-guard-revoke="c-lead"/);
  assert.match(html, /Loop guard off for: <strong>session c-untitl<\/strong>/);
  assert.equal((html.match(/>Revoke<\/button>/g) || []).length, 2);
  assert.match(loopGuardOffListHtml([{ conversationId: 'c-1', title: 'A' }], { disabled: true }), / disabled>Revoke/);
  assert.equal(agentSessionsViewModel({ settings: normalizeAgentSessionsSettings(SETTINGS) }).loopGuardOff.hidden, true, 'nothing listed: hidden');
});

// ─── Agent rights ────────────────────────────────────────────────────────────

const RIGHTS = {
  levels: { groups: 'ask' },
  grants: [
    { conversationId: 'c-old', title: 'Older lead', right: 'groups', since: '2026-12-01T08:00:00.000Z' },
    { conversationId: 'c-new', title: '<img src=x onerror=alert(1)> & "Lead"', right: 'groups', since: '2026-12-02T08:00:00.000Z' },
  ],
};

test('the labels and help lines mirror the contract\'s rights', () => {
  assert.deepEqual(Object.keys(AGENT_RIGHT_LABELS), [...AGENT_RIGHTS]);
  assert.deepEqual(Object.keys(AGENT_RIGHT_HELP), [...AGENT_RIGHTS]);
  assert.deepEqual(AGENT_RIGHT_LEVELS, ['ask', 'always']);
  assert.equal(AGENT_RIGHT_LABELS.groups, tEn('claude.right.groups'));
  assert.equal(AGENT_RIGHT_LABELS.slices, tEn('claude.right.slices'));
  assert.equal(AGENT_RIGHT_LABELS.milestones, tEn('claude.right.milestones'));
  assert.equal(AGENT_RIGHT_HELP.milestones, tEn('claude.right.milestonesHelp'));
  // Each line says what the contract's description says.
  for (const right of AGENT_RIGHTS) assert.ok(AGENT_RIGHT_HELP[right].includes(AGENT_RIGHT_DESCRIPTIONS[right]), right);
  for (const right of AGENT_RIGHTS) assert.match(AGENT_RIGHT_HELP[right], /^every agent on this relay may .+ without asking$/);
  // A right the mirror does not know: its id.
  assert.equal(agentRightLabel('later_right'), 'later_right');
  assert.equal(agentRightLabel('toString'), 'toString');
});

test('rights: levels in the relay\'s order, grants newest first, junk dropped, a partial payload keeps the rest', () => {
  const rights = normalizeAgentRights({
    levels: { groups: 'always', later_right: 'maybe', 'Bad Id': 'always' },
    grants: [
      ...RIGHTS.grants,
      { conversationId: '  c-pad  ', right: 'groups' },
      { conversationId: '', right: 'groups', title: 'no id' },
      { conversationId: 'c-x', right: 7 },
      null,
      'grant',
    ],
  });
  assert.deepEqual(rights.levels, { groups: 'always', later_right: 'ask' });
  assert.deepEqual(rights.grants.map((grant) => grant.conversationId), ['c-new', 'c-old', 'c-pad']);
  assert.deepEqual(rights.grants[2], { conversationId: 'c-pad', title: '', right: 'groups', since: '' });
  // A part left out keeps what was there.
  assert.deepEqual(normalizeAgentRights({ levels: { groups: 'always' } }, RIGHTS).grants, RIGHTS.grants);
  assert.deepEqual(normalizeAgentRights({ grants: [] }, RIGHTS).levels, { groups: 'ask' });
  for (const raw of [null, undefined, 'x', [], 3]) assert.equal(normalizeAgentRights(raw, RIGHTS), null);

  // In the section's state: null until a payload had them, then kept.
  assert.equal(normalizeAgentSessionsSettings({ enabled: true }).rights, null);
  const loaded = normalizeAgentSessionsSettings({ ...SETTINGS, rights: RIGHTS });
  assert.deepEqual(loaded.rights.levels, { groups: 'ask' });
  assert.deepEqual(normalizeAgentSessionsSettings({ enabled: false }, loaded).rights, loaded.rights);
});

test('each right draws its label, Ask / Always allow under its own name, and what Always allow means', () => {
  const html = agentRightLevelsHtml({ groups: 'always', later_right: 'ask' });
  assert.match(html, /<span class="agent-sessions-right-label" id="agent-right-label-groups">Create session groups<\/span>/);
  assert.match(html, /role="radiogroup" aria-labelledby="agent-right-label-groups"/);
  assert.match(html, /name="agent-right-level-groups" value="ask" data-agent-right="groups"> Ask/);
  assert.match(html, /name="agent-right-level-groups" value="always" data-agent-right="groups" checked> Always allow/);
  assert.match(html, /Always allow: every agent on this relay may create session groups and place sessions in them without asking\./);
  // A right the mirror does not know: its id, a generic line, a group of its own.
  assert.match(html, /id="agent-right-label-later_right">later_right</);
  assert.match(html, /name="agent-right-level-later_right" value="ask" data-agent-right="later_right" checked>/);
  assert.match(html, /Always allow: every agent on this relay may do this without asking\./);
  assert.equal((html.match(/ disabled/g) || []).length, 0);
  assert.equal((agentRightLevelsHtml({ groups: 'ask' }, { disabled: true }).match(/ disabled>/g) || []).length, 2);
});

test('the grants list: "<right> allowed for: <title>" with Revoke, titles escaped, the id without a title', () => {
  const settings = normalizeAgentSessionsSettings({ ...SETTINGS, rights: { ...RIGHTS, grants: [...RIGHTS.grants, { conversationId: 'c-untitled-1234', right: 'groups', since: '2026-11-30T00:00:00.000Z' }] } });
  const view = agentSessionsViewModel({ settings }).rights;
  assert.equal(view.hidden, false);
  assert.equal(view.grantsHidden, false);
  assert.equal(view.signature, 'groups');
  assert.deepEqual(view.levels, [{ right: 'groups', level: 'ask' }]);
  const rows = view.grantsHtml.split('</div>').filter(Boolean);
  assert.equal(rows.length, 3);
  assert.match(rows[0], /Create session groups allowed for: <strong>&lt;img src=x onerror=alert\(1\)&gt; &amp; &quot;Lead&quot;<\/strong>/);
  assert.doesNotMatch(view.grantsHtml, /<img/);
  assert.match(rows[0], /data-agent-right-revoke="c-new" data-agent-right-revoke-right="groups"/);
  assert.match(rows[1], /allowed for: <strong>Older lead<\/strong>/);
  assert.match(rows[2], /allowed for: <strong>c-untitled-1234<\/strong>/);
  assert.equal((view.grantsHtml.match(/>Revoke<\/button>/g) || []).length, 3);
  assert.match(agentRightGrantsHtml([{ conversationId: 'c-1', title: 'A', right: 'groups' }], { disabled: true }), / disabled>Revoke/);

  // Saving: every control is off.
  const saving = agentSessionsViewModel({ settings, saving: true }).rights;
  assert.equal(saving.disabled, true);
  assert.equal((saving.levelsHtml.match(/ disabled>/g) || []).length, 2);
  assert.equal((saving.grantsHtml.match(/ disabled>Revoke/g) || []).length, 3);
});

test('no grants: the list is hidden; no rights (an older relay): the part is hidden', () => {
  const none = agentSessionsViewModel({ settings: normalizeAgentSessionsSettings({ ...SETTINGS, rights: { levels: { groups: 'ask' }, grants: [] } }) }).rights;
  assert.equal(none.hidden, false);
  assert.equal(none.grantsHidden, true);
  assert.equal(none.grantsHtml, '');
  const older = agentSessionsViewModel({ settings: normalizeAgentSessionsSettings(SETTINGS) }).rights;
  assert.equal(older.hidden, true);
  assert.equal(older.levelsHtml, '');
  assert.equal(agentSessionsViewModel({ settings: normalizeAgentSessionsSettings({ ...SETTINGS, rights: { levels: {}, grants: RIGHTS.grants } }) }).rights.hidden, true);
  assert.equal(agentSessionsViewModel({ loadFailed: true }).rights.hidden, true);
});

test('the status lines of the rights', () => {
  assert.equal(agentRightLevelSavedText('groups', 'always'), tEn('claude.right.savedAlways', { right: tEn('claude.right.groups') }));
  assert.equal(agentRightLevelSavedText('groups', 'ask'), tEn('claude.right.savedAsk', { right: tEn('claude.right.groups') }));
  assert.equal(agentRightRevokedText('groups'), tEn('claude.right.revoked', { right: tEn('claude.right.groups') }));
});

test('loopGuardOffListHtml keeps $ patterns in a title as typed', () => {
  for (const title of ['cost $$ fix', 'run $& now', 'a $` b']) {
    const html = loopGuardOffListHtml([{ conversationId: 'conv-fixture-1', title }]);
    const shown = title.replace(/&/g, '&amp;');
    assert.ok(html.includes(tEn('claude.loopGuard.offFor').split('{title}').join(`<strong>${shown}</strong>`)), html);
  }
});
