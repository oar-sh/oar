// The storage hold, as every page shows it: a red bar across the app while
// the relay's disk does not take writes ("Relay on hold: <cause>. Nothing new
// is accepted; reading works." with "Check now and resume"), and a short
// green "Relay resumed" note when it ends.
//
// The state comes from the socket (`relay_storage_hold`) and from GET
// /api/status (`storageHold`: null or the state), so a reload or a client
// that missed the event shows it too. The button runs the relay's check
// (POST /api/relay/storage-hold/check): one probe write, a resume only when
// it passes.
//
// The cause words mirror shared/relay-events.mjs storageHoldCauseText, which
// the browser cannot import; storage-hold-ui.test.mjs holds the two together.

import { IS_SHARED_VIEW, showTransientRelayNotice } from './store.js';
import { apiFetch } from './api-client.js';
import { t } from './i18n-core.mjs';

export const STORAGE_HOLD_SOCKET_EVENT = 'relay_storage_hold';
export const STORAGE_HOLD_CHECK_PATH = '/api/relay/storage-hold/check';
const BANNER_ID = 'storage-hold-banner';
const RESUMED_ID = 'storage-hold-resumed';
const RESUMED_NOTE_MS = 6000;
const buttonLabel = () => t('usage.hold.checkResume', 'Check now and resume');

// Read when shown, so in the page's locale.
const CAUSES = Object.freeze({
  'sqlite-full': () => t('usage.hold.cause.sqliteFull', 'database writes fail (SQLITE_FULL)'),
  'sqlite-cantopen': () => t('usage.hold.cause.sqliteCantopen', 'the database cannot open a file (SQLITE_CANTOPEN)'),
  'sqlite-ioerr': () => t('usage.hold.cause.sqliteIoerr', 'database writes fail with an I/O error (SQLITE_IOERR)'),
  'low-space': () => t('usage.hold.cause.lowSpace', 'the disk with the database is nearly full'),
  preflight: () => t('usage.hold.cause.preflight', 'the test write at the start failed'),
});

let hold = null;
let checking = false;
let resumedTimer = null;

/** The cause in plain words, as shared/relay-events.mjs storageHoldCauseText says it. */
export function storageHoldCauseText(cause, freeBytes = null) {
  const key = String(cause ?? '').trim();
  const free = Number.isFinite(Number(freeBytes)) && freeBytes !== null && freeBytes !== '' ? Math.max(0, Math.floor(Number(freeBytes) / (1024 * 1024))) : null;
  if (key === 'low-space' && free !== null) return t('usage.hold.cause.freeMb', 'the disk with the database has {free} MB free', { free });
  if (Object.hasOwn(CAUSES, key)) return CAUSES[key]();
  return key ? t('usage.hold.cause.other', 'storage error ({cause})', { cause: key.replace(/\s+/g, ' ').slice(0, 40) }) : t('usage.hold.cause.unknown', 'storage error');
}

export function storageHoldBannerText(state) {
  if (!state) return '';
  return t('usage.hold.banner', 'Relay on hold: {cause}. Nothing new is accepted; reading works.', { cause: storageHoldCauseText(state.cause, state.freeBytes) });
}

export function getStorageHold() {
  return hold;
}

function ensureBanner() {
  let banner = document.getElementById(BANNER_ID);
  if (banner) return banner;
  banner = document.createElement('div');
  banner.id = BANNER_ID;
  banner.setAttribute('role', 'alert');
  banner.hidden = true;
  document.body?.prepend(banner);
  return banner;
}

// The bar's height while it shows: the page starts below it (index.html,
// body.storage-held). A bar that wraps to more lines (a phone turned,
// a larger text size) or whose top inset changes (its padding: the keyboard
// moving the visual viewport) sets it again.
let barObserver = null;
function makeRoom(banner) {
  const root = document.documentElement;
  const held = !!banner && !banner.hidden;
  document.body?.classList.toggle('storage-held', held);
  if (held && !barObserver && typeof ResizeObserver === 'function') {
    barObserver = new ResizeObserver(() => makeRoom(document.getElementById(BANNER_ID)));
    barObserver.observe(banner, { box: 'border-box' });
  }
  const height = held ? Math.ceil(banner.getBoundingClientRect().height) : 0;
  if (root.style.getPropertyValue('--storage-hold-height') === `${height}px`) return;
  root.style.setProperty('--storage-hold-height', `${height}px`);
  // The phone's list sheet opens under the chat header, which moved.
  try { window.dispatchEvent(new Event('resize')); } catch {}
}

function render() {
  if (typeof document === 'undefined') return;
  const banner = hold ? ensureBanner() : document.getElementById(BANNER_ID);
  if (!banner) return;
  if (!hold) {
    banner.replaceChildren();
    banner.hidden = true;
    banner.classList.remove('visible');
    makeRoom(banner);
    return;
  }
  const text = document.createElement('span');
  text.className = 'storage-hold-text';
  text.textContent = storageHoldBannerText(hold);
  const children = [text];
  if (!IS_SHARED_VIEW) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'storage-hold-check';
    button.textContent = checking ? t('common.status.checking', 'Checking…') : buttonLabel();
    button.disabled = checking;
    button.addEventListener('click', () => { void checkNow(); });
    children.push(button);
  }
  banner.replaceChildren(...children);
  banner.hidden = false;
  banner.classList.add('visible');
  makeRoom(banner);
}

function showResumed() {
  if (typeof document === 'undefined') return;
  let note = document.getElementById(RESUMED_ID);
  if (!note) {
    note = document.createElement('div');
    note.id = RESUMED_ID;
    note.setAttribute('role', 'status');
    note.setAttribute('aria-live', 'polite');
    document.body?.prepend(note);
  }
  note.textContent = t('usage.hold.resumed', 'Relay resumed');
  note.hidden = false;
  note.classList.add('visible');
  if (resumedTimer) clearTimeout(resumedTimer);
  resumedTimer = setTimeout(() => {
    resumedTimer = null;
    note.hidden = true;
    note.classList.remove('visible');
  }, RESUMED_NOTE_MS);
}

/** The hold's state (null: not held). Leaving the hold shows "Relay resumed". */
export function applyStorageHold(state) {
  const was = hold;
  hold = state && typeof state === 'object' ? { ...state } : null;
  render();
  if (was && !hold) showResumed();
}

/** The socket event: `{ held, hold, resumed? }`. */
export function applyStorageHoldEvent(payload) {
  if (!payload || typeof payload !== 'object') return;
  applyStorageHold(payload.held === true ? (payload.hold || { cause: null }) : null);
}

/** GET /api/status: `storageHold` is null or the state; a relay without the field changes nothing. */
export function applyStorageHoldFromStatus(status) {
  if (!status || typeof status !== 'object' || !('storageHold' in status)) return;
  applyStorageHold(status.storageHold || null);
}

/** "Check now and resume": the relay probes once and resumes when the write passes. */
export async function checkNow() {
  if (checking) return null;
  checking = true;
  render();
  let refused = null;
  try {
    const result = await apiFetch(STORAGE_HOLD_CHECK_PATH, {
      method: 'POST',
      body: '{}',
      onErrorResponse: async (response) => {
        try { refused = await response.json(); } catch { refused = {}; }
      },
    });
    const answer = result || refused;
    if (answer && answer.held === false) {
      checking = false;
      applyStorageHold(null);
      return answer;
    }
    if (answer?.hold) hold = { ...answer.hold };
    const why = answer?.reason ? storageHoldCauseText(answer.reason, answer.freeBytes) : t('usage.hold.noAnswer', 'the check did not answer');
    showTransientRelayNotice(t('usage.hold.stillHeld', 'Still on hold: {why}.', { why }), 6000);
    return answer;
  } finally {
    checking = false;
    render();
  }
}

export function __resetStorageHoldUiForTests() {
  hold = null;
  checking = false;
  if (resumedTimer) { clearTimeout(resumedTimer); resumedTimer = null; }
  document.getElementById(BANNER_ID)?.remove();
  document.getElementById(RESUMED_ID)?.remove();
}
