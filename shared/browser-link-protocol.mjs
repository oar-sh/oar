// Browser link: the wire protocol between the relay and the browser extension
// that links a Chrome profile to it (pairing, the loopback socket, the frames),
// and the limits both sides agree on. docs/browser-link.md describes it.
//
// SDK-free, side-effect free and browser-safe (no node: imports): the
// relay_tool contract imports it, and the contract also loads in the page.
// The handshake's crypto is in server/services/browser-link-crypto.mjs.

export const BROWSER_LINK_PROTOCOL_VERSION = 1;

export const BROWSER_LINK_SOCKET_PATH = '/api/browser-link/socket';
export const BROWSER_LINK_PAIR_PATH = '/api/browser-link/pair';

// The whole handshake (socket open → challenge → hello → verified welcome).
export const BROWSER_LINK_HELLO_TIMEOUT_MS = 5_000;
// The extension pings every 20 s; a link without any frame for this long is dead.
export const BROWSER_LINK_IDLE_MS = 60_000;
// A screenshot of 25 MB is about 33 MB as base64, plus the frame around it.
export const BROWSER_LINK_MAX_FRAME_BYTES = 48 * 1024 * 1024;
// Pairing codes: memory only, single use, a new one replaces the last.
export const BROWSER_LINK_CODE_TTL_MS = 10 * 60 * 1000;
// A disconnected link counts its tabs as unshared only after this long.
export const BROWSER_LINK_UNSHARE_GRACE_MS = 30_000;

// relay_tool `timeout_ms`: what the agent may ask for, and the default.
export const BROWSER_OP_TIMEOUT_DEFAULT_MS = 60_000;
export const BROWSER_OP_TIMEOUT_MIN_MS = 1_000;
export const BROWSER_OP_TIMEOUT_MAX_MS = 300_000;
// The extension gives up after timeout_ms + 10 s and answers TIMEOUT itself;
// the relay waits a little longer so that answer arrives, and longer still
// across relays.
export const BROWSER_OP_LOCAL_GRACE_MS = 15_000;
export const BROWSER_OP_REMOTE_GRACE_MS = 20_000;
// `open` asks the person (up to 120 s + 10 s, whatever timeout_ms says).
export const BROWSER_OPEN_MIN_WAIT_MS = 135_000;

export const BROWSER_LINK_CLOSE_CODES = Object.freeze({
  protocol: 4400,
  unauthorized: 4401,
  forbidden: 4403,
  replaced: 4409,
  locked: 4429,
});

// The mode each op needs on the tab; null = no tab needed / any shared tab.
export const BROWSER_OPS = Object.freeze({
  status: null,
  tabs: null,
  open: null,
  dom: 'look',
  styles: 'look',
  layout: 'look',
  scroll: 'look',
  screenshot: 'look',
  console: 'look',
  network: 'look',
  eval: 'debug',
  cdp: 'debug',
  emulate: 'debug',
  navigate: 'debug',
  reload: 'debug',
});
export const BROWSER_OP_NAMES = Object.freeze(Object.keys(BROWSER_OPS));

// The relay's own refusals of a `browser` call. The extension's codes
// (NO_TAB, TAB_NOT_SHARED, DEBUG_MODE_REQUIRED, …) pass through unchanged.
export const BROWSER_ERROR_CODES = Object.freeze({
  offline: 'REMOTE_RELAY_BROWSER_OFFLINE',
  disabled: 'REMOTE_RELAY_BROWSER_DISABLED',
  declined: 'REMOTE_RELAY_BROWSER_DECLINED',
  ambiguous: 'REMOTE_RELAY_BROWSER_AMBIGUOUS',
  timeout: 'REMOTE_RELAY_BROWSER_TIMEOUT',
});

// The pair route's answer while the link lockout holds (with Retry-After).
export const BROWSER_LINK_LOCKED_CODE = 'BROWSER_LINK_LOCKED';

// Chrome extension ids are 32 letters a-p.
export const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;
export const BROWSER_LINK_NONCE_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;

export function extensionOrigin(extensionId) {
  return `chrome-extension://${extensionId}`;
}

/** `chrome-extension://<id>` → `<id>`, or '' for any other origin. */
export function extensionIdFromOrigin(origin) {
  const match = /^chrome-extension:\/\/([a-p]{32})$/.exec(String(origin ?? ''));
  return match ? match[1] : '';
}
