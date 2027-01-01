// Settings → Sharing: every conversation with a public link, its access log,
// and the actions on a link (copy, renew, stop). The ︙ menu's "Stop sharing"
// uses the same confirmation. The list lives in share-state.js; the socket's
// share events keep it current while the modal is open.

import { openSummaryModal, closeSummaryModal, showTransientRelayNotice } from './store.js';
import {
  countStoredViewerIps,
  createConversationShareLink,
  forgetStoredViewerIps,
  loadConversationShareOpens,
  loadSharePathPrivacySetting,
  renewConversationShareLink,
  stopSharingConversation,
  updateSharePathPrivacySetting,
  updateShareSettings,
} from './api-client.js';
import { copyTextToClipboard } from './router.js';
import {
  applyShareSettings,
  forgetShare,
  getShareSettings,
  getShares,
  refreshShares,
  sharesLoaded,
  subscribeShares,
} from './share-state.js';
import { describeShare, describeShareOpen } from './share-format.mjs';
import { escapeHtml, t, tHtml, tp } from './i18n-core.mjs';

// conversation id -> { loading, error, opens, total, limit }
const expandedLogs = new Map();
const actionsInFlight = new Set();
let storeIpToggleBound = false;
let pathPrivacyBound = false;
// The mode on screen is the one last read or saved.
let savedPathPrivacyMode = '';

function settingsModalOpen() {
  return !!document.getElementById('settings-modal')?.classList.contains('visible');
}

function setStatus(text) {
  const status = document.getElementById('settings-shares-status');
  if (status) status.textContent = String(text || '');
}

function actionButton(label, className, onClick, { disabled = false } = {}) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = label;
  button.disabled = disabled;
  button.addEventListener('click', (event) => {
    event.preventDefault();
    onClick(button);
  });
  return button;
}

function buildOpensList(conversationId) {
  const state = expandedLogs.get(conversationId);
  const container = document.createElement('div');
  container.className = 'share-opens';
  container.dataset.conversationId = conversationId;
  if (!state || (state.loading && !state.opens)) {
    container.textContent = t('security.shares.logLoading', 'Loading the access log…');
    return container;
  }
  if (state.error) {
    container.textContent = t('security.shares.logFailed', 'Could not load the access log: {error}', { error: state.error });
    return container;
  }
  const opens = state.opens || [];
  if (!opens.length) {
    container.textContent = t('security.shares.logEmpty', 'Nobody has opened this link yet.');
    return container;
  }
  for (const open of opens) {
    const row = document.createElement('div');
    row.className = 'share-open';
    const meta = document.createElement('div');
    meta.className = 'share-open-meta';
    meta.textContent = describeShareOpen(open);
    row.appendChild(meta);
    // A viewer's user agent is whatever their client sent: text only.
    const agent = document.createElement('div');
    agent.className = 'share-open-agent';
    agent.textContent = open.userAgent || t('security.shares.noUserAgent', 'no user agent');
    row.appendChild(agent);
    container.appendChild(row);
  }
  if (Number(state.total) > opens.length) {
    const more = document.createElement('div');
    more.className = 'settings-help';
    more.textContent = tp('security.shares.logNewest', {
      other: 'The newest {shown} of {count} opens.',
    }, { shown: opens.length, count: Number(state.total) });
    container.appendChild(more);
  }
  return container;
}

function buildShareRow(share) {
  const id = share.conversationId;
  const busy = actionsInFlight.has(id);
  const row = document.createElement('div');
  row.className = 'share-row';
  row.dataset.conversationId = id;

  const head = document.createElement('div');
  head.className = 'share-row-head';
  row.appendChild(head);

  const main = document.createElement('div');
  main.className = 'share-row-main';
  head.appendChild(main);

  const title = document.createElement('button');
  title.type = 'button';
  title.className = 'share-row-title';
  title.textContent = share.title || t('security.shares.untitled', 'Untitled conversation');
  title.title = t('security.shares.open', 'Open this conversation');
  title.addEventListener('click', (event) => {
    event.preventDefault();
    window.closeSettingsModal?.();
    void window.openConversation?.(id, { restoreScroll: true });
  });
  main.appendChild(title);

  const detail = document.createElement('span');
  detail.className = 'preview-detail share-row-detail';
  detail.textContent = describeShare(share);
  main.appendChild(detail);

  const actions = document.createElement('div');
  actions.className = 'share-row-actions';
  head.appendChild(actions);
  actions.appendChild(actionButton(t('common.action.copyLink', 'Copy link'), 'share-copy', (button) => {
    void copyShareLink(share.shareUrl, button);
  }));
  actions.appendChild(actionButton(t('security.shares.renewLink', 'Renew link'), 'share-renew', () => {
    openRenewShareConfirmation(id, share.title);
  }, { disabled: busy }));
  actions.appendChild(actionButton(t('security.shares.stop', 'Stop sharing'), 'share-stop', () => {
    openStopSharingConfirmation(id, share.title);
  }, { disabled: busy }));
  const expanded = expandedLogs.has(id);
  const toggleLabel = expanded ? t('security.shares.hideLog', 'Hide access log') : t('security.shares.showLog', 'Access log');
  const toggle = actionButton(toggleLabel, 'share-log-toggle', () => {
    toggleAccessLog(id);
  });
  toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  actions.appendChild(toggle);

  if (expanded) row.appendChild(buildOpensList(id));
  return row;
}

export function renderSharedConversationsSection() {
  const list = document.getElementById('settings-shares-list');
  const empty = document.getElementById('settings-shares-empty');
  if (!list) return;
  const shares = getShares();
  // Logs of shares that are gone are dropped with them.
  for (const id of expandedLogs.keys()) {
    if (!shares.some((share) => share.conversationId === id)) expandedLogs.delete(id);
  }
  list.replaceChildren(...shares.map(buildShareRow));
  if (empty) {
    empty.hidden = shares.length > 0;
    empty.textContent = sharesLoaded()
      ? t('security.shares.none', 'No conversation is shared right now.')
      : t('security.shares.loading', 'Loading shared conversations…');
  }
  const toggle = document.getElementById('settings-shares-store-ip');
  if (toggle) toggle.checked = getShareSettings().storeViewerIp;
}

async function loadAccessLog(conversationId) {
  const previous = expandedLogs.get(conversationId) || {};
  expandedLogs.set(conversationId, { ...previous, loading: true, error: '' });
  try {
    const payload = await loadConversationShareOpens(conversationId);
    if (!expandedLogs.has(conversationId)) return;
    expandedLogs.set(conversationId, {
      loading: false,
      error: '',
      opens: Array.isArray(payload?.opens) ? payload.opens : [],
      total: Number(payload?.total || 0),
      limit: Number(payload?.limit || 0),
    });
  } catch (error) {
    if (!expandedLogs.has(conversationId)) return;
    expandedLogs.set(conversationId, { ...previous, loading: false, error: error?.message || t('common.error.unknown', 'unknown error') });
  }
  renderSharedConversationsSection();
}

function toggleAccessLog(conversationId) {
  if (expandedLogs.has(conversationId)) {
    expandedLogs.delete(conversationId);
    renderSharedConversationsSection();
    return;
  }
  expandedLogs.set(conversationId, { loading: true });
  renderSharedConversationsSection();
  void loadAccessLog(conversationId);
}

async function copyShareLink(url, button) {
  const link = String(url || '').trim();
  if (!link) return;
  try {
    const copied = await copyTextToClipboard(link);
    if (!copied) throw new Error('not copied'); // i18n-ignore: caught below, never shown
    const previous = button.textContent;
    button.textContent = t('common.status.copied', 'Copied');
    setTimeout(() => { button.textContent = previous; }, 1500);
  } catch {
    showTransientRelayNotice(link, 8000);
  }
}

function bindStoreIpToggle() {
  if (storeIpToggleBound) return;
  const toggle = document.getElementById('settings-shares-store-ip');
  if (!toggle) return;
  storeIpToggleBound = true;
  toggle.addEventListener('change', async () => {
    const wanted = toggle.checked;
    toggle.disabled = true;
    setStatus(t('common.status.saving', 'Saving…'));
    try {
      const result = await updateShareSettings({ storeViewerIp: wanted });
      if (result) applyShareSettings(result);
      setStatus(wanted
        ? t('security.shares.storeIpOn', 'New log entries keep the viewer\'s IP address.')
        : t('security.shares.storeIpOff', 'New log entries keep no IP address.'));
      if (!wanted) void offerToForgetStoredViewerIps();
    } catch (error) {
      toggle.checked = !wanted;
      setStatus(t('security.notSaved', 'Not saved: {error}', { error: error?.message || t('common.error.unknown', 'unknown error') }));
    } finally {
      toggle.disabled = false;
    }
  });
}

// "Paths and file names": what every shared link shows of the relay's paths
// (shared/share-path-privacy.mjs). The relay filters on its side; this only
// reads and writes the mode.
function pathPrivacyRadios() {
  return [...document.querySelectorAll('input[name="settings-shares-path-privacy"]')];
}

function setPathPrivacyStatus(text) {
  const status = document.getElementById('settings-shares-path-privacy-status');
  if (status) status.textContent = String(text || '');
}

function showPathPrivacyMode(mode) {
  for (const radio of pathPrivacyRadios()) radio.checked = radio.value === mode;
}

function bindPathPrivacy() {
  if (pathPrivacyBound) return;
  const radios = pathPrivacyRadios();
  if (!radios.length) return;
  pathPrivacyBound = true;
  for (const radio of radios) {
    radio.addEventListener('change', async () => {
      if (!radio.checked) return;
      const wanted = radio.value;
      const previous = savedPathPrivacyMode;
      for (const entry of radios) entry.disabled = true;
      setPathPrivacyStatus(t('common.status.saving', 'Saving…'));
      try {
        const result = await updateSharePathPrivacySetting(wanted);
        savedPathPrivacyMode = String(result?.mode || wanted);
        showPathPrivacyMode(savedPathPrivacyMode);
        setPathPrivacyStatus(t('security.shares.pathPrivacySaved', 'Saved. Shared links show it from their next refresh.'));
      } catch (error) {
        showPathPrivacyMode(previous);
        setPathPrivacyStatus(t('security.notSaved', 'Not saved: {error}', { error: error?.message || t('common.error.unknown', 'unknown error') }));
      } finally {
        for (const entry of radios) entry.disabled = false;
      }
    });
  }
}

async function refreshPathPrivacy() {
  bindPathPrivacy();
  try {
    const result = await loadSharePathPrivacySetting();
    const mode = String(result?.mode || '');
    if (!mode) return;
    savedPathPrivacyMode = mode;
    showPathPrivacyMode(mode);
  } catch (error) {
    setPathPrivacyStatus(t('security.shares.pathPrivacyReadFailed', 'Could not read the setting: {error}', { error: error?.message || t('common.error.unknown', 'unknown error') }));
  }
}

// IP storage just went off: the addresses logged before can go too. Asked
// only when there are any; No leaves them.
async function offerToForgetStoredViewerIps() {
  let count = 0;
  try {
    count = Number((await countStoredViewerIps())?.count || 0);
  } catch {
    return;
  }
  if (!(count > 0)) return;
  openSummaryModal({
    title: t('security.shares.forgetIpsTitle', 'Stored IP addresses'),
    kind: 'share-forget-ips',
    bodyHtml: confirmationBody({
      question: escapeHtml(tp('security.shares.forgetIpsQuestion', {
        one: 'Also remove the {count} IP address already stored?',
        other: 'Also remove the {count} IP addresses already stored?',
      }, { count })),
      detail: escapeHtml(t('security.shares.forgetIpsDetail', 'They go from every access log entry and from the status log of shared reads. The entries stay, and viewers are still counted apart.')),
      confirmLabel: escapeHtml(t('security.shares.forgetIpsConfirm', 'Remove them')),
      cancelLabel: escapeHtml(t('security.shares.forgetIpsKeep', 'Keep them')),
      confirmId: 'share-forget-ips-confirm',
      danger: true,
    }),
  });
  bindConfirmation('share-forget-ips-confirm', async () => {
    try {
      await forgetStoredViewerIps();
      setStatus(t('security.shares.ipsRemoved', 'New log entries keep no IP address, and the stored ones are removed.'));
    } catch (error) {
      setStatus(t('security.shares.ipsRemoveFailed', 'The stored addresses were not removed: {error}', { error: error?.message || t('common.error.unknown', 'unknown error') }));
    }
    reloadExpandedAccessLogs();
  });
}

function reloadExpandedAccessLogs() {
  for (const id of expandedLogs.keys()) void loadAccessLog(id);
}

/** The stored addresses were removed (here or on another device). */
export function handleViewerIpsForgotten() {
  if (settingsModalOpen()) reloadExpandedAccessLogs();
}

/** Settings opened: read the list again (the socket may have missed events). */
export async function refreshSharedConversationsSection() {
  bindStoreIpToggle();
  setPathPrivacyStatus('');
  void refreshPathPrivacy();
  setStatus('');
  renderSharedConversationsSection();
  try {
    await refreshShares();
  } catch (error) {
    const empty = document.getElementById('settings-shares-empty');
    if (empty && !getShares().length) {
      empty.hidden = false;
      empty.textContent = t('security.shares.loadFailed', 'Could not load the shared conversations: {error}', { error: error?.message || t('common.error.unknown', 'unknown error') });
    }
    return;
  }
  for (const id of expandedLogs.keys()) void loadAccessLog(id);
}

/** A share was opened somewhere: new counts, and the open log if shown. */
export function handleShareOpened(conversationId) {
  void refreshShares().catch(() => {});
  const id = String(conversationId || '').trim();
  if (id && expandedLogs.has(id) && settingsModalOpen()) void loadAccessLog(id);
}

function confirmationBody({ question, detail, confirmLabel, confirmId, danger, cancelLabel = escapeHtml(t('common.action.cancel', 'Cancel')) }) {
  return `
      <p>${question}</p>
      <p>${detail}</p>
      <div class="summary-modal-actions">
        <button id="${confirmId}" class="chat-title-action-btn${danger ? ' danger-btn' : ''}" type="button">${confirmLabel}</button>
        <button class="chat-title-action-btn" type="button" data-share-confirm-cancel>${cancelLabel}</button>
      </div>
    `;
}

function bindConfirmation(confirmId, run) {
  const body = document.getElementById('summary-modal-body');
  const confirm = document.getElementById(confirmId);
  body?.querySelector('[data-share-confirm-cancel]')?.addEventListener('click', () => closeSummaryModal());
  confirm?.addEventListener('click', async () => {
    if (confirm.disabled) return;
    confirm.disabled = true;
    try {
      await run();
    } finally {
      closeSummaryModal();
    }
  });
}

async function runShareAction(conversationId, action) {
  if (actionsInFlight.has(conversationId)) return;
  actionsInFlight.add(conversationId);
  renderSharedConversationsSection();
  try {
    await action();
  } finally {
    actionsInFlight.delete(conversationId);
    renderSharedConversationsSection();
  }
}

export function openStopSharingConfirmation(conversationId, title = '') {
  const id = String(conversationId || '').trim();
  if (!id) return;
  const name = String(title || '').trim() || t('security.shares.thisConversation', 'this conversation');
  openSummaryModal({
    title: t('security.shares.stop', 'Stop sharing'),
    kind: 'share-stop',
    bodyHtml: confirmationBody({
      question: tHtml('security.shares.stopQuestion', 'Stop sharing <b>{name}</b>?', { name }),
      detail: escapeHtml(t('security.shares.stopDetail', 'The link stops working at once, also for anyone reading it right now, and its access log is deleted.')),
      confirmLabel: `⛔ ${escapeHtml(t('security.shares.stop', 'Stop sharing'))}`,
      confirmId: 'share-stop-confirm',
      danger: true,
    }),
  });
  bindConfirmation('share-stop-confirm', () => runShareAction(id, async () => {
    try {
      await stopSharingConversation(id);
      forgetShare(id);
      expandedLogs.delete(id);
      showTransientRelayNotice(t('security.shares.stopped', 'Sharing stopped. The link no longer works.'));
    } catch (error) {
      showTransientRelayNotice(t('security.shares.stopFailed', 'Could not stop sharing: {error}', { error: error?.message || t('common.error.unknown', 'unknown error') }));
    }
    await refreshShares().catch(() => {});
  }));
}

export function openRenewShareConfirmation(conversationId, title = '') {
  const id = String(conversationId || '').trim();
  if (!id) return;
  const name = String(title || '').trim() || t('security.shares.thisConversation', 'this conversation');
  openSummaryModal({
    title: t('security.shares.renewLink', 'Renew link'),
    kind: 'share-renew',
    bodyHtml: confirmationBody({
      question: tHtml('security.shares.renewQuestion', 'Give <b>{name}</b> a new link?', { name }),
      detail: escapeHtml(t('security.shares.renewDetail', 'The current link stops working at once. The access log carries over to the new link.')),
      confirmLabel: `🔁 ${escapeHtml(t('security.shares.renewLink', 'Renew link'))}`,
      confirmId: 'share-renew-confirm',
      danger: false,
    }),
  });
  bindConfirmation('share-renew-confirm', () => runShareAction(id, async () => {
    try {
      const result = await renewConversationShareLink(id);
      const url = String(result?.shareUrl || '').trim();
      let copied = false;
      try { copied = url ? await copyTextToClipboard(url) : false; } catch {}
      showTransientRelayNotice(copied
        ? t('security.shares.renewedCopied', 'New link copied to clipboard. The old link no longer works.')
        : t('security.shares.renewedLink', 'New link: {url}', { url }), copied ? 4000 : 10000);
    } catch (error) {
      showTransientRelayNotice(t('security.shares.renewFailed', 'Could not renew the link: {error}', { error: error?.message || t('common.error.unknown', 'unknown error') }));
    }
    await refreshShares().catch(() => {});
  }));
}

/** ︙ → Share conversation: the link, made if there is none, to the clipboard. */
export async function shareConversationFromMenu(conversationId) {
  const result = await createConversationShareLink(conversationId);
  const shareUrl = String(result?.shareUrl || '').trim();
  if (!shareUrl) {
    showTransientRelayNotice(result?.error || t('security.shares.createFailed', 'Could not create share link.'));
    return;
  }
  const copied = await copyTextToClipboard(shareUrl).catch(() => false);
  showTransientRelayNotice(copied ? t('security.shares.linkCopied', 'Share link copied to clipboard.') : shareUrl);
  void refreshShares().catch(() => {});
}

subscribeShares(() => {
  if (!settingsModalOpen()) return;
  renderSharedConversationsSection();
});
