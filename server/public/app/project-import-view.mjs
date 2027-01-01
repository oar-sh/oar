// Importing a project, without DOM: the providers an import is offered on,
// the start form's check and request, and the Inbox card's words (the counts
// line, the outcome line) and its answer request.
//
// The relay makes a draft project and a read-only session whose agent writes
// the draft's milestones and slices; the person confirms or discards the draft
// from the Inbox (`project_import` items of GET /api/inbox).
//
// Keys, names and counts come from the relay and an agent: callers put the
// text into the page through textContent only.

import { t, tp } from './i18n-core.mjs';

export const PROJECT_IMPORT_KIND = 'project_import';
export const PROJECT_IMPORT_DECIDED = 'PROJECT_IMPORT_DECIDED';
export const PROJECT_IMPORT_DECISIONS = Object.freeze(['confirm', 'discard']);
// The New Chat providers an import can run on (option values of new-chat-providers.mjs).
export const PROJECT_IMPORT_PROVIDERS = Object.freeze(['github', 'openai', 'claude']);

export const PROJECT_IMPORT_TEXT = Object.freeze({
  title: t('projects.import.title', 'Import a project'),
  submit: t('projects.import.submit', 'Start import'),
  explanation: t('projects.import.explanation', 'An agent reads the folder and proposes the project\'s milestones and slices as a draft. It works read only. You confirm or discard the draft.'),
  stillWorking: t('projects.import.stillWorking', 'The import session is still working.'),
  asking: t('projects.import.asking', 'The import session asks you a question: open the session to answer it.'),
  stopped: t('projects.import.stopped', 'The import session stopped before it proposed the draft: open the session and tell it to go on, or discard the draft.'),
  archive: t('projects.import.archive', 'Archive the import session'),
  archived: t('projects.import.archived', 'The import session is archived.'),
  decided: t('projects.import.decided', 'This import was already decided.'),
  noProvider: t('projects.import.noProvider', 'An import runs on Copilot, OpenAI or Claude SDK. Switch one of them on in Settings → Providers.'),
});

// The limits of a project's key and name on the relay (project-service.mjs).
const KEY_MAX = 40;
const NAME_MAX = 120;
const URL_MAX = 2_000;
const BRANCH_MAX = 200;
const KEY_RE = /^[a-z0-9][a-z0-9_-]*$/;
const ID_PREFIXES = ['prj_', 'mst_', 'slc_'];

// The slice states the card counts, in the order it lists them.
const STATE_WORDS = Object.freeze([
  ['verified', (count) => t('projects.import.verified', '{count} verified', { count })],
  ['implemented', (count) => t('projects.import.implemented', '{count} implemented', { count })],
  ['in_progress', (count) => t('projects.import.inProgress', '{count} in progress', { count })],
  ['ready', (count) => t('projects.import.ready', '{count} ready', { count })],
  ['planned', (count) => t('projects.import.planned', '{count} planned', { count })],
  ['dropped', (count) => t('projects.import.dropped', '{count} dropped', { count })],
]);

function toText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}



/** The New Chat options an import offers: the import providers among those that are on. */
export function projectImportProviderOptions(options) {
  return (Array.isArray(options) ? options : []).filter((option) => PROJECT_IMPORT_PROVIDERS.includes(option?.value));
}

/** What is wrong with a project key, as the relay checks it, or '' (it is stored lowercase). */
export function projectKeyProblem(value) {
  const key = toText(value).toLowerCase();
  if (!key) return t('projects.import.keyMissing', 'Give the project a key.');
  if (key.length > KEY_MAX) return t('projects.import.keyLong', 'The key is longer than {max} characters.', { max: KEY_MAX });
  if (!KEY_RE.test(key)) return t('projects.import.keyChars', 'The key takes letters, digits, "-" and "_", and starts with a letter or digit.');
  if (ID_PREFIXES.some((prefix) => key.startsWith(prefix))) return t('projects.import.keyPrefix', 'The key may not start with prj_, mst_ or slc_.');
  return '';
}

/**
 * The start form's fields as the bootstrap's `projectImport`: `{ ok: true,
 * projectImport }`, or `{ ok: false, field, error }` for the first field to
 * fix. Repo URL and branch are left out when empty.
 */
export function buildProjectImportRequest({ key = '', name = '', repo = '', branch = '' } = {}) {
  const keyProblem = projectKeyProblem(key);
  if (keyProblem) return { ok: false, field: 'key', error: keyProblem };
  const cleanName = toText(name);
  if (!cleanName) return { ok: false, field: 'name', error: t('projects.import.nameMissing', 'Give the project a name.') };
  if (cleanName.length > NAME_MAX) return { ok: false, field: 'name', error: t('projects.import.nameLong', 'The name is longer than {max} characters.', { max: NAME_MAX }) };
  const cleanRepo = toText(repo);
  if (cleanRepo.length > URL_MAX || /\s/.test(cleanRepo)) return { ok: false, field: 'repo', error: t('projects.import.repoBad', 'The repo URL is too long or has spaces.') };
  const cleanBranch = toText(branch);
  if (cleanBranch.length > BRANCH_MAX || /\s/.test(cleanBranch)) return { ok: false, field: 'branch', error: t('projects.import.branchBad', 'The branch is too long or has spaces.') };
  return {
    ok: true,
    projectImport: {
      key: toText(key).toLowerCase(),
      name: cleanName,
      ...(cleanRepo ? { repo: cleanRepo } : {}),
      ...(cleanBranch ? { branch: cleanBranch } : {}),
    },
  };
}

/** What a refused start says in the modal: the relay's words. */
export function projectImportStartError(error) {
  return toText(error?.payload?.error) || toText(error?.message) || t('projects.import.startFailed', 'The import could not start.');
}

/**
 * The card's line: "Import of walnut: 2 milestones, 5 slices (1 verified,
 * 4 planned)", the states that are not zero in a fixed order.
 */
export function projectImportLine(item) {
  const counts = item?.counts && typeof item.counts === 'object' ? item.counts : {};
  const states = STATE_WORDS.map(([state, words]) => [count(counts[state]), words]).filter(([n]) => n > 0).map(([n, words]) => words(n));
  const milestones = tp('projects.import.milestones', { one: '{count} milestone', other: '{count} milestones' }, { count: count(counts.milestones) });
  const slices = tp('projects.import.slices', { one: '{count} slice', other: '{count} slices' }, { count: count(counts.slices) });
  const key = toText(item?.key) || '?';
  return states.length
    ? t('projects.import.lineStates', 'Import of {key}: {milestones}, {slices} ({states})', { key, milestones, slices, states: states.join(', ') })
    : t('projects.import.line', 'Import of {key}: {milestones}, {slices}', { key, milestones, slices });
}

/**
 * Where an import that is not answered stands, from its item or its page's
 * `importState`: proposed (Confirm), asking, working, stopped. An item from
 * a relay that does not say counts as proposed or working.
 */
export function projectImportState(item) {
  const state = toText(item?.state) || toText(item?.importState);
  if (['proposed', 'asking', 'working', 'stopped'].includes(state)) return state;
  return item?.proposed === true ? 'proposed' : 'working';
}

/** The line under an import's card or page head while it is not proposed, or ''. */
export function projectImportStateNote(item) {
  const state = projectImportState(item);
  if (state === 'asking') return PROJECT_IMPORT_TEXT.asking;
  if (state === 'stopped') return PROJECT_IMPORT_TEXT.stopped;
  if (state === 'working') return PROJECT_IMPORT_TEXT.stillWorking;
  return '';
}

/** What the card says once answered. */
export function projectImportOutcomeLine(decision, key) {
  const name = toText(key) || '?';
  if (decision === 'confirm') return t('projects.import.confirmed', 'Confirmed: {name} is active.', { name });
  if (decision === 'discard') return t('projects.import.discarded', 'Discarded: the draft {name} is deleted.', { name });
  return '';
}

/** POST /api/projects/:projectId/import/answer: `{ url, body }`, or null. */
export function projectImportAnswerRequest(projectId, decision) {
  const id = toText(projectId);
  if (!id || !PROJECT_IMPORT_DECISIONS.includes(decision)) return null;
  return { url: `/api/projects/${encodeURIComponent(id)}/import/answer`, body: { decision } };
}

/** What a refused answer says: "already decided" for its code, else the relay's words. */
export function projectImportAnswerRefusal({ code = '', refusal = '' } = {}) {
  if (code === PROJECT_IMPORT_DECIDED) return toText(refusal) ? `${PROJECT_IMPORT_TEXT.decided} ${toText(refusal)}` : PROJECT_IMPORT_TEXT.decided;
  return toText(refusal) || t('common.error.answerFailed', 'The answer did not go through. Try again.');
}

/** The key the Inbox keeps an answered import under. */
export function projectImportOutcomeKey(itemId) {
  return `self:${toText(itemId)}`;
}

/**
 * This relay's Inbox with the imports answered here: an item the relay still
 * lists shows as answered, one it no longer lists (confirmed or deleted) is
 * kept as an answered card for the day. An import item with no status is
 * pending, on every relay. `outcomes`: Map of projectImportOutcomeKey → `{ decision, key,
 * name, projectId, conversationId, title, counts, decidedAt, archived }`.
 */
export function withProjectImportOutcomes(relays, outcomes) {
  const list = Array.isArray(relays) ? relays : [];
  const kept = outcomes instanceof Map ? outcomes : new Map();
  const pending = (item) => (item?.kind !== PROJECT_IMPORT_KIND || toText(item.status) ? item : { ...item, status: 'pending' });
  return list.map((relay) => {
    if (!Array.isArray(relay?.items)) return relay;
    if (relay.self !== true) return relay.items.some((item) => pending(item) !== item) ? { ...relay, items: relay.items.map(pending) } : relay;
    const seen = new Set();
    const items = relay.items.map((item) => {
      if (item?.kind !== PROJECT_IMPORT_KIND) return item;
      const key = projectImportOutcomeKey(item.id);
      seen.add(key);
      const outcome = kept.get(key);
      if (outcome) return { ...item, status: 'answered', answeredAt: outcome.decidedAt, outcome };
      return pending(item);
    });
    for (const [key, outcome] of kept) {
      if (seen.has(key) || !key.startsWith('self:')) continue;
      items.push({
        id: key.slice('self:'.length),
        kind: PROJECT_IMPORT_KIND,
        projectId: outcome.projectId,
        key: outcome.key,
        name: outcome.name,
        conversationId: outcome.conversationId,
        counts: outcome.counts,
        proposed: true,
        status: 'answered',
        createdAt: outcome.createdAt || outcome.decidedAt,
        answeredAt: outcome.decidedAt,
        outcome,
      });
    }
    return { ...relay, items };
  });
}
