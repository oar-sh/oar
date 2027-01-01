import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';

// The shared-view flag is read once when store.js loads, so the shared case
// runs this file again in a child process with a /shared/ address.
const SHARED = process.env.PWA_INSTALL_TEST_SHARED === '1';

const dom = new JSDOM('<button id="install-btn"></button><button id="fullscreen-btn"></button>', {
  url: SHARED ? 'http://localhost/shared/abc123' : 'http://localhost/',
});
let userAgent = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0 Safari/537.36';
Object.defineProperty(dom.window.navigator, 'userAgent', { get: () => userAgent, configurable: true });
dom.window.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.CustomEvent = dom.window.CustomEvent;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const { isInstalledAppMode, updateInstallButton } = await import('./pwa-install.js');
const btn = document.getElementById('install-btn');

if (SHARED) {
  test('a shared view keeps the install button hidden and disabled', () => {
    userAgent += ' OARTray/0.1.0'; // the shared rule comes before the installed-app one
    updateInstallButton();
    assert.equal(btn.hidden, true);
    assert.equal(btn.disabled, true);
    assert.equal(btn.title, tEn('core.install.sharedUnavailable'));
  });
} else {
  test('a browser tab offers the install button', () => {
    assert.equal(isInstalledAppMode(), false);
    updateInstallButton();
    assert.equal(btn.style.display, 'inline-flex');
    assert.equal(btn.title, tEn('core.install.instructionsTitle'));
  });

  test('the OAR Tray window counts as the installed app and hides the button', () => {
    userAgent += ' OARTray/0.1.0';
    try {
      assert.equal(isInstalledAppMode(), true);
      updateInstallButton();
      assert.equal(btn.style.display, 'none');
    } finally {
      userAgent = userAgent.replace(' OARTray/0.1.0', '');
    }
    userAgent += ' NotOARTray/1';
    try {
      assert.equal(isInstalledAppMode(), false);
    } finally {
      userAgent = userAgent.replace(' NotOARTray/1', '');
    }
  });

  test('the shared-view rule is unchanged', () => {
    execFileSync(process.execPath, [fileURLToPath(import.meta.url)], {
      env: { ...process.env, PWA_INSTALL_TEST_SHARED: '1' },
      stdio: 'pipe',
    });
  });
}
