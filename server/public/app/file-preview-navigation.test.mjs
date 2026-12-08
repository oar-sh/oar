import assert from 'node:assert/strict';
import test from 'node:test';

import { markdownHeadingId, resolveFilePreviewAsset, resolveFilePreviewLink } from './file-preview-navigation.mjs';

test('resolves Markdown file links relative to the current preview path', () => {
  assert.deepEqual(
    resolveFilePreviewLink('DEVELOPING.md', 'README.md'),
    { kind: 'file', path: 'DEVELOPING.md', fragment: '' },
  );
  assert.deepEqual(
    resolveFilePreviewLink('../guide.md#Quick start', 'docs/setup/install.md'),
    { kind: 'file', path: 'docs/guide.md', fragment: 'Quick start' },
  );
});

test('keeps same-document heading links inside the viewer', () => {
  assert.deepEqual(
    resolveFilePreviewLink('#In action', 'README.md'),
    { kind: 'fragment', fragment: 'In action' },
  );
  assert.equal(markdownHeadingId('In action!'), 'in-action');
  assert.equal(markdownHeadingId('Über café'), 'uber-cafe');
});

test('does not resolve external or root-relative links as workspace files', () => {
  assert.deepEqual(resolveFilePreviewLink('https://github.com', 'README.md'), { kind: 'external', href: 'https://github.com' });
  assert.deepEqual(resolveFilePreviewLink('/DEVELOPING.md', 'README.md'), { kind: 'none' });
  assert.deepEqual(resolveFilePreviewLink('../../outside.md', 'README.md'), { kind: 'none' });
});

test('a link in a file on an absolute POSIX path keeps its leading slash', () => {
  assert.deepEqual(
    resolveFilePreviewLink('docs/guide.md#Setup', '/home/dev/demo/README.md'),
    { kind: 'file', path: '/home/dev/demo/docs/guide.md', fragment: 'Setup' },
  );
  assert.deepEqual(
    resolveFilePreviewLink('../other.md', '/home/dev/demo/README.md'),
    { kind: 'file', path: '/home/dev/other.md', fragment: '' },
  );
});

test('.. never climbs past a drive letter or the POSIX root', () => {
  assert.deepEqual(
    resolveFilePreviewLink('../guide.md', 'D:/demo/docs/README.md'),
    { kind: 'file', path: 'D:/demo/guide.md', fragment: '' },
  );
  assert.deepEqual(resolveFilePreviewLink('../../guide.md', 'D:/demo/README.md'), { kind: 'none' });
  assert.deepEqual(resolveFilePreviewLink('../../../etc/passwd', '/home/dev/README.md'), { kind: 'none' });
});

test('a link keeps its anchor and drops its query from the file path', () => {
  assert.deepEqual(
    resolveFilePreviewLink('other.md?plain=1#Usage', 'docs/README.md'),
    { kind: 'file', path: 'docs/other.md', fragment: 'Usage' },
  );
});

test('a relative image resolves against the markdown file\'s own folder', () => {
  assert.deepEqual(
    resolveFilePreviewAsset('docs/images/x.png', 'demo/README.md'),
    { kind: 'file', path: 'demo/docs/images/x.png', hash: '' },
  );
  assert.deepEqual(
    resolveFilePreviewAsset('./shot.png', 'README.md'),
    { kind: 'file', path: 'shot.png', hash: '' },
  );
});

test('a relative image may climb with .. inside its root, never out of it', () => {
  assert.deepEqual(
    resolveFilePreviewAsset('../assets/logo.svg', 'demo/docs/README.md'),
    { kind: 'file', path: 'demo/assets/logo.svg', hash: '' },
  );
  assert.deepEqual(resolveFilePreviewAsset('../../x.png', 'demo/README.md'), { kind: 'none' });
  assert.deepEqual(resolveFilePreviewAsset('../secret.png', 'README.md'), { kind: 'none' });
  assert.deepEqual(resolveFilePreviewAsset('../../x.png', 'C:/demo/README.md'), { kind: 'none' });
  assert.deepEqual(resolveFilePreviewAsset('../../../etc/x.png', '/home/dev/README.md'), { kind: 'none' });
});

test('a relative image of a file on a drive or absolute path keeps that root', () => {
  assert.deepEqual(
    resolveFilePreviewAsset('docs/images/x.png', 'C:/work/demo/README.md'),
    { kind: 'file', path: 'C:/work/demo/docs/images/x.png', hash: '' },
  );
  assert.deepEqual(
    resolveFilePreviewAsset('docs/images/x.png', '/home/dev/demo/README.md'),
    { kind: 'file', path: '/home/dev/demo/docs/images/x.png', hash: '' },
  );
});

test('absolute, data:, protocol-relative, root-relative and anchor-only srcs are kept as written', () => {
  for (const src of [
    'https://example.com/x.png',
    'http://example.com/x.png',
    'data:image/png;base64,AAAA',
    'blob:http://localhost/abc',
    '//example.com/x.png',
    '/docs/x.png',
    '\\docs\\x.png',
    '#top',
    'C:\\Users\\dev\\shot.png', // platform-agnostic: a drive-letter src is matched as a string, never as a host path
    '',
  ]) {
    assert.deepEqual(resolveFilePreviewAsset(src, 'demo/README.md'), { kind: 'keep' }, src);
  }
});

test('the anchor of a relative src survives, its query is dropped', () => {
  assert.deepEqual(
    resolveFilePreviewAsset('img/chart.svg?v=2#part', 'demo/README.md'),
    { kind: 'file', path: 'demo/img/chart.svg', hash: '#part' },
  );
  assert.deepEqual(
    resolveFilePreviewAsset('../a.png?x=../../y', 'demo/docs/README.md'),
    { kind: 'file', path: 'demo/a.png', hash: '' },
  );
  // The file routes' own parameters never come from the markdown file.
  assert.deepEqual(
    resolveFilePreviewAsset('x.png?conversationId=c2&path=/etc/passwd&k=abc', 'demo/README.md'),
    { kind: 'file', path: 'demo/x.png', hash: '' },
  );
});

test('a relative src is tested once decoded, like a link', () => {
  // An escaped leading slash or backslash is no file of the folder.
  assert.deepEqual(resolveFilePreviewLink('%2Fetc/x.md', 'demo/README.md'), { kind: 'none' });
  assert.deepEqual(resolveFilePreviewAsset('%2Fetc/x.png', 'demo/README.md'), { kind: 'none' });
  assert.deepEqual(resolveFilePreviewAsset('%5Cetc%5Cx.png', 'demo/README.md'), { kind: 'none' });
  // Escaped dots climb like written ones, and stop at the root the same way.
  assert.deepEqual(
    resolveFilePreviewAsset('%2E%2E/assets/logo.svg', 'demo/docs/README.md'),
    { kind: 'file', path: 'demo/assets/logo.svg', hash: '' },
  );
  assert.deepEqual(resolveFilePreviewAsset('%2E%2E/%2E%2E/x.png', 'demo/README.md'), { kind: 'none' });
});

test('a src that names a folder loads nothing', () => {
  for (const src of ['.', '..', './', '../', 'img/', 'img/..', 'img/.', '.?v=1', '..#top']) {
    assert.deepEqual(resolveFilePreviewAsset(src, 'demo/docs/README.md'), { kind: 'none' }, src);
  }
});

test('Windows backslashes and percent-escapes in a relative src are read as path parts', () => {
  assert.deepEqual(
    resolveFilePreviewAsset('docs\\images\\x.png', 'demo\\README.md'),
    { kind: 'file', path: 'demo/docs/images/x.png', hash: '' },
  );
  assert.deepEqual(
    resolveFilePreviewAsset('my%20shot.png', 'demo/README.md'),
    { kind: 'file', path: 'demo/my shot.png', hash: '' },
  );
  assert.deepEqual(resolveFilePreviewAsset('..\\..\\x.png', 'demo\\README.md'), { kind: 'none' });
});
