// The explorer's upload UI: the toolbar button (a file picker), files dropped
// from the OS on the open folder's file list, and the "Replace <name>?"
// question. Wherever a folder can be created, files can be uploaded into it.
// One batch at a time; the flow itself is in explorer-upload.mjs.
//
// The explorer's state stays in attachments-view.js; it hands in what this
// needs to read and to call.

import {
  escHtml,
  showTransientRelayNotice,
  openSummaryModal,
  closeSummaryModal,
  setSummaryModalLeaveHandler,
} from './store.js';
import { uploadExplorerFile } from './api-client.js';
import { t, tHtml, tp } from './i18n-core.mjs';
import { listedNamesOf, runExplorerUploads, splitDroppedItems, uploadSummaryText } from './explorer-upload.mjs';

/**
 * `explorer`: { state (repoBrowserState), canUploadInto(path),
 * conversationId(), reload(path), refreshToolbar() }.
 * Binds the button, the drop zone and the question's buttons; answers
 * { startUpload(path?), isBusy() }.
 */
export function initExplorerUpload(explorer) {
  let busy = false;
  /** `{ resolve }` while "Replace <name>?" waits for its answer. */
  let replacePending = null;

  function finishReplace(replace) {
    const pending = replacePending;
    replacePending = null;
    pending?.resolve(replace === true);
  }

  /** "Replace <name>?" with Replace / Skip; closing the dialog skips. */
  function askReplace(name) {
    return new Promise((resolve) => {
      finishReplace(false);
      replacePending = { resolve };
      openSummaryModal({
        title: t('explorer.replace.title', 'Replace'),
        subtitle: name,
        kind: 'explorer-replace',
        bodyHtml: `<p>${tHtml('explorer.replace.lead', 'Replace <b>{name}</b>?', { name })}</p>
          <p>${tHtml('explorer.replace.exists', 'A file with this name is already in the folder.')}</p>
          <div class="summary-modal-actions">
            <button class="chat-title-action-btn danger-btn" type="button" data-repo-replace-choice="replace">${tHtml('explorer.replace.replace', 'Replace')}</button>
            <button class="chat-title-action-btn" type="button" data-repo-replace-choice="skip">${tHtml('explorer.replace.skip', 'Skip')}</button>
          </div>`,
      });
      setSummaryModalLeaveHandler('explorer-replace', () => finishReplace(false));
    });
  }

  async function uploadInto(dirPath, files) {
    const target = String(dirPath || '');
    if (busy || !files.length || !explorer.canUploadInto(target)) return;
    const root = explorer.state.activeRoot;
    const conversationId = explorer.conversationId();
    busy = true;
    explorer.refreshToolbar();
    showTransientRelayNotice(tp('explorer.upload.uploading', { one: 'Uploading {count} file…', other: 'Uploading {count} files…' }, { count: files.length }));
    let summary;
    try {
      summary = await runExplorerUploads({
        files,
        existing: listedNamesOf(explorer.state.nodeMap.get(target)),
        upload: (file, { overwrite }) => uploadExplorerFile({ root, path: target, file, overwrite, conversationId }),
        askReplace,
      });
    } finally {
      busy = false;
      explorer.refreshToolbar();
    }
    if (explorer.state.activeRoot === root) await explorer.reload(target);
    showTransientRelayNotice(t('explorer.upload.summary', 'Upload: {summary}.', { summary: uploadSummaryText(summary) }), summary.errors.length ? 8000 : 4000);
  }

  // The file picker's input, made on the first use.
  let input = null;
  function pickerInput() {
    if (input) return input;
    input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.id = 'repo-upload-input';
    input.hidden = true;
    input.addEventListener('change', () => {
      const files = Array.from(input.files || []);
      const target = input.dataset.target || '';
      input.value = '';
      if (files.length) void uploadInto(target, files);
    });
    document.getElementById('repo-browser-modal')?.appendChild(input);
    return input;
  }

  // Call it inside the click, never after an await: a browser drops a file
  // picker opened outside the user's gesture (Safari, a slow listing). The
  // target folder rides on the input.
  function startUpload(dirPath = null) {
    const target = dirPath === null ? String(explorer.state.currentPath || '') : String(dirPath || '');
    if (busy || !explorer.canUploadInto(target)) return;
    pickerInput().dataset.target = target;
    input.click();
  }

  document.getElementById('repo-upload-btn')?.addEventListener('click', () => startUpload());

  document.getElementById('summary-modal')?.addEventListener('click', (event) => {
    const choice = event.target?.closest?.('[data-repo-replace-choice]');
    if (!choice) return;
    event.preventDefault();
    finishReplace(choice.getAttribute('data-repo-replace-choice') === 'replace');
    closeSummaryModal();
  });

  // Only a drag that carries files is claimed; folders in a drop are refused.
  const pane = document.getElementById('repo-folder');
  const carriesFiles = (event) => Array.from(event.dataTransfer?.types || []).some((type) => String(type).toLowerCase() === 'files');
  const canDropHere = () => !busy && explorer.canUploadInto(String(explorer.state.currentPath || ''));
  const highlight = (on) => pane?.classList.toggle('repo-drop-active', on);
  for (const type of ['dragenter', 'dragover']) {
    pane?.addEventListener(type, (event) => {
      if (!carriesFiles(event) || !canDropHere()) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      highlight(true);
    });
  }
  pane?.addEventListener('dragleave', (event) => {
    if (event.relatedTarget && pane.contains(event.relatedTarget)) return;
    highlight(false);
  });
  pane?.addEventListener('drop', (event) => {
    highlight(false);
    if (!carriesFiles(event)) return;
    event.preventDefault();
    if (!canDropHere()) return;
    const { files, folders } = splitDroppedItems(event.dataTransfer);
    if (folders) {
      showTransientRelayNotice(folders === 1
        ? t('explorer.upload.folderDropped', 'Folders cannot be uploaded; drop files instead.')
        : tp('explorer.upload.foldersDropped', { other: '{count} folders left out: folders cannot be uploaded.' }, { count: folders }), 6000);
    }
    if (files.length) void uploadInto(String(explorer.state.currentPath || ''), files);
  });

  return { startUpload, isBusy: () => busy };
}
