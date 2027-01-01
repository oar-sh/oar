import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { applyMerge, parseMergeArgs, planMerge } from './i18n-merge-keys.mjs';
import { loadAreas } from './i18n-tools.mjs';

const AREAS_TEXT = [
  'export const AREAS = Object.freeze([',
  "  { id: 'G', key: 'gamma', title: 'g', side: 'web', status: 'converted', translated: [], dynamicKeys: [], files: ['app/gamma.mjs'] },",
  "  { id: 'COMMON', key: 'common', title: 'shared', side: 'web', status: 'converted', translated: ['de', 'fr'], dynamicKeys: [], files: [] },",
  "  { id: 'A', key: 'alpha', title: 'a', side: 'web', status: 'converted', translated: ['de', 'fr'], dynamicKeys: ['alpha.kind.*'], dataKeys: ['alpha.choice'], files: ['app/alpha.mjs'] },",
  "  { id: 'B', key: 'beta', title: 'b', side: 'web', status: 'converted', translated: ['de', 'fr'], dynamicKeys: [], files: ['app/beta.mjs'] },",
  "  { id: 'S-A', key: 'relayA', title: 'ra', side: 'server', status: 'converted', translated: ['de'], dynamicKeys: [], files: ['services/one.mjs'] },",
  "  { id: 'S-B', key: 'relayB', title: 'rb', side: 'server', status: 'converted', translated: ['de'], dynamicKeys: [], files: ['services/two.mjs'] },",
  ']);',
  '',
].join('\n');

const FILES = {
  'server/public/app/i18n/areas.mjs': AREAS_TEXT,
  'server/public/app/alpha.mjs': [
    "import { t, tp } from './i18n-core.mjs';",
    "export const save = () => t('alpha.save', 'Save');",
    "export const files = (count) => tp('alpha.files', { one: '{count} file', other: '{count} files' }, { count });",
    "export const close = () => t('alpha.close', 'Close');",
    "export const choice = () => t('alpha.choice', 'Yes');",
    "export const kind = () => t('alpha.kind.file', 'File');",
    '',
  ].join('\n'),
  'server/public/app/beta.mjs': [
    "import { t, tp } from './i18n-core.mjs';",
    'export const save = () => t("beta.save", \'Save\');',
    "export const files = (count) => tp('beta.files', { one: '{count} file', other: '{count} files' }, { count });",
    "export const close = () => t('beta.close', 'Close window');",
    "export const choice = () => t('beta.choice', 'Yes');",
    "export const file = () => t('beta.file', 'File');",
    "const FILE_KEY = 'beta.file';",
    'export const fileKey = FILE_KEY;',
    '',
  ].join('\n'),
  'server/public/app/beta.test.mjs': [
    "import { tEn } from './i18n-test-helper.mjs';",
    "export const pins = [tEn('beta.save'), tEn(\"alpha.files\", { count: 2 })];",
    'export const kinds = (k) => tEn(`alpha.kind.${k}`);',
    '',
  ].join('\n'),
  'server/public/index.html': [
    '<!doctype html>',
    '<button data-i18n="beta.save">Save</button>',
    '<span title="Save" data-i18n-attr="title:alpha.save"></span>',
    '',
  ].join('\n'),
  'server/public/app/gamma.mjs': "import { t } from './i18n-core.mjs';\nexport const save = () => t('gamma.save', 'Save');\n",
  'server/services/one.mjs': "import { tServer } from '../i18n.mjs';\nexport const retry = (l) => tServer(l, 'relayA.retry', 'Retry');\n",
  'server/services/two.mjs': "import { tServer } from '../i18n.mjs';\nexport const retry = (l) => tServer(l, 'relayB.retry', 'Retry');\n",
  'server/public/app/i18n/alpha/de.json': {
    'alpha.choice': 'Ja', 'alpha.close': 'Schließen', 'alpha.files_one': '{count} Datei', 'alpha.files_other': '{count} Dateien', 'alpha.save': 'Speichern',
  },
  'server/public/app/i18n/alpha/fr.json': { 'alpha.save': 'Enregistrer', 'alpha.files_one': '{count} fichier', 'alpha.files_other': '{count} fichiers' },
  'server/public/app/i18n/beta/de.json': {
    'beta.choice': 'Ja', 'beta.files_one': '{count} Datei', 'beta.files_other': '{count} Dateien', 'beta.save': 'Speichern',
  },
  'server/public/app/i18n/beta/fr.json': { 'beta.save': 'Sauvegarder', 'beta.files_one': '{count} fichier', 'beta.files_other': '{count} fichiers' },
  'server/i18n/relayA/de.json': { 'relayA.retry': 'Erneut versuchen' },
  'server/i18n/relayB/de.json': { 'relayB.retry': 'Erneut versuchen' },
};

function tree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-merge-'));
  for (const [file, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    const text = typeof content === 'string' ? content : `${JSON.stringify(Object.fromEntries(Object.entries(content).sort()), null, 2)}\n`;
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

const read = (root, file) => fs.readFileSync(path.join(root, file), 'utf8');
const json = (root, file) => JSON.parse(read(root, file));
const exists = (root, file) => fs.existsSync(path.join(root, file));

function snapshot(root) {
  const out = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(rel);
      else out[rel] = read(root, rel);
    }
  };
  walk('');
  return out;
}

test('merge-keys: differing translations refuse without --pick and change nothing', async (t) => {
  const root = tree();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const before = snapshot(root);
  const result = await applyMerge({ root, to: 'common.save', from: ['alpha.save', 'beta.save'] });
  assert.equal(result.ok, false);
  assert.match(result.refusals.join('\n'), /fr: the translations differ \(alpha\.save "Enregistrer", beta\.save "Sauvegarder"\): choose one with --pick fr=<key>/);
  assert.deepEqual(snapshot(root), before);
});

test('merge-keys: text keys, with --pick, rewrite code, tests and markup, move translations, write en.json and the bundles', async (t) => {
  const root = tree();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = await applyMerge({ root, to: 'common.save', from: ['alpha.save', 'beta.save'], pick: ['fr=beta.save'] });
  assert.equal(result.ok, true, [...result.refusals, ...result.hand].join('\n'));
  // The key changes, the English default and the quotes stay byte for byte.
  assert.match(read(root, 'server/public/app/alpha.mjs'), /t\('common\.save', 'Save'\)/);
  assert.match(read(root, 'server/public/app/beta.mjs'), /t\("common\.save", 'Save'\)/);
  assert.match(read(root, 'server/public/app/beta.test.mjs'), /tEn\('common\.save'\)/);
  const html = read(root, 'server/public/index.html');
  assert.match(html, /data-i18n="common\.save"/);
  assert.match(html, /data-i18n-attr="title:common\.save"/);
  assert.deepEqual(json(root, 'server/public/app/i18n/common/de.json'), { 'common.save': 'Speichern' });
  assert.deepEqual(json(root, 'server/public/app/i18n/common/fr.json'), { 'common.save': 'Sauvegarder' });
  assert.equal(json(root, 'server/public/app/i18n/alpha/de.json')['alpha.save'], undefined);
  assert.equal(json(root, 'server/public/app/i18n/beta/fr.json')['beta.save'], undefined);
  assert.deepEqual(json(root, 'server/public/app/i18n/common/en.json'), { 'common.save': 'Save' });
  assert.equal(json(root, 'server/public/app/i18n/alpha/en.json')['alpha.save'], undefined);
  assert.equal(json(root, 'server/public/app/i18n/dist/fr.json')['common.save'], 'Sauvegarder');
  assert.match(result.lines.join('\n'), /fr: "Sauvegarder" \(--pick fr=beta\.save; alpha\.save had "Enregistrer"\)/);
  assert.deepEqual(result.problems.filter((line) => /common\.save/.test(line)), []);
});

test('merge-keys: plural keys move every form; the tEn pin keeps its quotes and params', async (t) => {
  const root = tree();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = await applyMerge({ root, to: 'common.files', from: ['alpha.files', 'beta.files'] });
  assert.equal(result.ok, true, [...result.refusals, ...result.hand].join('\n'));
  assert.match(read(root, 'server/public/app/beta.test.mjs'), /tEn\("common\.files", \{ count: 2 \}\)/);
  assert.match(read(root, 'server/public/app/alpha.mjs'), /tp\('common\.files', \{ one: '\{count\} file', other: '\{count\} files' \}/);
  assert.deepEqual(json(root, 'server/public/app/i18n/common/de.json'), { 'common.files_one': '{count} Datei', 'common.files_other': '{count} Dateien' });
  assert.deepEqual(json(root, 'server/public/app/i18n/common/en.json'), { 'common.files_one': '{count} file', 'common.files_other': '{count} files' });
  assert.equal(Object.keys(json(root, 'server/public/app/i18n/beta/de.json')).some((key) => key.startsWith('beta.files')), false);
});

test('merge-keys: a different English or kind refuses', async (t) => {
  const root = tree();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const english = await planMerge({ root, to: 'common.close', from: ['alpha.close', 'beta.close'] });
  assert.match(english.refusals.join('\n'), /beta\.close: its English "Close window" differs from alpha\.close's "Close"/);
  const kind = await planMerge({ root, to: 'common.x', from: ['alpha.files', 'beta.save'] });
  assert.match(kind.refusals.join('\n'), /beta\.save: it is text, alpha\.files is plural/);
  const unused = await planMerge({ root, to: 'common.x', from: ['alpha.nothing'] });
  assert.match(unused.refusals.join('\n'), /alpha\.nothing: no t\*\(\) call in the code uses it/);
  const same = await planMerge({ root, to: 'alpha.save', from: ['alpha.save'] });
  assert.match(same.refusals.join('\n'), /alpha\.save is both --to and --from/);
  const badPick = await planMerge({ root, to: 'common.save', from: ['alpha.save'], pick: ['xx=alpha.save', 'de=beta.save'] });
  assert.match(badPick.refusals.join('\n'), /--pick xx=alpha\.save: the form is <lang>=<key>/);
  assert.match(badPick.refusals.join('\n'), /--pick de=beta\.save: beta\.save is neither --to nor a --from key/);
});

test('merge-keys: keys built at run time, dynamicKeys and keys as plain strings are listed for hand work', async (t) => {
  const root = tree();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const before = snapshot(root);
  const result = await applyMerge({ root, to: 'common.file', from: ['alpha.kind.file', 'beta.file'] });
  assert.equal(result.ok, false);
  const hand = result.hand.join('\n');
  assert.match(hand, /alpha\.kind\.file: area alpha declares it built at run time \(dynamicKeys alpha\.kind\.\*\)/);
  assert.match(hand, /server\/public\/app\/beta\.test\.mjs:3: tEn\(`alpha\.kind\.\$\{…\}`\) may build alpha\.kind\.file at run time/);
  assert.match(hand, /server\/public\/app\/beta\.mjs:7: 'beta\.file' outside a t\*\(\) or tEn\(\) key argument/);
  assert.deepEqual(snapshot(root), before);
});

test('merge-keys: a dataKeys entry moves with its key', async (t) => {
  const root = tree();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = await applyMerge({ root, to: 'common.choice', from: ['alpha.choice', 'beta.choice'] });
  assert.equal(result.ok, true, [...result.refusals, ...result.hand].join('\n'));
  const areas = await loadAreas(root);
  assert.deepEqual(areas.find((area) => area.key === 'alpha').dataKeys, []);
  assert.deepEqual(areas.find((area) => area.key === 'common').dataKeys, ['common.choice']);
  assert.deepEqual(json(root, 'server/public/app/i18n/common/de.json'), { 'common.choice': 'Ja' });
});

test('merge-keys: relay keys go to serverCommon in server/i18n/common/, never to the app\'s common', async (t) => {
  const root = tree();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wrong = await planMerge({ root, to: 'common.retry', from: ['relayA.retry', 'relayB.retry'] });
  assert.match(wrong.refusals.join('\n'), /relay keys go to the relay's shared area: --to serverCommon\.retry \(server\/i18n\/common\/\)/);
  const appKeys = await planMerge({ root, to: 'serverCommon.save', from: ['alpha.save'] });
  assert.match(appKeys.refusals.join('\n'), /serverCommon is for relay keys only/);
  const result = await applyMerge({ root, to: 'serverCommon.retry', from: ['relayA.retry', 'relayB.retry'] });
  assert.equal(result.ok, true, [...result.refusals, ...result.hand].join('\n'));
  assert.match(read(root, 'server/services/one.mjs'), /tServer\(l, 'serverCommon\.retry', 'Retry'\)/);
  assert.deepEqual(json(root, 'server/i18n/common/de.json'), { 'serverCommon.retry': 'Erneut versuchen' });
  assert.deepEqual(json(root, 'server/i18n/common/en.json'), { 'serverCommon.retry': 'Retry' });
  assert.equal(exists(root, 'server/i18n/relayA/en.json'), false);
  const area = (await loadAreas(root)).find((entry) => entry.key === 'serverCommon');
  assert.equal(area.side, 'server');
  assert.equal(area.dir, 'common');
  assert.deepEqual(area.translated, ['de']);
  const mixed = await planMerge({ root, to: 'common.retry', from: ['alpha.save', 'serverCommon.retry'] });
  assert.match(mixed.refusals.join('\n'), /app and relay keys do not share a catalog/);
});

test('merge-keys: an area that translates other languages than the target refuses', async (t) => {
  const root = tree();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const before = snapshot(root);
  const result = await applyMerge({ root, to: 'common.save', from: ['alpha.save', 'gamma.save'], pick: ['fr=alpha.save'] });
  assert.equal(result.ok, false);
  assert.match(result.refusals.join('\n'), /gamma\.save: its area gamma translates none, common translates de, fr/);
  assert.deepEqual(snapshot(root), before);
});

test('merge-keys: --dry-run plans and writes nothing; the arguments', async (t) => {
  const root = tree();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const before = snapshot(root);
  const result = await applyMerge({ root, to: 'common.save', from: ['alpha.save', 'beta.save'], pick: ['fr=alpha.save'], dryRun: true });
  assert.equal(result.ok, true);
  assert.deepEqual(snapshot(root), before);
  const lines = result.lines.join('\n');
  assert.match(lines, /code and tests: 5 keys rewritten/);
  assert.match(lines, /server\/public\/index\.html:2: data-i18n beta\.save → common\.save/);
  assert.deepEqual([...result.writes.keys()].sort(), [
    'server/public/app/alpha.mjs', 'server/public/app/beta.mjs', 'server/public/app/beta.test.mjs',
    'server/public/app/i18n/alpha/de.json', 'server/public/app/i18n/alpha/fr.json', 'server/public/app/i18n/beta/de.json',
    'server/public/app/i18n/beta/fr.json', 'server/public/app/i18n/common/de.json', 'server/public/app/i18n/common/fr.json',
    'server/public/index.html',
  ]);
  assert.deepEqual(parseMergeArgs(['--to', 'common.x', '--from=a.b', '--from', 'c.d', '--pick', 'de=a.b', '--dry-run']), {
    to: 'common.x', from: ['a.b', 'c.d'], pick: ['de=a.b'], dryRun: true, errors: [],
  });
  assert.deepEqual(parseMergeArgs(['--nope']).errors, ['unknown argument --nope']);
});
