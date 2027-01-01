import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { INDEX_HTML, trimCss, trimIndexHtml } from './index-html-trim.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(repoRoot, INDEX_HTML), 'utf8');
const STYLE = /^<style>\n([\s\S]*?)\n<\/style>$/gm;
const styles = (html) => [...html.matchAll(STYLE)].map((m) => m[1]);

// A CSS reader of its own, apart from the trimmer: tokens (whitespace,
// strings, url(), braces, semicolons, words; comments dropped), then the
// nested rules with their selectors and declarations, whitespace read as one
// space. Two texts with the same tree are the same style sheet.
function tokens(css) {
  const out = [];
  let i = 0;
  const push = (t, v = '') => out.push({ t, v });
  while (i < css.length) {
    const c = css[i];
    if (/\s/.test(c)) {
      while (i < css.length && /\s/.test(css[i])) i += 1;
      push('ws');
    } else if (css.startsWith('/*', i)) {
      const close = css.indexOf('*/', i + 2);
      i = close < 0 ? css.length : close + 2;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < css.length && css[j] !== c && css[j] !== '\n') j += css[j] === '\\' ? 2 : 1;
      push('str', css.slice(i, j + 1));
      i = j + 1;
    } else if ('{};'.includes(c)) {
      push(c);
      i += 1;
    } else {
      const url = /^url\(\s*[^"'\s)][^)]*\)/i.exec(css.slice(i));
      if (url && !/[\w-]/.test(css[i - 1] || '')) {
        push('word', url[0]);
        i += url[0].length;
        continue;
      }
      let j = i;
      while (j < css.length && !/\s/.test(css[j]) && !'{};"\''.includes(css[j]) && !css.startsWith('/*', j)) j += css[j] === '\\' ? 2 : 1;
      push('word', css.slice(i, j));
      i = j;
    }
  }
  return out;
}

const text = (list) => list.map((tok) => (tok.t === 'ws' ? ' ' : tok.v)).join('').replace(/ +/g, ' ').trim();

function sheet(css) {
  const list = tokens(css);
  let at = 0;
  const block = () => {
    const items = [];
    let run = [];
    const flush = () => {
      const value = text(run);
      run = [];
      if (!value) return;
      const colon = value.indexOf(':');
      items.push(colon > 0
        ? { name: value.slice(0, colon).trim(), value: value.slice(colon + 1).trim() }
        : { statement: value });
    };
    while (at < list.length) {
      const tok = list[at++];
      if (tok.t === '}') break;
      if (tok.t === ';') flush();
      else if (tok.t === '{') {
        const prelude = text(run);
        run = [];
        items.push({ selectors: prelude.split(',').map((part) => part.trim()), body: block() });
      } else run.push(tok);
    }
    flush();
    return items;
  };
  return block();
}

function count(items) {
  let rules = 0;
  let declarations = 0;
  for (const item of items) {
    if (item.body) {
      rules += 1;
      const inner = count(item.body);
      rules += inner.rules;
      declarations += inner.declarations;
    } else if (item.name) declarations += 1;
  }
  return { rules, declarations };
}

test('the shipped index.html style reads as the same rules, selectors and declarations, in order', () => {
  const trimmed = trimIndexHtml(source);
  const before = styles(source);
  const after = styles(trimmed);
  assert.ok(before.length >= 1, `${INDEX_HTML} has a <style> block on lines of its own`);
  assert.equal(after.length, before.length);
  before.forEach((css, index) => {
    const tree = sheet(css);
    assert.deepEqual(sheet(after[index]), tree);
    const { rules, declarations } = count(tree);
    assert.ok(rules > 1000 && declarations > 3000, `the compare reads the whole sheet (${rules} rules, ${declarations} declarations)`);
  });
});

test('only the style changes: the markup and scripts are byte for byte the source', () => {
  const trimmed = trimIndexHtml(source);
  const outside = (html) => html.replace(STYLE, '<style></style>');
  assert.equal(outside(trimmed), outside(source));
  assert.ok(source.length - trimmed.length > 80_000, `the trim saves ${source.length - trimmed.length} bytes`);
});

test('the trimmed style has no comment, no indentation and no blank line', () => {
  for (const css of styles(trimIndexHtml(source))) {
    const lines = css.split('\n');
    assert.deepEqual(lines.filter((line) => line.trim() === ''), []);
    assert.deepEqual(lines.filter((line) => /^\s/.test(line) || /\s$/.test(line)), []);
    assert.deepEqual(tokens(css).filter((tok) => tok.t === 'word' && tok.v.includes('/*')), []);
    assert.ok(!css.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '').includes('/*'), 'no comment outside a string');
  }
});

test('strings, url(), escapes and a comment between two tokens are kept as written', () => {
  const css = [
    '  /* a comment */',
    '  .a::before { content: "/* not a comment */   x"; }',
    "  .b::after {  content:  'it\\'s  /*' ; }",
    '  .c { background: url(data:image/png;base64,/*x*/AAAA) no-repeat; }',
    '  .d/**/.e { color: red /* inline */ ; }',
    '',
    '',
    '  .f\\/\\*g { margin: 0   auto; }',
    '  --shadow: 0 0 1px,',
    '    0 2px 4px;',
  ].join('\n');
  assert.equal(trimCss(css), [
    '.a::before { content: "/* not a comment */   x"; }',
    ".b::after {  content:  'it\\'s  /*' ; }",
    '.c { background: url(data:image/png;base64,/*x*/AAAA) no-repeat; }',
    '.d/**/.e { color: red ; }',
    '.f\\/\\*g { margin: 0   auto; }',
    '--shadow: 0 0 1px,',
    '0 2px 4px;',
  ].join('\n'));
  assert.deepEqual(sheet(trimCss(css)), sheet(css));
});

test('the trim is idempotent and an unclosed comment drops to the end', () => {
  const once = trimIndexHtml(source);
  assert.equal(trimIndexHtml(once), once);
  assert.equal(trimCss('.a { color: red; }\n  /* never closed'), '.a { color: red; }');
});

// A hex escape ends at a space: trimmed, `.\31 \n.foo` would lose the line
// break after it and read as one compound selector. The pack stops instead.
test('a style with a backslash stops the trim with an error that names the file and the reason', () => {
  const html = '<p>a\\b</p>\n<style>\n.\\31 \n.foo { color: red; }\n</style>\n';
  assert.throws(() => trimIndexHtml(html), (error) => error.message.startsWith(`${INDEX_HTML}: its <style> holds a backslash`)
    && /stops rather than ship CSS that may read differently/.test(error.message));
  // Outside the style a backslash is markup, left alone.
  const markup = '<p>a\\b</p>\n<style>\n.a { color: red; }\n</style>\n';
  assert.equal(trimIndexHtml(markup), markup);
});
