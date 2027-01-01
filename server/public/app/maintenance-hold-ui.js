// The maintenance hold, as every device sees it: a row in the app-wide
// pending-action banner ("Held for planned maintenance until idle, since
// HH:MM, by pipeline X") with "Release now", the owner's last word on it.
//
// The state comes from the socket (`relay_maintenance_hold`) and from GET
// /api/status (`maintenanceHold`: null or the state), so a reload or a client
// that missed the event shows it too. host-suspend-ui.js renders the banner
// and asks this module for its row.

import { IS_SHARED_VIEW, showTransientRelayNotice } from './store.js';
import { apiFetch } from './api-client.js';
import { fmtDate, t } from './i18n-core.mjs';

export const MAINTENANCE_HOLD_SOCKET_EVENT = 'relay_maintenance_hold';
export const MAINTENANCE_HOLD_RELEASE_PATH = '/api/relay/maintenance-hold/release';

let hold = null;
let releasing = false;
let rerender = () => {};

/** host-suspend-ui.js names how the banner is drawn again. */
export function setMaintenanceHoldRender(fn) {
  rerender = typeof fn === 'function' ? fn : () => {};
}

export function getMaintenanceHold() {
  return hold;
}

/** "HH:MM" of an ISO time in the device's zone and the page's language; '' when it is no time. */
export function maintenanceHoldClock(iso, format = (date) => fmtDate(date, { hour: '2-digit', minute: '2-digit', hour12: false })) {
  const at = Date.parse(String(iso || ''));
  if (!Number.isFinite(at)) return '';
  try { return String(format(new Date(at)) || ''); } catch { return ''; }
}

/** The banner line for a hold's state; '' when there is none. */
export function maintenanceHoldBannerText(state, format) {
  if (!state || typeof state !== 'object') return '';
  const pipeline = String(state.by?.pipeline || '').trim();
  // The pipeline's name stays as its author wrote it.
  const by = pipeline ? t('bots.hold.byPipeline', ', by pipeline {pipeline}', { pipeline }) : '';
  const since = maintenanceHoldClock(state.since, format);
  const sinceText = since ? t('bots.hold.since', ', since {time}', { time: since }) : '';
  if (state.phase === 'rebooting') return t('bots.hold.rebooting', 'Rebooting the host for planned maintenance{by}…', { by });
  if (state.phase === 'idle') {
    const until = maintenanceHoldClock(state.until, format);
    if (until) return t('bots.hold.idleUntil', 'Held for planned maintenance: idle, the host may reboot until {time}{since}{by}', { time: until, since: sinceText, by });
    return t('bots.hold.idle', 'Held for planned maintenance: idle, the host may reboot{since}{by}', { since: sinceText, by });
  }
  return t('bots.hold.held', 'Held for planned maintenance until idle{since}{by}', { since: sinceText, by });
}

/** The banner's row for the hold, or null when the relay is not held. */
export function maintenanceHoldRow() {
  if (!hold || typeof document === 'undefined') return null;
  const row = document.createElement('div');
  row.className = 'pending-action-row';
  row.dataset.pending = 'maintenance-hold';
  const label = document.createElement('span');
  label.className = 'pending-action-text';
  label.textContent = `🛠️ ${maintenanceHoldBannerText(hold)}`;
  row.appendChild(label);
  if (!IS_SHARED_VIEW && hold.phase !== 'rebooting') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'relay-toast-action pending-action-cancel';
    button.textContent = releasing ? t('bots.hold.releasing', 'Releasing…') : t('bots.hold.release', 'Release now');
    button.disabled = releasing;
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      void releaseMaintenanceHold();
    });
    row.appendChild(button);
  }
  return row;
}

/** The hold's state (null: not held). */
export function applyMaintenanceHold(state) {
  hold = state && typeof state === 'object' ? { ...state } : null;
  rerender();
}

/** The socket event: `{ held, hold }`. */
export function applyMaintenanceHoldEvent(payload) {
  if (!payload || typeof payload !== 'object') return;
  applyMaintenanceHold(payload.held === true ? (payload.hold || {}) : null);
}

/** GET /api/status: `maintenanceHold` is null or the state; a relay without the field changes nothing. */
export function applyMaintenanceHoldFromStatus(status) {
  if (!status || typeof status !== 'object' || !('maintenanceHold' in status)) return;
  applyMaintenanceHold(status.maintenanceHold || null);
}

/** "Release now": the relay ends the hold at once and takes up its work again. */
export async function releaseMaintenanceHold() {
  if (releasing) return null;
  releasing = true;
  rerender();
  let refused = false;
  try {
    const result = await apiFetch(MAINTENANCE_HOLD_RELEASE_PATH, {
      method: 'POST',
      body: '{}',
      onErrorResponse: async () => { refused = true; },
    });
    if (result?.ok && !refused) {
      hold = result.hold && typeof result.hold === 'object' ? { ...result.hold } : null;
      showTransientRelayNotice(result.released ? t('bots.hold.released', 'Maintenance hold released.') : t('bots.hold.notHeld', 'The relay was not held.'), 4000);
      return result;
    }
    showTransientRelayNotice(t('bots.hold.releaseFailed', 'Could not release the maintenance hold.'), 6000);
    return result || null;
  } finally {
    releasing = false;
    rerender();
  }
}

export function __resetMaintenanceHoldUiForTests() {
  hold = null;
  releasing = false;
}
