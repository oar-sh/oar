import { BASE, IS_SHARED_VIEW, showTransientRelayNotice } from './store.js';
import { loadPwaAppNameSetting, updatePwaAppNameSetting } from './api-client.js';
import { notifyHeaderActionsChanged } from './header-priority-actions.mjs';
import { t } from './i18n-core.mjs';

const THEME_COLOR_BASE = '#0d1117';
const THEME_COLOR_IMMERSIVE = '#161b22';
// Legacy per-browser storage of the app name; kept only so adoptLegacyPwaAppName
// can move an existing value to the server once. The name itself now lives in
// app_settings and is served by /manifest.webmanifest.
const PWA_APP_NAME_STORAGE_KEY = 'copilot_pwa_app_name';
const INSTALLED_DISPLAY_MODE_QUERIES = ['(display-mode: standalone)', '(display-mode: fullscreen)'];

let deferredInstallPrompt = null;
let pendingInstalledFullscreenGesture = false;
let pwaAppName = '';
// Monotonic sequence so overlapping loads/saves resolve latest-wins: a stale
// background GET must never repaint over a just-saved name, and a second edit
// must never be dropped in favor of an older in-flight save.
let pwaAppNameRequestSeq = 0;
let pwaAppNameSavesInFlight = 0;

function matchesDisplayMode(query) {
  try {
    return !!window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

export function isInstalledAppMode() {
  const standalone = matchesDisplayMode('(display-mode: standalone)');
  const minimalUi = matchesDisplayMode('(display-mode: minimal-ui)');
  const launchedFromAndroidApp = String(document.referrer || '').startsWith('android-app://');
  // The OAR Tray window adds " OARTray/<version>" to its user agent.
  const trayWindow = /\bOARTray\//.test(String(window.navigator.userAgent || ''));
  return (
    window.navigator.standalone === true
    || trayWindow
    || launchedFromAndroidApp
    || standalone
    || minimalUi
  );
}

function isDisplayModeFullscreen() {
  return matchesDisplayMode('(display-mode: fullscreen)');
}

function isBrowserFullscreenMode() {
  return !!document.fullscreenElement;
}

function shouldUseImmersiveTopLayout() {
  return isDisplayModeFullscreen() || isBrowserFullscreenMode();
}

function syncThemeColor(immersive) {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) return;
  // Day mode keeps the white the head script (and a Theme change) set.
  if (document.documentElement.getAttribute('data-theme') === 'light') {
    meta.setAttribute('content', '#ffffff');
    return;
  }
  meta.setAttribute('content', immersive ? THEME_COLOR_IMMERSIVE : THEME_COLOR_BASE);
}

export function syncInstalledAppUiState() {
  const installed = isInstalledAppMode();
  const immersive = shouldUseImmersiveTopLayout();
  document.body.classList.toggle('installed-app', installed);
  document.body.classList.toggle('immersive-top', immersive);
  syncThemeColor(immersive);
}

function canToggleFullscreen() {
  return !!document.documentElement.requestFullscreen || !!document.fullscreenElement;
}

async function ensureInstalledAppFullscreen(options = {}) {
  syncInstalledAppUiState();
  if (!isInstalledAppMode()) {
    return false;
  }
  if (isDisplayModeFullscreen() || document.fullscreenElement) {
    return true;
  }
  if (!canToggleFullscreen()) return false;
  if (!options.userGesture) return false;
  try {
    await document.documentElement.requestFullscreen();
    return true;
  } catch {
    return false;
  } finally {
    updateInstallButton();
    updateFullscreenButton();
  }
}

function shouldQueueInstalledFullscreen() {
  return isInstalledAppMode()
    && window.matchMedia('(max-width: 680px)').matches
    && canToggleFullscreen()
    && !document.fullscreenElement;
}

function queueInstalledFullscreenGesture() {
  pendingInstalledFullscreenGesture = shouldQueueInstalledFullscreen();
}

function consumeInstalledFullscreenGesture() {
  if (!pendingInstalledFullscreenGesture || !shouldQueueInstalledFullscreen()) return;
  pendingInstalledFullscreenGesture = false;
  ensureInstalledAppFullscreen({ userGesture: true }).catch(() => {
    pendingInstalledFullscreenGesture = true;
  });
}

function initInstalledFullscreenGestureBridge() {
  if (window.__installedFullscreenGestureBridgeBound) return;
  window.__installedFullscreenGestureBridgeBound = true;
  const consume = () => consumeInstalledFullscreenGesture();
  document.addEventListener('pointerdown', consume, true);
  document.addEventListener('keydown', consume, true);
  window.addEventListener('pageshow', () => {
    queueInstalledFullscreenGesture();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      queueInstalledFullscreenGesture();
    }
  });
}

function getInstallHelpMessage() {
  const ua = String(navigator.userAgent || '').toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) {
    return t('core.install.helpIos', 'To install on iPhone/iPad: open this page in Safari, tap Share, then choose "Add to Home Screen".');
  }
  if (/android/.test(ua)) {
    return t('core.install.helpAndroid', 'To install on Android: open the browser menu (⋮) and choose "Install app" or "Add to Home screen". If Chrome says the app is already installed, open it from your launcher or uninstall the old copy first.');
  }
  return t('core.install.helpOther', 'To install: open your browser menu and choose "Install app" or "Add to Home screen".');
}

export function updateInstallButton() {
  const btn = document.getElementById('install-btn');
  if (!btn) return;
  if (IS_SHARED_VIEW) {
    btn.disabled = true;
    btn.hidden = true;
    btn.setAttribute('aria-disabled', 'true');
    btn.title = t('core.install.sharedUnavailable', 'PWA install is unavailable for shared conversations');
    return;
  }
  syncInstalledAppUiState();

  if (isInstalledAppMode()) {
    btn.style.display = 'none';
    return;
  }

  const title = deferredInstallPrompt ? t('core.install.installTitle', 'Install app to home screen') : t('core.install.instructionsTitle', 'Show install instructions');
  btn.textContent = '⬇';
  btn.style.display = 'inline-flex';
  btn.title = title;
}

export async function promptInstallApp() {
  if (IS_SHARED_VIEW) return;
  if (!deferredInstallPrompt) {
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  if (deferredInstallPrompt) {
    try {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice.catch(() => null);
      if (choice?.outcome === 'accepted') {
        showTransientRelayNotice(t('core.install.accepted', 'Install accepted. The app will appear on your home screen.'));
      }
    } finally {
      deferredInstallPrompt = null;
      updateInstallButton();
    }
    return;
  }

  alert(getInstallHelpMessage());
}

export function initInstallButton() {
  if (IS_SHARED_VIEW) {
    updateInstallButton();
    return;
  }
  if (window.__installButtonBound) {
    updateInstallButton();
    initInstalledFullscreenGestureBridge();
    queueInstalledFullscreenGesture();
    ensureInstalledAppFullscreen().catch(() => {});
    return;
  }
  window.__installButtonBound = true;
  initInstalledFullscreenGestureBridge();

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    updateInstallButton();
    updateFullscreenButton();
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    updateInstallButton();
    updateFullscreenButton();
    queueInstalledFullscreenGesture();
    ensureInstalledAppFullscreen().catch(() => {});
    showTransientRelayNotice(t('core.install.installed', 'App installed.'));
  });

  window.addEventListener('resize', () => {
    updateInstallButton();
    updateFullscreenButton();
  }, { passive: true });

  for (const query of INSTALLED_DISPLAY_MODE_QUERIES) {
    const media = window.matchMedia(query);
    if (media && typeof media.addEventListener === 'function') {
      media.addEventListener('change', () => {
        updateInstallButton();
        updateFullscreenButton();
        queueInstalledFullscreenGesture();
        ensureInstalledAppFullscreen().catch(() => {});
      });
    }
  }

  updateInstallButton();
  updateFullscreenButton();
  queueInstalledFullscreenGesture();
  ensureInstalledAppFullscreen().catch(() => {});
}

export async function toggleFullscreen() {
  if (isInstalledAppMode()) {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      ensureInstalledAppFullscreen({ userGesture: true }).catch(() => {});
    }
    return;
  }
  if (!canToggleFullscreen()) return;
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await document.documentElement.requestFullscreen();
    }
  } catch {
  } finally {
    updateInstallButton();
    updateFullscreenButton();
  }
}

export function updateFullscreenButton() {
  const btn = document.getElementById('fullscreen-btn');
  if (!btn) return;
  syncInstalledAppUiState();
  // The header's priority+ pass (header-priority-actions.mjs) places the
  // button or its ︙ twin; this only says whether fullscreen is offered at
  // all (data-header-available) and keeps both labels current.
  const twin = document.getElementById('chat-menu-fullscreen');
  const offer = (available) => {
    const next = available ? '1' : '0';
    btn.style.display = '';
    if (!available) btn.hidden = true;
    if (btn.dataset.headerAvailable !== next) {
      btn.dataset.headerAvailable = next;
      notifyHeaderActionsChanged();
    }
  };
  if (isInstalledAppMode() || isDisplayModeFullscreen()) {
    offer(false);
    return;
  }

  const mobile = window.matchMedia('(max-width: 680px)').matches;
  if (!mobile) {
    offer(false);
    return;
  }

  const full = !!document.fullscreenElement;
  const supported = canToggleFullscreen();
  const wasDisabled = btn.disabled;
  btn.disabled = !supported;
  // The ︙ twin is disabled with the button (chat-actions-menu-state.mjs reads
  // btn.disabled) and says why.
  const notSupported = t('core.fullscreen.notSupported', 'Fullscreen not supported on this browser');
  if (twin) twin.title = supported ? '' : notSupported;
  if (wasDisabled !== btn.disabled) notifyHeaderActionsChanged();

  if (full) {
    btn.textContent = '⤢';
    btn.title = t('core.fullscreen.exit', 'Exit fullscreen');
    if (twin) twin.textContent = `⤢ ${t('core.fullscreen.exit', 'Exit fullscreen')}`;
  } else {
    btn.textContent = '⛶';
    btn.title = isInstalledAppMode()
      ? (supported ? t('core.fullscreen.enterInstalled', 'Enter fullscreen (recommended for installed app)') : notSupported)
      : (supported ? t('core.fullscreen.enter', 'Enter fullscreen') : notSupported);
    if (twin) twin.textContent = `⛶ ${t('core.fullscreen.menu', 'Fullscreen')}`;
  }
  offer(true);
}

export function initFullscreenButton() {
  const syncFullscreenUi = () => {
    updateInstallButton();
    updateFullscreenButton();
  };
  document.addEventListener('fullscreenchange', syncFullscreenUi);
  window.addEventListener('resize', syncFullscreenUi);
  for (const query of INSTALLED_DISPLAY_MODE_QUERIES) {
    const media = window.matchMedia(query);
    if (media && typeof media.addEventListener === 'function') {
      media.addEventListener('change', syncFullscreenUi);
    }
  }
  updateFullscreenButton();
}

// The app name is stored on the relay and baked into /manifest.webmanifest by
// the server, so every manifest fetch — including Android's out-of-page WebAPK
// update checks — sees the same name. The client only edits the setting.
// Settings shows it as "Relay name": it is also the name paired relays know
// this one by (and mention it by).

function paintPwaAppNameInput() {
  const input = document.getElementById('pwa-app-name-input');
  if (!input) return;
  // Don't clobber typing when a background refresh lands mid-edit.
  if (document.activeElement === input) return;
  input.value = pwaAppName;
}

export function syncPwaAppNameInput() {
  paintPwaAppNameInput();
  const seq = ++pwaAppNameRequestSeq;
  void loadPwaAppNameSetting().then((result) => {
    if (seq !== pwaAppNameRequestSeq) return; // superseded by a newer load/save
    if (!result || typeof result.appName !== 'string') return;
    pwaAppName = result.appName;
    paintPwaAppNameInput();
  });
}

/** The relay name as this page last read or saved it ('' for none). */
export function currentPwaAppName() {
  return pwaAppName;
}

/** True while this page's own rename is on its way to the relay. */
export function isPwaAppNameSaveInFlight() {
  return pwaAppNameSavesInFlight > 0;
}

export async function updatePwaAppName(rawValue) {
  const seq = ++pwaAppNameRequestSeq;
  pwaAppNameSavesInFlight += 1;
  let result;
  try {
    result = await updatePwaAppNameSetting(rawValue);
  } finally {
    pwaAppNameSavesInFlight -= 1;
  }
  if (!result || typeof result.appName !== 'string') {
    alert(t('core.relayName.updateFailed', 'Failed to update the relay name.'));
    if (seq === pwaAppNameRequestSeq) paintPwaAppNameInput();
    return;
  }
  // The rename is saved whatever came in meanwhile (a newer edit, or a read
  // the relay's own announcement of it started): say so either way. Only the
  // field is left to whichever request is newest.
  if (seq === pwaAppNameRequestSeq) {
    pwaAppName = result.appName;
    paintPwaAppNameInput();
  }
  showTransientRelayNotice(result.appName
    ? t('core.relayName.updated', 'Relay name updated to "{name}".', { name: result.appName })
    : t('core.relayName.reset', 'Relay name reset to default.'));
  // The same name is what paired relays see (GET /api/relay/identity); the
  // Relays tab re-reads it, including the host-name fallback for an empty one.
  window.dispatchEvent(new CustomEvent('oar:relay-name-changed', { detail: { name: result.appName } }));
}

/**
 * One-time move of a legacy per-browser name into the relay's settings. The
 * key is removed whether the value is adopted or the server already has a
 * name — either way it is dead weight; only a network/auth failure keeps it
 * so the next boot can retry.
 */
export async function adoptLegacyPwaAppName() {
  if (IS_SHARED_VIEW) return;
  let stored = '';
  try {
    stored = String(localStorage.getItem(PWA_APP_NAME_STORAGE_KEY) || '').trim();
  } catch {
    return;
  }
  if (!stored) return;
  // A legacy over-long value would 400 forever; best-effort truncate instead.
  if (stored.length > 60) stored = stored.slice(0, 60).trim();
  const seq = ++pwaAppNameRequestSeq;
  const current = await loadPwaAppNameSetting();
  if (!current || typeof current.appName !== 'string') return; // offline/unauthed: retry next boot
  let adoptedName = current.appName;
  if (!current.appName) {
    const adopted = await updatePwaAppNameSetting(stored);
    if (!adopted || typeof adopted.appName !== 'string') return; // POST failed: keep the key
    adoptedName = adopted.appName;
  }
  try { localStorage.removeItem(PWA_APP_NAME_STORAGE_KEY); } catch {}
  if (seq !== pwaAppNameRequestSeq) return; // the user already edited; their state wins
  pwaAppName = adoptedName;
  paintPwaAppNameInput();
}

// The service worker's own notifications ("Sign it out", "Signed out, open
// OAR") in this page's language: the worker cannot read the Language setting,
// so the page posts it these texts, and sw.js keeps them for its next start.
export const SW_TEXTS_MESSAGE = 'oar-sw-texts';

export function serviceWorkerTexts() {
  return {
    signOutAction: t('core.sw.signOutAction', 'Sign it out'),
    newBrowserSignedOut: t('core.sw.newBrowserSignedOut', 'The new browser was signed out. Open Settings → Security to check the others.'),
    alreadySignedOut: t('core.sw.alreadySignedOut', 'That browser was already signed out.'),
    signedOut: t('core.sw.signedOut', 'Signed out, open OAR'),
  };
}

let serviceWorkerTextsBound = false;

/** Posts serviceWorkerTexts() to the active worker, and again to a new one that takes over. */
export function postServiceWorkerTexts(container = navigator.serviceWorker) {
  if (!container?.ready) return;
  const post = () => {
    void Promise.resolve(container.ready).then((registration) => {
      registration?.active?.postMessage({ type: SW_TEXTS_MESSAGE, texts: serviceWorkerTexts() });
    }).catch(() => {});
  };
  post();
  if (!serviceWorkerTextsBound && typeof container.addEventListener === 'function') {
    serviceWorkerTextsBound = true;
    container.addEventListener('controllerchange', post);
  }
}

export function registerPwaShell() {
  if (IS_SHARED_VIEW) return;
  if (!('serviceWorker' in navigator)) return;
  const scopeBase = BASE;
  const scopeRoot = `${scopeBase}/`;
  const pwaVersion = String(window.__COPILOT_PWA_VERSION || '0').trim() || '0';
  return navigator.serviceWorker.register(`${scopeBase}/sw.js?v=${encodeURIComponent(pwaVersion)}`, { scope: scopeRoot, updateViaCache: 'none' })
    .then((registration) => {
      postServiceWorkerTexts();
      return registration;
    })
    .catch(() => {});
}
