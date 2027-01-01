// "Import a project": the New Chat modal in its import mode. The Projects
// view's button opens it; journal-view.js calls the hooks here when the modal
// opens and when it starts the chat, so the folder, provider and model come
// from the modal's own controls. project-import-view.mjs holds the rules and
// the words.
//
// In import mode the modal has a title and a line of its own, the fields key,
// name, repo URL and branch, only the import providers, and "Start import".
// The bootstrap carries `projectImport`; the relay makes the draft and the
// session and sends the session its first message itself.

import { t } from './i18n-core.mjs';
import { showTransientRelayNotice } from './store.js';
import { START_ON_SUBSCRIPTION_ACTION } from './relay-error-ctas.mjs';
import {
  buildProjectImportRequest,
  PROJECT_IMPORT_TEXT,
  projectImportProviderOptions,
  projectImportStartError,
} from './project-import-view.mjs';

const ROW_ID = 'new-conversation-import-row';
const ERROR_ID = 'new-conversation-import-error';
const FIELDS = Object.freeze([
  { name: 'key', label: t('projects.import.keyLabel', 'Key'), placeholder: t('projects.import.keyPlaceholder', 'a short lowercase key, e.g. walnut'), required: true },
  { name: 'name', label: t('projects.import.nameLabel', 'Name'), placeholder: t('projects.import.namePlaceholder', 'The project\'s name'), required: true },
  { name: 'repo', label: t('projects.import.repoLabel', 'Repo URL (optional)'), placeholder: 'https://example.com/team/repo.git', inputMode: 'url' },
  { name: 'branch', label: t('projects.import.branchLabel', 'Branch (optional)'), placeholder: t('projects.import.branchPlaceholder', 'The branch to read') },
]);

// Asked for by the next opening of the modal; the mode of the open modal.
let pending = false;
let active = false;

export function isProjectImportMode() {
  return active;
}

function fieldId(name) {
  return `new-conversation-import-${name}`;
}

function modal() {
  return document.getElementById('new-conversation-model-modal');
}

// Created once, at the top of the modal's form: the four fields and the line
// a refusal goes to.
function ensureRow() {
  const existing = document.getElementById(ROW_ID);
  if (existing) return existing;
  const body = modal()?.querySelector('.summary-body');
  if (!body) return null;
  const row = document.createElement('div');
  row.id = ROW_ID;
  row.hidden = true;
  for (const field of FIELDS) {
    const label = document.createElement('label');
    label.className = 'new-conversation-field-label';
    label.htmlFor = fieldId(field.name);
    label.textContent = field.label;
    const input = document.createElement('input');
    input.id = fieldId(field.name);
    input.type = 'text';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('autocapitalize', 'off');
    input.setAttribute('autocorrect', 'off');
    input.placeholder = field.placeholder;
    if (field.inputMode) input.inputMode = field.inputMode;
    if (field.required) input.required = true;
    input.setAttribute('aria-describedby', ERROR_ID);
    row.append(label, input);
  }
  const error = document.createElement('div');
  error.id = ERROR_ID;
  error.className = 'new-conversation-setup-note new-conversation-refusal';
  error.setAttribute('role', 'alert');
  error.hidden = true;
  row.append(error);
  body.prepend(row);
  return row;
}

function showError(text, field = '') {
  const error = document.getElementById(ERROR_ID);
  if (!error) return;
  error.textContent = text;
  error.hidden = !text;
  for (const { name } of FIELDS) {
    const input = document.getElementById(fieldId(name));
    if (input) input.setAttribute('aria-invalid', name === field ? 'true' : 'false');
  }
  if (field) document.getElementById(fieldId(field))?.focus?.();
  if (text) error.scrollIntoView?.({ block: 'nearest' });
}

// The modal's own words, kept the first time they are replaced.
function setText(node, text) {
  if (!node) return;
  if (node.dataset.importPlainText === undefined) node.dataset.importPlainText = node.textContent;
  node.textContent = text ?? node.dataset.importPlainText;
}

/**
 * Hook: the modal is opening. Takes the mode asked for (import, or a plain
 * New Chat) and sets the title, the line under it, the fields and the button.
 * Runs after the modal set its button for the setup state.
 */
export function syncProjectImportModal() {
  active = pending;
  pending = false;
  const dialog = modal();
  setText(document.getElementById('new-conversation-model-title'), active ? PROJECT_IMPORT_TEXT.title : null);
  setText(dialog?.querySelector('.summary-subtitle'), active ? PROJECT_IMPORT_TEXT.explanation : null);
  dialog?.classList.toggle('is-project-import', active);
  const row = active ? ensureRow() : document.getElementById(ROW_ID);
  if (row) row.hidden = !active;
  if (!active) return;
  for (const { name } of FIELDS) {
    const input = document.getElementById(fieldId(name));
    if (input) input.value = '';
  }
  showError('');
  const confirm = document.getElementById('new-conversation-model-confirm');
  if (confirm) confirm.textContent = PROJECT_IMPORT_TEXT.submit;
}

/**
 * Hook: the provider options of the opening modal (the import ones in import
 * mode). With none of them on, the modal says which ones an import runs on.
 */
export function newChatImportProviderOptions(options) {
  if (!active) return options;
  const offered = projectImportProviderOptions(options);
  if (!offered.length) showError(PROJECT_IMPORT_TEXT.noProvider);
  return offered;
}

/**
 * Hook: the bootstrap's `projectImport`. Undefined for a plain New Chat;
 * null when a field needs fixing (said in the modal, the field focused).
 */
export function readProjectImportRequest() {
  if (!active) return undefined;
  const value = (name) => String(document.getElementById(fieldId(name))?.value || '');
  const result = buildProjectImportRequest({ key: value('key'), name: value('name'), repo: value('repo'), branch: value('branch') });
  if (!result.ok) {
    showError(result.error, result.field);
    return null;
  }
  showError('');
  return result.projectImport;
}

/** Hook: a refused start. In import mode the relay's words stay in the modal (true). */
export function showProjectImportRefusal(error) {
  if (!active) return false;
  showError(projectImportStartError(error));
  return true;
}

/**
 * Opens the New Chat modal in import mode. `open` is the modal's opener
 * (journal-view.js newConversation, loaded on demand).
 */
export async function openProjectImport({ open = null } = {}) {
  pending = true;
  try {
    const opener = open || (await import('./journal-view.js')).newConversation;
    await opener();
  } finally {
    pending = false;
  }
  // After the modal's own focus on the model list.
  if (active && modal()?.classList.contains('visible')) setTimeout(() => document.getElementById(fieldId('key'))?.focus?.(), 0);
}

/** The Projects view's "Import a project" button. */
export function buildProjectImportButton(doc) {
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'chat-title-action-btn projects-import-btn';
  button.dataset.projectImport = '1';
  button.textContent = PROJECT_IMPORT_TEXT.title;
  // The toolbar packs to the right; the button stands at its left end.
  button.style.marginRight = 'auto';
  return button;
}

// New Chat's note when Claude API refused to start a chat: the relay's words,
// and buttons for the ways to fix it (relay-error-ctas.mjs). journal-view.js
// hands in the modal's own steps (starting the same chat on the subscription,
// closing the modal) and the chat view's runRelayErrorCta.
export function showNewConversationClaudeApiRefusal(message, actions, model, { startNewConversationOnSubscription, closeNewConversationModelModal, runRelayErrorCta }) {
  const note = document.getElementById('new-conversation-refusal');
  if (!note) {
    showTransientRelayNotice(message, 12000);
    return;
  }
  const text = document.createElement('div');
  text.className = 'new-conversation-refusal-text';
  text.textContent = message;
  const buttons = document.createElement('div');
  buttons.className = 'new-conversation-refusal-actions';
  for (const item of actions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'summary-btn';
    button.dataset.action = item.action;
    button.textContent = item.label;
    button.addEventListener('click', (event) => {
      event.preventDefault();
      if (item.action === START_ON_SUBSCRIPTION_ACTION) {
        void startNewConversationOnSubscription(model);
        return;
      }
      closeNewConversationModelModal();
      runRelayErrorCta(item.action);
    });
    buttons.appendChild(button);
  }
  note.replaceChildren(text, buttons);
  note.hidden = false;
  // The modal's body scrolls: on a phone the note lands below the fold.
  note.scrollIntoView?.({ block: 'nearest' });
}
