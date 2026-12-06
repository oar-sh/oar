import {
  BASE,
  escHtml,
  formatBytes,
  FILE_PREVIEW_MAX_BYTES,
  MAX_UPLOAD_ATTACHMENTS,
  REPO_IMAGE_EXTENSIONS,
  currentConvId,
  selectedAttachments,
  filePreviewState,
  repoBrowserState,
  workspaceRootPath,
  showTransientRelayNotice,
  getConversationCurrentWorkspaceRootPath,
  IS_SHARED_VIEW,
  conversations,
  openSummaryModal,
  closeSummaryModal,
  renderSummaryModalContent,
  setSummaryModalLoading,
} from './store.js';
import { isOwnImageUrl, sessionProofHeaders } from './session-proof.mjs';
import { openAnnotateEditor } from './annotate-editor.js';
import {
  uploadAttachment,
  loadWorkspaceFilePreview,
  loadDriveFilePreview,
  loadRepoTree,
  loadRepoChildren,
  loadDrivesRoots,
  loadDriveChildren,
  loadSessionRootTree,
  createExplorerFolder,
  renameExplorerEntry,
  deleteExplorerEntry,
} from './api-client.js';
import { MENU_SEPARATOR, bindLongPress, openContextMenu } from './context-menu.mjs';
import {
  childPathOf,
  descendantsOf,
  dropPathsBelow,
  entryNameOf,
  isSameOrBelow,
  parentPathOf,
  rewritePathPrefix,
  rewritePathSet,
} from './explorer-edit-state.mjs';
import {
  extractPastedFiles,
  extractDroppedFiles,
  isGenericClipboardName,
  pastedFileName,
  planAttachmentMerge,
  overCapNoticeText,
} from './composer-paste.mjs';
import { reencodeReason, downscaleImageFile, browserDownscaleDeps } from './image-downscale.mjs';
import { imageAttachmentWarningText } from './model-vision-support.mjs';
import {
  normalizeWorkspaceMentionPath,
  normalizeDriveBrowserPath,
  driveFileHrefFromPath,
  workspacePreviewApiPath,
  drivePreviewApiPath,
  renderMarkdownPreview,
  rewriteLocalAssetUrlsInNode,
  buildReferenceToken,
  copyTextToClipboard,
  copyReferenceTokenToClipboard,
  eventClosest,
} from './router.js';
import { buildDownloadLink } from './file-version.mjs';
import { mediaRemoteCard } from './media-gallery-model.mjs';
import { fileSrcAttribute, signFileUrls, withCachedFileCapability } from './file-capability.mjs';
import { markdownHeadingId, resolveFilePreviewLink } from './file-preview-navigation.mjs';
import { isRemotePreviewSource, openExternalNavigation } from './external-link-policy.mjs';
import { attachCodeCopyButtons } from './code-copy.mjs';
import { createControlsState } from './viewer-controls-state.mjs';
import { createTapRecognizer } from './viewer-tap.mjs';
import { createSwipeRecognizer } from './viewer-gestures.mjs';
import { createViewerHistory } from './viewer-history.mjs';
import {
  galleryAt,
  galleryFromFolder,
  galleryNeighborIndex,
  galleryNeighbors,
  galleryPositionLabel,
  galleryCanStep,
  extendGallery,
  normalizeVideoPreviewOptions,
} from './viewer-gallery.mjs';
import {
  deepestExistingAncestor,
  planRepoRehydration,
  repoAncestorPaths,
} from './repo-browser-tree-state.mjs';
import {
  writeRepoBrowserHeavyPreference,
  writeRepoBrowserHiddenPreference,
} from './repo-browser-preferences.mjs';
import { joinLaunchCwdPath } from './launch-cwd-path.mjs';
import {
  cloudAttachmentRejectionNotice,
  isClaudeCloudConversation,
  partitionCloudAttachments,
} from './claude-cloud-ui.mjs';

function currentConversationId() {
  return String(currentConvId || '').trim();
}

function isVideoMimeType(mimeType) {
  return String(mimeType || '').toLowerCase().startsWith('video/');
}

function isAudioMimeType(mimeType) {
  return String(mimeType || '').toLowerCase().startsWith('audio/');
}

// Kinds whose bytes arrive as text in the preview payload and read in a
// column; the others are shown edge to edge on black, or as a card.
const TEXT_PREVIEW_KINDS = new Set(['markdown', 'code', 'text']);
const DARK_PREVIEW_KINDS = new Set(['image', 'video', 'audio']);

function currentWorkspaceRootPathForSelection() {
  return String(getConversationCurrentWorkspaceRootPath(currentConversationId()) || workspaceRootPath || '').trim();
}

function currentWorkspaceScopeSuffix() {
  const convId = currentConversationId();
  return convId ? `?conversationId=${encodeURIComponent(convId)}` : '';
}

function setFilePreviewState(next) {
  Object.assign(filePreviewState, next);
}

function setRepoBrowserState(next) {
  Object.assign(repoBrowserState, next);
}

let repoBrowserReloadQueued = false;
// A refresh (hidden/heavy toggle, Refresh button) refetches a lazy tree, so the
// expansion it wants to restore has to be re-applied once the new root lands.
// The restore is parked here rather than chained onto refreshRepoBrowser's own
// await, because loadRepoBrowserTree returns immediately when another load is
// already in flight — see the tail of loadRepoBrowserTree.
let pendingRepoBrowserRestore = null;
let repoBrowserRefreshSeq = 0;
let repoBrowserRenderSuspended = 0;
let repoBrowserRenderDirty = false;
let lastTreeScrolledPath = null;
const filePreviewHistory = [];

function takePendingRepoBrowserRestore() {
  const restore = pendingRepoBrowserRestore;
  pendingRepoBrowserRestore = null;
  return restore;
}

// Bumping the seq also invalidates any restore already in flight.
function parkRepoBrowserRestore() {
  pendingRepoBrowserRestore = {
    path: String(repoBrowserState.currentPath || ''),
    seq: (repoBrowserRefreshSeq += 1),
  };
}

/**
 * Rehydrating a branch calls renderRepoBrowser twice per directory, so a deep
 * restore would otherwise rebuild the tree's innerHTML dozens of times and
 * flicker. Renders are collapsed into one at the end instead.
 */
async function withSuspendedRepoRender(fn) {
  repoBrowserRenderSuspended += 1;
  try {
    return await fn();
  } finally {
    repoBrowserRenderSuspended -= 1;
    if (repoBrowserRenderSuspended === 0 && repoBrowserRenderDirty) {
      repoBrowserRenderDirty = false;
      renderRepoBrowser();
    }
  }
}

function resolveAttachmentContentUrl(rawValue) {
  const value = String(rawValue || '').trim();
  if (!value) return '';
  if (/^(?:https?:|data:|blob:)/i.test(value)) return value;
  const normalizedBase = String(BASE || '').trim().replace(/\/+$/, '');
  if (normalizedBase && value.startsWith(`${normalizedBase}/`)) return value;
  if (value.startsWith('/')) return `${BASE}${value}`;
  return value;
}

function flushQueuedRepoBrowserReload() {
  if (!repoBrowserState.open) {
    repoBrowserReloadQueued = false;
    return;
  }
  if (!repoBrowserReloadQueued || repoBrowserState.loading) return;
  repoBrowserReloadQueued = false;
  void loadRepoBrowserTree();
}

export function renderAttachmentMarkup(attachments, { messageId = '' } = {}) {
  return `<div class="msg-attachments">${
    attachments.map((att) => {
      const name = escHtml(att?.name || 'attachment');
      const type = escHtml(att?.type || 'file');
      const rawUrl = att?.dataUrl
        ? att.dataUrl
        : att?.contentUrl
          ? resolveAttachmentContentUrl(att.contentUrl)
          : '';
      const isImage = String(att?.type || '').startsWith('image/');
      const isVideo = isVideoMimeType(att?.type);
      const sizeText = Number(att?.size || 0) > 0 ? ` · ${formatBytes(Number(att.size || 0))}` : '';
      const continuity = att?.generatedImage?.continuity;
      const continuityActions = continuity?.canEdit && messageId
        ? `<div class="msg-image-continuity-actions">
            <button type="button" onclick="setImageEditTarget(${escHtml(JSON.stringify({
              messageId,
              imageId: att.generatedImage.imageId,
              nodeId: continuity.nodeId,
              name: att.name || 'generated image',
            }))})">Edit this image</button>
            ${continuity.parentMessageId
              ? `<button type="button" onclick="jumpToImageParent(${escHtml(JSON.stringify(continuity.parentMessageId))})">Edited from previous image</button>`
              : ''}
          </div>`
        : '';
      const isAudio = isAudioMimeType(att?.type);
      if ((isImage || isVideo || isAudio) && rawUrl && !isRemotePreviewSource(rawUrl)) {
        // Opened by the conversation's click handler (see
        // viewer-chat-gallery.mjs), which also finds the other media around it.
        const mediaKind = isVideo ? 'video' : (isAudio ? 'audio' : 'image');
        const chip = isVideo ? '🎞️' : '🎵';
        return `
          <div class="msg-attachment msg-attachment-${mediaKind}" data-media-name="${name}" data-media-url="${escHtml(rawUrl)}" data-media-type="${escHtml(att?.type || 'image/jpeg')}">
            ${isImage
              ? `<img ${fileSrcAttribute(rawUrl)} alt="${name}" loading="eager" decoding="async">`
              : `<div class="msg-attachment-video-chip">${chip}</div>`}
            <div class="msg-attachment-meta"><a href="#" data-media-open>${name}</a> · ${type}${sizeText} · <a href="#" data-media-open>open</a>${continuityActions}</div>
          </div>`;
      }
      if (rawUrl) {
        return `
          <div class="msg-attachment">
            <div class="msg-attachment-meta">📎 <a href="${escHtml(rawUrl)}" target="_blank" rel="noopener noreferrer">${name}</a> · ${type}${sizeText}</div>
          </div>`;
      }
      return `
        <div class="msg-attachment">
          <div class="msg-attachment-meta">📎 ${name} · ${type}${sizeText}</div>
        </div>`;
    }).join('')
  }</div>`;
}

export function renderAttachmentPreview() {
  const el = document.getElementById('attachment-preview');
  if (!selectedAttachments.length) {
    el.innerHTML = '';
    el.classList.remove('visible');
    window.syncComposerButtonState?.();
    syncComposerAttachmentWarning();
    return;
  }

  el.innerHTML = selectedAttachments.map((att, idx) => {
    const state = String(att?.uploadState || 'uploaded');
    const annotatable = att.isImage && att.previewUrl && isAnnotatableImageType(att.type);
    const thumb = att.isImage && att.previewUrl
      ? `<img src="${escHtml(att.previewUrl)}" alt="${escHtml(att.name)}"${annotatable ? ` onclick="openAnnotateEditorForPending(${idx})" title="Annotate ${escHtml(att.name)}" style="cursor: pointer;"` : ''}>`
      : `<div class="attachment-preview-meta" style="height:calc(88px * var(--ui-scale));display:flex;align-items:center;justify-content:center">📎</div>`;
    const annotateBadge = annotatable
      ? `<span class="attachment-preview-annotate" aria-hidden="true">🖍️</span>`
      : '';
    const overlay = state === 'pending' || state === 'uploading'
      ? `<div class="attachment-preview-status attachment-preview-status-uploading" role="status" aria-label="Uploading ${escHtml(att.name)}"><span class="attachment-preview-spinner"></span></div>`
      : state === 'error'
        ? `<button type="button" class="attachment-preview-status attachment-preview-status-error" onclick="retryAttachmentUpload(${idx})" title="${escHtml(att.error || 'Upload failed')} — click to retry">⟳</button>`
        : '';
    return `
    <div class="attachment-preview-item attachment-preview-${escHtml(state)}">
      <button class="attachment-preview-remove" onclick="removeAttachment(${idx})" title="Remove">×</button>
      ${thumb}
      ${annotateBadge}
      ${overlay}
      <div class="attachment-preview-meta">${escHtml(att.name)}${att.size ? ` · ${formatBytes(att.size)}` : ''}</div>
    </div>
  `;
  }).join('');
  el.classList.add('visible');
  window.syncComposerButtonState?.();
  syncComposerAttachmentWarning();
}

function syncComposerAttachmentWarning() {
  const el = document.getElementById('composer-attachment-warning');
  if (!el) return;
  const modelId = document.getElementById('model-select')?.value || '';
  const text = imageAttachmentWarningText(modelId, selectedAttachments);
  el.textContent = text;
  el.hidden = !text;
}

export function refreshComposerAttachmentWarning() {
  syncComposerAttachmentWarning();
}

function releaseAttachmentPreviewUrl(attachment) {
  // Hydrated draft attachments point at a server URL, which must not be revoked.
  if (!attachment?.previewUrl) return;
  if (attachment.previewUrlIsObjectUrl === false) return;
  URL.revokeObjectURL(attachment.previewUrl);
}

export function removeAttachment(idx) {
  const [removed] = selectedAttachments.splice(idx, 1);
  releaseAttachmentPreviewUrl(removed);
  renderAttachmentPreview();
  // Persisting the remaining list lets the server diff it and release the draft
  // reference itself. Going through the normal draft save keeps removals ordered
  // against in-flight draft writes instead of racing them.
  window.persistComposerAttachments?.();
}

export function clearAttachments() {
  for (const att of selectedAttachments) {
    releaseAttachmentPreviewUrl(att);
  }
  selectedAttachments.length = 0;
  renderAttachmentPreview();
}

function composerAttachmentSha(attachment) {
  return String(attachment?.sha256 || attachment?.uploaded?.sha256 || '').trim().toLowerCase();
}

/**
 * Removes the composer entries a send took with it and keeps anything added
 * after that snapshot, uploading or not. Matches by identity first, then by
 * content hash — switching away and back mid-send rebuilds the composer from
 * the draft cache as new objects — and removes one entry per sent attachment,
 * so a genuine second copy survives. Persisting what remains is the caller's
 * job.
 */
export function removeComposerAttachments(sent = []) {
  const pending = (Array.isArray(sent) ? sent : []).filter(Boolean);
  if (!pending.length) return;
  const removed = new Set();
  const unmatched = [];
  for (const att of pending) {
    if (selectedAttachments.includes(att) && !removed.has(att)) removed.add(att);
    else unmatched.push(att);
  }
  for (const att of unmatched) {
    const sha = composerAttachmentSha(att);
    if (!sha) continue;
    const match = selectedAttachments.find((candidate) => !removed.has(candidate) && composerAttachmentSha(candidate) === sha);
    if (match) removed.add(match);
  }
  if (!removed.size) return;
  const kept = selectedAttachments.filter((att) => !removed.has(att));
  for (const att of removed) releaseAttachmentPreviewUrl(att);
  selectedAttachments.length = 0;
  selectedAttachments.push(...kept);
  renderAttachmentPreview();
}

/**
 * Replaces composer attachments wholesale, used when hydrating a conversation's
 * cached draft attachments. Object URLs from the outgoing set are released.
 */
export function setComposerAttachments(attachments = []) {
  for (const att of selectedAttachments) {
    releaseAttachmentPreviewUrl(att);
  }
  selectedAttachments.length = 0;
  selectedAttachments.push(...(Array.isArray(attachments) ? attachments.filter(Boolean) : []));
  renderAttachmentPreview();
}

let attachmentIdSeq = 0;

function nextAttachmentId() {
  attachmentIdSeq += 1;
  return `att-${Date.now()}-${attachmentIdSeq}`;
}

async function prepareIncomingFile(file, { source, now, index }) {
  const rawType = String(file?.type || '').trim().toLowerCase() || 'application/octet-stream';
  const isImage = rawType.startsWith('image/');

  // Clipboard bitmaps arrive unnamed (or as a generic "image.png"), so they get a
  // timestamped name that survives the round trip to the server.
  const needsGeneratedName = source === 'paste' && isGenericClipboardName(file?.name);
  let prepared = file;
  // Re-encode when the image is oversized, and also when its format is one the
  // model cannot read (a small WebP would otherwise arrive invisible).
  if (isImage && reencodeReason(file)) {
    prepared = await downscaleImageFile(file, {}, browserDownscaleDeps());
  }

  const finalType = String(prepared?.type || rawType).trim().toLowerCase() || 'application/octet-stream';
  const finalIsImage = finalType.startsWith('image/');
  const name = needsGeneratedName
    ? pastedFileName(finalType, now, index)
    : String(prepared?.name || file?.name || 'upload');

  return {
    id: nextAttachmentId(),
    name,
    type: finalType,
    size: Number(prepared?.size || 0),
    file: prepared,
    isImage: finalIsImage,
    previewUrl: finalIsImage ? URL.createObjectURL(prepared) : '',
    previewUrlIsObjectUrl: finalIsImage,
    uploadState: 'pending',
    uploaded: null,
    error: '',
  };
}

async function startAttachmentUpload(attachment, ownerConversationId = currentConversationId()) {
  if (!attachment?.file) return;
  attachment.uploadState = 'uploading';
  attachment.error = '';
  renderAttachmentPreview();
  try {
    const payload = await uploadAttachment(attachment);
    if (!payload?.attachment) throw new Error('Upload returned no attachment');
    // The entry may have been removed, or the user may have moved to another
    // conversation, while the upload was in flight.
    if (!selectedAttachments.includes(attachment)) return;
    attachment.uploaded = payload.attachment;
    attachment.sha256 = payload.attachment.sha256;
    attachment.uploadState = 'uploaded';
    attachment.error = '';
    renderAttachmentPreview();
    if (currentConversationId() !== ownerConversationId) return;
    window.persistComposerAttachments?.();
  } catch (e) {
    if (!selectedAttachments.includes(attachment)) return;
    attachment.uploadState = 'error';
    attachment.error = e?.message || 'Upload failed';
    renderAttachmentPreview();
    showTransientRelayNotice(`Upload failed for ${attachment.name}. Click the chip to retry.`);
  }
}

export function retryAttachmentUpload(idx) {
  const attachment = selectedAttachments[idx];
  if (!attachment || attachment.uploadState !== 'error') return;
  void startAttachmentUpload(attachment);
}

// ─── Marker annotations ───────────────────────────────────────────────────────

/** Animated GIFs would silently flatten to one frame, SVGs can't be served back. */
function isAnnotatableImageType(type) {
  const normalized = String(type || '').trim().toLowerCase();
  return normalized.startsWith('image/')
    && normalized !== 'image/gif'
    && normalized !== 'image/svg+xml';
}

async function fetchImageBlob(url) {
  // Only a picture of this origin (or an inline one): a picture from another
  // address is never fetched by the page (its 🖍️ is hidden). Upload and
  // generated-image content URLs open on the cookie alone (the way the <img>
  // tags load them); the session's key goes along to this relay's /api only
  // (sessionProofHeaders checks the address).
  if (!isOwnImageUrl(url)) throw new Error('Only pictures from this relay can be marked up');
  const response = await fetch(url, { credentials: 'same-origin', headers: sessionProofHeaders(url, BASE) });
  if (!response.ok) throw new Error('Could not load the image');
  return response.blob();
}

/**
 * Swaps a pending composer attachment for its annotated copy. Keyed on the
 * attachment object, not its index — the list can shift while the editor is
 * open. Returns false (editor stays open) when the slot vanished.
 */
async function replacePendingAttachment(target, file) {
  const prepared = await prepareIncomingFile(file, { source: 'annotate', now: new Date(), index: 0 });
  // Resolve the slot AFTER the await: prepareIncomingFile can spend real time
  // downscaling, and a draft re-hydration or conversation switch in that window
  // must not make the splice land on an unrelated attachment.
  const idx = selectedAttachments.indexOf(target);
  if (idx === -1) {
    releaseAttachmentPreviewUrl(prepared);
    showTransientRelayNotice('That attachment is no longer in the composer.');
    return false;
  }
  const [replaced] = selectedAttachments.splice(idx, 1, prepared);
  releaseAttachmentPreviewUrl(replaced);
  renderAttachmentPreview();
  void startAttachmentUpload(prepared);
  window.persistComposerAttachments?.();
  return true;
}

export function openAnnotateEditorForPending(idx) {
  const attachment = selectedAttachments[idx];
  if (!attachment?.isImage || !isAnnotatableImageType(attachment.type)) return;
  openAnnotateEditor({
    name: attachment.name,
    getBlob: async () => (attachment.file ? attachment.file : fetchImageBlob(attachment.previewUrl)),
    onAccept: (file) => replacePendingAttachment(attachment, file),
  });
}

/** True when the currently previewed lightbox item can host the 🖍️ button. */
export function filePreviewSupportsAnnotation() {
  if (IS_SHARED_VIEW) return false;
  const payload = filePreviewState?.payload;
  // A picture from another address (an agent's server on another port of
  // this host, say) gets no 🖍️: the editor would have to fetch it.
  return payload?.kind === 'image'
    && !!String(payload.rawUrl || '')
    && isOwnImageUrl(String(payload.rawUrl || ''))
    && isAnnotatableImageType(payload.contentType);
}

export function openAnnotateEditorForPreview() {
  if (!filePreviewSupportsAnnotation()) return;
  const url = String(filePreviewState.payload.rawUrl || '');
  const name = String(filePreviewState.payload.name || 'screenshot');
  closeFilePreview();
  openAnnotateEditor({
    name,
    getBlob: () => fetchImageBlob(url),
    onAccept: async (file) => {
      // The sent message is never mutated: the annotated copy joins the
      // composer for the next message. ingestFiles enforces the attachment
      // cap and shows its own over-cap notice; an empty result keeps the
      // editor open so a slot can be freed and accept retried.
      const added = await ingestFiles([file], { source: 'annotate' });
      return added.length > 0;
    },
  });
}

/**
 * Single ingestion path shared by the file picker, paste and drag-and-drop.
 * Files are normalized, optionally downscaled, capped, and uploaded immediately
 * so that pressing Send never has to wait on the network.
 */
export async function ingestFiles(files, { source = 'picker' } = {}) {
  const inputFiles = Array.from(files || []).filter(Boolean);
  if (!inputFiles.length) return [];

  // Downscaling a large image takes long enough for the user to switch
  // conversations, and the result must never land in the wrong composer.
  const ownerConversationId = currentConversationId();
  const now = new Date();
  let prepared = [];
  for (let index = 0; index < inputFiles.length; index += 1) {
    prepared.push(await prepareIncomingFile(inputFiles[index], { source, now, index }));
  }

  if (currentConversationId() !== ownerConversationId) {
    for (const item of prepared) releaseAttachmentPreviewUrl(item);
    return [];
  }

  // A Claude Cloud session takes inline images only; anything else would be
  // refused by its worker with the whole turn. Checked after the re-encode
  // above, which is what brings a large photo under the size limit.
  if (isClaudeCloudConversation(conversations[ownerConversationId])) {
    const { accepted, rejected } = partitionCloudAttachments(prepared);
    if (rejected.length) {
      for (const { attachment } of rejected) releaseAttachmentPreviewUrl(attachment);
      showTransientRelayNotice(cloudAttachmentRejectionNotice(rejected), 7000);
      prepared = accepted;
      if (!prepared.length) return [];
    }
  }

  const plan = planAttachmentMerge(selectedAttachments, prepared, MAX_UPLOAD_ATTACHMENTS);
  const rejected = prepared.filter((item) => !plan.acceptedAdditions.includes(item));
  for (const item of rejected) {
    releaseAttachmentPreviewUrl(item);
  }

  selectedAttachments.length = 0;
  selectedAttachments.push(...plan.accepted);
  renderAttachmentPreview();

  if (plan.droppedCount > 0) {
    showTransientRelayNotice(overCapNoticeText(plan.droppedCount, MAX_UPLOAD_ATTACHMENTS));
  }

  await Promise.all(plan.acceptedAdditions.map(
    (attachment) => startAttachmentUpload(attachment, ownerConversationId),
  ));
  return plan.acceptedAdditions;
}

export async function handleAttachmentInput(files) {
  return ingestFiles(files, { source: 'picker' });
}

export async function handleComposerPaste(event) {
  const { files } = extractPastedFiles(event?.clipboardData);
  if (!files.length) return false;
  // Only claim the event once a file is actually present, so pasting plain text
  // keeps its native behaviour.
  event.preventDefault?.();
  await ingestFiles(files, { source: 'paste' });
  return true;
}

export async function handleComposerDrop(event) {
  const { files } = extractDroppedFiles(event?.dataTransfer);
  if (!files.length) return false;
  event.preventDefault?.();
  await ingestFiles(files, { source: 'drop' });
  return true;
}

export async function uploadAttachments(files) {
  const items = Array.isArray(files) ? files : [];
  const uploaded = [];
  for (const item of items) {
    if (!item) continue;
    // Eagerly uploaded attachments already hold their server payload; only
    // entries that never made it (offline, failed, still queued) are retried.
    if (item.uploaded?.sha256) {
      uploaded.push(item.uploaded);
      continue;
    }
    if (!item.file) continue;
    const payload = await uploadAttachment(item);
    if (!payload?.attachment) throw new Error('Upload returned no attachment');
    item.uploaded = payload.attachment;
    item.sha256 = payload.attachment.sha256;
    item.uploadState = 'uploaded';
    uploaded.push(payload.attachment);
  }
  return uploaded;
}

function updateFilePreviewUiState() {
  const previewBtn = document.getElementById('file-preview-mode-preview');
  const rawBtn = document.getElementById('file-preview-mode-raw');
  const htmlBtn = document.getElementById('file-preview-html-toggle');
  const warning = document.getElementById('file-preview-warning');
  const payload = filePreviewState.payload;
  const isMarkdown = payload?.kind === 'markdown';
  const isUpload = filePreviewState.source === 'upload';
  // Preview/Raw only mean something for text; media has no raw form to show.
  const hasTextModes = !isUpload && TEXT_PREVIEW_KINDS.has(payload?.kind);
  previewBtn.style.display = hasTextModes ? '' : 'none';
  rawBtn.style.display = hasTextModes ? '' : 'none';
  previewBtn.classList.toggle('active', filePreviewState.mode === 'preview');
  rawBtn.classList.toggle('active', filePreviewState.mode === 'raw');
  htmlBtn.style.display = (!isUpload && isMarkdown && filePreviewState.mode === 'preview') ? 'inline-block' : 'none';
  htmlBtn.classList.toggle('active', filePreviewState.allowHtml);
  htmlBtn.textContent = filePreviewState.allowHtml ? 'Show literal HTML' : 'Show HTML layout';
  warning.classList.toggle('visible', isMarkdown && filePreviewState.allowHtml && filePreviewState.mode === 'preview');
  const backBtn = document.getElementById('file-preview-back');
  backBtn.hidden = filePreviewHistory.length === 0;
  backBtn.disabled = filePreviewHistory.length === 0;
  const annotateBtn = document.getElementById('file-preview-annotate-btn');
  if (annotateBtn) annotateBtn.hidden = !filePreviewSupportsAnnotation();
  const copyBtn = document.getElementById('file-preview-copy-btn');
  if (copyBtn) copyBtn.hidden = payload?.kind !== 'image';
  const gallery = filePreviewState.gallery;
  const bottomChrome = document.getElementById('file-preview-chrome-bottom');
  if (bottomChrome) {
    bottomChrome.hidden = !gallery;
    document.getElementById('file-preview-position').textContent = galleryPositionLabel(gallery);
    document.getElementById('file-preview-prev').disabled = !galleryCanStep(gallery, -1);
    document.getElementById('file-preview-next').disabled = !galleryCanStep(gallery, 1);
  }
  renderGalleryDetails(gallery);
}

/**
 * Copy the previewed image to the clipboard as PNG. Re-encoding through a
 * canvas is deliberate: the source may be JPEG/WebP and the async Clipboard
 * API only reliably accepts image/png. Same-origin sources (the drive and
 * workspace file routes, data: URIs) keep the canvas clean; a cross-origin
 * image taints it and lands in the failure note instead of throwing.
 */
export async function copyFilePreviewImage() {
  const btn = document.getElementById('file-preview-copy-btn');
  const img = document.querySelector('#file-preview-body .file-preview-image img');
  const flash = (text) => {
    if (!btn) return;
    btn.textContent = text;
    setTimeout(() => { btn.textContent = 'Copy'; }, 1600);
  };
  if (!img?.src) return;
  try {
    if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
      throw new Error('Clipboard image copy is not supported in this browser');
    }
    const blob = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = image.naturalWidth || image.width;
          canvas.height = image.naturalHeight || image.height;
          canvas.getContext('2d').drawImage(image, 0, 0);
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode image'))), 'image/png');
        } catch (error) {
          reject(error);
        }
      };
      image.onerror = () => reject(new Error('Could not load image'));
      image.src = img.src;
    });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    flash('Copied ✓');
  } catch {
    flash('Copy failed');
  }
}

function snapshotFilePreviewState() {
  const bodyEl = document.getElementById('file-preview-body');
  return {
    path: filePreviewState.path,
    source: filePreviewState.source,
    mode: filePreviewState.mode,
    allowHtml: filePreviewState.allowHtml,
    loading: filePreviewState.loading,
    error: filePreviewState.error,
    payload: filePreviewState.payload,
    viewerOptions: filePreviewState.viewerOptions,
    gallery: filePreviewState.gallery,
    scrollTop: Number(bodyEl?.scrollTop || 0),
  };
}

function scrollMarkdownPreviewToFragment(rawFragment) {
  const fragment = markdownHeadingId(rawFragment);
  if (!fragment) return;
  const article = document.querySelector('#file-preview-body .file-preview-markdown');
  const target = Array.from(article?.querySelectorAll('[id]') || []).find((element) => element.id === fragment);
  target?.scrollIntoView({ block: 'start' });
}

function assignMarkdownHeadingIds(article) {
  const counts = new Map();
  for (const heading of article.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
    const baseId = markdownHeadingId(heading.textContent);
    if (!baseId) continue;
    const count = counts.get(baseId) || 0;
    counts.set(baseId, count + 1);
    heading.id = count ? `${baseId}-${count}` : baseId;
  }
}

function teardownImageZoom() {
  const c = imgZoom.container;
  const img = imgZoom.imgEl;
  const onImgLoad = imgZoom.onImgLoad;
  window.removeEventListener('resize', _imgZoomOnResize);
  if (img && onImgLoad) img.removeEventListener('load', onImgLoad);
  if (c) {
    c.removeEventListener('wheel', _imgZoomWheel);
    c.removeEventListener('mousedown', _imgZoomMouseDown);
    c.removeEventListener('dblclick', _imgZoomDblClick);
    c.removeEventListener('touchstart', _imgZoomTouchStart);
    c.removeEventListener('touchmove', _imgZoomTouchMove);
    c.removeEventListener('touchend', _imgZoomTouchEnd);
    imgZoom.container = null;
  }
  imgZoom.imgEl = null;
  imgZoom.onImgLoad = null;
  imgZoom.baseW = 0;
  imgZoom.baseH = 0;
  _cancelImgZoomCrispen();
  const bodyEl = document.getElementById('file-preview-body');
  if (bodyEl) bodyEl.classList.remove('image-zoom-mode');
}

function teardownMediaPreview() {
  const media = mediaPreview.el;
  if (media) {
    for (const [eventName, handler] of mediaPreview.listeners) media.removeEventListener(eventName, handler);
    try {
      media.pause();
    } catch {}
  }
  mediaPreview.el = null;
  mediaPreview.listeners = [];
  viewerControls.setPlaying(false);
  const bodyEl = document.getElementById('file-preview-body');
  if (bodyEl) bodyEl.classList.remove('video-preview-mode', 'audio-preview-mode', 'card-preview-mode');
}

function listenMediaPreview(media, eventName, handler, options) {
  media.addEventListener(eventName, handler, options);
  mediaPreview.listeners.push([eventName, handler]);
}

// The hovering controls fade while a file plays; the player's own events
// drive that, so a pause from the native controls brings them back.
function followMediaPlayback(media) {
  listenMediaPreview(media, 'play', () => viewerControls.setPlaying(true));
  listenMediaPreview(media, 'pause', () => viewerControls.setPlaying(false));
  listenMediaPreview(media, 'ended', () => viewerControls.setPlaying(false));
}

const viewerControls = createControlsState({
  onChange: (visible) => {
    document.getElementById('file-preview-modal')?.classList.toggle('controls-hidden', !visible);
  },
});
const viewerTap = createTapRecognizer({
  onTap: () => viewerControls.toggle(),
  hasSelection: () => String(window.getSelection?.()?.toString() || '').length > 0,
});

/** The chrome's height goes into a CSS variable so text starts below it. */
function syncViewerChromeHeight() {
  const modal = document.getElementById('file-preview-modal');
  const chromeTop = document.getElementById('file-preview-chrome-top');
  if (!modal || !chromeTop || !modal.classList.contains('visible')) return;
  modal.style.setProperty('--file-viewer-chrome-top', `${Math.ceil(chromeTop.getBoundingClientRect().height)}px`);
}

function showFilePreviewModal() {
  const modal = document.getElementById('file-preview-modal');
  const wasVisible = modal.classList.contains('visible');
  modal.classList.add('visible');
  modal.setAttribute('aria-hidden', 'false');
  if (!wasVisible) {
    viewerControls.reset();
    viewerTap.cancel();
    viewerHistory.opened();
    // The composer keeps the keyboard otherwise: keys would type into it
    // under the viewer instead of moving through the gallery.
    const active = document.activeElement;
    if (active && active !== document.body && !modal.contains(active)) active.blur?.();
  }
}

const viewerHistory = createViewerHistory({
  history: window.history,
  onBack: () => closeFilePreview(),
});
window.addEventListener('popstate', () => viewerHistory.onPopState());

function setViewerMediaMode(kind) {
  document.getElementById('file-preview-modal')?.classList.toggle('media-mode', DARK_PREVIEW_KINDS.has(kind));
}

function fileCardMarkup({ icon, name, meta, actions }) {
  return `
    <div class="file-preview-card">
      <div class="file-preview-card-icon">${icon}</div>
      <div class="file-preview-card-name">${escHtml(name)}</div>
      ${meta ? `<div class="file-preview-card-meta">${escHtml(meta)}</div>` : ''}
      <div class="file-preview-card-actions">${actions}</div>
    </div>`;
}

function downloadAnchorMarkup(download, plainName) {
  const href = String(download?.href || '');
  if (!href) return '';
  return `<a class="file-preview-btn" href="${escHtml(href)}" download="${escHtml(download.downloadName || plainName)}">Download</a>`;
}

function setupImageZoom(container) {
  imgZoom.container = container;
  imgZoom.imgEl = container.querySelector('img');
  // Stale from the previously viewed image, and wrong for this one.
  imgZoom.baseW = 0;
  imgZoom.baseH = 0;
  imgZoom.minScale = 1;
  imgZoom.scale = 1;
  imgZoom.panX = 0;
  imgZoom.panY = 0;
  imgZoom.dragging = false;
  imgZoom.pinching = false;
  imgZoom.lastTapMs = 0;
  container.addEventListener('wheel', _imgZoomWheel, { passive: false });
  container.addEventListener('mousedown', _imgZoomMouseDown);
  container.addEventListener('dblclick', _imgZoomDblClick);
  container.addEventListener('touchstart', _imgZoomTouchStart, { passive: false });
  container.addEventListener('touchmove', _imgZoomTouchMove, { passive: false });
  container.addEventListener('touchend', _imgZoomTouchEnd);
  window.addEventListener('resize', _imgZoomOnResize);
  if (imgZoom.imgEl) {
    imgZoom.onImgLoad = () => _recomputeImgZoomMinScale({ resetToMin: true });
    imgZoom.imgEl.addEventListener('load', imgZoom.onImgLoad, { once: true });
  }
  requestAnimationFrame(() => _recomputeImgZoomMinScale({ resetToMin: true }));
}

let imgZoom = {
  scale: 1,
  panX: 0,
  panY: 0,
  minScale: 1,
  dragging: false,
  lastX: 0,
  lastY: 0,
  pinching: false,
  pinchDist0: 0,
  pinchScale0: 1,
  pinchPanX0: 0,
  pinchPanY0: 0,
  pinchCX: 0,
  pinchCY: 0,
  lastTapMs: 0,
  container: null,
  imgEl: null,
  onImgLoad: null,
  baseW: 0,
  baseH: 0,
};
let mediaPreview = {
  el: null,
  listeners: [],
};
const IMG_ZOOM_MIN_FLOOR = 0.05;
const IMG_ZOOM_MAX = 8;
const IMG_ZOOM_EPS = 0.001;

function _isAtImgZoomMin() {
  return Math.abs(imgZoom.scale - imgZoom.minScale) <= IMG_ZOOM_EPS;
}

/** True unless an image is zoomed in, when a sideways drag pans it instead. */
function imageZoomAtRest() {
  return !imgZoom.container || _isAtImgZoomMin();
}

/**
 * The image's laid-out size at scale 1, measured once with the zoom styles
 * removed. Deriving it from the live rect instead would be circular now that
 * zooming changes the element's layout size rather than only its transform.
 */
function _measureImgBaseSize() {
  const img = imgZoom.container?.querySelector('img');
  if (!img) return null;
  const prev = { width: img.style.width, height: img.style.height, maxWidth: img.style.maxWidth, maxHeight: img.style.maxHeight, transform: img.style.transform };
  img.style.width = '';
  img.style.height = '';
  img.style.maxWidth = '';
  img.style.maxHeight = '';
  img.style.transform = '';
  const rect = img.getBoundingClientRect();
  img.style.width = prev.width;
  img.style.height = prev.height;
  img.style.maxWidth = prev.maxWidth;
  img.style.maxHeight = prev.maxHeight;
  img.style.transform = prev.transform;
  if (!rect.width || !rect.height) return null;
  imgZoom.baseW = rect.width;
  imgZoom.baseH = rect.height;
  return { baseW: rect.width, baseH: rect.height };
}

function _getImgBaseSize() {
  if (imgZoom.baseW && imgZoom.baseH) return { baseW: imgZoom.baseW, baseH: imgZoom.baseH };
  return _measureImgBaseSize();
}

let imgZoomCrispenTimer = null;

function _cancelImgZoomCrispen() {
  if (!imgZoomCrispenTimer) return;
  clearTimeout(imgZoomCrispenTimer);
  imgZoomCrispenTimer = null;
}

// Re-layout only once the gesture stops, so a wheel spin does not trigger a
// full resample of a large bitmap on every tick.
function _scheduleImgZoomCrispen() {
  _cancelImgZoomCrispen();
  imgZoomCrispenTimer = setTimeout(() => {
    imgZoomCrispenTimer = null;
    if (!imgZoom.container) return;
    _applyImgZoom({ crisp: true });
  }, 180);
}

function _recomputeImgZoomMinScale({ resetToMin = false } = {}) {
  if (!imgZoom.container) return;
  const cW = imgZoom.container.clientWidth;
  const cH = imgZoom.container.clientHeight;
  const size = _getImgBaseSize();
  if (!cW || !cH || !size || !size.baseW || !size.baseH) return;
  const fitScaleX = cW / size.baseW;
  const fitScaleY = cH / size.baseH;
  const nextMinScale = Math.max(IMG_ZOOM_MIN_FLOOR, Math.min(1, fitScaleX, fitScaleY));
  const wasAtMin = _isAtImgZoomMin();
  imgZoom.minScale = nextMinScale;
  if (resetToMin || wasAtMin || imgZoom.scale < imgZoom.minScale) {
    imgZoom.scale = imgZoom.minScale;
    imgZoom.panX = 0;
    imgZoom.panY = 0;
  }
  _clampImgZoom();
  _applyImgZoom();
}

/**
 * Zooming happens in two stages.
 *
 * While the user is actively zooming, a CSS transform is used: it is GPU cheap
 * and stays smooth even on an 8-megapixel screenshot. Once the gesture settles,
 * the image is re-laid-out at its zoomed size instead, which forces the browser
 * to resample from the full-resolution bitmap.
 *
 * The second stage matters because a transform only magnifies whatever raster
 * the compositor already has. Desktop Chromium happens to re-rasterise and stays
 * sharp, but that is not guaranteed — devices that cap decoded image resolution
 * to save memory, which is common on phones, keep magnifying the reduced raster
 * and fine text turns to mush.
 */
function _applyImgZoom({ crisp = false } = {}) {
  const img = imgZoom.container?.querySelector('img');
  if (!img) return;

  const size = _getImgBaseSize();
  const atRest = Math.abs(imgZoom.scale - imgZoom.minScale) <= IMG_ZOOM_EPS
    && imgZoom.panX === 0 && imgZoom.panY === 0;
  const panOnly = imgZoom.panX === 0 && imgZoom.panY === 0
    ? ''
    : `translate(${imgZoom.panX}px,${imgZoom.panY}px)`;

  if (crisp && size && !atRest) {
    img.style.maxWidth = 'none';
    img.style.maxHeight = 'none';
    img.style.width = `${size.baseW * imgZoom.scale}px`;
    img.style.height = `${size.baseH * imgZoom.scale}px`;
    img.style.transform = panOnly;
  } else {
    img.style.maxWidth = '';
    img.style.maxHeight = '';
    img.style.width = '';
    img.style.height = '';
    img.style.transform = atRest
      ? ''
      : `${panOnly} scale(${imgZoom.scale})`.trim();
    _scheduleImgZoomCrispen();
  }
  imgZoom.container.style.cursor = imgZoom.dragging ? 'grabbing'
    : imgZoom.scale > (imgZoom.minScale + IMG_ZOOM_EPS) ? 'grab' : 'zoom-in';
}

function _clampImgZoom() {
  imgZoom.scale = Math.max(imgZoom.minScale, Math.min(IMG_ZOOM_MAX, imgZoom.scale));
  const size = _getImgBaseSize();
  if (size && imgZoom.container) {
    const cW = imgZoom.container.clientWidth;
    const cH = imgZoom.container.clientHeight;
    const scaledW = size.baseW * imgZoom.scale;
    const scaledH = size.baseH * imgZoom.scale;
    const maxPanX = Math.max(0, (scaledW - cW) / 2);
    const maxPanY = Math.max(0, (scaledH - cH) / 2);
    imgZoom.panX = Math.max(-maxPanX, Math.min(maxPanX, imgZoom.panX));
    imgZoom.panY = Math.max(-maxPanY, Math.min(maxPanY, imgZoom.panY));
  }
  if (imgZoom.scale <= imgZoom.minScale + IMG_ZOOM_EPS) {
    imgZoom.scale = imgZoom.minScale;
    imgZoom.panX = 0;
    imgZoom.panY = 0;
  }
}

function _zoomAtPoint(factor, cxFromCenter, cyFromCenter) {
  const old = imgZoom.scale;
  imgZoom.scale = old * factor;
  if (imgZoom.scale !== old) {
    imgZoom.panX = cxFromCenter - (cxFromCenter - imgZoom.panX) * (imgZoom.scale / old);
    imgZoom.panY = cyFromCenter - (cyFromCenter - imgZoom.panY) * (imgZoom.scale / old);
  }
  _clampImgZoom();
  _applyImgZoom();
}

function _ptFromCenter(clientX, clientY) {
  const r = imgZoom.container.getBoundingClientRect();
  return { cx: clientX - r.left - r.width / 2, cy: clientY - r.top - r.height / 2 };
}

function _imgZoomWheel(e) {
  e.preventDefault();
  const { cx, cy } = _ptFromCenter(e.clientX, e.clientY);
  _zoomAtPoint(e.deltaY < 0 ? 1.15 : 1 / 1.15, cx, cy);
}

function _imgZoomMouseDown(e) {
  if (e.button !== 0 || _isAtImgZoomMin()) return;
  e.preventDefault();
  imgZoom.dragging = true;
  imgZoom.lastX = e.clientX;
  imgZoom.lastY = e.clientY;
  _applyImgZoom();
  const onMove = (ev) => {
    if (!imgZoom.dragging) return;
    imgZoom.panX += ev.clientX - imgZoom.lastX;
    imgZoom.panY += ev.clientY - imgZoom.lastY;
    imgZoom.lastX = ev.clientX;
    imgZoom.lastY = ev.clientY;
    _clampImgZoom();
    _applyImgZoom();
  };
  const onUp = () => {
    imgZoom.dragging = false;
    _applyImgZoom();
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
  };
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
}

function _imgZoomDblClick(e) {
  const { cx, cy } = _ptFromCenter(e.clientX, e.clientY);
  if (!_isAtImgZoomMin() || imgZoom.panX !== 0 || imgZoom.panY !== 0) {
    imgZoom.scale = imgZoom.minScale;
    imgZoom.panX = 0;
    imgZoom.panY = 0;
    _applyImgZoom();
  } else {
    _zoomAtPoint(3, cx, cy);
  }
}

function _imgZoomTouchStart(e) {
  const now = Date.now();
  if (e.touches.length === 2) {
    e.preventDefault();
    imgZoom.dragging = false;
    imgZoom.pinching = true;
    const t0 = e.touches[0], t1 = e.touches[1];
    imgZoom.pinchDist0 = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY);
    imgZoom.pinchScale0 = imgZoom.scale;
    imgZoom.pinchPanX0 = imgZoom.panX;
    imgZoom.pinchPanY0 = imgZoom.panY;
    const r = imgZoom.container.getBoundingClientRect();
    imgZoom.pinchCX = (t0.clientX + t1.clientX) / 2 - r.left - r.width / 2;
    imgZoom.pinchCY = (t0.clientY + t1.clientY) / 2 - r.top - r.height / 2;
  } else if (e.touches.length === 1) {
    if (now - imgZoom.lastTapMs < 300) {
      e.preventDefault();
      const { cx, cy } = _ptFromCenter(e.touches[0].clientX, e.touches[0].clientY);
      if (!_isAtImgZoomMin() || imgZoom.panX !== 0 || imgZoom.panY !== 0) {
        imgZoom.scale = imgZoom.minScale;
        imgZoom.panX = 0;
        imgZoom.panY = 0;
        _applyImgZoom();
      } else {
        _zoomAtPoint(3, cx, cy);
      }
      imgZoom.lastTapMs = 0;
      return;
    }
    imgZoom.lastTapMs = now;
    if (!_isAtImgZoomMin()) {
      e.preventDefault();
      imgZoom.dragging = true;
      imgZoom.lastX = e.touches[0].clientX;
      imgZoom.lastY = e.touches[0].clientY;
    }
  }
}

function _imgZoomTouchMove(e) {
  if (imgZoom.pinching && e.touches.length >= 2) {
    e.preventDefault();
    const t0 = e.touches[0], t1 = e.touches[1];
    const dist = Math.hypot(t0.clientX - t1.clientX, t0.clientY - t1.clientY);
    const newScale = Math.max(imgZoom.minScale, Math.min(IMG_ZOOM_MAX, imgZoom.pinchScale0 * (dist / imgZoom.pinchDist0)));
    imgZoom.scale = newScale;
    imgZoom.panX = imgZoom.pinchCX - (imgZoom.pinchCX - imgZoom.pinchPanX0) * (newScale / imgZoom.pinchScale0);
    imgZoom.panY = imgZoom.pinchCY - (imgZoom.pinchCY - imgZoom.pinchPanY0) * (newScale / imgZoom.pinchScale0);
    _clampImgZoom();
    _applyImgZoom();
  } else if (imgZoom.dragging && e.touches.length === 1) {
    e.preventDefault();
    imgZoom.panX += e.touches[0].clientX - imgZoom.lastX;
    imgZoom.panY += e.touches[0].clientY - imgZoom.lastY;
    imgZoom.lastX = e.touches[0].clientX;
    imgZoom.lastY = e.touches[0].clientY;
    _clampImgZoom();
    _applyImgZoom();
  }
}

function _imgZoomTouchEnd(e) {
  if (e.touches.length < 2) imgZoom.pinching = false;
  if (e.touches.length === 0) {
    imgZoom.dragging = false;
    _applyImgZoom();
  }
}

function _imgZoomOnResize() {
  if (!imgZoom.container) return;
  // The unzoomed size is container-relative, so it has to be measured again.
  imgZoom.baseW = 0;
  imgZoom.baseH = 0;
  _recomputeImgZoomMinScale({ resetToMin: _isAtImgZoomMin() });
}

function uploadPreviewKind(mimeType) {
  const type = String(mimeType || '').toLowerCase();
  if (type.startsWith('image/')) return 'image';
  if (isVideoMimeType(type)) return 'video';
  if (isAudioMimeType(type)) return 'audio';
  if (type === 'application/pdf') return 'pdf';
  return 'binary';
}

export function openUploadedAttachmentViewer(name, contentUrl, mimeType, options = {}) {
  const viewerOptions = normalizeVideoPreviewOptions(options);
  filePreviewLoadSeq += 1;
  filePreviewHistory.length = 0;
  setFilePreviewState({
    path: String(name || 'attachment'),
    source: 'upload',
    mode: 'preview',
    allowHtml: false,
    loading: false,
    error: '',
    viewerOptions,
    gallery: options?.gallery || null,
    payload: {
      kind: options?.remote ? 'remote' : uploadPreviewKind(mimeType), // another site's picture: a card, never loaded
      name: String(name || 'attachment'),
      rawUrl: options?.remote ? '' : String(contentUrl || ''),
      size: Number(options?.size) > 0 ? Number(options.size) : 0,
      contentType: String(mimeType || '').toLowerCase(),
      remote: options?.remote || null,
    },
  });
  showFilePreviewModal();
  renderFilePreview();
  prefetchGalleryNeighbors();
}

/**
 * Open one item of a gallery: an uploaded attachment by its address, a
 * drive or workspace file by its path. The gallery rides along so the
 * viewer can move on from there.
 */
export function openGalleryItem(item, gallery) {
  if (!item) return Promise.resolve(false);
  const source = item.source || gallery?.source || 'workspace';
  if (source === 'upload') {
    openUploadedAttachmentViewer(item.name, item.href, item.mime, { gallery, size: item.size, remote: item.remote || null });
    return Promise.resolve(true);
  }
  const open = source === 'workspace' ? openWorkspaceFilePreview : openDriveFilePreview;
  return open(item.path, { gallery, viaGallery: true }).then((opened) => Boolean(opened));
}

export function setFilePreviewMode(mode) {
  const nextMode = String(mode || '').toLowerCase();
  if (nextMode !== 'preview' && nextMode !== 'raw') return;
  filePreviewState.mode = nextMode;
  renderFilePreview();
}

export function toggleFilePreviewHtml() {
  if (filePreviewState.payload?.kind !== 'markdown') return;
  filePreviewState.allowHtml = !filePreviewState.allowHtml;
  renderFilePreview();
}

/** The address the browser fetches a previewed file's bytes from. */
function previewRawHref(source, path, payload) {
  if (source === 'drives' || source === 'session') return driveFileHrefFromPath(path, payload?.version);
  if (source === 'upload') return String(payload?.rawUrl || '');
  return `${BASE}/api/files/${String(path || '').split('/').map((s) => encodeURIComponent(s)).join('/')}${currentWorkspaceScopeSuffix()}`;
}

export function renderFilePreview() {
  teardownImageZoom();
  teardownMediaPreview();
  viewerTap.cancel();
  setViewerMediaMode(filePreviewState.payload?.kind);
  requestAnimationFrame(syncViewerChromeHeight);
  const titleEl = document.getElementById('file-preview-title');
  const metaEl = document.getElementById('file-preview-meta');
  const bodyEl = document.getElementById('file-preview-body');
  const rawLink = document.getElementById('file-preview-open-raw');
  const payload = filePreviewState.payload;
  // A file by path carries its file capability (`k`) when one is cached;
  // else its media waits in data-oar-file-src for one (file-capability.mjs).
  const rawHref = withCachedFileCapability(previewRawHref(filePreviewState.source, filePreviewState.path, payload));
  const fallbackName = String(filePreviewState.path || '').split('/').filter(Boolean).pop() || 'download';
  const plainName = String(payload?.name || fallbackName);
  // An upload is addressed by its content and never changes; a file on disk
  // does, so its link and the name it is saved under carry its version.
  const download = filePreviewState.source === 'upload'
    ? { href: rawHref, downloadName: plainName }
    : buildDownloadLink({ href: rawHref, name: plainName, version: payload?.version, mtimeMs: payload?.mtimeMs });
  rawLink.style.display = filePreviewState.payload?.kind === 'remote' ? 'none' : '';
  rawLink.href = download.href || '#';
  rawLink.setAttribute('download', download.downloadName || plainName);
  rawLink.textContent = 'Download';
  rawLink.setAttribute('title', download.downloadName && download.downloadName !== plainName
    ? `Download as ${download.downloadName}`
    : 'Download file');

  const titlePath = filePreviewState.path || '';
  titleEl.textContent = titlePath || 'File preview';
  const fileReferenceToken = titlePath ? buildReferenceToken('file', titlePath, filePreviewState.source) : '';
  if (fileReferenceToken) {
    titleEl.setAttribute('data-copy-reference', fileReferenceToken);
    titleEl.setAttribute('title', `Click to copy \`${fileReferenceToken}\``);
    titleEl.classList.add('file-preview-title-copyable');
  } else {
    titleEl.removeAttribute('data-copy-reference');
    titleEl.removeAttribute('title');
    titleEl.classList.remove('file-preview-title-copyable');
  }
  updateFilePreviewUiState();

  if (filePreviewState.loading) {
    metaEl.textContent = 'Loading preview...';
    bodyEl.innerHTML = '<div class="file-preview-note">Fetching file preview…</div>';
    return;
  }
  if (filePreviewState.error) {
    metaEl.textContent = 'Preview failed';
    bodyEl.innerHTML = `<pre class="file-preview-code"><code>${escHtml(filePreviewState.error)}</code></pre>`;
    return;
  }
  if (!payload) {
    metaEl.textContent = 'No preview data';
    bodyEl.innerHTML = '<div class="file-preview-note">No preview available.</div>';
    return;
  }

  const kindLabel = payload.kind === 'remote' ? mediaRemoteCard(payload.remote).title : String(payload.kind || 'text').toUpperCase();
  const langLabel = payload.language ? ` · ${payload.language}` : '';
  const truncatedLabel = payload.truncated ? ` · truncated to ${formatBytes(FILE_PREVIEW_MAX_BYTES)}` : '';
  // An attachment opened by its address may come without a size: no "0 B" then.
  const sizeLabel = payload.size > 0 || filePreviewState.source !== 'upload' ? ` · ${formatBytes(payload.size || 0)}` : '';
  metaEl.textContent = `${kindLabel}${langLabel}${sizeLabel}${truncatedLabel}`;

  const cardMeta = payload.size > 0 ? formatBytes(payload.size) : '';

  if (payload.kind === 'remote') {
    const card = mediaRemoteCard(payload.remote);
    bodyEl.innerHTML = fileCardMarkup({ icon: '🌐', name: card.name, meta: card.meta, actions: card.href ? `<a class="file-preview-btn" href="${escHtml(card.href)}" target="_blank" rel="noopener noreferrer">${escHtml(card.label)}</a>` : '' });
    bodyEl.classList.add('card-preview-mode');
    return;
  }
  if (payload.kind === 'binary') {
    bodyEl.innerHTML = fileCardMarkup({
      icon: '📦',
      name: plainName,
      meta: cardMeta ? `${cardMeta} · no inline preview` : 'no inline preview',
      actions: downloadAnchorMarkup(download, plainName),
    });
    bodyEl.classList.add('card-preview-mode');
    return;
  }

  if (payload.kind === 'pdf') {
    // The browser's own PDF viewer takes it in a new tab; the plain address
    // (no `as=` name) keeps the answer inline there.
    const inlineHref = String(rawHref || payload.rawUrl || '');
    bodyEl.innerHTML = fileCardMarkup({
      icon: '📄',
      name: plainName,
      meta: cardMeta ? `PDF · ${cardMeta}` : 'PDF',
      actions: `${inlineHref ? `<button type="button" class="file-preview-btn" data-viewer-open-tab="${escHtml(inlineHref)}">Open in new tab</button>` : ''}${downloadAnchorMarkup(download, plainName)}`,
    });
    bodyEl.classList.add('card-preview-mode');
    return;
  }

  if (payload.kind === 'audio') {
    const audioHref = String(rawHref || payload.rawUrl || '');
    bodyEl.innerHTML = `
      <div class="file-preview-audio-shell">
        ${fileCardMarkup({
          icon: '🎵',
          name: plainName,
          meta: cardMeta,
          actions: audioHref ? `<audio class="file-preview-audio" controls preload="metadata" ${fileSrcAttribute(audioHref)}></audio>` : '<span class="file-preview-note">Audio preview unavailable.</span>',
        })}
      </div>`;
    bodyEl.classList.add('audio-preview-mode');
    const audio = bodyEl.querySelector('audio');
    if (audio) {
      mediaPreview.el = audio;
      listenMediaPreview(audio, 'error', () => {
        const note = document.createElement('div');
        note.className = 'file-preview-note';
        note.innerHTML = 'Audio preview unavailable. Use <b>Download</b> to save the file.';
        audio.replaceWith(note);
      }, { once: true });
      followMediaPlayback(audio);
    }
    return;
  }

  if (payload.kind === 'image') {
    const imageHref = filePreviewState.source === 'upload'
      ? String(payload.rawUrl || '')
      : String(rawHref || payload.rawUrl || '');
    if (imageHref) {
      bodyEl.innerHTML = `<div class="file-preview-image"><img loading="lazy" ${fileSrcAttribute(imageHref)} alt="${escHtml(payload.name || filePreviewState.path || 'image')}"></div>`;
      bodyEl.classList.add('image-zoom-mode');
      setupImageZoom(bodyEl.querySelector('.file-preview-image'));
    } else {
      bodyEl.innerHTML = '<div class="file-preview-note">Image preview unavailable.</div>';
    }
    return;
  }

  if (payload.kind === 'video') {
    const videoHref = String(rawHref || payload.rawUrl || '');
    const viewerOptions = filePreviewState.viewerOptions || {};
    const startSeconds = Math.max(0, Number(viewerOptions.startSeconds || 0) || 0);
    const preload = String(viewerOptions.preload || 'metadata').toLowerCase() === 'auto' ? 'auto' : 'metadata';
    const autoplay = viewerOptions.autoplay === true;
    if (videoHref) {
      bodyEl.innerHTML = `
        <div class="file-preview-video-shell" data-start-seconds="${escHtml(String(startSeconds))}" data-preload="${escHtml(preload)}">
          <video class="file-preview-video" controls playsinline preload="${escHtml(preload)}" ${fileSrcAttribute(videoHref)}></video>
        </div>`;
      bodyEl.classList.add('video-preview-mode');
      const shell = bodyEl.querySelector('.file-preview-video-shell');
      const video = shell?.querySelector('video');
      if (video) {
        mediaPreview.el = video;
        const tryPlay = () => {
          const playPromise = video.play?.();
          if (playPromise && typeof playPromise.catch === 'function') {
            playPromise.catch(() => {});
          }
        };
        listenMediaPreview(video, 'loadedmetadata', () => {
          if (startSeconds > 0 && Number.isFinite(video.duration) && video.duration > startSeconds) {
            try {
              video.currentTime = startSeconds;
            } catch {}
          }
          if (autoplay) tryPlay();
        }, { once: true });
        listenMediaPreview(video, 'canplay', () => {
          if (autoplay && video.paused) tryPlay();
        });
        listenMediaPreview(video, 'error', () => {
          let errorNote = bodyEl.querySelector('.file-preview-video-error');
          if (!errorNote) {
            errorNote = document.createElement('div');
            errorNote.className = 'file-preview-note file-preview-video-error';
            bodyEl.appendChild(errorNote);
          }
          errorNote.innerHTML = 'Video preview unavailable. Use <b>Download</b> to save the file.';
        }, { once: true });
        followMediaPlayback(video);
      }
    } else {
      bodyEl.innerHTML = '<div class="file-preview-note">Video preview unavailable.</div>';
    }
    return;
  }

  const rawText = String(payload.content || '');

  if (filePreviewState.mode === 'raw') {
    bodyEl.innerHTML = `<div class="file-preview-code"><pre><code>${escHtml(rawText)}</code></pre></div>`;
    return;
  }

  if (payload.kind === 'markdown') {
    const html = renderMarkdownPreview(rawText, filePreviewState.allowHtml);
    bodyEl.innerHTML = `<article class="file-preview-markdown">${html}</article>`;
    const article = bodyEl.querySelector('.file-preview-markdown');
    // Relative images load from the file's own folder, scoped like the file.
    const { source, path: basePath } = filePreviewState;
    rewriteLocalAssetUrlsInNode(article, { preferDrive: source === 'drives' || source === 'session', rewriteAnchors: false,
      ...(source === 'upload' ? {} : { basePath, fileHref: (path) => previewRawHref(source, path, null) }) });
    assignMarkdownHeadingIds(article);
    bodyEl.querySelectorAll('pre code').forEach((block) => hljs.highlightElement(block));
    attachCodeCopyButtons(bodyEl);
    const fragment = String(filePreviewState.viewerOptions?.fragment || '');
    if (fragment) requestAnimationFrame(() => scrollMarkdownPreviewToFragment(fragment));
    return;
  }

  const languageClass = payload.language ? `language-${escHtml(payload.language)}` : '';
  bodyEl.innerHTML = `<div class="file-preview-code"><pre><code class="${languageClass}">${escHtml(rawText)}</code></pre></div>`;
  bodyEl.querySelectorAll('pre code').forEach((block) => hljs.highlightElement(block));
  attachCodeCopyButtons(bodyEl);
}

// Two files asked for in a row (a quick swipe, say) must not race: only the
// answer to the latest request is shown.
let filePreviewLoadSeq = 0;

async function openFilePreviewFromSource(source, normalized, options, fetchPayload) {
  const viewerOptions = { ...normalizeVideoPreviewOptions(options), fragment: String(options?.fragment || '') };
  if (!options?.fromViewerLink) filePreviewHistory.length = 0;
  const seq = ++filePreviewLoadSeq;
  setFilePreviewState({
    path: normalized,
    source,
    mode: 'preview',
    allowHtml: true,
    loading: true,
    error: '',
    payload: null,
    viewerOptions,
    gallery: options?.gallery || null,
  });
  showFilePreviewModal();
  renderFilePreview();

  // A step through the gallery takes the neighbour fetched ahead of time.
  const cached = options?.viaGallery ? galleryPayloadCache.get(galleryCacheKey(source, normalized)) : null;
  // The file's capability (`k`) is asked for alongside, so its media and
  // links are drawn with it.
  const capability = signFileUrls([previewRawHref(source, normalized, null)]).catch(() => null);
  const payload = await (cached || fetchPayload());
  await capability;
  if (seq !== filePreviewLoadSeq) return false;
  if (!payload || payload.error) {
    filePreviewState.loading = false;
    filePreviewState.error = payload?.error || `Failed to load ${source === 'workspace' ? '' : 'drive '}file preview`;
    renderFilePreview();
    return false;
  }
  rememberGalleryPayload(source, normalized, payload);
  filePreviewState.loading = false;
  filePreviewState.payload = payload;
  filePreviewState.path = String(payload.path || normalized);
  filePreviewState.source = source;
  filePreviewState.viewerOptions = viewerOptions;
  renderFilePreview();
  prefetchGalleryNeighbors();
  return true;
}

export async function openWorkspaceFilePreview(rawPath, options = {}) {
  const normalized = normalizeWorkspaceMentionPath(rawPath);
  if (!normalized) return;
  return openFilePreviewFromSource('workspace', normalized, options,
    () => loadWorkspaceFilePreview(normalized, currentConversationId()));
}

export async function openDriveFilePreview(rawPath, options = {}) {
  const normalized = normalizeDriveBrowserPath(rawPath);
  if (!normalized) return;
  return openFilePreviewFromSource('drives', normalized, options, () => loadDriveFilePreview(normalized));
}

/** The files of the browser's current folder, as a gallery open at `openedPath`. */
function repoFolderGallery(openedPath) {
  const node = repoBrowserState.nodeMap.get(String(repoBrowserState.currentPath || '')) || null;
  if (!node || node.type !== 'dir' || !Array.isArray(node.children)) return null;
  return galleryFromFolder(node.children, openedPath, {
    source: repoBrowserState.activeRoot === 'workspace' ? 'workspace' : 'drives',
  });
}

export async function openWorkspaceFilePreviewFromRepo(rawPath, options = {}) {
  const gallery = repoFolderGallery(rawPath);
  const openOptions = gallery ? { ...options, gallery } : options;
  if (repoBrowserState.activeRoot !== 'workspace') {
    await openDriveFilePreview(rawPath, openOptions);
    return;
  }
  await openWorkspaceFilePreview(rawPath, openOptions);
}

/** Show the file `delta` steps along the gallery; false at either end. */
export async function stepFilePreviewGallery(delta) {
  let gallery = filePreviewState.gallery;
  let index = galleryNeighborIndex(gallery, delta);
  if (index === -1 && galleryCanStep(gallery, delta)) {
    // A paged gallery: the next page is fetched and the step goes on into it.
    let page = null;
    try {
      page = await gallery.loadMore();
    } catch {
      page = null;
    }
    if (filePreviewState.gallery !== gallery) return false;
    gallery = extendGallery(gallery, page || { items: [], hasMore: false });
    filePreviewState.gallery = gallery;
    index = galleryNeighborIndex(gallery, delta);
    if (index === -1) {
      renderFilePreview();
      return false;
    }
  }
  if (index === -1) return false;
  const next = galleryAt(gallery, index);
  return openGalleryItem(next.items[index], next);
}

// What a gallery says about its open item (the media gallery: session,
// date, who sent it) and the buttons it adds ("Open in session", "Copy
// path"), built here so the viewer markup stays the same for every gallery.
function renderGalleryDetails(gallery) {
  const toolbar = document.querySelector('#file-preview-chrome-top .file-preview-toolbar');
  let caption = document.getElementById('file-preview-gallery-caption');
  if (!caption && toolbar) {
    caption = document.createElement('div');
    caption.id = 'file-preview-gallery-caption';
    caption.className = 'file-preview-meta';
    toolbar.insertAdjacentElement('afterend', caption);
  }
  document.querySelectorAll('[data-gallery-action]').forEach((button) => button.remove());
  const item = gallery?.items?.[gallery.index];
  const details = item && typeof gallery.describe === 'function' ? gallery.describe(item) : null;
  if (caption) {
    caption.textContent = details?.caption || '';
    caption.hidden = !details?.caption;
  }
  if (!toolbar || !Array.isArray(details?.actions)) return;
  const anchor = document.getElementById('file-preview-copy-btn');
  for (const action of details.actions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'file-preview-btn';
    button.textContent = action.label;
    button.dataset.galleryAction = action.id;
    button.addEventListener('click', () => {
      viewerControls.interaction();
      void action.run(item);
    });
    toolbar.insertBefore(button, anchor || null);
  }
}

// Preview payloads of the open file's neighbours, fetched ahead so a swipe
// lands on the file and not on "Fetching…"; an image's bytes are asked for
// too, under the very address the viewer will use. Entries are promises.
const galleryPayloadCache = new Map();
const GALLERY_PAYLOAD_CACHE_MAX = 12;

function galleryCacheKey(source, path) {
  return `${source}:${path}`;
}

function rememberGalleryPayload(source, path, payload) {
  const key = galleryCacheKey(source, path);
  galleryPayloadCache.delete(key);
  galleryPayloadCache.set(key, Promise.resolve(payload));
  while (galleryPayloadCache.size > GALLERY_PAYLOAD_CACHE_MAX) {
    galleryPayloadCache.delete(galleryPayloadCache.keys().next().value);
  }
}

function prefetchGalleryNeighbors() {
  const gallery = filePreviewState.gallery;
  if (!gallery) return;
  for (const item of galleryNeighbors(gallery)) {
    const source = item.source || gallery.source;
    if (source === 'upload') {
      // An attachment has no preview to fetch; its picture can be primed.
      if (!item.remote && String(item.mime || '').startsWith('image/') && item.href) {
        const image = new Image();
        image.src = item.href;
      }
      continue;
    }
    const normalized = source === 'workspace'
      ? normalizeWorkspaceMentionPath(item.path)
      : normalizeDriveBrowserPath(item.path);
    if (!normalized) continue;
    const key = galleryCacheKey(source, normalized);
    if (galleryPayloadCache.has(key)) continue;
    const request = (source === 'workspace'
      ? loadWorkspaceFilePreview(normalized, currentConversationId())
      : loadDriveFilePreview(normalized)
    ).then((payload) => {
      if (!payload || payload.error) {
        galleryPayloadCache.delete(key);
        return null;
      }
      if (payload.kind === 'image') {
        void signFileUrls([previewRawHref(source, String(payload.path || normalized), payload)]).then(([href]) => {
          const image = new Image();
          image.src = href;
        });
      }
      return payload;
    }).catch(() => {
      galleryPayloadCache.delete(key);
      return null;
    });
    rememberGalleryPayload(source, normalized, request);
  }
}

export function closeFilePreview() {
  teardownImageZoom();
  teardownMediaPreview();
  viewerTap.cancel();
  viewerControls.reset();
  const modal = document.getElementById('file-preview-modal');
  const wasVisible = modal.classList.contains('visible');
  modal.classList.remove('visible', 'controls-hidden', 'media-mode');
  modal.setAttribute('aria-hidden', 'true');
  filePreviewHistory.length = 0;
  filePreviewState.gallery = null;
  galleryPayloadCache.clear();
  viewerSwipe.cancel();
  clearViewerDragStyles();
  if (wasVisible) viewerHistory.closed();
}

function clearViewerDragStyles() {
  const bodyEl = document.getElementById('file-preview-body');
  const modal = document.getElementById('file-preview-modal');
  bodyEl.style.transform = '';
  bodyEl.style.transition = '';
  modal.style.opacity = '';
  modal.style.transition = '';
}

export function goBackFilePreview() {
  const previous = filePreviewHistory.pop();
  if (!previous) return;
  setFilePreviewState(previous);
  renderFilePreview();
  requestAnimationFrame(() => {
    const bodyEl = document.getElementById('file-preview-body');
    if (bodyEl) bodyEl.scrollTop = Number(previous.scrollTop || 0);
  });
}

async function openFilePreviewLink(anchor) {
  const target = resolveFilePreviewLink(anchor.getAttribute('href'), filePreviewState.path);
  if (target.kind === 'fragment') {
    scrollMarkdownPreviewToFragment(target.fragment);
    return;
  }
  if (target.kind !== 'file') return;

  const snapshot = snapshotFilePreviewState();
  filePreviewHistory.push(snapshot);
  renderFilePreview();
  const loaded = filePreviewState.source === 'workspace'
    ? await openWorkspaceFilePreview(target.path, { fromViewerLink: true, fragment: target.fragment })
    : await openDriveFilePreview(target.path, { fromViewerLink: true, fragment: target.fragment });
  if (loaded) return;
  filePreviewHistory.pop();
  setFilePreviewState(snapshot);
  renderFilePreview();
}

export function normalizeRepoPath(pathValue) {
  if (pathValue === '' || pathValue === null || pathValue === undefined) return '';
  if (repoBrowserState.activeRoot !== 'workspace') {
    return normalizeDriveBrowserPath(pathValue);
  }
  return normalizeWorkspaceMentionPath(pathValue);
}

export function getRepoBrowserLaunchCwdPath() {
  const currentPath = String(repoBrowserState.currentPath || '').trim();
  const activeWorkspaceRoot = currentWorkspaceRootPathForSelection();
  if (!currentPath) return activeWorkspaceRoot;
  if (repoBrowserState.activeRoot === 'workspace') {
    return joinLaunchCwdPath(activeWorkspaceRoot, currentPath);
  }
  return normalizeDriveBrowserPath(currentPath) || currentPath.replace(/\\/g, '/');
}

export function repoNodeMapFromTree(root) {
  const map = new Map();
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    const nodePath = String(node.path || '');
    map.set(nodePath, node);
    if (node.type === 'dir' && Array.isArray(node.children)) {
      for (const child of node.children) walk(child);
    }
  }
  walk(root);
  return map;
}

export function repoRawHref(pathValue) {
  if (repoBrowserState.activeRoot !== 'workspace') {
    return `${BASE}/api/drives/file?path=${encodeURIComponent(String(pathValue || ''))}`;
  }
  return `${BASE}/api/files/${String(pathValue || '').split('/').map((segment) => encodeURIComponent(segment)).join('/')}${currentWorkspaceScopeSuffix()}`;
}

export function repoIcon(node) {
  if (!node || typeof node !== 'object') return '📄';
  if (node.type === 'dir') {
    if (node.driveType === 'fixed') return '💽';
    if (node.driveType === 'removable') return '💾';
    return '📁';
  }
  const kind = String(node.previewKind || '').toLowerCase();
  if (kind === 'image') return '🖼️';
  if (kind === 'video') return '🎞️';
  if (kind === 'markdown') return '📝';
  if (kind === 'code') return '💻';
  if (kind === 'binary') return '📦';
  return '📄';
}

function updateRepoToolbarUi() {
  const workspaceRootBtn = document.getElementById('repo-root-workspace-btn');
  const drivesRootBtn = document.getElementById('repo-root-drives-btn');
  const sessionRootBtn = document.getElementById('repo-root-session-btn');
  const listBtn = document.getElementById('repo-view-list-btn');
  const gridBtn = document.getElementById('repo-view-grid-btn');
  const hiddenBtn = document.getElementById('repo-toggle-hidden-btn');
  const heavyBtn = document.getElementById('repo-toggle-heavy-btn');
  if (!workspaceRootBtn || !drivesRootBtn || !sessionRootBtn || !listBtn || !gridBtn || !hiddenBtn || !heavyBtn) {
    return;
  }
  const workspaceRoot = repoBrowserState.activeRoot === 'workspace';
  const sessionRoot = repoBrowserState.activeRoot === 'session';
  workspaceRootBtn.classList.toggle('active', workspaceRoot);
  drivesRootBtn.classList.toggle('active', repoBrowserState.activeRoot === 'drives');
  sessionRootBtn.classList.toggle('active', sessionRoot);
  drivesRootBtn.disabled = false;
  sessionRootBtn.disabled = !repoBrowserState.sessionRootPath;
  listBtn.classList.toggle('active', repoBrowserState.viewMode === 'list');
  gridBtn.classList.toggle('active', repoBrowserState.viewMode === 'grid');
  const hiddenEnabled = workspaceRoot
    ? repoBrowserState.workspaceIncludeHidden
    : repoBrowserState.drivesIncludeHidden;
  hiddenBtn.classList.toggle('active', hiddenEnabled);
  hiddenBtn.textContent = workspaceRoot
    ? `Hidden: ${hiddenEnabled ? 'On' : 'Off'}`
    : `Hidden/System: ${hiddenEnabled ? 'On' : 'Off'}`;
  heavyBtn.disabled = !workspaceRoot;
  heavyBtn.classList.toggle('active', workspaceRoot && repoBrowserState.workspaceIncludeHeavy);
  heavyBtn.textContent = workspaceRoot
    ? `Heavy: ${repoBrowserState.workspaceIncludeHeavy ? 'On' : 'Off'}`
    : 'Heavy: n/a';
  const newFolderBtn = document.getElementById('repo-new-folder-btn');
  if (newFolderBtn) newFolderBtn.disabled = !canCreateRepoFolderIn(String(repoBrowserState.currentPath || ''));
}

// ---------------------------------------------------------------------------
// Explorer edits: new folder, rename, delete.
//
// The two inline editors live in module state, not in repoBrowserState: they
// are transient, belong to one open explorer, and must not survive a root
// switch or a close. Both are rendered by the normal render functions, which
// capture the typed text and the focus before they replace the markup, so a
// background re-render (a child load landing) does not eat a half-typed name.
// ---------------------------------------------------------------------------

/** `{ parentPath, value, error, busy }` while the New-folder row is open. */
let repoNewFolderDraft = null;
/** `{ path, value, busy }` while a name is being edited in place. */
let repoRenameDraft = null;
/** `{ path, name, kind }` while the delete confirmation is open. */
let repoDeletePending = null;
/** Set while a render swaps markup, so the blur it causes is not a cancel. */
let repoInlineRenderInProgress = false;

/** Rename and delete exist in the workspace and drives roots, outside the CWD picker. */
function canEditRepoEntries() {
  return repoBrowserState.activeRoot !== 'session' && !repoBrowserCwdPickModeActive();
}

/** A folder can be created wherever a real directory is open; the Windows "Drives" list is not one. */
function canCreateRepoFolderIn(dirPath) {
  if (repoBrowserState.loading || repoBrowserState.error || !repoBrowserState.tree) return false;
  const node = repoBrowserState.nodeMap.get(String(dirPath || ''));
  if (!node || node.type !== 'dir') return false;
  if (repoBrowserState.activeRoot === 'drives' && !String(node.path || '')) return false;
  return true;
}

function clearRepoInlineEdits() {
  repoNewFolderDraft = null;
  repoRenameDraft = null;
}

export function startRepoNewFolder(parentPath = null) {
  const target = parentPath === null ? String(repoBrowserState.currentPath || '') : String(parentPath || '');
  if (!canCreateRepoFolderIn(target)) return;
  repoRenameDraft = null;
  repoNewFolderDraft = { parentPath: target, value: '', error: '', busy: false };
  renderRepoBrowser();
  focusRepoInlineInput('[data-repo-new-folder-input]');
}

export function cancelRepoNewFolder() {
  if (!repoNewFolderDraft || repoNewFolderDraft.busy) return;
  repoNewFolderDraft = null;
  renderRepoFolder();
}

export async function commitRepoNewFolder() {
  const draft = repoNewFolderDraft;
  if (!draft || draft.busy) return;
  const name = String(draft.value || '').trim();
  if (!name) {
    draft.error = 'Enter a name';
    renderRepoFolder();
    focusRepoInlineInput('[data-repo-new-folder-input]');
    return;
  }
  draft.busy = true;
  draft.error = '';
  renderRepoFolder();
  const root = repoBrowserState.activeRoot;
  try {
    const result = await createExplorerFolder({
      root,
      path: draft.parentPath,
      name,
      conversationId: currentConversationId(),
    });
    if (repoNewFolderDraft !== draft) return;
    repoNewFolderDraft = null;
    const newPath = String(result?.path || childPathOf(draft.parentPath, name));
    await reloadRepoDirectory(draft.parentPath);
    if (repoBrowserState.activeRoot === root && repoBrowserState.nodeMap.has(newPath)) {
      await setRepoCurrentPath(newPath);
    }
    showTransientRelayNotice(`Folder "${name}" created.`);
  } catch (error) {
    if (repoNewFolderDraft !== draft) return;
    draft.busy = false;
    draft.error = error?.message || 'Failed to create the folder';
    renderRepoFolder();
    focusRepoInlineInput('[data-repo-new-folder-input]');
  }
}

export function startRepoRename(pathValue) {
  const entryPath = String(pathValue || '');
  const node = repoBrowserState.nodeMap.get(entryPath);
  if (!node || !entryPath || !canEditRepoEntries()) return;
  repoNewFolderDraft = null;
  repoRenameDraft = { path: entryPath, value: String(node.name || entryNameOf(entryPath)), busy: false };
  renderRepoBrowser();
  focusRepoInlineInput('[data-repo-rename-input]', { select: true });
}

export function cancelRepoRename() {
  if (!repoRenameDraft || repoRenameDraft.busy) return;
  repoRenameDraft = null;
  renderRepoBrowser();
}

export async function commitRepoRename() {
  const draft = repoRenameDraft;
  if (!draft || draft.busy) return;
  const node = repoBrowserState.nodeMap.get(draft.path);
  const oldName = String(node?.name || entryNameOf(draft.path));
  const newName = String(draft.value || '').trim();
  if (!node || !newName || newName === oldName) {
    cancelRepoRename();
    return;
  }
  draft.busy = true;
  renderRepoBrowser();
  const root = repoBrowserState.activeRoot;
  try {
    const result = await renameExplorerEntry({
      root,
      path: draft.path,
      newName,
      conversationId: currentConversationId(),
    });
    if (repoRenameDraft !== draft) return;
    repoRenameDraft = null;
    const parent = parentPathOf(draft.path);
    const newPath = String(result?.path || childPathOf(parent, newName));
    repoBrowserState.expandedPaths = rewritePathSet(repoBrowserState.expandedPaths, draft.path, newPath);
    repoBrowserState.collapsedPaths = rewritePathSet(repoBrowserState.collapsedPaths, draft.path, newPath);
    repoBrowserState.currentPath = rewritePathPrefix(repoBrowserState.currentPath, draft.path, newPath);
    await reloadRepoDirectory(parent);
    showTransientRelayNotice(`Renamed to "${newName}".`);
  } catch (error) {
    if (repoRenameDraft !== draft) return;
    draft.busy = false;
    renderRepoBrowser();
    focusRepoInlineInput('[data-repo-rename-input]', { select: true });
    showTransientRelayNotice(error?.message || 'Failed to rename', 6000);
  }
}

function deleteConfirmationBody(pending, counts) {
  const name = escHtml(pending.name);
  const needsTypedName = counts.kind === 'dir' && (counts.files + counts.dirs) > 0;
  let lead;
  if (counts.kind !== 'dir') {
    lead = `<p>Delete the file <strong>${name}</strong>?</p>`;
  } else if (!needsTypedName) {
    lead = `<p>Delete the empty folder <strong>${name}</strong>?</p>`;
  } else {
    const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
    const amount = counts.capped
      ? 'more than 10,000 entries'
      : `${plural(counts.files, 'file')} and ${plural(counts.dirs, 'folder')}`;
    lead = `<p>Delete the folder <strong>${name}</strong> and everything in it?</p>
      <p>It contains ${amount}.</p>
      <label class="repo-delete-confirm-label">Type the folder name to confirm
        <input type="text" class="repo-delete-confirm-input" data-repo-delete-confirm-input autocomplete="off" spellcheck="false" autocapitalize="off" placeholder="${name}">
      </label>`;
  }
  return `${lead}
    <div class="summary-modal-actions">
      <button class="chat-title-action-btn danger-btn" type="button" data-repo-delete-confirm${needsTypedName ? ' disabled data-keep-disabled="1"' : ''}>🗑 Delete</button>
      <button class="chat-title-action-btn" type="button" onclick="closeSummaryModal()">Cancel</button>
    </div>`;
}

export async function openRepoDeleteConfirmation(pathValue) {
  const entryPath = String(pathValue || '');
  const node = repoBrowserState.nodeMap.get(entryPath);
  if (!node || !entryPath || !canEditRepoEntries()) return;
  const pending = { path: entryPath, name: String(node.name || entryNameOf(entryPath)), kind: node.type === 'dir' ? 'dir' : 'file', root: repoBrowserState.activeRoot };
  repoDeletePending = pending;
  openSummaryModal({
    title: 'Delete',
    subtitle: entryPath,
    kind: 'explorer-delete',
    bodyHtml: '<p class="repo-empty">Counting entries…</p>',
  });
  let counts;
  try {
    counts = await deleteExplorerEntry({ root: pending.root, path: entryPath, conversationId: currentConversationId(), dryRun: true });
  } catch (error) {
    if (repoDeletePending !== pending) return;
    repoDeletePending = null;
    closeSummaryModal();
    showTransientRelayNotice(error?.message || 'Failed to read the entry', 6000);
    return;
  }
  if (repoDeletePending !== pending) return;
  renderSummaryModalContent({
    title: 'Delete',
    subtitle: entryPath,
    kind: 'explorer-delete',
    bodyHtml: deleteConfirmationBody(pending, {
      kind: String(counts?.kind || pending.kind),
      files: Number(counts?.files || 0),
      dirs: Number(counts?.dirs || 0),
      capped: counts?.capped === true,
    }),
  });
  const input = document.querySelector('#summary-modal [data-repo-delete-confirm-input]');
  if (input) input.focus();
}

async function confirmRepoDelete() {
  const pending = repoDeletePending;
  if (!pending) return;
  const button = document.querySelector('#summary-modal [data-repo-delete-confirm]');
  if (button?.disabled) return;
  setSummaryModalLoading(true);
  try {
    await deleteExplorerEntry({ root: pending.root, path: pending.path, conversationId: currentConversationId() });
  } catch (error) {
    if (repoDeletePending !== pending) return;
    setSummaryModalLoading(false);
    showTransientRelayNotice(error?.message || 'Failed to delete', 6000);
    return;
  }
  if (repoDeletePending !== pending) return;
  repoDeletePending = null;
  closeSummaryModal();
  if (repoBrowserState.activeRoot !== pending.root) return;
  const parent = parentPathOf(pending.path);
  repoBrowserState.expandedPaths = dropPathsBelow(repoBrowserState.expandedPaths, pending.path);
  repoBrowserState.collapsedPaths = dropPathsBelow(repoBrowserState.collapsedPaths, pending.path);
  if (isSameOrBelow(repoBrowserState.currentPath, pending.path)) repoBrowserState.currentPath = parent;
  await reloadRepoDirectory(parent);
  showTransientRelayNotice(`Deleted "${pending.name}".`);
}

/**
 * Refetch one folder's children after a change in it, then re-expand what was
 * open below it. The session root itself is reloaded whole: its listing is
 * special (a missing folder lists as empty, the transcript is a sibling) and
 * the plain children route would not do.
 */
async function reloadRepoDirectory(dirPath) {
  const target = String(dirPath || '');
  const node = repoBrowserState.nodeMap.get(target);
  const sessionRootItself = repoBrowserState.activeRoot === 'session' && target === String(repoBrowserState.tree?.path || '');
  if (!node || node.type !== 'dir' || sessionRootItself) {
    refreshRepoBrowser();
    return;
  }
  const reopen = descendantsOf(repoBrowserState.expandedPaths, target);
  node.childrenLoaded = false;
  node.lazy = true;
  await ensureRepoChildrenLoaded(target);
  for (const descendant of reopen) {
    if (repoBrowserState.nodeMap.has(descendant)) await ensureRepoChildrenLoaded(descendant);
  }
  if (!repoBrowserState.nodeMap.has(String(repoBrowserState.currentPath || ''))) {
    repoBrowserState.currentPath = target;
  }
  renderRepoBrowser();
}

function focusRepoInlineInput(selector, { select = false } = {}) {
  requestAnimationFrame(() => {
    const input = document.querySelector(`#repo-browser-modal ${selector}`);
    if (!input) return;
    input.focus();
    if (select) {
      // Select the stem only: the common rename keeps the extension.
      const value = String(input.value || '');
      const dot = value.lastIndexOf('.');
      input.setSelectionRange(0, dot > 0 ? dot : value.length);
    }
  });
}

/** Before a render replaces the markup: keep the typed text and whether it had focus. */
function captureRepoInlineEdits() {
  const newFolderInput = document.querySelector('#repo-folder [data-repo-new-folder-input]');
  if (newFolderInput && repoNewFolderDraft) {
    repoNewFolderDraft.value = newFolderInput.value;
    repoNewFolderDraft.focused = document.activeElement === newFolderInput;
  }
  const renameInput = document.querySelector('#repo-browser-modal [data-repo-rename-input]');
  if (renameInput && repoRenameDraft) {
    repoRenameDraft.value = renameInput.value;
    repoRenameDraft.focused = document.activeElement === renameInput;
    repoRenameDraft.selection = [renameInput.selectionStart, renameInput.selectionEnd];
  }
}

/** After the render: put the focus back where it was. */
function restoreRepoInlineEditFocus() {
  if (repoNewFolderDraft?.focused) {
    const input = document.querySelector('#repo-folder [data-repo-new-folder-input]');
    if (input && document.activeElement !== input) input.focus();
  }
  if (repoRenameDraft?.focused) {
    const input = document.querySelector('#repo-browser-modal [data-repo-rename-input]');
    if (input && document.activeElement !== input) {
      input.focus();
      const [start, end] = repoRenameDraft.selection || [];
      if (Number.isFinite(start) && Number.isFinite(end)) input.setSelectionRange(start, end);
    }
  }
}

/** Run `swap` (which replaces markup) with the inline edits preserved across it. */
function withRepoInlineEditsPreserved(swap) {
  captureRepoInlineEdits();
  repoInlineRenderInProgress = true;
  try {
    swap();
  } finally {
    repoInlineRenderInProgress = false;
  }
  restoreRepoInlineEditFocus();
}

function renameInputHtml(draft) {
  return `<input type="text" class="repo-rename-input" data-repo-rename-input value="${escHtml(draft.value)}" autocomplete="off" spellcheck="false" autocapitalize="off" aria-label="New name"${draft.busy ? ' disabled' : ''}>`;
}

function newFolderRowHtml(draft) {
  return `<form class="repo-inline-edit" data-repo-new-folder-form>
    <span class="repo-inline-edit-icon">📁</span>
    <input type="text" data-repo-new-folder-input value="${escHtml(draft.value)}" placeholder="New folder name" autocomplete="off" spellcheck="false" autocapitalize="off" aria-label="New folder name"${draft.busy ? ' disabled' : ''}>
    <button type="submit" class="repo-browser-btn"${draft.busy ? ' disabled' : ''}>${draft.busy ? 'Creating…' : 'Create'}</button>
    <button type="button" class="repo-browser-btn" data-repo-new-folder-cancel${draft.busy ? ' disabled' : ''}>Cancel</button>
    <div class="repo-inline-edit-error" aria-live="polite">${escHtml(draft.error || '')}</div>
  </form>`;
}

function repoEntryMenuItems(entryPath, isDir) {
  const items = [];
  if (isDir && canCreateRepoFolderIn(entryPath)) {
    items.push({ id: 'new-folder', label: '📁 New folder here', onSelect: () => { void setRepoCurrentPath(entryPath).then(() => startRepoNewFolder(entryPath)); } });
  }
  // Roots are never renamed or deleted: the workspace root, `/`, the session
  // root, and a drive (`C:`), which on Windows is a top-level child of the list.
  const isRoot = !entryPath
    || entryPath === '/'
    || entryPath === String(repoBrowserState.tree?.path || '')
    || (repoBrowserState.activeRoot !== 'workspace' && !parentPathOf(entryPath));
  if (canEditRepoEntries() && !isRoot) {
    if (items.length) items.push(MENU_SEPARATOR);
    items.push({ id: 'rename', label: 'Rename', onSelect: () => startRepoRename(entryPath) });
    items.push({ id: 'delete', label: 'Delete', danger: true, onSelect: () => { void openRepoDeleteConfirmation(entryPath); } });
  }
  return items;
}

function openRepoEntryMenu(element, x, y) {
  const dirPath = element.getAttribute('data-repo-open-dir');
  const filePath = element.getAttribute('data-repo-open-file');
  const entryPath = dirPath !== null ? dirPath : filePath;
  if (entryPath === null) return false;
  const items = repoEntryMenuItems(String(entryPath), dirPath !== null);
  if (!items.length) return false;
  openContextMenu(x, y, items);
  return true;
}

export function renderRepoTreeNode(node) {
  if (!node || typeof node !== 'object') return '';
  const nodePath = String(node.path || '');
  const icon = repoIcon(node);
  if (node.type === 'dir') {
    const children = Array.isArray(node.children)
      ? node.children.filter((child) => child?.type === 'dir')
      : [];
    const currentPath = String(repoBrowserState.currentPath || '');
    const isLinuxRoot = nodePath === '/';
    const isCollapsed = repoBrowserState.collapsedPaths instanceof Set && repoBrowserState.collapsedPaths.has(nodePath);
    const isExpanded = repoBrowserState.expandedPaths instanceof Set && repoBrowserState.expandedPaths.has(nodePath);
    const isOpen = !isCollapsed && (nodePath === ''
      || isExpanded
      || currentPath === nodePath
      || (isLinuxRoot
        ? currentPath.startsWith('/')
        : (currentPath && currentPath.startsWith(`${nodePath}/`))));
    const openAttr = isOpen ? ' open' : '';
    const loading = !!node.loadingChildren;
    const lazyUnloaded = !!node.lazy && !node.childrenLoaded;
    const childrenHtml = loading
      ? ''
      : (lazyUnloaded
        ? '<div class="repo-empty">Expand to load entries…</div>'
        : children.map(renderRepoTreeNode).join(''));
    const label = repoRenameDraft && repoRenameDraft.path === nodePath && nodePath
      ? renameInputHtml(repoRenameDraft)
      : escHtml(node.name || '/');
    return `<details class="repo-tree-node" data-repo-dir-path="${escHtml(nodePath)}"${openAttr}>
      <summary class="repo-tree-summary" data-repo-open-dir="${escHtml(nodePath)}">${icon} ${label}</summary>
      <div class="repo-tree-children">${childrenHtml}</div>
    </details>`;
  }
  return '';
}

export function updateRepoTreeSelection() {
  const currentPath = String(repoBrowserState.currentPath || '');
  const summaries = document.querySelectorAll('#repo-tree .repo-tree-summary[data-repo-open-dir]');
  summaries.forEach((el) => {
    const pathValue = String(el.getAttribute('data-repo-open-dir') || '');
    el.classList.toggle('active', pathValue === currentPath);
  });
}

export function syncRepoTreeToCurrentPath(collapseOthers = false) {
  const currentPath = String(repoBrowserState.currentPath || '');
  const treeHost = document.getElementById('repo-tree');
  if (!treeHost) return;
  const ancestorPaths = new Set(repoAncestorPaths(currentPath));
  const details = treeHost.querySelectorAll('details.repo-tree-node[data-repo-dir-path]');
  details.forEach((el) => {
    const pathValue = String(el.getAttribute('data-repo-dir-path') || '');
    const isCollapsed = repoBrowserState.collapsedPaths instanceof Set && repoBrowserState.collapsedPaths.has(pathValue);
    const isExpanded = repoBrowserState.expandedPaths instanceof Set && repoBrowserState.expandedPaths.has(pathValue);
    if (!isCollapsed && (ancestorPaths.has(pathValue) || isExpanded)) {
      el.open = true;
    } else if (collapseOthers) {
      el.open = false;
    }
  });
  // Reveal the active node only when the selection actually moved (or on an
  // explicit focus): scrolling on every render yanks the pane back while the
  // user is scrolling it themselves.
  if (currentPath === lastTreeScrolledPath && !collapseOthers) return;
  lastTreeScrolledPath = currentPath;
  const activeEl = treeHost.querySelector('.repo-tree-summary.active, .repo-tree-file.active');
  if (activeEl) {
    activeEl.scrollIntoView({ block: 'nearest' });
  } else {
    const activeSummary = treeHost.querySelector(`.repo-tree-summary[data-repo-open-dir="${CSS.escape(currentPath)}"]`);
    if (activeSummary) activeSummary.scrollIntoView({ block: 'nearest' });
  }
}

export function focusRepoTree() {
  if (repoBrowserState.expandedPaths instanceof Set) {
    repoBrowserState.expandedPaths.clear();
  }
  syncRepoTreeToCurrentPath(true);
}

export function renderRepoBreadcrumb() {
  const rootLabel = repoBrowserState.rootName || 'repo';
  const pathValue = String(repoBrowserState.currentPath || '');
  const host = document.getElementById('repo-folder-breadcrumb');
  if (!host) return;
  const rootSource = repoBrowserState.activeRoot === 'workspace' ? 'workspace' : 'drives';
  const parts = pathValue ? pathValue.split('/').filter(Boolean) : [];
  const chips = [`<button class="repo-crumb" data-repo-nav-dir="">${escHtml(rootLabel)}</button>`];
  let rolling = '';
  for (const part of parts) {
    rolling = rolling ? `${rolling}/${part}` : part;
    chips.push(`<span>/</span><button class="repo-crumb" data-repo-nav-dir="${escHtml(rolling)}">${escHtml(part)}</button>`);
  }
  if (pathValue) {
    chips.push(
      `<button class="repo-crumb repo-copy-ref-btn" data-repo-copy-folder="${escHtml(pathValue)}" data-repo-copy-source="${escHtml(rootSource)}" title="Copy folder reference">Copy \`@folder\`</button>`,
    );
  }
  host.innerHTML = chips.join('');
}

export function renderRepoFolder() {
  const folderHost = document.getElementById('repo-folder');
  const statusHost = document.getElementById('repo-tree-status');
  if (!folderHost || !statusHost) return;
  if (repoBrowserState.loading && !repoBrowserState.tree) {
    folderHost.innerHTML = '<div class="repo-empty">Loading explorer tree…</div>';
    statusHost.textContent = 'Loading…';
    return;
  }
  if (repoBrowserState.error) {
    folderHost.innerHTML = `<div class="repo-empty">${escHtml(repoBrowserState.error)}</div>`;
    statusHost.textContent = 'Error';
    return;
  }
  const nodeLabel = repoBrowserState.activeRoot === 'workspace' ? 'nodes' : 'entries';
  statusHost.textContent = `${repoBrowserState.nodeCount || 0} ${nodeLabel}${repoBrowserState.truncated ? ' (truncated)' : ''}`;
  const currentPath = String(repoBrowserState.currentPath || '');
  let node = repoBrowserState.nodeMap.get(currentPath) || null;
  if (!node || node.type !== 'dir') {
    node = repoBrowserState.nodeMap.get('') || null;
  }
  if (!node || node.type !== 'dir') {
    folderHost.innerHTML = '<div class="repo-empty">No explorer tree available.</div>';
    return;
  }
  if (node.loadingChildren) {
    folderHost.innerHTML = '<div class="repo-empty">Loading folder entries…</div>';
    return;
  }
  if (node.lazy && !node.childrenLoaded) {
    // Self-heal instead of dead-ending: kick off the load for the selected
    // folder. Converges because ensureRepoChildrenLoaded sets loadingChildren
    // synchronously and always ends with childrenLoaded, even on error.
    folderHost.innerHTML = '<div class="repo-empty">Loading folder entries…</div>';
    if (!node.loadingChildren) void ensureRepoChildrenLoaded(String(node.path || ''));
    return;
  }
  const children = Array.isArray(node.children)
    ? node.children.filter((child) => child?.type !== 'dir')
    : [];
  const draftHtml = repoNewFolderDraft && repoNewFolderDraft.parentPath === String(node.path || '')
    ? newFolderRowHtml(repoNewFolderDraft)
    : '';
  if (!children.length) {
    withRepoInlineEditsPreserved(() => {
      folderHost.innerHTML = `${draftHtml}<div class="repo-empty">This folder has no files.</div>`;
    });
    return;
  }

  const isGrid = repoBrowserState.viewMode === 'grid';
  const wrapperClass = isGrid ? 'repo-folder-grid' : 'repo-folder-list';
  const rows = children.map((child) => {
    const childPath = String(child.path || '');
    const rawHref = repoRawHref(childPath);
    const icon = repoIcon(child);
    const renaming = !!repoRenameDraft && repoRenameDraft.path === childPath;
    const nameHtml = renaming ? renameInputHtml(repoRenameDraft) : escHtml(child.name || childPath);
    if (isGrid) {
      const ext = String(child.ext || '').replace('.', '');
      const isImage = String(child.previewKind || '').toLowerCase() === 'image' || REPO_IMAGE_EXTENSIONS.has(ext.toLowerCase());
      const thumb = isImage && rawHref
        ? `<img loading="lazy" src="${escHtml(rawHref)}" alt="${escHtml(child.name || '')}">`
        : `<span>${icon}</span>`;
      const fileMeta = `${String(child.previewKind || 'file')} · ${formatBytes(child.size || 0)}`;
      return `<div class="repo-card repo-card-clickable" data-repo-open-file="${escHtml(childPath)}">
        <div class="repo-card-thumb">${thumb}</div>
        <div class="repo-card-name" title="${escHtml(child.name || childPath)}">${nameHtml}</div>
        <div class="repo-entry-meta">${escHtml(fileMeta)}</div>
      </div>`;
    }

    const mainMeta = `${String(child.previewKind || 'file')} · ${formatBytes(child.size || 0)}`;
    return `<div class="repo-entry-row repo-entry-row-clickable" data-repo-open-file="${escHtml(childPath)}">
      <div class="repo-entry-main">
        <span>${icon}</span>
        <div style="min-width:0">
          <div class="repo-entry-name" title="${escHtml(child.name || childPath)}">${nameHtml}</div>
          <div class="repo-entry-meta">${escHtml(mainMeta)}</div>
        </div>
      </div>
    </div>`;
  }).join('');

  const savedScrollTop = folderHost.scrollTop;
  withRepoInlineEditsPreserved(() => {
    folderHost.innerHTML = `${draftHtml}<div class="${wrapperClass}">${rows}</div>`;
  });
  folderHost.scrollTop = savedScrollTop;
}

export function renderRepoTree() {
  const treeHost = document.getElementById('repo-tree');
  if (!treeHost) return;
  if (repoBrowserState.loading && !repoBrowserState.tree) {
    treeHost.innerHTML = '<div class="repo-empty">Loading tree…</div>';
    return;
  }
  if (repoBrowserState.error) {
    treeHost.innerHTML = `<div class="repo-empty">${escHtml(repoBrowserState.error)}</div>`;
    return;
  }
  const root = repoBrowserState.tree;
  if (!root) {
    treeHost.innerHTML = '<div class="repo-empty">Tree unavailable.</div>';
    return;
  }
  // The rebuild resets the pane's scroll to 0; put it back so re-renders
  // (child loads, refreshes) don't rubber-band a scroll in progress.
  const savedScrollTop = treeHost.scrollTop;
  withRepoInlineEditsPreserved(() => {
    treeHost.innerHTML = renderRepoTreeNode(root);
  });
  updateRepoTreeSelection();
  treeHost.scrollTop = savedScrollTop;
  syncRepoTreeToCurrentPath();
}

export function renderRepoBrowser() {
  if (repoBrowserRenderSuspended > 0) {
    repoBrowserRenderDirty = true;
    return;
  }
  const title = document.querySelector('.repo-browser-title');
  if (title) {
    title.textContent = repoBrowserState.activeRoot === 'workspace'
      ? 'Repository Browser'
      : (repoBrowserState.activeRoot === 'session' ? 'Session Browser' : 'Drives Browser');
  }
  updateRepoToolbarUi();
  renderRepoBreadcrumb();
  renderRepoTree();
  renderRepoFolder();
  updateRepoCwdPickBar();
}

export async function loadRepoBrowserTree() {
  if (repoBrowserState.loading) {
    repoBrowserReloadQueued = true;
    return;
  }
  repoBrowserReloadQueued = false;
  repoBrowserState.loading = true;
  repoBrowserState.loadingPath = '';
  repoBrowserState.error = '';
  renderRepoBrowser();

  const workspaceRoot = repoBrowserState.activeRoot === 'workspace';
  const sessionRoot = repoBrowserState.activeRoot === 'session';
  const requestedConversationId = workspaceRoot ? currentConversationId() : '';
  const payload = workspaceRoot
    ? await loadRepoTree(repoBrowserState.workspaceIncludeHidden, repoBrowserState.workspaceIncludeHeavy, requestedConversationId)
    : (sessionRoot
      ? await loadSessionRootTree(normalizeDriveBrowserPath(repoBrowserState.sessionRootPath), repoBrowserState.drivesIncludeHidden)
      : await loadDrivesRoots());
  if (workspaceRoot && requestedConversationId !== currentConversationId()) {
    repoBrowserState.loading = false;
    repoBrowserReloadQueued = true;
    flushQueuedRepoBrowserReload();
    return;
  }
  const rootNode = payload?.root || payload?.node || null;
  if (!payload || payload.error || !rootNode) {
    repoBrowserState.loading = false;
    repoBrowserState.error = payload?.error || (workspaceRoot ? 'Failed to load repository tree.' : (sessionRoot ? 'Failed to load session tree.' : 'Failed to load drives.'));
    pendingRepoBrowserRestore = null;
    renderRepoBrowser();
    flushQueuedRepoBrowserReload();
    return;
  }

  repoBrowserState.loading = false;
  repoBrowserState.rootName = String(payload.rootName || (workspaceRoot ? 'repo' : (sessionRoot ? repoBrowserState.sessionRootName || 'Session' : 'Drives')));
  repoBrowserState.tree = rootNode;
  repoBrowserState.nodeMap = repoNodeMapFromTree(rootNode);
  repoBrowserState.truncated = !!payload.truncated;
  repoBrowserState.nodeCount = Number(payload.nodeCount || repoBrowserState.nodeMap.size || 0);
  repoBrowserState.maxNodes = Number(payload.maxNodes || repoBrowserState.nodeMap.size || 0);
  if (sessionRoot) {
    repoBrowserState.currentPath = String(rootNode.path || repoBrowserState.sessionRootPath || '');
    if (rootNode && typeof rootNode === 'object') {
      rootNode.childrenLoaded = true;
      rootNode.lazy = false;
    }
  } else if (!workspaceRoot && rootNode?.path && repoBrowserState.nodeMap.has(String(rootNode.path))) {
    repoBrowserState.currentPath = String(rootNode.path);
  } else if (!repoBrowserState.nodeMap.has(repoBrowserState.currentPath)) {
    repoBrowserState.currentPath = '';
  }
  if (repoBrowserState.expandedPaths instanceof Set) {
    const selectedPath = String(repoBrowserState.currentPath || '');
    if (selectedPath) repoBrowserState.expandedPaths.add(selectedPath);
  }
  renderRepoBrowser();
  // Read the queue flag before flushing: flushQueuedRepoBrowserReload re-enters
  // this function synchronously. When another load is already queued, leave the
  // restore parked so that load performs it against the tree it actually
  // fetched — that is what makes a rapid double-toggle safe.
  const restoreNow = repoBrowserReloadQueued ? null : takePendingRepoBrowserRestore();
  flushQueuedRepoBrowserReload();
  if (restoreNow) void applyRepoBrowserRestore(restoreNow);
}

const repoChildrenLoadsInFlight = new Map();

export async function ensureRepoChildrenLoaded(pathValue) {
  if (pathValue === null || pathValue === undefined) return false;
  const normalizedPath = normalizeRepoPath(pathValue);
  const nodePath = normalizedPath || '';
  if (!nodePath && repoBrowserState.activeRoot !== 'workspace') return false;

  const node = repoBrowserState.nodeMap.get(nodePath);
  if (!node || node.type !== 'dir') return false;
  if (node.childrenLoaded) return true;
  // Concurrent callers (folder-pane self-heal racing the reopen restore walk)
  // must share one fetch: returning false here would make the restore silently
  // skip the branch and drop its descendants.
  const inFlight = repoChildrenLoadsInFlight.get(nodePath);
  if (inFlight) return inFlight;

  const load = loadRepoChildrenIntoNode(nodePath, node);
  repoChildrenLoadsInFlight.set(nodePath, load);
  try {
    return await load;
  } finally {
    repoChildrenLoadsInFlight.delete(nodePath);
  }
}

async function loadRepoChildrenIntoNode(nodePath, node) {
  node.loadingChildren = true;
  repoBrowserState.loadingPath = nodePath;
  renderRepoBrowser();
  const treeAtRequest = repoBrowserState.tree;

  // A rejection must not strand loadingChildren=true: the folder pane would
  // show "Loading…" forever and the self-heal guard would never refire. Treat
  // it exactly like an error payload (empty children, readError) below.
  let payload = null;
  try {
    payload = repoBrowserState.activeRoot === 'workspace'
      ? await loadRepoChildren(
        nodePath,
        repoBrowserState.workspaceIncludeHidden,
        repoBrowserState.workspaceIncludeHeavy,
        currentConversationId(),
      )
      : await loadDriveChildren(nodePath, repoBrowserState.drivesIncludeHidden);
  } catch {
    payload = null;
  }

  node.loadingChildren = false;
  repoBrowserState.loadingPath = '';
  // The tree can be swapped out mid-fetch by a reload; writing onto the
  // orphaned node object would silently drop the children. Attach to the node
  // that now lives at the same path, or bail if the path is gone.
  const target = repoBrowserState.tree === treeAtRequest
    ? node
    : repoBrowserState.nodeMap.get(nodePath) || null;
  if (!target || target.type !== 'dir') {
    renderRepoBrowser();
    return false;
  }
  target.loadingChildren = false;
  if (!payload || payload.error || !payload.node || !Array.isArray(payload.node.children)) {
    target.children = [];
    target.childrenLoaded = true;
    target.readError = true;
    renderRepoBrowser();
    return false;
  }

  target.children = payload.node.children;
  target.childrenLoaded = true;
  target.lazy = false;
  target.readError = !!payload.node.readError;
  repoBrowserState.nodeMap = repoNodeMapFromTree(repoBrowserState.tree);
  repoBrowserState.nodeCount = repoBrowserState.nodeMap.size;
  renderRepoBrowser();
  return true;
}

/**
 * Re-open, on the freshly fetched tree, whatever was open before a refresh.
 *
 * The chain is walked sequentially on purpose: ensureRepoChildrenLoaded rebuilds
 * nodeMap on every success, and a child directory only becomes reachable once
 * its parent's children have landed.
 */
async function applyRepoBrowserRestore({ path: keepPath = '', seq = 0 } = {}) {
  const expandedPaths = repoBrowserState.expandedPaths instanceof Set
    ? [...repoBrowserState.expandedPaths]
    : [];
  const plan = planRepoRehydration({ currentPath: keepPath, expandedPaths });
  const pathAtStart = String(repoBrowserState.currentPath || '');

  await withSuspendedRepoRender(async () => {
    for (const nodePath of plan) {
      if (seq !== repoBrowserRefreshSeq) return;
      if (!nodePath) continue;
      // A directory that vanished with the filter change is simply unknown to
      // the new nodeMap, and this returns false without touching the network.
      await ensureRepoChildrenLoaded(nodePath);
    }
  });

  if (seq !== repoBrowserRefreshSeq) return;
  if (String(repoBrowserState.currentPath || '') !== pathAtStart) {
    renderRepoBrowser();
    return;
  }
  const resolvedPath = deepestExistingAncestor(keepPath, (candidate) => {
    const node = repoBrowserState.nodeMap.get(candidate);
    return !!node && node.type === 'dir';
  });
  if (resolvedPath) await setRepoCurrentPath(resolvedPath);
  else renderRepoBrowser();
}

export async function ensureDriveChildrenLoaded(pathValue) {
  return ensureRepoChildrenLoaded(pathValue);
}

export async function ensureWorkspaceChildrenLoaded(pathValue) {
  return ensureRepoChildrenLoaded(pathValue);
}

export function setRepoBrowserRoot(root) {
  const nextRoot = String(root || '').trim().toLowerCase();
  if (nextRoot !== 'workspace' && nextRoot !== 'drives' && nextRoot !== 'session') return;
  if (nextRoot === 'session' && !repoBrowserState.sessionRootPath) return;
  if (repoBrowserState.activeRoot === nextRoot) return;
  repoBrowserState.activeRoot = nextRoot;
  // A root switch invalidates any parked restore: the saved path belongs to the
  // tree we are leaving. The Set wipes below are correct here for the same reason.
  pendingRepoBrowserRestore = null;
  clearRepoInlineEdits();
  setRepoBrowserState({
    tree: null,
    nodeMap: new Map(),
    expandedPaths: new Set(),
    collapsedPaths: new Set(),
    currentPath: '',
    truncated: false,
    nodeCount: 0,
    maxNodes: 0,
    loadingPath: '',
    error: '',
  });
  renderRepoBrowser();
  if (repoBrowserState.open) {
    void loadRepoBrowserTree();
  }
}

export function setRepoBrowserSessionInfo(sessionRootPath, sessionRootName = '') {
  const nextPath = normalizeDriveBrowserPath(sessionRootPath);
  const nextName = String(sessionRootName || '').trim() || 'Session';
  const pathChanged = repoBrowserState.sessionRootPath !== nextPath;
  repoBrowserState.sessionRootPath = nextPath;
  repoBrowserState.sessionRootName = nextName;
  const sessionRootActive = repoBrowserState.activeRoot === 'session';
  if (pathChanged && sessionRootActive) {
    pendingRepoBrowserRestore = null;
    setRepoBrowserState({
      tree: null,
      nodeMap: new Map(),
      expandedPaths: new Set(),
      collapsedPaths: new Set(),
      currentPath: '',
      truncated: false,
      nodeCount: 0,
      maxNodes: 0,
      loadingPath: '',
      error: '',
    });
  }
  if (!nextPath && sessionRootActive) {
    repoBrowserState.activeRoot = 'workspace';
    if (repoBrowserState.open) {
      void loadRepoBrowserTree();
      return;
    }
    renderRepoBrowser();
    return;
  }
  if (repoBrowserState.open) {
    if (sessionRootActive && pathChanged) {
      void loadRepoBrowserTree();
      return;
    }
    renderRepoBrowser();
    return;
  }
  if (sessionRootActive) {
    renderRepoBrowser();
  }
}

// Non-null while the browser is acting as a CWD picker for the New chat /
// Change CWD modals. Cleared on every close so a later plain open never
// resurrects the pick bar.
let repoBrowserCwdPickHandler = null;

function repoBrowserCwdPickModeActive() {
  return typeof repoBrowserCwdPickHandler === 'function';
}

/**
 * The picked path, as opposed to the launch path: `getRepoBrowserLaunchCwdPath`
 * falls back to the conversation's workspace root when nothing is selected,
 * which is right for the known-CWD list but wrong for a picker — on the drives
 * root it would offer (and enable confirming) a path from a different tree.
 * Only the workspace root treats an empty selection as a pick, because there
 * the visible tree root IS that path.
 */
function getRepoBrowserPickedCwdPath() {
  const currentPath = String(repoBrowserState.currentPath || '').trim();
  if (!currentPath && repoBrowserState.activeRoot !== 'workspace') return '';
  return String(getRepoBrowserLaunchCwdPath() || '').trim();
}

function updateRepoCwdPickBar() {
  const bar = document.getElementById('repo-cwd-pick-bar');
  if (!bar) return;
  const active = repoBrowserCwdPickModeActive();
  bar.hidden = !active;
  if (!active) return;
  const pathEl = document.getElementById('repo-cwd-pick-path');
  const confirmBtn = document.getElementById('repo-cwd-pick-confirm');
  const pickedPath = getRepoBrowserPickedCwdPath();
  if (pathEl) pathEl.textContent = pickedPath || 'Select a folder…';
  if (confirmBtn) confirmBtn.disabled = !pickedPath;
}

/**
 * Open the browser as a folder picker: the pick bar appears, the modal stacks
 * above the summary/new-chat modals, and the global (drives) tree is the
 * default root — the root tabs stay live, so workspace/session picks work too.
 */
export function openRepoBrowserForCwdPick(onPick) {
  repoBrowserCwdPickHandler = typeof onPick === 'function' ? onPick : null;
  const modal = document.getElementById('repo-browser-modal');
  modal.classList.add('cwd-pick-mode');
  if (repoBrowserState.activeRoot !== 'drives') setRepoBrowserRoot('drives');
  openRepoBrowser();
  updateRepoCwdPickBar();
}

export function confirmRepoBrowserCwdPick() {
  const handler = repoBrowserCwdPickHandler;
  if (!handler) return;
  const pickedPath = getRepoBrowserPickedCwdPath();
  if (!pickedPath) return;
  closeRepoBrowser();
  handler(pickedPath);
}

export function openRepoBrowser() {
  const modal = document.getElementById('repo-browser-modal');
  modal.classList.add('visible');
  modal.setAttribute('aria-hidden', 'false');
  repoBrowserState.open = true;
  if (repoBrowserState.activeRoot === 'workspace') {
    // Reopening refetches the lazy workspace root, which would otherwise strand
    // the surviving expansion/selection on unloaded placeholder nodes. Park a
    // restore exactly like Refresh does — but keep the previous tree on screen
    // while the refetch is in flight, so reopening never flashes a loader.
    // An already-parked restore (an in-flight Refresh wiped currentPath to '')
    // still holds the real selection; parking over it would lose the path.
    if (!pendingRepoBrowserRestore) parkRepoBrowserRestore();
    void loadRepoBrowserTree();
  } else if (!repoBrowserState.tree) {
    void loadRepoBrowserTree();
  } else {
    renderRepoBrowser();
  }
}

export function closeRepoBrowser() {
  const modal = document.getElementById('repo-browser-modal');
  modal.classList.remove('visible');
  modal.classList.remove('cwd-pick-mode');
  modal.setAttribute('aria-hidden', 'true');
  repoBrowserState.open = false;
  repoBrowserCwdPickHandler = null;
  clearRepoInlineEdits();
}

export function refreshRepoBrowser() {
  // expandedPaths / collapsedPaths deliberately survive: a refresh refetches the
  // same root, so the user's expansion is still meaningful. applyRepoBrowserRestore
  // re-walks it once the new tree arrives.
  parkRepoBrowserRestore();
  setRepoBrowserState({
    tree: null,
    nodeMap: new Map(),
    currentPath: '',
    loadingPath: '',
    error: '',
  });
  void loadRepoBrowserTree();
}

export function refreshRepoBrowserIfWorkspaceOpen() {
  if (!repoBrowserState.open || repoBrowserState.activeRoot !== 'workspace') return;
  refreshRepoBrowser();
}

export function resetWorkspaceRepoBrowserForRootChange() {
  // A CWD change repoints the workspace root, so every cached path (tree,
  // selection, expansion) belongs to a directory the browser no longer shows.
  // Dropping them is what stops the explorer from rendering the old CWD after a
  // relaunch.
  if (repoBrowserState.activeRoot !== 'workspace') return;
  pendingRepoBrowserRestore = null;
  repoBrowserState.expandedPaths = new Set();
  repoBrowserState.collapsedPaths = new Set();
  setRepoBrowserState({
    tree: null,
    nodeMap: new Map(),
    currentPath: '',
    loadingPath: '',
    error: '',
    rootName: 'repo',
  });
  if (repoBrowserState.open) {
    void loadRepoBrowserTree();
  } else {
    renderRepoBrowser();
  }
}

export function setRepoBrowserViewMode(mode) {
  const value = String(mode || '').toLowerCase();
  if (value !== 'list' && value !== 'grid') return;
  repoBrowserState.viewMode = value;
  renderRepoFolder();
  updateRepoToolbarUi();
}

export function toggleRepoBrowserHidden() {
  const nextValue = repoBrowserState.activeRoot === 'workspace'
    ? !repoBrowserState.workspaceIncludeHidden
    : !repoBrowserState.drivesIncludeHidden;
  if (repoBrowserState.activeRoot === 'workspace') {
    repoBrowserState.workspaceIncludeHidden = nextValue;
  } else {
    repoBrowserState.drivesIncludeHidden = nextValue;
  }
  writeRepoBrowserHiddenPreference(repoBrowserState.activeRoot, nextValue);
  refreshRepoBrowser();
}

export function toggleRepoBrowserHeavy() {
  if (repoBrowserState.activeRoot !== 'workspace') return;
  repoBrowserState.workspaceIncludeHeavy = !repoBrowserState.workspaceIncludeHeavy;
  writeRepoBrowserHeavyPreference(repoBrowserState.workspaceIncludeHeavy);
  refreshRepoBrowser();
}

export async function setRepoCurrentPath(pathValue) {
  const rawValue = String(pathValue || '').replace(/\\/g, '/').trim();
  const normalized = normalizeRepoPath(rawValue);
  const targetPath = repoBrowserState.nodeMap.has(rawValue)
    ? rawValue
    : (normalized || '');
  const node = repoBrowserState.nodeMap.get(targetPath);
  if (!node || node.type !== 'dir') return;
  if (repoBrowserState.expandedPaths instanceof Set) {
    for (const ancestor of repoAncestorPaths(targetPath)) {
      if (ancestor) repoBrowserState.expandedPaths.add(ancestor);
    }
  }
  if (repoBrowserState.collapsedPaths instanceof Set) {
    repoBrowserState.collapsedPaths.delete(targetPath);
  }
  repoBrowserState.currentPath = targetPath;
  await ensureRepoChildrenLoaded(targetPath);
  renderRepoBreadcrumb();
  renderRepoFolder();
  updateRepoTreeSelection();
  syncRepoTreeToCurrentPath();
  updateRepoCwdPickBar();
  // The New-folder button follows the open folder (a drive list has none).
  updateRepoToolbarUi();
}

document.addEventListener('click', (event) => {
  const anchor = eventClosest(event, 'a.workspace-file-link[data-workspace-path]');
  if (!anchor) return;
  event.preventDefault();
  void openWorkspaceFilePreview(anchor.dataset.workspacePath || '');
});

// A tap on the content shows or hides the floating controls; the recognizer
// leaves drags, pinches, double taps and the content's own buttons alone.
// While something plays, a mouse moving over the viewer brings the controls
// back as players do; over a still image a click is the only switch, or a
// nudge of the mouse would undo every click that hid them.
for (const eventName of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) {
  document.getElementById('file-preview-body').addEventListener(eventName, (event) => {
    viewerTap.handle(event);
    viewerSwipe.handle(event);
    if (eventName === 'pointermove' && event.pointerType === 'mouse' && viewerControls.playing) {
      viewerControls.interaction();
    }
  });
}
for (const id of ['file-preview-chrome-top', 'file-preview-chrome-bottom']) {
  document.getElementById(id).addEventListener('pointerdown', () => viewerControls.interaction());
}
window.addEventListener('resize', syncViewerChromeHeight);

// Moving through the gallery: the buttons below, the arrow keys, and a
// sideways swipe of a finger (a mouse drag selects text and stays a drag).
document.getElementById('file-preview-prev').addEventListener('click', () => { void stepFilePreviewGallery(-1); });
document.getElementById('file-preview-next').addEventListener('click', () => { void stepFilePreviewGallery(1); });

function isEditableTarget(target) {
  return Boolean(target?.closest?.('input, textarea, select, [contenteditable]'));
}

document.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  const modal = document.getElementById('file-preview-modal');
  if (!modal.classList.contains('visible')) return;
  if (document.getElementById('image-annotate-modal')?.classList.contains('visible')) return;
  if ((isEditableTarget(event.target) && modal.contains(event.target)) || !filePreviewState.gallery) return;
  event.preventDefault();
  void stepFilePreviewGallery(event.key === 'ArrowRight' ? 1 : -1);
});

/** Something between `target` and the viewer body scrolls sideways itself. */
function insideHorizontalScroller(target) {
  const bodyEl = document.getElementById('file-preview-body');
  for (let el = target instanceof Element ? target : null; el && el !== bodyEl; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1) {
      const overflowX = getComputedStyle(el).overflowX;
      if (overflowX === 'auto' || overflowX === 'scroll') return true;
    }
  }
  return false;
}

// A swipe down dismisses what does not scroll (a picture, a player, a card):
// the content follows the finger and the viewer fades, then goes if the
// finger went far or fast enough. Text scrolls under the finger instead and
// is closed with ×, Escape or the back gesture.
const DISMISS_FADE_PX = 480;
const DISMISS_ANIMATION_MS = 200;
let viewerDismissing = false;

function viewerDismissableBySwipe() {
  return !viewerDismissing && !TEXT_PREVIEW_KINDS.has(filePreviewState.payload?.kind) && imageZoomAtRest();
}

function dismissFilePreviewWithSlide() {
  const bodyEl = document.getElementById('file-preview-body');
  const modal = document.getElementById('file-preview-modal');
  viewerDismissing = true;
  bodyEl.style.transition = `transform ${DISMISS_ANIMATION_MS}ms ease-in`;
  modal.style.transition = `opacity ${DISMISS_ANIMATION_MS}ms ease-in`;
  bodyEl.style.transform = 'translateY(100vh)';
  modal.style.opacity = '0';
  setTimeout(() => {
    viewerDismissing = false;
    closeFilePreview();
  }, DISMISS_ANIMATION_MS);
}

const viewerSwipe = createSwipeRecognizer({
  canStart: (event) => event.pointerType !== 'mouse'
    && !viewerDismissing
    && !event.target?.closest?.('video, audio, input, textarea, select, [contenteditable]')
    && !insideHorizontalScroller(event.target),
  horizontalEnabled: () => Boolean(filePreviewState.gallery) && imageZoomAtRest(),
  verticalEnabled: viewerDismissableBySwipe,
  onStart: () => {
    const bodyEl = document.getElementById('file-preview-body');
    bodyEl.style.transition = 'none';
    document.getElementById('file-preview-modal').style.transition = 'none';
  },
  onMove: ({ axis, dx, dy }) => {
    const bodyEl = document.getElementById('file-preview-body');
    if (axis === 'y') {
      // Upwards there is nothing: the content barely gives.
      const shift = dy < 0 ? dy * 0.2 : dy;
      bodyEl.style.transform = `translateY(${shift}px)`;
      document.getElementById('file-preview-modal').style.opacity = String(Math.max(0.3, 1 - Math.max(0, dy) / DISMISS_FADE_PX));
      return;
    }
    // Past either end the content gives a little, then holds.
    // A page still to load counts as somewhere to go.
    const shift = galleryCanStep(filePreviewState.gallery, dx < 0 ? 1 : -1) ? dx : dx * 0.25;
    bodyEl.style.transform = `translateX(${shift}px)`;
  },
  onEnd: ({ axis, swipe }) => {
    if (axis === 'y' && swipe === 'down') {
      dismissFilePreviewWithSlide();
      return;
    }
    const bodyEl = document.getElementById('file-preview-body');
    const modal = document.getElementById('file-preview-modal');
    bodyEl.style.transition = 'transform 180ms ease';
    modal.style.transition = 'opacity 180ms ease';
    bodyEl.style.transform = '';
    modal.style.opacity = '';
    if (swipe === 'left') void stepFilePreviewGallery(1);
    else if (swipe === 'right') void stepFilePreviewGallery(-1);
  },
});

document.getElementById('file-preview-body').addEventListener('click', (event) => {
  const openTab = eventClosest(event, '[data-viewer-open-tab]');
  if (openTab) {
    event.preventDefault();
    openExternalNavigation(openTab.getAttribute('data-viewer-open-tab') || '', (url) => {
      window.dispatchEvent(new CustomEvent('copilot:external-link-fallback', { detail: { url } }));
    });
    return;
  }
  const anchor = eventClosest(event, '.file-preview-markdown a[href]');
  if (!anchor) return;
  const target = resolveFilePreviewLink(anchor.getAttribute('href'), filePreviewState.path);
  if (target.kind === 'external') {
    event.preventDefault();
    openExternalNavigation(anchor.href, (url) => {
      window.dispatchEvent(new CustomEvent('copilot:external-link-fallback', { detail: { url } }));
    });
    return;
  }
  event.preventDefault();
  void openFilePreviewLink(anchor);
});

document.getElementById('summary-modal').addEventListener('click', (event) => {
  if (event.target.id === 'summary-modal') window.closeSummaryModal?.();
});

document.getElementById('file-preview-title').addEventListener('click', async (event) => {
  const target = event.currentTarget;
  const token = String(target?.getAttribute('data-copy-reference') || '').trim();
  if (!token) return;
  event.preventDefault();
  const wrapped = `\`${token}\``;
  try {
    await copyTextToClipboard(wrapped);
  } catch {}
});

document.getElementById('repo-browser-modal').addEventListener('click', (event) => {
  if (event.target.id === 'repo-browser-modal') closeRepoBrowser();
});

// The inline editors. Keys inside an input never reach the <summary> (Enter
// would toggle the folder) or the document (Escape would close the explorer).
function repoInlineInputOf(event) {
  return eventClosest(event, '[data-repo-rename-input], [data-repo-new-folder-input]');
}

document.getElementById('repo-browser-modal').addEventListener('keydown', (event) => {
  const input = repoInlineInputOf(event);
  if (!input) return;
  const isRename = input.hasAttribute('data-repo-rename-input');
  if (event.key === 'Enter') {
    event.preventDefault();
    event.stopPropagation();
    if (isRename) void commitRepoRename();
    else void commitRepoNewFolder();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    if (isRename) cancelRepoRename();
    else cancelRepoNewFolder();
  } else if (event.key === ' ' && isRename) {
    // A space in a <summary> toggles it; in a name it is a space.
    event.stopPropagation();
  }
});

document.getElementById('repo-browser-modal').addEventListener('input', (event) => {
  const input = repoInlineInputOf(event);
  if (!input) return;
  if (input.hasAttribute('data-repo-rename-input') && repoRenameDraft) repoRenameDraft.value = input.value;
  if (input.hasAttribute('data-repo-new-folder-input') && repoNewFolderDraft) repoNewFolderDraft.value = input.value;
});

// Leaving an untouched rename input ends the edit; a changed name stays open
// until Enter, so a stray tap cannot lose or commit it. Renders swap the
// input out and back, and that blur is not a cancel.
document.getElementById('repo-browser-modal').addEventListener('focusout', (event) => {
  if (repoInlineRenderInProgress) return;
  const input = eventClosest(event, '[data-repo-rename-input]');
  if (!input || !repoRenameDraft || repoRenameDraft.busy) return;
  const node = repoBrowserState.nodeMap.get(repoRenameDraft.path);
  const original = String(node?.name || entryNameOf(repoRenameDraft.path));
  if (String(input.value || '').trim() === original) cancelRepoRename();
});

document.getElementById('repo-folder').addEventListener('submit', (event) => {
  if (!eventClosest(event, '[data-repo-new-folder-form]')) return;
  event.preventDefault();
  void commitRepoNewFolder();
});

// Right-click on a desktop, long press on a phone: the entry's menu.
for (const hostId of ['repo-tree', 'repo-folder']) {
  const host = document.getElementById(hostId);
  const selector = hostId === 'repo-tree' ? '[data-repo-open-dir]' : '[data-repo-open-file]';
  host.addEventListener('contextmenu', (event) => {
    if (repoInlineInputOf(event)) return;
    const element = eventClosest(event, selector);
    if (!element) return;
    if (openRepoEntryMenu(element, event.clientX, event.clientY)) event.preventDefault();
  });
  bindLongPress(host, selector, (element, x, y) => {
    if (element.querySelector('[data-repo-rename-input]')) return;
    openRepoEntryMenu(element, x, y);
  });
}

// The delete confirmation lives in the shared summary modal.
document.getElementById('summary-modal').addEventListener('click', (event) => {
  if (!eventClosest(event, '[data-repo-delete-confirm]')) return;
  event.preventDefault();
  void confirmRepoDelete();
});

document.getElementById('summary-modal').addEventListener('input', (event) => {
  const input = eventClosest(event, '[data-repo-delete-confirm-input]');
  if (!input || !repoDeletePending) return;
  const button = document.querySelector('#summary-modal [data-repo-delete-confirm]');
  if (!button) return;
  // The modal's loading toggle re-enables every button it does not see as
  // kept disabled; the name gate has to be expressed through that mark.
  const mismatch = String(input.value || '').trim() !== repoDeletePending.name;
  button.disabled = mismatch;
  if (mismatch) button.dataset.keepDisabled = '1';
  else delete button.dataset.keepDisabled;
});

document.getElementById('summary-modal').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || !eventClosest(event, '[data-repo-delete-confirm-input]')) return;
  event.preventDefault();
  void confirmRepoDelete();
});

document.getElementById('repo-tree').addEventListener('click', (event) => {
  if (repoInlineInputOf(event)) {
    // A click in the rename input must not toggle the folder it sits in.
    event.preventDefault();
    return;
  }
  const fileButton = eventClosest(event, '[data-repo-open-file]');
  if (fileButton) {
    event.preventDefault();
    // In pick mode the preview modal (z 11000) would open UNDER the raised
    // browser (z 12400) — an invisible modal that then swallows Escape. A CWD
    // picker is about folders; file clicks are inert there.
    if (!repoBrowserCwdPickModeActive()) {
      void openWorkspaceFilePreviewFromRepo(fileButton.getAttribute('data-repo-open-file') || '');
    }
    return;
  }
  const dirSummary = eventClosest(event, '[data-repo-open-dir]');
  if (dirSummary) {
    event.preventDefault();
    const dirPath = dirSummary.getAttribute('data-repo-open-dir') || '';
    const normalizedDirPath = normalizeRepoPath(dirPath);
    const targetPath = repoBrowserState.nodeMap.has(dirPath) ? dirPath : (normalizedDirPath || '');
    const node = repoBrowserState.nodeMap.get(targetPath);
    const isDir = !!node && node.type === 'dir';
    const isCurrent = String(repoBrowserState.currentPath || '') === targetPath;
    const isCollapsed = repoBrowserState.collapsedPaths instanceof Set && repoBrowserState.collapsedPaths.has(targetPath);
    // A lazy dir whose children never loaded is showing a placeholder, and the
    // click means "load it" — never "collapse it". Only a loaded current dir
    // collapse-toggles.
    const isLoadedDir = isDir && !(node.lazy && !node.childrenLoaded);
    if (isLoadedDir && isCurrent && !isCollapsed && targetPath) {
      if (repoBrowserState.expandedPaths instanceof Set) {
        repoBrowserState.expandedPaths.delete(targetPath);
      }
      repoBrowserState.collapsedPaths.add(targetPath);
      renderRepoTree();
      return;
    }
    if (repoBrowserState.expandedPaths instanceof Set && targetPath) {
      repoBrowserState.expandedPaths.add(targetPath);
    }
    if (repoBrowserState.collapsedPaths instanceof Set) {
      repoBrowserState.collapsedPaths.delete(targetPath);
    }
    void setRepoCurrentPath(dirPath);
  }
});

document.getElementById('repo-folder').addEventListener('click', (event) => {
  if (eventClosest(event, '[data-repo-new-folder-cancel]')) {
    event.preventDefault();
    cancelRepoNewFolder();
    return;
  }
  if (eventClosest(event, '[data-repo-new-folder-form]') || repoInlineInputOf(event)) return;
  const navDir = eventClosest(event, '[data-repo-nav-dir]');
  if (navDir) {
    event.preventDefault();
    void setRepoCurrentPath(navDir.getAttribute('data-repo-nav-dir') || '');
    return;
  }
  const openFile = eventClosest(event, '[data-repo-open-file]');
  if (openFile) {
    event.preventDefault();
    // Same pick-mode guard as the tree pane: no invisible preview under the picker.
    if (!repoBrowserCwdPickModeActive()) {
      void openWorkspaceFilePreviewFromRepo(openFile.getAttribute('data-repo-open-file') || '');
    }
  }
});

document.getElementById('repo-folder-breadcrumb').addEventListener('click', (event) => {
  const copyFolder = eventClosest(event, '[data-repo-copy-folder]');
  if (copyFolder) {
    event.preventDefault();
    const folderPath = copyFolder.getAttribute('data-repo-copy-folder') || '';
    const source = copyFolder.getAttribute('data-repo-copy-source') || repoBrowserState.activeRoot;
    void copyReferenceTokenToClipboard('folder', folderPath, source);
    return;
  }
  const navDir = eventClosest(event, '[data-repo-nav-dir]');
  if (!navDir) return;
  event.preventDefault();
  void setRepoCurrentPath(navDir.getAttribute('data-repo-nav-dir') || '');
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  const modal = document.getElementById('file-preview-modal');
  const repoModal = document.getElementById('repo-browser-modal');
  const summaryModal = document.getElementById('summary-modal');
  // Topmost first. The summary modal sits above the explorer (a delete
  // confirmation opened from it) except in CWD-pick mode, where the explorer
  // is raised above the new-chat/summary modal that opened it.
  const summaryOnTop = summaryModal.classList.contains('visible') && !repoBrowserCwdPickModeActive();
  if (modal.classList.contains('visible')) closeFilePreview();
  else if (summaryOnTop) window.closeSummaryModal?.();
  else if (repoModal.classList.contains('visible')) closeRepoBrowser();
  else if (summaryModal.classList.contains('visible')) window.closeSummaryModal?.();
});
