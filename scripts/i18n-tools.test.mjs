import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildBundles,
  buildEnglish,
  canonicalCatalogText,
  catalogTextProblems,
  checkCatalogs,
  dataKeysProblem,
  extractFromHtml,
  extractFromJs,
  hardCodedEnglish,
  hiddenCalls,
  areaPinValues,
  isE2eSpec,
  isPhrase,
  listTestFiles,
  keyProblem,
  pickSample,
  pinnedEnglish,
  regionFindings,
  splitPluralKey,
  staleIgnores,
  moduleImports,
  testPhraseAreas,
  testPinValues,
  matchesKeyGlob,
  tokenize,
  untaggedHtmlText,
} from './i18n-tools.mjs';
import { RULE_LEVEL, asciiQuoted, frSpacing, lintTranslation, placeholderList, tagList, uncoveredWords } from './i18n-rules.mjs';
import { ALLOW, BY_LANG, GLOBAL as STAY_GLOBAL, isAllowed } from './i18n-stay.mjs';
import { tEn } from '../server/public/app/i18n-test-helper.mjs';

const AREAS = [
  { key: 'demo', side: 'web', status: 'todo', translated: [], dynamicKeys: ['demo.status.*'], files: [] },
  { key: 'other', side: 'server', status: 'todo', translated: ['de'], dynamicKeys: [], files: [] },
];

test('the tokenizer: strings, templates, regular expressions, comments and ignore marks', () => {
  const source = [
    "const a = 'it\\'s' + \"two\\nlines\";",
    'const re = /t\\(\'x\', \'y\'\\)/g; // a regex, not a call',
    'const b = x / 2 / y;',
    '/* t(\'c.d\', \'not a call\') */',
    'const c = `a ${t(\'demo.inner\', \'Inner\')} b ${{ k: 1 }.k} c`;',
    "const d = 'x'; // i18n-ignore: a protocol value",
  ].join('\n');
  const { tokens, ignoreLines } = tokenize(source);
  const strings = tokens.filter((token) => token.type === 'str').map((token) => token.value);
  assert.deepEqual(strings, ["it's", 'two\nlines', 'demo.inner', 'Inner', 'x']);
  assert.equal(tokens.filter((token) => token.type === 'regex').length, 1);
  assert.deepEqual(tokens.filter((token) => token.type.startsWith('tpl')).map((token) => [token.type, token.value]), [
    ['tplStart', 'a '], ['tplMid', ' b '], ['tplEnd', ' c'],
  ]);
  assert.deepEqual([...ignoreLines], [6]);
});

test('extraction: t, tp, tHtml, tServer and tpServer; member calls and definitions are not calls', () => {
  const source = [
    "import { t, tp, tHtml } from './i18n-core.mjs';",
    "el.textContent = t('demo.send', 'Send');",
    "html = `<p>${tHtml('demo.denied', 'Denied <b>{tool}</b>', { tool })}</p>`;",
    "label = tp('demo.files', { one: '{count} file', other: '{count} files' }, { count });",
    "note = tServer(locale, 'other.note', 'A note');",
    "more = tpServer(bot.locale, 'other.items', { zero: 'None', one: 'One', other: '{count} items' }, { count: n });",
    "obj.t('demo.no', 'member');",
    'function t(key, english) { return english; }',
    "status = t(`demo.status.${id}`, englishById[id]);",
    "bad = t('demo.bad', english);",
    "skipped = t(dataset.key, english); // i18n-ignore: markup's own key",
  ].join('\n');
  const calls = extractFromJs(source, 'app/demo.mjs');
  assert.deepEqual(calls.map(({ fn, key, english, forms, kind, line, dynamic, problem }) => ({ fn, key, english, forms, kind, line, dynamic, problem })), [
    { fn: 't', key: 'demo.send', english: 'Send', forms: undefined, kind: 'text', line: 2, dynamic: undefined, problem: undefined },
    { fn: 'tHtml', key: 'demo.denied', english: 'Denied <b>{tool}</b>', forms: undefined, kind: 'html', line: 3, dynamic: undefined, problem: undefined },
    { fn: 'tp', key: 'demo.files', english: undefined, forms: { one: '{count} file', other: '{count} files' }, kind: 'plural', line: 4, dynamic: undefined, problem: undefined },
    { fn: 'tServer', key: 'other.note', english: 'A note', forms: undefined, kind: 'text', line: 5, dynamic: undefined, problem: undefined },
    { fn: 'tpServer', key: 'other.items', english: undefined, forms: { zero: 'None', one: 'One', other: '{count} items' }, kind: 'plural', line: 6, dynamic: undefined, problem: undefined },
    { fn: 't', key: undefined, english: undefined, forms: undefined, kind: 'text', line: 9, dynamic: true, problem: undefined },
    { fn: 't', key: 'demo.bad', english: undefined, forms: undefined, kind: 'text', line: 10, dynamic: undefined, problem: 'its English is not a literal string' },
  ]);
  assert.equal(calls[5].keyHint, 'demo.status.');
});

test('extraction from markup: data-i18n, data-i18n-html and data-i18n-attr', () => {
  const html = [
    '<label for="x" data-i18n="demo.label">  Language\n  name &amp; more </label>',
    '<p data-i18n-html="demo.rich">Press <b>Send</b></p>',
    '<input id="x" title="Pick one" placeholder="Type here" data-i18n-attr="title:demo.pickTitle;placeholder:demo.typeHere">',
    '<button data-i18n="demo.nested"><span>x</span></button>',
    '<script>t("demo.inScript", "ignored")</script>',
    '<div data-i18n-attr="aria-label:demo.none">x</div>',
  ].join('\n');
  const found = extractFromHtml(html, 'index.html');
  assert.deepEqual(found.map(({ key, english, kind, line, problem }) => ({ key, english, kind, line, problem })), [
    { key: 'demo.label', english: 'Language name & more', kind: 'text', line: 1, problem: undefined },
    { key: 'demo.rich', english: 'Press <b>Send</b>', kind: 'html', line: 3, problem: undefined },
    { key: 'demo.pickTitle', english: 'Pick one', kind: 'text', line: 4, problem: undefined },
    { key: 'demo.typeHere', english: 'Type here', kind: 'text', line: 4, problem: undefined },
    { key: 'demo.nested', english: undefined, kind: 'text', line: 5, problem: 'data-i18n is on an element with child tags; use data-i18n-html or a leaf element' },
    { key: 'demo.none', english: undefined, kind: 'text', line: 7, problem: 'data-i18n-attr names aria-label, which the element does not have' },
  ]);
});

test('keys: 2 to 4 camelCase segments; plural suffixes split off', () => {
  assert.equal(keyProblem('demo.send'), '');
  assert.equal(keyProblem('pipelineEditor.step.removeConfirm'), '');
  assert.match(keyProblem('demo'), /2 to 4/);
  assert.match(keyProblem('a.b.c.d.e'), /2 to 4/);
  assert.match(keyProblem('demo.Send'), /camelCase|\[a-z\]/);
  assert.match(keyProblem('demo.send-now'), /\[a-z\]/);
  assert.deepEqual(splitPluralKey('demo.files_other'), { base: 'demo.files', category: 'other' });
  assert.equal(splitPluralKey('demo.files'), null);
});

function englishOf(source) {
  return buildEnglish(AREAS, extractFromJs(source, 'app/demo.mjs'));
}

test('the English catalogs: one key one English, a known prefix, declared dynamic keys', () => {
  const { english, kinds, problems } = englishOf([
    "t('demo.send', 'Send'); t('demo.send', 'Send');",
    "tp('demo.files', { one: '{count} file', other: '{count} files' }, { count });",
    "tServer(l, 'other.note', 'A note');",
    "t('demo.send', 'Send it');",
    "t('nowhere.key', 'X');",
    "t(`demo.status.${id}`, byId[id]);",
    "t(`demo.undeclared.${id}`, byId[id]);",
    "tp('demo.wrong', { few: 'x', other: 'y' }, { count });",
    "t('demo.spaced', ' padded ');",
  ].join('\n'));
  assert.deepEqual(english.get('demo'), { 'demo.send': 'Send', 'demo.files_one': '{count} file', 'demo.files_other': '{count} files' });
  assert.deepEqual(english.get('other'), { 'other.note': 'A note' });
  assert.equal(kinds.get('demo.files'), 'plural');
  assert.equal(problems.length, 5, problems.join('\n'));
  assert.match(problems[0], /demo\.send: one key, two English texts \("Send" at app\/demo\.mjs:1, "Send it" here\)/);
  assert.match(problems[1], /no area has the key prefix "nowhere"/);
  assert.match(problems[2], /built at run time \("demo\.undeclared\.…"\)/);
  assert.match(problems[3], /plural forms are zero, one and other/);
  assert.match(problems[4], /leading or trailing spaces/);
});

function catalogsOf(map) {
  const out = new Map();
  for (const [area, byLang] of Object.entries(map)) {
    out.set(area, new Map(Object.entries(byLang).map(([lang, value]) => [lang, typeof value === 'string' ? { text: value, parsed: JSON.parse(value) } : { text: canonicalCatalogText(value), parsed: value }])));
  }
  return out;
}

test('catalog files: valid, flat, sorted, canonical', () => {
  assert.deepEqual(catalogTextProblems('{\n  "a.b": "x",\n  "a.c": "y"\n}\n'), []);
  assert.match(catalogTextProblems('{\n  "a.c": "y",\n  "a.b": "x"\n}\n')[0], /canonical form/);
  assert.match(catalogTextProblems('{"a.b": {"c": "x"}}')[0], /not a string/);
  assert.match(catalogTextProblems('[1]')[0], /not a JSON object/);
  assert.match(catalogTextProblems('{nope')[0], /not valid JSON/);
  assert.match(catalogTextProblems('\ufeff{}\n')[0], /byte order mark/);
  assert.match(catalogTextProblems('{\n  "a.b": " x"\n}\n')[0], /leading or trailing/);
  // A duplicate key: JSON.parse keeps the last, the canonical text differs.
  assert.match(catalogTextProblems('{\n  "a.b": "x",\n  "a.b": "y"\n}\n')[0], /canonical form/);
});

test('the checks: missing keys, stale keys, placeholders, plural categories, tags, en.json current', () => {
  const { english, kinds } = englishOf([
    "t('demo.greet', 'Hello {name}');",
    "tHtml('demo.rich', 'Press <b>Send</b>');",
    "tp('demo.files', { one: '{count} file', other: '{count} files' }, { count });",
    "tServer(l, 'other.note', 'A note');",
  ].join('\n'));
  const good = checkCatalogs({
    areas: AREAS,
    english,
    kinds,
    catalogs: catalogsOf({
      demo: {
        de: { 'demo.greet': 'Hallo {name}', 'demo.rich': 'Drücke <b>Senden</b>', 'demo.files_one': '{count} Datei', 'demo.files_other': '{count} Dateien' },
        ja: { 'demo.greet': 'こんにちは {name}', 'demo.rich': '<b>送信</b>を押す', 'demo.files_other': '{count} 個のファイル' },
        fr: { 'demo.files_one': '{count} fichier', 'demo.files_many': '{count} de fichiers', 'demo.files_other': '{count} fichiers' },
      },
      other: { de: { 'other.note': 'Eine Notiz' } },
    }),
  });
  assert.deepEqual(good.errors, []);
  // Areas not yet strict only note their gaps.
  assert.ok(good.notes.some((line) => /demo\/es\.json: 5 keys not translated/.test(line)), good.notes.join('\n'));
  assert.ok(good.notes.some((line) => /demo\/fr\.json: 2 keys not translated \(demo\.greet, demo\.rich\)/.test(line)), good.notes.join('\n'));

  const bad = checkCatalogs({
    areas: AREAS,
    english,
    kinds,
    catalogs: catalogsOf({
      demo: {
        de: { 'demo.greet': 'Hallo {nom}', 'demo.rich': 'Drücke <i>Senden</i>', 'demo.files_one': '{count} Datei', 'demo.files_other': 'Dateien', 'demo.gone': 'weg' },
        ja: { 'demo.files_one': '1 個', 'demo.files_other': '{count} 個', 'demo.greet': 'こんにちは <b>{name}</b>' },
      },
      other: { es: { 'other.note': 'Una nota' } },
    }),
    committedEnglish: new Map([['demo', { text: '{}\n' }]]),
  });
  const errors = bad.errors.join('\n');
  assert.match(errors, /demo\/en\.json is not current with the code/);
  assert.match(errors, /other\/en\.json is not current with the code/);
  assert.match(errors, /demo\/de\.json: demo\.greet: placeholders \{nom\} differ from English's \{name\}/);
  assert.match(errors, /demo\/de\.json: demo\.rich: tags <\/i><i> differ from English's <\/b><b>/);
  assert.match(errors, /demo\/de\.json: demo\.files_other: the "other" form needs \{count\}/);
  assert.match(errors, /demo\/de\.json: demo\.gone is not in en\.json \(stale\)/);
  assert.match(errors, /demo\/ja\.json: demo\.files_one: ja has no plural category "one" \(it has other\)/);
  assert.match(errors, /demo\/ja\.json: demo\.greet: markup in a text that is not a tHtml text/);
  // other is strict for de: its missing key fails.
  assert.match(errors, /server\/i18n\/other\/de\.json: 1 key not translated \(other\.note\)/);
});

test('a dynamic prefix counts as used', () => {
  const { english, kinds } = englishOf("t('demo.send', 'Send');");
  const { errors } = checkCatalogs({ areas: AREAS, english, kinds, catalogs: catalogsOf({ demo: { de: { 'demo.send': 'Senden', 'demo.status.idle': 'Bereit' } } }) });
  assert.deepEqual(errors, []);
});

const rulesOf = (input) => lintTranslation(input).map((finding) => finding.rule);

test('rule placeholders: each placeholder as often as in the English; a plural form may leave out {count}', () => {
  assert.deepEqual(rulesOf({ lang: 'de', value: '{a} und {b}', english: '{b} and {a}' }), []);
  assert.deepEqual(rulesOf({ lang: 'de', value: '{a} und {a}', english: '{a} and {b}' }), ['placeholders']);
  assert.deepEqual(rulesOf({ lang: 'de', value: '{a} und {a}', english: '{a}' }), ['placeholders']);
  assert.deepEqual(rulesOf({ lang: 'de', value: 'nichts', english: '{a}' }), ['placeholders']);
  assert.deepEqual(rulesOf({ lang: 'de', value: 'Eine Datei', english: '{count} file', englishOther: '{count} files' }), []);
  assert.deepEqual(rulesOf({ lang: 'de', value: '{count} Dateien in {dir}', english: '{count} files in {dir}', englishOther: '{count} files in {dir}' }), []);
  assert.deepEqual(rulesOf({ lang: 'de', value: '{count} {count} Dateien', english: '{count} files', englishOther: '{count} files' }), ['placeholders']);
  assert.deepEqual(rulesOf({ lang: 'de', value: '{count} Dateien {dir}', english: '{count} files', englishOther: '{count} files' }), ['placeholders']);
  assert.deepEqual(placeholderList('{b} {a} {b} {{x}}'), ['a', 'b', 'b']);
});

test('rule tags: a tHtml text has the English tags, as often, and no other tag', () => {
  const html = { lang: 'de', english: 'Press <b>Send</b><br/>now', html: true };
  assert.deepEqual(rulesOf({ ...html, value: '<b>Senden</b> drücken<br>jetzt' }), []);
  assert.deepEqual(rulesOf({ ...html, value: '<b>Senden</b> drücken jetzt' }), ['tags']);
  assert.deepEqual(rulesOf({ ...html, value: '<b>Senden</b><b>!</b><br>' }), ['tags']);
  assert.deepEqual(rulesOf({ ...html, value: '<b>Senden</b><br><a href="x">jetzt</a>' }), ['tags']);
  // A tag English has, the translation may keep as it is; the renderer escapes it in both.
  assert.deepEqual(rulesOf({ lang: 'de', value: '<u>A</u>', english: '<u>A</u>', html: true }), ['tags']);
  assert.deepEqual(rulesOf({ lang: 'de', value: '<b>Hallo</b>', english: 'Hello' }), ['tags']);
  assert.deepEqual(tagList('<B>x</B ><br/><br >'), ['</b>', '<b>', '<br>', '<br>']);
});

test('rule fr-spacing: U+00A0 before : ; ? !, never U+202F; times, URLs, code and placeholders aside', () => {
  assert.deepEqual(frSpacing('Erreur\u00a0: {message}'), []);
  assert.deepEqual(frSpacing('Vraiment\u00a0? Oui\u00a0! Non\u00a0; peut-être'), []);
  assert.deepEqual(frSpacing('à 12:30, voir https://example.com/a?b, <code>a: b</code>, `x;`, {when}\u00a0: fait'), []);
  assert.deepEqual(frSpacing('{when}: fait'), ['no U+00A0 before ":"']);
  assert.deepEqual(frSpacing('lue dans la sortie (from: segment.port), puis'), []);
  assert.deepEqual(frSpacing('Voir: segment'), ['no U+00A0 before ":"']);
  assert.deepEqual(frSpacing('Erreur : fin'), ['a plain space before ":" (write U+00A0)']);
  assert.deepEqual(frSpacing('Vraiment? Oui!'), ['no U+00A0 before "?"', 'no U+00A0 before "!"']);
  assert.deepEqual(frSpacing('Erreur\u202f: fin'), ['U+202F (write U+00A0)']);
  assert.deepEqual(rulesOf({ lang: 'fr', value: 'Erreur : fin', english: 'Error: end' }), ['fr-spacing']);
  assert.deepEqual(rulesOf({ lang: 'de', value: 'Fehler : Ende', english: 'Error: end' }), []);
});

test('rule zh-script: simplified characters in zh-CN, traditional in zh-TW', () => {
  assert.deepEqual(rulesOf({ lang: 'zh-cn', value: '设置已保存，后台运行', english: 'Settings saved' }), []);
  assert.deepEqual(lintTranslation({ lang: 'zh-cn', value: '設置已保存', english: 'Settings saved' }).map((f) => f.message), ['traditional characters in zh-CN: 設']);
  assert.deepEqual(rulesOf({ lang: 'zh-tw', value: '設定已儲存，背景執行', english: 'Settings saved' }), []);
  assert.deepEqual(lintTranslation({ lang: 'zh-tw', value: '设定已儲存', english: 'Settings saved' }).map((f) => f.message), ['simplified characters in zh-TW: 设']);
  // Characters both scripts write (后, 里) do not count.
  assert.deepEqual(rulesOf({ lang: 'zh-tw', value: '皇后 里長', english: 'x' }), []);
  assert.deepEqual(rulesOf({ lang: 'ja', value: '設定', english: 'Settings' }), []);
});

test('rule same-english: a translated area keeps English only where the STAY list covers every word', () => {
  const strict = { strict: true };
  // Nothing but placeholders, numbers, units and symbols.
  for (const english of ['{size} KB', '{count}k tok', '{label} ✓', '{h} h {m} min', '({what})', '{name} · {switch}']) {
    assert.deepEqual(uncoveredWords(english, 'de'), [], english);
  }
  // Section 1 names, for every language; a language's own Latin terms only for it.
  assert.deepEqual(uncoveredWords('Claude Code via OAR API', 'ja'), ['via']);
  assert.deepEqual(uncoveredWords('git checkout', 'zh-cn'), []);
  assert.deepEqual(uncoveredWords('detached HEAD', 'ja'), []);
  assert.deepEqual(uncoveredWords('Workers', 'es'), []);
  assert.deepEqual(uncoveredWords('Workers', 'ja'), ['Workers']);
  assert.deepEqual(uncoveredWords('Effort', 'zh-tw'), []);
  assert.deepEqual(uncoveredWords('Effort', 'fr'), ['Effort']);
  // A hyphen or space inside a term, and a plural -s, do not matter.
  assert.deepEqual(uncoveredWords('Sub-agents', 'de'), []);
  assert.deepEqual(uncoveredWords('Reasoning Effort', 'de'), []);
  assert.deepEqual(uncoveredWords('Reasoning-Effort', 'de'), []);
  assert.deepEqual(uncoveredWords('reasoning-effort', 'ja'), []);
  // A hyphenated stay term matches its hyphenated, joined and spaced forms.
  assert.deepEqual(uncoveredWords('API-Key, API Key, APIKeys', 'de'), []);
  assert.deepEqual(uncoveredWords('Dev-Server', 'de'), []);
  for (const lang of ['es', 'fr']) assert.deepEqual(uncoveredWords('fan-out, fanout, Fanouts, fan out', lang), [], lang);
  assert.deepEqual(uncoveredWords('fan-out', 'de'), ['fan-out']);
  assert.deepEqual(uncoveredWords('settled by {name}', 'zh-cn'), ['settled', 'by']);
  assert.deepEqual(rulesOf({ lang: 'de', value: 'Limits', english: 'Limits', ...strict }), ['same-english']);
  assert.deepEqual(rulesOf({ lang: 'de', value: 'Relay', english: 'Relay', ...strict }), []);
  // Only in areas that list the language as translated, and only when the text equals the English.
  assert.deepEqual(rulesOf({ lang: 'de', value: 'Limits', english: 'Limits' }), []);
  assert.deepEqual(rulesOf({ lang: 'de', value: 'Grenzen', english: 'Limits', ...strict }), []);
  for (const words of Object.values(BY_LANG)) for (const word of words) assert.equal(word, word.trim());
  assert.ok(STAY_GLOBAL.includes('OAR'));
});

test('warning rules: あなた in ja, 您 in zh, ASCII quotes around words', () => {
  assert.deepEqual(rulesOf({ lang: 'ja', value: 'あなたのセッション', english: 'Your session' }), ['ja-anata']);
  assert.deepEqual(rulesOf({ lang: 'zh-cn', value: '您的会话', english: 'Your session' }), ['zh-nin']);
  assert.deepEqual(rulesOf({ lang: 'zh-tw', value: '您的對話', english: 'Your conversation' }), ['zh-nin']);
  assert.deepEqual(rulesOf({ lang: 'de', value: 'Klick "Neue Sitzung"', english: 'Click "New session"' }), ['ascii-quotes']);
  assert.deepEqual(asciiQuoted('Setze "mode" auf {"a": 1}, <code>"a b"</code>'), []);
  assert.deepEqual(asciiQuoted('Wert "api.key" oder "{name}"'), []);
  assert.deepEqual(asciiQuoted('Klick „Neue Sitzung“'), []);
  for (const rule of ['ja-anata', 'zh-nin', 'ascii-quotes']) assert.equal(RULE_LEVEL[rule], 'warning', rule);
  for (const rule of ['placeholders', 'tags', 'plurals', 'fr-spacing', 'zh-script']) assert.equal(RULE_LEVEL[rule], 'error', rule);
});

test('checkCatalogs files each finding under its rule level; a partial plural set fails in any area', () => {
  const { english, kinds } = englishOf([
    "t('demo.limits', 'Limits');",
    "t('demo.mine', 'Your files');",
    "tp('demo.files', { one: '{count} file', other: '{count} files' }, { count });",
  ].join('\n'));
  const areas = [{ ...AREAS[0], translated: ['de', 'ja'] }, AREAS[1]];
  const { errors, warnings } = checkCatalogs({
    areas,
    english,
    kinds,
    catalogs: catalogsOf({
      demo: {
        de: { 'demo.limits': 'Limits', 'demo.mine': 'Deine Dateien', 'demo.files_one': '{count} Datei', 'demo.files_other': '{count} Dateien' },
        ja: { 'demo.limits': '制限', 'demo.mine': 'あなたのファイル', 'demo.files_other': '{count} 個' },
        // fr is not translated in this area: its gaps are notes, but a plural set it started must be whole.
        fr: { 'demo.files_one': '{count} fichier', 'demo.files_other': '{count} fichiers' },
      },
    }),
  });
  const byLevel = (rule) => (RULE_LEVEL[rule] === 'error' ? errors : warnings).join('\n');
  assert.match(byLevel('same-english'), /demo\/de\.json: demo\.limits: left in English \(Limits\)/);
  assert.match(byLevel('ja-anata'), /demo\/ja\.json: demo\.mine: あなた/);
  assert.match(byLevel('plurals'), /demo\/fr\.json: demo\.files: some plural categories but not all \(fr has one, many, other\)/);
  assert.equal(errors.concat(warnings).length, 3, errors.concat(warnings).join('\n'));
});

test('allow entries: the kept ja actor keys quiet ja-anata for that key and language only', () => {
  assert.deepEqual([...ALLOW['ja-anata'].ja].sort(), [
    'media.text.fromYou', 'pipelineEditor.who.you', 'pipelines.view.actorYou', 'pipelines.view.actorYouOtherTab',
  ]);
  assert.equal(isAllowed('ja-anata', 'ja', 'media.text.fromYou'), true);
  assert.equal(isAllowed('ja-anata', 'ja', 'media.text.byYou'), false);
  assert.equal(isAllowed('zh-nin', 'ja', 'media.text.fromYou'), false);
  // Only warning rules have allow entries: an error is fixed, never allowed.
  for (const rule of Object.keys(ALLOW)) assert.equal(RULE_LEVEL[rule], 'warning', rule);
  const areas = [{ key: 'media', side: 'web', status: 'todo', translated: ['ja'], dynamicKeys: [], files: [] }];
  const { english, kinds } = buildEnglish(areas, extractFromJs("t('media.text.fromYou', 'You'); t('media.text.byYou', 'Sent by you');", 'app/media.mjs'));
  const { errors, warnings } = checkCatalogs({
    areas,
    english,
    kinds,
    catalogs: catalogsOf({ media: { ja: { 'media.text.byYou': 'あなたが送信', 'media.text.fromYou': 'あなた' } } }),
  });
  assert.deepEqual(errors, []);
  assert.equal(warnings.length, 1, warnings.join('\n'));
  assert.match(warnings[0], /media\/ja\.json: media\.text\.byYou: あなた.*\[ja-anata\]/);
});

test('the bundles: every area of a language merged, sorted, the same output for the same input', () => {
  const catalogs = catalogsOf({
    demo: { de: { 'demo.b': 'B', 'demo.a': 'A' } },
    other: { de: { 'other.c': 'C' }, ja: { 'other.c': 'シー' } },
  });
  const first = buildBundles(AREAS, catalogs);
  assert.deepEqual([...first.keys()], ['de', 'es', 'fr', 'ja', 'zh-cn', 'zh-tw']);
  assert.equal(first.get('de'), '{\n  "demo.a": "A",\n  "demo.b": "B",\n  "other.c": "C"\n}\n');
  assert.equal(first.get('ja'), '{\n  "other.c": "シー"\n}\n');
  assert.equal(first.get('es'), '{}\n');
  const reordered = catalogsOf({
    other: { ja: { 'other.c': 'シー' }, de: { 'other.c': 'C' } },
    demo: { de: { 'demo.a': 'A', 'demo.b': 'B' } },
  });
  assert.deepEqual([...buildBundles([...AREAS].reverse(), reordered)], [...first]);
});

test('English left outside t() in a converted file', () => {
  const source = [
    "import { t } from './i18n-core.mjs';",
    "el.textContent = 'Saved';",
    "el.textContent = t('demo.saved', 'Saved');",
    "const msg = 'Could not save the file.';",
    "button.setAttribute('aria-label', 'Close');",
    "console.warn('Something went wrong here.');",
    "throw new Error('Internal failure happened.');",
    "const proto = 'Allow once'; // i18n-ignore: a card choice value, protocol",
    "const cls = 'settings-row settings-gap';",
    "const event = 'click keydown';",
    "const map = { 'Some Key': 1 };",
    'el.innerHTML = `<button>${t(\'demo.ok\', \'OK\')}</button><span>Not wrapped here</span>`;',
  ].join('\n');
  assert.deepEqual(hardCodedEnglish(source), [
    { line: 2, text: 'Saved' },
    { line: 4, text: 'Could not save the file.' },
    { line: 5, text: 'Close' },
    { line: 12, text: '</button><span>Not wrapped here</span>' },
  ]);
});

test('rule 6 exemption: SQL is no text, whole templates included', () => {
  const source = [
    "const a = db.prepare('SELECT title FROM conversations WHERE id = ?');",
    'const b = db.prepare(`SELECT * FROM ${TABLE} WHERE bot_id = ? AND conversation_id = ?`);',
    'const c = db.prepare(`',
    '  UPDATE ${TABLE} SET is_default = 0 WHERE bot_id = ? AND is_default = 1',
    '`);',
    "const d = 'Select a session to go on.';",
    'const e = `Delete ${name} from the list?`;',
  ].join('\n');
  // Only an upper-case keyword counts: "Select …" and "Delete …" are texts.
  assert.deepEqual(hardCodedEnglish(source), [
    { line: 6, text: 'Select a session to go on.' },
    { line: 7, text: 'from the list?' },
  ]);
  for (const keyword of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'WITH', 'PRAGMA', 'REPLACE']) {
    assert.deepEqual(hardCodedEnglish(`const q = '${keyword} something here for the table.';`), [], keyword);
  }
});

test('rule 6 exemption: log calls, on console, logger and log, and the log helpers', () => {
  const source = [
    "logger?.warn?.(`[bots] bot ${id}: a notice failed: ${error}`);",
    "logger.error('The poll failed and stops here.');",
    "log.info('The relay started its bots.');",
    "log('warn', `bot ${id}: the token was replaced`);",
    "warn(`card ${id}: the answer from Telegram was not taken: ${error}`);",
    "dbg('A debug line for the log.');",
    "say(ctx, 'Only text messages are taken.');",
    "item.log('Not a log helper here.');",
    "function log(level, text) { logger?.[level]?.(`[bots] ${text}`); }",
    "const warn = (text) => log('warn', text);",
    "const { dbg = console.debug } = options;",
  ].join('\n');
  assert.deepEqual(hardCodedEnglish(source), [
    { line: 7, text: 'Only text messages are taken.' },
    { line: 8, text: 'Not a log helper here.' },
  ]);
  // Without those definitions a bare warn(), log() or dbg() is no log: its texts are findings.
  const bare = source.split('\n').slice(0, 8).join('\n');
  assert.deepEqual(hardCodedEnglish(bare).map((finding) => finding.line), [5, 6, 7, 8]);
});

test('rule 6: a bare warn() that builds warnings a person reads is no log', () => {
  // The shape of pipeline-relay-names.mjs remoteCallWarnings: warn() returns a warning object.
  const source = [
    "const warn = (code, message, path = [...at, 'pipeline']) => ({ code, message: `segment ${call.segment}: ${message}`, path });",
    "if (facts.refused) return [warn(REMOTE_CALL_WARNINGS.refused, `${where} could not be checked: ${facts.refused}`)];",
    "out.push(warn(REMOTE_CALL_WARNINGS.ports, `The pipeline has no input ${name}.`, [...at, 'inputs', name]));",
  ].join('\n');
  assert.deepEqual(hardCodedEnglish(source, { server: true }).map((finding) => finding.line), [2, 3]);
});

test('rule 6 exemption: a relay file\'s error messages, never the app\'s', () => {
  const source = [
    "const failure = new Error('The bots tables are missing.');",
    "return Promise.reject(new BotServiceError('This bot is polling already.', { status: 409 }));",
    "const shown = 'This bot is polling already.';",
  ].join('\n');
  assert.deepEqual(hardCodedEnglish(source, { server: true }), [{ line: 3, text: 'This bot is polling already.' }]);
  // In the app (server/public) an error's message is what the person reads: still a finding.
  assert.deepEqual(hardCodedEnglish(source).map((finding) => finding.line), [1, 2, 3]);
  // Only the message, the first argument: a title the card shows is still a finding.
  const titled = "throwLater(new BotServiceError('x', { title: 'A title the card shows.' }));";
  assert.deepEqual(hardCodedEnglish(titled, { server: true }), [{ line: 1, text: 'A title the card shows.' }]);
  // Code first: a code-like first argument, then the message.
  const coded = [
    "const d = relayLater(new RelayAskError('notFound', 'No such ask on this relay.'));",
    "const e = new McpUpstreamError('UPSTREAM_TIMEOUT', `The server ${name} did not answer.`);",
    "const f = new RelayEventError('Not a code here.', 'A second text is shown.');",
    "const g = new RelayAskError('badInput', 'The message is skipped.', { title: 'A title the card shows.' });",
    "const h = new SecretError(SECRET_ERRORS.ownerMade, `${name} was set by the owner. Ask them.`, 403);",
    "const i = new ProjectError(code, 'The change was refused.', details);",
    "const j = new ProjectError(codeOf(body), 'A call is no code.');",
    "const k = new ProjectError(code, text(body.error) || 'The change was refused.', details);",
    "const l = new BotServiceError('x', { title: 'An object is no message.' });",
  ].join('\n');
  assert.deepEqual(hardCodedEnglish(coded, { server: true }), [
    { line: 3, text: 'A second text is shown.' },
    { line: 4, text: 'A title the card shows.' },
    { line: 7, text: 'A call is no code.' },
    { line: 9, text: 'An object is no message.' },
  ]);
});

test('tests that pin English; index.html text without data-i18n', () => {
  const values = new Set(['Saved', 'Send it now']);
  const testSource = "assert.equal(el.textContent, 'Saved');\nassert.equal(x, 'Send it now'); // i18n-ignore: checks the fallback\nassert.equal(y, 'ok');";
  assert.deepEqual(pinnedEnglish(testSource, values), [{ line: 1, text: 'Saved' }]);
  // One lowercase word is an id as often as a text: never a pin; a capitalised word or a phrase is.
  const words = new Set(['open', 'merged', 'Open', 'not merged']);
  const idSource = "const a = { state: 'open' };\nassert.equal(b, 'merged');\nassert.equal(c, 'Open');\nassert.equal(d, 'not merged');";
  assert.deepEqual(pinnedEnglish(idSource, words), [{ line: 3, text: 'Open' }, { line: 4, text: 'not merged' }]);
  // A test pins its own area's English and common's, not another area's.
  const english = new Map([['demo', { 'demo.a': 'Saved' }], ['common', { 'common.b': 'just now' }], ['other', { 'other.c': 'Send it now' }]]); // i18n-ignore: fixture catalog
  assert.deepEqual([...areaPinValues(english, 'demo')].sort(), ['Saved', 'just now']); // i18n-ignore: fixture catalog
  assert.deepEqual([...areaPinValues(english, 'other')].sort(), ['Send it now', 'just now']); // i18n-ignore: fixture catalog
  const html = '<div><label data-i18n="demo.a">Language</label> <span>Plain text</span><input title="Tip" data-i18n-attr="title:demo.tip"><b title="No key">x</b><code translate="no">npm run</code><script>const a = "Not markup";</script></div>';
  assert.deepEqual(untaggedHtmlText(html).map((finding) => finding.text), ['Plain text', 'title="No key"']);
});

test('index.html regions: only the converted parts are scanned; a missing marker is a finding', () => {
  const html = '<p>Done part</p>\n<div id="next">\n<p>Later part</p>\n</div>';
  const findings = untaggedHtmlText(html);
  assert.deepEqual(regionFindings(html, [{ from: '', to: '<div id="next"' }], findings).map((finding) => finding.text), ['Done part']);
  assert.deepEqual(regionFindings(html, [{ from: '<div id="next"', to: '' }], findings).map((finding) => finding.text), ['Later part']);
  assert.match(regionFindings(html, [{ from: '<nav', to: '' }], findings)[0].text, /marker not found: <nav/);
  // The <code> inside a data-i18n-html element belongs to its text.
  assert.deepEqual(untaggedHtmlText('<p data-i18n-html="demo.run">Run <code>npm test</code> first.</p><p>Run <code>npm test</code></p>').map((finding) => finding.text), ['Run', 'npm test']);
});

test('rule 6 test pins: phrases in every test, single words in the area\'s own tests', () => {
  const english = new Map([ // i18n-ignore: fixture catalog
    ['demo', { 'demo.send': 'Send', 'demo.sent': 'Message sent to the chat', 'demo.state': 'open' }],
    ['other', { 'other.plan': 'Plan', 'other.saved': 'Saved to the plan' }],
    ['common', { 'common.ago': 'just now', 'common.api': 'API' }], // i18n-ignore: fixture catalog
  ]);
  const { phrases, words } = testPinValues(english, ['demo']);
  // Phrases of the converted areas and common only; never one word.
  assert.deepEqual([...phrases].sort(), ['Message sent to the chat', 'just now']); // i18n-ignore: fixture catalog
  assert.deepEqual([...words('demo')].sort(), ['API', 'Send', 'open']);
  const someTest = "assert.equal(a, 'Message sent to the chat');\nassert.equal(b, 'Send');\nassert.equal(c, 'open');"; // i18n-ignore: fixture test
  assert.deepEqual(pinnedEnglish(someTest, phrases), [{ line: 1, text: 'Message sent to the chat' }]); // i18n-ignore: fixture test
  // In the area's own tests one capitalised word counts too, one lowercase word never.
  assert.deepEqual(pinnedEnglish(someTest, words('demo')), [{ line: 2, text: 'Send' }]);
  assert.equal(isPhrase('Send it'), true);
  assert.equal(isPhrase(' Send '), false);
});

test('rule 6 test pins: dataKeys values only in the area\'s own tests', () => {
  const english = new Map([ // i18n-ignore: fixture catalog
    ['cards', { 'cards.choice.allowOnce': 'Allow once', 'cards.header.safety': 'Safety check', 'cards.title.waiting': 'A card waits for you' }],
    ['common', {}],
  ]);
  const area = { key: 'cards', dataKeys: ['cards.choice.*', 'cards.header.safety'] };
  const { phrases, own } = testPinValues(english, [area]);
  const otherTest = "const card = { choices: ['Allow once'], header: 'Safety check' };\nassert.equal(title, 'A card waits for you');"; // i18n-ignore: fixture test
  // Outside the area's own tests a dataKeys value is data: not flagged; another phrase still is.
  assert.deepEqual(pinnedEnglish(otherTest, phrases), [{ line: 2, text: 'A card waits for you' }]); // i18n-ignore: fixture test
  // In its own tests the same values are looked for.
  const ownTest = "assert.equal(button.text, 'Allow once');\nassert.equal(head, 'Safety check');"; // i18n-ignore: fixture test
  assert.deepEqual(pinnedEnglish(ownTest, own('cards')).map((finding) => finding.line), [1, 2]);
  assert.equal(own('cards').has('A card waits for you'), false, 'other phrases are found by the every-test scan');
  // Globs: a prefix with *, or a whole key.
  assert.equal(matchesKeyGlob(['cards.choice.*'], 'cards.choice.deny'), true);
  assert.equal(matchesKeyGlob(['cards.header.safety'], 'cards.header.safetyCheck'), false);
  assert.equal(matchesKeyGlob(undefined, 'cards.choice.deny'), false);
});

test('dataKeys globs: the whole area and a bare * are refused', () => {
  assert.match(dataKeysProblem('cards', '*'), /whole area/);
  assert.match(dataKeysProblem('cards', 'cards.*'), /whole area/);
  assert.match(dataKeysProblem('cards', 'cards.choice*'), /bare \*/);
  assert.match(dataKeysProblem('cards', 'cards*'), /bare \*/);
  assert.match(dataKeysProblem('cards', 'cards.*.allow'), /before its end/);
  assert.match(dataKeysProblem('cards', ''), /empty/);
  assert.equal(dataKeysProblem('cards', 'cards.choice.*'), '');
  assert.equal(dataKeysProblem('cards', 'cards.header.safety'), '');
  // Another area's whole prefix is not this area's: it matches no key, which the gate says on its own.
  assert.equal(dataKeysProblem('cards', 'inbox.*'), '');
});

test('rule 6 test pins: a unit test is checked against the areas it imports, an e2e spec against every area', () => {
  const english = new Map([ // i18n-ignore: fixture catalog
    ['demo', { 'demo.sent': 'Message sent to the chat' }],
    ['other', { 'other.saved': 'Saved to the plan' }],
    ['common', { 'common.ago': 'just now' }], // i18n-ignore: fixture catalog
  ]);
  const { phrases, phrasesOf } = testPinValues(english, ['demo', 'other']);
  const fileAreas = new Map([['server/public/app/demo-view.mjs', 'demo'], ['server/public/app/other-view.mjs', 'other']]);
  const ownAreas = new Map([['server/public/app/demo-view.test.mjs', new Set(['demo'])]]);
  const body = "assert.equal(a, 'Message sent to the chat');\nassert.equal(b, 'Saved to the plan');\nassert.equal(c, 'just now');"; // i18n-ignore: fixture test
  // The import case: a test that imports another area's module is checked against that area too.
  const importing = `import { x } from './other-view.mjs';\nimport {\n  y,\n} from '../app/demo-view.mjs';\n${body}`;
  assert.deepEqual(moduleImports(importing), ['./other-view.mjs', '../app/demo-view.mjs']);
  assert.deepEqual([...testPhraseAreas('server/public/app/a.test.mjs', importing, { fileAreas })].sort(), ['demo', 'other']);
  // An own-stem test without imports: its own area and common; another area's phrase is data there.
  const own = testPhraseAreas('server/public/app/demo-view.test.mjs', body, { fileAreas, ownAreas });
  assert.deepEqual([...own], ['demo']);
  assert.deepEqual(pinnedEnglish(body, phrasesOf([...own])).map((finding) => finding.line), [1, 3]);
  // A unit test that touches no converted area: common only.
  const loose = testPhraseAreas('server/services/c.test.mjs', "import { z } from './z.mjs';\n" + body, { fileAreas, ownAreas });
  assert.equal(loose.size, 0);
  assert.deepEqual(pinnedEnglish(body, phrasesOf([...loose])).map((finding) => finding.line), [3]);
  // The spec case: an e2e spec is checked against every converted area, imports or not.
  assert.equal(isE2eSpec('tests/inbox.spec.mjs'), true);
  assert.equal(isE2eSpec('server/public/app/a.test.mjs'), false);
  assert.equal(isE2eSpec('server/e.spec.mjs'), false);
  assert.deepEqual(pinnedEnglish(body, phrases).map((finding) => finding.line), [1, 2, 3]);
  // An area that is not converted adds nothing.
  assert.deepEqual([...phrasesOf(['todo-area'])], ['just now']); // i18n-ignore: fixture test
});

test('rule 6 test pins: multi-line and dynamic imports count, transitive ones do not', () => {
  const english = new Map([ // i18n-ignore: fixture catalog
    ['demo', { 'demo.sent': 'Message sent to the chat' }],
    ['common', {}],
  ]);
  const { phrasesOf } = testPinValues(english, ['demo']);
  const fileAreas = new Map([['server/public/app/demo-view.mjs', 'demo']]);
  const pin = "assert.equal(a, 'Message sent to the chat');"; // i18n-ignore: fixture test
  // A multi-line import with comments in its braces, a default with names, a namespace, a re-export.
  const multi = "import {\n  a, // note\n  b /* why */,\n} from './z.mjs';\nimport x, { y } from './w.mjs';\nimport * as m from './v.mjs';\nexport * from './u.mjs';\nimport './side.mjs';";
  assert.deepEqual(moduleImports(multi), ['./z.mjs', './w.mjs', './v.mjs', './u.mjs', './side.mjs']);
  // Dynamic imports with a literal specifier, single or double quoted; a computed one names nothing.
  const dynamic = "const view = await import('./demo-view.mjs');\nconst other = import(\"../lib/y.mjs\");\nconst lazy = import(`./${name}.mjs`);\nconst late = import(name);";
  assert.deepEqual(moduleImports(dynamic), ['./demo-view.mjs', '../lib/y.mjs']);
  // A phrase reached only through a dynamic import is flagged.
  const viaDynamic = testPhraseAreas('server/public/app/a.test.mjs', `${dynamic}\n${pin}`, { fileAreas });
  assert.deepEqual([...viaDynamic], ['demo']);
  assert.deepEqual(pinnedEnglish(pin, phrasesOf([...viaDynamic])).map((finding) => finding.line), [1]);
  // Through a helper that imports the area module, it is not (imports are not followed).
  const viaHelper = testPhraseAreas('server/public/app/a.test.mjs', `import { h } from './demo-helper.mjs';\n${pin}`, { fileAreas });
  assert.equal(viaHelper.size, 0);
});

test('rule 6 test pins: titles and assertion messages are no pins, compared values are', () => {
  const values = new Set(['Message sent to the chat', 'Saved to the plan']); // i18n-ignore: fixture catalog
  const lines = (source) => pinnedEnglish(source, values).map((finding) => finding.line);
  // Titles, with their variants, as strings and templates.
  assert.deepEqual(lines([
    "test('Message sent to the chat', () => {});",
    "describe.skip(\"Message sent to the chat\", () => {});",
    'it.only(`Saved to the plan`, () => {});',
    "suite.todo('Saved to the plan');",
    "test(`Message sent to the chat ${n}`, () => {});",
    "describe.serial('Message sent to the chat', () => {});",
    "test.describe.parallel('Saved to the plan', () => {});",
    "describe.serial.only('Saved to the plan', () => {});",
  ].join('\n')), []);
  // Assertion messages: after the compared values, and expect()'s second argument.
  assert.deepEqual(lines([
    "assert.equal(sent, true, 'Message sent to the chat');",
    "assert.ok(saved, 'Saved to the plan');",
    "assert(saved, 'Saved to the plan');",
    "assert.deepEqual(rows, [], `Message sent to the chat`);",
    "assert.throws(() => run(), 'Saved to the plan');",
    "assert.strict.equal(a, b, 'Saved to the plan');",
    "expect(toast, 'Message sent to the chat').toBeVisible();",
  ].join('\n')), []);
  // A compared value stays a pin, on the same line as a title or a message.
  assert.deepEqual(lines([
    "test('Saved to the plan', () => { assert.equal(toast(), 'Message sent to the chat'); });",
    "assert.equal(toast(), 'Message sent to the chat', 'Saved to the plan');",
    "assert.ok(text === 'Saved to the plan');",
    "assert.deepEqual(labels, ['Saved to the plan', 'x'], 'Message sent to the chat');",
    "expect(text).toBe('Saved to the plan');",
    "await expect(page.locator('#t')).toHaveText('Message sent to the chat');",
  ].join('\n')), [1, 2, 3, 4, 5, 6]);
});

test('rule hidden-call: a t*() call with a literal key on an i18n-ignore line', () => {
  const mark = '// i18n-ignore: why';
  const source = [
    `const a = t('demo.status.sent', 'Sent'); ${mark}`,
    `const b = tp('demo.count', n, '{count} item'); ${mark}`,
    `el.innerHTML = tHtml('demo.tip', '<b>Tip</b>'); ${mark}`,
    `const c = tServer(locale, 'demo.done', 'Done'); ${mark}`,
    `const d = t(key, 'Sent'); ${mark}`,
    `const e = i18n.t('demo.member', 'x'); ${mark}`,
    "const f = t('demo.status.kept', 'Kept');",
    `const g = 'Plain'; ${mark}`,
  ].join('\n');
  assert.deepEqual(hiddenCalls(source), [
    { line: 1, fn: 't', key: 'demo.status.sent' },
    { line: 2, fn: 'tp', key: 'demo.count' },
    { line: 3, fn: 'tHtml', key: 'demo.tip' },
    { line: 4, fn: 'tServer', key: 'demo.done' },
  ]);
  assert.deepEqual(hiddenCalls("const a = t('demo.a', 'A');"), []);
  assert.equal(RULE_LEVEL['hidden-call'], 'error');
});

test('rule stale-ignore: an i18n-ignore mark that names a converted area, by key or id', () => {
  const converted = [{ id: 'W90', key: 'demo', status: 'converted' }];
  const source = [
    "assert.equal(a, 'Sent'); // i18n-ignore: owned by demo (the toast)",
    "assert.equal(b, 'Sent'); // i18n-ignore: owned by W90",
    "assert.equal(c, 'Sent'); // i18n-ignore: owned by other",
    "assert.equal(d, 'Sent'); // i18n-ignore: checks the fallback",
    "assert.equal(e, 'Sent'); // owned by demo",
  ].join('\n');
  assert.deepEqual(staleIgnores(source, converted), [{ line: 1, area: 'demo' }, { line: 2, area: 'demo' }]);
  assert.deepEqual(staleIgnores(source, []), []);
  assert.equal(RULE_LEVEL['stale-ignore'], 'error');
});

test('rule 6 test pins read every *.test.mjs and the e2e specs under tests/', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'i18n-pins-'));
  for (const file of ['shared/a.test.mjs', 'server/public/app/b.test.mjs', 'tests/c.spec.mjs', 'tests/helpers/d.mjs', 'server/e.spec.mjs', 'node_modules/f.test.mjs', 'fixtures/g.test.mjs']) {
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), '');
  }
  assert.deepEqual(listTestFiles(root), ['server/public/app/b.test.mjs', 'shared/a.test.mjs', 'tests/c.spec.mjs']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('the sample is deterministic per seed', () => {
  const items = Array.from({ length: 50 }, (_, index) => `k${index}`);
  assert.deepEqual(pickSample(items, 20, 'demo'), pickSample(items, 20, 'demo'));
  assert.equal(new Set(pickSample(items, 20, 'demo')).size, 20);
  assert.deepEqual(pickSample(['a', 'b'], 20, 'demo'), ['a', 'b']);
});

test('tEn reads the English catalog and throws on a missing key', () => {
  const catalog = { 'demo.greet': 'Hello {name}', 'demo.files_one': '{count} file', 'demo.files_other': '{count} files' };
  assert.equal(tEn('demo.greet', { name: 'Ada' }, { catalog }), 'Hello Ada');
  assert.equal(tEn('demo.files', { count: 1 }, { catalog }), '1 file');
  assert.equal(tEn('demo.files', { count: 4 }, { catalog }), '4 files');
  assert.throws(() => tEn('demo.nope', {}, { catalog }), /no en\.json has the key "demo\.nope"/);
  // The real catalogs: the library's own texts.
  assert.equal(tEn('common.language.label'), 'Language');
});
