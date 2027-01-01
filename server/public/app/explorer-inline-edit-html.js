// The markup of the explorer's two inline editors: the rename input and the
// New-folder row. The drafts (`{ value, error, busy }`) live in
// attachments-view.js, which renders these.

import { escHtml } from './store.js';
import { t } from './i18n-core.mjs';

export function renameInputHtml(draft) {
  return `<input type="text" class="repo-rename-input" data-repo-rename-input value="${escHtml(draft.value)}" autocomplete="off" spellcheck="false" autocapitalize="off" aria-label="${escHtml(t('explorer.edit.newName', 'New name'))}"${draft.busy ? ' disabled' : ''}>`;
}

export function newFolderRowHtml(draft) {
  return `<form class="repo-inline-edit" data-repo-new-folder-form>
    <span class="repo-inline-edit-icon">📁</span>
    <input type="text" data-repo-new-folder-input value="${escHtml(draft.value)}" placeholder="${escHtml(t('explorer.edit.newFolderName', 'New folder name'))}" autocomplete="off" spellcheck="false" autocapitalize="off" aria-label="${escHtml(t('explorer.edit.newFolderName', 'New folder name'))}"${draft.busy ? ' disabled' : ''}>
    <button type="submit" class="repo-browser-btn"${draft.busy ? ' disabled' : ''}>${escHtml(draft.busy ? t('explorer.edit.creating', 'Creating…') : t('common.action.create', 'Create'))}</button>
    <button type="button" class="repo-browser-btn" data-repo-new-folder-cancel${draft.busy ? ' disabled' : ''}>${escHtml(t('common.action.cancel', 'Cancel'))}</button>
    <div class="repo-inline-edit-error" aria-live="polite">${escHtml(draft.error || '')}</div>
  </form>`;
}
