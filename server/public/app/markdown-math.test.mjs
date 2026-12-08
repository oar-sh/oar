import test from 'node:test';
import assert from 'node:assert/strict';
import { Marked } from 'marked';

import {
  MATH_ENVIRONMENTS,
  MATH_MESSAGE_MAX_CHARS,
  mathAppliesTo,
  mathPlaceholderHtml,
  matchInlineMath,
  matchMathBlock,
  setMathEnabled,
  texForKatex,
  useMathMarkdown,
} from './markdown-math.mjs';

// platform-agnostic: the Windows paths in this file are message text. Nothing
// here opens a path, on any platform.

// The library as the page sets it up (store.js): line breaks kept, maths rules on.
const markdown = new Marked({ breaks: true });
useMathMarkdown(markdown);
const plainMarkdown = new Marked({ breaks: true });

/** The TeX of every formula the Markdown library finds in `source`, in order. */
function formulasIn(source) {
  setMathEnabled(true);
  const html = markdown.parse(source);
  return [...html.matchAll(/<span data-math="(?:inline|display)" data-tex="([^"]*)">/g)]
    .map((match) => match[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
}

const inline = (src, prev = '') => matchInlineMath(src, prev);

// ─── Prose stays text ─────────────────────────────────────────────────

const PROSE = [
  // The message that was shown as one formula: ids, a branch and a Windows path in parentheses.
  'Recorded. LIST on `live` now carries job-0412 (session c3d2e1f0 on boxA, brief job-0412-tidy-and-hop.md, branch fix/tidy-and-hop, worktree D:\\wt\\app\\job-0412, sub_27ac41e9b0, narrowed item 2, checker off boxA, merge card, no deploy). Both corrections applied.',
  'See the helper (step_2 of the list) for details.',
  'Use the caret (press ^2 twice) to move.',
  'Bumped (v1_2 to v1_3) today. Call (items_0, items_1) first.',
  // Folders named like TeX commands.
  'Copied (from C:\\Users\\dev\\to\\file.txt) today. Logs (D:\\git\\app\\log\\run.txt). Paths (C:\\foo\\bar\\end) differ.',
  'Worktree D:\\wt\\app\\job-0412 and C:\\Users\\dev\\to\\file.txt exist.',
  // TeX delimiters inside paths.
  'Folder C:\\Program Files\\(x86)\\app and D:\\tmp\\) stay.',
  'Folders C:\\[old]\\x and D:\\tmp\\] stay.',
  'Two roots (D:\\wt\\) and (C:\\work\\) exist.',
  'The root is D:\\wt\\ and the cache C:\\work\\',
  'Share \\\\filer\\(old)\\x and \\\\filer\\tmp\\) too.',
  // Prices.
  'This run: $5.95. The earlier one: $5.93.',
  'You have $27 left of the $5 cap, or $1,000 total.',
  'It costs $5-$10 or $5/$10 per run.',
  'Spent $5 (of $20) on A$B testing.',
  'Costs ($5) and ($6), or ($7.50).',
  'between $5 or 10$ total',
  'from $5 to 10$ each',
  '€5 and $5, 5€ and 5$',
  'Earned $5🎉 then lost 3$',
  'Cost: $5 and\n$6 more',
  'A costs $5,\nB costs 10$.',
  '| a | b |\n|---|---|\n| $5 | $6 |',
  // Shell.
  'Set $HOME and $PATH before $(pwd) runs.',
  'Use $FOO/$BAR and ${A}_$B here.',
  'Export PATH=$HOME/bin:$PATH and $a$b too.',
  'Compare $(git rev-parse HEAD)$(date) output.',
  'Kill $$ and then wait for $$ again.',
  'Write /tmp/run.$$ and /tmp/out.$$ files.',
  'Kill $$\nthen $$ again',
  'Its id is $$\nand the parent has $$ too.',
  '$$ is the shell PID.\nUse it as $$ in scripts.',
  '$$ expands to PID\nand $$ too',
  '$$ is the shell PID.\n\nAnd more text.',
  // Code.
  'Run `echo $HOME $PATH` and `$(date)` and `\\(x\\)`.',
  '```tex\n$$\\frac{a}{b}$$ and \\(x^2\\) and $y_1$\n```',
  'Text\n\n    $x^2$ and \\(y\\)\n',
  '```math\n\\frac{a}{b}\n',
  // Other languages' dollars and brackets.
  'Pattern (^\\d+$) matches digits and $1 the group; /^\\d+$/ and /^x$/ too.',
  'Call $("#a").hide() then $this->x and $_GET["a"].',
  '[\nordinary bracketed prose\n]',
  'Names like a_b_c and __init__ and sub_1 stay.',
  'Literal \\$x^2\\$ stays.',
  'See [the $5 plan](https://example.com/a$b) and [the $9 plan](https://example.com/c$).',
  // Escaped brackets, as pages turned into Markdown carry them.
  'Paris is the capital. \\[1\\] It has people. \\[2\\]',
  '\\[WIP\\] Fix login',
  '- \\[WIP\\] Fix login\n- \\[DONE\\] Other',
  '- \\[ \\] todo\n- \\[x\\] done',
  '## \\[Unreleased\\]',
  '\\[1\\]',
  '- \\[1\\]\n- \\[2\\]',
  'See:\n\\[x\\]',
  '\\[\\frac{1}{z}\\]',
  // Talk about the notation.
  'Use $...$ for inline and $$...$$ for display.',
  'Wrap with \\(...\\) or \\[...\\] delimiters.',
  // Not closed (a reply still streaming), or closed past a blank line or a code fence.
  'The area is $x^2 + y',
  'So:\n$$\n\\int_0^1 x^2',
  '$$\nx = 1\n\nLater text that ends with $$',
  '$$x\n```\ncode $$\n```',
  // No guessing from bare brackets.
  'Ein Draht mit (0{,}23,\\Omega) bei (20^\\circ\\text{C}).',
  'It maps by\n\n[\n\\frac1z=\\frac{x-iy}{x^2+y^2}\n]\n\nand so on.',
  // A bare environment inside a sentence, in code, of another kind, not closed, or closed wrongly.
  'See \\begin{align} inside a sentence \\end{align} here.',
  'Text first \\begin{pmatrix} a & b \\end{pmatrix}',
  'Run `\\begin{align} x \\end{align}` as code.',
  '```latex\n\\begin{align}\nx &= 1\n\\end{align}\n```',
  'Text\n\n    \\begin{align}\n    x\n    \\end{align}\n',
  '\\begin{document}\ntext\n\\end{document}',
  '\\begin{itemize}\n\\item a\n\\end{itemize}',
  '\\begin{multline}\na \\\\\nb\n\\end{multline}',
  '\\begin{tabular}{cc}\na & b\n\\end{tabular}',
  '\\begin{align*}\nf(x) &= (x+1)^2 - 1 \\\\\n&= x^2 + 2x',
  '\\begin{align}\nx &= 1\n\nLater text that ends with \\end{align}',
  '\\begin{align}\nx\n```\ncode \\end{align}\n```',
  '\\begin{align}\nx\n\\end{align} and more on the line',
  '\\begin{align}\nx\n\\end{align*}',
  '\\\\begin{align}\nx\n\\end{align}',
];

test('prose holds no formula', () => {
  for (const source of PROSE) {
    assert.deepEqual(formulasIn(source), [], JSON.stringify(source));
  }
});

// ─── Formulas are found ───────────────────────────────────────────────

// The bare environment a model wrote at the start of a line, without `$$`.
const BARE_ALIGN = '\\begin{align*}\nf(x) &= (x+1)^2 - 1 \\\\\n&= x^2 + 2x \\\\\n&= x(x+2)\n\\end{align*}';

const MATHS = [
  ['Energy is $E=mc^2$ here.', ['E=mc^2']],
  ['Energy is \\(E=mc^2\\) here.', ['E=mc^2']],
  ['Let $x$ and $y$ be real, the $n$th and $k$-th.', ['x', 'y', 'n', 'k']],
  ['So ($a_1$) and "$b$" hold; $c$, $d$.', ['a_1', 'b', 'c', 'd']],
  // What Markdown would take for emphasis or a tag stays inside the formula.
  ['Product $a*b*c$ and $x_i y_j$ and $a<b$.', ['a*b*c', 'x_i y_j', 'a<b']],
  ['**$x^2$** done\n\n- item $y_1$\n\n| h |\n|---|\n| $z$ |', ['x^2', 'y_1', 'z']],
  ['# Heading with $x^2$', ['x^2']],
  ['The ratio $\\frac{a}{b}$ holds.', ['\\frac{a}{b}']],
  ['For $7 you get $a\\,b$ here.', ['a\\,b']],
  ['A $3 \\times 3$ matrix with $0$ and $1/2$.', ['3 \\times 3', '0', '1/2']],
  ['Terms $2ab$ and $1, 2, 3$ and $2x+1$.', ['2ab', '1, 2, 3', '2x+1']],
  ['函数$f(x)$的值和\\(g\\)。', ['f(x)', 'g']],
  // Over one line break, after a tag.
  ['where \\(a +\nb\\) holds', ['a +\nb']],
  ['where $a +\nb$ holds', ['a +\nb']],
  ['a<br>$x$', ['x']],
  ['| h |\n|---|\n| x<br>$y$ |', ['y']],
  // Displays.
  ['$$\n\\int_0^1 x^2\\,dx\n$$', ['\\int_0^1 x^2\\,dx']],
  ['So:\n$$\na^2+b^2=c^2\n$$\nand on.', ['a^2+b^2=c^2']],
  ['$$a^2+b^2=c^2$$', ['a^2+b^2=c^2']],
  ['$$ a^2+b^2=c^2 $$', ['a^2+b^2=c^2']],
  ['$$ a = b\n+ c $$', ['a = b\n+ c']],
  ['So $$a^2+b^2=c^2$$ holds.', ['a^2+b^2=c^2']],
  ['We get\n$$\nx^2 + y^2\n$$.\nThen more.', ['x^2 + y^2']],
  ['The formula is: $$\na^2+b^2=c^2\n$$', ['a^2+b^2=c^2']],
  ['We have: $$\na\n$$\nand also: $$\nb\n$$', ['a', 'b']],
  ['$$\na\n$$\nand also: $$\nb\n$$', ['a', 'b']],
  ['$$a$$ and\nthen $$b$$', ['a', 'b']],
  ['$$ never closed\n$$ x $$', ['x']],
  ['\\[\n\\frac{a}{b}\n\\]', ['\\frac{a}{b}']],
  ['So \\[ \\frac{1}{z} \\] holds.', ['\\frac{1}{z}']],
  ['\\[ \\frac{1}{z} \\]', ['\\frac{1}{z}']],
  ['<sub>$x$</sub> and $y$<br>next', ['x', 'y']],
  ['\\[ x = 1 \\]', ['x = 1']],
  ['$$\n\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}\n$$', ['\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}']],
  ['$$\nx = a\n- b\n$$', ['x = a\n- b']],
  ['- step:\n  $$\n  x = 1\n  $$\n- next', ['x = 1']],
  ['> $$\n> x = 1\n> $$', ['x = 1']],
  ['$$\na\n$$\n\ntext $5\n\n$$\nb\n$$', ['a', 'b']],
  ['```math\n\\frac{a}{b}\n```', ['\\frac{a}{b}']],
  ['Text\n~~~ math\nx^2\n~~~\nmore', ['x^2']],
  ['Water: $\\ce{2H2 + O2 -> 2H2O}$', ['\\ce{2H2 + O2 -> 2H2O}']],
  ['$$\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}$$', ['\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}']],
  // A backslash opener right behind a dollar sign is inside that formula.
  ['Let $\\begin{pmatrix} a \\end{pmatrix}$ be.', ['\\begin{pmatrix} a \\end{pmatrix}']],
  ['$$\n\\begin{align}\na &= b \\\\\nc &= d\n\\end{align}\n$$', ['\\begin{align}\na &= b \\\\\nc &= d\n\\end{align}']],
  // Bare environments at the start of a line, their source untouched.
  [BARE_ALIGN, [BARE_ALIGN]],
  [`The expansion:\n${BARE_ALIGN}\nSo it factors.`, [BARE_ALIGN]],
  [`Before.\n\n${BARE_ALIGN}\n\nAfter.`, [BARE_ALIGN]],
  ['\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}', ['\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}']],
  ['  \\begin{cases}\n  x & x > 0 \\\\\n  0 & \\text{else}\n  \\end{cases}', ['\\begin{cases}\n  x & x > 0 \\\\\n  0 & \\text{else}\n  \\end{cases}']],
  ['\\begin{equation}\nE = mc^2\n\\end{equation}.\nNext.', ['\\begin{equation}\nE = mc^2\n\\end{equation}']],
  ['\\begin{array}{c}\n\\begin{array}{c} x \\end{array} \\\\\ny\n\\end{array}', ['\\begin{array}{c}\n\\begin{array}{c} x \\end{array} \\\\\ny\n\\end{array}']],
  ['\\begin{gather}\n\\begin{cases} a \\\\ b \\end{cases}\n\\end{gather}', ['\\begin{gather}\n\\begin{cases} a \\\\ b \\end{cases}\n\\end{gather}']],
  ['\\begin{CD}\nA @>>> B\n\\end{CD}', ['\\begin{CD}\nA @>>> B\n\\end{CD}']],
  ['- item\n\n  \\begin{align}\n  x\n  \\end{align}', ['\\begin{align}\nx\n\\end{align}']],
  // An opener without its end is text; the closed environment behind it is found.
  ['\\begin{align}\n\\begin{align}\nx\n\\end{align}', ['\\begin{align}\nx\n\\end{align}']],
  ['> \\begin{align}\n> x\n> \\end{align}', ['\\begin{align}\nx\n\\end{align}']],
  ['\\begin{align}\nx\n\\end{align}\n\\begin{align}\ny\n\\end{align}', ['\\begin{align}\nx\n\\end{align}', '\\begin{align}\ny\n\\end{align}']],
  ['Costs $5 and\n\\begin{align}\nx\n\\end{align}', ['\\begin{align}\nx\n\\end{align}']],
  // Inside a paragraph: an end of another name or an escaped one is not the end.
  ['Text\n\\begin{align}\n\\begin{pmatrix}\nx\n\\end{align}', ['\\begin{align}\n\\begin{pmatrix}\nx\n\\end{align}']],
  ['Text\n\\begin{align}\nx\n\\\\end{align}\n\\end{align}', ['\\begin{align}\nx\n\\\\end{align}\n\\end{align}']],
  ['Text\n\\begin{align}\nx \\\\\\end{align}', ['\\begin{align}\nx \\\\\\end{align}']],
];

test('formulas are found between their delimiters, with their TeX untouched', () => {
  for (const [source, expected] of MATHS) {
    assert.deepEqual(formulasIn(source), expected, JSON.stringify(source));
  }
});

test('what stands around a formula is rendered as before', () => {
  setMathEnabled(true);
  assert.equal(
    markdown.parse('We get\n$$\nx^2\n$$.\nThen **more**.'),
    '<p>We get<br><span data-math="display" data-tex="x^2">$$\nx^2\n$$</span>.<br>Then <strong>more</strong>.</p>\n',
  );
  assert.equal(
    markdown.parse('$$\nx^2\n$$;\n\nNext.'),
    '<p><span data-math="display" data-tex="x^2">$$\nx^2\n$$</span>;</p>\n<p>Next.</p>\n',
  );
  assert.equal(markdown.parse('Costs $5, `$x$` stays.'), plainMarkdown.parse('Costs $5, `$x$` stays.'));
});

test('an image\'s alternative text holds no formula; a link\'s text does', () => {
  setMathEnabled(true);
  for (const source of [
    '![cost $x$ here](https://example.com/b.png)',
    '![so $$y$$ and \\(z\\)](https://example.com/b.png "a $t$ title")',
    '![a *b $x$* "q" <i> & c](https://example.com/b.png)',
    '[![badge $x$](https://example.com/b.png)](https://example.com/)',
    // A reference inside the alt text is resolved as before.
    '![see [foo] $x$][ref]\n\n[foo]: https://example.com/f\n[ref]: https://example.com/b.png',
  ]) {
    assert.equal(markdown.parse(source), plainMarkdown.parse(source), source);
  }
  assert.equal(
    markdown.parse('![cost $x$ here](https://example.com/b.png)'),
    '<p><img src="https://example.com/b.png" alt="cost $x$ here"></p>\n',
  );
  assert.deepEqual(formulasIn('See [the $x^2$ term](https://example.com/) and ![alt $y$](https://example.com/b.png) and $z$.'), ['x^2', 'z']);
});

// ─── Known leftovers: a change in any of them should be a decision ────

test('prose in valid delimiters is a formula: a code span or \\$ keeps it text', () => {
  assert.deepEqual(formulasIn('Call foo \\(see docs\\) now'), ['see docs']);
  assert.deepEqual(formulasIn('job $1a2b$ failed'), ['1a2b']);
  assert.deepEqual(formulasIn('Write inline math as $x$ or \\(x\\).'), ['x', 'x']);
  assert.deepEqual(formulasIn('$$ is one way\nto write $$'), ['is one way\nto write']);
  assert.deepEqual(formulasIn('Call foo `\\(see docs\\)` and job \\$1a2b\\$.'), []);
});

test('formulas that need another spelling', () => {
  // A letter right behind the closing sign, or no boundary before the opening one.
  assert.deepEqual(formulasIn('$x$s and Answer:$x=1$'), []);
  // The table splits its cells at `|` before any formula is read.
  assert.deepEqual(formulasIn('| h |\n|---|\n| $|x|$ |'), []);
  assert.deepEqual(formulasIn('| h |\n|---|\n| $\\lvert x \\rvert$ |'), ['\\lvert x \\rvert']);
});

// ─── The matchers ─────────────────────────────────────────────────────

test('a boundary stands before an opening delimiter', () => {
  for (const prev of ['', ' ', '\n', '(', '[', '{', '"', "'", '-', '的', '—']) {
    assert.equal(inline('$x$', prev)?.tex, 'x', JSON.stringify(prev));
    assert.equal(inline('\\(x\\)', prev)?.tex, 'x', JSON.stringify(prev));
  }
  for (const prev of ['a', '5', ':', '\\', '$', '/', '=', '.', ',', ')', '>']) {
    assert.equal(inline('$x$', prev), null, JSON.stringify(prev));
    assert.equal(inline('\\(x\\)', prev), null, JSON.stringify(prev));
    assert.equal(inline('$$x$$', prev), null, JSON.stringify(prev));
    assert.equal(inline('\\[ x \\]', prev), null, JSON.stringify(prev));
  }
});

test('a closing dollar sign stands before the end, a blank, punctuation or an ordinal ending', () => {
  for (const after of ['', ' ', '\n', '.', ',', ';', ':', '!', '?', ')', ']', '}', '"', "'", '-', '<br>', '</b>', 'th', 'st term', 'nd', 'rd.', '的']) {
    assert.deepEqual(inline(`$n$${after}`), { raw: '$n$', tex: 'n', display: false }, JSON.stringify(after));
  }
  for (const after of ['s', '5', 'x', '(', '[', '$', '=', '_', '/', 'the', 'stone', '`']) {
    assert.equal(inline(`$n$${after}`), null, JSON.stringify(after));
  }
});

test('only the next dollar sign can close, and an escaped one is part of the formula', () => {
  assert.equal(inline('$5, and $x^2$'), null);
  assert.equal(inline('$x^2$', ' ')?.tex, 'x^2');
  assert.equal(inline('$a\\$b$')?.tex, 'a\\$b');
  assert.equal(inline('$ x$'), null);
  assert.equal(inline('$x $'), null);
  assert.equal(inline('$x`y`$'), null);
  assert.equal(inline(`$${'x'.repeat(1001)}$`), null);
  assert.equal(inline('$a\nb\nc$'), null, 'two line breaks');
  assert.equal(inline('$a\n\nb$'), null, 'a blank line');
});

test('a pair of prices is no formula; a formula that starts with a number is', () => {
  for (const tex of ['5 or 10', '5 to 10', '27 left of 5', '5, 5€ and 5', '3 apples']) {
    assert.equal(inline(`$${tex}$`), null, tex);
  }
  for (const tex of ['3 \\times 3', '0', '1/2', '2ab', '1, 2, 3', '2x + 1', '5 \\text{ or } 10', '10^{3} or so']) {
    assert.equal(inline(`$${tex}$`)?.tex, tex, tex);
  }
});

test('nothing but dots is talk about the notation', () => {
  for (const source of ['$...$', '$…$', '\\(...\\)', '$$...$$', '\\[ ... \\]', '$\\ldots$', '$$\n...\n$$']) {
    assert.equal(inline(source), null, source);
  }
  assert.equal(matchMathBlock('$$\n...\n$$\n'), null);
  assert.equal(inline('$a, \\ldots, z$')?.tex, 'a, \\ldots, z');
});

test('a display inside a line: $$ without blanks inside, \\[ \\] with them', () => {
  assert.deepEqual(inline('$$x^2$$ holds', ' '), { raw: '$$x^2$$', tex: 'x^2', display: true });
  assert.equal(inline('$$ and then wait for $$ again.', ' '), null);
  assert.equal(inline('$$x^2$$5', ' '), null);
  assert.deepEqual(inline('\\[ x^2 \\] holds', ' '), { raw: '\\[ x^2 \\]', tex: 'x^2', display: true });
  assert.equal(inline('\\[1\\] It has people.', ' '), null);
  assert.equal(inline('\\[WIP\\] Fix login'), null);
});

test('a display over lines: from the start of a line to a line that ends with the closer', () => {
  assert.deepEqual(inline('$$\nx = 1\n$$\nand on'), { raw: '$$\nx = 1\n$$', tex: 'x = 1', display: true });
  assert.deepEqual(inline('$$ a = b\n+ c $$'), { raw: '$$ a = b\n+ c $$', tex: 'a = b\n+ c', display: true });
  assert.deepEqual(inline('\\[\nx\n\\].'), { raw: '\\[\nx\n\\]', tex: 'x', display: true });
  // Opened at the end of a line: the closing line is the closer alone.
  assert.deepEqual(inline('$$\nx\n$$', ' ', { atLineStart: false }), { raw: '$$\nx\n$$', tex: 'x', display: true });
  assert.equal(inline('$$\nthen $$ again', ' ', { atLineStart: false }), null);
  assert.equal(inline('$$\nand the parent has $$', ' ', { atLineStart: false }), null);
  // A closer in the middle of a line belongs to another formula.
  assert.deepEqual(inline('$$a$$ and\nthen b $$'), { raw: '$$a$$', tex: 'a', display: true });
  assert.equal(inline('$$ x\n\n$$'), null, 'a blank line');
  assert.equal(inline('$$x\n```\ncode $$'), null, 'a code fence');
  assert.equal(inline(`$$\n${'x + \n'.repeat(2100)}$$`), null, 'over the size limit');
});

test('a display block takes its closing line with it, punctuation included', () => {
  assert.deepEqual(matchMathBlock('$$\nx = 1\n$$\nnext'), { raw: '$$\nx = 1\n$$\n', source: '$$\nx = 1\n$$', tex: 'x = 1', display: true, trail: '' });
  // The source ends at the closer: the punctuation behind it is rendered once, behind the formula.
  assert.deepEqual(matchMathBlock('  $$ x $$.  \nnext'), { raw: '  $$ x $$.  \n', source: '$$ x $$', tex: 'x', display: true, trail: '.' });
  assert.deepEqual(matchMathBlock('\\[\nx\n\\]'), { raw: '\\[\nx\n\\]', source: '\\[\nx\n\\]', tex: 'x', display: true, trail: '' });
  assert.equal(matchMathBlock('\\[ x \\]:\nnext')?.trail, ':');
  assert.equal(matchMathBlock('\\[1\\]\nnext'), null, 'an escaped bracket');
  assert.equal(matchMathBlock('$$ is the shell PID.\n\nAnd $$'), null);
  assert.equal(matchMathBlock('    $$\nx\n$$'), null, 'four blanks are a code block');
  assert.equal(matchMathBlock('text $$\nx\n$$'), null);
});

test('a bare environment is a display block up to its matching end, the source as written', () => {
  assert.deepEqual(
    matchMathBlock(`${BARE_ALIGN}\nnext`),
    { raw: `${BARE_ALIGN}\n`, source: BARE_ALIGN, tex: BARE_ALIGN, display: true, trail: '' },
  );
  assert.deepEqual(
    matchMathBlock('  \\begin{equation}\n  x\n  \\end{equation}.  \nnext'),
    { raw: '  \\begin{equation}\n  x\n  \\end{equation}.  \n', source: '\\begin{equation}\n  x\n  \\end{equation}', tex: '\\begin{equation}\n  x\n  \\end{equation}', display: true, trail: '.' },
  );
  assert.equal(matchMathBlock('\\begin{pmatrix} a \\\\ b \\end{pmatrix}')?.tex, '\\begin{pmatrix} a \\\\ b \\end{pmatrix}');
  assert.equal(matchMathBlock('\\begin{array}{c}\n\\begin{array}{c} x \\end{array}\n\\end{array}')?.tex, '\\begin{array}{c}\n\\begin{array}{c} x \\end{array}\n\\end{array}', 'nesting is counted');
  assert.equal(matchMathBlock('\\begin{align}\n\\begin{align}\nx\n\\end{align}'), null, 'one end for two begins');
  assert.equal(matchMathBlock('\\begin{align}\nx\n\\end{align*}'), null, 'the end names another environment');
  assert.equal(matchMathBlock('\\begin{align}\nx\n\\end{align} more'), null, 'the end does not end its line');
  assert.equal(matchMathBlock('\\begin{align}\nx\n\n\\end{align}'), null, 'a blank line');
  assert.equal(matchMathBlock('\\begin{align}\nx\n```\n\\end{align}'), null, 'a code fence');
  assert.equal(matchMathBlock('    \\begin{align}\nx\n\\end{align}'), null, 'four blanks are a code block');
  assert.equal(matchMathBlock('\\begin{itemize}\n\\item x\n\\end{itemize}'), null, 'not an environment KaTeX sets');
  assert.equal(matchMathBlock('\\begin{align}\nx &= 1 \\\\'), null, 'not closed yet');
  assert.equal(matchMathBlock(`\\begin{align}\n${'x + \\\\\n'.repeat(2100)}\\end{align}`), null, 'over the size limit');
  // Inside a paragraph it is read by the inline rule, where it starts its line only.
  assert.equal(inline('\\begin{align}\nx\n\\end{align}', '\n')?.tex, '\\begin{align}\nx\n\\end{align}');
  assert.equal(inline('\\begin{align}\nx\n\\end{align}', ' ', { atLineStart: false }), null);
  // The rule pairs each environment with its own end: none for the first
  // takes nothing from the second.
  assert.deepEqual(formulasIn('\\begin{align}\nx\n\\begin{pmatrix}\nx\n\\end{pmatrix}'), ['\\begin{pmatrix}\nx\n\\end{pmatrix}']);
  // The block rule reads each text on its own: an unclosed environment read
  // before takes nothing from a closed one of the same length.
  const closed = '\\begin{align}\nx\n\\end{align}';
  const unclosed = `\\begin{align}\n${'y'.repeat(closed.length - 14)}`;
  assert.equal(unclosed.length, closed.length);
  assert.equal(matchMathBlock(unclosed), null);
  assert.equal(matchMathBlock(closed)?.tex, closed);
  // The inline rule pairs a paragraph's environments once and keeps the pairs
  // for the rest of it; a longer text handed over with the same memo is
  // paired anew.
  const memo = {};
  assert.equal(matchInlineMath(closed, '\n', { memo })?.tex, closed);
  assert.equal(matchInlineMath(`${unclosed}\n${closed}`, '\n', { memo }), null);
  assert.equal(matchInlineMath(closed, '\n', { memo })?.tex, closed);
  // With the pairs, too, a blank line or a code fence before the end ends the search.
  for (const stop of ['\n', ' \n', '    ```\n', '```']) {
    assert.equal(matchInlineMath(`\\begin{align}\nx\n${stop}\\end{align}`, '\n', { memo: {} }), null, JSON.stringify(stop));
  }
  assert.deepEqual(formulasIn('Text\n\\begin{align}\nx\n \n\\end{align}'), []);
  // The size cap inside a paragraph: the closing line may start 10,000
  // characters after the opener, not one more.
  for (const [closingLineAt, found] of [[10_000, true], [10_001, false]]) {
    const opener = '\\begin{align}\n';
    const environment = `${opener}${'x'.repeat(closingLineAt - opener.length - 1)}\n\\end{align}`;
    assert.equal(environment.indexOf('\\end{align}'), closingLineAt);
    assert.deepEqual(formulasIn(`Text\n${environment}`), found ? [environment] : [], `closing line at ${closingLineAt}`);
  }
  for (const environment of MATH_ENVIRONMENTS) {
    assert.equal(matchMathBlock(`\\begin{${environment}}\nx\n\\end{${environment}}`)?.tex, `\\begin{${environment}}\nx\n\\end{${environment}}`, environment);
  }
});

test('a fenced math block is a display once it is closed', () => {
  assert.deepEqual(
    matchMathBlock('```math\na\n\nb\n```\nnext'),
    { raw: '```math\na\n\nb\n```\n', source: '```math\na\n\nb\n```', tex: 'a\n\nb', display: true, trail: '' },
  );
  assert.equal(matchMathBlock('~~~~ math\nx\n~~~~')?.tex, 'x');
  assert.equal(matchMathBlock('````math\nx\n```\ny\n````')?.tex, 'x\n```\ny');
  assert.equal(matchMathBlock('```math\nx\n'), null, 'still open: the library shows it as code');
  assert.equal(matchMathBlock('```mathematica\nx\n```'), null);
  assert.equal(matchMathBlock('```tex\nx\n```'), null);
  assert.equal(matchMathBlock('```math\n\n```'), null);
});

test('the block rule\'s memo holds only where a text ends the one it was made from', () => {
  // The library hands a quote with lines that run on without `>` to the rule
  // in parts, into one token list: the second part of the same length as the
  // first is a text of its own.
  const parts = (open, close, first) => `> ${open}\n> ${first}\n${open}\nx\n${close}\n`;
  assert.deepEqual(formulasIn(parts('\\begin{align}', '\\end{align}', 'y'.repeat(13))), ['\\begin{align}\nx\n\\end{align}']);
  assert.deepEqual(formulasIn(parts('\\[', '\\]', 'y'.repeat(4))), ['x']);
  // What a search for one closer found says nothing about the other.
  assert.deepEqual(formulasIn('\\[\n# h\n$$\nx\n$$\n'), ['x']);
  assert.deepEqual(formulasIn('$$ a\n# h\n\\[\nx\n\\]\n'), ['x']);
  // (Where the block rule fails, the inline rule finds these; ask it directly.)
  for (const [first, then] of [['\\[ a', '$$ b\nx $$\n'], ['$$ a', '\\[ b\nx \\]\n']]) {
    const memo = {};
    const display = matchMathBlock(then);
    assert.ok(display);
    assert.equal(matchMathBlock(`${first}\n# h\n${then}`, { memo }), null);
    assert.deepEqual(matchMathBlock(then, { memo }), display);
  }
  // The same, handed over directly; one memo for both paths keeps them apart.
  // (What the inline path keeps there speaks for one text, so it sees one.)
  const pairs = [
    ['\\begin{align}\nx\n\\end{align}', `\\begin{align}\n${'y'.repeat(13)}`],
    ['\\[\nx\n\\]', '\\[\nyyyy'],
    ['$$\nx\n$$', '$$\nyyyy'],
    // A closer inside the line ends the search there; the line is read.
    ['\\[\nx\n\\]    ', '\\[\nx\na \\] b'],
    // A code fence before the end, where the other text has a line of its own.
    ['\\begin{align}\nx\nxxx\n\\end{align}', '\\begin{align}\nx\n```\n\\end{align}'],
  ];
  for (const [closed, unclosed] of pairs) {
    assert.equal(unclosed.length, closed.length);
    const tex = matchMathBlock(closed).tex;
    const memo = {};
    assert.equal(matchMathBlock(unclosed, { memo }), null, unclosed);
    assert.equal(matchMathBlock(closed, { memo })?.tex, tex);
    assert.equal(matchMathBlock(unclosed, { memo }), null, unclosed);
    assert.equal(matchInlineMath(closed, '\n', { memo })?.tex, tex);
    assert.equal(matchMathBlock(unclosed, { memo }), null, unclosed);
    assert.equal(matchMathBlock(closed, { memo })?.tex, tex);
  }
  // Two texts that differ only on the last line a search reads: one that
  // starts within the size cap and holds the place two characters behind it.
  for (const [open, close] of [['\\begin{align}', '\\end{align}'], ['\\[', '\\]']]) {
    const lead = `${open}\n${'x'.repeat(9_997 - open.length - 2)}\n`;
    const last = `${close}${' '.repeat(10)}`;
    const memo = {};
    assert.equal(matchMathBlock(`${lead}${'z'.repeat(last.length)}`, { memo }), null);
    assert.equal(matchMathBlock(`${lead}${last}`, { memo })?.source, `${lead}${close}`);
  }
});

test('the block rule does not keep a failed search past the text it read', () => {
  const memo = {};
  assert.equal(matchMathBlock('\\[\na\n\n\\[\na+b\n\\]\n', { memo }), null);
  assert.equal(matchMathBlock('\\[\nbbbbbbbb\n\n', { memo }), null);
  assert.deepEqual(matchMathBlock('\\[\na+b\n\\]\n', { memo }), matchMathBlock('\\[\na+b\n\\]\n'));
});

test('on the block path a closing line may start as far from the opener as on the inline path, not further', () => {
  // 10,000 characters behind a `\begin`, 10,000 behind the two characters of a `\[`.
  for (const [open, close, limit] of [['\\begin{align}', '\\end{align}', 10_000], ['\\[', '\\]', 10_002]]) {
    for (const [at, found] of [[limit, true], [limit + 1, false]]) {
      const filler = 'x'.repeat(at - open.length - 2);
      const display = `${open}\n${filler}\n${close}`;
      assert.equal(display.lastIndexOf(close), at);
      // Alone, and behind openers no closer ends, whose searches the memo keeps.
      for (const lead of ['', `${open}\n# h\n`.repeat(3)]) {
        const expected = found ? [open === '\\[' ? filler : display] : [];
        assert.deepEqual(formulasIn(`${lead}${display}\n`), expected, `${open}, closing line at ${at}${lead ? ', behind openers' : ''}`);
      }
    }
  }
});

test('a bare percent sign is escaped for KaTeX in a one-line formula', () => {
  assert.equal(texForKatex('50%'), '50\\%');
  assert.equal(texForKatex('p < 5% and q > 1%'), 'p < 5\\% and q > 1\\%');
  assert.equal(texForKatex('\\eta_{\\%}'), '\\eta_{\\%}');
  assert.equal(texForKatex('a \\\\% b'), 'a \\\\\\% b', 'an escaped backslash escapes nothing');
  assert.equal(texForKatex('a % a comment\nb'), 'a % a comment\nb', 'over lines a comment stays a comment');
  assert.equal(texForKatex('x^2'), 'x^2');
});

test('the placeholder carries the source as text and the TeX as an attribute', () => {
  assert.equal(
    mathPlaceholderHtml({ raw: '$a<b & "c"$', tex: 'a<b & "c"', display: false }),
    '<span data-math="inline" data-tex="a&lt;b &amp; &quot;c&quot;">$a&lt;b &amp; &quot;c&quot;$</span>',
  );
  assert.equal(
    mathPlaceholderHtml({ raw: '$$\nx\n$$\n', tex: 'x', display: true }),
    '<span data-math="display" data-tex="x">$$\nx\n$$</span>',
  );
});

// ─── Switching the rules off ──────────────────────────────────────────

test('maths applies to a message with a delimiter that is not over the size cap', () => {
  assert.equal(mathAppliesTo('Plain prose with (some_id_1) and a path C:\\Users\\dev\\x.'), false);
  assert.equal(mathAppliesTo(''), false);
  assert.equal(mathAppliesTo(null), false);
  for (const source of ['costs $5', 'a \\(x\\)', 'a \\[ x \\]', '```math\nx\n```', '~~~ math\nx\n~~~', '\\begin{align}\nx\n\\end{align}']) {
    assert.equal(mathAppliesTo(source), true, source);
  }
  assert.equal(mathAppliesTo(`$x$ ${'a'.repeat(MATH_MESSAGE_MAX_CHARS - 4)}`), true);
  assert.equal(mathAppliesTo(`$x$ ${'a'.repeat(MATH_MESSAGE_MAX_CHARS)}`), false);
});

test('with the rules switched off the library renders as it does without them', () => {
  const source = 'Energy is $E=mc^2$ here.\n\n$$\nx\n$$\n\n```math\ny\n```';
  setMathEnabled(false);
  try {
    assert.equal(markdown.parse(source), plainMarkdown.parse(source));
  } finally {
    setMathEnabled(true);
  }
  assert.notEqual(markdown.parse(source), plainMarkdown.parse(source));
});

test('the library asks an inline rule at every step of its inline loop', () => {
  // The previous character is read from the text handed over on the last
  // call (markdown-math.mjs). A library version that asks only where `start`
  // pointed would break that silently.
  const seen = [];
  const probe = new Marked();
  probe.use({ extensions: [{ name: 'probe', level: 'inline', tokenizer(src) { seen.push(src); return undefined; } }] });
  probe.parse('a *b* `c` d');
  assert.deepEqual(seen.slice(0, 5), ['a *b* `c` d', '*b* `c` d', 'b', ' `c` d', '`c` d']);
});

// ─── Speed ────────────────────────────────────────────────────────────

test('the search for the next opener reads no further than the next dollar', () => {
  // Looking for a backslash past the next `$` read the rest of the message
  // on every dollar: about 0.1 s at 100,000 characters, too little for the
  // timing below to tell apart. The characters the backslash searches pass
  // over are counted instead.
  const source = '$a '.repeat(30_000);
  setMathEnabled(true);
  const { indexOf } = String.prototype;
  let passed = 0;
  String.prototype.indexOf = function countedIndexOf(search, from) {
    const at = indexOf.call(this, search, from);
    if (search === '\\') passed += (at < 0 ? this.length : at) - Math.max(0, Math.trunc(from) || 0);
    return at;
  };
  try {
    markdown.parse(source);
  } finally {
    String.prototype.indexOf = indexOf;
  }
  assert.ok(passed > 0, 'the rules searched for no backslash');
  assert.ok(passed < 10 * source.length, `${passed} characters passed over for ${source.length}`);
});

test('openers of blocks that no closer ends are searched once, not each to the size cap', () => {
  // A heading after each opener ends its paragraph, so the block rule is
  // asked at every opener. A search from each to the size cap read 10,000
  // characters per opener: about 1 s at 100,000 characters for environments,
  // which the timing below tells apart only just. The characters the line
  // searches pass over are counted instead.
  const { indexOf } = String.prototype;
  const shapes = [
    '\\begin{align}\n# h\n',
    `${'\\begin{align}\n# h\n'.repeat(49)}\\end{align}\n`,
    '\\[\n# h\n',
    '> \\begin{align}\n> # h\n',
    '- \\[\n  # h\n',
  ];
  setMathEnabled(true);
  for (const unit of shapes) {
    const source = unit.repeat(Math.ceil(30_000 / unit.length)).slice(0, 30_000);
    let passed = 0;
    String.prototype.indexOf = function countedIndexOf(search, from) {
      const at = indexOf.call(this, search, from);
      if (search === '\n') passed += Math.max(0, (at < 0 ? this.length : at) - Math.max(0, Math.trunc(from) || 0));
      return at;
    };
    try {
      markdown.parse(source);
    } finally {
      String.prototype.indexOf = indexOf;
    }
    assert.ok(passed > 0, `${JSON.stringify(unit)}: the rules searched for no line break`);
    assert.ok(passed < 10 * source.length, `${JSON.stringify(unit)}: ${passed} characters passed over for ${source.length}`);
  }
});

test('no shape of 100,000 characters takes the rules long', () => {
  const shapes = [
    ['ordinary prose with prices', 'Plain prose that costs $5 with (some_id_1) here.\n\n'],
    ['nothing but dollar openers', '$a '],
    ['nothing but prices', '$5 '],
    ['list and emphasis signs', 'a * b _ c '],
    ['one long dollar word', '$xxxxxxxxxx'],
    ['unclosed display openers, one per line', '$$ x\n'],
    ['bare display openers, one per line', '$$\n'],
    ['unclosed bracket openers, one per line', '\\[ x\n'],
    ['unclosed environment openers, one per line', '\\begin{align}\nx\n'],
    ['an environment closed, then unclosed openers', '\\begin{align}\nx\n', 'text\n\\begin{align}\nx\n\\end{align}\n'],
    // An end in reach of every opener that never brings its count back to zero.
    ['environment openers, an end for every 50', `${'\\begin{align}\nx\n'.repeat(49)}\\end{align}\n`],
    ['environments opened and closed on their lines', '\\begin{align}\nx\n\\end{align}\n'],
    ['displays between text lines, no blank line', 'text\n$$\nx^2\n$$\n'],
    // A heading after each opener: the block rule is asked at every one.
    ['unclosed environment blocks, a heading after each', '\\begin{align}\n# h\n'],
    ['environment blocks, a heading after each, an end for every 50', `${'\\begin{align}\n# h\n'.repeat(49)}\\end{align}\n`],
    ['unclosed bracket blocks, a heading after each', '\\[\n# h\n'],
    ['real formulas', 'Let $x_i^2$ and \\(\\frac{a}{b}\\) be.\n\n'],
    // One delimiter switches the rules on; the rest of the paragraph holds none.
    ['a formula, then one paragraph of paths', 'C:\\Users\\dev\\x ', '$x$ '],
    ['a price, then one paragraph of emphasis signs', 'a * b _ c ', 'Cost $5.\n'],
    ['a price, then one paragraph of code spans', '`a` b ', 'Cost $5.\n'],
  ];
  // The measure is not a bound in milliseconds: one that holds on a slow host
  // lets a quadratic walk through on a fast one. Each shape is read as ten messages of n
  // characters and as one message of 10·n, the same amount of text. Rules
  // whose work grows with the length take about as long either way; a walk
  // over the rest of the message from every opener takes ten times as long
  // in the one message. Below the size cap of a display search (n = 1,000)
  // that catches a search that forgets what it found, above it (n = 10,000)
  // a scan of the rest of the message.
  //
  // Measured on a slow shared host, the rules grew up to 2.1 times (unclosed
  // bracket openers, where the library's own time is most of the reading);
  // such walks grew 6 to 8 times at n = 1,000 and 9 to 10 times above it.
  const factor = 10;
  const maxGrowth = 5;
  // A walk that grows slower passes the ratio: one of 20·√length characters
  // from every opener grows about 3 times. A loose bound in processor time
  // backs the ratio up: 10 µs a character, 1 s for 100,000. On that host no
  // shape's share came near 0.2 s; such a walk took 1.4 to 2.8 s on five.
  // The bound catches such walks on a slow host, and on a fast one only just:
  // there the same walk came 1.2 times over it.
  const backstopMsPerChar = 0.01;
  // A share of the rules under 5 µs a character, or under the library's own
  // time, is too small for a stable ratio (one garbage collection moves it),
  // and too small to matter.
  const smallMsPerChar = 0.005;
  // The processor time this process spent, not the time on the clock: on a
  // loaded host the clock runs on while the process waits for a core (a
  // 0.4 s shape took 3.4 s that way), but the work it does stays the same.
  const cpuMs = () => {
    const { user, system } = process.cpuUsage();
    return (user + system) / 1000;
  };
  const timeOf = (md, source, times) => {
    const start = cpuMs();
    for (let i = 0; i < times; i += 1) md.parse(source);
    return cpuMs() - start;
  };
  setMathEnabled(true);
  for (const [name, unit, lead = ''] of shapes) {
    const text = (length) => (lead + unit.repeat(Math.ceil(length / unit.length))).slice(0, length);
    for (const n of [1_000, 10_000]) {
      const short = text(n);
      const long = text(n * factor);
      // A first reading of a shape pays for compiling its code paths.
      timeOf(markdown, short, factor);
      timeOf(plainMarkdown, short, factor);
      // The least of two or three readings: a core shared with another process
      // or a garbage collection reads slow now and then, never fast. The
      // library's own time is taken off; on some shapes it grows faster than
      // the length itself.
      const best = { short: Infinity, shortLibrary: Infinity, long: Infinity, longLibrary: Infinity };
      let shortMs;
      let longMs;
      const holds = () => longMs < smallMsPerChar * long.length || longMs < best.longLibrary || longMs < maxGrowth * shortMs;
      const withinBackstop = () => longMs < backstopMsPerChar * long.length;
      for (let reading = 1; reading <= 3; reading += 1) {
        best.short = Math.min(best.short, timeOf(markdown, short, factor));
        best.shortLibrary = Math.min(best.shortLibrary, timeOf(plainMarkdown, short, factor));
        best.long = Math.min(best.long, timeOf(markdown, long, 1));
        best.longLibrary = Math.min(best.longLibrary, timeOf(plainMarkdown, long, 1));
        shortMs = Math.max(0, best.short - best.shortLibrary);
        longMs = Math.max(0, best.long - best.longLibrary);
        if (reading >= 2 && holds() && withinBackstop()) break;
      }
      const report = `${name}: ${Math.round(shortMs)} ms of the rules' processor time for ${factor} × ${n} characters, `
        + `${Math.round(longMs)} ms for ${long.length} (the library alone: ${Math.round(best.longLibrary)} ms)`;
      assert.ok(holds(), report);
      assert.ok(withinBackstop(), `${report}, over ${Math.round(backstopMsPerChar * long.length)} ms`);
    }
  }
});
