import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildProjectImportRequest,
  PROJECT_IMPORT_DECIDED,
  PROJECT_IMPORT_KIND,
  PROJECT_IMPORT_PROVIDERS,
  PROJECT_IMPORT_TEXT,
  projectImportAnswerRefusal,
  projectImportAnswerRequest,
  projectImportLine,
  projectImportOutcomeKey,
  projectImportOutcomeLine,
  projectImportProviderOptions,
  projectImportStartError,
  projectKeyProblem,
  withProjectImportOutcomes,
} from './project-import-view.mjs';
import { newChatProviderOptions } from './new-chat-providers.mjs';
import { tEn } from './i18n-test-helper.mjs';

const HOSTILE = '<img src=x onerror=alert(1)>';
const ZERO = { milestones: 0, slices: 0, verified: 0, implemented: 0, in_progress: 0, ready: 0, planned: 0, dropped: 0 };

test('the card line: totals, then the states that are not zero in their order', () => {
  assert.equal(
    projectImportLine({ key: 'walnut', counts: { ...ZERO, milestones: 3, slices: 12, planned: 4, verified: 2, in_progress: 1, implemented: 5 } }),
    'Import of walnut: 3 milestones, 12 slices (2 verified, 5 implemented, 1 in progress, 4 planned)',
  );
  assert.equal(
    projectImportLine({ key: 'walnut', counts: { ...ZERO, milestones: 2, slices: 7, dropped: 1, ready: 6 } }),
    'Import of walnut: 2 milestones, 7 slices (6 ready, 1 dropped)',
  );
});

test('the card line: singulars for one, no parenthesis when every state is zero', () => {
  assert.equal(projectImportLine({ key: 'walnut', counts: { ...ZERO, milestones: 1, slices: 1, planned: 1 } }), 'Import of walnut: 1 milestone, 1 slice (1 planned)');
  assert.equal(projectImportLine({ key: 'walnut', counts: ZERO }), 'Import of walnut: 0 milestones, 0 slices');
  assert.equal(projectImportLine({ key: 'walnut' }), 'Import of walnut: 0 milestones, 0 slices', 'no counts yet');
  // Not a count: read as zero.
  assert.equal(projectImportLine({ key: 'walnut', counts: { milestones: -1, slices: '4', verified: 1.5 } }), 'Import of walnut: 0 milestones, 0 slices');
});

test('the card line keeps a hostile key as plain text', () => {
  const line = projectImportLine({ key: HOSTILE, counts: { ...ZERO, slices: 1, verified: 1 } });
  assert.equal(line, `Import of ${HOSTILE}: 0 milestones, 1 slice (1 verified)`);
});

test('the outcome line after Confirm and after Discard', () => {
  assert.equal(projectImportOutcomeLine('confirm', 'walnut'), 'Confirmed: walnut is active.');
  assert.equal(projectImportOutcomeLine('discard', 'walnut'), 'Discarded: the draft walnut is deleted.');
  assert.equal(projectImportOutcomeLine('discard', HOSTILE), `Discarded: the draft ${HOSTILE} is deleted.`);
  assert.equal(projectImportOutcomeLine('maybe', 'walnut'), '');
});

test('import mode offers only the import providers, in New Chat\'s order', () => {
  assert.deepEqual(PROJECT_IMPORT_PROVIDERS, ['github', 'openai', 'claude']);
  const on = { enabled: true };
  const all = newChatProviderOptions({ copilot: on, openai: on, claude: on, claudeApi: on, claudeCloud: on, cursor: on, grok: on, deepseek: on });
  assert.deepEqual(projectImportProviderOptions(all).map((option) => option.value), ['claude', 'github', 'openai'], 'no Claude API or DeepSeek; A to Z as New Chat');
  assert.deepEqual(projectImportProviderOptions(newChatProviderOptions({ copilot: { enabled: false }, cursor: on, grok: on })), []);
  assert.deepEqual(projectImportProviderOptions(null), []);
});

test('the key is checked as the relay checks it', () => {
  assert.equal(projectKeyProblem('walnut'), '');
  assert.equal(projectKeyProblem('Walnut-2_b'), '', 'stored lowercase');
  assert.match(projectKeyProblem(''), /key/);
  assert.match(projectKeyProblem('-walnut'), /letters, digits/);
  assert.match(projectKeyProblem('wal nut'), /letters, digits/);
  assert.match(projectKeyProblem(HOSTILE), /letters, digits/);
  assert.match(projectKeyProblem('prj_walnut'), /prj_/);
  assert.match(projectKeyProblem('w'.repeat(41)), /40/);
  assert.equal(projectKeyProblem('w'.repeat(40)), '');
});

test('the bootstrap\'s projectImport: trimmed, the key lowercase, repo and branch only when given', () => {
  assert.deepEqual(buildProjectImportRequest({ key: ' Walnut ', name: ' Walnut ' }), { ok: true, projectImport: { key: 'walnut', name: 'Walnut' } });
  assert.deepEqual(
    buildProjectImportRequest({ key: 'walnut', name: 'Walnut', repo: ' https://example.com/x.git ', branch: ' main ' }),
    { ok: true, projectImport: { key: 'walnut', name: 'Walnut', repo: 'https://example.com/x.git', branch: 'main' } },
  );
  assert.deepEqual(buildProjectImportRequest({ key: 'walnut', name: '' }), { ok: false, field: 'name', error: tEn('projects.import.nameMissing') });
  assert.equal(buildProjectImportRequest({ key: 'bad key', name: 'Walnut' }).field, 'key');
  assert.equal(buildProjectImportRequest({ key: 'walnut', name: 'n'.repeat(121) }).field, 'name');
  assert.equal(buildProjectImportRequest({ key: 'walnut', name: 'Walnut', repo: 'https://example.com/a b' }).field, 'repo');
  assert.equal(buildProjectImportRequest({ key: 'walnut', name: 'Walnut', branch: 'my branch' }).field, 'branch');
});

test('a refused start shows the relay\'s words', () => {
  const error = Object.assign(new Error('fallback'), { payload: { error: 'Switch relay_tool on in Settings → Tools first.', code: 'IMPORT_NEEDS_RELAY_TOOL' } });
  assert.equal(projectImportStartError(error), 'Switch relay_tool on in Settings → Tools first.');
  assert.equal(projectImportStartError(new Error('No answer')), 'No answer');
  assert.equal(projectImportStartError(null), tEn('projects.import.startFailed'));
});

test('the answer call: its URL and body, nothing for another decision', () => {
  assert.deepEqual(projectImportAnswerRequest('prj_walnut', 'confirm'), { url: '/api/projects/prj_walnut/import/answer', body: { decision: 'confirm' } });
  assert.deepEqual(projectImportAnswerRequest('prj/x y', 'discard'), { url: '/api/projects/prj%2Fx%20y/import/answer', body: { decision: 'discard' } });
  assert.equal(projectImportAnswerRequest('prj_walnut', 'verify'), null);
  assert.equal(projectImportAnswerRequest('', 'confirm'), null);
});

test('a refused answer: "already decided" for its code, else the relay\'s words', () => {
  assert.equal(projectImportAnswerRefusal({ code: PROJECT_IMPORT_DECIDED, refusal: '' }), PROJECT_IMPORT_TEXT.decided);
  assert.equal(projectImportAnswerRefusal({ code: PROJECT_IMPORT_DECIDED, refusal: 'It was confirmed.' }), `${PROJECT_IMPORT_TEXT.decided} It was confirmed.`);
  assert.equal(projectImportAnswerRefusal({ code: 'PROJECT_OWNER_ONLY', refusal: 'Only the person answers.' }), 'Only the person answers.');
  assert.equal(projectImportAnswerRefusal({}), tEn('common.error.answerFailed'));
});

test('the Inbox with answered imports: still listed shows answered, gone is kept, no status is pending', () => {
  const listed = { id: 'project-import:prj_a', kind: PROJECT_IMPORT_KIND, projectId: 'prj_a', key: 'walnut', counts: ZERO, proposed: true, createdAt: '2026-01-01T00:00:00Z' };
  const fresh = { id: 'project-import:prj_b', kind: PROJECT_IMPORT_KIND, projectId: 'prj_b', key: 'pecan', counts: ZERO };
  const other = { id: 'a1', kind: 'ask', status: 'pending' };
  const outcomes = new Map([
    [projectImportOutcomeKey(listed.id), { decision: 'confirm', key: 'walnut', projectId: 'prj_a', decidedAt: '2026-01-02T00:00:00Z' }],
    [projectImportOutcomeKey('project-import:prj_c'), { decision: 'discard', key: 'hazel', projectId: 'prj_c', conversationId: 'conv-hazel', decidedAt: '2026-01-02T00:00:00Z' }],
  ]);
  const paired = { id: 'r-lab', self: false, items: [{ ...fresh }] };
  const answered = { id: 'r-far', self: false, items: [{ ...fresh, status: 'pending' }, other] };
  const [self, far, unchanged] = withProjectImportOutcomes([{ id: 'self', self: true, items: [listed, fresh, other] }, paired, answered], outcomes);
  assert.deepEqual(far.items.map((item) => item.status), ['pending'], 'a paired relay\'s import with no status is pending; outcomes are this relay\'s only');
  assert.equal(unchanged, answered, 'a paired relay\'s list with statuses is left as it came');
  assert.deepEqual(self.items.map((item) => [item.id, item.status]), [
    ['project-import:prj_a', 'answered'],
    ['project-import:prj_b', 'pending'],
    ['a1', 'pending'],
    ['project-import:prj_c', 'answered'],
  ]);
  assert.equal(self.items[0].outcome.decision, 'confirm');
  assert.equal(self.items[0].answeredAt, '2026-01-02T00:00:00Z');
  assert.equal(self.items[3].key, 'hazel');
  assert.equal(self.items[3].conversationId, 'conv-hazel');
  assert.equal(self.items[2], other, 'other items are left as they came');
});

// ─── The Inbox card ───────────────────────────────────────────────────────────

const { JSDOM } = await import('jsdom');
const { buildFoldedItem, buildProjectImportItem, inboxItemLine, inboxSections, renderInbox } = await import('./inbox-view.mjs');
const { document: doc } = new JSDOM('<!doctype html><body></body>').window;
const SELF = { id: 'self', name: 'bench-relay', self: true };
const LAB = { id: 'r-lab', name: 'lab-relay', self: false, url: 'https://relay-b.example.test' };
const NOW = Date.parse('2026-01-01T01:00:00Z');

function importItem(extra = {}) {
  return {
    id: 'project-import:prj_walnut', kind: PROJECT_IMPORT_KIND, projectId: 'prj_walnut', key: 'walnut', name: 'Walnut',
    conversationId: 'conv-import', counts: { ...ZERO, milestones: 2, slices: 3, verified: 1, planned: 2 },
    proposed: true, status: 'pending', createdAt: '2026-01-01T00:00:00Z', ...extra,
  };
}
const actions = (card) => [...card.querySelectorAll('.inbox-item-actions button')].map((node) => [node.textContent, node.dataset.inboxAction]);

test('a pending import card: its line, Open, Open the session, Confirm, Discard', () => {
  const card = buildProjectImportItem(doc, importItem(), { relay: SELF, now: NOW });
  assert.equal(card.dataset.kind, PROJECT_IMPORT_KIND);
  assert.equal(card.querySelector('.inbox-item-kind').textContent, tEn('inbox.import.label'));
  assert.equal(card.querySelector('.inbox-item-header').textContent, tEn('inbox.card.project', { name: 'Walnut' }));
  assert.equal(card.querySelector('.inbox-import-line').textContent, 'Import of walnut: 2 milestones, 3 slices (1 verified, 2 planned)');
  assert.equal(card.querySelector('.inbox-import-working'), null, 'proposed: no "still working"');
  assert.deepEqual(actions(card), [[tEn('inbox.import.open'), 'import-open'], [tEn('inbox.import.openSession'), 'open'], [tEn('common.action.confirm'), 'import-confirm'], [tEn('common.action.discard'), 'import-discard']]);
  const confirm = card.querySelector('.inbox-import-confirm');
  assert.equal(confirm.dataset.projectId, 'prj_walnut');
  assert.equal(confirm.dataset.itemId, 'project-import:prj_walnut');
  assert.equal(confirm.dataset.key, 'walnut');
  assert.equal(card.querySelector('.inbox-open-session-button').dataset.sessionId, 'conv-import');
});

test('an import not proposed yet says where it stands and offers no Confirm; Discard stays', () => {
  const cases = [
    [{ proposed: false, state: 'working' }, 'working', tEn('inbox.import.labelWorking'), tEn('projects.import.stillWorking')],
    [{ proposed: false }, 'working', tEn('inbox.import.labelWorking'), tEn('projects.import.stillWorking')],
    [{ proposed: false, state: 'asking' }, 'asking', tEn('inbox.import.label'), tEn('projects.import.asking')],
    [{ proposed: false, state: 'stopped' }, 'stopped', tEn('inbox.import.label'), tEn('projects.import.stopped')],
  ];
  for (const [extra, state, label, note] of cases) {
    const card = buildProjectImportItem(doc, importItem(extra), { relay: SELF, now: NOW });
    assert.equal(card.dataset.importState, state);
    assert.equal(card.querySelector('.inbox-item-kind').textContent, label, state);
    assert.equal(card.querySelector(`.inbox-import-${state}`).textContent, note);
    assert.equal(card.querySelectorAll('.inbox-import-confirm').length, 0, `${state}: no Confirm`);
    assert.deepEqual(actions(card), [[tEn('inbox.import.open'), 'import-open'], [tEn('inbox.import.openSession'), 'open'], [tEn('common.action.discard'), 'import-discard']]);
  }
  // Proposed: Confirm, and no line.
  const proposed = buildProjectImportItem(doc, importItem({ state: 'proposed' }), { relay: SELF, now: NOW });
  assert.equal(proposed.querySelectorAll('.inbox-item-note').length, 0);
  assert.equal(proposed.querySelectorAll('.inbox-import-confirm').length, 1);
});

test('a hostile key and name land as text, never as markup', () => {
  const card = buildProjectImportItem(doc, importItem({ key: HOSTILE, name: HOSTILE }), { relay: SELF, now: NOW });
  assert.equal(card.querySelector('img'), null);
  assert.equal(card.querySelector('.inbox-import-line').textContent, `Import of ${HOSTILE}: 2 milestones, 3 slices (1 verified, 2 planned)`);
  assert.equal(card.querySelector('.inbox-item-header').textContent, tEn('inbox.card.project', { name: HOSTILE }));
  assert.equal(card.querySelector('.inbox-import-discard').dataset.key, HOSTILE);
  const folded = buildFoldedItem(doc, importItem({ key: HOSTILE }), { relay: SELF, now: NOW });
  assert.equal(folded.querySelector('img'), null);
  const outcome = buildProjectImportItem(doc, importItem({ status: 'answered', outcome: { decision: 'discard', key: HOSTILE } }), { relay: SELF, now: NOW });
  assert.equal(outcome.querySelector('img'), null);
  assert.equal(outcome.querySelector('.inbox-item-outcome').textContent, `Discarded: the draft ${HOSTILE} is deleted.`);
});

test('after Confirm: the outcome, Open, Archive the import session; then the archived note', () => {
  const confirmed = buildProjectImportItem(doc, importItem({ status: 'answered', outcome: { decision: 'confirm', key: 'walnut', conversationId: 'conv-import' } }), { relay: SELF, now: NOW });
  assert.equal(confirmed.querySelector('.inbox-item-outcome').textContent, 'Confirmed: walnut is active.');
  assert.deepEqual(actions(confirmed), [[tEn('inbox.import.open'), 'import-open'], [tEn('projects.import.archive'), 'import-archive']]);
  assert.equal(confirmed.querySelector('.inbox-import-archive').dataset.sessionId, 'conv-import');
  const discarded = buildProjectImportItem(doc, importItem({ status: 'answered', outcome: { decision: 'discard', key: 'walnut', archived: true } }), { relay: SELF, now: NOW });
  assert.deepEqual(actions(discarded), [], 'no Open for a deleted draft');
  assert.equal(discarded.querySelector('.inbox-item-note').textContent, tEn('projects.import.archived'));
});

test('a paired relay\'s import opens there, with nothing to answer here', () => {
  const card = buildProjectImportItem(doc, importItem(), { relay: LAB, now: NOW });
  assert.equal(card.querySelector('.inbox-import-confirm'), null);
  assert.equal(card.querySelector('.inbox-open-there').href, 'https://relay-b.example.test/?conv=conv-import');
  const forRemote = buildProjectImportItem(doc, importItem({ forRemote: true }), { relay: SELF, now: NOW });
  assert.equal(forRemote.querySelector('.inbox-import-confirm'), null);
});

test('folded, the card says Import and its line; the Inbox lists it as waiting', () => {
  assert.equal(inboxItemLine(importItem()), 'Import of walnut: 2 milestones, 3 slices (1 verified, 2 planned)');
  const folded = buildFoldedItem(doc, importItem(), { relay: SELF, now: NOW });
  assert.equal(folded.querySelector('.inbox-item-kind').textContent, tEn('inbox.kind.import'));
  const relays = withProjectImportOutcomes([{ ...SELF, items: [importItem({ status: undefined })] }], new Map());
  const sections = inboxSections(relays, { now: NOW });
  assert.ok(JSON.stringify(sections).includes('project-import:prj_walnut'));
  const root = renderInbox(doc, { relays, now: NOW });
  assert.ok(root.querySelector('.inbox-import .inbox-import-confirm'), 'the Inbox draws the card with its buttons');
});
