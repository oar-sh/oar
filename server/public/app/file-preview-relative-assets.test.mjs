import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import * as markedLibrary from 'marked';

// A README in a subfolder, rendered by the page's own markdown renderer and
// rewritten the way the file viewer does it: its relative images must load
// from the README's folder, not from the workspace root.
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.Node = dom.window.Node;
globalThis.NodeFilter = dom.window.NodeFilter;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
globalThis.marked = markedLibrary;

const { setServerPlatform } = await import('./store.js');
const { renderMarkdownPreview, rewriteLocalAssetUrlsInNode, driveFileHrefFromPath, sanitizePreviewHtml } = await import('./router.js');
const { configurePictureEnvironment } = await import('./picture-source.mjs');
const { configureFileCapabilities, resetFileCapabilities, signFileUrls, DEFERRED_FILE_SRC_ATTR } = await import('./file-capability.mjs');

const README = [
  '# Demo',
  '',
  '![shot](docs/images/x.png)',
  '![logo](../assets/logo.svg?v=2)',
  '![escape](../../../outside.png)',
  '![remote](https://example.com/badge.svg)',
  '![inline](data:image/png;base64,AAAA)',
  '',
  'See [the guide](docs/guide.md#setup).',
].join('\n');

// The workspace address the viewer builds for a file (previewRawHref), with
// the conversation's scope.
const workspaceHref = (path) => `/api/files/${path.split('/').map(encodeURIComponent).join('/')}?conversationId=c1`;

function renderPreview(basePath, fileHref, preferDrive = false, markdown = README) {
  const article = document.createElement('article');
  article.innerHTML = renderMarkdownPreview(markdown, true);
  rewriteLocalAssetUrlsInNode(article, { preferDrive, rewriteAnchors: false, basePath, fileHref });
  const byAlt = (alt) => article.querySelector(`img[alt="${alt}"]`);
  const addressOf = (element) => element.getAttribute('src') ?? element.getAttribute(DEFERRED_FILE_SRC_ATTR);
  const address = (alt) => addressOf(byAlt(alt));
  return { article, byAlt, address, addressOf };
}

test('a README in a workspace subfolder gets its images from its own folder', () => {
  setServerPlatform('linux');
  resetFileCapabilities();
  const { byAlt, address, article } = renderPreview('demo/sub/README.md', workspaceHref);
  // No capability cached yet: the resolved address waits for its `k`.
  assert.equal(byAlt('shot').getAttribute('src'), null);
  assert.equal(address('shot'), '/api/files/demo/sub/docs/images/x.png?conversationId=c1');
  assert.equal(address('logo'), '/api/files/demo/assets/logo.svg?conversationId=c1');
  // An escape loads nothing at all.
  assert.equal(byAlt('escape').getAttribute('src'), null);
  assert.equal(byAlt('escape').getAttribute(DEFERRED_FILE_SRC_ATTR), null);
  // A remote image is a plain link on this page (the sanitizer's rule), untouched.
  assert.ok(article.querySelector('a[href="https://example.com/badge.svg"]'));
  assert.equal(address('inline'), 'data:image/png;base64,AAAA');
  // Links stay as written: the viewer's click handler resolves them.
  assert.ok(article.querySelector('a[href="docs/guide.md#setup"]'));
});

test('a README on a drive path gets its images from its own folder on that drive', () => {
  setServerPlatform('linux');
  resetFileCapabilities();
  const { address } = renderPreview('/home/dev/demo/sub/README.md', (path) => driveFileHrefFromPath(path), true);
  assert.equal(address('shot'), '/api/drives/file?path=%2Fhome%2Fdev%2Fdemo%2Fsub%2Fdocs%2Fimages%2Fx.png');
  assert.equal(address('logo'), '/api/drives/file?path=%2Fhome%2Fdev%2Fdemo%2Fassets%2Flogo.svg');
});

// What a markdown file writes after a relative path never reaches the file
// route's own parameters: only an anchor is kept.
const QUERIES = [
  '![scope](x.png?conversationId=c2)',
  '![path](x.png?path=/etc/passwd)',
  '![key](x.png?k=fc1.fake.0.x&as=download)',
  '![anchor](chart.svg?v=2#part)',
].join('\n\n');

test('a relative src keeps only its anchor on the workspace route', () => {
  setServerPlatform('linux');
  resetFileCapabilities();
  const { address } = renderPreview('demo/sub/README.md', workspaceHref, false, QUERIES);
  assert.equal(address('scope'), '/api/files/demo/sub/x.png?conversationId=c1');
  assert.equal(address('path'), '/api/files/demo/sub/x.png?conversationId=c1');
  assert.equal(address('key'), '/api/files/demo/sub/x.png?conversationId=c1');
  assert.equal(address('anchor'), '/api/files/demo/sub/chart.svg?conversationId=c1#part');
});

test('a relative src keeps only its anchor on the drive route', () => {
  setServerPlatform('linux');
  resetFileCapabilities();
  const { address } = renderPreview('/home/dev/demo/README.md', (path) => driveFileHrefFromPath(path), true, QUERIES);
  assert.equal(address('scope'), '/api/drives/file?path=%2Fhome%2Fdev%2Fdemo%2Fx.png');
  assert.equal(address('path'), '/api/drives/file?path=%2Fhome%2Fdev%2Fdemo%2Fx.png');
  assert.equal(address('key'), '/api/drives/file?path=%2Fhome%2Fdev%2Fdemo%2Fx.png');
  assert.equal(address('anchor'), '/api/drives/file?path=%2Fhome%2Fdev%2Fdemo%2Fchart.svg#part');
});

test('a src that names a folder, or a root once decoded, loads nothing', () => {
  setServerPlatform('linux');
  resetFileCapabilities();
  const markdown = ['![dot](.)', '![up](..)', '![dir](img/)', '![enc](%2Fetc/x.png)'].join('\n\n');
  const { byAlt } = renderPreview('demo/sub/README.md', workspaceHref, false, markdown);
  for (const alt of ['dot', 'up', 'dir', 'enc']) {
    assert.equal(byAlt(alt).getAttribute('src'), null, alt);
    assert.equal(byAlt(alt).getAttribute(DEFERRED_FILE_SRC_ATTR), null, alt);
  }
});

function setTheme(theme) {
  if (theme === 'light') document.documentElement.setAttribute('data-theme', 'light');
  else document.documentElement.removeAttribute('data-theme');
}

// An OS in the given colour scheme, to show the theme is OAR's own.
const osIn = (scheme) => (query) => ({ matches: !/prefers-color-scheme/.test(query) || query.includes(scheme) });

const LOGO = [
  '<picture>',
  '  <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.png 1x, docs/logo-dark-2x.png 2x">',
  '  <source media="(prefers-color-scheme: light)" srcset="docs/logo-light.png">',
  '  <img alt="logo" src="docs/logo-fallback.png" srcset="docs/logo-fallback-2x.png 2x" width="200">',
  '</picture>',
].join('\n');

// What leaves the sanitiser: no srcset, sizes or <source>, so the browser picks nothing itself.
function assertNoLiveSrcset(html) {
  assert.doesNotMatch(html, /srcset|sizes|<source|<picture/i);
}

// After the viewer's rewrite every file address waits for its capability:
// nothing loads unsigned, and no media element points at another origin.
function assertNothingUnsignedOrRemote(article) {
  for (const media of article.querySelectorAll('img, video, audio')) {
    const src = media.getAttribute('src');
    assert.ok(src === null || src.startsWith('data:image/'), `unsigned src ${src}`);
    const deferred = media.getAttribute(DEFERRED_FILE_SRC_ATTR);
    assert.ok(deferred === null || deferred.startsWith('/api/'), `deferred ${deferred}`);
  }
  assert.equal(article.querySelector('[srcset], [sizes], source, picture'), null);
}

test('a <picture> shows the source that matches OAR\'s theme, from the file\'s folder, whatever the OS', () => {
  setServerPlatform('linux');
  resetFileCapabilities();
  configurePictureEnvironment({ matchMedia: osIn('light'), devicePixelRatio: 1 });
  try {
    setTheme('dark');
    assertNoLiveSrcset(sanitizePreviewHtml(LOGO));
    let view = renderPreview('demo/sub/README.md', workspaceHref, false, LOGO);
    assert.equal(view.address('logo'), '/api/files/demo/sub/docs/logo-dark.png?conversationId=c1');
    assert.equal(view.byAlt('logo').getAttribute('width'), '200');
    assertNothingUnsignedOrRemote(view.article);

    configurePictureEnvironment({ matchMedia: osIn('dark'), devicePixelRatio: 2 });
    setTheme('light');
    view = renderPreview('demo/sub/README.md', workspaceHref, false, LOGO);
    assert.equal(view.address('logo'), '/api/files/demo/sub/docs/logo-light.png?conversationId=c1');
    assertNothingUnsignedOrRemote(view.article);

    setTheme('dark');
    view = renderPreview('demo/sub/README.md', workspaceHref, false, LOGO);
    assert.equal(view.address('logo'), '/api/files/demo/sub/docs/logo-dark-2x.png?conversationId=c1');
  } finally {
    setTheme('dark');
    configurePictureEnvironment({ matchMedia: null, devicePixelRatio: null });
  }
});

test('an <img srcset> picks one candidate from the file\'s folder; climbing out of the root loads nothing', () => {
  setServerPlatform('linux');
  resetFileCapabilities();
  configurePictureEnvironment({ devicePixelRatio: 2 });
  try {
    const markdown = [
      '<p><img alt="chart" src="chart.png" srcset="chart,1x.png 1x,chart,2x.png 2x" sizes="50vw"></p>',
      '<p><img alt="escape" srcset="../../../../outside.png 2x"></p>',
      '<p><img alt="escape-with-src" src="ok.png" srcset="../../../x.png 2x"></p>',
    ].join('\n');
    assertNoLiveSrcset(sanitizePreviewHtml(markdown));
    const { address, byAlt, article } = renderPreview('demo/sub/README.md', workspaceHref, false, markdown);
    assert.equal(address('chart'), '/api/files/demo/sub/chart%2C2x.png?conversationId=c1');
    assert.equal(address('escape'), null);
    assert.equal(byAlt('escape-with-src').getAttribute(DEFERRED_FILE_SRC_ATTR), null);
    assertNothingUnsignedOrRemote(article);
  } finally {
    configurePictureEnvironment({ devicePixelRatio: null });
  }
});

// The picked address takes a plain src's path: another origin's becomes the
// link stand-in, and the rest of the srcset is gone with it.
test('a remote candidate in any position: nothing remote loads; the link stands in where it is the pick', () => {
  setServerPlatform('linux');
  resetFileCapabilities();
  configurePictureEnvironment({ devicePixelRatio: 1, matchMedia: null });
  setTheme('dark');
  const cases = [
    // [html, the link stand-in's href or null]
    ['<img alt="a" srcset="https://e.example/first.png 1x, local.png 2x">', 'https://e.example/first.png'],
    ['<img alt="a" srcset="local.png 1x, https://e.example/last.png 2x">', null],
    ['<img alt="a" src="local.png" srcset="local.png 1x,https://e.example/t.png 2x">', null],
    ['<img alt="a" srcset="//e.example/p.png">', '//e.example/p.png'],
    ['<img alt="a" srcset="\\\\e.example\\p.png 1x">', '\\\\e.example\\p.png'],
    ['<img alt="a" srcset="local.png 1x (x, https://e.example/t.png 1x)">', null],
    ['<picture><source srcset="https://e.example/dark.png"><img alt="a" src="local.png"></picture>', 'https://e.example/dark.png'],
    ['<picture><source media="(prefers-color-scheme: light)" srcset="https://e.example/light.png"><img alt="a" src="local.png"></picture>', null],
    ['<picture><source srcset="local.png 1x, https://e.example/2x.png 2x"><img alt="a" src="https://e.example/img.png"></picture>', null],
    ['<picture><source media="print" srcset="local.png"><img alt="a" srcset="https://e.example/img.png 1x" src="local.png"></picture>', 'https://e.example/img.png'],
  ];
  try {
    for (const [html, linkHref] of cases) {
      const sanitized = sanitizePreviewHtml(`<p>${html}</p>`);
      assertNoLiveSrcset(sanitized);
      const article = document.createElement('article');
      article.innerHTML = sanitized;
      rewriteLocalAssetUrlsInNode(article, { preferDrive: false, rewriteAnchors: false, basePath: 'demo/README.md', fileHref: workspaceHref });
      assertNothingUnsignedOrRemote(article);
      for (const media of article.querySelectorAll('img')) {
        assert.doesNotMatch(String(media.getAttribute(DEFERRED_FILE_SRC_ATTR)), /e\.example/, html);
      }
      const link = article.querySelector('a');
      assert.equal(link?.getAttribute('href') ?? null, linkHref, html);
      if (linkHref) assert.equal(article.querySelector('img'), null, html);
      else assert.ok(article.querySelector('img'), html);
    }
  } finally {
    configurePictureEnvironment({ devicePixelRatio: null });
  }
});

// On a linux and a win32 relay (setServerPlatform), whichever the host is.
test('a srcset candidate takes exactly a plain src\'s path (an http: address without a host too)', () => {
  configurePictureEnvironment({ devicePixelRatio: 1 });
  try {
    for (const platform of ['linux', 'win32']) {
      setServerPlatform(platform);
      for (const url of ['http:x.png', '/home/dev/shot.png', 'C:\\Users\\dev\\shot.png', 'javascript:alert(1)', '//e.example/x.png']) {
        const plain = sanitizePreviewHtml(`<img alt="a" src="${url}">`);
        assert.equal(sanitizePreviewHtml(`<img alt="a" srcset="${url} 1x">`), plain, `${platform} ${url}`);
        assert.equal(sanitizePreviewHtml(`<picture><source srcset="${url}"><img alt="a" src="other.png"></picture>`), plain, `${platform} ${url}`);
      }
    }
  } finally {
    setServerPlatform('linux');
    configurePictureEnvironment({ devicePixelRatio: null });
  }
});

test('no data: and no svg data: from a srcset; a data: src stays as it is today', () => {
  setServerPlatform('linux');
  resetFileCapabilities();
  configurePictureEnvironment({ devicePixelRatio: 1 });
  try {
    const host = document.createElement('div');
    host.innerHTML = sanitizePreviewHtml([
      '<img alt="a" srcset="data:image/png;base64,AAAA 1x">',
      '<img alt="b" srcset="data:image/svg+xml,%3Csvg%2F%3E 1x" src="b.png">',
      '<picture><source srcset="data:image/png;base64,BBBB"><img alt="c" src="c.png"></picture>',
      '<img alt="d" src="data:image/png;base64,DDDD" srcset="d.png 2x">',
      // The sanitiser trims a src with String#trim, so these would be data: too.
      '<img alt="e" src="e.png" srcset="\u00a0data:image/png;base64,EEEE 1x">',
      '<img alt="f" srcset="\u000bDaTa:image/png;base64,FFFF 1x">',
      '<picture><source srcset="\ufeffdata:image/svg+xml,%3Csvg%2F%3E"><img alt="g" src="g.png"></picture>',
      // The browser's URL parser strips leading C0 controls; String#trim does not.
      '<img alt="h" src="h.png" srcset="\u0001data:image/png;base64,HHHH 1x">',
    ].join(''));
    const src = (alt) => host.querySelector(`img[alt="${alt}"]`).getAttribute('src');
    assert.equal(src('a'), null);
    assert.equal(src('b'), 'b.png');
    assert.equal(src('c'), 'c.png');
    assert.equal(src('d'), 'data:image/png;base64,DDDD');
    assert.equal(src('e'), 'e.png');
    assert.equal(src('f'), null);
    assert.equal(src('g'), 'g.png');
    assert.equal(src('h'), 'h.png');
    assert.doesNotMatch(host.innerHTML, /AAAA|BBBB|EEEE|FFFF|HHHH|svg/);
  } finally {
    configurePictureEnvironment({ devicePixelRatio: null });
  }
});

test('the caps: the first 8 sources of a picture or a video, the first 8 candidates of a srcset', () => {
  setServerPlatform('linux');
  configurePictureEnvironment({ devicePixelRatio: 1, matchMedia: null, canPlayType: (media, type) => (type === 'video/webm' ? 'maybe' : '') });
  try {
    const skipped = Array.from({ length: 8 }, (_, index) => `<source media="print" srcset="s${index}.png">`).join('');
    const picture = sanitizedHtmlElement(`<picture>${skipped}<source srcset="ninth.png"><img alt="a" src="fallback.png"></picture>`);
    assert.equal(picture.getAttribute('src'), 'fallback.png');
    const bad = Array.from({ length: 8 }, (_, index) => `b${index}.png 1y`).join(', ');
    const img = sanitizedHtmlElement(`<img alt="a" src="fallback.png" srcset="${bad}, ninth.png 1x">`);
    assert.equal(img.getAttribute('src'), 'fallback.png');
    const unplayable = Array.from({ length: 8 }, (_, index) => `<source src="s${index}.mp4" type="video/mp4">`).join('');
    const video = sanitizedHtmlElement(`<video>${unplayable}<source src="ninth.webm" type="video/webm"></video>`);
    assert.equal(video.getAttribute('src'), 's0.mp4');
  } finally {
    configurePictureEnvironment({ devicePixelRatio: null, canPlayType: null });
  }
});

test('a picture and a video with thousands of sources are sanitised to one address', () => {
  setServerPlatform('linux');
  configurePictureEnvironment({ matchMedia: null, canPlayType: () => '' });
  try {
    const sources = (count, attribute) => Array.from({ length: count }, (_, index) => `<source ${attribute}="s${index}.png">`).join('');
    const picture = `<picture>${sources(4000, 'media="print" srcset')}<img alt="a" src="fallback.png"></picture>`;
    const video = `<video>${sources(4000, 'type="video/x-none" src')}</video>`;
    assert.equal(sanitizedHtmlElement(picture).getAttribute('src'), 'fallback.png');
    assert.equal(sanitizedHtmlElement(video).getAttribute('src'), 's0.png');
  } finally {
    configurePictureEnvironment({ matchMedia: null, canPlayType: null });
  }
});

function sanitizedHtmlElement(html) {
  const host = document.createElement('div');
  host.innerHTML = sanitizePreviewHtml(html);
  return host.firstElementChild;
}

// The browser pairs an <img> only with the <picture> that is its parent.
test('an <img> wrapped inside a <picture> stands alone; in a nested picture the inner one\'s sources count', () => {
  setServerPlatform('linux');
  configurePictureEnvironment({ devicePixelRatio: 1, matchMedia: null });
  setTheme('dark');
  try {
    const cases = [
      ['<picture><source srcset="a.png"><span><img alt="f" src="f.png"></span></picture>', 'f.png'],
      ['<picture><span><source srcset="a.png"><img alt="f" src="f.png"></span></picture>', 'f.png'],
      ['<picture><source srcset="a.png"><span><img alt="f" src="f.png" srcset="f-1x.png 1x"></span></picture>', 'f-1x.png'],
      ['<picture><source srcset="outer.png"><picture><source srcset="inner.png"><img alt="f" src="f.png"></picture></picture>', 'inner.png'],
      ['<picture><source srcset="outer.png"><picture><source media="print" srcset="print.png"><img alt="f" src="f.png"></picture></picture>', 'f.png'],
      ['<picture><source srcset="a.png"><img alt="f" src="f.png"></picture>', 'a.png'],
    ];
    for (const [html, src] of cases) {
      const sanitized = sanitizePreviewHtml(html);
      assertNoLiveSrcset(sanitized);
      const host = document.createElement('div');
      host.innerHTML = sanitized;
      assert.equal(host.querySelectorAll('img').length, 1, html);
      assert.equal(host.querySelector('img[alt="f"]').getAttribute('src'), src, html);
    }
  } finally {
    configurePictureEnvironment({ devicePixelRatio: null });
  }
});

// The checks read a src through String#trim; the address kept is that trimmed
// one, so the browser loads what was checked.
test('a src with a leading NBSP, BOM or Unicode space keeps the address the checks saw', () => {
  setServerPlatform('linux');
  const padded = [
    ['\u00a0x.png', 'x.png'],
    ['\ufeffdocs/x.png\u00a0', 'docs/x.png'],
    ['\u2028\u3000/api/files/x.png', '/api/files/x.png'],
    ['\u00a0 \u000bjavascript:alert(1)', 'javascript:alert(1)'],
    ['\ufeffhttps://e.example/x.png', 'https://e.example/x.png'],
    ['\u00a0/home/dev/shot.png', '/home/dev/shot.png'],
    ['\u00a0C:\\Users\\dev\\shot.png', 'C:\\Users\\dev\\shot.png'],
    ['\u00a0data:image/png;base64,AAAA', 'data:image/png;base64,AAAA'],
    ['\u00a0\u0001x.png', '\u0001x.png'],
  ];
  for (const [raw, trimmed] of padded) {
    // Exactly what the trimmed address gives: the same checks, the same outcome.
    assert.equal(sanitizePreviewHtml(`<img alt="a" src="${raw}">`), sanitizePreviewHtml(`<img alt="a" src="${trimmed}">`), JSON.stringify(raw));
  }
  assert.equal(sanitizedHtmlElement('<img alt="a" src="\u00a0x.png">').getAttribute('src'), 'x.png');
  assert.equal(sanitizedHtmlElement('<video src="\ufeffclips/a.mp4"></video>').getAttribute('src'), 'clips/a.mp4');
  // A character String#trim keeps stays: the checks saw it (the browser's URL
  // parser drops a leading C0 control itself).
  assert.equal(sanitizedHtmlElement('<img alt="a" src="\u0001x.png">').getAttribute('src'), '\u0001x.png');
});

test('a <video> or <audio> plays the <source> whose type it can play, from the file\'s folder', () => {
  setServerPlatform('linux');
  resetFileCapabilities();
  configurePictureEnvironment({ canPlayType: (media, type) => (type === 'video/webm' ? 'maybe' : '') });
  try {
    const markdown = '<video controls><source src="clips/demo.mp4" type="video/mp4"><source src="clips/demo.webm" type="video/webm"></video>';
    const { article, addressOf } = renderPreview('demo/sub/README.md', workspaceHref, false, markdown);
    assert.equal(addressOf(article.querySelector('video')), '/api/files/demo/sub/clips/demo.webm?conversationId=c1');
    assert.equal(article.querySelector('source'), null);
  } finally {
    configurePictureEnvironment({ canPlayType: null });
  }
});

test('a <video> or <audio> none of whose types plays takes its first <source> from the file\'s folder', () => {
  setServerPlatform('linux');
  resetFileCapabilities();
  configurePictureEnvironment({ canPlayType: () => '' });
  try {
    const markdown = [
      '<video controls><source src="clips/demo.mp4" type="video/mp4"><source src="clips/demo.webm" type="video/webm"></video>',
      '',
      '<audio controls><source src="../sound/note.ogg"></audio>',
    ].join('\n');
    const { article, addressOf } = renderPreview('demo/sub/README.md', workspaceHref, false, markdown);
    assert.equal(addressOf(article.querySelector('video')), '/api/files/demo/sub/clips/demo.mp4?conversationId=c1');
    assert.equal(addressOf(article.querySelector('audio')), '/api/files/demo/sound/note.ogg?conversationId=c1');
    assert.equal(article.querySelector('source'), null);
  } finally {
    configurePictureEnvironment({ canPlayType: null });
  }
});

test('a <video> with its own src plays that src, not its first <source>', () => {
  setServerPlatform('linux');
  resetFileCapabilities();
  const markdown = '<video controls src="clips/a.mp4"><source src="clips/b.mp4"></video>';
  const { article, addressOf } = renderPreview('demo/sub/README.md', workspaceHref, false, markdown);
  assert.equal(addressOf(article.querySelector('video')), '/api/files/demo/sub/clips/a.mp4?conversationId=c1');
  assert.equal(article.querySelector('source'), null);
});

test('a <source> from another site or of an unsafe kind is never loaded', () => {
  setServerPlatform('linux');
  resetFileCapabilities();
  const markdown = [
    '<video controls><source src="https://example.com/clip.mp4"></video>',
    '',
    '<audio controls><source src="javascript:alert(1)"></audio>',
    '',
    '<video controls><source src="data:video/mp4;base64,AAAA"></video>',
  ].join('\n');
  const { article } = renderPreview('demo/sub/README.md', workspaceHref, false, markdown);
  // The remote clip becomes a link to it, as a remote <video src> does.
  assert.ok(article.querySelector('a[href="https://example.com/clip.mp4"]'));
  assert.equal(article.querySelectorAll('video').length, 1);
  for (const media of article.querySelectorAll('video, audio')) {
    assert.equal(media.getAttribute('src'), null);
    assert.equal(media.getAttribute(DEFERRED_FILE_SRC_ATTR), null);
  }
  assert.equal(article.querySelector('source'), null);
});

test('the resolved address is the one that gets the file capability', async () => {
  setServerPlatform('linux');
  resetFileCapabilities();
  const exp = (Math.floor(Date.now() / 1000) + 600).toString(36);
  const k = `fc1.bs_test.${exp}.${'m'.repeat(43)}`;
  configureFileCapabilities({ base: '', mint: async (urls) => ({ urls: urls.map((url) => `${url}${url.includes('?') ? '&' : '?'}k=${k}`) }) });
  try {
    await signFileUrls(['/api/files/demo/sub/docs/images/x.png?conversationId=c1']);
    const { byAlt } = renderPreview('demo/sub/README.md', workspaceHref);
    assert.equal(byAlt('shot').getAttribute('src'), `/api/files/demo/sub/docs/images/x.png?conversationId=c1&k=${k}`);
    assert.equal(byAlt('shot').getAttribute(DEFERRED_FILE_SRC_ATTR), null);
  } finally {
    resetFileCapabilities();
    configureFileCapabilities({ mint: null });
  }
});

test('without a base path (chat replies) relative images keep the workspace-root handling', () => {
  setServerPlatform('linux');
  resetFileCapabilities();
  const article = document.createElement('article');
  article.innerHTML = renderMarkdownPreview('![shot](docs/images/x.png)', false);
  rewriteLocalAssetUrlsInNode(article, { preferDrive: false });
  assert.equal(article.querySelector('img').getAttribute(DEFERRED_FILE_SRC_ATTR), '/api/files/docs/images/x.png');
});

test('the file viewer passes the previewed file\'s path and its own address builder', () => {
  const source = fs.readFileSync(fileURLToPath(new URL('./attachments-view.js', import.meta.url)), 'utf8');
  const markdownBranch = /if \(payload\.kind === 'markdown'\) \{([\s\S]*?)\n  \}/.exec(source)?.[1] || '';
  assert.match(markdownBranch, /const \{ source, path: basePath \} = filePreviewState;/);
  assert.match(markdownBranch, /rewriteLocalAssetUrlsInNode\(article, \{[\s\S]*?basePath, fileHref: \(path\) => previewRawHref\(source, path, null\)/);
  // An upload has no folder: its relative images are not resolved.
  assert.match(markdownBranch, /source === 'upload' \? \{\}/);
});
