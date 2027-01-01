// For tests only (the package does not ship it): tEn(key, params) is the
// English of a key, read from the generated en.json catalogs, so a test pins
// the text the code has without repeating it. A key that is not in any
// en.json throws, so a tEn pin also proves the key exists.
//
//   assert.equal(el.textContent, tEn('general.about.title'));
//   assert.match(text, new RegExp(escapeRe(tEn('composer.editing', { name: 'a.txt' }))));
//   tEn('explorer.files', { count: 2 })   // a plural key: the English form for count

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createTranslator } from './i18n-core.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CATALOG_ROOTS = ['server/public/app/i18n', 'server/i18n'];

let english = null;

/** Every area's en.json merged (web and server). */
export function englishCatalog(root = repoRoot) {
  if (english && root === repoRoot) return english;
  const merged = {};
  for (const base of CATALOG_ROOTS) {
    let areas = [];
    try { areas = fs.readdirSync(path.join(root, base), { withFileTypes: true }); } catch { continue; }
    for (const entry of areas) {
      if (!entry.isDirectory() || entry.name === 'dist') continue;
      try {
        Object.assign(merged, JSON.parse(fs.readFileSync(path.join(root, base, entry.name, 'en.json'), 'utf8')));
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
  }
  if (root === repoRoot) english = merged;
  return merged;
}

const translator = createTranslator('en');

/** The English text of `key` with `params` filled in; throws when no en.json has the key. */
export function tEn(key, params, { catalog = englishCatalog() } = {}) {
  if (Object.hasOwn(catalog, key)) return translator.t(key, catalog[key], params);
  const forms = {};
  for (const form of ['zero', 'one', 'other']) {
    if (Object.hasOwn(catalog, `${key}_${form}`)) forms[form] = catalog[`${key}_${form}`];
  }
  if (forms.other !== undefined) return translator.tp(key, forms, params || {});
  throw new Error(`tEn: no en.json has the key "${key}" (run pnpm run i18n:extract, or check the key)`);
}

/** Escapes a text for use inside a RegExp. */
export function escapeRe(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
