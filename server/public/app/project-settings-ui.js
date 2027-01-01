// A project's settings and its home relay, on the project's page:
// project-settings-view.mjs builds the settings and the move under the
// page's head; this module opens the settings in a dialog behind the page's
// ⚙, saves, archives, moves and resolves. project-page-ui.js draws the ⚙
// and hands the buttons here.
//
// The dialog sits beside the page in its host, so a repaint keeps it open: it
// draws the settings again in place and keeps what was typed (on the same
// version), the field or button in focus and where its body was scrolled. ✕, Esc and a
// press on the backdrop close it, with focus back on the ⚙; another project,
// a page that is gone, or a move that starts close it too.
//
// A save sends the fields the person changed with the version they were
// shown; when the project changed meanwhile (409 PROJECT_CONFLICT) the page
// reloads with the new values and says so. Archive, a new repository target
// with Verify cards waiting, and a move ask first. "Cancel move" asks the
// other relay to end the move; while that relay cannot be asked, the move
// stays open and the notice says why. Standing rules typed while
// the project changed stay in the box over the repaint, with a warning.
// A proposed repository is confirmed or dismissed with the line the page
// showed (a line changed since is refused, and the page reloads); Edit puts
// it in the repository fields for Save.

import { readableServerError } from './api-client.js';
import { t, tp } from './i18n-core.mjs';
import { showTransientRelayNotice } from './store.js';
import {
  PROJECT_SETTINGS_CSS,
  keepTypedRules,
  moveOutcomeText,
  readSettingsForm,
  renderMoveStatus,
  renderProjectSettings,
  settingsChanges,
  settingsDialogNode,
  settingsModel,
  syncRulesCount,
  targetsModel,
} from './project-settings-view.mjs';

const NOTICE_MS = 6000;
// Answers after which the page shows the project as it is now.
const RELOAD_CODES = new Set(['PROJECT_CONFLICT', 'PROJECT_MOVING', 'PROJECT_MOVED', 'PROJECT_ARCHIVED', 'PROJECT_MOVE_REFUSED', 'PROJECT_MOVE_UNRESOLVED']);
const TRY_AGAIN_TEXT = () => t('common.error.answerFailed', 'The answer did not go through. Try again.');

// A done text, with the Verify cards it withdrew.
function withdrawnText(doneText, withdrawn) {
  if (!withdrawn) return doneText;
  return tp('projects.settings.withdrawn', { one: '{done} {count} Verify card was withdrawn.', other: '{done} {count} Verify cards were withdrawn.' }, { done: doneText, count: withdrawn });
}

// The picker's relays, for the project it was opened on.
let targets = null;
let targetsOf = '';

function addStyle() {
  if (document.getElementById('project-settings-style')) return;
  const style = document.createElement('style');
  style.id = 'project-settings-style';
  style.textContent = PROJECT_SETTINGS_CSS;
  document.head.append(style);
}

/** The settings for the page's answer, as the dialog holds them, or null. */
export function renderSettingsNode(doc, page) {
  addStyle();
  const id = String(page?.project?.id || '');
  if (id !== targetsOf) {
    targets = null;
    targetsOf = id;
  }
  return renderProjectSettings(doc, page, { targets });
}

/**
 * What the page draws of the settings (renderProjectPage's `settings`): the
 * ⚙ (`gear`, with `moving` for its dot) and the move under the head
 * (`status`); null where the project has no settings here.
 */
export function pageSettings(doc, page) {
  addStyle();
  const model = settingsModel(page);
  if (!model) return null;
  return { gear: { moving: model.mode === 'moving' }, status: renderMoveStatus(doc, page) };
}

// The field in focus, by name, with its caret (number and date fields have
// none); a button in focus (Save, Archive, Move…, Resolve) by its action.
function focusOf(fold) {
  const active = fold.ownerDocument?.activeElement;
  if (!active || !fold.contains(active)) return null;
  const name = active.name || '';
  const action = name ? '' : active.dataset?.pageAction || '';
  if (!name && !action) return null;
  let start = null;
  let end = null;
  try {
    start = active.selectionStart ?? null;
    end = active.selectionEnd ?? null;
  } catch {}
  return { name, action, start, end };
}

function focusedAgain(fold, focus) {
  if (!focus) return null;
  if (focus.name) return [...fold.querySelectorAll('[name]')].find((node) => node.name === focus.name) || null;
  return [...fold.querySelectorAll('[data-page-action]')].find((node) => node.dataset.pageAction === focus.action) || null;
}

/** What a repaint keeps of the settings in `root` (the dialog): what was typed on the same version, focus and scroll. */
export function captureSettings(root) {
  const fold = root?.querySelector?.('.project-settings');
  if (!fold) return null;
  const box = fold.querySelector('.project-settings-form textarea[name="rules"]');
  const rules = box && box.value !== box.defaultValue ? { typed: box.value, shown: box.defaultValue } : null;
  const warned = !!fold.querySelector('.project-settings-rules-kept');
  const body = root.querySelector('.project-settings-dialog-body');
  return { projectId: fold.dataset.projectId, version: fold.dataset.version, form: readSettingsForm(fold), rules, warned, focus: focusOf(fold), scrollTop: body?.scrollTop || 0 };
}

export function restoreSettings(root, kept) {
  const fold = root?.querySelector?.('.project-settings');
  if (!fold || !kept || kept.projectId !== fold.dataset.projectId) return;
  // The project changed meanwhile: its new values show, not the typed ones;
  // typed rules (a longer text) stay, said so.
  if (kept.version !== fold.dataset.version) keepTypedRules(fold, kept.rules);
  else {
    for (const node of fold.querySelectorAll('.project-settings-form [name]')) {
      if (!(node.name in kept.form)) continue;
      if (node.type === 'checkbox') node.checked = kept.form[node.name] === true;
      else node.value = kept.form[node.name];
    }
    // Kept rules stay said so until they are saved.
    if (!kept.warned || !keepTypedRules(fold, kept.rules)) syncRulesCount(fold);
  }
  const body = root.querySelector('.project-settings-dialog-body');
  if (body) body.scrollTop = kept.scrollTop;
  const field = focusedAgain(fold, kept.focus);
  if (!field) return;
  field.focus({ preventScroll: true });
  if (kept.focus.start == null) return;
  try {
    field.setSelectionRange(kept.focus.start, kept.focus.end);
  } catch {}
}

// The settings dialog while it is open, beside the page in its host.
let dialog = null;
let focusGearOnClose = true;

/** The open settings dialog in `host`, or null. */
export function settingsDialogIn(host) {
  return dialog && dialog.parentNode === host ? dialog : null;
}

const gearIn = (host) => host?.querySelector?.('.project-page [data-page-action="settings"]') || null;

/** Opens the settings of the page's answer in a dialog in `host` (the page's host). */
export function openSettingsDialog(host, page) {
  if (dialog && !dialog.isConnected) dialog = null;
  if (!host || dialog) return null;
  const fold = renderSettingsNode(document, page);
  if (!fold) return null;
  const node = settingsDialogNode(document);
  node.querySelector('.project-settings-dialog-body').append(fold);
  dialog = node;
  focusGearOnClose = true;
  node.addEventListener('close', () => {
    if (dialog !== node) return;
    dialog = null;
    node.remove();
    if (focusGearOnClose) gearIn(host)?.focus();
  });
  node.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closeSettingsDialog();
  });
  // ✕, and a press on the backdrop: the press starts and ends on the dialog
  // itself (a text selection dragged out of a field ends there too, and stays).
  let pressedOnBackdrop = false;
  node.addEventListener('pointerdown', (event) => { pressedOnBackdrop = event.target === node; });
  node.addEventListener('click', (event) => {
    const backdrop = pressedOnBackdrop && event.target === node;
    pressedOnBackdrop = false;
    if (backdrop || event.target?.closest?.('[data-settings-close]')) closeSettingsDialog();
  });
  host.append(node);
  if (typeof node.showModal === 'function') node.showModal();
  else node.setAttribute('open', '');
  return node;
}

/** Closes the settings dialog; `focus` false leaves focus where it is (the page goes). */
export function closeSettingsDialog({ focus = true } = {}) {
  const node = dialog;
  if (!node) return;
  if (!node.isConnected) {
    dialog = null;
    return;
  }
  focusGearOnClose = focus;
  if (node.open && typeof node.close === 'function') node.close();
  else node.dispatchEvent(new window.Event('close'));
}

/**
 * After a repaint: the open dialog shows the page's answer, with what was
 * typed kept. It closes when the page has no settings (any more), shows
 * another project, or the project started to move (its move shows on the page).
 */
export function refreshSettingsDialog(page) {
  if (dialog && !dialog.isConnected) dialog = null;
  if (!dialog) return;
  const shown = dialog.querySelector('.project-settings');
  const model = settingsModel(page);
  if (!model || model.projectId !== shown?.dataset.projectId) return closeSettingsDialog({ focus: false });
  if (model.mode === 'moving' && shown.dataset.mode !== 'moving') return closeSettingsDialog();
  const kept = captureSettings(dialog);
  shown.replaceWith(renderSettingsNode(document, page));
  restoreSettings(dialog, kept);
}

// `saved`: what was typed went through, the rules with it.
function forgetTyped(target, { saved = false } = {}) {
  const fold = target.closest('.project-settings');
  if (!fold) return;
  fold.dataset.version = '';
  const box = saved ? fold.querySelector('textarea[name="rules"]') : null;
  if (box) box.defaultValue = box.value;
}

const urlOf = (id, rest = '') => `/api/projects/${encodeURIComponent(id)}${rest}`;

async function patch(target, ctx, body, doneText) {
  const result = await ctx.request(urlOf(ctx.projectId), { method: 'PATCH', body });
  if (!result.ok) {
    if (result.code === 'PROJECT_CONFLICT') {
      showTransientRelayNotice(t('projects.settings.changed', 'The project changed meanwhile: it shows the new values now. Make your change again.'), NOTICE_MS);
      forgetTyped(target);
    } else {
      showTransientRelayNotice(readableServerError(result.refusal) || t('projects.settings.changeFailed', 'The change did not go through. Try again.'), NOTICE_MS);
    }
    if (RELOAD_CODES.has(result.code)) await ctx.reload();
    return result;
  }
  const withdrawn = Number(result.response?.verificationsWithdrawn) || 0;
  showTransientRelayNotice(withdrawnText(doneText, withdrawn), NOTICE_MS);
  forgetTyped(target, { saved: true });
  await ctx.reload();
  return result;
}

async function save(target, ctx) {
  const model = settingsModel(ctx.page);
  if (!model || model.mode !== 'edit') return null;
  const { changes, version, repoChanged } = settingsChanges(model, readSettingsForm(target.closest('.project-settings')));
  if (!Object.keys(changes).length) {
    showTransientRelayNotice(t('projects.settings.nothingChanged', 'Nothing changed.'), NOTICE_MS);
    return null;
  }
  if (repoChanged && model.repoWarning && !ctx.confirm(`${model.repoWarning}\n\n${t('projects.settings.saveAnyway', 'Save anyway?')}`)) return null;
  return patch(target, ctx, { ...changes, version }, t('projects.settings.saved', 'Saved.'));
}

async function archive(target, ctx, archived) {
  const model = settingsModel(ctx.page);
  if (!model) return null;
  if (archived && !ctx.confirm(t('projects.settings.archiveConfirm', 'Archive "{key}"? It turns read-only and leaves the list; Unarchive brings it back.', { key: model.key }))) return null;
  return patch(target, ctx, { version: model.version, archived }, archived ? t('projects.settings.archived', 'Archived.') : t('projects.settings.unarchived', 'Unarchived.'));
}

// Confirm or Dismiss of the waiting repository proposal, on the confirmed line the page shows.
async function answerProposal(target, ctx, decision) {
  const proposalId = String(target.dataset.proposalId || '');
  if (!proposalId) return null;
  const repo = ctx.page?.project?.repo;
  const current = repo && typeof repo === 'object' && repo.url ? { url: String(repo.url), branch: String(repo.branch ?? '') } : null;
  const result = await ctx.request(urlOf(ctx.projectId, `/repo-proposals/${encodeURIComponent(proposalId)}/answer`), { method: 'POST', body: { decision, current } });
  if (!result.ok) {
    showTransientRelayNotice(readableServerError(result.refusal) || TRY_AGAIN_TEXT(), NOTICE_MS);
    await ctx.reload();
    return result;
  }
  const withdrawn = Number(result.response?.verificationsWithdrawn) || 0;
  const doneText = decision === 'confirm' ? t('projects.settings.repoConfirmed', 'Confirmed: commit checks use this repository now.') : t('projects.settings.repoDismissed', 'Dismissed: the repository stays as it is.');
  showTransientRelayNotice(withdrawnText(doneText, withdrawn), NOTICE_MS);
  await ctx.reload();
  return result;
}

// Edit: the proposed line into the repository fields; Save makes it the line.
function editProposal(target, ctx) {
  const fold = target.closest('.project-settings');
  const proposal = ctx.page?.repoProposal;
  if (!fold || !proposal) return null;
  const url = fold.querySelector('.project-settings-form [name="repoUrl"]');
  const branch = fold.querySelector('.project-settings-form [name="repoBranch"]');
  if (url) url.value = String(proposal.url || '');
  if (branch) branch.value = String(proposal.branch || '');
  url?.focus?.();
  return { ok: true };
}

async function loadTargets(ctx) {
  targets = { loading: true };
  targetsOf = ctx.projectId;
  ctx.paint();
  const result = await ctx.request(urlOf(ctx.projectId, '/move-targets'));
  if (targetsOf !== ctx.projectId) return result;
  if (result.ok) targets = { answer: result.response };
  else {
    targets = null;
    showTransientRelayNotice(readableServerError(result.refusal) || t('projects.settings.targetsFailed', 'The paired relays could not be listed.'), NOTICE_MS);
  }
  ctx.paint();
  return result;
}

async function move(target, ctx) {
  const model = settingsModel(ctx.page);
  const select = target.closest('.project-settings')?.querySelector('select[name="toRelayId"]');
  const toRelayId = String(select?.value || '');
  if (!model || !toRelayId) return null;
  const label = targetsModel(targets?.answer).offered.find((row) => row.relayId === toRelayId)?.label || toRelayId;
  const question = t('projects.settings.moveConfirm', 'Move "{key}" to {relay}? It goes read-only here while it moves; after the move it lives there, and this relay sends you there.', { key: model.key, relay: label });
  if (!ctx.confirm(question)) return null;
  const result = await ctx.request(urlOf(ctx.projectId, '/move'), { method: 'POST', body: { toRelayId } });
  showTransientRelayNotice(moveOutcomeText(result), NOTICE_MS);
  targets = null;
  await ctx.reload();
  return result;
}

async function resolve(ctx) {
  const result = await ctx.request(urlOf(ctx.projectId, '/move/resolve'), { method: 'POST', body: {} });
  showTransientRelayNotice(moveOutcomeText(result), NOTICE_MS);
  await ctx.reload();
  return result;
}

async function cancelMove(ctx) {
  const result = await ctx.request(urlOf(ctx.projectId, '/move/resolve'), { method: 'POST', body: { withdraw: true } });
  showTransientRelayNotice(moveOutcomeText(result), NOTICE_MS);
  await ctx.reload();
  return result;
}

/**
 * A button of the fold. `ctx`: `{ projectId, page, request, reload, paint,
 * confirm }` from project-page-ui.js.
 */
export async function settingsAct(target, ctx) {
  const action = target.dataset.pageAction || '';
  const run = { confirm: (text) => window.confirm(text), ...ctx };
  if (action === 'settings-save') return save(target, run);
  if (action === 'settings-archive') return archive(target, run, true);
  if (action === 'settings-unarchive') return archive(target, run, false);
  if (action === 'settings-targets') return loadTargets(run);
  if (action === 'settings-move') return move(target, run);
  if (action === 'settings-resolve') return resolve(run);
  if (action === 'settings-cancel-move') return cancelMove(run);
  if (action === 'settings-repo-confirm') return answerProposal(target, run, 'confirm');
  if (action === 'settings-repo-dismiss') return answerProposal(target, run, 'dismiss');
  if (action === 'settings-repo-edit') return editProposal(target, run);
  return null;
}
