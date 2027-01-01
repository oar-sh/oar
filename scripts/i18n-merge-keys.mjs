#!/usr/bin/env node
// pnpm run i18n:merge-keys --to <key> --from <key> [--from <key> …] [--pick <lang>=<key>] [--dry-run]
//
// Merges keys with the same English into one (I18N-CLEAN-DEDUP): it rewrites
// the literal key of every t / tp / tHtml / tServer / tpServer call, tEn pin
// and data-i18n* attribute, moves the translations into the target area's
// catalogs, removes the old keys, moves their dataKeys entries and writes
// en.json and the bundles again. It refuses, and changes nothing, when the
// English or the kind differs, when a language's translations differ and no
// --pick names the one to keep, or when a key is used in a way it cannot
// rewrite (a key built at run time, a dynamicKeys prefix, the key as a
// string outside a call); it lists those for hand work. The target's prefix
// names its area: common.* for the app, serverCommon.* for the relay's own
// texts (server/i18n/common/; the area is added to areas.mjs when missing).
// Not shipped.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AREAS_FILE, LANGS, REPO_ROOT, buildEnglish, callArguments, canonicalCatalogText, catalogDir, extractRepo, keyProblem,
  loadAreas, matchesKeyGlob, readCatalogs, splitPluralKey, tokenize, writeEnglish,
} from './i18n-tools.mjs';

export const SERVER_COMMON = Object.freeze({
  id: 'S-COMMON', key: 'serverCommon', dir: 'common', title: 'shared relay texts (i18n)', side: 'server',
  status: 'converted', translated: [], dynamicKeys: [], files: [],
});
// The added area translates what its first keys' areas translate.
const serverCommonLine = (translated) => `  { id: 'S-COMMON', key: 'serverCommon', dir: 'common', title: 'shared relay texts (i18n)', side: 'server', status: 'converted', translated: [${translated.map((lang) => `'${lang}'`).join(', ')}], dynamicKeys: [], files: [] },\n`;
const translatedOf = (area) => [...(area.translated || [])].map((lang) => String(lang).toLowerCase()).sort().join(', ') || 'none';

// The calls whose key argument is rewritten, and its index.
const KEY_CALLS = Object.freeze({ t: 0, tp: 0, tHtml: 0, tServer: 1, tpServer: 1, tEn: 0 });
const SKIP = new Set(['node_modules', '.git', 'dist', 'data', 'logs', 'backups', 'uploads', 'vendor', 'coverage']);
const PLURAL_FORMS = ['zero', 'one', 'two', 'few', 'many', 'other'];

function walk(root, dir, out) {
  let entries = [];
  try { entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIP.has(entry.name)) continue;
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(root, rel, out);
    else if (/\.(mjs|js|html)$/.test(entry.name)) out.push(rel);
  }
}

/** Every code, test and markup file of the tree, sorted. */
export function mergeScanFiles(root) {
  const out = [];
  walk(root, '', out);
  return out.sort();
}

const lineAt = (source, index) => source.slice(0, index).split('\n').length;

/** The raw span of a one-token literal key in `source`, or null when it is not plain. */
function literalSpan(source, token, key) {
  const at = token.type === 'tpl' ? token.start - 1 : token.start;
  const quote = source[at];
  if (!['"', "'", '`'].includes(quote)) return null;
  return source.slice(at, at + key.length + 2) === `${quote}${key}${quote}` ? { at, quote } : null;
}

/**
 * The edits of one JavaScript file: `rewrites` [{ at, length, text, line, fn }],
 * `hand` the places it cannot rewrite.
 */
export function jsEdits(source, file, renames) {
  const { tokens } = tokenize(source);
  const rewrites = [];
  const hand = [];
  const used = new Set();
  const pluralNames = new Map();
  for (const [from] of renames) for (const form of PLURAL_FORMS) pluralNames.set(`${from}_${form}`, from);
  for (let k = 0; k < tokens.length - 1; k += 1) {
    const token = tokens[k];
    if (token.type !== 'id' || !Object.hasOwn(KEY_CALLS, token.value)) continue;
    const next = tokens[k + 1];
    if (next.type !== 'punct' || next.value !== '(') continue;
    const prev = tokens[k - 1];
    if (prev && ((prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) || (prev.type === 'id' && prev.value === 'function'))) continue;
    const arg = callArguments(tokens, k + 1).args[KEY_CALLS[token.value]];
    if (!arg?.length) continue;
    if (arg.length === 1 && (arg[0].type === 'str' || arg[0].type === 'tpl') && renames.has(arg[0].value)) {
      const from = arg[0].value;
      const span = literalSpan(source, arg[0], from);
      if (!span) { hand.push(`${file}:${arg[0].line}: ${token.value}() names ${from} with an escape: rewrite by hand`); continue; }
      used.add(arg[0]);
      rewrites.push({ at: span.at, length: from.length + 2, text: `${span.quote}${renames.get(from)}${span.quote}`, line: arg[0].line, fn: token.value, from });
    } else if (arg[0].type === 'tplStart') {
      const prefix = arg[0].value;
      for (const [from] of renames) {
        if (prefix && from.startsWith(prefix)) hand.push(`${file}:${arg[0].line}: ${token.value}(\`${prefix}\${…}\`) may build ${from} at run time: rewrite by hand`);
      }
    }
  }
  for (const token of tokens) {
    if ((token.type !== 'str' && token.type !== 'tpl') || used.has(token)) continue;
    const from = renames.has(token.value) ? token.value : pluralNames.get(token.value);
    if (from) hand.push(`${file}:${token.line}: '${token.value}' outside a t*() or tEn() key argument: rewrite by hand`);
  }
  return { rewrites, hand };
}

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The edits of one HTML file: the data-i18n, data-i18n-html and data-i18n-attr keys. */
export function htmlEdits(source, file, renames) {
  const rewrites = [];
  const hand = [];
  const attr = /(data-i18n(?:-html|-attr)?)(\s*=\s*)(["'])([^"']*)\3/g;
  const covered = [];
  for (const match of source.matchAll(attr)) {
    const [whole, name, eq, , value] = match;
    const start = match.index + name.length + eq.length + 1;
    covered.push([match.index, match.index + whole.length]);
    if (name === 'data-i18n-attr') {
      let offset = 0;
      for (const item of value.split(';')) {
        const colon = item.indexOf(':');
        const key = colon > 0 ? item.slice(colon + 1).trim() : '';
        if (renames.has(key)) {
          const at = start + offset + item.indexOf(key, colon);
          rewrites.push({ at, length: key.length, text: renames.get(key), line: lineAt(source, at), fn: name, from: key });
        }
        offset += item.length + 1;
      }
    } else if (renames.has(value)) {
      rewrites.push({ at: start, length: value.length, text: renames.get(value), line: lineAt(source, start), fn: name, from: value });
    }
  }
  for (const [from] of renames) {
    for (const match of source.matchAll(new RegExp(`(?<![\\w.])${escapeRe(from)}(?![\\w.])`, 'g'))) {
      if (!covered.some(([a, b]) => match.index >= a && match.index < b)) hand.push(`${file}:${lineAt(source, match.index)}: ${from} outside a data-i18n* attribute: rewrite by hand`);
    }
  }
  return { rewrites, hand };
}

function applyEdits(source, rewrites) {
  let out = source;
  for (const edit of [...rewrites].sort((a, b) => b.at - a.at)) out = out.slice(0, edit.at) + edit.text + out.slice(edit.at + edit.length);
  return out;
}

/** The catalog keys of `key` in a catalog: itself, or its plural forms. */
function unitOf(catalog, key, plural) {
  if (!catalog) return undefined;
  if (!plural) return typeof catalog[key] === 'string' ? catalog[key] : undefined;
  const forms = {};
  for (const form of PLURAL_FORMS) if (typeof catalog[`${key}_${form}`] === 'string') forms[form] = catalog[`${key}_${form}`];
  return Object.keys(forms).length ? forms : undefined;
}

function putUnit(catalog, key, plural, unit) {
  if (!plural) catalog[key] = unit;
  else for (const [form, text] of Object.entries(unit)) catalog[`${key}_${form}`] = text;
}

function dropUnit(catalog, key, plural) {
  let dropped = false;
  for (const name of plural ? PLURAL_FORMS.map((form) => `${key}_${form}`) : [key]) {
    if (Object.hasOwn(catalog, name)) { delete catalog[name]; dropped = true; }
  }
  return dropped;
}

const show = (unit) => (typeof unit === 'string' ? JSON.stringify(unit) : JSON.stringify(unit));

/** The areas.mjs text with `key` taken out of one dataKeys list, or null when it is not there as a plain entry. */
function withoutDataKey(text, key) {
  for (const pattern of [new RegExp(`'${escapeRe(key)}',[ \\t]?`), new RegExp(`,\\s*'${escapeRe(key)}'`), new RegExp(`'${escapeRe(key)}'`)]) {
    if (pattern.test(text)) return text.replace(pattern, '');
  }
  return null;
}

/** The areas.mjs text with `key` added to the dataKeys of area `areaKey`. */
function withDataKey(text, areaKey, key) {
  const at = text.indexOf(`key: '${areaKey}'`);
  if (at < 0) return null;
  const end = (() => { const next = text.indexOf('\n  { id:', at); return next < 0 ? text.length : next; })();
  const entry = text.slice(at, end);
  const list = entry.indexOf('dataKeys: [');
  if (list >= 0) {
    const insert = at + list + 'dataKeys: ['.length;
    const empty = text[insert] === ']';
    return `${text.slice(0, insert)}'${key}'${empty ? '' : ', '}${text.slice(insert)}`;
  }
  const files = entry.indexOf('files: [');
  if (files < 0) return null;
  return `${text.slice(0, at + files)}dataKeys: ['${key}'], ${text.slice(at + files)}`;
}

function withServerCommon(text, translated) {
  const close = text.lastIndexOf('\n]);');
  if (close < 0) return null;
  return `${text.slice(0, close + 1)}${serverCommonLine(translated)}${text.slice(close + 1)}`;
}

async function importAreas(text) {
  const { AREAS } = await import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`);
  return AREAS;
}

/**
 * The merge, planned: { ok, refusals, hand, lines, writes } where writes is
 * Map(relative file → new text). Nothing is written; see applyMerge.
 */
export async function planMerge({ root = REPO_ROOT, to, from = [], pick = [] }) {
  const refusals = [];
  const hand = [];
  const lines = [];
  const writes = new Map();
  const sources = [...new Set(from.map(String))];
  const done = () => ({ ok: !refusals.length && !hand.length, refusals, hand, lines, writes });
  if (!to) refusals.push('--to names the key to merge into');
  if (!sources.length) refusals.push('--from names at least one key to merge');
  for (const key of [to, ...sources].filter(Boolean)) {
    const problem = keyProblem(key);
    if (problem) refusals.push(`${key}: ${problem}`);
  }
  if (sources.includes(to)) refusals.push(`${to} is both --to and --from`);
  const picks = new Map();
  for (const item of pick) {
    const at = String(item).indexOf('=');
    const lang = at > 0 ? String(item).slice(0, at).toLowerCase() : '';
    const key = at > 0 ? String(item).slice(at + 1) : '';
    if (!LANGS.includes(lang)) refusals.push(`--pick ${item}: the form is <lang>=<key>, lang one of ${LANGS.join(', ')}`);
    else if (key !== to && !sources.includes(key)) refusals.push(`--pick ${item}: ${key} is neither --to nor a --from key`);
    else picks.set(lang, key);
  }
  if (refusals.length) return done();

  const areasText = fs.readFileSync(path.join(root, AREAS_FILE), 'utf8');
  let areas = await loadAreas(root);
  const areaOf = (key) => areas.find((area) => area.key === key.split('.')[0]);
  for (const key of sources) if (!areaOf(key)) refusals.push(`${key}: no area has the prefix ${key.split('.')[0]}`);
  if (refusals.length) return done();
  const allServer = sources.every((key) => areaOf(key).side === 'server');
  if (!allServer && sources.some((key) => areaOf(key).side === 'server')) refusals.push(`${sources.join(', ')}: app and relay keys do not share a catalog; merge each side on its own`);
  const targetPrefix = to.split('.')[0];
  if (allServer && targetPrefix === 'common') refusals.push(`${sources.join(', ')}: relay keys go to the relay's shared area: --to serverCommon.${to.split('.').slice(1).join('.')} (server/i18n/common/)`);
  if (!allServer && targetPrefix === SERVER_COMMON.key) refusals.push(`${to}: serverCommon is for relay keys only; app keys go to common.*`);
  let manifest = areasText;
  if (targetPrefix === SERVER_COMMON.key && !areaOf(to)) {
    const translated = [...(areaOf(sources[0]).translated || [])];
    manifest = withServerCommon(manifest, translated);
    if (!manifest) refusals.push(`${AREAS_FILE}: cannot find the end of AREAS to add the serverCommon area`);
    else { areas = await importAreas(manifest); lines.push(`manifest: adds the area serverCommon (${catalogDir(SERVER_COMMON)}/), translated: ${translatedOf({ translated })}`); }
  }
  const target = areaOf(to);
  if (!target) refusals.push(`${to}: no area has the prefix ${targetPrefix}`);
  if (refusals.length) return done();
  // A shared key shows one text per language, so every area it serves must
  // translate the same languages: a key left English on purpose (an area
  // with no translations, or a language still open there) would else turn up
  // translated through the shared key.
  for (const key of sources) {
    if (translatedOf(areaOf(key)) !== translatedOf(target)) refusals.push(`${key}: its area ${areaOf(key).key} translates ${translatedOf(areaOf(key))}, ${target.key} translates ${translatedOf(target)}`);
  }
  if (refusals.length) return done();

  // The English and the kind, from the code.
  const { english, kinds } = buildEnglish(areas, extractRepo(root));
  const englishOf = (key) => {
    const map = english.get(areaOf(key).key) || {};
    if (kinds.get(key) === 'plural') return unitOf(map, key, true);
    return map[key];
  };
  const kind = kinds.get(sources[0]);
  const plural = kind === 'plural';
  const reference = englishOf(sources[0]);
  for (const key of sources) {
    if (!kinds.has(key)) { refusals.push(`${key}: no t*() call in the code uses it`); continue; }
    if (kinds.get(key) !== kind) refusals.push(`${key}: it is ${kinds.get(key)}, ${sources[0]} is ${kind}`);
    else if (show(englishOf(key)) !== show(reference)) refusals.push(`${key}: its English ${show(englishOf(key))} differs from ${sources[0]}'s ${show(reference)}`);
  }
  const targetExists = kinds.has(to);
  if (targetExists && kinds.get(to) !== kind) refusals.push(`${to}: it is ${kinds.get(to)}, the --from keys are ${kind}`);
  else if (targetExists && show(englishOf(to)) !== show(reference)) refusals.push(`${to}: its English ${show(englishOf(to))} differs from the --from keys' ${show(reference)}`);
  for (const area of areas) {
    for (const key of [to, ...sources]) {
      if ((area.dynamicKeys || []).some((pattern) => key.startsWith(pattern.replace(/\*$/, '')))) hand.push(`${key}: area ${area.key} declares it built at run time (dynamicKeys ${area.dynamicKeys.join(', ')}): merge by hand`);
    }
  }
  if (refusals.length) return done();
  lines.push(`i18n:merge-keys → ${to} (${kind}${targetExists ? ', exists' : ''}) in ${catalogDir(target)}/; English ${show(reference)}`);
  lines.push(`from: ${sources.map((key) => `${key} (${areaOf(key).key})`).join(', ')}`);

  // The code, the tests and the markup.
  const renames = new Map(sources.map((key) => [key, to]));
  const sites = [];
  for (const file of mergeScanFiles(root)) {
    if (file === AREAS_FILE) continue; // the manifest's dataKeys are moved below
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    // A file that names no source key's area prefix can neither call nor build one.
    if (!sources.some((key) => source.includes(`${key.split('.')[0]}.`))) continue;
    const { rewrites, hand: fileHand } = file.endsWith('.html') ? htmlEdits(source, file, renames) : jsEdits(source, file, renames);
    hand.push(...fileHand);
    if (rewrites.length) {
      writes.set(file, applyEdits(source, rewrites));
      for (const edit of rewrites) sites.push(`  ${file}:${edit.line}: ${edit.fn} ${edit.from} → ${to}`);
    }
  }
  lines.push(`code and tests: ${sites.length} key${sites.length === 1 ? '' : 's'} rewritten`, ...sites);

  // The translations.
  const { catalogs } = readCatalogs(areas, root);
  const catalogOf = (area, lang) => {
    const entry = catalogs.get(area.key)?.get(lang);
    return entry?.parsed && typeof entry.parsed === 'object' ? { ...entry.parsed } : null;
  };
  const edited = new Map();
  const editable = (area, lang) => {
    const id = `${catalogDir(area)}/${lang}.json`;
    if (!edited.has(id)) edited.set(id, catalogOf(area, lang) || {});
    return edited.get(id);
  };
  lines.push('catalogs:');
  for (const lang of LANGS) {
    const candidates = [...(targetExists ? [to] : []), ...sources]
      .map((key) => ({ key, unit: unitOf(catalogOf(areaOf(key), lang), key, plural) }))
      .filter((entry) => entry.unit !== undefined);
    const distinct = [...new Set(candidates.map((entry) => show(entry.unit)))];
    let chosen;
    if (picks.has(lang)) {
      chosen = candidates.find((entry) => entry.key === picks.get(lang));
      if (!chosen) { refusals.push(`--pick ${lang}=${picks.get(lang)}: ${picks.get(lang)} has no ${lang} translation`); continue; }
      lines.push(`  ${lang}: ${show(chosen.unit)} (--pick ${lang}=${chosen.key}${distinct.length > 1 ? `; ${candidates.filter((entry) => show(entry.unit) !== show(chosen.unit)).map((entry) => `${entry.key} had ${show(entry.unit)}`).join(', ')}` : ''})`);
    } else if (distinct.length > 1) {
      refusals.push(`${lang}: the translations differ (${candidates.map((entry) => `${entry.key} ${show(entry.unit)}`).join(', ')}): choose one with --pick ${lang}=<key>`);
      continue;
    } else if (candidates.length) {
      chosen = candidates[0];
      lines.push(`  ${lang}: ${show(chosen.unit)} (${candidates.map((entry) => entry.key).join(', ')})`);
    } else {
      lines.push(`  ${lang}: no translation`);
    }
    for (const key of sources) dropUnit(editable(areaOf(key), lang), key, plural);
    if (chosen) {
      const catalog = editable(target, lang);
      dropUnit(catalog, to, plural);
      putUnit(catalog, to, plural, chosen.unit);
    }
  }
  for (const [file, map] of edited) {
    const before = (() => { try { return fs.readFileSync(path.join(root, file), 'utf8'); } catch { return null; } })();
    const text = canonicalCatalogText(map);
    if (text !== before && !(before === null && !Object.keys(map).length)) writes.set(file, text);
  }
  lines.push(`removed: ${sources.join(', ')} from their catalogs; en.json and the bundles are written again from the code`);

  // The manifest: dataKeys move with their key.
  for (const key of sources) {
    const area = areaOf(key);
    const list = area.dataKeys || [];
    if (list.includes(key)) {
      const next = withoutDataKey(manifest, key);
      if (next === null) { hand.push(`${AREAS_FILE}: ${key} in ${area.key}.dataKeys: move it by hand`); continue; }
      manifest = next;
      if (!matchesKeyGlob(target.dataKeys, to) && !manifest.includes(`'${to}'`)) {
        const added = withDataKey(manifest, target.key, to);
        if (added === null) { hand.push(`${AREAS_FILE}: add ${to} to ${target.key}.dataKeys by hand`); continue; }
        manifest = added;
      }
      lines.push(`manifest: dataKeys ${area.key} − ${key}, ${target.key} + ${to}`);
    } else if (matchesKeyGlob(list, key)) {
      hand.push(`${key}: ${area.key}.dataKeys covers it with a prefix (${list.join(', ')}): merge by hand`);
    }
  }
  if (manifest !== areasText) {
    try { await importAreas(manifest); } catch (error) { refusals.push(`${AREAS_FILE}: the edit does not load (${error.message})`); }
    writes.set(AREAS_FILE, manifest);
  }
  return done();
}

/** Plans the merge and, when it holds and this is no dry run, writes it. */
export async function applyMerge({ root = REPO_ROOT, to, from, pick = [], dryRun = false }) {
  const plan = await planMerge({ root, to, from, pick });
  if (!plan.ok || dryRun) return { ...plan, written: [], problems: [] };
  for (const [file, text] of plan.writes) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  const { changed, problems } = await writeEnglish(root);
  return { ...plan, written: [...new Set([...plan.writes.keys(), ...changed])].sort(), problems };
}

export function parseMergeArgs(argv) {
  const out = { to: '', from: [], pick: [], dryRun: false, errors: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const [name, inline] = arg.includes('=') && arg.startsWith('--') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const value = () => { if (inline !== undefined) return inline; i += 1; return argv[i] ?? ''; };
    if (name === '--to') out.to = value();
    else if (name === '--from') out.from.push(value());
    else if (name === '--pick') out.pick.push(value());
    else if (name === '--dry-run') out.dryRun = true;
    else out.errors.push(`unknown argument ${arg}`);
  }
  return out;
}

async function main() {
  const args = parseMergeArgs(process.argv.slice(2));
  if (args.errors.length) { console.error(`i18n:merge-keys: ${args.errors.join('; ')}`); process.exit(2); }
  const result = await applyMerge(args);
  if (result.lines.length) console.log(result.lines.join('\n'));
  if (result.hand.length) console.error(`\nhand work (${result.hand.length}), nothing written:\n${result.hand.join('\n')}`);
  if (result.refusals.length) console.error(`\nrefused (${result.refusals.length}), nothing written:\n${result.refusals.join('\n')}`);
  if (!result.ok) process.exit(1);
  if (args.dryRun) console.log(`\ndry run: ${result.writes.size} file${result.writes.size === 1 ? '' : 's'} would change: ${[...result.writes.keys()].join(', ')}`);
  else console.log(`\nwritten: ${result.written.join(', ')}`);
  if (result.problems.length) { console.error(`\n${result.problems.length} extract problem(s):\n${result.problems.join('\n')}`); process.exit(1); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
