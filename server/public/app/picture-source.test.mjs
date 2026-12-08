import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// The theme comes from the document (data-theme), so this suite has one.
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;

const {
  MAX_MEDIA_QUERY_LENGTH,
  MAX_MEDIA_SOURCES,
  MAX_PICTURE_SOURCES,
  MAX_SRCSET_CANDIDATES,
  configurePictureEnvironment,
  imageTypeSupported,
  isDataUrl,
  mediaQueryMatches,
  mediaSourceUrl,
  parseSrcset,
  pickSrcsetCandidate,
  pictureUrl,
  splitTopLevel,
  withoutTrailingCommas,
} = await import('./picture-source.mjs');

function setTheme(theme) {
  if (theme === 'light') document.documentElement.setAttribute('data-theme', 'light');
  else document.documentElement.removeAttribute('data-theme');
}

// Every test starts from the default environment and the dark theme, even
// after one that failed half way.
afterEach(() => {
  configurePictureEnvironment({ matchMedia: null, devicePixelRatio: null, canPlayType: null });
  setTheme('dark');
});

// The one wall-clock check left (a regular expression's steps cannot be
// counted): far above the linear code under any load, far below the
// quadratic one on its input.
const CLOCK_BACKSTOP_MS = 10_000;

// Plain elements linked as siblings. Every step a walk takes through them is
// counted, a read of `children` as one step per child.
function countedChildren(children) {
  const walk = { steps: 0 };
  children.forEach((child, index) => {
    Object.defineProperty(child, 'nextElementSibling', { get() { walk.steps += 1; return children[index + 1] ?? null; } });
  });
  const parent = {
    get firstElementChild() { walk.steps += 1; return children[0] ?? null; },
    get children() { walk.steps += children.length; return children; },
  };
  for (const child of children) child.parentElement = parent;
  return { parent, walk };
}

const plainElement = (tagName, attributes = {}) => ({ tagName, getAttribute: (name) => attributes[name] ?? null });

// An OS in the given colour scheme: any query naming the other one fails.
const osIn = (scheme) => (query) => ({ matches: !/prefers-color-scheme/.test(query) || query.includes(scheme) });

const PARSER_TABLE = [
  ['empty attribute', '', []],
  ['only commas', ',,,', []],
  ['commas and spaces', ' , ,\t, ', []],
  ['one bare URL', 'a.png', [{ url: 'a.png' }]],
  ['no space after the comma', 'a.png 1x,b.png 2x', [{ url: 'a.png', density: 1 }, { url: 'b.png', density: 2 }]],
  ['a comma ends the URL only at its end', 'a.png,b.png 2x', [{ url: 'a.png,b.png', density: 2 }]],
  ['trailing comma', 'a.png 1x, b.png 2x,', [{ url: 'a.png', density: 1 }, { url: 'b.png', density: 2 }]],
  ['trailing commas on a URL', 'a.png,,, b.png 2x', [{ url: 'a.png' }, { url: 'b.png', density: 2 }]],
  ['commas inside URLs', '/img,1.png 1x, /img,2.png 2x', [{ url: '/img,1.png', density: 1 }, { url: '/img,2.png', density: 2 }]],
  ['the second candidate after a bare comma', '/a.png 1x,https://x.example/t.png 2x',
    [{ url: '/a.png', density: 1 }, { url: 'https://x.example/t.png', density: 2 }]],
  ['newline, tab and carriage return', 'a.png\t1x,\nb.png\r\n2x', [{ url: 'a.png', density: 1 }, { url: 'b.png', density: 2 }]],
  ['parentheses keep a comma inside a descriptor', 'a.png 1x (foo, bar), b.png 2x', [{ url: 'b.png', density: 2 }]],
  ['a URL hidden in parentheses is no candidate', 'a.png 2x(x, https://e.example/t.png 1x)', []],
  ['an unclosed parenthesis runs to the end', 'a.png (1x, b.png 2x', []],
  ['fractional density', 'a.png 1.5x', [{ url: 'a.png', density: 1.5 }]],
  ['width', 'a.png 400w', [{ url: 'a.png', width: 400 }]],
  ['width with a future height', 'a.png 400w 300h', [{ url: 'a.png', width: 400 }]],
  ['duplicate density', 'a.png 1x 2x, b.png', [{ url: 'b.png' }]],
  ['duplicate width', 'a.png 100w 200w, b.png', [{ url: 'b.png' }]],
  ['width and density', 'a.png 100w 2x', []],
  ['height alone', 'a.png 300h', []],
  ['zero width', 'a.png 0w', []],
  ['negative density', 'a.png -1x', []],
  ['bad number', 'a.png 1.x, b.png 1e', []],
  ['unknown descriptor', 'a.png foo, b.png 2X', []],
  ['data: is never a candidate', 'data:image/png;base64,AAAA 1x, b.png 2x', [{ url: 'b.png', density: 2 }]],
  ['svg data: neither', 'DATA:image/svg+xml,<svg/> 1x', []],
  ['data: in mixed case', 'DaTa:image/png;base64,AAAA 1x, b.png 2x', [{ url: 'b.png', density: 2 }]],
  ['data: after a no-break space', '\u00a0data:image/png;base64,AAAA 1x, b.png 2x', [{ url: 'b.png', density: 2 }]],
  ['data: after a vertical tab', '\u000bdata:image/png;base64,AAAA 1x, b.png 2x', [{ url: 'b.png', density: 2 }]],
  ['data: after a byte order mark', '\ufeffDATA:image/svg+xml,<svg/> 1x, b.png 2x', [{ url: 'b.png', density: 2 }]],
  ['data: after a tab and a carriage return', 'a.png 1x,\t\rdata:image/png;base64,AAAA 2x', [{ url: 'a.png', density: 1 }]],
  ['data: after a C0 control the URL parser strips', '\u0001data:image/png;base64,AAAA 1x, b.png 2x', [{ url: 'b.png', density: 2 }]],
  ['data: after an ideographic space', '\u3000data:image/png;base64,AAAA 1x, b.png 2x', [{ url: 'b.png', density: 2 }]],
];

for (const [name, input, expected] of PARSER_TABLE) {
  test(`srcset parser: ${name}`, () => {
    assert.deepEqual(parseSrcset(input), expected);
  });
}

test('data: is recognised after what the URL parser and the sanitiser strip in front', () => {
  for (const url of ['data:x', 'DATA:x', ' data:x', '\u0000data:x', '\u0001data:x', '\u001fdata:x', '\t\r\ndata:x',
    '\u00a0data:x', '\u000bdata:x', '\ufeffdata:x', '\u2028data:x', '\u3000\u0002 DaTa:x']) {
    assert.equal(isDataUrl(url), true, JSON.stringify(url));
  }
  for (const url of ['a.png', 'x-data:x', 'img/data:x', '']) assert.equal(isDataUrl(url), false, url);
});

test('trailing commas are stripped from the end, one read per comma', () => {
  assert.equal(withoutTrailingCommas('a.png,,,'), 'a.png');
  assert.equal(withoutTrailingCommas('a,b,'), 'a,b');
  assert.equal(withoutTrailingCommas(',,,'), '');
  assert.equal(withoutTrailingCommas('a.png'), 'a.png');
  // A string whose character reads are counted (it has no replace, so a
  // regular expression cannot stand in for the loop).
  const text = `a${','.repeat(100_000)}b,,,`;
  let reads = 0;
  const counted = new Proxy({ length: text.length, slice: (start, end) => text.slice(start, end) }, {
    get(target, key) {
      if (typeof key === 'string' && /^\d+$/.test(key)) {
        reads += 1;
        return text[Number(key)];
      }
      return target[key];
    },
  });
  assert.equal(withoutTrailingCommas(counted), `a${','.repeat(100_000)}b`);
  assert.equal(reads, 4, 'the three commas and the b before them');
});

test('srcset parser: a long run of commas in a URL is no slow case', () => {
  const commas = ','.repeat(200_000);
  const started = performance.now();
  const candidates = parseSrcset(`a${commas}b,,, c.png 2x`);
  assert.ok(performance.now() - started < CLOCK_BACKSTOP_MS, `took ${performance.now() - started} ms`);
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].url, `a${commas}b`);
  assert.deepEqual(candidates[1], { url: 'c.png', density: 2 });
});

test('srcset parser: only the first candidates are looked at, invalid ones included', () => {
  const many = Array.from({ length: MAX_SRCSET_CANDIDATES + 4 }, (_, index) => `c${index}.png ${index + 1}x`).join(', ');
  assert.equal(parseSrcset(many).length, MAX_SRCSET_CANDIDATES);
  const lateGood = `${Array.from({ length: MAX_SRCSET_CANDIDATES }, () => 'bad.png 1y').join(', ')}, good.png 1x`;
  assert.deepEqual(parseSrcset(lateGood), []);
});

test('the pick: smallest density at or above the device pixel ratio, else the largest', () => {
  const xs = parseSrcset('a.png 1x, b.png 2x, c.png 3x');
  assert.equal(pickSrcsetCandidate(xs, 1), 'a.png');
  assert.equal(pickSrcsetCandidate(xs, 1.5), 'b.png');
  assert.equal(pickSrcsetCandidate(xs, 2), 'b.png');
  assert.equal(pickSrcsetCandidate(xs, 4), 'c.png');
  assert.equal(pickSrcsetCandidate(parseSrcset('b.png 2x, a.png'), 1), 'a.png', 'no descriptor is 1x');
  assert.equal(pickSrcsetCandidate(parseSrcset('a.png 1x, b.png 1x'), 1), 'a.png', 'the first wins a tie');
  assert.equal(pickSrcsetCandidate([], 1), '');
});

test('the pick: w descriptors against a fixed slot of 800 px, not the layout', () => {
  const ws = parseSrcset('s.png 400w, m.png 800w, l.png 1600w');
  assert.equal(pickSrcsetCandidate(ws, 1), 'm.png');
  assert.equal(pickSrcsetCandidate(ws, 2), 'l.png');
  assert.equal(pickSrcsetCandidate(ws, 3), 'l.png');
});

test('the device pixel ratio may be missing: 1 then', () => {
  configurePictureEnvironment({ devicePixelRatio: null });
  const saved = window.devicePixelRatio;
  Object.defineProperty(window, 'devicePixelRatio', { value: undefined, configurable: true });
  try {
    assert.equal(pickSrcsetCandidate(parseSrcset('a.png 1x, b.png 2x')), 'a.png');
  } finally {
    Object.defineProperty(window, 'devicePixelRatio', { value: saved, configurable: true });
  }
});

test('prefers-color-scheme follows OAR\'s theme, never the OS', () => {
  configurePictureEnvironment({ matchMedia: osIn('dark') });
  setTheme('light');
  assert.equal(mediaQueryMatches('(prefers-color-scheme: light)'), true);
  assert.equal(mediaQueryMatches('(prefers-color-scheme: dark)'), false);
  configurePictureEnvironment({ matchMedia: osIn('light') });
  setTheme('dark');
  assert.equal(mediaQueryMatches('(prefers-color-scheme: dark)'), true);
  assert.equal(mediaQueryMatches('(PREFERS-COLOR-SCHEME:light)'), false);
});

test('other media queries go to matchMedia; what cannot be evaluated does not match', () => {
  setTheme('dark');
  const asked = [];
  configurePictureEnvironment({ matchMedia: (query) => { asked.push(query); return { matches: query.includes('min-width') }; } });
  assert.equal(mediaQueryMatches(''), true);
  assert.equal(mediaQueryMatches('(min-width: 600px)'), true);
  assert.equal(mediaQueryMatches('print'), false);
  assert.equal(mediaQueryMatches('(prefers-color-scheme: dark) and (min-width: 600px)'), true);
  assert.equal(mediaQueryMatches('(prefers-color-scheme: light) and (min-width: 600px)'), false);
  assert.equal(mediaQueryMatches('print, (prefers-color-scheme: dark)'), true);
  assert.deepEqual(asked.filter((query) => /color-scheme/.test(query)), [], 'the colour scheme is never asked of the OS');
  assert.equal(mediaQueryMatches('not (prefers-color-scheme: light)'), false);
  assert.equal(mediaQueryMatches('((prefers-color-scheme: dark) or (min-width: 1px))'), false);
  assert.equal(mediaQueryMatches('(prefers-color-scheme)'), false);
  configurePictureEnvironment({ matchMedia: () => { throw new Error('bad query'); } });
  assert.equal(mediaQueryMatches('(min-width: 600px)'), false);
  configurePictureEnvironment({ matchMedia: null });
  const saved = window.matchMedia;
  window.matchMedia = undefined;
  try {
    assert.equal(mediaQueryMatches('(min-width: 600px)'), false, 'no matchMedia: no match');
    assert.equal(mediaQueryMatches('(prefers-color-scheme: dark)'), true, 'the theme needs none');
  } finally {
    window.matchMedia = saved;
  }
});

test('a long media query does not match', () => {
  configurePictureEnvironment({ matchMedia: () => ({ matches: true }) });
  const spaces = ' '.repeat(100_000);
  assert.equal(mediaQueryMatches(spaces), false);
  assert.equal(mediaQueryMatches(`(min-width: 1px)${spaces}and (min-width: 2px)`), false);
  assert.equal(mediaQueryMatches(`(min-width: 1px)${spaces}(min-width: 2px)`), false);
});

test('a media query of exactly the cap is read, one character more is not', () => {
  configurePictureEnvironment({ matchMedia: () => ({ matches: true }) });
  const query = '(min-width: 1px) and (min-width: 2px)';
  const atCap = query.padEnd(MAX_MEDIA_QUERY_LENGTH, ' ');
  assert.equal(atCap.length, 512);
  assert.equal(mediaQueryMatches(atCap), true);
  assert.equal(mediaQueryMatches(`${atCap} `), false);
});

test('a media query split tries its separator once per run of spaces, not at every position', () => {
  let calls = 0;
  const counting = { lastIndex: 0, exec() { calls += 1; return null; } };
  // A run with no `and` after it is the slow case for a split tried at every position.
  assert.deepEqual(splitTopLevel(`(a)${' '.repeat(100_000)}(b)`, counting), [`(a)${' '.repeat(100_000)}(b)`]);
  assert.equal(calls, 1, 'one run of spaces between parentheses');
  calls = 0;
  splitTopLevel(`a${' '.repeat(50_000)}b${'\t \n'.repeat(20_000)}c`, counting);
  assert.equal(calls, 5, 'three characters and two runs');
});

test('a media query is split on its top-level separators', () => {
  const spaces = ' '.repeat(1000);
  assert.deepEqual(splitTopLevel(`(a)${spaces}(b)`, /\s+and\s+/iy), [`(a)${spaces}(b)`]);
  assert.deepEqual(splitTopLevel(`(a)${spaces}and (b)`, /\s+and\s+/iy), ['(a)', '(b)']);
  assert.deepEqual(splitTopLevel(`(a)${spaces}, (b)`, /,/y), ['(a)', '(b)']);
  assert.deepEqual(splitTopLevel('(a) and (b and c) AND\t(d)', /\s+and\s+/iy), ['(a)', '(b and c)', '(d)']);
  assert.deepEqual(splitTopLevel('print , (a), ((b, c))', /,/y), ['print', '(a)', '((b, c))']);
});

test('a <source type> must be an image type browsers show', () => {
  for (const type of ['', 'image/avif', 'image/webp; codecs=x', 'IMAGE/PNG', 'image/svg+xml']) assert.equal(imageTypeSupported(type), true, type);
  for (const type of ['image/jxl', 'image/x-unknown', 'text/html', 'video/mp4']) assert.equal(imageTypeSupported(type), false, type);
});

function fragment(html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  return template.content;
}

test('a picture: the first source whose media and type fit, else the img', () => {
  setTheme('dark');
  configurePictureEnvironment({ matchMedia: osIn('light'), devicePixelRatio: 2 });
  const root = fragment([
    '<picture>',
    '<source type="image/jxl" srcset="dark.jxl">',
    '<source media="(prefers-color-scheme: dark)" srcset=",,">',
    '<source media="(prefers-color-scheme: dark)" srcset="dark.png 1x, dark-2x.png 2x">',
    '<source media="(prefers-color-scheme: light)" srcset="light.png">',
    '<img src="fallback.png">',
    '</picture>',
  ].join(''));
  const picture = root.querySelector('picture');
  assert.equal(pictureUrl(picture.querySelector('img'), picture), 'dark-2x.png');
  setTheme('light');
  assert.equal(pictureUrl(picture.querySelector('img'), picture), 'light.png');
});

test('an img: its src is the 1x candidate when the srcset has none', () => {
  configurePictureEnvironment({ devicePixelRatio: 1 });
  const img = (attrs) => fragment(`<img ${attrs}>`).firstElementChild;
  assert.equal(pictureUrl(img('src="a.png" srcset="b.png 2x"')), 'a.png');
  assert.equal(pictureUrl(img('src="a.png" srcset="b.png 1x"')), 'b.png');
  assert.equal(pictureUrl(img('src="a.png" srcset="data:image/png;base64,AAAA 1x"')), 'a.png');
  assert.equal(pictureUrl(img('srcset="b.png 2x, c.png 3x"')), 'b.png');
  assert.equal(pictureUrl(img('srcset=","')), '');
});

test('a picture: only the first sources are looked at', () => {
  setTheme('dark');
  const sources = Array.from({ length: MAX_PICTURE_SOURCES }, () => '<source media="print" srcset="no.png">').join('');
  const root = fragment(`<picture>${sources}<source srcset="late.png"><img src="fallback.png"></picture>`);
  const picture = root.querySelector('picture');
  assert.equal(pictureUrl(picture.querySelector('img'), picture), 'fallback.png');
});

test('video and audio: the first source whose type plays, else the first with a src', () => {
  configurePictureEnvironment({ canPlayType: (media, type) => (type === 'video/webm' || type === 'audio/ogg' ? 'maybe' : '') });
  const media = (html) => fragment(html).firstElementChild;
  assert.equal(mediaSourceUrl(media('<video><source src="a.mp4" type="video/mp4"><source src="b.webm" type="video/webm"></video>')), 'b.webm');
  assert.equal(mediaSourceUrl(media('<video><source src="a.mp4"><source src="b.webm" type="video/webm"></video>')), 'a.mp4');
  assert.equal(mediaSourceUrl(media('<audio><source type="audio/ogg"><source src="a.mp3" type="audio/mpeg"><source src="b.ogg" type="audio/ogg"></audio>')), 'b.ogg');
  assert.equal(mediaSourceUrl(media('<video><source src="a.mp4" type="video/mp4"><source src="b.mov" type="video/quicktime"></video>')), 'a.mp4');
  assert.equal(mediaSourceUrl(media('<video></video>')), '');
  configurePictureEnvironment({ canPlayType: () => { throw new Error('no'); } });
  assert.equal(mediaSourceUrl(media('<video><source src="a.mp4" type="video/mp4"><source src="b.webm"></video>')), 'b.webm');
});

test('a picture or a video is walked only to its cap, never past it', () => {
  configurePictureEnvironment({ matchMedia: () => ({ matches: false }), canPlayType: () => '' });
  const img = plainElement('IMG', { src: 'fallback.png' });
  const pictureSources = Array.from({ length: 4000 }, (_, index) => plainElement('SOURCE', { media: 'print', srcset: `s${index}.png` }));
  const { parent: picture, walk: pictureWalk } = countedChildren([...pictureSources, img]);
  assert.equal(pictureUrl(img, picture), 'fallback.png');
  assert.ok(pictureWalk.steps <= MAX_PICTURE_SOURCES + 1, `${pictureWalk.steps} steps`);
  const videoSources = Array.from({ length: 4000 }, (_, index) => plainElement('SOURCE', { src: `s${index}.mp4`, type: 'video/x-none' }));
  const { parent: video, walk: videoWalk } = countedChildren(videoSources);
  assert.equal(mediaSourceUrl(video), 's0.mp4');
  assert.ok(videoWalk.steps <= MAX_MEDIA_SOURCES + 1, `${videoWalk.steps} steps`);
});

test('the caps count only <source> children', () => {
  configurePictureEnvironment({ matchMedia: () => ({ matches: false }), canPlayType: (media, type) => (type === 'video/webm' ? 'maybe' : '') });
  const others = '<span></span>'.repeat(MAX_PICTURE_SOURCES);
  const picture = fragment(`<picture>${others}<source srcset="hit.png"><img src="fallback.png"></picture>`).firstElementChild;
  assert.equal(pictureUrl(picture.querySelector('img'), picture), 'hit.png');
  const tracks = '<track>'.repeat(MAX_MEDIA_SOURCES);
  const video = fragment(`<video>${tracks}<source src="a.mp4" type="video/mp4"><source src="b.webm" type="video/webm"></video>`).firstElementChild;
  assert.equal(mediaSourceUrl(video), 'b.webm');
});

test('a <source> after the picture\'s <img> is not looked at, as in the browser', () => {
  configurePictureEnvironment({ devicePixelRatio: 1 });
  const picture = fragment('<picture><source media="print" srcset="print.png"><img src="fallback.png"><source srcset="after.png"></picture>').firstElementChild;
  assert.equal(Array.from(picture.children).map((child) => child.tagName).join(' '), 'SOURCE IMG SOURCE');
  assert.equal(pictureUrl(picture.querySelector('img'), picture), 'fallback.png');
});

test('a picture\'s sources count only for an <img> that is its child, up to that img', () => {
  configurePictureEnvironment({ devicePixelRatio: 1 });
  let picture = fragment('<picture><source srcset="a.png"><span><img src="f.png" srcset="f-1x.png 1x"></span></picture>').firstElementChild;
  assert.equal(pictureUrl(picture.querySelector('img'), picture), 'f-1x.png');
  picture = fragment('<picture><source srcset="outer.png"><picture><source srcset="inner.png"><img src="f.png"></picture></picture>').firstElementChild;
  const img = picture.querySelector('img');
  assert.equal(pictureUrl(img, picture), 'f.png');
  assert.equal(pictureUrl(img, img.parentElement), 'inner.png');
  // The walk ends at the img it picks for, not at the first img child.
  picture = fragment('<picture><source media="print" srcset="print.png"><img src="a.png"><source srcset="b-source.png"><img src="b.png"></picture>').firstElementChild;
  const [first, second] = picture.querySelectorAll('img');
  assert.equal(pictureUrl(first, picture), 'a.png');
  assert.equal(pictureUrl(second, picture), 'b-source.png');
});

test('video and audio: only the first sources are looked at', () => {
  configurePictureEnvironment({ canPlayType: (media, type) => (type === 'video/webm' ? 'maybe' : '') });
  const early = Array.from({ length: MAX_MEDIA_SOURCES }, (_, index) => `<source src="s${index}.mp4" type="video/mp4">`).join('');
  const video = fragment(`<video>${early}<source src="late.webm" type="video/webm"></video>`).firstElementChild;
  assert.equal(mediaSourceUrl(video), 's0.mp4');
  const blank = Array.from({ length: MAX_MEDIA_SOURCES }, () => '<source type="video/webm">').join('');
  assert.equal(mediaSourceUrl(fragment(`<video>${blank}<source src="late.webm"></video>`).firstElementChild), '');
});
