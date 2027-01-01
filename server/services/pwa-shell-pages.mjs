/**
 * The app shell the relay serves: index.html with the app config and the
 * shell version filled in, and the web app manifest scoped to the app or to a
 * shared view, named after the relay.
 *
 * createPwaShellPages(deps) binds the relay's base path, its app name and the
 * shell's files; deps are read at each call.
 * deps: { remotePath, getPwaAppName, publicDir, indexHtmlPath, manifestPath,
 *         appConfigPlaceholder, pwaVersionPlaceholder }.
 */

import fs from 'node:fs';
import { injectAppConfig } from './app-shell-config.mjs';
import { applyPwaManifestTheme } from './pwa-manifest-theme.mjs';
import { computePwaShellVersion } from './pwa-shell-version.mjs';
import { resolvePwaManifestNames } from '../../shared/pwa-app-name.mjs';
import { normalizeUiLocale, tServer } from '../i18n.mjs';
import { SOURCE_LOCALE } from '../public/app/i18n-core.mjs';

export const APP_CONFIG_PLACEHOLDER = /window\.__COPILOT_APP_CONFIG = \{ basePath: '[^']*' \};/;

export function createPwaShellPages(deps) {
  function renderIndexHtmlWithPwaVersion(appConfigOverrides = {}) {
    const appConfig = {
      basePath: deps.remotePath,
      // The sign-in forms' username (agent auth §13.2, 2a): password managers
      // keep the relay token under the relay's name. Public already through
      // the manifest; '' while the relay has none of its own.
      relayName: (() => { try { return deps.getPwaAppName(); } catch { return ''; } })(),
      ...(appConfigOverrides && typeof appConfigOverrides === 'object' ? appConfigOverrides : {}),
    };
    const version = computePwaShellVersion(deps.publicDir);
    const source = fs.readFileSync(deps.indexHtmlPath, 'utf8');
    return injectAppConfig(source, deps.appConfigPlaceholder, appConfig)
      .replace(deps.pwaVersionPlaceholder, `const __PWA_VERSION = '${version}';`);
  }

  function loadPwaManifestTemplate() {
    const fallback = {
      name: 'OAR',
      short_name: 'OAR',
      description: 'OAR — Open Agent Relay: drive your local coding agents from any browser.',
      display_override: ['standalone'],
      display: 'standalone',
      background_color: '#0d1117',
      theme_color: '#0d1117',
      icons: [
        { src: 'app-icon.svg?v=26', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
        { src: 'app-icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: 'app-icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: 'app-icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    };
    try {
      const raw = fs.readFileSync(deps.manifestPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
    return fallback;
  }

  // The description in the page's language (`?lang=`, index.html adds it);
  // the name stays the relay's. English keeps the template's.
  function manifestDescription(lang, english) {
    const locale = normalizeUiLocale(lang);
    if (!locale || locale === SOURCE_LOCALE) return english;
    return tServer(locale, 'core.manifest.description', 'OAR — Open Agent Relay: drive your local coding agents from any browser.');
  }

  function buildScopedPwaManifest({ shared = false, theme = 'dark', lang = '' } = {}) {
    const template = applyPwaManifestTheme(loadPwaManifestTemplate(), theme);
    const manifest = { ...template, description: manifestDescription(lang, template.description) };
    // The custom name must be baked into every served manifest: Android's WebAPK
    // update check re-fetches this route outside any page session, so a name the
    // route doesn't know reverts on the phone with an accept-or-uninstall prompt.
    const names = resolvePwaManifestNames(deps.getPwaAppName(), manifest.name);
    if (shared) {
      return {
        ...manifest,
        name: names.name,
        short_name: names.short_name,
        id: './__copilot_remote_shared__',
        start_url: './',
        scope: './',
        display_override: ['browser'],
        display: 'browser',
        prefer_related_applications: false,
      };
    }
    return {
      ...manifest,
      name: names.name,
      short_name: names.short_name,
      id: './__copilot_remote_pwa__',
      start_url: './',
      scope: './',
    };
  }

  return {
    renderIndexHtmlWithPwaVersion,
    loadPwaManifestTemplate,
    buildScopedPwaManifest,
  };
}
