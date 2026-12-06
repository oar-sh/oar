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
const { renderMarkdownPreview, rewriteLocalAssetUrlsInNode, driveFileHrefFromPath } = await import('./router.js');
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

function renderPreview(basePath, fileHref, preferDrive = false) {
  const article = document.createElement('article');
  article.innerHTML = renderMarkdownPreview(README, true);
  rewriteLocalAssetUrlsInNode(article, { preferDrive, rewriteAnchors: false, basePath, fileHref });
  const byAlt = (alt) => article.querySelector(`img[alt="${alt}"]`);
  const address = (alt) => byAlt(alt).getAttribute('src') ?? byAlt(alt).getAttribute(DEFERRED_FILE_SRC_ATTR);
  return { article, byAlt, address };
}

test('a README in a workspace subfolder gets its images from its own folder', () => {
  setServerPlatform('linux');
  resetFileCapabilities();
  const { byAlt, address, article } = renderPreview('demo/sub/README.md', workspaceHref);
  // No capability cached yet: the resolved address waits for its `k`.
  assert.equal(byAlt('shot').getAttribute('src'), null);
  assert.equal(address('shot'), '/api/files/demo/sub/docs/images/x.png?conversationId=c1');
  assert.equal(address('logo'), '/api/files/demo/assets/logo.svg?conversationId=c1&v=2');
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
  assert.equal(address('logo'), '/api/drives/file?path=%2Fhome%2Fdev%2Fdemo%2Fassets%2Flogo.svg&v=2');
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
