// Settings → Browser link (docs/browser-link.md): whether agents may use the
// linked browsers (off by default), a pairing code for the OAR browser
// extension with the relay URL to enter next to it, and the linked browsers
// (label, extension id, made, last seen, connected, shared tabs) with Revoke.
// An older link, not connected, whose browser name a later pairing took shows
// "replaced"; the others carry the hint to share from the copy with that id.
//
// Every route here is the person's; agents and paired relays are refused by
// the relay. The pairing code is kept only while it can still be used: it
// goes when it expires, when it is used (the list shows a new link), when a
// new one replaces it, and when Settings closes. Labels, user agents, URLs
// and titles go into the page as text only.

import { IS_SHARED_VIEW, showTransientRelayNotice } from './store.js';
import { apiFetchOrThrow, errorText } from './api-client.js';
import { SETTINGS_TAB_SHOWN_EVENT } from './settings-tabs.js';
import { fmtAgo, fmtDate, sourceFormats, t, tp } from './i18n-core.mjs';

// common.sep.*: a language sets its own list, clause and label punctuation
// ('{a}、{b}'); the English stays RC3's ', ', '; ' and ': '.
const sepList = (items) => (items.length ? items.map((item) => String(item ?? '')).reduce((a, b) => t('common.sep.list', '{a}, {b}', { a, b })) : '');

const CODE_TICK_MS = 1_000;
const COPY_RESET_MS = 2_000;

let links = [];
let linksLoaded = false;
let linksError = '';
let agentsEnabled = false;
let relayUrl = '';
// { code, expiresAt, madeAt, linkIds }: the link ids when it was made, so a
// new link tells that the code was used.
let pairing = null;
let pairingTimer = null;
const busy = new Set();
let controlsBound = false;

function el(id) {
  return document.getElementById(id);
}

function toText(value) {
  return String(value ?? '').trim();
}

// ─── Pure helpers (unit-tested) ──────────────────────────────────────────────

/** "Works once, until 14:05 (9 min left)." or '' once expired. */
export function describePairingExpiry(expiresAt, now = Date.now()) {
  const at = Date.parse(toText(expiresAt));
  if (!Number.isFinite(at) || at <= now) return '';
  const seconds = Math.ceil((at - now) / 1000);
  const until = fmtDate(at, { hour: '2-digit', minute: '2-digit' });
  const left = seconds >= 60
    ? t('general.browserLink.minutesLeft', '{minutes} min left', { minutes: sourceFormats().fmtNumber(Math.ceil(seconds / 60)) })
    : t('general.browserLink.secondsLeft', '{seconds} s left', { seconds: sourceFormats().fmtNumber(seconds) });
  return t('general.browserLink.codeExpiry', 'Works once, until {until} ({left}).', { until, left });
}

/**
 * One shared tab as a line: "example.com · Title (look, paused)". The modes
 * are the extension's own words (look, debug), as its share menu names them.
 */
export function describeSharedTab(tab) {
  const where = toText(tab?.site) || toText(tab?.url) || t('general.browserLink.aTab', 'a tab');
  const title = toText(tab?.title);
  const flags = [toText(tab?.mode) === 'debug' ? 'debug' : 'look'];
  if (tab?.paused === true) flags.push(t('general.browserLink.paused', 'paused'));
  return `${where}${title ? ` · ${title}` : ''} (${sepList(flags)})`;
}

function secondCopyHint() {
  return t('general.browserLink.secondCopyHint', 'Share from the copy with this ID. Another copy of the extension cannot reach agents.');
}

/**
 * The links a later pairing under the same browser name replaced: id → the
 * later link's createdAt. Only a link that is not connected counts: two
 * working browsers may well share a name (the extension's default is
 * "Chrome"). Read off the list itself (no stored record), so an entry stays
 * marked until it is revoked or connects again.
 */
export function replacedLinks(list) {
  const replaced = new Map();
  const byName = new Map();
  for (const link of Array.isArray(list) ? list : []) {
    const name = toText(link?.label).toLowerCase();
    const at = Date.parse(toText(link?.createdAt));
    if (!name || !Number.isFinite(at)) continue;
    // Every named link may be the newer pairing; only one not connected can be the replaced one.
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push({ link, at });
  }
  for (const group of byName.values()) {
    group.sort((a, b) => a.at - b.at);
    for (const [index, { link, at }] of group.entries()) {
      if (link.connected === true) continue;
      const newer = group.slice(index + 1).find((other) => other.at > at && other.link.id !== link.id);
      if (newer) replaced.set(link.id, newer.link.createdAt);
    }
  }
  return replaced;
}

/** A link's name, its line below, its extension id, the hint (not on a replaced link), and its tab lines. */
export function describeBrowserLink(link, now = Date.now(), { replacedAt = '' } = {}) {
  const tabs = Array.isArray(link?.tabs) ? link.tabs : [];
  const parts = [
    link?.connected === true ? t('general.browserLink.connected', 'Connected') : t('general.browserLink.notConnected', 'Not connected'),
    t('general.browserLink.linked', 'linked {when}', { when: fmtAgo(link?.createdAt, 'round', { now }) }),
  ];
  if (replacedAt) parts.push(t('general.browserLink.replaced', 'replaced {when}', { when: fmtAgo(replacedAt, 'round', { now }) }));
  parts.push(link?.lastSeenAt
    ? t('general.browserLink.lastSeen', 'last seen {when}', { when: fmtAgo(link.lastSeenAt, 'round', { now }) })
    : t('general.browserLink.neverConnected', 'never connected'));
  if (link?.connected === true) {
    parts.push(tp('general.browserLink.sharedTabs', { one: '{count} shared tab', other: '{count} shared tabs' }, { count: tabs.length }));
  }
  return {
    name: toText(link?.label) || t('general.browserLink.browser', 'Browser'),
    meta: parts.join(' · '),
    extension: toText(link?.extensionId),
    hint: replacedAt ? '' : secondCopyHint(),
    replaced: Boolean(replacedAt),
    tabs: link?.connected === true ? tabs.map(describeSharedTab) : [],
  };
}

// ─── Rendering ───────────────────────────────────────────────────────────────

function setStatus(id, state, text) {
  const line = el(id);
  if (!line) return;
  line.textContent = text || '';
  line.hidden = !text;
  if (state) line.dataset.state = state;
  else delete line.dataset.state;
}

function rowButton(label, onClick, { disabled = false, className = '' } = {}) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `summary-btn${className ? ` ${className}` : ''}`;
  button.textContent = label;
  button.disabled = disabled;
  button.addEventListener('click', (event) => {
    event.preventDefault();
    void onClick();
  });
  return button;
}

function buildLinkRow(link, now, replacedAt) {
  const { name, meta, extension, hint, replaced, tabs } = describeBrowserLink(link, now, { replacedAt });
  const row = document.createElement('div');
  row.className = 'push-device-row settings-row security-session-row browser-link-row';
  row.dataset.linkId = toText(link.id);
  if (link.connected === true) row.dataset.connected = 'true';
  if (replaced) row.dataset.replaced = 'true';

  const info = document.createElement('div');
  info.className = 'security-session-info';
  const title = document.createElement('div');
  title.className = 'security-session-name';
  title.textContent = name;
  const line = document.createElement('div');
  line.className = 'settings-help security-session-meta';
  line.textContent = meta;
  if (toText(link.userAgent)) line.title = toText(link.userAgent);
  const ext = document.createElement('div');
  ext.className = 'settings-help browser-link-extension';
  ext.textContent = t('general.browserLink.extension', 'Extension {id}', { id: extension });
  info.append(title, line, ext);
  if (hint) {
    const hintLine = document.createElement('div');
    hintLine.className = 'settings-help browser-link-hint';
    hintLine.textContent = hint;
    info.append(hintLine);
  }
  if (tabs.length) {
    const list = document.createElement('ul');
    list.className = 'settings-help browser-link-tabs';
    for (const text of tabs) {
      const item = document.createElement('li');
      item.textContent = text;
      list.append(item);
    }
    info.append(list);
  }

  const rowBusy = busy.has(`revoke:${link.id}`);
  row.append(info, rowButton(rowBusy ? t('general.browserLink.revoking', 'Revoking…') : t('common.action.revoke', 'Revoke'), () => revokeBrowserLink(link), {
    disabled: rowBusy,
    className: 'browser-link-revoke-btn',
  }));
  return row;
}

export function renderBrowserLinks(now = Date.now()) {
  const list = el('browser-link-list');
  if (list) {
    list.textContent = '';
    const replaced = replacedLinks(links);
    for (const link of links) list.append(buildLinkRow(link, now, replaced.get(link.id) || ''));
  }
  if (linksError) setStatus('browser-link-status', 'error', linksError);
  else if (!linksLoaded) setStatus('browser-link-status', '', t('general.browserLink.loading', 'Loading the linked browsers…'));
  else if (!links.length) setStatus('browser-link-status', '', t('general.browserLink.none', 'No browser is linked.'));
  else setStatus('browser-link-status', '', '');
  const toggle = el('browser-link-agents-toggle');
  if (toggle) {
    toggle.checked = agentsEnabled;
    toggle.disabled = busy.has('agents') || !linksLoaded;
  }
  const urlLine = el('browser-link-relay-url');
  if (urlLine) urlLine.textContent = relayUrl || t('general.browserLink.urlUnknown', 'unknown');
}

function stopPairingTimer() {
  if (pairingTimer) clearInterval(pairingTimer);
  pairingTimer = null;
}

/** The pairing code leaves the page (expired, used, Settings closed). */
export function clearPairingCode() {
  pairing = null;
  stopPairingTimer();
  const input = el('browser-link-code-input');
  if (input) input.value = '';
  renderPairingCode();
}

export function renderPairingCode(now = Date.now()) {
  const button = el('browser-link-code-btn');
  if (button) {
    button.disabled = busy.has('code');
    button.textContent = pairing
      ? t('general.browserLink.newCode', 'Make a new pairing code')
      : t('general.browserLink.makeCode', 'Make a pairing code');
  }
  const box = el('browser-link-code');
  const input = el('browser-link-code-input');
  const expiry = el('browser-link-expiry');
  const text = pairing ? describePairingExpiry(pairing.expiresAt, now) : '';
  if (!pairing || !text) {
    if (pairing) {
      pairing = null;
      stopPairingTimer();
    }
    if (box) box.hidden = true;
    if (input) input.value = '';
    if (expiry) expiry.textContent = '';
    return;
  }
  if (box) box.hidden = false;
  if (input && input.value !== pairing.code) input.value = pairing.code;
  if (expiry) expiry.textContent = text;
}

// ─── Actions ─────────────────────────────────────────────────────────────────

async function loadBrowserLinks() {
  try {
    const payload = await apiFetchOrThrow('/api/browser-link');
    if (!payload) return;
    const before = new Set(links.map((link) => link.id));
    links = Array.isArray(payload.links) ? payload.links.filter((link) => link && toText(link.id)) : [];
    agentsEnabled = payload.agentsEnabled === true;
    relayUrl = toText(payload.relayUrl);
    linksLoaded = true;
    linksError = '';
    // A link made after the code: the code is used up.
    if (pairing && links.some((link) => !pairing.linkIds.has(link.id) && !before.has(link.id))) {
      clearPairingCode();
      showTransientRelayNotice(t('general.browserLink.codeUsed', 'A browser was linked with the pairing code. Make a new code to link another.'));
    }
  } catch (error) {
    linksError = t('general.browserLink.loadFailed', 'Could not load the linked browsers: {error}', {
      error: errorText(error) || t('common.error.unknown', 'unknown error'),
    });
  }
}

export async function makePairingCode() {
  if (busy.has('code')) return null;
  busy.add('code');
  renderPairingCode();
  try {
    const payload = await apiFetchOrThrow('/api/browser-link/codes', { method: 'POST', body: '{}' });
    const code = toText(payload?.code);
    if (!code) throw new Error(t('general.browserLink.noCode', 'The relay sent no code.'));
    if (toText(payload?.relayUrl)) relayUrl = toText(payload.relayUrl);
    pairing = { code, expiresAt: payload.expiresAt, madeAt: Date.now(), linkIds: new Set(links.map((link) => link.id)) };
    stopPairingTimer();
    pairingTimer = setInterval(() => renderPairingCode(), CODE_TICK_MS);
    pairingTimer?.unref?.();
    return pairing;
  } catch (error) {
    showTransientRelayNotice(errorText(error) || t('general.browserLink.codeFailed', 'The pairing code could not be made.'));
    return null;
  } finally {
    busy.delete('code');
    renderPairingCode();
    renderBrowserLinks();
  }
}

export async function revokeBrowserLink(link) {
  const id = toText(link?.id);
  const key = `revoke:${id}`;
  if (!id || busy.has(key)) return false;
  busy.add(key);
  renderBrowserLinks();
  try {
    await apiFetchOrThrow(`/api/browser-link/${encodeURIComponent(id)}`, { method: 'DELETE' });
    links = links.filter((row) => row.id !== id);
    showTransientRelayNotice(toText(link.label)
      ? t('general.browserLink.revokedNamed', '{name} is no longer linked.', { name: toText(link.label) })
      : t('general.browserLink.revoked', 'The browser is no longer linked.'));
    return true;
  } catch (error) {
    showTransientRelayNotice(errorText(error) || t('general.browserLink.revokeFailed', 'The browser link could not be revoked.'));
    return false;
  } finally {
    busy.delete(key);
    renderBrowserLinks();
  }
}

export async function setBrowserLinkAgents(enabled) {
  if (busy.has('agents')) return null;
  busy.add('agents');
  renderBrowserLinks();
  try {
    const payload = await apiFetchOrThrow('/api/settings/browser-link', { method: 'POST', body: JSON.stringify({ enabled: enabled === true }) });
    agentsEnabled = payload?.enabled === true;
    setStatus('browser-link-agents-status', '', '');
    return agentsEnabled;
  } catch (error) {
    setStatus('browser-link-agents-status', 'error', errorText(error) || t('common.error.settingNotSaved', 'The setting could not be saved.'));
    return null;
  } finally {
    busy.delete('agents');
    renderBrowserLinks();
  }
}

async function copyCode(button) {
  const input = el('browser-link-code-input');
  const value = toText(input?.value);
  let copied = false;
  try {
    if (value && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value);
      copied = true;
    }
  } catch {}
  if (!copied) {
    try { input?.focus(); input?.select(); } catch {}
  }
  if (button) {
    button.textContent = copied
      ? `✓ ${t('common.status.copied', 'Copied')}`
      : t('general.browserLink.selectAndCopy', 'Select and copy');
    clearTimeout(button.__browserLinkCopyTimer);
    button.__browserLinkCopyTimer = setTimeout(() => { button.textContent = t('common.action.copy', 'Copy'); }, COPY_RESET_MS);
  }
}

// ─── The section ─────────────────────────────────────────────────────────────

function bindControls() {
  if (controlsBound) return;
  const button = el('browser-link-code-btn');
  if (!button) return;
  controlsBound = true;
  button.addEventListener('click', () => { void makePairingCode(); });
  const copy = el('browser-link-copy-btn');
  copy?.addEventListener('click', () => { void copyCode(copy); });
  const toggle = el('browser-link-agents-toggle');
  toggle?.addEventListener('change', () => { void setBrowserLinkAgents(toggle.checked); });
}

export function renderBrowserLinkSection() {
  bindControls();
  renderBrowserLinks();
  renderPairingCode();
}

/** Called when Settings opens and when the Browser link tab comes into view. */
export async function refreshBrowserLinkSection() {
  if (IS_SHARED_VIEW) return;
  renderBrowserLinkSection();
  await loadBrowserLinks();
  renderBrowserLinkSection();
}

/** Test seam: the module's state as a fresh page has it. */
export function resetBrowserLinkSettingsForTest() {
  links = [];
  linksLoaded = false;
  linksError = '';
  agentsEnabled = false;
  relayUrl = '';
  pairing = null;
  stopPairingTimer();
  busy.clear();
  controlsBound = false;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(SETTINGS_TAB_SHOWN_EVENT, (event) => {
    if (event?.detail?.tab === 'browser-link') void refreshBrowserLinkSection();
  });
}
