import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const indexPath = fileURLToPath(new URL('./public/index.html', import.meta.url));
const workerPath = fileURLToPath(new URL('./public/sw.js', import.meta.url));
const indexSource = fs.readFileSync(indexPath, 'utf8');
const workerSource = fs.readFileSync(workerPath, 'utf8');

test('activates the versioned service worker before importing the app module', () => {
  assert.match(indexSource, /await __activateCurrentPwaShell\(\);/);
  assert.match(indexSource, /navigator\.serviceWorker\.register\(/);
  assert.match(indexSource, /updateViaCache: 'none'/);
  assert.match(indexSource, /if \(__IS_SHARED_ROUTE && !navigator\.serviceWorker\.controller\) return;/);
  assert.match(indexSource, /await __recoverStalePwaShell\(scopeRoot, waitLeft\)/);
  assert.match(indexSource, /registration\.unregister\(\)/);
  assert.match(indexSource, /window\.location\.reload\(\)/);
  assert.match(indexSource, /if \(!hadController\) return;/);
  assert.match(indexSource, /return import\(`\$\{__APP_BASE\}\/app\/bootstrap\.js\?\$\{__PWA_BUST\}\$\{recoverySuffix\}`\);/);
});

test('waits on the service worker for a bounded time, and never for a first install', () => {
  assert.match(indexSource, /const __PWA_INSTALL_WAIT_MS = 15000;/);
  assert.match(indexSource, /if \(!hadController\) \{\s*await __withinPwaInstallWait\(registering, waitLeft\(\)\);\s*return;\s*\}/);
  assert.match(indexSource, /const updated = await __withinPwaInstallWait\(registering\.then\(\(registration\) => registration\.update\(\)\), waitLeft\(\)\);\s*if \(!updated\) return;/);
});

test('the update and the take-over after it share one deadline', () => {
  assert.match(indexSource, /const waitEndsAt = Date\.now\(\) \+ __PWA_INSTALL_WAIT_MS;/);
  assert.match(indexSource, /const takeoverWait = Math\.min\(__PWA_TAKEOVER_WAIT_MS, waitLeft\(\)\);/);
  assert.match(indexSource, /timeoutTimer = setTimeout\(finish, takeoverWait\);/);
  // Only the take-over's own limit running out recovers (one reload); the shared deadline does not.
  assert.match(indexSource, /if \(takeoverWait < __PWA_TAKEOVER_WAIT_MS\) return;\s*await __recoverStalePwaShell\(scopeRoot, waitLeft\);/);
  // Its unregister gets what is left of that deadline, and the page reloads
  // only after it settled (pwa-shell-recovery.test.mjs runs every path).
  assert.match(indexSource, /const settled = await __withinPwaInstallWait\(unregistering\.catch\(\(\) => \{\}\), waitLeft\(\)\);\s*if \(!settled\) return;/);
});

test('serves application modules network-first to prevent mixed release graphs', () => {
  assert.match(workerSource, /function isApplicationModuleRequest\(url\)/);
  assert.match(workerSource, /if \(isApplicationModuleRequest\(url\) \|\| isLocaleBundleRequest\(url\)\) \{\s*event\.respondWith\(networkFirst\(request, request\.url\)\);/);
});

test('serves the language bundles network-first, so a deploy that only changes texts is not stale', () => {
  assert.match(workerSource, /function isLocaleBundleRequest\(url\) \{\s*if \(!url\.pathname\.startsWith\(`\$\{REGISTRATION_SCOPE_PATH\}app\/i18n\/dist\/`\)\) return false;\s*return \/\\\.json\$\/i\.test\(url\.pathname\);/);
});
