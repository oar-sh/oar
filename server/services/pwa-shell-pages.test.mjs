// The app shell and manifest builders with their real code over a temporary
// public folder: the route tests inject fakes for the builders, so what the
// relay really serves (the version and config filled in, the manifest ids)
// is checked here.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { APP_CONFIG_PLACEHOLDER, createPwaShellPages } from './pwa-shell-pages.mjs';
import { formatPwaVersionTimestamp } from './pwa-shell-version.mjs';
import { tServer } from '../i18n.mjs';
import { tEn } from '../public/app/i18n-test-helper.mjs';

// The runtime's own version placeholder (its PWA_VERSION_PLACEHOLDER).
const PWA_VERSION_PLACEHOLDER = /const __PWA_VERSION = '[^']*';/;

const INDEX_HTML = [
  '<!doctype html>',
  '<script>',
  "  window.__COPILOT_APP_CONFIG = { basePath: '' };",
  "  const __PWA_VERSION = '1';",
  '</script>',
  '',
].join('\n');

// A fixed shell time, so the version is known.
const SHELL_TIME_MS = Date.UTC(2026, 0, 2, 3, 4, 5);

function makePublicDir(t, { manifest } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwa-shell-pages-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const indexHtmlPath = path.join(dir, 'index.html');
  fs.writeFileSync(indexHtmlPath, INDEX_HTML);
  const manifestPath = path.join(dir, 'manifest.webmanifest');
  if (manifest !== undefined) fs.writeFileSync(manifestPath, typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  for (const file of fs.readdirSync(dir)) {
    fs.utimesSync(path.join(dir, file), SHELL_TIME_MS / 1000, SHELL_TIME_MS / 1000);
  }
  return { dir, indexHtmlPath, manifestPath };
}

function pagesFor(publicDir, overrides = {}) {
  const deps = {
    remotePath: '/relay',
    getPwaAppName: () => 'Relay A',
    publicDir: publicDir.dir,
    indexHtmlPath: publicDir.indexHtmlPath,
    manifestPath: publicDir.manifestPath,
    appConfigPlaceholder: APP_CONFIG_PLACEHOLDER,
    pwaVersionPlaceholder: PWA_VERSION_PLACEHOLDER,
    ...overrides,
  };
  return { deps, pages: createPwaShellPages(deps) };
}

function configIn(html) {
  const match = html.match(/window\.__COPILOT_APP_CONFIG = (\{.*\});/);
  assert.ok(match, html);
  return JSON.parse(match[1]);
}

test('index.html is served with the shell version and the app config filled in', (t) => {
  const publicDir = makePublicDir(t);
  const { pages } = pagesFor(publicDir);
  const html = pages.renderIndexHtmlWithPwaVersion({ shareMode: true });
  const version = formatPwaVersionTimestamp(SHELL_TIME_MS);
  assert.match(html, new RegExp(`\\n  const __PWA_VERSION = '${version}';\\n`));
  assert.doesNotMatch(html, /const __PWA_VERSION = '1';/);
  assert.deepEqual(configIn(html), { basePath: '/relay', relayName: 'Relay A', shareMode: true });
  assert.doesNotMatch(html, /basePath: ''/);
});

test('the version follows the newest shell file, and deps are read at each call', (t) => {
  const publicDir = makePublicDir(t);
  const { deps, pages } = pagesFor(publicDir);
  assert.match(pages.renderIndexHtmlWithPwaVersion(), new RegExp(`'${formatPwaVersionTimestamp(SHELL_TIME_MS)}'`));

  const later = SHELL_TIME_MS + 60_000;
  fs.mkdirSync(path.join(publicDir.dir, 'app'));
  const script = path.join(publicDir.dir, 'app', 'main.js');
  fs.writeFileSync(script, '');
  fs.utimesSync(script, later / 1000, later / 1000);
  deps.remotePath = '/moved';
  deps.getPwaAppName = () => 'Relay B';
  const html = pages.renderIndexHtmlWithPwaVersion();
  assert.match(html, new RegExp(`const __PWA_VERSION = '${formatPwaVersionTimestamp(later)}';`));
  assert.deepEqual(configIn(html), { basePath: '/moved', relayName: 'Relay B' });
});

test('a relay name that cannot be read leaves the config\'s name empty', (t) => {
  const publicDir = makePublicDir(t);
  const { pages } = pagesFor(publicDir, { getPwaAppName: () => { throw new Error('no settings yet'); } });
  assert.equal(configIn(pages.renderIndexHtmlWithPwaVersion()).relayName, '');
});

test('the app and the shared view get their own manifest ids, named after the relay', (t) => {
  const publicDir = makePublicDir(t, { manifest: { name: 'Template', short_name: 'T', display: 'standalone', icons: [] } });
  const { pages } = pagesFor(publicDir);

  const app = pages.buildScopedPwaManifest();
  assert.equal(app.id, './__copilot_remote_pwa__');
  assert.equal(app.start_url, './');
  assert.equal(app.scope, './');
  assert.equal(app.display, 'standalone');
  assert.equal(app.name, 'Relay A');

  const shared = pages.buildScopedPwaManifest({ shared: true });
  assert.equal(shared.id, './__copilot_remote_shared__');
  assert.equal(shared.start_url, './');
  assert.equal(shared.scope, './');
  assert.equal(shared.display, 'browser');
  assert.deepEqual(shared.display_override, ['browser']);
  assert.equal(shared.prefer_related_applications, false);
  assert.equal(shared.name, 'Relay A');
});

test('the manifest falls back to the built-in template and its name when none is set', (t) => {
  const publicDir = makePublicDir(t, { manifest: 'not json' });
  const { pages } = pagesFor(publicDir, { getPwaAppName: () => '' });
  const template = pages.loadPwaManifestTemplate();
  assert.equal(template.name, 'OAR');
  const app = pages.buildScopedPwaManifest();
  assert.equal(app.name, 'OAR');
  assert.equal(app.id, './__copilot_remote_pwa__');
});

test('the manifest description follows the lang of the request; English and unknown langs keep the template', (t) => {
  const description = tEn('core.manifest.description');
  const publicDir = makePublicDir(t, { manifest: { name: 'Template', short_name: 'T', description, display: 'standalone', icons: [] } });
  const { pages } = pagesFor(publicDir);
  assert.equal(pages.buildScopedPwaManifest().description, description);
  assert.equal(pages.buildScopedPwaManifest({ lang: 'en' }).description, description);
  assert.equal(pages.buildScopedPwaManifest({ lang: 'xx-YY' }).description, description);
  assert.equal(pages.buildScopedPwaManifest({ lang: 'de' }).description, tServer('de', 'core.manifest.description', description));
  assert.equal(pages.buildScopedPwaManifest({ shared: true, lang: 'ja' }).description, tServer('ja', 'core.manifest.description', description));
  assert.equal(pages.buildScopedPwaManifest().name, 'Relay A', 'the name stays the relay name');

  const shipped = JSON.parse(fs.readFileSync(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'));
  assert.equal(shipped.description, description, 'the shipped manifest carries the English of the catalog');
});
