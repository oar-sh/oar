// Settings → Relays: this relay's identity for its peers (name, public
// address, the inbound switch), the list of paired remote relays, and the form
// that adds one (docs/plans/2026-09-27-remote-relays.md §8). Rows are dynamic, so their listeners are attached during render;
// the static controls use inline handlers that bootstrap.js exposes on window.

import { BASE, showTransientRelayNotice } from './store.js';
import {
  addRemoteRelay,
  checkRemoteRelay,
  confirmRemoteRelayIdentity,
  errorText,
  loadRemoteRelaySettings,
  removeRemoteRelay,
  renewRemoteRelayKey,
  repairRemoteRelay,
  revokeRemoteRelayKey,
  updateRemoteRelay,
  updateRemoteRelaySettings,
} from './api-client.js';
import {
  getRemoteRelaysSnapshot,
  refreshRemoteRelays,
  remoteRelayStatus,
  removeRemoteRelayFromSnapshot,
  subscribeRemoteRelays,
  upsertRemoteRelay,
} from './remote-relays-store.mjs';
import { REMOTE_RELAY_PERMISSIONS, normalizeRemoteRelayPermission } from './remote-relay-shared.mjs';
import { currentPwaAppName, isPwaAppNameSaveInFlight, syncPwaAppNameInput } from './pwa-install.js';
import { SETTINGS_TAB_SHOWN_EVENT } from './settings-tabs.js';
import { relayPageUrl, relaySettingsUrl, sameHostOtherPort } from './remote-relay-links.mjs';
import { t, tp } from './i18n-core.mjs';

// Getters: each read gives the text in the page's locale.
export const REMOTE_RELAY_PERMISSION_LABELS = Object.freeze({
  get read() { return t('relays.permission.read', 'Read only'); },
  get prompt() { return t('relays.permission.prompt', 'Read and prompt'); },
  get full() { return t('relays.permission.full', 'Full'); },
});

const STATUS_LABELS = Object.freeze({
  get online() { return t('common.status.online', 'Online'); },
  get offline() { return t('common.status.offline', 'Offline'); },
  get unauthorized() { return t('relays.status.unauthorized', 'Token not accepted'); },
  get error() { return t('common.status.error', 'Error'); },
  get unknown() { return t('relays.status.unknown', 'Not checked yet'); },
});

/** Sentences joined by a space, the empty ones left out. */
function sentences(...parts) {
  return parts.map((part) => String(part || '').trim()).filter(Boolean).join(' ');
}

// Fired by pwa-install.js when the relay name (the PWA app name) changes.
export const RELAY_NAME_CHANGED_EVENT = 'oar:relay-name-changed';

let relaySettings = { publicUrl: '', inboundEnabled: true, loaded: false };
let publicUrlSaveInFlight = false;
// What the user entered while it is being saved, or after the relay refused
// it: shown instead of the stored value so a refused address can be fixed.
let publicUrlPending = null;
let inboundSaveInFlight = false;
let addInFlight = false;
let listLoadFailed = false;
// Per-row action in flight ('check' | 'remove' | 'permission' | 'browser' | 'repair' |
// 'renew'), kept across re-renders a socket update can trigger in the middle
// of one.
const rowBusy = new Map();
// The last Re-pair outcome per row: `{ state, text }`.
const rowNotes = new Map();
let listRenderDeferred = false;
let listFocusBound = false;
// The relay's name as the last snapshot had it: a change made elsewhere is
// read into the Relay name field.
let lastSelfName = null;

function el(id) {
  return document.getElementById(id);
}

// ─── Pure helpers (unit-tested) ──────────────────────────────────────────────

/** "just now", "5 min ago", "3 h ago", "2 d ago"; "never" without a time. */
export function formatRelativeTime(value, now = Date.now()) {
  if (!value) return t('relays.time.never', 'never');
  const at = Date.parse(String(value));
  if (!Number.isFinite(at)) return t('relays.time.unknown', 'unknown');
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return t('common.time.justNow', 'just now');
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return tp('relays.ago.minutes', { other: '{count} min ago' }, { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return tp('relays.ago.hours', { other: '{count} h ago' }, { count: hours });
  return tp('relays.ago.days', { other: '{count} d ago' }, { count: Math.round(hours / 24) });
}

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host.endsWith('.localhost');
}

/**
 * How this relay looks from the browser — origin plus the relay's base path —
 * or '' when the page was opened on loopback (another relay could not use a
 * localhost address; the user has to enter the public one).
 */
export function browserSelfUrl(location = window.location, basePath = BASE) {
  const origin = String(location?.origin || '').trim();
  if (!/^https?:\/\//i.test(origin)) return '';
  if (isLoopbackHost(location?.hostname)) return '';
  return `${origin}${String(basePath || '').replace(/\/+$/, '')}`;
}

/**
 * Maps the add call's answer onto the form's status line.
 * `state` is the line's data-state: added | paired | pair-failed | needs-token
 * | self | error. `added` says the relay is now in the list; `showToken` that
 * the token field has to come up.
 */
export function describeAddRemoteRelayResult(result, { pairBack = true, usedToken = false } = {}) {
  if (!result) {
    return { state: 'error', text: t('relays.unreachable', 'This relay is not reachable right now. Try again in a moment.'), added: false, showToken: false };
  }
  if (result.needsToken) {
    return {
      state: 'needs-token',
      text: usedToken
        ? t('relays.add.tokenRefusedAgain', 'The other relay did not accept that token either. Check it and press Add again.')
        : t('relays.add.tokenRefused', 'The other relay did not accept this relay\'s token. Paste the other relay\'s token and press Add again.'),
      added: false,
      showToken: true,
    };
  }
  if (result.ok) {
    const name = String(result.relay?.name || '').trim() || t('relays.add.theRelay', 'the relay');
    // The relay's own warning, as it wrote it.
    const warning = String(result.warning || '').trim();
    const updated = result.updated === true;
    const done = updated ? t('relays.add.updated', 'Updated {name}.', { name }) : t('relays.add.added', 'Added {name}.', { name });
    const oneWay = updated ? t('relays.add.updatedOneWay', 'Updated {name} one way.', { name }) : t('relays.add.addedOneWay', 'Added {name} one way.', { name });
    if (result.pairedBack === true) {
      const keyed = result.keys?.ours?.ok === true && result.keys?.theirs?.ok === true;
      const keys = keyed ? t('relays.add.keysBothWays', 'Both relays sign in to each other with keys of their own.') : '';
      return { state: 'paired', text: sentences(done, t('relays.add.addedBack', 'It added this relay too.'), keys, warning), added: true, showToken: false };
    }
    if (pairBack) {
      const reason = String(result.pairBackError || '').trim() || t('relays.add.notConfirmed', 'the other relay did not confirm');
      return {
        state: 'pair-failed',
        text: sentences(updated
          ? t('relays.add.updatedPairFailed', 'Updated {name}, but adding this relay there failed: {reason}', { name, reason })
          : t('relays.add.addedPairFailed', 'Added {name}, but adding this relay there failed: {reason}', { name, reason }), warning),
        added: true,
        showToken: false,
      };
    }
    // One way on purpose: that relay gave this one an inbound-only key and
    // this relay kept nothing else.
    if (result.oneWay === 'inbound-only') {
      return {
        state: 'added',
        text: sentences(oneWay, t('relays.add.oneWayInbound', '{name} gave this relay a key of its own and lists it as inbound only: this relay\'s prompts arrive there verified, {name} never calls this relay, and its token was not kept. To make the pairing two-way, add it again with "Also add this relay there".', { name }), warning),
        added: true,
        showToken: false,
      };
    }
    // One way with a relay older than 0.9.27: no key, so the token stays.
    if (result.oneWay === 'older') {
      return {
        state: 'added',
        text: sentences(oneWay, t('relays.add.oneWayOlder', 'It runs an OAR older than 0.9.27, which gives no keys: this relay keeps {name}\'s token (which opens everything there) and its prompts arrive there as claimed. Update {name} to 0.9.27 or later, then add it again.', { name }), warning),
        added: true,
        showToken: false,
      };
    }
    if (result.keys?.theirs?.unlisted === true) {
      return {
        state: 'added',
        text: sentences(oneWay, t('relays.add.oneWayUnlisted', 'Its OAR gives no inbound-only keys (older than 0.9.27) and it does not list this relay, so neither relay gets a key: this relay keeps {name}\'s token (which opens everything there), its prompts arrive there as claimed, and {name}\'s Inbox, asks and session watches are not available here. Re-pair on its row (or Add again with "Also add this relay there") switches both to keys.', { name }), warning),
        added: true,
        showToken: false,
      };
    }
    return { state: 'added', text: sentences(done, warning), added: true, showToken: false };
  }
  if (String(result.code || '').toUpperCase() === 'SELF') {
    return { state: 'self', text: t('relays.add.self', 'That address is this relay. Paste the address of another relay.'), added: false, showToken: false };
  }
  return {
    state: 'error',
    text: String(result.error || '').trim() || t('relays.add.failed', 'Could not add the relay.'),
    added: false,
    showToken: false,
  };
}

/**
 * The peer-key line of a relay's row (origin binding): `{ state, label,
 * text }`. `state` is keyed | legacy | older | held | relink | revoked |
 * waiting.
 * - keyed: it signs in here with its own key; its prompts are verified;
 * - legacy: it still calls here with this relay's token, and its prompts
 *   arrive as claimed (unverified) until it has a key: Re-pair;
 * - older: it runs an OAR from before keys (protocol 1 or 0): claimed, and
 *   Re-pair asks for its pairing link until it is updated;
 * - held: another identity answers at its address: confirm first;
 * - one-way: this relay added it one way. Normally it gave this relay an
 *   inbound-only key: calls go on that key and arrive there verified, and
 *   only an add from its link with "Also add this relay there" makes it two
 *   way (Re-pair opens that). On an OAR older than 0.9.27 it lists no entry
 *   for this one and gives no key: calls go on its token and arrive there as
 *   claimed; Re-pair adds this relay there and brings keys. Not a fault;
 * - relink: it refuses this relay for want of a key it takes (its key was
 *   revoked there, it no longer lists this relay, or it wants a key this
 *   relay does not hold): re-add it from its link;
 * - revoked: its key was revoked here; Renew issues a new one;
 * - waiting: a key is on its way (one health check, about a minute).
 */
export function describeRelayPeerKey(relay, now = Date.now()) {
  const name = String(relay?.name || relay?.host || t('relays.peer.thatRelay', 'that relay'));
  const key = relay?.peerKey && typeof relay.peerKey === 'object' ? relay.peerKey : null;
  const status = String(key?.status || (Number(relay?.protocol) >= 2 ? 'waiting' : 'older'));
  const theirs = key?.theirKey ? t('relays.peer.holdsKey', 'this relay holds its key') : t('relays.peer.holdsNoKey', 'this relay holds no key from it yet');
  if (status === 'held') {
    return { state: 'held', label: t('relays.peer.heldLabel', 'Identity changed'), text: t('relays.peer.held', 'Another relay identity answers at the address of {name}. Its keys were revoked; confirm it is the relay you meant, then Re-pair.', { name }) };
  }
  if (key?.listedInboundOnly && key?.theirKey) {
    return {
      state: 'one-way',
      label: t('relays.peer.oneWayLabel', 'One way'),
      text: t('relays.peer.oneWayInbound', '{name} lists this relay as inbound only. This relay signs in there with a key {name} gave it, so its prompts arrive there verified, and it holds no token of {name}\'s; {name} never calls this relay. To make the pairing two-way, add {name} again from its pairing link with "Also add this relay there" on (Re-pair opens that).', { name }),
    };
  }
  if (key?.theirKeyState === 'unlisted') {
    return {
      state: 'one-way',
      label: t('relays.peer.oneWayLabel', 'One way'),
      text: t('relays.peer.oneWayUnlisted', 'Added one way to an OAR older than 0.9.27: {name} does not list this relay, so it gives it no key. This relay calls it with its token (which opens everything there), and {name} takes this relay\'s prompts as claimed; its Inbox, asks and session watches need a key. Re-pair adds this relay there and switches both to keys.', { name }),
    };
  }
  // Refused there for want of a key it takes: this relay can fix that only
  // by adding it again from its link.
  const why = {
    revoked: () => t('relays.peer.whyRevoked', '{name} refuses the key it gave this relay (revoked there, or it no longer lists this relay)', { name }),
    gone: () => t('relays.peer.whyGone', '{name} no longer lists this relay, so it refuses this relay\'s key', { name }),
    required: () => t('relays.peer.whyRequired', '{name} takes calls from this relay only with the key it gave it, and this relay holds none it takes', { name }),
  }[key?.theirKeyState];
  if (why) {
    return { state: 'relink', label: t('relays.peer.relinkLabel', 'Re-add from link'), text: t('relays.peer.relink', '{why}. Re-add this relay from its link: Add a relay, paste {name}\'s pairing link (the entry is updated in place).', { why: why(), name }) };
  }
  if (status === 'revoked') {
    return { state: 'revoked', label: t('relays.peer.revokedLabel', 'Key revoked'), text: t('relays.peer.revoked', 'You revoked {name}\'s key. Its prompts arrive as claimed until you Renew the key or Re-pair.', { name }) };
  }
  if (status === 'older') {
    return { state: 'older', label: t('relays.peer.olderLabel', 'Old version'), text: t('relays.peer.older', '{name} runs an OAR from before keys: its prompts arrive as claimed (unverified) and open nothing here. Update it to 0.9.27 or later, then Re-pair.', { name }) };
  }
  if (status === 'active') {
    const text = key?.lastUsedAt
      ? t('relays.peer.keyedUsed', '{name} signs in here with its own key, last used {when}; {theirs}.', { name, when: formatRelativeTime(key.lastUsedAt, now), theirs })
      : t('relays.peer.keyed', '{name} signs in here with its own key; {theirs}.', { name, theirs });
    return { state: 'keyed', label: t('relays.peer.keyedLabel', 'Keyed'), text };
  }
  if (relay?.tokenMode === 'custom' || key?.unconfirmed) {
    return { state: 'legacy', label: t('relays.peer.legacyLabel', 'Legacy token'), text: t('relays.peer.legacy', '{name} has no confirmed key here yet: its prompts arrive as claimed (unverified). Re-pair to switch to keys.', { name }) };
  }
  return { state: 'waiting', label: t('relays.peer.waitingLabel', 'Waiting for key'), text: t('relays.peer.waiting', 'A key for {name} is on its way (within about a minute). Until then its prompts arrive as claimed; {theirs}.', { name, theirs }) };
}

/**
 * The line of an inbound-only entry (a relay that added this one one way and
 * holds a key this relay gave it): `{ state: 'inbound-only', label, text }`.
 */
export function describeInboundOnlyRelay(relay, now = Date.now()) {
  const name = String(relay?.name || relay?.relayId || t('relays.inbound.thatRelay', 'That relay'));
  const key = relay?.peerKey && typeof relay.peerKey === 'object' ? relay.peerKey : null;
  let used;
  if (key?.status === 'revoked') used = t('relays.inbound.keyRevoked', 'its key is revoked');
  else if (key?.status === 'active') used = key.lastUsedAt ? t('relays.inbound.keyLastUsed', 'its key was last used {when}', { when: formatRelativeTime(key.lastUsedAt, now) }) : t('relays.inbound.keyWorks', 'its key works');
  else used = t('relays.inbound.keyUnused', 'its key was not used yet');
  return {
    state: 'inbound-only',
    label: t('relays.inbound.label', 'Inbound only'),
    text: t('relays.inbound.text', '{name} added this relay one way and signs in here with a key this relay gave it ({used}); its prompts arrive verified. This relay never calls it: it has no address here. Remove revokes its key at once.', { name, used }),
  };
}

/** "N refused claims since start", or '' for none. */
export function refusedClaimsText(relay) {
  const count = Number(relay?.refusedClaims) || 0;
  if (count <= 0) return '';
  return tp('relays.refusedClaims', { one: '{count} refused claim since start', other: '{count} refused claims since start' }, { count });
}

/**
 * What the Re-pair answer means for the row: `{ state, text, openLink }`.
 * `openLink`: bring up the paste-the-pairing-link field (an older relay, or a
 * credential the other relay no longer takes).
 */
export function describeRepairResult(result, relay) {
  const name = String(relay?.name || relay?.host || t('relays.add.theRelay', 'the relay'));
  if (!result) return { state: 'error', text: t('relays.unreachable', 'This relay is not reachable right now. Try again in a moment.'), openLink: false };
  if (result.ok) {
    const ours = result.keys?.ours?.ok === true;
    const theirs = result.keys?.theirs?.ok === true;
    if (ours && theirs) return { state: 'paired', text: t('relays.repair.bothWays', 'Re-paired with {name}: keys both ways.', { name }), openLink: false };
    if (ours || theirs) return { state: 'pair-failed', text: t('relays.repair.oneWay', 'Re-paired with {name} one way; the other key follows within about a minute.', { name }), openLink: false };
    // A one-way pairing whose pair-back failed (no public address here, say):
    // nothing is retried until that is fixed, so say why.
    if (result.pairedBack === false && String(result.pairBackError || '').trim()) {
      return { state: 'pair-failed', text: t('relays.repair.pairBackFailed', 'Could not add this relay to {name}: {reason}. It stays one way until then.', { name, reason: String(result.pairBackError).trim() }), openLink: false };
    }
    return { state: 'pair-failed', text: t('relays.repair.noKeyYet', '{name} answered, but no key went through yet. It is retried within about a minute.', { name }), openLink: false };
  }
  if (result.needsLink) {
    return { state: 'needs-token', text: String(result.error || t('relays.repair.pasteLink', 'Paste {name}\'s pairing link to re-pair.', { name })), openLink: true };
  }
  return { state: 'error', text: String(result.error || t('relays.repair.failed', 'Re-pair failed.')), openLink: false };
}

// ─── This relay ──────────────────────────────────────────────────────────────

function applyRelaySettingsPayload(payload) {
  if (!payload || typeof payload !== 'object') return relaySettings;
  relaySettings = {
    publicUrl: typeof payload.publicUrl === 'string' ? payload.publicUrl : (relaySettings.publicUrl || ''),
    inboundEnabled: typeof payload.inboundEnabled === 'boolean' ? payload.inboundEnabled : relaySettings.inboundEnabled,
    loaded: true,
  };
  return relaySettings;
}

function setStatusLine(id, state, text) {
  const line = el(id);
  if (!line) return;
  line.textContent = text || '';
  line.hidden = !text;
  if (state) line.dataset.state = state;
  else delete line.dataset.state;
}

function renderSelfSection() {
  // Empty, the field shows the name the relay goes by then (its host name).
  const nameInput = el('pwa-app-name-input');
  const defaultName = String(getRemoteRelaysSnapshot()?.self?.defaultName || '').trim();
  if (nameInput && defaultName) nameInput.placeholder = defaultName;
  const input = el('remote-relays-public-url-input');
  if (input) {
    input.placeholder = browserSelfUrl() || 'https://…';
    // Never clobber what the user is typing.
    if (document.activeElement !== input) input.value = publicUrlPending ?? (relaySettings.publicUrl || '');
    input.disabled = publicUrlSaveInFlight;
  }
  const toggle = el('remote-relays-inbound-toggle');
  if (toggle) {
    toggle.checked = relaySettings.inboundEnabled !== false;
    toggle.disabled = inboundSaveInFlight || !relaySettings.loaded;
  }
}

export async function saveRemoteRelayPublicUrl(rawValue) {
  const value = String(rawValue ?? '').trim();
  if (publicUrlSaveInFlight) return;
  if (relaySettings.loaded && publicUrlPending === null && value === (relaySettings.publicUrl || '')) return;
  publicUrlSaveInFlight = true;
  publicUrlPending = value;
  setStatusLine('remote-relays-self-status', 'saved', t('relays.self.saving', 'Saving…'));
  renderSelfSection();
  let result = null;
  try {
    result = await updateRemoteRelaySettings({ publicUrl: value });
  } finally {
    publicUrlSaveInFlight = false;
  }
  if (result?.ok) {
    publicUrlPending = null;
    applyRelaySettingsPayload({ publicUrl: value, ...result });
    setStatusLine(
      'remote-relays-self-status',
      'active',
      relaySettings.publicUrl ? t('relays.self.reachAt', 'Other relays reach this one at {url}.', { url: relaySettings.publicUrl }) : t('relays.self.cleared', 'Public address cleared.'),
    );
  } else {
    // The typed value stays (publicUrlPending) so it can be fixed.
    setStatusLine('remote-relays-self-status', 'error', result?.error || t('relays.self.saveFailed', 'Failed to save the public address.'));
  }
  renderSelfSection();
}

export async function toggleRemoteRelayInbound(checked) {
  if (inboundSaveInFlight) return;
  const enabled = checked === true;
  inboundSaveInFlight = true;
  renderSelfSection();
  let result = null;
  try {
    result = await updateRemoteRelaySettings({ inboundEnabled: enabled });
  } finally {
    inboundSaveInFlight = false;
  }
  if (result?.ok) {
    applyRelaySettingsPayload({ inboundEnabled: enabled, ...result });
    showTransientRelayNotice(relaySettings.inboundEnabled
      ? t('relays.self.inboundOn', 'Agents on other relays may send prompts here again.')
      : t('relays.self.inboundOff', 'Prompts from other relays\' agents are refused now.'));
  } else {
    alert(result?.error || t('relays.self.updateFailed', 'Failed to update the setting.'));
  }
  renderSelfSection();
}

// ─── Remote relay list ───────────────────────────────────────────────────────

function statusTooltip(relay, status) {
  if (status === 'online') return STATUS_LABELS.online;
  const error = String(relay?.lastError || '').trim();
  return error || STATUS_LABELS[status] || STATUS_LABELS.unknown;
}

function relayDetailText(relay) {
  const parts = [];
  const host = String(relay?.host || '').trim();
  if (host) parts.push(host);
  const version = String(relay?.version || '').trim();
  if (version) parts.push(`OAR ${version}`);
  parts.push(relay?.lastSeenAt ? t('relays.row.seen', 'seen {when}', { when: formatRelativeTime(relay.lastSeenAt) }) : t('relays.row.notReached', 'not reached yet'));
  return parts.join(' · ');
}

function safeRelayUrl(relay) {
  const url = String(relay?.url || '').trim();
  return /^https?:\/\//i.test(url) ? url : '';
}

function buildRelayRow(relay) {
  const status = remoteRelayStatus(relay);
  const busy = rowBusy.get(relay.id) || '';
  const name = String(relay.name || relay.host || relay.id);

  const row = document.createElement('div');
  row.className = 'preview-row remote-relay-row';
  row.dataset.relayId = relay.id;
  row.dataset.status = status;

  const dot = document.createElement('span');
  dot.className = 'remote-relay-dot';
  dot.dataset.status = status;
  dot.title = statusTooltip(relay, status);
  dot.setAttribute('role', 'img');
  dot.setAttribute('aria-label', STATUS_LABELS[status] || STATUS_LABELS.unknown);
  row.appendChild(dot);

  const main = document.createElement('span');
  main.className = 'preview-main';
  row.appendChild(main);

  // textContent throughout: names, hosts and errors come from other relays.
  const label = document.createElement('span');
  label.className = 'preview-label remote-relay-name';
  label.textContent = name;
  if (relay.addedBy === 'pairing') {
    const tag = document.createElement('span');
    tag.className = 'remote-relay-tag';
    tag.textContent = t('relays.row.pairedAuto', 'Paired automatically');
    tag.title = t('relays.row.pairedAutoTitle', 'That relay added this one and asked to be added back.');
    label.appendChild(document.createTextNode(' '));
    label.appendChild(tag);
  }
  main.appendChild(label);

  const detail = document.createElement('span');
  detail.className = 'preview-detail remote-relay-detail';
  detail.textContent = relayDetailText(relay);
  main.appendChild(detail);

  const lastError = String(relay.lastError || '').trim();
  if (status !== 'online' && status !== 'unknown' && lastError) {
    const error = document.createElement('span');
    error.className = 'preview-detail remote-relay-error';
    error.textContent = lastError;
    main.appendChild(error);
  }

  const httpWarning = String(relay.httpWarning || '').trim();
  if (httpWarning) {
    const warning = document.createElement('span');
    warning.className = 'preview-warning remote-relay-http-warning';
    warning.textContent = `⚠ ${httpWarning}`;
    main.appendChild(warning);
  }

  // Peer key (origin binding): keyed, legacy token or old version, and the
  // refused claims since this relay started.
  const peer = describeRelayPeerKey(relay);
  const keyLine = document.createElement('span');
  keyLine.className = 'preview-detail remote-relay-peer-key';
  keyLine.dataset.state = peer.state;
  const keyTag = document.createElement('span');
  keyTag.className = 'remote-relay-key-tag';
  keyTag.dataset.state = peer.state;
  keyTag.textContent = peer.label;
  keyLine.appendChild(keyTag);
  keyLine.appendChild(document.createTextNode(` ${peer.text}`));
  main.appendChild(keyLine);
  const refused = refusedClaimsText(relay);
  if (refused) {
    const refusedLine = document.createElement('span');
    refusedLine.className = 'preview-warning remote-relay-refused';
    refusedLine.textContent = `⚠ ${refused}`;
    refusedLine.title = t('relays.row.refusedTitle', 'Requests that claimed to be another relay, or claimed to be this one without its key. They were refused and logged.');
    main.appendChild(refusedLine);
  }
  const repairNote = rowNotes.get(relay.id);
  if (repairNote) {
    const note = document.createElement('span');
    note.className = 'preview-detail remote-relay-repair-status';
    note.dataset.state = repairNote.state;
    note.setAttribute('role', 'status');
    note.textContent = repairNote.text;
    main.appendChild(note);
  }

  const side = document.createElement('span');
  side.className = 'preview-side';
  row.appendChild(side);

  const permissionLabel = document.createElement('label');
  permissionLabel.className = 'remote-relay-permission';
  permissionLabel.appendChild(document.createTextNode(`${t('relays.row.agentsMay', 'Agents may')} `));
  const select = document.createElement('select');
  select.className = 'remote-relay-permission-select';
  select.setAttribute('aria-label', t('relays.row.permissionAria', 'What agents may do on {name}', { name }));
  for (const permission of REMOTE_RELAY_PERMISSIONS) {
    const option = document.createElement('option');
    option.value = permission;
    option.textContent = REMOTE_RELAY_PERMISSION_LABELS[permission] || permission;
    select.appendChild(option);
  }
  select.value = normalizeRemoteRelayPermission(relay.permission);
  select.disabled = !!busy;
  select.addEventListener('change', () => {
    void changeRemoteRelayPermission(relay, select.value, select);
  });
  permissionLabel.appendChild(select);
  side.appendChild(permissionLabel);
  side.appendChild(buildBrowserAccessToggle(relay, name, busy));
  side.appendChild(buildPipelineScriptsToggle(relay, name, busy));

  const actions = document.createElement('span');
  actions.className = 'preview-actions';
  side.appendChild(actions);

  const check = document.createElement('button');
  check.type = 'button';
  check.className = 'preview-copy remote-relay-check';
  check.textContent = busy === 'check' ? t('common.status.checking', 'Checking…') : t('relays.row.check', 'Check');
  check.disabled = !!busy;
  check.addEventListener('click', () => {
    void checkRemoteRelayRow(relay);
  });
  actions.appendChild(check);

  const repair = document.createElement('button');
  repair.type = 'button';
  repair.className = 'preview-copy remote-relay-repair';
  repair.textContent = busy === 'repair' ? t('relays.row.repairing', 'Re-pairing…') : t('relays.row.repair', 'Re-pair');
  repair.title = t('relays.row.repairTitle', 'Keys both ways with {name}; for an older relay, paste its pairing link', { name });
  repair.disabled = !!busy;
  repair.addEventListener('click', () => {
    void repairRemoteRelayRow(relay);
  });
  actions.appendChild(repair);

  if (peer.state === 'held') {
    const confirmButton = document.createElement('button');
    confirmButton.type = 'button';
    confirmButton.className = 'preview-copy remote-relay-confirm-identity';
    confirmButton.textContent = t('relays.row.confirm', 'Confirm');
    confirmButton.disabled = !!busy;
    confirmButton.addEventListener('click', () => {
      void confirmRemoteRelayIdentityRow(relay);
    });
    actions.appendChild(confirmButton);
  }
  if (peer.state === 'keyed' || peer.state === 'revoked') {
    const renew = document.createElement('button');
    renew.type = 'button';
    renew.className = 'preview-copy remote-relay-renew';
    renew.textContent = busy === 'renew' ? t('relays.row.renewing', 'Renewing…') : t('relays.row.renew', 'Renew key');
    renew.disabled = !!busy;
    renew.addEventListener('click', () => {
      void renewRemoteRelayKeyRow(relay);
    });
    actions.appendChild(renew);
  }
  if (peer.state === 'keyed') {
    const revoke = document.createElement('button');
    revoke.type = 'button';
    revoke.className = 'preview-copy remote-relay-revoke';
    revoke.textContent = t('relays.row.revoke', 'Revoke key');
    revoke.disabled = !!busy;
    revoke.addEventListener('click', () => {
      void revokeRemoteRelayKeyRow(relay);
    });
    actions.appendChild(revoke);
  }

  const url = safeRelayUrl(relay);
  if (url) {
    const open = document.createElement('a');
    open.className = 'preview-open remote-relay-open';
    open.href = url;
    open.target = '_blank';
    open.rel = 'noopener';
    open.textContent = t('relays.row.open', 'Open');
    open.title = t('relays.row.openTitle', 'Open {name} in a new tab', { name });
    actions.appendChild(open);
  }

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'preview-close remote-relay-remove';
  remove.textContent = busy === 'remove' ? t('relays.row.removing', 'Removing…') : t('common.action.remove', 'Remove');
  remove.disabled = !!busy;
  remove.addEventListener('click', () => {
    void removeRemoteRelayRow(relay);
  });
  actions.appendChild(remove);

  return row;
}

/**
 * "may use my linked browsers": whether that relay's agents may use the
 * browsers linked to this relay (the tabs the person shares, after their own
 * user's Allow there). Off unless the owner ticks it; inbound-only rows too.
 */
/** A relay's part of an element id: letters, digits, - and _ kept, any other character as _<hex>_. */
export function relayIdPart(id) {
  return String(id ?? '').replace(/[^A-Za-z0-9_-]/g, (char) => `_${char.codePointAt(0).toString(16)}_`);
}

function buildBrowserAccessToggle(relay, name, busy) {
  const label = document.createElement('label');
  label.className = 'remote-relay-browser-access';
  label.title = t('relays.row.browserTitle', 'Agents on {name} may use the browsers linked to this relay: the tabs you share, in the mode you give each', { name });
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.className = 'remote-relay-browser-access-toggle';
  box.id = `remote-relay-browser-access-${relayIdPart(relay.id)}`;
  box.checked = relay.browserAccess === true;
  box.disabled = !!busy;
  box.setAttribute('aria-label', t('relays.row.browserAria', '{name} may use my linked browsers', { name }));
  box.addEventListener('change', () => {
    void changeRemoteRelayBrowserAccess(relay, box.checked, box);
  });
  label.appendChild(box);
  label.appendChild(document.createTextNode(` ${t('relays.row.browserLabel', 'may use my linked browsers')}`));
  return label;
}

/**
 * "run pipeline scripts for <relay>": whether that relay's pipelines may run
 * their script steps on this relay (with its GPU line). A script runs any
 * command as this relay's user, and the title says so. Off unless the owner
 * ticks it; inbound-only rows too.
 */
function pipelineScriptsToggleTitle(name) {
  return t('relays.row.scriptsTitle', 'Pipelines on {name} may run their script steps on this relay: a script step runs any command as this relay\'s user. It also needs permission "full" for {name}.', { name });
}

function buildPipelineScriptsToggle(relay, name, busy) {
  const label = document.createElement('label');
  label.className = 'remote-relay-browser-access remote-relay-pipeline-scripts';
  label.title = pipelineScriptsToggleTitle(name);
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.className = 'remote-relay-pipeline-scripts-toggle';
  box.id = `remote-relay-pipeline-scripts-${relayIdPart(relay.id)}`;
  box.checked = relay.pipelineScripts === true;
  box.disabled = !!busy;
  box.setAttribute('aria-label', t('relays.row.scriptsAria', 'run pipeline scripts for {name}', { name }));
  box.addEventListener('change', () => {
    void changeRemoteRelayPipelineScripts(relay, box.checked, box);
  });
  label.appendChild(box);
  label.appendChild(document.createTextNode(` ${t('relays.row.scriptsLabel', 'run pipeline scripts for it')}`));
  return label;
}

/** An inbound-only entry's row: name, what it is, "may use my linked browsers", and Remove. */
function buildInboundOnlyRow(relay) {
  const busy = rowBusy.get(relay.id) || '';
  const name = String(relay.name || relay.relayId || relay.id);
  const row = document.createElement('div');
  row.className = 'preview-row remote-relay-row remote-relay-inbound-row';
  row.dataset.relayId = relay.id;
  row.dataset.inboundOnly = 'true';

  const main = document.createElement('span');
  main.className = 'preview-main';
  row.appendChild(main);

  // textContent throughout: the name and version come from that relay.
  const label = document.createElement('span');
  label.className = 'preview-label remote-relay-name';
  label.textContent = name;
  main.appendChild(label);

  const detail = document.createElement('span');
  detail.className = 'preview-detail remote-relay-detail';
  const version = String(relay.version || '').trim();
  detail.textContent = [version ? `OAR ${version}` : '', relay.addedAt ? t('relays.row.added', 'added {when}', { when: formatRelativeTime(relay.addedAt) }) : ''].filter(Boolean).join(' · ')
    || t('relays.row.inboundOnly', 'inbound only');
  main.appendChild(detail);

  const line = describeInboundOnlyRelay(relay);
  const keyLine = document.createElement('span');
  keyLine.className = 'preview-detail remote-relay-peer-key';
  keyLine.dataset.state = line.state;
  const keyTag = document.createElement('span');
  keyTag.className = 'remote-relay-key-tag';
  keyTag.dataset.state = line.state;
  keyTag.textContent = line.label;
  keyLine.appendChild(keyTag);
  keyLine.appendChild(document.createTextNode(` ${line.text}`));
  main.appendChild(keyLine);
  const refused = refusedClaimsText(relay);
  if (refused) {
    const refusedLine = document.createElement('span');
    refusedLine.className = 'preview-warning remote-relay-refused';
    refusedLine.textContent = `⚠ ${refused}`;
    main.appendChild(refusedLine);
  }

  const side = document.createElement('span');
  side.className = 'preview-side';
  row.appendChild(side);
  side.appendChild(buildBrowserAccessToggle(relay, name, busy));
  side.appendChild(buildPipelineScriptsToggle(relay, name, busy));
  const actions = document.createElement('span');
  actions.className = 'preview-actions';
  side.appendChild(actions);
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'preview-close remote-relay-remove';
  remove.textContent = busy === 'remove' ? t('relays.row.removing', 'Removing…') : t('common.action.remove', 'Remove');
  remove.title = t('relays.row.removeInboundTitle', 'Revoke {name}\'s key: it can no longer call this relay', { name });
  remove.disabled = !!busy;
  remove.addEventListener('click', () => {
    void removeRemoteRelayRow(relay);
  });
  actions.appendChild(remove);
  return row;
}

function bindListFocusTracking(list) {
  if (listFocusBound) return;
  listFocusBound = true;
  // A re-render while a permission dropdown is open would close it under the
  // user's finger; hold the render until focus leaves the select.
  list.addEventListener('focusout', () => {
    if (!listRenderDeferred) return;
    setTimeout(() => renderRelayList(), 0);
  });
}

function renderRelayList() {
  const list = el('remote-relays-list');
  if (!list) return;
  bindListFocusTracking(list);
  const active = document.activeElement;
  if (active && active.tagName === 'SELECT' && list.contains(active)) {
    listRenderDeferred = true;
    return;
  }
  listRenderDeferred = false;
  const snapshot = getRemoteRelaysSnapshot();
  const relays = snapshot?.relays || [];
  const inbound = snapshot?.inbound || [];
  list.textContent = '';
  for (const relay of relays) list.appendChild(buildRelayRow(relay));
  for (const relay of inbound) list.appendChild(buildInboundOnlyRow(relay));
  const empty = el('remote-relays-empty');
  if (empty) {
    empty.hidden = relays.length + inbound.length > 0;
    empty.textContent = snapshot
      ? t('relays.list.empty', 'No remote relays yet. Add one below.')
      : (listLoadFailed ? t('relays.list.loadFailed', 'Could not load the remote relays.') : t('relays.list.loading', 'Loading remote relays…'));
  }
}

// ─── This browser on the paired relays (agent auth §13.2, 1b/1c) ─────────────

export function browserChecklistNote() {
  return t('common.relayOwnSignIn', 'Each relay keeps its own sign-in; this page cannot see it.');
}
export function sameHostWarning() {
  return t('relays.browsers.sameHost', 'Same host as this page, another port: browsers keep one sign-in per host, so the two relays sign each other out here. Open one of them under another address (its tunnel, or 127.0.0.1 for the other on localhost).');
}

/**
 * One row per paired relay with a usable address: its name, "Sign in there"
 * (its start page) and "Turn on push there" (its Notifications tab), and
 * whether it shares this page's host on another port. No probe of the other
 * relay: a cross-site read would carry none of its cookies.
 */
export function browserChecklistRows(relays, pageUrl = (typeof window !== 'undefined' ? window.location?.href : '')) {
  return (Array.isArray(relays) ? relays : []).map((relay) => {
    // An inbound-only relay has no address here: nothing to open.
    if (relay?.inboundOnly === true) return null;
    const signIn = relayPageUrl(relay?.url);
    if (!signIn) return null;
    return {
      id: String(relay.id || ''),
      name: String(relay.name || relay.host || relay.id || ''),
      signIn,
      push: relaySettingsUrl(relay.url, 'notifications'),
      sameHost: sameHostOtherPort(relay.url, pageUrl),
    };
  }).filter(Boolean);
}

function checklistLink(className, label, href, title) {
  const link = document.createElement('a');
  link.className = className;
  link.textContent = label;
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.title = title;
  return link;
}

function renderBrowserChecklist() {
  const section = el('remote-relays-browser-section');
  const list = el('remote-relays-browser-list');
  if (!section || !list) return;
  const rows = browserChecklistRows(getRemoteRelaysSnapshot()?.relays || []);
  list.textContent = '';
  for (const entry of rows) {
    const row = document.createElement('div');
    row.className = 'remote-relays-browser-row';
    row.dataset.relayId = entry.id;
    const name = document.createElement('span');
    name.className = 'remote-relays-browser-name';
    name.textContent = entry.name;
    row.append(
      name,
      checklistLink('remote-relays-browser-signin', t('relays.browsers.signIn', 'Sign in there'), entry.signIn, t('relays.browsers.signInTitle', 'Open {name} to sign this browser in there', { name: entry.name })),
      checklistLink('remote-relays-browser-push', t('relays.browsers.push', 'Turn on push there'), entry.push, t('relays.browsers.pushTitle', 'Open {name}\'s Notifications settings', { name: entry.name })),
    );
    if (entry.sameHost) {
      const warning = document.createElement('div');
      warning.className = 'remote-relays-browser-warning';
      warning.setAttribute('role', 'note');
      warning.textContent = sameHostWarning();
      row.append(warning);
    }
    list.append(row);
  }
  section.hidden = rows.length === 0;
}

export function renderRemoteRelaysSection() {
  renderSelfSection();
  renderRelayList();
  renderBrowserChecklist();
}

async function changeRemoteRelayPermission(relay, value, select) {
  const previous = normalizeRemoteRelayPermission(relay.permission);
  const next = normalizeRemoteRelayPermission(value);
  if (next === previous || rowBusy.has(relay.id)) return;
  rowBusy.set(relay.id, 'permission');
  if (select) select.disabled = true;
  let result = null;
  try {
    result = await updateRemoteRelay(relay.id, { permission: next });
  } finally {
    rowBusy.delete(relay.id);
  }
  if (select) select.disabled = false;
  if (result?.ok) {
    const updated = result.relay && typeof result.relay === 'object' ? result.relay : { ...relay, permission: next };
    // Blur first so the deferred-render guard does not hold the new state back.
    select?.blur?.();
    upsertRemoteRelay(updated);
    showTransientRelayNotice(t('relays.notice.permission', 'Agents may now use "{permission}" on {name}.', { permission: REMOTE_RELAY_PERMISSION_LABELS[next], name: relay.name || relay.host }));
  } else {
    if (select) select.value = previous;
    alert(result?.error || t('relays.notice.permissionFailed', 'Failed to change what agents may do there.'));
  }
  renderRelayList();
}

async function changeRemoteRelayBrowserAccess(relay, next, box) {
  if (rowBusy.has(relay.id)) return;
  rowBusy.set(relay.id, 'browser');
  if (box) box.disabled = true;
  let result = null;
  try {
    result = await updateRemoteRelay(relay.id, { browserAccess: next });
  } finally {
    rowBusy.delete(relay.id);
  }
  if (box) box.disabled = false;
  if (result?.ok) {
    upsertRemoteRelay(result.relay && typeof result.relay === 'object' ? result.relay : { ...relay, browserAccess: next });
    showTransientRelayNotice(next
      ? t('relays.notice.browserOn', 'Agents on {name} may now use the browsers linked to this relay.', { name: relay.name || relay.host })
      : t('relays.notice.browserOff', 'Agents on {name} may no longer use the browsers linked to this relay.', { name: relay.name || relay.host }));
  } else {
    if (box) box.checked = !next;
    alert(result?.error || t('relays.notice.browserFailed', 'Failed to change whether that relay may use your linked browsers.'));
  }
  renderRelayList();
}

async function changeRemoteRelayPipelineScripts(relay, next, box) {
  if (rowBusy.has(relay.id)) return;
  rowBusy.set(relay.id, 'scripts');
  if (box) box.disabled = true;
  let result = null;
  try {
    result = await updateRemoteRelay(relay.id, { pipelineScripts: next });
  } finally {
    rowBusy.delete(relay.id);
  }
  if (box) box.disabled = false;
  if (result?.ok) {
    upsertRemoteRelay(result.relay && typeof result.relay === 'object' ? result.relay : { ...relay, pipelineScripts: next });
    showTransientRelayNotice(next
      ? t('relays.notice.scriptsOn', 'Pipelines on {name} may now run script steps on this relay.', { name: relay.name || relay.host })
      : t('relays.notice.scriptsOff', 'Pipelines on {name} may no longer run script steps on this relay.', { name: relay.name || relay.host }));
  } else {
    if (box) box.checked = !next;
    alert(result?.error || t('relays.notice.scriptsFailed', 'Failed to change whether that relay may run pipeline scripts here.'));
  }
  renderRelayList();
}

async function checkRemoteRelayRow(relay) {
  if (rowBusy.has(relay.id)) return;
  rowBusy.set(relay.id, 'check');
  renderRelayList();
  let result = null;
  try {
    result = await checkRemoteRelay(relay.id);
  } finally {
    rowBusy.delete(relay.id);
  }
  if (result?.relay && typeof result.relay === 'object') {
    upsertRemoteRelay(result.relay);
  } else if (!result?.ok) {
    alert(result?.error || t('relays.notice.checkFailed', 'The check could not run.'));
  }
  renderRelayList();
}

async function repairRemoteRelayRow(relay, { confirmIdentity = false } = {}) {
  if (rowBusy.has(relay.id)) return;
  rowBusy.set(relay.id, 'repair');
  rowNotes.delete(relay.id);
  renderRelayList();
  let result = null;
  try {
    result = await repairRemoteRelay(relay.id, { confirmIdentity });
  } finally {
    rowBusy.delete(relay.id);
  }
  if (result && result.needsConfirm && !confirmIdentity) {
    const found = result.identity || {};
    const what = [found.name, found.version ? `OAR ${found.version}` : ''].filter(Boolean).join(', ');
    const name = relay.name || relay.host;
    const question = what
      ? t('relays.repair.identityQuestionWhat', 'Another relay identity answers at the address of {name} ({what}). Is it the relay you meant? Its keys are issued again.', { name, what })
      : t('relays.repair.identityQuestion', 'Another relay identity answers at the address of {name}. Is it the relay you meant? Its keys are issued again.', { name });
    if (confirm(question)) {
      return repairRemoteRelayRow(relay, { confirmIdentity: true });
    }
    rowNotes.set(relay.id, { state: 'error', text: t('relays.repair.notConfirmed', 'Not re-paired: the identity change was not confirmed.') });
    renderRelayList();
    return;
  }
  const outcome = describeRepairResult(result, relay);
  rowNotes.set(relay.id, { state: outcome.state, text: outcome.text });
  if (result?.relay && typeof result.relay === 'object') upsertRemoteRelay(result.relay);
  if (outcome.openLink) openPairingLinkField(relay, outcome.text);
  renderRelayList();
}

/** Re-pair of an older relay: the add form, its address filled in, the token field up. */
function openPairingLinkField(relay, text) {
  const urlInput = el('remote-relays-add-url-input');
  if (urlInput) urlInput.value = String(relay?.url || '');
  setTokenFieldVisible(true);
  setStatusLine('remote-relays-add-status', 'needs-token', sentences(text, t('relays.repair.pasteHint', 'Paste its pairing link (or its token below) and press Add: the entry is updated in place.')));
  urlInput?.scrollIntoView?.({ block: 'center' });
  urlInput?.focus?.();
}

async function confirmRemoteRelayIdentityRow(relay) {
  if (rowBusy.has(relay.id)) return;
  if (!confirm(t('relays.confirmIdentity.question', 'Confirm that the relay now at the address of {name} is the one you meant? Keys are issued again after Re-pair.', { name: relay.name || relay.host }))) return;
  const result = await confirmRemoteRelayIdentity(relay.id);
  if (result?.relay) upsertRemoteRelay(result.relay);
  else if (!result?.ok) alert(result?.error || t('relays.confirmIdentity.failed', 'Could not confirm.'));
  renderRelayList();
}

async function renewRemoteRelayKeyRow(relay) {
  if (rowBusy.has(relay.id)) return;
  rowBusy.set(relay.id, 'renew');
  renderRelayList();
  let result = null;
  try {
    result = await renewRemoteRelayKey(relay.id);
  } finally {
    rowBusy.delete(relay.id);
  }
  if (result?.relay) upsertRemoteRelay(result.relay);
  rowNotes.set(relay.id, result?.ok
    ? { state: 'paired', text: t('relays.renew.done', 'A new key went to {name}.', { name: relay.name || relay.host }) }
    : { state: 'error', text: errorText(result) || t('relays.renew.failed', 'The new key could not be delivered.') });
  renderRelayList();
}

async function revokeRemoteRelayKeyRow(relay) {
  if (rowBusy.has(relay.id)) return;
  const name = relay.name || relay.host || t('relays.thisRelay', 'this relay');
  if (!confirm(t('relays.revoke.question', 'Revoke {name}\'s key? Its requests are refused until you Renew the key or Re-pair, and its earlier prompts no longer open anything here.', { name }))) return;
  const result = await revokeRemoteRelayKey(relay.id);
  if (result?.relay) upsertRemoteRelay(result.relay);
  else if (!result?.ok) alert(result?.error || t('relays.revoke.failed', 'Could not revoke the key.'));
  renderRelayList();
}

async function removeRemoteRelayRow(relay) {
  if (rowBusy.has(relay.id)) return;
  const name = relay.name || relay.host || t('relays.thisRelay', 'this relay');
  const confirmed = confirm(relay.inboundOnly === true
    ? t('relays.remove.questionInbound', 'Remove {name}? Its key is revoked at once: {name} can no longer call this relay. {name} keeps its own entry for this relay; remove it there too.', { name })
    : t('relays.remove.question', 'Remove {name}? Agents here can no longer work on it. {name} keeps its own entry for this relay; remove it there too to unpair both ways.', { name }));
  if (!confirmed) return;
  rowBusy.set(relay.id, 'remove');
  renderRelayList();
  let result = null;
  try {
    result = await removeRemoteRelay(relay.id);
  } finally {
    rowBusy.delete(relay.id);
  }
  if (result?.ok) {
    removeRemoteRelayFromSnapshot(relay.id);
    showTransientRelayNotice(t('relays.remove.done', 'Removed {name}.', { name }));
  } else {
    alert(result?.error || t('relays.remove.failed', 'Failed to remove the relay.'));
  }
  renderRelayList();
}

// ─── Add form ────────────────────────────────────────────────────────────────

function setTokenFieldVisible(visible) {
  const row = el('remote-relays-add-token-row');
  if (row) row.hidden = !visible;
  const link = el('remote-relays-use-token-btn');
  if (link) link.hidden = !!visible;
  const input = el('remote-relays-add-token-input');
  if (!visible && input) input.value = '';
}

function setAddControlsDisabled(disabled) {
  for (const id of [
    'remote-relays-add-url-input',
    'remote-relays-add-token-input',
    'remote-relays-pair-back-toggle',
    'remote-relays-add-btn',
    'remote-relays-use-token-btn',
  ]) {
    const control = el(id);
    if (control) control.disabled = disabled;
  }
}

/**
 * `?settings=relays&add-relay=1` (a paired relay's rotation dialog, "Open
 * there"): the "Add a relay" form in view with its address field focused.
 * Nothing is filled in: the pairing link is pasted by hand.
 */
export function revealAddRemoteRelayForm() {
  const section = el('remote-relays-add-section');
  try { section?.scrollIntoView?.({ block: 'center' }); } catch {}
  el('remote-relays-add-url-input')?.focus?.({ preventScroll: true });
  return !!section;
}

/** "Use a different token": brings the token field up without a failed add first. */
export function showRemoteRelayTokenField() {
  setTokenFieldVisible(true);
  el('remote-relays-add-token-input')?.focus?.();
}

export async function addRemoteRelayFromForm() {
  if (addInFlight) return null;
  const urlInput = el('remote-relays-add-url-input');
  const tokenInput = el('remote-relays-add-token-input');
  const pairBackToggle = el('remote-relays-pair-back-toggle');
  const url = String(urlInput?.value || '').trim();
  if (!url) {
    setStatusLine('remote-relays-add-status', 'error', t('relays.add.urlMissing', 'Paste the other relay\'s web address first.'));
    urlInput?.focus?.();
    return null;
  }
  const tokenVisible = el('remote-relays-add-token-row')?.hidden === false;
  const token = tokenVisible ? String(tokenInput?.value || '').trim() : '';
  const pairBack = pairBackToggle ? pairBackToggle.checked !== false : true;

  addInFlight = true;
  setAddControlsDisabled(true);
  setStatusLine('remote-relays-add-status', 'working', t('relays.add.adding', 'Adding…'));
  let result = null;
  try {
    result = await addRemoteRelay({ url, token, pairBack, selfUrl: browserSelfUrl() });
  } finally {
    addInFlight = false;
    setAddControlsDisabled(false);
    // The token is sent once and never kept in the page.
    if (tokenInput) tokenInput.value = '';
  }

  const outcome = describeAddRemoteRelayResult(result, { pairBack, usedToken: !!token });
  setStatusLine('remote-relays-add-status', outcome.state, outcome.text);
  if (outcome.showToken) {
    setTokenFieldVisible(true);
    tokenInput?.focus?.();
  }
  if (outcome.added) {
    if (urlInput) urlInput.value = '';
    setTokenFieldVisible(false);
    if (result?.relay && typeof result.relay === 'object' && getRemoteRelaysSnapshot()) upsertRemoteRelay(result.relay);
    void refreshRemoteRelays();
  }
  return outcome;
}

// ─── Refresh ─────────────────────────────────────────────────────────────────

/** Called when the settings modal opens (and by the tab deep link). */
export async function refreshRemoteRelaysSection() {
  // Reopening the modal shows what the relay has, not an old refused entry.
  if (!publicUrlSaveInFlight) publicUrlPending = null;
  setStatusLine('remote-relays-self-status', '', '');
  renderRemoteRelaysSection();
  const [snapshot, settings] = await Promise.all([
    refreshRemoteRelays(),
    loadRemoteRelaySettings(),
  ]);
  listLoadFailed = !snapshot;
  if (settings) applyRelaySettingsPayload(settings);
  setStatusLine(
    'remote-relays-status',
    snapshot ? '' : 'error',
    snapshot ? '' : t('relays.list.loadFailedHere', 'Could not load the remote relays from this relay.'),
  );
  renderRemoteRelaysSection();
  return snapshot;
}

/** Test hook. */
export function resetRemoteRelaysSettingsForTests() {
  relaySettings = { publicUrl: '', inboundEnabled: true, loaded: false };
  publicUrlSaveInFlight = false;
  publicUrlPending = null;
  inboundSaveInFlight = false;
  addInFlight = false;
  listLoadFailed = false;
  listRenderDeferred = false;
  lastSelfName = null;
  rowBusy.clear();
}

// A rename on another device (the relay announces it with the list) or the
// Relays tab coming into view reads the name again; the field keeps what is
// being typed in it (pwa-install.js).
function refreshRelayNameOnChange(snapshot) {
  const name = typeof snapshot?.self?.name === 'string' ? snapshot.self.name : null;
  if (name === null) return;
  const changed = lastSelfName !== null && name !== lastSelfName;
  lastSelfName = name;
  if (!changed) return;
  // This page's own rename: its answer paints the field.
  if (isPwaAppNameSaveInFlight()) return;
  // A name this page already has (an empty one goes by the default).
  const known = currentPwaAppName() || String(snapshot.self.defaultName || '');
  if (name === known) return;
  syncPwaAppNameInput();
}

// The relay's own settings ride along in the list payload's `self` (GET and
// remote_relays_updated alike), so a change made on another device shows here
// too — except while this page is saving the same field.
function applySelfSettingsFromSnapshot(snapshot) {
  const self = snapshot?.self;
  if (!self || typeof self !== 'object') return;
  const next = {};
  if (typeof self.publicUrl === 'string' && !publicUrlSaveInFlight) next.publicUrl = self.publicUrl;
  if (typeof self.inboundEnabled === 'boolean' && !inboundSaveInFlight) next.inboundEnabled = self.inboundEnabled;
  if (Object.keys(next).length) applyRelaySettingsPayload(next);
}

// Live: a remote_relays_updated event (or any other store change) repaints.
subscribeRemoteRelays((snapshot) => {
  applySelfSettingsFromSnapshot(snapshot);
  refreshRelayNameOnChange(snapshot);
  renderRemoteRelaysSection();
});

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(RELAY_NAME_CHANGED_EVENT, () => {
    void refreshRemoteRelays();
  });
  window.addEventListener(SETTINGS_TAB_SHOWN_EVENT, (event) => {
    if (event?.detail?.tab !== 'relays') return;
    syncPwaAppNameInput();
    void refreshRemoteRelays();
  });
}
