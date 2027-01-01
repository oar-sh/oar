// A project's settings and its home relay, on the project's page: what the
// settings dialog (behind the page's ⚙) and the move under the page's head
// show, from the page's answer (GET /api/projects/:projectId), without the
// page. project-settings-ui.js opens the dialog, saves and moves.
//
// The settings show on a project of this relay that takes writes. An
// archived project shows Unarchive alone; a project on its way to another
// relay shows where to, "Resolve now" and "Cancel move" on the page, and a
// line in the dialog; a draft shows none (it reads as a proposal). Every name, goal, note, URL and relay name goes into the page
// through textContent or an input's value, never as HTML.
//
// The standing rules are the owner's text for every session on the project
// (the server's limit, RULES_MAX). Their counter updates as the person types;
// a screen reader hears it only near the limit and at it. Rules typed while
// the project changed are kept over the repaint, with a warning.
//
// A repository line an agent proposed shows above the repository fields,
// with who proposed it, as text: Confirm and Dismiss answer it as its Inbox
// card does; Edit puts it in the fields, and Save makes it the line. Until
// then the fields hold the confirmed line, the one commit checks use.

import { SOURCE_LOCALE, activeLocale, fmtNumber, t, tp } from './i18n-core.mjs';
import { formatPausedUntil } from './projects-view.mjs';

export const SETTINGS_STATES = Object.freeze(['active', 'paused', 'done']);

const STATE_TEXT = Object.freeze({
  active: t('projects.settings.stateActive', 'Active'),
  paused: t('projects.settings.statePaused', 'Paused'),
  done: t('projects.settings.stateDone', 'Done'),
});
// A reason the other relay's owner gave, as the server clips it.
const MOVE_NOTE_CHARS = 500;
// The longest standing rules, in characters (the server's PROJECT_LIMITS.rules).
export const RULES_MAX = 4000;
// From here on the counter is read out.
export const RULES_NEAR = 3600;
export const RULES_HELP_TEXT = t('projects.settings.rulesHelp', 'Every session on this project gets these rules in its first prompt, quoted as your words. A session that is running already reads them with read_project. Agents can propose a rule; it waits for you in the Inbox.');
export const RULES_KEPT_TEXT = t('projects.settings.rulesKept', 'The project changed while you typed the rules: your text is kept here. Save puts it in place of the rules saved meanwhile.');

// Why an open move waits, once it is stuck.
export const MOVE_STUCK_TEXT = Object.freeze({
  unpaired: t('projects.move.stuckUnpaired', 'the other relay is no longer paired with this one'),
  too_old: t('projects.move.stuckTooOld', 'the other relay runs an older OAR'),
  no_answer: t('projects.move.stuckNoAnswer', 'the other relay does not answer'),
  unknown: t('projects.move.stuckUnknown', 'the other relay has not answered what became of the move'),
});
// What ends that wait: nothing cancels the move here alone.
export const MOVE_STUCK_ENDS_TEXT = Object.freeze({
  unpaired: t('projects.move.endsUnpaired', 'It stays moving until the relays are paired again and that relay answers.'),
  too_old: t('projects.move.endsTooOld', 'It stays moving until that relay is updated and answers.'),
  no_answer: t('projects.move.endsAsking', 'It stays moving until that relay answers; this relay keeps asking.'),
  unknown: t('projects.move.endsAsking', 'It stays moving until that relay answers; this relay keeps asking.'),
});

// Why a move did not start: the project stays here.
const REFUSED_TEXT = Object.freeze({
  not_paired: t('projects.move.notPaired', 'that relay is not paired with this one now'),
  unreachable: t('projects.move.unreachable', 'that relay did not answer'),
  too_old: t('projects.move.tooOld', 'that relay runs an older OAR without projects for paired relays'),
  target_refused: t('projects.move.targetRefused', 'that relay did not take it'),
  unavailable: t('projects.move.unavailable', 'this relay needs a database upgrade first'),
});
// The other relay's reason with PROJECT_MOVE_REFUSED (details.targetReason).
const REFUSED_TARGET_TEXT = Object.freeze({
  too_many_offers: t('projects.move.tooManyOffers', 'that relay holds too many moves its owner has not answered yet; try again later'),
});
const REFUSED_CODE_TEXT = Object.freeze({
  PROJECT_KEY_TAKEN: t('projects.move.keyTaken', 'that relay already has a project with this key'),
  PROJECT_TOO_LONG: t('projects.move.tooLarge', 'the project is too large to move'),
  PROJECT_MOVING: t('projects.move.movingAlready', 'it is moving already'),
});

function toText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function obj(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

// A proposed repository line's parts as the fold shows them: one line, the
// control and direction characters an agent's text could carry dropped.
const PROPOSAL_URL_CHARS = 2000;
const PROPOSAL_BRANCH_CHARS = 200;
const PROPOSAL_BY_CHARS = 120;
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

function oneLine(value, max) {
  return toText(typeof value === 'string' ? value.replace(UNSAFE_CHARS, ' ').replace(/\s+/g, ' ') : '').slice(0, max);
}

function shortId(id) {
  const text = toText(id);
  return text.length > 8 ? text.slice(0, 8) : text;
}

function dateInput(value) {
  const text = toText(value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : '';
}

/** The words for an open move: where to, since when, and why once stuck. */
export function moveText(move, { formatDate = formatPausedUntil } = {}) {
  const data = obj(move);
  const to = toText(data.toRelayName) || shortId(data.toRelayId) || t('projects.move.anotherRelay', 'another relay');
  const stuck = data.stuck ? obj(data.stuck) : null;
  const stuckCase = stuck && MOVE_STUCK_TEXT[toText(stuck.case)] ? toText(stuck.case) : 'unknown';
  const why = stuck ? { why: MOVE_STUCK_TEXT[stuckCase], ends: MOVE_STUCK_ENDS_TEXT[stuckCase] } : null;
  return {
    text: toText(data.since)
      ? t('projects.move.movingSince', 'Moving to {relay} since {date}. It is read-only here until the move settles.', { relay: to, date: formatDate(data.since) })
      : t('projects.move.moving', 'Moving to {relay}. It is read-only here until the move settles.', { relay: to }),
    awaitingText: data.awaiting === 'owner' ? t('projects.move.awaiting', 'Waiting for the owner of {relay} to accept it.', { relay: to }) : '',
    stuckText: !stuck
      ? ''
      : toText(stuck.since)
        ? t('projects.move.stuckSince', 'Stuck since {date}: {why}. {ends}', { date: formatDate(stuck.since), ...why })
        : t('projects.move.stuck', 'Stuck: {why}. {ends}', why),
  };
}

/**
 * The settings fold, or null when it does not show (a draft, a page that has
 * not loaded, a project of another relay).
 */
export function settingsModel(page, { formatDate = formatPausedUntil } = {}) {
  const data = obj(page);
  const project = obj(data.project);
  const projectId = toText(project.id);
  if (!projectId || obj(data.home).self !== true) return null;
  const reason = toText(data.readOnlyReason);
  const base = { projectId, version: Number.isSafeInteger(project.version) ? project.version : null, key: toText(project.key) };
  if (reason === 'draft') return null;
  if (reason === 'moving' || project.moving === true) return { ...base, mode: 'moving', move: moveText(data.move, { formatDate }) };
  if (reason === 'archived' || project.archived === true) return { ...base, mode: 'archived' };
  const repo = obj(project.repo);
  const state = SETTINGS_STATES.includes(project.state) ? project.state : 'active';
  const pending = Number.isSafeInteger(data.pendingVerifications) && data.pendingVerifications > 0 ? data.pendingVerifications : 0;
  return {
    ...base,
    mode: 'edit',
    fields: {
      name: toText(project.name),
      goal: typeof project.goal === 'string' ? project.goal : '',
      key: toText(project.key),
      state,
      pausedUntil: dateInput(project.pausedUntil),
      pauseNote: typeof project.pauseNote === 'string' ? project.pauseNote : '',
      repoUrl: toText(repo.url),
      repoBranch: toText(repo.branch),
      externalChecked: repo.externalChecked === true,
      staleDays: Number.isSafeInteger(project.staleDays) ? String(project.staleDays) : '',
      rules: typeof project.rules === 'string' ? project.rules : '',
    },
    states: SETTINGS_STATES.map((value) => ({ value, text: STATE_TEXT[value] })),
    proposal: proposalModel(data.repoProposal),
    repoWarning: pending
      ? tp('projects.settings.repoWarning', {
        one: '{count} Verify card waits on you. A new repository or branch withdraws it: the commit checks were made against the old one.',
        other: '{count} Verify cards wait on you. A new repository or branch withdraws them: the commit checks were made against the old one.',
      }, { count: pending })
      : '',
  };
}

// The waiting repository proposal as the fold shows it, or null.
function proposalModel(value) {
  const proposal = obj(value);
  const proposalId = toText(proposal.proposalId);
  const url = oneLine(proposal.url, PROPOSAL_URL_CHARS);
  if (!proposalId || !url) return null;
  return {
    proposalId,
    url,
    branch: oneLine(proposal.branch, PROPOSAL_BRANCH_CHARS),
    byText: oneLine(proposal.proposedByText, PROPOSAL_BY_CHARS) || t('projects.settings.anAgent', 'an agent'),
  };
}

/**
 * What PATCH sends: the fields the person changed, and the version they
 * were shown. `form` holds the inputs' values by field name.
 */
export function settingsChanges(model, form) {
  const shown = obj(model?.fields);
  const typed = obj(form);
  const changes = {};
  for (const field of ['name', 'goal', 'key', 'state', 'pauseNote', 'rules']) {
    if (field in typed && String(typed[field]) !== shown[field]) changes[field] = String(typed[field]);
  }
  const paused = (changes.state || shown.state) === 'paused';
  if ('pausedUntil' in typed && String(typed.pausedUntil) !== shown.pausedUntil) changes.pausedUntil = String(typed.pausedUntil) || null;
  // A pause date and note belong to a paused project; leaving the pause clears them.
  if (!paused) {
    delete changes.pausedUntil;
    delete changes.pauseNote;
  }
  const url = 'repoUrl' in typed ? toText(String(typed.repoUrl)) : shown.repoUrl;
  const branch = 'repoBranch' in typed ? toText(String(typed.repoBranch)) : shown.repoBranch;
  const was = shown.externalChecked === true;
  const checkedOnly = ('externalChecked' in typed ? typed.externalChecked === true : was) && !!url;
  if (url !== shown.repoUrl || branch !== shown.repoBranch || checkedOnly !== was) {
    changes.repo = url || branch ? { url, branch, ...(checkedOnly || was ? { externalChecked: checkedOnly } : {}) } : null;
  }
  if ('staleDays' in typed && String(typed.staleDays).trim() !== shown.staleDays) changes.staleDays = Number(String(typed.staleDays).trim());
  return { changes, version: model?.version ?? null, repoChanged: 'repo' in changes };
}

// An English page keeps RC3's en-US digits; another language its own.
const count = (n) => (activeLocale() === SOURCE_LOCALE ? n.toLocaleString('en-US') : fmtNumber(n));

/**
 * The rules' counter for `length` characters: `text` shown at once, `band`
 * (under, near or at the limit) and `live`, what a screen reader hears
 * when the band changes ('' under it).
 */
export function rulesCount(length) {
  const n = Math.max(0, Number(length) || 0);
  const text = t('projects.settings.rulesCount', '{count} / {max} characters', { count: count(n), max: count(RULES_MAX) });
  if (n >= RULES_MAX) return { text, band: 'at', live: t('projects.settings.rulesLimit', 'The limit is {max} characters.', { max: count(RULES_MAX) }) };
  if (n >= RULES_NEAR) return { text, band: 'near', live: t('projects.settings.rulesLeft', '{left} characters left of {max}.', { left: count(RULES_MAX - n), max: count(RULES_MAX) }) };
  return { text, band: 'under', live: '' };
}

/**
 * The fold's counter for what is in its rules box now. The live region
 * changes only when the band does, so typing under the limit stays silent.
 */
export function syncRulesCount(fold) {
  const box = fold?.querySelector?.('textarea[name="rules"]');
  const shown = fold?.querySelector?.('.project-settings-count');
  const live = fold?.querySelector?.('.project-settings-live');
  if (!box || !shown || !live) return;
  const now = rulesCount(box.value.length);
  shown.textContent = now.text;
  shown.dataset.band = now.band;
  if (live.dataset.band !== now.band) {
    live.dataset.band = now.band;
    live.textContent = now.live;
  }
}

/**
 * Rules the person typed (`{ typed, shown }` as captured) kept in a fold
 * repainted on a newer version: in the box, with the warning. Nothing when
 * the rules saved now are what was typed.
 */
export function keepTypedRules(fold, kept) {
  const box = fold?.querySelector?.('textarea[name="rules"]');
  if (!box || !kept || typeof kept.typed !== 'string' || kept.typed === box.defaultValue) return false;
  box.value = kept.typed;
  const warning = el(fold.ownerDocument, 'p', 'project-settings-warning project-settings-rules-kept', RULES_KEPT_TEXT);
  box.closest('.project-settings-rules-field')?.append(warning);
  syncRulesCount(fold);
  return true;
}

/** A move route's answer, or its refusal, in words. */
export function moveOutcomeText(result) {
  const answer = obj(result?.response);
  if (result?.ok) {
    const name = toText(obj(answer.relay).name) || shortId(answer.homeRelayId) || t('projects.move.theOtherRelay', 'the other relay');
    if (answer.state === 'moved') return t('projects.move.moved', 'Moved to {relay}.', { relay: name });
    if (answer.state === 'cancelled' && answer.by === 'owner') {
      const note = typeof answer.note === 'string' ? answer.note.trim().slice(0, MOVE_NOTE_CHARS) : '';
      return note
        ? t('projects.move.ownerRefusedNote', "Refused by the other relay's owner: {note} The project stays here.", { note })
        : t('projects.move.ownerRefused', "Refused by the other relay's owner. The project stays here.");
    }
    if (answer.state === 'cancelled') return t('projects.move.cancelled', 'Cancelled: the project stays here.');
    if (answer.state === 'moving' && answer.awaiting === 'owner') return t('projects.move.awaitingOwner', 'Waiting for the other relay\'s owner to accept it. The project stays moving until then.');
    if (answer.state === 'moving') return t('projects.move.noAnswerYet', 'The other relay has not answered yet: the project stays moving, and this relay asks again.');
    return t('projects.move.done', 'Done.');
  }
  const code = toText(result?.code);
  const details = obj(result?.details);
  if (code === 'PROJECT_MOVE_REFUSED') {
    if (toText(details.reason) === 'not_moving') return t('projects.move.notMoving', 'The project is not moving any more.');
    const why = REFUSED_TARGET_TEXT[toText(details.targetReason)] || REFUSED_CODE_TEXT[toText(details.code)] || REFUSED_TEXT[toText(details.reason)] || toText(details.code) || t('projects.move.refused', 'it was refused');
    return t('projects.move.notMoved', 'Not moved: {why}. The project stays here.', { why });
  }
  if (REFUSED_CODE_TEXT[code]) return t('projects.move.notMoved', 'Not moved: {why}. The project stays here.', { why: REFUSED_CODE_TEXT[code] });
  return toText(result?.refusal) || t('projects.move.noAnswer', 'No answer from this relay.');
}

/** The relays a project can move to, from GET …/move-targets. */
export function targetsModel(answer) {
  const rows = Array.isArray(obj(answer).targets) ? answer.targets : [];
  const offered = [];
  const others = [];
  for (const row of rows) {
    const relayId = toText(row?.relayId);
    if (!relayId) continue;
    const label = toText(row?.name) || shortId(relayId);
    if (row?.offered === true) offered.push({ relayId, label: toText(row?.note) ? `${label} (${toText(row.note)})` : label });
    else others.push({ relayId, label, reason: toText(row?.reason) || t('projects.move.notOffered', 'not offered') });
  }
  return { offered, others, emptyText: rows.length ? '' : t('projects.move.noTargets', 'No paired relay to move it to.') };
}

// ─── The DOM ────────────────────────────────────────────────────────────────

// A text with nodes in it: t() fills each {name} with slot(name), withNodes puts the node there.
const SLOT = '\u0000';
const slot = (name) => `${SLOT}${name}${SLOT}`;
const withNodes = (text, nodes) => text.split(SLOT).map((part, at) => (at % 2 ? nodes[part] : part)).filter((part) => part !== '' && part != null);

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(doc, label, action, data = {}) {
  const node = el(doc, 'button', 'project-settings-button', label);
  node.type = 'button';
  node.dataset.pageAction = action;
  for (const [key, value] of Object.entries(data)) if (value !== undefined && value !== '') node.dataset[key] = String(value);
  return node;
}

function field(doc, label, input, hint = '') {
  const row = el(doc, 'label', 'project-settings-field');
  row.append(el(doc, 'span', 'project-settings-label', label), input);
  if (hint) row.append(el(doc, 'span', 'project-settings-hint', hint));
  return row;
}

function input(doc, name, value, { type = 'text', multiline = false, max = 0 } = {}) {
  const node = doc.createElement(multiline ? 'textarea' : 'input');
  if (!multiline) node.type = type;
  node.name = name;
  node.className = 'project-settings-input';
  node.value = value;
  if (max) node.maxLength = max;
  return node;
}

// The standing rules: the box, its counter (shown, not read out; in the
// warning colour at the limit) and the live region that is read out near
// the limit.
function rulesNode(doc, rules) {
  const box = input(doc, 'rules', rules, { multiline: true, max: RULES_MAX });
  box.defaultValue = rules;
  box.classList.add('project-settings-rules');
  const node = el(doc, 'div', 'project-settings-rules-field');
  const shown = el(doc, 'span', 'project-settings-hint project-settings-count');
  shown.setAttribute('aria-hidden', 'true');
  const live = el(doc, 'span', 'project-settings-live');
  live.setAttribute('aria-live', 'polite');
  node.append(field(doc, t('projects.settings.rules', 'Standing rules'), box, RULES_HELP_TEXT), shown, live);
  const now = rulesCount(rules.length);
  shown.textContent = now.text;
  shown.dataset.band = now.band;
  live.dataset.band = now.band;
  box.addEventListener('input', () => syncRulesCount(node));
  return node;
}

function homeNode(doc, model, targets) {
  const node = el(doc, 'div', 'project-settings-home');
  node.append(el(doc, 'p', 'project-settings-home-line', t('projects.move.homeHere', 'Home relay: this relay.')));
  if (!targets) {
    node.append(button(doc, t('projects.move.toAnother', 'Move to another relay…'), 'settings-targets', { projectId: model.projectId }));
    return node;
  }
  if (targets.loading) {
    node.append(el(doc, 'p', 'project-settings-hint', t('projects.move.asking', 'Asking the paired relays…')));
    return node;
  }
  const list = targetsModel(targets.answer);
  if (list.emptyText) node.append(el(doc, 'p', 'project-settings-hint', list.emptyText));
  if (list.offered.length) {
    const select = el(doc, 'select', 'project-settings-input');
    select.name = 'toRelayId';
    for (const target of list.offered) {
      const option = el(doc, 'option', '', target.label);
      option.value = target.relayId;
      select.append(option);
    }
    node.append(field(doc, t('projects.move.to', 'Move to'), select));
    node.append(button(doc, t('projects.move.move', 'Move'), 'settings-move', { projectId: model.projectId }));
  }
  if (list.others.length) {
    const rows = el(doc, 'ul', 'project-settings-others');
    for (const other of list.others) {
      const row = el(doc, 'li', 'project-settings-other');
      row.dataset.relayId = other.relayId;
      row.append(el(doc, 'span', 'project-settings-other-name', other.label), el(doc, 'span', 'project-settings-hint', `: ${other.reason}`));
      rows.append(row);
    }
    node.append(rows);
  }
  return node;
}

export const SETTINGS_DIALOG_TITLE = t('projects.settings.title', 'Project settings');
export const SETTINGS_MOVING_TEXT = t('projects.settings.moving', 'It is moving to another relay: its settings can change again once the move settles. The move shows on the page, under its name.');

/**
 * The settings, as the settings dialog holds them, or null. `targets`: null
 * before the person opened the picker, `{ loading: true }` while the relays
 * are asked, then `{ answer }`. A moving project's move shows on the page
 * (renderMoveStatus); here it has a line.
 */
export function renderProjectSettings(doc, page, { targets = null, formatDate } = {}) {
  const model = settingsModel(page, { formatDate });
  if (!model) return null;
  const fold = el(doc, 'div', 'project-settings');
  fold.dataset.projectId = model.projectId;
  fold.dataset.mode = model.mode;
  if (model.version != null) fold.dataset.version = String(model.version);
  if (model.mode === 'moving') {
    fold.append(el(doc, 'p', 'project-settings-hint', SETTINGS_MOVING_TEXT));
    return fold;
  }
  if (model.mode === 'archived') {
    fold.append(el(doc, 'p', 'project-settings-hint', t('projects.settings.archivedHint', 'Archived: unarchive it to change it.')));
    fold.append(button(doc, t('projects.settings.unarchive', 'Unarchive'), 'settings-unarchive', { projectId: model.projectId }));
    return fold;
  }
  const form = el(doc, 'div', 'project-settings-form');
  const f = model.fields;
  form.append(field(doc, t('projects.settings.name', 'Name'), input(doc, 'name', f.name)));
  form.append(field(doc, t('projects.settings.goal', 'Goal'), input(doc, 'goal', f.goal, { multiline: true })));
  form.append(field(doc, t('projects.settings.key', 'Key'), input(doc, 'key', f.key), t('projects.settings.keyHint', 'Agents name the project by its key.')));
  const state = el(doc, 'select', 'project-settings-input');
  state.name = 'state';
  for (const option of model.states) {
    const node = el(doc, 'option', '', option.text);
    node.value = option.value;
    state.append(node);
  }
  state.value = f.state;
  form.append(field(doc, t('projects.settings.state', 'State'), state, t('projects.settings.stateHint', 'Paused: an agent\'s new session on it waits for your Allow.')));
  form.append(field(doc, t('projects.settings.pausedUntil', 'Paused until'), input(doc, 'pausedUntil', f.pausedUntil, { type: 'date' })));
  form.append(field(doc, t('projects.settings.pauseNote', 'Pause note'), input(doc, 'pauseNote', f.pauseNote, { multiline: true })));
  if (model.proposal) form.append(proposalNode(doc, model));
  form.append(field(doc, t('projects.settings.repoUrl', 'Repository URL'), input(doc, 'repoUrl', f.repoUrl), t('projects.settings.repoUrlHint', 'A user name or password in the URL is not kept.')));
  form.append(field(doc, t('projects.settings.branch', 'Branch'), input(doc, 'repoBranch', f.repoBranch)));
  const checked = doc.createElement('input');
  Object.assign(checked, { type: 'checkbox', name: 'externalChecked', className: 'project-settings-check', checked: f.externalChecked, disabled: !f.repoUrl });
  form.append(field(doc, t('projects.settings.externalChecked', 'Only checked evidence from other repositories'), checked));
  if (model.repoWarning) form.append(el(doc, 'p', 'project-settings-warning', model.repoWarning));
  form.append(field(doc, t('projects.settings.staleDays', 'Stale after (days)'), input(doc, 'staleDays', f.staleDays, { type: 'number' })));
  form.append(rulesNode(doc, f.rules));
  const actions = el(doc, 'div', 'project-settings-actions');
  actions.append(button(doc, t('common.action.save', 'Save'), 'settings-save', { projectId: model.projectId }), button(doc, t('projects.settings.archive', 'Archive'), 'settings-archive', { projectId: model.projectId }));
  form.append(actions);
  fold.append(form);
  fold.append(homeNode(doc, model, targets));
  return fold;
}

/**
 * A moving project's move, under the page's head: where to and since when,
 * why it is stuck, "Resolve now" and "Cancel move". Null when it does not move.
 */
export function renderMoveStatus(doc, page, { formatDate } = {}) {
  const model = settingsModel(page, { formatDate });
  if (model?.mode !== 'moving') return null;
  const node = el(doc, 'section', 'project-move-status');
  node.dataset.projectId = model.projectId;
  node.setAttribute('aria-label', t('projects.move.homeRelay', 'Home relay'));
  node.append(el(doc, 'p', 'project-settings-moving', model.move.text));
  if (model.move.awaitingText) node.append(el(doc, 'p', 'project-settings-moving project-settings-awaiting', model.move.awaitingText));
  if (model.move.stuckText) node.append(el(doc, 'p', 'project-settings-stuck', model.move.stuckText));
  const actions = el(doc, 'div', 'project-settings-actions');
  actions.append(button(doc, t('projects.move.resolve', 'Resolve now'), 'settings-resolve', { projectId: model.projectId }), button(doc, t('projects.move.cancel', 'Cancel move'), 'settings-cancel-move', { projectId: model.projectId }));
  node.append(actions);
  return node;
}

export const SETTINGS_DIALOG_TITLE_ID = 'project-settings-dialog-title';

/**
 * The settings dialog's frame: its title, ✕, and the body the settings go in
 * (.project-settings-dialog-body). project-settings-ui.js opens, fills and closes it.
 */
export function settingsDialogNode(doc) {
  const dialog = el(doc, 'dialog', 'project-settings-dialog');
  dialog.setAttribute('aria-labelledby', SETTINGS_DIALOG_TITLE_ID);
  const head = el(doc, 'div', 'project-settings-dialog-head');
  const title = el(doc, 'h2', 'project-settings-dialog-title', SETTINGS_DIALOG_TITLE);
  title.id = SETTINGS_DIALOG_TITLE_ID;
  const close = el(doc, 'button', 'project-settings-dialog-close', '✕');
  close.type = 'button';
  close.dataset.settingsClose = '';
  close.setAttribute('aria-label', t('common.action.close', 'Close'));
  close.title = t('common.action.close', 'Close');
  head.append(title, close);
  dialog.append(head, el(doc, 'div', 'project-settings-dialog-body'));
  return dialog;
}

// "Proposed by …": the proposed line as text, never a link, and its answers.
function proposalNode(doc, model) {
  const { proposal } = model;
  const node = el(doc, 'div', 'project-settings-proposal');
  node.dataset.proposalId = proposal.proposalId;
  const line = el(doc, 'p', 'project-settings-proposal-line');
  const url = el(doc, 'code', 'project-settings-proposal-url', proposal.url);
  line.append(...(proposal.branch
    ? withNodes(t('projects.settings.proposedOn', 'Proposed by {who}: {url} on {branch}', { who: proposal.byText, url: slot('url'), branch: slot('branch') }), { url, branch: el(doc, 'code', 'project-settings-proposal-branch', proposal.branch) })
    : withNodes(t('projects.settings.proposed', 'Proposed by {who}: {url}', { who: proposal.byText, url: slot('url') }), { url })));
  node.append(line);
  node.append(el(doc, 'p', 'project-settings-hint', t('projects.settings.proposalHint', 'Not in use until you confirm it: commit checks use the repository below. Edit puts it in the fields; Save then makes it the repository.')));
  const data = { projectId: model.projectId, proposalId: proposal.proposalId };
  const actions = el(doc, 'div', 'project-settings-actions');
  actions.append(
    button(doc, t('common.action.confirm', 'Confirm'), 'settings-repo-confirm', data),
    button(doc, t('common.action.edit', 'Edit'), 'settings-repo-edit', data),
    button(doc, t('projects.settings.dismiss', 'Dismiss'), 'settings-repo-dismiss', data),
  );
  node.append(actions);
  return node;
}

/** The inputs of the fold by name (what the person typed). */
export function readSettingsForm(fold) {
  const form = {};
  for (const node of fold?.querySelectorAll?.('.project-settings-form [name]') || []) form[node.name] = node.type === 'checkbox' ? node.checked === true : node.value;
  return form;
}

export const PROJECT_SETTINGS_CSS = `
  /* The dialog: as wide as the screen allows, its body scrolls inside; a
     press on the backdrop (the dialog itself, outside its parts) closes it. */
  .project-settings-dialog {
    box-sizing: border-box; width: min(calc(560px * var(--ui-scale)), calc(100vw - 16px)); max-width: none;
    max-height: calc(100dvh - 16px); padding: 0; display: none; flex-direction: column; overflow: hidden;
    background: var(--bg2); color: var(--text); border: 1px solid var(--border); border-radius: calc(10px * var(--ui-scale));
    box-shadow: 0 8px 28px rgb(0 0 0 / 0.35); overflow-wrap: anywhere;
  }
  .project-settings-dialog[open] { display: flex; }
  .project-settings-dialog::backdrop { background: rgb(0 0 0 / 0.45); }
  .project-settings-dialog-head {
    display: flex; align-items: center; justify-content: space-between; gap: calc(8px * var(--ui-scale));
    padding: calc(8px * var(--ui-scale)) calc(12px * var(--ui-scale)); border-bottom: 1px solid var(--border);
  }
  .project-settings-dialog-title { margin: 0; font-size: var(--fs-core-subtitle); font-weight: 600; }
  .project-settings-dialog-close {
    background: var(--bg3); color: var(--text); border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale));
    width: calc(32px * var(--ui-scale)); height: calc(32px * var(--ui-scale)); padding: 0; cursor: pointer; flex: none;
  }
  .project-settings-dialog-close:hover { border-color: var(--accent); color: var(--accent); }
  .project-settings-dialog-body { overflow: auto; overscroll-behavior: contain; padding: calc(4px * var(--ui-scale)) calc(12px * var(--ui-scale)) calc(12px * var(--ui-scale)); }
  /* Save and Archive stay in sight while the form scrolls (and under a phone's keyboard). */
  .project-settings-dialog .project-settings-form > .project-settings-actions {
    position: sticky; bottom: calc(-12px * var(--ui-scale)); background: var(--bg2);
    padding: calc(6px * var(--ui-scale)) 0 calc(12px * var(--ui-scale)); margin-bottom: calc(-12px * var(--ui-scale));
  }
  .project-settings-dialog :focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  /* A moving project's move, under the page's head. */
  .project-move-status {
    display: grid; gap: calc(6px * var(--ui-scale)); border: 1px solid var(--warn); border-radius: calc(8px * var(--ui-scale));
    background: var(--bg2); padding: calc(6px * var(--ui-scale)) calc(8px * var(--ui-scale));
  }
  .project-settings-proposal { border: 1px dashed var(--border); border-radius: calc(6px * var(--ui-scale)); padding: calc(4px * var(--ui-scale)) calc(6px * var(--ui-scale)); display: grid; gap: calc(4px * var(--ui-scale)); }
  .project-settings-proposal-line { margin: 0; }
  .project-settings-proposal-url { overflow-wrap: anywhere; }
  .project-settings-form, .project-settings-home { display: grid; gap: calc(6px * var(--ui-scale)); margin-top: calc(6px * var(--ui-scale)); }
  .project-settings-field { display: grid; gap: calc(2px * var(--ui-scale)); min-width: 0; }
  .project-settings-label { font-size: var(--fs-meta-sm); color: var(--muted); }
  .project-settings-input { background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale)); padding: calc(4px * var(--ui-scale)); font: inherit; min-width: 0; max-width: 100%; }
  textarea.project-settings-input { min-height: calc(48px * var(--ui-scale)); resize: vertical; }
  .project-settings-check { justify-self: start; margin: 0; }
  .project-settings-hint, .project-settings-moving, .project-settings-home-line { margin: 0; color: var(--muted); font-size: var(--fs-meta-sm); }
  .project-settings-warning, .project-settings-stuck { margin: 0; color: var(--danger); font-size: var(--fs-meta-sm); }
  .project-settings-actions { display: flex; flex-wrap: wrap; gap: calc(8px * var(--ui-scale)); }
  .project-settings-button { background: var(--bg3); color: var(--text); border: 1px solid var(--border); border-radius: calc(6px * var(--ui-scale)); padding: calc(3px * var(--ui-scale)) calc(8px * var(--ui-scale)); font-size: var(--fs-meta-sm); cursor: pointer; justify-self: start; }
  .project-settings-button:hover { border-color: var(--accent); color: var(--accent); }
  .project-settings-others { list-style: none; margin: 0; padding: 0; display: grid; gap: calc(4px * var(--ui-scale)); }
  .project-settings-other { display: flex; flex-wrap: wrap; gap: calc(6px * var(--ui-scale)); align-items: baseline; }
  textarea.project-settings-rules { min-height: calc(120px * var(--ui-scale)); }
  .project-settings-rules-field { display: grid; gap: calc(2px * var(--ui-scale)); position: relative; }
  .project-settings-count[data-band="at"] { color: var(--warn); font-weight: 600; }
  .project-settings-live { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  @media (max-width: 640px) { .project-settings-button { min-height: calc(32px * var(--ui-scale)); } }
  @media (max-width: 680px) {
    .project-settings-button, .project-settings-dialog-close { min-height: 44px; min-width: 44px; }
    .project-settings-dialog .project-settings-input { font-size: 16px; min-height: 44px; }
  }
`;
