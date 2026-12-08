// A project's settings and its home relay, on the project's page:
// project-settings-view.mjs builds the fold; this module saves, archives,
// moves and resolves. project-page-ui.js mounts the fold and hands the
// fold's buttons here.
//
// A save sends the fields the person changed with the version they were
// shown; when the project changed meanwhile (409 PROJECT_CONFLICT) the page
// reloads with the new values and says so. Archive, a new repository target
// with Verify cards waiting, and a move ask first. "Cancel move" asks the
// other relay to end the move; when that relay cannot be asked at all, it
// asks before cancelling the move here by force. Standing rules typed while
// the project changed stay in the box over the repaint, with a warning.
// A proposed repository is confirmed or dismissed with the line the page
// showed (a line changed since is refused, and the page reloads); Edit puts
// it in the repository fields for Save.

import { readableServerError } from './api-client.js';
import { showTransientRelayNotice } from './store.js';
import {
  PROJECT_SETTINGS_CSS,
  forceCancelQuestion,
  keepTypedRules,
  moveOutcomeText,
  readSettingsForm,
  renderProjectSettings,
  settingsChanges,
  settingsModel,
  syncRulesCount,
  targetsModel,
} from './project-settings-view.mjs';

const NOTICE_MS = 6000;
// Answers after which the page shows the project as it is now.
const RELOAD_CODES = new Set(['PROJECT_CONFLICT', 'PROJECT_MOVING', 'PROJECT_MOVED', 'PROJECT_ARCHIVED', 'PROJECT_MOVE_REFUSED', 'PROJECT_MOVE_UNRESOLVED']);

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

/** The fold for the page's answer, or null. */
export function renderSettingsNode(doc, page) {
  addStyle();
  const id = String(page?.project?.id || '');
  if (id !== targetsOf) {
    targets = null;
    targetsOf = id;
  }
  return renderProjectSettings(doc, page, { targets });
}

/** What a repaint keeps: the fold open or folded, and what was typed on the same version. */
export function captureSettings(host) {
  const fold = host?.querySelector?.('.project-page .project-settings');
  if (!fold) return null;
  const box = fold.querySelector('.project-settings-form textarea[name="rules"]');
  const rules = box && box.value !== box.defaultValue ? { typed: box.value, shown: box.defaultValue } : null;
  const warned = !!fold.querySelector('.project-settings-rules-kept');
  return { projectId: fold.dataset.projectId, version: fold.dataset.version, open: fold.open, form: readSettingsForm(fold), rules, warned };
}

export function restoreSettings(host, kept) {
  const fold = host?.querySelector?.('.project-page .project-settings');
  if (!fold || !kept || kept.projectId !== fold.dataset.projectId) return;
  if (fold.dataset.mode !== 'moving') fold.open = kept.open;
  // The project changed meanwhile: its new values show, not the typed ones;
  // typed rules (a longer text) stay, said so.
  if (kept.version !== fold.dataset.version) {
    keepTypedRules(fold, kept.rules);
    return;
  }
  for (const node of fold.querySelectorAll('.project-settings-form [name]')) {
    if (node.name in kept.form) node.value = kept.form[node.name];
  }
  // Kept rules stay said so until they are saved.
  if (!kept.warned || !keepTypedRules(fold, kept.rules)) syncRulesCount(fold);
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
      showTransientRelayNotice('The project changed meanwhile: it shows the new values now. Make your change again.', NOTICE_MS);
      forgetTyped(target);
    } else {
      showTransientRelayNotice(readableServerError(result.refusal) || 'The change did not go through. Try again.', NOTICE_MS);
    }
    if (RELOAD_CODES.has(result.code)) await ctx.reload();
    return result;
  }
  const withdrawn = Number(result.response?.verificationsWithdrawn) || 0;
  showTransientRelayNotice(withdrawn ? `${doneText} ${withdrawn} Verify card${withdrawn === 1 ? ' was' : 's were'} withdrawn.` : doneText, NOTICE_MS);
  forgetTyped(target, { saved: true });
  await ctx.reload();
  return result;
}

async function save(target, ctx) {
  const model = settingsModel(ctx.page);
  if (!model || model.mode !== 'edit') return null;
  const { changes, version, repoChanged } = settingsChanges(model, readSettingsForm(target.closest('.project-settings')));
  if (!Object.keys(changes).length) {
    showTransientRelayNotice('Nothing changed.', NOTICE_MS);
    return null;
  }
  if (repoChanged && model.repoWarning && !ctx.confirm(`${model.repoWarning}\n\nSave anyway?`)) return null;
  return patch(target, ctx, { ...changes, version }, 'Saved.');
}

async function archive(target, ctx, archived) {
  const model = settingsModel(ctx.page);
  if (!model) return null;
  if (archived && !ctx.confirm(`Archive "${model.key}"? It turns read-only and leaves the list; Unarchive brings it back.`)) return null;
  return patch(target, ctx, { version: model.version, archived }, archived ? 'Archived.' : 'Unarchived.');
}

// Confirm or Dismiss of the waiting repository proposal, on the confirmed line the page shows.
async function answerProposal(target, ctx, decision) {
  const proposalId = String(target.dataset.proposalId || '');
  if (!proposalId) return null;
  const repo = ctx.page?.project?.repo;
  const current = repo && typeof repo === 'object' && repo.url ? { url: String(repo.url), branch: String(repo.branch ?? '') } : null;
  const result = await ctx.request(urlOf(ctx.projectId, `/repo-proposals/${encodeURIComponent(proposalId)}/answer`), { method: 'POST', body: { decision, current } });
  if (!result.ok) {
    showTransientRelayNotice(readableServerError(result.refusal) || 'The answer did not go through. Try again.', NOTICE_MS);
    await ctx.reload();
    return result;
  }
  const withdrawn = Number(result.response?.verificationsWithdrawn) || 0;
  const doneText = decision === 'confirm' ? 'Confirmed: commit checks use this repository now.' : 'Dismissed: the repository stays as it is.';
  showTransientRelayNotice(withdrawn ? `${doneText} ${withdrawn} Verify card${withdrawn === 1 ? ' was' : 's were'} withdrawn.` : doneText, NOTICE_MS);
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
    showTransientRelayNotice(readableServerError(result.refusal) || 'The paired relays could not be listed.', NOTICE_MS);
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
  const question = `Move "${model.key}" to ${label}? It goes read-only here while it moves; after the move it lives there, and this relay sends you there.`;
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
  let result = await ctx.request(urlOf(ctx.projectId, '/move/resolve'), { method: 'POST', body: { withdraw: true } });
  const question = result.ok ? '' : forceCancelQuestion(result);
  if (question && ctx.confirm(question)) {
    result = await ctx.request(urlOf(ctx.projectId, '/move/resolve'), { method: 'POST', body: { withdraw: true, force: true } });
  }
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
