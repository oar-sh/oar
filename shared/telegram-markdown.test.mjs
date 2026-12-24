import test from 'node:test';
import assert from 'node:assert/strict';

import { TELEGRAM_MESSAGE_LIMIT, createTelegramApiClient, plainWithLinks, splitTelegramEntities } from './telegram-api.mjs';
import { MARKDOWN_MAX_CHARS, MARKDOWN_MAX_NESTING, MarkdownLimitError, inlineMarkdown, markdownToTelegram } from './telegram-markdown.mjs';

const TOKEN = '123456:TEST-not-a-real-token';
const BASE = 'https://telegram.test';

const spans = ({ text, entities }) => entities.map((e) => [e.type, text.slice(e.offset, e.offset + e.length), ...(e.url ? [e.url] : []), ...(e.language ? [e.language] : [])]);

test('inline marks: bold, italic, strikethrough, code, links; the marks leave the text', () => {
  const out = markdownToTelegram('Some **bold**, __also__, *it*, _it2_, ~~old~~, `co*de` and [docs](https://example.com/a).');
  assert.equal(out.text, 'Some bold, also, it, it2, old, co*de and docs.');
  assert.deepEqual(spans(out), [
    ['bold', 'bold'], ['bold', 'also'], ['italic', 'it'], ['italic', 'it2'], ['strikethrough', 'old'], ['code', 'co*de'], ['text_link', 'docs', 'https://example.com/a'],
  ]);
});

test('nested marks and a run of three', () => {
  assert.deepEqual(spans(markdownToTelegram('**bold *and it***')), [['bold', 'bold and it'], ['italic', 'and it']]);
  const both = markdownToTelegram('***both***');
  assert.equal(both.text, 'both');
  assert.deepEqual(both.entities.map((e) => e.type).sort(), ['bold', 'italic']);
});

test('what is not a mark stays as written: snake_case, a lone star, escapes, an unclosed mark', () => {
  const out = markdownToTelegram('snake_case_name and 2 * 3 * 4, \\*not it\\*, **open and `x');
  assert.equal(out.text, 'snake_case_name and 2 * 3 * 4, *not it*, **open and `x');
  assert.deepEqual(out.entities, []);
});

test('a link keeps its URL only for http(s), tg: and mailto:; any other shows its target', () => {
  assert.deepEqual(spans(markdownToTelegram('[a](tg://resolve?domain=x) [b](mailto:user@example.com)')), [
    ['text_link', 'a', 'tg://resolve?domain=x'], ['text_link', 'b', 'mailto:user@example.com'],
  ]);
  const odd = markdownToTelegram('[file](./docs/a.md) and [x](javascript:void)');
  assert.equal(odd.text, 'file (./docs/a.md) and x (javascript:void)');
  assert.deepEqual(odd.entities, []);
  assert.deepEqual(spans(markdownToTelegram('![chart](https://example.com/c.png)')), [['text_link', 'chart', 'https://example.com/c.png']]);
});

test('code blocks: a pre entity with its language, their content untouched', () => {
  const out = markdownToTelegram('Run:\n\n```js\nconst a = **b**;\n  indented();\n```\n\nDone.');
  assert.equal(out.text, 'Run:\n\nconst a = **b**;\n  indented();\n\nDone.');
  assert.deepEqual(spans(out), [['pre', 'const a = **b**;\n  indented();', 'js']]);
  assert.deepEqual(spans(markdownToTelegram('~~~\nunclosed\nblock')), [['pre', 'unclosed\nblock']]);
});

test('headings become a bold line, tables plain lines, bullets and rules plain, quotes a blockquote', () => {
  const out = markdownToTelegram('# Plan **now**\n\n| Name | Count |\n|:-----|------:|\n| a \\| b | **2** |\n| c | 3 |\n\n- one\n  * two\n\n---\n> quoted\n> lines');
  assert.equal(out.text, 'Plan now\n\nName · Count\na | b · 2\nc · 3\n\n• one\n  • two\n\n———\nquoted\nlines');
  assert.deepEqual(spans(out), [['bold', 'Plan now'], ['bold', 'now'], ['bold', '2'], ['blockquote', 'quoted\nlines']]);
  const noTable = markdownToTelegram('a | b\nnot a separator');
  assert.equal(noTable.text, 'a | b\nnot a separator');
});

test('offsets are UTF-16 units: emoji and astral characters before a mark', () => {
  const out = markdownToTelegram('🦦 **otter** 𝒳 `x`');
  assert.equal(out.text, '🦦 otter 𝒳 x');
  assert.deepEqual(spans(out), [['bold', 'otter'], ['code', 'x']]);
  assert.equal(out.entities[0].offset, 3);
});

test('the result is trimmed and an empty text has no entities', () => {
  assert.deepEqual(markdownToTelegram('\n\n  **x**  \n\n'), { text: 'x', entities: [{ type: 'bold', offset: 0, length: 1 }] });
  assert.deepEqual(markdownToTelegram('```\n```'), { text: '', entities: [] });
  assert.deepEqual(inlineMarkdown(''), { text: '', entities: [] });
});

// ── The split ────────────────────────────────────────────────────────────────

test('the split never cuts an entity that fits a piece, and keeps each piece within the limit', () => {
  const md = `${'word '.repeat(9)}**bold run of words here** and [a link](https://example.com) end\n\`\`\`\n${'code line\n'.repeat(12)}\`\`\``;
  const formatted = markdownToTelegram(md);
  const pieces = splitTelegramEntities(formatted, 64);
  const all = pieces.flatMap(spans);
  for (const piece of pieces) {
    assert.ok(piece.text.length <= 64 && piece.text === piece.text.trim());
    for (const e of piece.entities) assert.ok(e.offset >= 0 && e.length > 0 && e.offset + e.length <= piece.text.length);
  }
  assert.ok(all.some(([type, text]) => type === 'bold' && text === 'bold run of words here'));
  assert.ok(all.some(([type, text]) => type === 'text_link' && text === 'a link'));
  // The block is longer than a piece: split at its line breaks, each part a whole pre.
  const pres = all.filter(([type]) => type === 'pre').map(([, text]) => text);
  assert.ok(pres.length >= 2);
  assert.equal(pres.join('\n'), 'code line\n'.repeat(12).trim());
});

test('the split at 4096: an entity that would straddle the limit moves whole to the next piece', () => {
  const before = 'a'.repeat(4090);
  const text = `${before}${'b'.repeat(20)}`;
  const pieces = splitTelegramEntities({ text, entities: [{ type: 'bold', offset: 4090, length: 20 }] });
  assert.equal(pieces.length, 2);
  assert.equal(pieces[0].text, before);
  assert.deepEqual(pieces[0].entities, []);
  assert.deepEqual(pieces[1], { text: 'b'.repeat(20), entities: [{ type: 'bold', offset: 0, length: 20 }] });
  assert.ok(pieces.every((piece) => piece.text.length <= TELEGRAM_MESSAGE_LIMIT));
});

test('a hard split stays off a surrogate pair', () => {
  const text = `${'x'.repeat(9)}🦦${'y'.repeat(5)}`;
  const pieces = splitTelegramEntities({ text, entities: [] }, 10);
  assert.equal(pieces.length, 2);
  assert.equal(pieces.map((p) => p.text).join(''), text);
  assert.ok(!pieces.some((p) => /[\ud800-\udbff]$/.test(p.text)));
});

// ── Sending ──────────────────────────────────────────────────────────────────

function fakeTelegram(fail) {
  const calls = [];
  let next = 10;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const failure = fail(body, calls.length);
    if (failure) return { ok: false, status: failure.error_code, text: async () => JSON.stringify({ ok: false, ...failure }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result: { message_id: (next += 1), text: body.text } }) };
  };
  return { calls, api: createTelegramApiClient({ token: TOKEN, baseUrl: BASE, fetchImpl }) };
}

test('sendText with entities: a piece refused with a 400 goes again plain, the others stay formatted', async () => {
  const formatted = markdownToTelegram(`**first**\n${'x'.repeat(4100)}\n**last**`);
  const { calls, api } = fakeTelegram((body, n) => (n === 1 ? { error_code: 400, description: "Bad Request: can't parse entities" } : null));
  const sent = await api.sendText({ chatId: 42, ...formatted, replyMarkup: { inline_keyboard: [[{ text: 'Go', callback_data: 'g' }]] } });
  assert.equal(calls.length, 4, 'the first piece twice, then the rest');
  assert.deepEqual(calls[0].entities, [{ type: 'bold', offset: 0, length: 5 }]);
  assert.equal(calls[1].entities, undefined);
  assert.equal(calls[1].text, calls[0].text, 'the same words');
  assert.deepEqual(calls[3].entities?.map((e) => e.type), ['bold']);
  assert.ok(calls[3].reply_markup, 'the buttons on the last piece');
  assert.equal(sent.length, 3);
});

test('sendText with entities: a 400 on the plain send too is thrown, with what went out', async () => {
  const { api } = fakeTelegram(() => ({ error_code: 400, description: 'Bad Request: chat not found' }));
  await assert.rejects(api.sendText({ chatId: 42, ...markdownToTelegram('**x**') }), (error) => error.code === 'bad_request' && Array.isArray(error.sent) && error.sent.length === 0);
});

test('sendText without entities is plain as before: no entities field, no retry', async () => {
  const { calls, api } = fakeTelegram((body, n) => (n === 1 ? { error_code: 400, description: 'Bad Request' } : null));
  await assert.rejects(api.sendText({ chatId: 42, text: '**x**' }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, '**x**');
  assert.equal(calls[0].entities, undefined);
});

test('a 400 resend writes each link out as "label (url)", so the target is not lost', async () => {
  const { calls, api } = fakeTelegram((body) => (body.entities ? { error_code: 400, description: "Bad Request: can't parse entities" } : null));
  await api.sendText({ chatId: 42, ...markdownToTelegram('See [the report](https://example.com/report/42). Or <https://example.com/x> and [https://example.com/y](https://example.com/y).') });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].entities, undefined);
  assert.equal(calls[1].text, 'See the report (https://example.com/report/42). Or <https://example.com/x> and https://example.com/y.', 'a label that is its URL is not doubled');
  assert.equal(plainWithLinks(markdownToTelegram('**[a](https://example.com/a)** and [b](https://example.com/b)')), 'a (https://example.com/a) and b (https://example.com/b)');
});

test('a 400 resend that the link targets make too long goes as more pieces, each within the limit', async () => {
  const url = `https://example.com/${'p'.repeat(200)}`;
  const markdown = Array.from({ length: 40 }, (_, n) => `[link ${n}](${url})`).join(' ');
  const formatted = markdownToTelegram(markdown);
  assert.ok(formatted.text.length < TELEGRAM_MESSAGE_LIMIT, 'one formatted piece');
  const { calls, api } = fakeTelegram((body) => (body.entities ? { error_code: 400, description: "Bad Request: can't parse entities" } : null));
  const sent = await api.sendText({ chatId: 42, ...formatted, replyToMessageId: 7, replyMarkup: { inline_keyboard: [[{ text: 'Go', callback_data: 'g' }]] } });
  const plain = calls.slice(1);
  assert.ok(plain.length >= 2, 'the expanded text is split again');
  for (const call of plain) assert.ok(call.text.length <= TELEGRAM_MESSAGE_LIMIT);
  assert.equal(plain.map((call) => call.text).join(' '), plainWithLinks(formatted), 'every word and target is sent');
  assert.equal(plain[0].reply_parameters?.message_id ?? plain[0].reply_to_message_id, 7, 'the reply on the first');
  assert.ok(plain.slice(1).every((call) => !call.reply_parameters && !call.reply_to_message_id));
  assert.ok(plain.at(-1).reply_markup, 'the buttons on the last');
  assert.ok(plain.slice(0, -1).every((call) => !call.reply_markup));
  assert.equal(sent.length, plain.length);
});

// ── Round 3: links, flanking, code, limits ───────────────────────────────────

test('a link target keeps balanced parentheses', () => {
  assert.deepEqual(spans(markdownToTelegram('[a](https://en.wikipedia.org/wiki/Foo_(bar))')), [['text_link', 'a', 'https://en.wikipedia.org/wiki/Foo_(bar)']]);
  const after = markdownToTelegram('([a](https://example.com/a)) and [b](https://example.com/b_(c)_d).');
  assert.equal(after.text, '(a) and b.');
  assert.deepEqual(spans(after), [['text_link', 'a', 'https://example.com/a'], ['text_link', 'b', 'https://example.com/b_(c)_d']]);
  assert.deepEqual(markdownToTelegram('[a](https://example.com/a b)').entities, [], 'a blank in the target: not a link');
});

test('marks in bare URLs and paths keep their characters', () => {
  for (const source of ['https://example.com/__a__/b', 'see www.example.com/*x*/y now', 'src/**/*.mjs and **/test', 'a__b__c and x**y**z', 'tests/*_old_*.mjs']) {
    const out = markdownToTelegram(source);
    assert.equal(out.text, source, source);
    assert.deepEqual(out.entities, [], source);
  }
  const mixed = markdownToTelegram('**Bold** at https://example.com/_x_ and _it_.');
  assert.equal(mixed.text, 'Bold at https://example.com/_x_ and it.');
  assert.deepEqual(spans(mixed), [['bold', 'Bold'], ['italic', 'it']]);
  assert.deepEqual(spans(markdownToTelegram('(**x**), "_y_" and **z**.')), [['bold', 'x'], ['italic', 'y'], ['bold', 'z']], 'punctuation outside a mark is fine');
  assert.deepEqual(markdownToTelegram('a * b * c and a ** b **').entities, [], 'a mark with a blank inside does not open or close');
});

test('inline code is literal: no Markdown inside it is parsed', () => {
  const out = markdownToTelegram('Run `**x** _y_ ~~z~~ [a](https://example.com/a) \\* https://example.com/_b_` now.');
  assert.equal(out.text, 'Run **x** _y_ ~~z~~ [a](https://example.com/a) \\* https://example.com/_b_ now.');
  assert.deepEqual(spans(out), [['code', '**x** _y_ ~~z~~ [a](https://example.com/a) \\* https://example.com/_b_']]);
  assert.deepEqual(spans(markdownToTelegram('**a `b**` c**')), [['bold', 'a b** c'], ['code', 'b**']], 'a mark inside code does not close one outside');
});

test('the limits: too long, too deep or too costly throws a MarkdownLimitError, never a RangeError, and fast', () => {
  assert.throws(() => markdownToTelegram('a'.repeat(MARKDOWN_MAX_CHARS + 1)), MarkdownLimitError);
  const deep = `${'['.repeat(MARKDOWN_MAX_NESTING + 2)}a${'](https://example.com)'.repeat(MARKDOWN_MAX_NESTING + 2)}`;
  assert.throws(() => markdownToTelegram(deep), (error) => error instanceof MarkdownLimitError && /nested/.test(error.message));
  const shallow = `${'['.repeat(3)}a${'](https://example.com)'.repeat(3)}`;
  assert.equal(markdownToTelegram(shallow).text, 'a');
  const started = Date.now();
  assert.throws(() => markdownToTelegram(`${'['.repeat(10000)}a${']'.repeat(10000)}`), MarkdownLimitError);
  const line = '**a _b ~~c `d [e '.repeat(2400);
  try {
    markdownToTelegram(line);
  } catch (error) {
    assert.ok(error instanceof MarkdownLimitError, String(error));
  }
  assert.throws(() => markdownToTelegram('*_~`['.repeat(7900)), MarkdownLimitError);
  assert.ok(Date.now() - started < 3000, `bounded: ${Date.now() - started} ms`);
  assert.equal(markdownToTelegram('a **b** c').text, 'a b c', 'the next conversion is unaffected');
});

test('bold around a path or URL that starts or ends with a slash formats; a path with marks inside stays literal', () => {
  assert.deepEqual(spans(markdownToTelegram('**/api/health**')), [['bold', '/api/health']]);
  assert.deepEqual(spans(markdownToTelegram('**server/**')), [['bold', 'server/']]);
  assert.deepEqual(spans(markdownToTelegram('the **docs/** folder')), [['bold', 'docs/']]);
  assert.deepEqual(spans(markdownToTelegram('**https://example.com/**')), [['bold', 'https://example.com/']]);
  assert.deepEqual(spans(markdownToTelegram('"**docs/**", (**/api/health**).')), [['bold', 'docs/'], ['bold', '/api/health']]);
  for (const source of ['src/**/*.mjs', 'src/**/*.mjs and **/test', '**src/**/*.mjs**']) assert.equal(markdownToTelegram(source).text, source, source);
});

test('a word character right before or after a mark keeps it from formatting, each side on its own', () => {
  const before = markdownToTelegram('x**y** and a*b*');
  assert.equal(before.text, 'x**y** and a*b*', 'a word character before the opener');
  assert.deepEqual(before.entities, []);
  const after = markdownToTelegram('**y**z and *b*c');
  assert.equal(after.text, '**y**z and *b*c', 'a word character after the closer');
  assert.deepEqual(after.entities, []);
});

test('a bare URL keeps its marks: no emphasis inside it', () => {
  for (const source of ['https://example.com/a?x=*y*', 'see https://example.com/a?x=*y*&z=_w_ now']) {
    const out = markdownToTelegram(source);
    assert.equal(out.text, source, source);
    assert.deepEqual(out.entities, [], source);
  }
});

test('a glob with marks on one side stays literal, also two in one sentence', () => {
  for (const source of ['delete *.tmp and cache/*', 'exclude **/node_modules and dist/**', 'copy **/test to src/**', 'rm *.o obj/*', '**/api/**', '*/tmp/*', 'cache/* and dist/** and **/node_modules']) {
    const out = markdownToTelegram(source);
    assert.equal(out.text, source, source);
    assert.deepEqual(out.entities, [], source);
  }
  assert.equal(markdownToTelegram('**see docs/**').text, '**see docs/**', 'the accepted cost: bold over words ending in a slashed word stays literal');
});

test('the path check stays linear on a long run of marks', () => {
  const started = Date.now();
  for (const source of [` a${'*'.repeat(39990)}b`, `x ${'*'.repeat(19990)}a/${'*'.repeat(19990)}`, `a ${'**x'.repeat(13000)}`]) {
    try {
      markdownToTelegram(source);
    } catch (error) {
      assert.ok(error instanceof MarkdownLimitError, String(error));
    }
  }
  assert.ok(Date.now() - started < 2000, `bounded: ${Date.now() - started} ms`);
});
